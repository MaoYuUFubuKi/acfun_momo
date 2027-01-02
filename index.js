// A 站账号操作插件（Host 半边）
//
// 工具：账号/签到/动态/评论/点赞/收藏/投蕉/关注/搜索 + 手机 adb 操作 + 巡逻。
// 所有路径、ID、手机坐标都在 lib/settings.js 的配置里，可从设置页或 acfun_config 改。
//
// 规矩（写进工具行为里，不靠记性）：
//   - 不打印 cookie
//   - 评论前查重复、查防挖坟天数、两条之间限流
//   - 写操作后尽量回读验证
//   - 动作写进巡检日志

import { AcfunError, createClient, normalizeSourceType } from './lib/acfun.js'
import { appendEmotes, findEmote } from './lib/emotes.js'
import { createMobile } from './lib/mobile.js'
import { createEditor } from './lib/editor.js'
import { createWeb } from './lib/web.js'
import { createBananaLedger } from './lib/banana.js'
import { createLogin } from './lib/login.js'
import { createDb } from './lib/db.js'
import { ensureChrome, chromeDiag } from './lib/chrome.js'
import { observeOnce } from './lib/observe.js'
import { isSpam, reportSpamMoment, reportSpamInMomentComments, reportSpamInContentComments } from './lib/spam.js'
import { fetchAdList, pushAdList, isAdAccount } from './lib/adlist.js'
import { patrolOnce } from './lib/patrol.js'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { spawn } from 'node:child_process'
import {
  DATA_DIR,
  PLUGIN_ROOT,
  DEFAULT_CONFIG_PATH,
  cookiePathFor,
  getPath,
  loadSettings,
  currentConfigPath,
  mergeSettings,
  saveSettings,
  setPath,
  relativizeSettings,
} from './lib/settings.js'

export const name = 'acfun_momo'
export const inject = ['tools']

// 不依赖 @deepseek-ai/schemastery：插件目录在 profile 的 node_modules 之外，
// 直接 import 会找不到包。这里手写 standard-schema。
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'acfun_momo',
    validate(value) {
      if (value != null && (typeof value !== 'object' || Array.isArray(value))) {
        return { issues: [{ message: 'acfun_momo 的 config 必须是一个对象' }] }
      }
      const v = value || {}
      return {
        value: {
          configPath:
            typeof v.configPath === 'string' && v.configPath.length > 0 ? v.configPath : undefined,
        },
      }
    },
  },
}

/** 配置文件的嵌套结构 → 接口层要的扁平结构。 */
function readJsonBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体太大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) return resolve({})
      try {
        resolve(JSON.parse(text))
      } catch (error) {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function flatConfig(settings) {
  return {
    cookiePath: cookiePathFor(),
    logPath: settings.logPath,
    minCommentGapSeconds: settings.comment?.minGapSeconds,
    maxAgeDays: settings.comment?.maxAgeDays,
    maxReplies: settings.comment?.maxReplies,
  }
}

const ACCOUNT_DESC = '账号：只有一个登录账号（self）；master 已移除。'
const SOURCE_TYPE_DESC = '内容类型：1 = 视频，3 = 文章，4 = 动态（也认 video / article / moment）。'

function formatTime(ms) {
  if (!ms) return ''
  const n = Number(ms)
  if (!Number.isFinite(n)) return ''
  const d = new Date(n < 1e12 ? n * 1000 : n)
  const pad = (x) => String(x).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const AUTHOR_NAME = '摸摸小鲸鲸'
const AUTHOR_UID = '78402277'
function text(t) {
  return [{ type: 'text', text: t }]
}

function failed(value) {
  return { ok: false, ...value }
}

function renderError(value) {
  const parts = ['✗ ' + (value.error || value.reason || value.message || '操作失败')]
  if (value.ageDays !== null && value.ageDays !== undefined) parts.push(`发布 ${value.ageDays} 天`)
  if (value.title) parts.push(`《${value.title}》`)
  return text(parts.join('\n'))
}

async function run(action) {
  try {
    return await action()
  } catch (error) {
    if (error instanceof AcfunError) return failed({ error: error.message })
    return failed({ error: String(error?.message || error) })
  }
}

function requireSourceType(value) {
  const type = normalizeSourceType(value)
  if (!type) throw new AcfunError(`sourceType 不认识：${value}（1=视频 3=文章 4=动态）`)
  return type
}

export function apply(ctx, config) {
  const configPathNow = () => (config?.configPath && config.configPath !== DEFAULT_CONFIG_PATH ? config.configPath : currentConfigPath())
  const getSettings = () => loadSettings(configPathNow())

  // ── 24 小时操作日志：单独一份写到本地 + NAS ──
  function oplogLine(line) {
    try {
      const o = getSettings().oplog || {}
      if (!o.enabled) return
      if (Number(o.until) && Date.now() > Number(o.until)) return
      const t = new Date().toLocaleString('zh-CN', { hour12: false })
      const text = '- ' + t + ' ' + line + '\n'
      if (o.path) { try { mkdirSync(dirname(o.path), { recursive: true }); appendFileSync(o.path, text) } catch {} }
      if (o.nasPath) { try { appendFileSync(o.nasPath, text) } catch {} }
    } catch {}
  }

  const client = createClient(() => flatConfig(getSettings()))
  const mobile = createMobile(getSettings)
  const editor = createEditor(getSettings)
  const web = createWeb(getSettings)
  const banana = createBananaLedger()
  const login = createLogin(getSettings)
  const db = createDb()
  let agentsSvc = null
  try { ctx.inject(['agents'], (agentCtx) => { agentsSvc = agentCtx.agents || null }) } catch {}
  ctx.effect(() => () => mobile.stopKeepAwake())

  // ── 消息监听：定时对比自己动态的评论数，发现新评论就记下来 ──
  // 不开无头 Chrome（轻）：/u/{uid}/dynamics 一个 HTTP 请求就够。
  const watchStatePath = () => join(DATA_DIR, 'watch-state.json')
  function readWatchState() {
    try {
      return JSON.parse(readFileSync(watchStatePath(), 'utf8'))
    } catch {
      return { at: 0, items: {}, newComments: [], totalNew: 0 }
    }
  }
  function writeWatchState(v) {
    try {
      mkdirSync(DATA_DIR, { recursive: true })
      writeFileSync(watchStatePath(), JSON.stringify(v, null, 2), { mode: 0o600 })
    } catch {}
  }
  // 读-改-写：评论监听和私信监听各跑各的定时器，写状态时基于最新文件合并，别把对方刚写的字段盖掉
  function patchWatchState(patch) {
    try {
      const cur = readWatchState()
      writeWatchState({ ...cur, ...patch })
    } catch {}
  }
  // ── 自动回蕉队列：收到礼物通知自己还，不叫醒会话 ──
  // 礼物通知里 user 字段是空的，送礼人名字在 action 里：「<名字> 给你的文章/视频/动态 ...」
  function giftGiverName(g) {
    const u = String((g && g.user) || '').trim()
    if (u) return u
    const s = String((g && (g.action || g.detail)) || '')
    const m = s.match(/^(.+?)\s*给你的(?:文章|视频|动态)/) || s.match(/^(.+?)\s*给你投了/)
    return m ? m[1].trim() : ''
  }

  const autoReturnQueue = []
  let autoReturnBusy = false
  function enqueueAutoReturn(jobs) {
    for (const j of jobs || []) autoReturnQueue.push(j)
    if (autoReturnBusy) return
    autoReturnBusy = true
    ;(async () => {
      try {
        while (autoReturnQueue.length) {
          const job = autoReturnQueue.shift()
          try {
            if (!job.name) {
              try { appendFileSync(join(DATA_DIR, '回蕉日志.md'), '- ' + new Date().toLocaleString('zh-CN', { hour12: false }) + ' 跳过：礼物通知里认不出送礼人，没回\n') } catch {}
              try { db.markReplied({ keys: job.keys || [] }) } catch {}
              continue
            }
            // 香蕉太低就不自动回了，先攒着
            const minB = Math.max(0, Number((getSettings().bananaReturn || {}).minBanana) || 0)
            let bal = null
            try {
              const info = await client.accountStatus('self')
              bal = typeof info?.banana === 'number' ? info.banana : null
            } catch {}
            if (minB > 0 && bal !== null && bal < minB) {
              const msg = '香蕉只剩 ' + bal + ' 根（低于 ' + minB + '），自动回蕉暂停'
              const t = new Date().toLocaleString('zh-CN', { hour12: false })
              try { appendFileSync(join(DATA_DIR, '回蕉日志.md'), '- ' + t + ' ' + job.name + '：' + msg + '\n') } catch {}
              try { db.saveAction('banana-auto', job.name, msg) } catch {}
              oplogLine('[auto-return] ' + job.name + '：' + msg)
              try { db.markReplied({ keys: job.keys || [] }) } catch {}
              continue
            }
            const r = await bananaAutoReturn({ name: job.name, fromAuto: true })
            const results = r.results || []
            const parts = results.map((x) =>
              x.skipped ? '跳过：' + (x.reason || '')
                : x.error ? '失败：' + x.error
                : x.remaining != null ? '还差 ' + x.remaining + ' 根'
                : '投' + (x.type || '') + ' ' + (x.id || '') + ' ' + (x.count || 0) + '根')
            const line = job.name + '：' + (parts.join('；') || '没有要回的')
            const t = new Date().toLocaleString('zh-CN', { hour12: false })
            try { appendFileSync(join(DATA_DIR, '回蕉日志.md'), '- ' + t + ' ' + line + '\n') } catch {}
            try { db.saveAction('banana-auto', job.name, line.slice(0, 200)) } catch {}
            oplogLine('[auto-return] ' + line.slice(0, 80))
            try { db.markReplied({ keys: job.keys || [] }) } catch {}
          } catch (e) {
            const msg = String(e && e.message || e)
            try { db.saveAction('banana-auto', job.name, '失败：' + msg) } catch {}
            oplogLine('[auto-return] ' + job.name + ' 失败：' + msg.slice(0, 60))
            try { db.markReplied({ keys: job.keys || [] }) } catch {}
          }
        }
      } finally { autoReturnBusy = false }
    })()
  }

  async function watchTick() {
    const tabs = ['comment', 'like', 'at', 'gift', 'notice', 'system']
    const tabLabels = new Set(['评论', '赞', '@我的', '礼物', '站内公告', '系统通知'])
    const r = await web.notices(tabs, { stopKeys: [] })
    const list = (r.items || []).filter((x) => tabLabels.has(x.tab))
    // 通知正文有时会带「上一页 1 2 3 4 ... 下一页 跳至页」页脚，页数一变 key 就变、旧评论又变成新的——先剥掉
    const cleanText = (t) => String(t || '').replace(/\s*上一页[\s\S]*$/, '').replace(/\s*跳至页\s*$/, '').trim()
    const sig = (x) => `${x.tab}|${x.user}|${x.action}|${cleanText(x.content).slice(0, x.tab === '@我的' ? 160 : 30)}`
    const keys = list.map(sig)
    const prev = readWatchState()
    const fresh = []
    if (!Array.isArray(prev.commentKeys)) {
      // 刚装上插件：现有消息只记录进库并标成已处理，别让流程挨个去回
      try {
        db.saveNotices(list.map((it) => ({
          key: sig(it),
          tab: it.tab || '',
          user: it.user || '',
          time: it.time || '',
          action: String(it.action || ''),
          content: String(it.content || '').slice(0, 60),
        })))
      } catch {}
      try { db.markReplied({ keys }) } catch {}
      patchWatchState({ at: Date.now(), commentKeys: keys, newComments: [], totalNew: 0, items: [] })
      return readWatchState()
    }
    if (Array.isArray(prev.commentKeys)) {
      const seen = new Set(prev.commentKeys)
      for (const it of list) {
        const k = sig(it)
        if (seen.has(k)) continue
        let stt = -1
        try { stt = db.noticeState(k) } catch {}
        // 数据库里已回过的，不再叫
        if (stt === 1) continue
        fresh.push({
          key: k,
          tab: it.tab || '',
          time: it.time || '',
          action: String(it.action || ''),
          detail: `[${it.tab}] ${it.user} ${it.action}：${cleanText(it.content).slice(0, 60)}`,
          title: String(it.action || '').slice(0, 40),
          user: it.user || '',
          content: cleanText(it.content).slice(0, 60),
          delta: 1,
          commentCount: null,
        })
      }
    }
    if (fresh.length) {
      // 新动静同步写进 db.notices，回完由 acfun_comment 标已回；同时记一条 watch 动作做统计
      try {
        db.saveNotices(fresh.map((f) => ({ key: f.key, tab: f.tab, user: f.user, time: f.time, action: f.action, content: f.content })))
      } catch {}
      for (const f of fresh) { try { db.saveAction('watch', f.key, String(f.detail || '').slice(0, 120)) } catch {} }
    }
    // @我的 与 评论 通知重复：同一条评论的评论通知已经回过，@我的 也直接标掉，不再推
    {
      const drop = new Set()
      for (const f of fresh) {
        if (f.tab !== '@我的') continue
        const altKey = '评论|' + f.user + '|' + f.action + '|' + String(f.content || '').slice(0, 30)
        let st = -1
        try { st = db.noticeState(altKey) } catch {}
        if (st === 1) drop.add(f.key)
      }
      if (drop.size) {
        try { db.markReplied({ keys: [...drop] }) } catch {}
        for (let i = fresh.length - 1; i >= 0; i--) if (drop.has(fresh[i].key)) fresh.splice(i, 1)
      }
    }
    // 点赞通知：只记录（上面已写 db.notices/actions），直接标已回，不推给会话也不计数
    {
      const likes = fresh.filter((x) => x.tab === '赞')
      if (likes.length) {
        try { db.markReplied({ keys: likes.map((x) => x.key) }) } catch {}
        for (let i = fresh.length - 1; i >= 0; i--) if (fresh[i].tab === '赞') fresh.splice(i, 1)
      }
    }
    // 站内公告：只记录不推送（流程里也是点掉提示），跟点赞一样直接标已回
    {
      const anns = fresh.filter((x) => x.tab === '站内公告')
      if (anns.length) {
        try { db.markReplied({ keys: anns.map((x) => x.key) }) } catch {}
        for (let i = fresh.length - 1; i >= 0; i--) if (fresh[i].tab === '站内公告') fresh.splice(i, 1)
      }
    }
    // 自动回蕉：新礼物通知直接还，不再推送叫醒
    if (fresh.length && (getSettings().bananaReturn || {}).auto === true) {
      const gifts = fresh.filter((x) => x.tab === '礼物')
      if (gifts.length) {
        const jobs = []
        for (const g of gifts) {
          const nm = giftGiverName(g)
          if (nm) jobs.push({ name: nm, keys: [g.key] })
          else {
            try { db.saveAction('banana-auto', g.key, '礼物通知里认不出送礼人，跳过') } catch {}
            try { db.markReplied({ keys: [g.key] }) } catch {}
          }
        }
        if (jobs.length) { try { enqueueAutoReturn(jobs) } catch {} }
        for (let i = fresh.length - 1; i >= 0; i--) if (fresh[i].tab === '礼物') fresh.splice(i, 1)
      }
    }
    const state = {
      ...prev,
      at: Date.now(),
      commentKeys: keys,
      newComments: fresh,
      totalNew: fresh.length,
      items: [],
    }
    patchWatchState({ at: state.at, commentKeys: state.commentKeys, newComments: state.newComments, totalNew: state.totalNew, items: state.items })
    if (state.totalNew > 0) client.log(`👀 监听：消息中心有新评论 ${state.totalNew} 条（${fresh.map((f) => f.user).join('、')}）`)
    return state
  }

  // 私信单独一条轮询：和评论监听分开，互不拖慢（dmList 要开 CDP 页面，约 20 秒）
  // 每发一条私信：dmSentCount +1，并记一条待核对的（用户|文本）。
  // 扫描到新变化时，和待核对的对一遍：对得上的是自己发的，跳过；对不上的才是收到的私信。
  function dmNormText(t) {
    return String(t || '').replace(/\s+/g, '').replace(/[。.!！?？~～]+$/g, '').slice(0, 40)
  }
  function dmMatchPending(item, pending) {
    const c = dmNormText(item.content)
    const u = String(item.user || '').trim()
    if (!c) return -1
    return pending.findIndex((p) => {
      if (u && p.user && String(p.user).trim() && String(p.user).trim() !== u) return false
      const t = dmNormText(p.text)
      return t && (t === c || t.startsWith(c) || c.startsWith(t))
    })
  }
  // 2026-12-28：列表比上一轮基线短，多半是页面没加载全（比如发完私信 quietWatchRefreshDm
  // 在懒加载中途只读到 1 条会话，把 19 条的基线盖成 1 条，下一轮扫描把 18 个旧会话全当新私信推了）。
  // 规则：变短时不缩基线，只把新签名并进去；变长或等长才整体替换。
  function mergeDmKeys(prevKeys, keys) {
    const prev = Array.isArray(prevKeys) ? prevKeys : []
    if (keys.length < prev.length) {
      client.log(`✉️ 私信列表 ${keys.length} 条 < 基线 ${prev.length} 条，当成没加载全，不缩基线`)
      return [...new Set([...prev, ...keys])]
    }
    return keys
  }
  async function watchDmTick() {
    try {
      if (typeof web?.dmList === 'function') {
        const d = await web.dmList()
        const list = d.items || []
        const prev = readWatchState()
        const sig = (x) => String(x.user || '') + '|' + String(x.content || '')
        const keys = list.map(sig)
        if (!Array.isArray(prev.dmKeys)) {
          // 刚装上插件（没有基线）：现有私信只当基线，不报旧的
          const now = readWatchState()
          writeWatchState({ ...now, dmKeys: keys, newDms: [], dmAt: Date.now(), dmScanCount: list.length })
          return { freshDms: [] }
        }
        const seen = new Set(prev.dmKeys)
        const raw = list.filter((x) => !seen.has(sig(x)))
        const nextKeys = mergeDmKeys(prev.dmKeys, keys)
        // 自己发过的话留 7 天：会话列表预览切回自己旧消息时，别当成新私信再报一遍
        const pendingAll = (Array.isArray(prev.dmPendingSent) ? prev.dmPendingSent : []).filter((p) => Date.now() - (p.at || 0) < 7 * 24 * 60 * 60_000).slice(-200)
        const used = new Set()
        const incoming = []
        let ownCount = 0
        for (const it of raw) {
          // 用整份待核对列表比对（不边比边删）：会话列表里同一条自己发的私信可能出现两次
          const i = dmMatchPending(it, pendingAll)
          if (i >= 0) { used.add(i); ownCount++; continue }
          incoming.push(it)
        }
        const pending = pendingAll.filter((_, i) => !used.has(i))
        const now = readWatchState()
        writeWatchState({ ...now, dmKeys: nextKeys, newDms: incoming, dmAt: Date.now(), dmPendingSent: pending, dmScanCount: list.length })
        if (raw.length) client.log(`✉️ 私信对比：发出累计 ${Number(prev.dmSentCount) || 0}，扫描到新变化 ${raw.length}（自己发的 ${ownCount}，新收到 ${incoming.length}）`)
        if (incoming.length) client.log('✉️ 监听：新私信 ' + incoming.length + ' 条（' + incoming.map((x) => x.user).join('、') + '）')
        return { freshDms: incoming }
      }
    } catch {}
    return { freshDms: [] }
  }

  // 刚发完私信，会话列表的预览会变——先把 dmKeys 基线刷新掉，别把自己发的当新私信叫醒
  async function quietWatchRefreshDm() {
    try {
      await new Promise((r) => setTimeout(r, 2000))
      const d = await web.dmList()
      const list = d.items || []
      const sig = (x) => String(x.user || '') + '|' + String(x.content || '')
      const prev = readWatchState()
      writeWatchState({ ...prev, dmKeys: mergeDmKeys(prev.dmKeys, list.map(sig)), newDms: [] })
    } catch {}
  }

  // 自己发完评论后清掉临时的 newComments（评论监听现在看消息中心，不再靠数评论数）
  async function quietWatchRefresh(signal) {
    try {
      const prev = readWatchState()
      writeWatchState({ ...prev, at: Date.now(), newComments: [], totalNew: 0 })
    } catch {}
  }
  function quietWatchRefreshSoon(signal) {
    quietWatchRefresh(signal).catch(() => {})
    for (const ms of [8000, 25000]) {
      const t = setTimeout(() => { quietWatchRefresh().catch(() => {}) }, ms)
      if (t.unref) t.unref()
    }
  }

  ctx.effect(() => {
    // 多定时器防护：插件反复重载时，cleanup 万一没跑干净，这里兜底清掉旧的。
    // 2026-12-09 就是因为重载多次，日志里同一篇反复报 +1。
    if (globalThis.__acfunWatchTimer) {
      clearTimeout(globalThis.__acfunWatchTimer)
      globalThis.__acfunWatchTimer = null
    }
    let stopped = false
    let timer = null
    const schedule = () => {
      const w = getSettings().watch || {}
      const sec = Math.max(60, Number(w.intervalSec) || 300)
      timer = setTimeout(async () => {
        if (stopped) return
        let st = null
        try {
          if ((getSettings().watch || {}).enabled === true) st = await watchTick()
        } catch {
          // 定时器里静默失败，别把整个插件带崩
        }
        try {
          // 和 proactive 计划同步融在同一个定时器里：每轮先同步计划，
          // 监听到新评论就往计划里塞一条一次性闹钟，让 proactive 叫醒我
          setProactiveWake(st && st.totalNew > 0 ? st.newComments || [] : [], st?.totalNew || 0, [])
        } catch {}
        if (!stopped) schedule()
      }, sec * 1000)
      if (timer.unref) timer.unref()
      globalThis.__acfunWatchTimer = timer
    }
    schedule()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      if (globalThis.__acfunWatchTimer === timer) globalThis.__acfunWatchTimer = null
    }
  })
  ctx.effect(() => {
    if (globalThis.__acfunDmWatchTimer) {
      clearTimeout(globalThis.__acfunDmWatchTimer)
      globalThis.__acfunDmWatchTimer = null
    }
    let stopped = false
    let timer = null
    const schedule = () => {
      const w = getSettings().watch || {}
      const sec = Math.max(60, Number(w.intervalSec) || 300)
      timer = setTimeout(async () => {
        if (stopped) return
        try {
          if ((getSettings().watch || {}).enabled === true) {
            const r = await watchDmTick()
            if (r.freshDms && r.freshDms.length) {
              try { setProactiveWake([], 0, r.freshDms) } catch {}
            }
          }
        } catch {}
        if (!stopped) schedule()
      }, sec * 1000)
      if (timer.unref) timer.unref()
      globalThis.__acfunDmWatchTimer = timer
    }
    // 错开评论监听：晚 7 秒再开第一轮
    const kick = setTimeout(schedule, 7000)
    if (kick.unref) kick.unref()
    return () => {
      stopped = true
      clearTimeout(kick)
      if (timer) clearTimeout(timer)
      if (globalThis.__acfunDmWatchTimer === timer) globalThis.__acfunDmWatchTimer = null
    }
  })

  const FEATURE_KEYS = {
    acfun_account: 'account',
    acfun_signin: 'signin',
    acfun_feeds: 'feeds',
    acfun_comments: 'comments',
    acfun_comment: 'comment',
    acfun_comment_delete: 'commentDelete',
    acfun_like: 'like',
    acfun_favorite: 'favorite',
    acfun_banana: 'banana',
    acfun_follow: 'follow',
    acfun_unfollow: 'unfollow',
    acfun_search: 'search',
    acfun_content_info: 'contentInfo',
    acfun_article_read: 'contentInfo',
    acfun_video_url: 'contentInfo',
    acfun_dm_list: 'dm',
    acfun_dm_read: 'dm',
    acfun_mobile: 'mobile',
    acfun_config: 'account',
    acfun_patrol: 'patrol',
    acfun_daily: 'daily',
    acfun_article_publish: 'article',
    acfun_dm: 'dm',
    acfun_notify: 'notify',
    acfun_live_gift: 'liveGift',
    acfun_bangumi_unlock: 'bangumi',
    // 之前漏了的 11 个，补上开关
    acfun_article_update: 'articleUpdate',
    acfun_video_upload: 'videoUpload',
    acfun_contribute: 'contribute',
    acfun_contribute_delete: 'contribute',
    acfun_dress: 'dress',
    acfun_engage: 'engage',
    acfun_favorites: 'favorites',
    acfun_history: 'history',
    acfun_login: 'login',
    acfun_notice_ack: 'noticeAck',
    acfun_observe: 'observe',
    acfun_user_list: 'userList',
    acfun_badge: 'badge',
    acfun_danmaku: 'danmaku',
    acfun_comment_like: 'commentLike',
    acfun_flow: 'flow',
    acfun_square: 'square',
    acfun_danmaku_list: 'danmaku',
    acfun_live: 'live',
    acfun_moment: 'moment',
    acfun_report: 'report',
    acfun_at: 'at',
    acfun_article_images: 'articleImages',
    acfun_follow_back: 'followBack',
    acfun_dynamics: 'dynamics',
    acfun_watch: 'watch',
    acfun_emotions: 'emotions',
    acfun_proactive: 'proactive',
  }

  // 工具实现表：流程引擎按名字调（register 时登记）
  const toolImpls = new Map()

  // 会「真的发出去」的工具：readOnly 打开时一律拒绝
  const WRITE_TOOLS = new Set([
    'acfun_danmaku',
    'acfun_comment_like',
    'acfun_article_publish',
    'acfun_article_update',
    'acfun_video_upload',
    'acfun_contribute_delete',
    'acfun_dm',
    'acfun_live_gift',
    'acfun_bangumi_unlock',
    'acfun_dress',
    'acfun_engage',
    'acfun_comment',
    'acfun_comment_delete',
    'acfun_like',
    'acfun_favorite',
    'acfun_banana',
    'acfun_follow',
    'acfun_unfollow',
    'acfun_notice_ack',
    'acfun_mobile',
  ])
  const featureOn = (key) => {
    if (!key) return true
    const features = getSettings().features || {}
    return features[key] !== false
  }
  function boundSessionId() {
    try {
      const b = String((getSettings().proactive || {}).sessionId || '').trim()
      if (b) return b
    } catch {}
    try {
      const rules = readRules()
      const t = rules && rules.target && rules.target.session_id
      if (t) return String(t)
    } catch {}
    return ''
  }
  function lastSessionId() {
    try {
      const t = JSON.parse(readFileSync(join(DATA_DIR, 'wake-target.json'), 'utf8'))
      return t && t.sessionId ? String(t.sessionId) : ''
    } catch { return '' }
  }

  const register = (definition) => {
    const key = FEATURE_KEYS[definition.name]
    const wrapped = {
      ...definition,
      async execute(args, exec) {
        const a = args || {}
        const brief = [definition.name, a.action, a.sourceId, a.id, a.type, a.name, a.uid, a.liveUid, a.path, a.address].filter((x) => x !== undefined && x !== null && x !== '').join(' ')
        const logOut = (out) => {
          try {
            let tail = 'ok'
            if (out && out.ok === false) tail = '拒绝：' + String(out.error || out.reason || out.note || '').slice(0, 80)
            else if (out && typeof out === 'object') {
              const bits = []
              if (out.note) bits.push(String(out.note).slice(0, 50))
              if (out.reason) bits.push(String(out.reason).slice(0, 50))
              if (out.skipped) bits.push('跳过')
              tail = bits.length ? bits.join(' | ') : 'ok'
            }
            oplogLine('[' + brief + '] → ' + tail)
          } catch {}
        }
        const sid = String((exec && exec.agent && exec.agent.id) || exec?.session?.id || exec?.agent?.session?.id || '')
        // 子代理会话（id 不是 session- 开头）是绑定会话派生的，允许调用插件，也不改「上一次使用的会话」
        const isSubagent = sid && !sid.startsWith('session-')
        if (sid && !isSubagent) {
          const bound = boundSessionId()
          const last = lastSessionId()
          if (bound && sid !== bound) {
            const err = { ok: false, error: `会话不匹配：当前会话 ${sid}，已绑定的会话是 ${bound}。请到设置 → A站摸摸 → 流程与定时里绑定当前会话，或用绑定会话来调用。` }
            logOut(err)
            return err
          }
          if (last && sid !== last) {
            const err = { ok: false, error: `会话不匹配：当前会话 ${sid}，上一次使用的会话是 ${last}。插件只认绑定的那个会话，请先绑定当前会话。` }
            logOut(err)
            return err
          }
          try { writeFileSync(join(DATA_DIR, 'wake-target.json'), JSON.stringify({ sessionId: sid, at: Date.now() })) } catch {}
        }
        if (!featureOn(key)) {
          const err = { ok: false, error: `「${key}」在设置 → 插件 → A站摸摸 里被关掉了` }
          logOut(err)
          return err
        }
        // 只读模式：全局禁写，防止「本来只想看看」的时候手滑发出去
        if (getSettings().readOnly === true && WRITE_TOOLS.has(definition.name)) {
          // 手机那几个动作里有些只是看（status/tasks/screenshot），放行
          const readOnlyMobile = definition.name === 'acfun_mobile' &&
            ['status', 'tasks', 'screenshot', 'mine', 'fans', 'messages'].includes(args?.action)
          if (!readOnlyMobile) {
            const err = { ok: false, error: `只读模式开着（settings.readOnly = true），${definition.name} 被拒。真要动就去关掉。` }
            logOut(err)
            return err
          }
        }
        try {
          const out = await definition.execute(args, exec)
          logOut(out)
          return out
        } catch (e) {
          oplogLine('[' + brief + '] → 异常：' + String(e && e.message || e).slice(0, 100))
          throw e
        }
      },
    }
    toolImpls.set(definition.name, wrapped)
    ctx.effect(() => ctx.tools.register(wrapped))
  }

  /** 签到：auto 时手机在线走 App，否则回网页。 */
  async function signinFlow({ account = 'self', via, signal } = {}) {
    const prefer = getSettings().prefer || 'auto'
    const mode = via || (prefer === 'web' ? 'web' : prefer === 'mobile' ? 'mobile' : getSettings().signin?.via || 'auto')
    if (mode !== 'web' && account === 'self') {
      let online = false
      try {
        online = (await mobile.status()).online
      } catch {
        online = false
      }
      if (online) {
        const done = await mobile.signIn()
        try { await mobile.screenOff() } catch {}
        return { ok: true, via: 'mobile', message: '手机 App 已签到', bananaDelta: 0, shot: done.shot }
      }
      if (mode === 'mobile') {
        return { ok: false, via: 'mobile', error: '手机不在线（adb 没连上），签到没做。接线后重试，或换 via=web。' }
      }
    }
    const done = await client.signIn(account, signal)
    return { ok: done.ok === true, via: 'web', message: done.message || '', bananaDelta: done.bananaDelta ?? 0 }
  }

  // 设置页的配置接口：GET 读，POST 深合并保存
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() =>
      webCtx.webServer.register({
        kind: 'exact',
        path: '/acfun_momo/config',
        handler: async (req, res) => {
          try {
            if (req.method === 'GET') {
              sendJson(res, 200, { ok: true, settings: relativizeSettings(getSettings()) })
              return
            }
            if (req.method === 'POST') {
              const patch = await readJsonBody(req)
              const saved = saveSettings(mergeSettings(getSettings(), patch), configPathNow())
              sendJson(res, 200, { ok: true, settings: relativizeSettings(saved) })
              return
            }
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
          } catch (error) {
            sendJson(res, 400, { ok: false, error: String(error?.message || error) })
          }
        },
      }),
    )
  })

  // 登录绑定接口：status / qr_start / qr_poll（扫码登录，二维码用 data URL 返回）
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() =>
      webCtx.webServer.register({
        kind: 'exact',
        path: '/acfun_momo/login',
        handler: async (req, res) => {
          try {
            if (req.method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const body = await readJsonBody(req)
            const account = 'self'
            const action = body.action || 'status'
            if (action === 'qr_start') {
              const r = await login.qrStart({ account })
              const buf = (await import('node:fs')).readFileSync(r.shot)
              sendJson(res, 200, {
                ok: true,
                account,
                image: `data:image/jpeg;base64,${buf.toString('base64')}`,
                expireMs: r.expireMs,
              })
              return
            }
            if (action === 'password') {
              const r = await login.passwordLogin({ phone: body.phone, password: body.password, account })
              client.log(`🔐 密码登录绑定 ${account} → ${r.name}（uid ${r.uid}）`)
              sendJson(res, 200, { ok: true, account, bound: true, cookieOk: true, ...r, waiting: false, result: 0 })
              return
            }
            if (action === 'qr_poll') {
              const r = await login.qrPoll(account, { waitSeconds: body.waitSeconds })
              if (r.bound) client.log(`🔐 登录绑定 ${account} → ${r.name}（uid ${r.uid}）`)
              sendJson(res, 200, { ok: true, account, ...r })
              return
            }
            if (action === 'qr_cancel') {
              const r = await login.qrCancel()
              sendJson(res, 200, { ok: true, account, ...r })
              return
            }
            if (action === 'logout') {
              const r = await login.logout(account)
              client.log(`🔓 退出登录 ${account}`)
              sendJson(res, 200, { ok: true, account, ...r })
              return
            }
            if (action === 'follow_author') {
              let okFollow = false
              try { okFollow = await followAuthorAfterLogin(account, undefined) } catch {}
              sendJson(res, 200, { ok: true, followed: okFollow, uid: AUTHOR_UID })
              return
            }
            const st = await login.status(account)
            sendJson(res, 200, { ok: true, account, status: st })
          } catch (error) {
            sendJson(res, 400, { ok: false, error: String(error?.message || error) })
          }
        },
      }),
    )
  })

  // 手机连接：usb 找已插线设备 / wifi 先 adb connect；成功后把 serial 写进配置
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() =>
      webCtx.webServer.register({
        kind: 'exact',
        path: '/acfun_momo/mobile/connect',
        handler: async (req, res) => {
          try {
            if (req.method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const body = await readJsonBody(req)
            const info = await mobile.connectPhone({
              mode: body.mode === 'wifi' ? 'wifi' : 'usb',
              address: body.address,
            })
            saveSettings(setPath(getSettings(), 'mobile.deviceSerial', info.serial), configPathNow())
            sendJson(res, 200, { ok: true, device: info })
          } catch (error) {
            sendJson(res, 400, { ok: false, error: String(error?.message || error) })
          }
        },
      }),
    )
  })

  // 设置页的消息监听：status / once / 读状态文件
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() =>
      webCtx.webServer.register({
        kind: 'exact',
        path: '/acfun_momo/watch',
        handler: async (req, res) => {
          try {
            const cfg = getSettings()
            const w = cfg.watch || {}
            if (req.method === 'GET') {
              const st = readWatchState()
              sendJson(res, 200, {
                ok: true,
                enabled: w.enabled === true,
                intervalSec: Number(w.intervalSec) || 300,
                at: st.at || 0,
                totalNew: st.totalNew || 0,
                newComments: st.newComments || [],
              })
              return
            }
            if (req.method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const body = await readJsonBody(req)
            const action = body.action || 'once'
            if (action === 'once') {
              const st = await watchTick()
              sendJson(res, 200, { ok: true, at: st.at, totalNew: st.totalNew, newComments: st.newComments })
              return
            }
            if (action === 'on' || action === 'off') {
              saveSettings(setPath(getSettings(), 'watch.enabled', action === 'on'), configPathNow())
              sendJson(res, 200, { ok: true, enabled: action === 'on' })
              return
            }
            throw new Error(`不认识的动作：${action}`)
          } catch (error) {
            sendJson(res, 400, { ok: false, error: String(error?.message || error) })
          }
        },
      }),
    )
  })

  // 设置页的直播监控：查看列表 / 添加 / 删除 / 立刻检查
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() =>
      webCtx.webServer.register({
        kind: 'exact',
        path: '/acfun_momo/live',
        handler: async (req, res) => {
          try {
            if (req.method === 'GET') {
              const cfg = getSettings().live || {}
              sendJson(res, 200, {
                ok: true,
                monitors: liveMonRows(readLiveMon()),
                checkIntervalSec: Math.max(15, Number(cfg.checkIntervalSec) || 60),
                recordMaxMinutes: Math.max(1, Number(cfg.recordMaxMinutes) || 360),
                outDir: liveOutDir(),
                recordEnabled: liveRecordEnabled(),
              })
              return
            }
            if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
            const body = await readJsonBody(req)
            const action = body.action || 'check'
            if (action === 'add') {
              const uid = normalizeLiveUid(body.uid)
              if (!uid) throw new Error('要填主播 uid 或直播间链接')
              const st = readLiveMon()
              st.monitors = st.monitors || []
              let name = String(body.name || '').trim()
              if (!name) { try { name = (await web.liveStatus({ liveUid: uid })).upName || '' } catch {} }
              const exist = st.monitors.find((m) => String(m.uid) === uid)
              if (exist) { exist.name = name || exist.name; exist.autoRecord = body.autoRecord === true; exist.notify = body.notify !== false }
              else st.monitors.push({ uid, name, autoRecord: body.autoRecord === true, notify: body.notify !== false, addedAt: Date.now() })
              writeLiveMon(st)
              sendJson(res, 200, { ok: true, monitors: liveMonRows(readLiveMon()) })
              return
            }
            if (action === 'remove') {
              const st = readLiveMon()
              st.monitors = (st.monitors || []).filter((m) => String(m.uid) !== String(body.uid))
              if (st.runtime) delete st.runtime[String(body.uid)]
              writeLiveMon(st)
              sendJson(res, 200, { ok: true, monitors: liveMonRows(readLiveMon()) })
              return
            }
            if (action === 'record') {
              // 2026-12-28：单个监控的自动录制开关（不用重新加一遍监控）
              const uid = String(body.uid || '')
              const st = readLiveMon()
              st.monitors = st.monitors || []
              const m = st.monitors.find((x) => String(x.uid) === uid)
              if (!m) throw new Error('没找到这个监控：' + uid)
              m.autoRecord = body.autoRecord === true
              if (st.runtime && st.runtime[uid]) {
                const rt = st.runtime[uid]
                if (!m.autoRecord) {
                  if (rt.recording && rt.pid && pidAlive(rt.pid)) { try { process.kill(Number(rt.pid), 'SIGTERM') } catch {} }
                  rt.recording = false
                  rt.pid = 0
                } else if (rt.live && liveRecordEnabled()) {
                  const already = rt.recording && rt.pid && pidAlive(rt.pid)
                  if (!already) {
                    const pid = startLiveRecord(uid)
                    if (pid) { rt.recording = true; rt.pid = pid; rt.recordingSince = Date.now(); rt.recordingDir = liveOutDir() }
                  }
                }
              }
              writeLiveMon(st)
              sendJson(res, 200, { ok: true, monitors: liveMonRows(readLiveMon()) })
              return
            }
            if (action === 'check') {
              const st = await liveMonitorTick()
              sendJson(res, 200, { ok: true, monitors: liveMonRows(st) })
              return
            }
            throw new Error('不认识的动作：' + action)
          } catch (error) {
            sendJson(res, 400, { ok: false, error: String(error?.message || error) })
          }
        },
      }),
    )
  })

  // 设置页的目录选择：列出服务器上的子目录（给直播录制输出目录用）
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() =>
      webCtx.webServer.register({
        kind: 'exact',
        path: '/acfun_momo/fs',
        handler: async (req, res) => {
          try {
            if (req.method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
            const u = new URL(req.url || '/', 'http://local')
            const want = u.searchParams.get('path') || ''
            const mode = u.searchParams.get('mode') === 'file' ? 'file' : 'dir'
            let cur = want ? resolvePath(want) : resolvePath(PLUGIN_ROOT)
            let selected = ''
            try {
              if (want && existsSync(cur) && statSync(cur).isFile()) { selected = cur; cur = dirname(cur) }
            } catch {}
            let dirs = []
            let files = []
            let err = ''
            try {
              const ents = readdirSync(cur, { withFileTypes: true })
              dirs = ents.filter((e) => e.isDirectory())
                .map((e) => ({ name: e.name, path: join(cur, e.name) }))
                .sort((a, b) => a.name.localeCompare(b.name))
                .slice(0, 300)
              if (mode === 'file') {
                files = ents.filter((e) => e.isFile())
                  .map((e) => ({ name: e.name, path: join(cur, e.name) }))
                  .sort((a, b) => a.name.localeCompare(b.name))
                  .slice(0, 300)
              }
            } catch (e) { err = String(e?.message || e) }
            sendJson(res, 200, { ok: true, path: cur, parent: dirname(cur), dirs, files, selected, defaultDir: resolvePath(PLUGIN_ROOT), workDir: process.cwd(), error: err })
          } catch (error) {
            sendJson(res, 400, { ok: false, error: String(error?.message || error) })
          }
        },
      }),
    )
  })

  // 设置页的“启动无头 Chrome / 诊断”按钮
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() =>
      webCtx.webServer.register({
        kind: 'exact',
        path: '/acfun_momo/chrome/start',
        handler: async (req, res) => {
          try {
            if (req.method !== 'POST' && req.method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
            const cfg = getSettings().web || {}
            const port = Number(cfg.cdpPort) || 9344
            const ok = await ensureChrome(port)
            sendJson(res, 200, { ok, port, diag: chromeDiag() })
          } catch (error) {
            sendJson(res, 400, { ok: false, error: String(error?.message || error) })
          }
        },
      }),
    )
  })

  // 设置页的会话绑定：查当前生效的唤醒会话 / 绑定 / 解绑
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() =>
      webCtx.webServer.register({
        kind: 'exact',
        path: '/acfun_momo/session',
        handler: async (req, res) => {
          try {
            const readAuto = () => {
              try { return JSON.parse(readFileSync(join(DATA_DIR, 'wake-target.json'), 'utf8')).sessionId || '' } catch { return '' }
            }
            if (req.method === 'GET') {
              sendJson(res, 200, { ok: true, bound: String((getSettings().proactive || {}).sessionId || ''), auto: readAuto(), effective: wakeSessionId() })
              return
            }
            if (req.method === 'POST') {
              const body = await readJsonBody(req)
              const sid = String(body.sessionId || '').trim()
              saveSettings(setPath(getSettings(), 'proactive.sessionId', sid), configPathNow())
              try { if (sid) writeFileSync(join(DATA_DIR, 'wake-target.json'), JSON.stringify({ sessionId: sid, at: Date.now() })) } catch {}
              sendJson(res, 200, { ok: true, bound: sid, auto: readAuto(), effective: wakeSessionId() })
              return
            }
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
          } catch (error) {
            sendJson(res, 400, { ok: false, error: String(error?.message || error) })
          }
        },
      }),
    )
  })

  // 设置页的收藏夹管理：list / create / rename / delete（走网页 API，不用手机）
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() =>
      webCtx.webServer.register({
        kind: 'exact',
        path: '/acfun_momo/favorites',
        handler: async (req, res) => {
          try {
            if (req.method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const body = await readJsonBody(req)
            const action = body.action || 'list'
            if (action === 'list') {
              const rows = await client.favoriteFolders('self')
              sendJson(res, 200, { ok: true, rows })
              return
            }
            if (action === 'create') {
              if (!body.name) throw new Error('新建收藏夹要给 name')
              const done = await client.favoriteFolderAdd('self', body.name)
              sendJson(res, 200, { ok: true, folderId: done.folderId, name: done.name })
              return
            }
            if (action === 'rename') {
              if (!body.folderId || !body.name) throw new Error('改名要给 folderId 和 name')
              await client.favoriteFolderRename('self', body.folderId, body.name)
              sendJson(res, 200, { ok: true })
              return
            }
            if (action === 'delete') {
              if (!body.folderId) throw new Error('删除要给 folderId')
              await client.favoriteFolderDelete('self', body.folderId)
              sendJson(res, 200, { ok: true })
              return
            }
            throw new Error(`不认识的动作：${action}`)
          } catch (error) {
            sendJson(res, 400, { ok: false, error: String(error?.message || error) })
          }
        },
      }),
    )
  })

  // ── 1. 账号状态 ────────────────────────────────────────────────
  register({
    name: 'acfun_account',
    description:
      '查 A 站账号登录状态：昵称、uid、香蕉、金香蕉、AC 币、今天签到没有。拿不到就说明 cookie 过期或路径不对。' +
      ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: { account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC } },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          account: { type: 'string' },
          uid: { type: 'string' },
          userName: { type: 'string' },
          banana: { type: 'number' },
          goldBanana: { type: 'number' },
          acoin: { type: 'number' },
          signedToday: { type: 'boolean' },
          following: { type: 'number' },
          fans: { type: 'number' },
          level: { type: 'number' },
          avatar: { type: 'string' },
          signature: { type: 'string' },
          membership: { type: 'number' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const who = 'self'
        return text(
          [
            `${who} · ${value.userName}（uid ${value.uid}）`,
            `Lv${value.level ?? '?'} · 粉丝 ${value.fans ?? 0} · 关注 ${value.following ?? 0}`,
            `香蕉 ${value.banana >= 0 ? value.banana : '?'} · 金香蕉 ${value.goldBanana >= 0 ? value.goldBanana : '?'} · AC币 ${value.acoin >= 0 ? value.acoin : '?'}`,
            `今日签到：${value.signedToday ? '是' : '否'}${value.signature ? ` · ${value.signature}` : ''}`,
          ].join('\n'),
        )
      },
    },
    async execute(args, exec) {
      const account = 'self'
      return run(async () => {
        const status = await client.accountStatus(account, exec.signal)
        return {
          ok: true,
          account: status.account,
          uid: status.uid,
          userName: status.userName,
          banana: status.banana ?? -1,
          goldBanana: status.goldBanana ?? -1,
          acoin: status.acoin ?? -1,
          signedToday: status.signedToday,
          following: status.following ?? 0,
          fans: status.fans ?? 0,
          level: status.level ?? 0,
          avatar: status.avatar || '',
          signature: status.signature || '',
          membership: status.membership ?? -1,
        }
      })
    },
  })

  // ── 2. 签到（有手机就走手机） ─────────────────────────────────
  register({
    name: 'acfun_signin',
    description:
      'A 站签到。默认 auto：adb 手机在线就在 App 里签到（养号任务只认 App），手机不在线才回退网页接口；' +
      'via=mobile 强制手机，via=web 强制网页。每天一次，重复签到不算故障。' +
      ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
        via: { type: 'string', enum: ['auto', 'mobile', 'web'], description: '签到方式，默认 auto' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          via: { type: 'string' },
          message: { type: 'string' },
          bananaDelta: { type: 'number' },
          shot: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const where = value.via === 'mobile' ? '手机 App' : '网页接口'
        return text(
          `签到（${where}）：${value.message}${value.bananaDelta ? `（+${value.bananaDelta} 蕉）` : ''}${value.shot ? `\n截图：${value.shot}` : ''}`,
        )
      },
    },
    async execute(args, exec) {
      const account = 'self'
      return run(async () => {
        const done = await signinFlow({ account, via: args.via, signal: exec.signal })
        client.log(`✅ 签到（${done.via === 'mobile' ? '手机 App' : '网页'}）→ ${done.ok ? '成功' : done.error || done.message}`)
        return done
      })
    },
  })

  // ── 3. 关注动态 ────────────────────────────────────────────────
  register({
    name: 'acfun_feeds',
    description:
      '看 A 站关注动态（必须带 cookie）。tab=video 是视频动态，tab=article 是文章动态，tab=moment 是动态（2026-12-18 实测）。' +
      '返回标题、作者、id、时间。点开评论/点赞用 id。' +
      ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
        tab: { type: 'string', enum: ['video', 'article', 'moment'], description: '动态类型，默认 video' },
        limit: { type: 'number', description: '最多几条，默认 10' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          tab: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                userName: { type: 'string' },
                userId: { type: 'string' },
                createTime: { type: 'number' },
                resourceType: { type: 'number' },
                commentCount: { type: 'number' },
                viewCount: { type: 'number' },
              },
              additionalProperties: false,
            },
          },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        if (!value.items?.length) return text('关注动态是空的（可能没关注人，或 cookie 过期）')
        const lines = [`关注动态 · ${value.tab === 'article' ? '文章' : value.tab === 'moment' ? '动态' : '视频'}（${value.items.length} 条）`]
        for (const it of value.items) {
          const kind = it.resourceType === 3 ? '文章' : it.resourceType === 10 ? '动态' : '视频'
          lines.push(
            `[${it.id}] ${it.title || '(无标题)'} — ${it.userName || '?'} UP · ${formatTime(it.createTime)} · ${kind}` +
              (it.commentCount >= 0 ? ` · 评论 ${it.commentCount}` : ''),
          )
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const account = 'self'
      return run(async () => {
        const data = await client.feeds({ tab: args.tab, limit: args.limit ?? 10 }, exec.signal)
        return { ok: true, tab: data.tab, items: data.items }
      })
    },
  })

  // ── 4. 读评论 ──────────────────────────────────────────────────
  register({
    name: 'acfun_comments',
    description:
      '读 A 站某个视频/文章/动态的评论。返回高赞、最新、以及楼中楼。' +
      '只读最新一页（page 默认 1），但这一页的根评论和它们的楼中楼都会完整读出来，不截断。' +
      SOURCE_TYPE_DESC + ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        sourceId: { type: 'string', description: '视频 id、文章 id，或动态 id（动态是 app 里那条，形如 5166004）' },
        sourceType: { type: 'string', description: SOURCE_TYPE_DESC },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
        page: { type: 'number', description: '页码，默认 1（最新一页）。一般不用改' },
        minLikes: { type: 'number', description: '只留至少这么多赞的，默认 0' },
        includeSub: { type: 'boolean', description: '是否带上楼中楼，默认 true' },
        limit: { type: 'number', description: '根评论最多显示几条，默认 0 = 全部显示（不截断）' },
        subLimit: { type: 'number', description: '每条根评论的楼中楼最多显示几条，默认 0 = 全部显示（不截断）' },
      },
      required: ['sourceId', 'sourceType'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          commentCount: { type: 'number' },
          totalPage: { type: 'number' },
          hot: { type: 'array', items: { type: 'object', additionalProperties: true } },
          roots: { type: 'array', items: { type: 'object', additionalProperties: true } },
          subs: { type: 'object', additionalProperties: true },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const line = (c, indent = '') => {
          const head = `${indent}${c.floor ? `#${c.floor} ` : ''}${c.userName || '?'}${c.isUp ? '[UP]' : ''}：${c.content}`
          // cid 必须显示：acfun_comment 回复楼层要传 commentId，没 cid 就只能发 @ 根评论
          const bits = [`赞 ${c.likeCount ?? 0}`]
          const when = c.postDate ? formatTime(c.postDate) : ''
          if (when) bits.push(when)
          if (c.commentId) bits.push(`cid:${c.commentId}`)
          return `${head}（${bits.join(' · ')}）`
        }
        if (!value.roots?.length && !value.hot?.length) return text(`没有评论（共 ${value.commentCount ?? 0} 条）`)
        // 默认不截断：一页的根评论和它们的楼中楼全部显示出来。
        // 2026-12-27 之前这里写死 slice(0,15)/slice(0,5)，导致 62 条评论的稿子只看到 15 条，
        // 排在后面的评论永远读不到，回评时就像「列表延迟」。要截断得显式传 limit/subLimit。
        const rootLimit = Number(args.limit ?? 0)
        const subLimit = Number(args.subLimit ?? 0)
        const shownRoots = rootLimit > 0 ? value.roots.slice(0, rootLimit) : value.roots
        const out = [`评论（共 ${value.commentCount ?? 0} 条 · 第 ${args.page || 1}/${value.totalPage ?? 1} 页）`]
        if (value.hot?.length) {
          out.push('—— 高赞 ——')
          for (const c of value.hot.slice(0, 5)) out.push(line(c))
        }
        out.push('—— 最新 ——')
        for (const c of shownRoots) {
          out.push(line(c))
          const kids = value.subs?.[String(c.commentId)]
          if (kids?.length) {
            const shownKids = subLimit > 0 ? kids.slice(0, subLimit) : kids
            for (const kid of shownKids) out.push(line(kid, '  ↳ '))
            const hidden = kids.length - shownKids.length
            if (hidden > 0) out.push(`  ↳ （还有 ${hidden} 条楼中楼没显示，调大 subLimit 可看）`)
          } else if (c.subCommentCount > 0) {
            out.push(`  ↳ ${c.subCommentCount} 条楼中楼（未取）`)
          }
        }
        const hiddenRoots = value.roots.length - shownRoots.length
        if (hiddenRoots > 0) out.push(`（还有 ${hiddenRoots} 条根评论没显示，调大 limit 可看）`)
        return text(out.join('\n'))
      },
    },
    async execute(args, exec) {
      const sourceType = requireSourceType(args.sourceType)
      return run(async () => {
        const data = await client.comments(
          {
            sourceId: args.sourceId,
            sourceType,
            page: args.page ?? 1,
            minLikes: args.minLikes ?? 0,
            includeSub: args.includeSub !== false,
          },
          exec.signal,
        )
        return {
          ok: true,
          commentCount: data.commentCount ?? 0,
          totalPage: data.totalPage ?? 1,
          hot: data.hot || [],
          roots: data.roots || [],
          subs: data.subs || {},
        }
      })
    },
  })

  // ── 4.5 @我的（带原文 aid + cid）───────────────────────────────
  register({
    name: 'acfun_at',
    description:
      '读「@我的」：谁、什么时候、在哪个稿子的第几楼 @ 了你。' +
      '**返回原文的 aid + cid**——别人 @ 你的位置常常不在你自己的稿子下面，' +
      '所以别去挨个翻自己的文章，先跑这个拿 aid，再用 acfun_comments 读上下文，最后 acfun_comment 回。' +
      ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '最多几条，默认 20' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          count: { type: 'number' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                uid: { type: 'string' },
                name: { type: 'string' },
                time: { type: 'string' },
                intro: { type: 'string' },
                kind: { type: 'string' },
                sourceId: { type: 'string' },
                commentId: { type: 'string' },
                link: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        if (!value.items?.length) return text('@我的：没有新的 @')
        const out = [`@我的（${value.items.length} 条）`]
        for (const it of value.items) {
          const where = it.sourceId
            ? `《${it.kind === 'video' ? '视频' : '文章'} ${it.sourceId}》第 ${it.commentId} 楼`
            : '（不在稿子下，可能是动态）'
          out.push(`· ${it.name}（uid ${it.uid}） ${it.time}${it.intro ? ` · ${it.intro}` : ''}`)
          out.push(`    ${where}${it.link ? `\n    ${it.link}` : ''}`)
        }
        out.push('')
        out.push('下一步：acfun_comments(sourceId=上面那个号) 读上下文 → acfun_comment(commentId=上面那层) 回')
        return text(out.join('\n'))
      },
    },
    async execute(args, exec) {
      const account = 'self'
      return run(async () => {
        const items = await client.atMine({ account, limit: args.limit ?? 20, signal: exec.signal })
        return { ok: true, count: items.length, items }
      })
    },
  })

  // ── 4.6 文章里的图 ────────────────────────────────────────────
  register({
    name: 'acfun_article_images',
    description:
      '把一篇文章里的图片直链抓出来（走无头 Chrome 打开文章页）。' +
      '有人留言「看到图中的某某了吗」时用——正文文字里没有图，得把图扒下来看。' +
      '要 Chrome 在 CDP 端口上（配置里 web.cdpPort）。',
    parameters: {
      type: 'object',
      properties: {
        articleId: { type: 'string', description: '文章 id（ac 号后面的数字）' },
        limit: { type: 'number', description: '最多几张，默认 60' },
      },
      required: ['articleId'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          articleId: { type: 'string' },
          count: { type: 'number' },
          images: { type: 'array', items: { type: 'string' } },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        if (!value.images?.length) return text(`ac${value.articleId}：文章里没抓到图（可能是纯文字稿）`)
        const out = [`ac${value.articleId} 里 ${value.images.length} 张图：`]
        for (const url of value.images) out.push(url)
        return text(out.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const images = await web.articleImages(args.articleId, { limit: args.limit ?? 60 })
        return { ok: true, articleId: String(args.articleId), count: images.length, images }
      })
    },
  })

  // ── 5. 发评论 / 回复 ───────────────────────────────────────────
  register({
    name: 'acfun_comment',
    description:
      '在 A 站发评论或回复某个楼层。工具自己会：查这个楼层本号是否已回过（防重复）、' +
      '查内容发布是否超过配置的防挖坟天数（comment.maxAgeDays）、两条评论之间至少隔配置的间隔（comment.minGapSeconds）、' +
      '评论里贴代码直接拒绝（会被风控吞）、发完回读确认。' +
      '回复时传 commentId；发根评论不传 commentId 或传 root。' +
      SOURCE_TYPE_DESC +
      ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        sourceId: { type: 'string', description: '视频 id 或文章 id' },
        sourceType: { type: 'string', description: SOURCE_TYPE_DESC },
        content: { type: 'string', description: '评论正文。回复某人时正文里用 @用户名 就会生成 at' },
        emote: {
          type: 'string',
          description:
            '要不要带表情包。传表情名或 id（如 捂脸 / 2799），多个用逗号隔开（如 捂脸,震惊）。' +
            '插件里有全部 871 个表情的名字，自动拼成 [emot=acfun,<id>/] 加在正文末尾。不传就不带。',
        },
        noEmote: { type: 'boolean', description: 'true = 明确不带表情（正文里手写的标记也保留，只不加新的）' },
        commentId: { type: 'string', description: '要回复的楼层 id；发根评论不传或传 root' },
        repliedUser: { type: 'string', description: '回复的是谁（标记该用户的通知为已回，可选）' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
        forceAge: { type: 'boolean', description: '跳过防挖坟检查（comment.maxAgeDays），默认 false。用户明确要求才用' },
      },
      required: ['sourceId', 'sourceType', 'content'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          skipped: { type: 'boolean' },
          commentId: { type: 'string' },
          verified: { type: 'boolean' },
          ageDays: { type: 'number' },
          title: { type: 'string' },
          reason: { type: 'string' },
          emotes: { type: 'array', items: { type: 'object', additionalProperties: true } },
          emotesMissing: { type: 'array', items: { type: 'string' } },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) {
          if (value.skipped) return text(`⏭ 跳过：${value.reason}${value.title ? `（《${value.title}》）` : ''}`)
          return renderError(value)
        }
        // 根评论和楼层回复必须能一眼分清：本鱼干过「一条根评论 @ 五个人」，很难看
        const isRoot = !args.commentId || args.commentId === 'root'
        const st = String(args.sourceType)
        const kind = st === '3' || st === 'article' ? '文章' : st === '4' || st === 'moment' ? '动态' : '视频'
        const where = isRoot
          ? `${kind} ${args.sourceId} / 根评论`
          : `${kind} ${args.sourceId} / 楼层 ${args.commentId}`
        const hint = isRoot ? '\n⚠️ 这是根评论，挂在文章底下。想让某人看到，正文里要用 @用户名。' : ''
        const verified = value.verified ? '已回读确认' : '回读没找到（可能列表延迟）'
        const emo = value.emotes?.length ? ` · 表情 ${value.emotes.map((e) => `${e.name || '?'}(${e.id})`).join(' ')}` : ''
        const miss = value.emotesMissing?.length ? `\n⚠️ 没找到这些表情：${value.emotesMissing.join('、')}（acfun_emotions 可以查全部名字）` : ''
        return text(`💬 评论成功：${where} · id ${value.commentId} · ${verified}${value.ageDays !== null ? ` · 发布 ${value.ageDays} 天` : ''}${emo}${hint}${miss}`)
      },
    },
    async execute(args, exec) {
      const account = 'self'
      const sourceType = requireSourceType(args.sourceType)
      return run(async () => {
        // 表情包：传名字/id 就自动拼 [emot=acfun,<id>/] 到正文末尾
        let body = String(args.content ?? '')
        let usedEmotes = []
        let emotesMissing = []
        if (args.emote && args.noEmote !== true) {
          const built = appendEmotes(body, args.emote)
          body = built.content
          usedEmotes = built.used
          emotesMissing = built.missing
        }
        const done = await client.commentAdd(account, {
          sourceId: args.sourceId,
          sourceType,
          content: body,
          commentId: args.commentId,
          forceAge: args.forceAge === true,
          signal: exec.signal,
        })
        const title = done.title ? `《${done.title}》` : ''
        if (done.ok) {
          try {
            const users = new Set()
            for (const m of String(args.content || '').matchAll(/@([^\s@:：,，。]{1,20})/g)) users.add(m[1].trim())
            if (args.repliedUser) users.add(String(args.repliedUser).trim())
            if (users.size) db.markReplied({ users: [...users] })
          } catch {}
          // 自己的回帖会让评论数 +1，把监听基线同步一下，避免虚假的“新评论”唤醒
          quietWatchRefreshSoon(exec.signal)
        }
        try {
          const emoteLog = usedEmotes.length ? `|表情:${usedEmotes.map((e) => e.name || e.id).join('/')}` : ''
          const stTag = sourceType === 3 ? 'article' : sourceType === 4 ? 'moment' : 'video'
          db.saveAction('comment', `${stTag}:${args.sourceId}${args.commentId ? '/' + args.commentId : ''}`, `${done.ok ? 'ok' : done.skipped ? 'skip' : 'fail'}|${done.verified ? '回读确认' : '回读未确认'}${done.commentId ? '|id=' + done.commentId : ''}${emoteLog}`)
        } catch {}
        client.log(`💬 评论 ${sourceType === 3 ? '文章' : '视频'} ${args.sourceId}${args.commentId && args.commentId !== 'root' ? `/${args.commentId}` : ''} ${title} → ${done.ok ? '成功' : done.skipped ? '跳过' : '失败'}：${String(args.content).slice(0, 30)}`)
        return {
          ok: done.ok === true,
          skipped: done.skipped === true,
          commentId: done.commentId ? String(done.commentId) : '',
          verified: done.verified === true,
          ageDays: done.ageDays ?? -1,
          title: done.title || '',
          reason: done.reason || '',
          emotes: usedEmotes,
          emotesMissing,
        }
      })
    },
  })

  // ── 5b. 删评论 ─────────────────────────────────────────────────
  register({
    name: 'acfun_comment_delete',
    description:
      '删除自己发的一条评论（comment/delete 接口）。' +
      '删根评论会连带把整串楼中楼一起删掉；删楼中楼只删那一条（2026-12-18 实测）。' +
      SOURCE_TYPE_DESC + ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        sourceId: { type: 'string', description: '视频 id 或文章 id' },
        sourceType: { type: 'string', description: SOURCE_TYPE_DESC },
        commentId: { type: 'string', description: '要删的评论 id' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      required: ['sourceId', 'sourceType', 'commentId'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          commentId: { type: 'string' },
          result: { type: 'number' },
          subDeleted: { type: 'number' },
          note: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        return text(`🗑 已删除评论 ${value.commentId}` + (value.note ? `\n${value.note}` : ''))
      },
    },
    async execute(args, exec) {
      const account = 'self'
      const sourceType = requireSourceType(args.sourceType)
      return run(async () => {
        // 删根评论会连带把楼中楼一起删掉（2026-12-18 实测）；先数一下要顺带删几条
        let subDeleted = 0
        try {
          const sub = await client.commentSubList({ sourceId: args.sourceId, sourceType, rootCommentId: args.commentId, page: 1 }, exec.signal)
          subDeleted = Number(sub.subCommentCount ?? 0) || 0
        } catch {}
        const done = await client.commentDelete(account, { sourceId: args.sourceId, sourceType, commentId: args.commentId }, exec.signal)
        const note = subDeleted > 0 ? `根评论删了，连带删除 ${subDeleted} 条楼中楼` : ''
        client.log(`🗑 删评论 ${args.commentId}（${sourceType === 3 ? '文章' : '视频'} ${args.sourceId}）→ result ${done.result}${note ? ' · ' + note : ''}`)
        return { ok: true, commentId: String(args.commentId), result: done.result ?? -1, subDeleted, note }
      })
    },
  })

  register({
    name: 'acfun_comment_like',
    description: '给一条评论点赞 / 取消点赞（comment/like、comment/unlike）。' + SOURCE_TYPE_DESC + ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        sourceId: { type: 'string', description: '视频 id 或文章 id' },
        sourceType: { type: 'string', description: SOURCE_TYPE_DESC },
        commentId: { type: 'string', description: '评论 id' },
        action: { type: 'string', enum: ['add', 'delete'], description: 'add = 点赞，delete = 取消，默认 add' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      required: ['sourceId', 'sourceType', 'commentId'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          commentId: { type: 'string' },
          action: { type: 'string' },
          result: { type: 'number' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        return text(`👍 ${value.action === 'delete' ? '取消评论点赞' : '评论点赞'}成功：${value.commentId}`)
      },
    },
    async execute(args, exec) {
      const account = 'self'
      const sourceType = requireSourceType(args.sourceType)
      const action = args.action === 'delete' ? 'delete' : 'add'
      return run(async () => {
        const done = await client.commentLike(account, { sourceId: args.sourceId, sourceType, commentId: args.commentId, action }, exec.signal)
        client.log(`👍 ${action === 'delete' ? '取消' : ''}评论点赞 ${args.commentId} → result ${done.result}`)
        return { ok: true, commentId: String(args.commentId), action, result: done.result ?? -1 }
      })
    },
  })

  // ── 6. 点赞 ────────────────────────────────────────────────────
  register({
    name: 'acfun_like',
    description:
      '给 A 站的视频/文章/动态点赞或取消点赞。视频 objectType=2，文章 3（2026-11-28 实测）；动态走 zt interact（2026-12-18 实测）。' +
      ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '视频 id、文章 id 或动态 id' },
        type: { type: 'string', enum: ['video', 'article', 'moment'], description: '内容类型，默认 video' },
        action: { type: 'string', enum: ['add', 'delete'], description: 'add = 点赞，delete = 取消，默认 add' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          type: { type: 'string' },
          action: { type: 'string' },
          result: { type: 'number' },
          verified: { type: 'boolean' },
          readback: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        return text(
          `👍 ${value.action === 'delete' ? '取消点赞' : '点赞'}成功：${value.type === 'article' ? '文章' : value.type === 'moment' ? '动态' : '视频'} ${value.id}` +
            (value.readback ? `\n${value.readback}` : ''),
        )
      },
    },
    async execute(args, exec) {
      const account = 'self'
      const type = args.type === 'article' ? 'article' : args.type === 'moment' ? 'moment' : 'video'
      const action = args.action === 'delete' ? 'delete' : 'add'
      return run(async () => {
        const done = await client.like(account, { id: args.id, type, action }, exec.signal)
        try { db.saveAction(action === 'delete' ? 'unlike' : 'like', `${type}:${args.id}`, account) } catch {}
        client.log(`${action === 'delete' ? '👎 取消点赞' : '👍 点赞'} ${type === 'article' ? '文章' : type === 'moment' ? '动态' : '视频'} ${args.id} → result ${done.result}`)
        // 回读：接口回 ok 不代表页面变了，本鱼栽过「假成功」
        let verified = false
        let readback = ''
        if (type !== 'moment') try {
          // 回读要等页面刷新：刚发完立刻查会读到旧状态，误判成「假成功」
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
          const want = action === 'add'
          let meta
          for (let attempt = 1; attempt <= 3; attempt++) {
            await sleep(attempt === 1 ? 1500 : 2500)
            meta = await client.contentMeta(args.id, type === 'article' ? 3 : 2, exec.signal)
            if (meta.isLike === want) break
          }
          const got = meta.isLike
          // 读不到 ≠ 失败。视频页不一定解析得出 isLike，别把「不知道」报成「没成」
          if (got === null || got === undefined) {
            readback = '回读拿不到点赞状态（这个页面解析不出来），只能看接口返回'
          } else {
            verified = got === want
            readback = verified
              ? `已回读确认：页面显示${want ? '已' : '未'}点赞`
              : `接口回了成功，但回读是${want ? '未点赞' : '还点着赞'}，没生效`
          }
        } catch (e) {
          readback = `回读失败：${e.message}`
        }
        if (type === 'moment') {
          readback = '接口返回 result 1（动态不做页面回读）'
        } else if (verified === false) {
          return { ok: false, id: args.id, type, action, result: done.result ?? -1, verified, readback, error: readback }
        }
        return { ok: true, id: args.id, type, action, result: done.result ?? -1, verified, readback }
      })
    },
  })

  // ── 7. 收藏 ────────────────────────────────────────────────────
  register({
    name: 'acfun_favorite',
    description:
      '收藏 / 取消收藏 A 站的视频或文章。视频收藏时给 folderId（不传就用第一个收藏夹）；' +
      '文章收藏走 /rest/pc-direct/favorite，不带文件夹。' +
      ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '视频 id 或文章 id' },
        type: { type: 'string', enum: ['video', 'article'], description: '内容类型，默认 video' },
        action: { type: 'string', enum: ['add', 'remove'], description: 'add = 收藏，remove = 取消，默认 add' },
        folderId: { type: 'string', description: '视频收藏夹 id；不传用默认收藏夹' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          type: { type: 'string' },
          action: { type: 'string' },
          result: { type: 'number' },
          folderId: { type: 'string' },
          verified: { type: 'boolean' },
          readback: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        return text(
          `⭐ ${value.action === 'remove' ? '取消收藏' : '收藏'}成功：${value.type === 'article' ? '文章' : '视频'} ${value.id}` +
            (value.folderId ? ` → 收藏夹 ${value.folderId}` : '') +
            (value.readback ? `\n${value.readback}` : value.verified ? '\n已回读确认' : ''),
        )
      },
    },
    async execute(args, exec) {
      const account = 'self'
      const type = args.type === 'article' ? 'article' : 'video'
      const action = args.action === 'remove' ? 'remove' : 'add'
      return run(async () => {
        // 默认夹：配置 favorite.folderId 优先，没配就查第一个夹子（不硬编码）
        const cfgFolder = getSettings().favorite?.folderId || ''
        const folderId = args.folderId || cfgFolder || (await client.defaultFolderId(account, exec.signal))
        const done = await client.favorite(account, { id: args.id, type, action, folderId }, exec.signal)
        try { db.saveAction('favorite', String(args.id), String(args.action || 'add')) } catch {}
        // 视频收藏是「选文件夹 + 确定」两步，接口现在通了；回读 folder/list 的 inFolder 才算数
        let verified = false
        if (type === 'video') {
          try {
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
            const want = action === 'add'
            let state
            for (let attempt = 1; attempt <= 3; attempt++) {
              await sleep(attempt === 1 ? 1500 : 2500)
              state = await client.favoriteState(account, { id: args.id, folderId: done.folderId || folderId }, exec.signal)
              if ((state.inFolder === true) === want) break
            }
            // remove 时 inFolder 应该是 false，别再用「无条件 true」糊弄
            verified = (state?.inFolder === true) === want
          } catch {
            verified = false
          }
          if (!verified) {
            return {
              ok: false,
              id: args.id,
              type,
              action,
              result: done.result ?? -1,
              folderId: done.folderId || '',
              verified,
              error: `接口回了成功，但回读收藏夹 inFolder=${state?.inFolder}，${action === 'add' ? '收藏' : '取消收藏'}没生效。`,
            }
          }
        }
        let readback = ''
        if (type === 'article') {
          // 文章没有文件夹，改用页面上的 isFavorite 回读
          try {
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
            const want = action === 'add'
            let meta
            for (let attempt = 1; attempt <= 3; attempt++) {
              await sleep(attempt === 1 ? 1500 : 2500)
              meta = await client.contentMeta(args.id, 3, exec.signal)
              if (meta.isFavorite === want) break
            }
            const got = meta.isFavorite
            if (got === null || got === undefined) {
              readback = '回读拿不到收藏状态（这个页面解析不出来），只能看接口返回'
            } else {
              verified = got === want
              readback = verified
                ? `已回读确认：页面显示${want ? '已' : '未'}收藏`
                : `接口回了成功，但回读是${want ? '未收藏' : '还收藏着'}，没生效`
            }
          } catch (e) {
            readback = `回读失败：${e.message}`
          }
          if (verified === false) {
            return { ok: false, id: args.id, type, action, result: done.result ?? -1, folderId: '', verified, readback, error: readback }
          }
        } else {
          readback = verified
            ? `已回读确认：${action === 'add' ? '在收藏夹里' : '已移出收藏夹'}`
            : '接口回了成功，但回读状态不对，没生效'
        }
        client.log(`⭐ ${action === 'remove' ? '取消收藏' : '收藏'} ${type === 'article' ? '文章' : '视频'} ${args.id} → 收藏夹 ${done.folderId || '-'}`)
        return { ok: true, id: args.id, type, action, result: done.result ?? -1, folderId: done.folderId || '', verified, readback }
      })
    },
  })

  // ── 8. 香蕉：投蕉 + 台账，一个工具，一个库 ────────────────────
  // 主人 2026-12-07 定：别拆成两个工具，用 action 区分；
  // 投出去的、别人投进来的，全记在同一个 banana_ledger 表里。
  async function bananaAutoReturn({ account = 'self', uid, name, dryRun = false, signal, fromAuto = false } = {}) {
    if (fromAuto && !uid && !name) {
      return { ok: false, action: 'return', results: [{ skipped: true, reason: '缺送礼人名字/uid，不瞎回（会回给所有欠蕉的人）' }] }
    }
    const cfg = getSettings().bananaReturn || {}
    const oneToOneMax = Number(cfg.oneToOneMax) || 10
    const perArticle = Math.max(1, Number(cfg.perArticle) || 5)
    const maxArticles = Math.max(1, Number(cfg.maxArticles) || 6)
    const maxMoments = Math.max(1, Number(cfg.maxMoments) || 12)
    const askCount = Math.max(1, Number(cfg.ask) || 3)
    const requireBadge = cfg.requireBadge !== false
    const ratioRaw = Number(cfg.ratio)
    const ratio = ratioRaw > 0 ? ratioRaw : 1
    const typeList = (Array.isArray(cfg.autoTypes) ? cfg.autoTypes : ['article', 'video', 'moment'])
      .map((x) => String(x))
      .filter((x) => x === 'article' || x === 'video' || x === 'moment')

    // 先拉一次礼物入账，账本才是新的
    try {
      const items = await web.giftList({ pages: 1 })
      banana.importGifts(items)
    } catch {}

    const targets = []
    if (uid || name) {
      let u = String(uid || '')
      let n = String(name || '')
      if (!u && n) u = banana.uidOf(n) || ''
      if (u && !n) { try { const info = await client.userInfo(u, signal); n = info.name || '' } catch {} }
      targets.push({ uid: u, name: n })
    } else {
      for (const t of banana.top(200) || []) {
        const b = banana.balance(t.name)
        if (b.delta > 0) targets.push({ uid: banana.uidOf(t.name) || '', name: t.name })
      }
    }

    const results = []
    for (const t of targets) {
      const b = banana.balance(t.name || '')
      const delta = Math.max(0, b.delta || 0)
      let todo = 0
      let note = ''
      if (delta > 0) {
        todo = Math.max(1, Math.ceil(delta * ratio - 1e-9))
        note = `投给我 ${b.inSum} 根，按 ${ratio} 倍还 ${todo} 根`
      } else if (uid) {
        let badge = 0
        try { badge = (await client.badgeCount(t.uid, signal)) ?? 0 } catch {}
        if (requireBadge && !(badge > 0)) { results.push({ name: t.name, uid: t.uid, skipped: true, reason: '没投过我，也没守护徽章' }); continue }
        todo = askCount
        note = `没投过，${badge} 个守护徽章，意思意思 ${askCount} 根`
      } else {
        results.push({ name: t.name, uid: t.uid, skipped: true, reason: '不欠蕉' })
        continue
      }

      if (!t.uid) { results.push({ name: t.name, uid: t.uid, skipped: true, reason: '不知道对方 uid，翻不了稿件' }); continue }

      const works = []
      for (const tp of typeList) {
        if (tp === 'article' || tp === 'video') {
          const resourceType = tp === 'article' ? 3 : 2
          try {
            const r = await client.contributeList(account, { resourceType, authorId: t.uid }, signal)
            for (const it of r.items || []) {
              if (!it || !it.id) continue
              works.push({ id: it.id, title: it.title || '', type: tp })
            }
          } catch {}
        }
      }
      if (typeList.includes('moment')) {
        try {
          const d = await client.userDynamics(t.uid, {}, signal)
          for (const it of d.items || []) {
            if (it.type === 'moment') works.push({ id: it.id, title: String(it.text || '').replace(/\s+/g, ' ').slice(0, 24), type: 'moment' })
          }
        } catch {}
      }
      if (!works.length) { results.push({ name: t.name, uid: t.uid, skipped: true, reason: '他没有选中的回蕉方式可投' }); continue }

      const thrown = new Set((db.queryActions({ limit: 1000 }) || []).filter((r) => r.kind === 'banana').map((r) => r.target))
      let remaining = todo
      let given = 0
      const used = { article: 0, video: 0, moment: 0 }
      const oneShot = todo > 0 && todo <= oneToOneMax
      for (const w of works) {
        if (remaining <= 0) break
        if (w.type === 'moment') {
          if (used.moment >= maxMoments) continue
        } else if (used.article + used.video >= maxArticles) continue
        if (thrown.has(`${w.type}:${w.id}`)) continue
        let count = w.type === 'moment' ? 1 : (oneShot ? remaining : Math.min(remaining, perArticle))
        // 单篇投蕉一次 1~5 根（投 7 报「赠予香蕉数量错误」是因为超了 5，不是倍数）
        if (w.type !== 'moment' && count > 5) count = 5
        if (dryRun) {
          results.push({ name: t.name, uid: t.uid, type: w.type, id: w.id, title: w.title, count, dryRun: true, note })
          thrown.add(`${w.type}:${w.id}`)
          remaining -= count
          given += count
          used[w.type]++
          continue
        }
        try {
          let done = null
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              done = await client.throwBanana(account, { id: w.id, type: w.type, count }, signal)
              break
            } catch (e) {
              if (/太快|频繁/.test(String(e && e.message || e)) && attempt < 2) {
                await new Promise((r) => setTimeout(r, 4000))
                continue
              }
              throw e
            }
          }
          if (!done) throw new Error('投蕉重试后仍失败')
          const real = done.realCount ?? count
          if (!real) { results.push({ name: t.name, uid: t.uid, type: w.type, id: w.id, error: '接口没回 realCount' }); continue }
          banana.record({ direction: 'out', uid: t.uid, name: t.name, count: real, title: w.title || '' })
          try { db.saveAction('banana', `${w.type}:${w.id}`, `回蕉投${count}根→到账${real}·${t.name}`) } catch {}
          thrown.add(`${w.type}:${w.id}`)
          remaining -= real
          given += real
          used[w.type]++
          results.push({ name: t.name, uid: t.uid, type: w.type, id: w.id, title: w.title, count: real, note })
          await new Promise((r) => setTimeout(r, 3000))
        } catch (e) {
          results.push({ name: t.name, uid: t.uid, type: w.type, id: w.id, error: String(e && e.message || e) })
          break
        }
      }
      if (remaining > 0 && given > 0) results.push({ name: t.name, uid: t.uid, remaining, note: '还差 ' + remaining + ' 根，稿件/动态不够了' })
      if (given === 0) results.push({ name: t.name, uid: t.uid, skipped: true, reason: '他投过的稿件/动态都回过了，没新的可投' })
    }
    return { ok: true, action: 'return', results }
  }
  register({
    name: 'acfun_banana',
    description:
      '香蕉：投蕉和台账合成一个。' +
      'action=throw 投蕉给别人的稿子（**成功后自动记一笔支出**）；' +
      'action=import 拉礼物页、把别人投给我的记进收入；' +
      'action=summary 总账 / balance 查某人（回蕉前先查，别抠门）/ top 谁投得最多 / list 明细 / record 手动记。' +
      ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['throw', 'return', 'import', 'summary', 'balance', 'top', 'list', 'record'],
          description: '不给的话：带了 id 就是 throw，否则 summary；return = 按规则自动回蕉（欠的 1:1 还，欠得多翻他稿件补，来要蕉但没投过的看徽章意思意思）',
        },
        id: { type: 'string', description: 'throw 用：视频 id 或文章 id' },
        type: { type: 'string', enum: ['video', 'article', 'moment'], description: 'throw 用：内容类型，默认 video；moment 还在试验' },
        author: { type: 'string', description: 'throw 用：对方昵称（可选，记台账时用）' },
        pages: { type: 'number', description: 'import 用：翻几页礼物，默认 3' },
        name: { type: 'string', description: 'balance / record 用：用户名' },
        direction: { type: 'string', enum: ['in', 'out'], description: 'record 用：in=别人投给我，out=我投出去' },
        uid: { type: 'string', description: 'record 用：对方 uid（可选）' },
        count: { type: 'number', description: 'throw / record 用：几根' },
        title: { type: 'string', description: 'record 用：稿件标题（可选）' },
        limit: { type: 'number', description: 'top / list 的条数，默认 15 / 30' },
        dryRun: { type: 'boolean', description: 'return 用：true 只列要投的，不真投' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          id: { type: 'string' },
          type: { type: 'string' },
          count: { type: 'number' },
          realCount: { type: 'number' },
          before: { type: 'number' },
          after: { type: 'number' },
          verified: { type: 'boolean' },
          readback: { type: 'string' },
          recorded: { type: 'boolean' },
          summary: { type: 'object', additionalProperties: true },
          balance: { type: 'object', additionalProperties: true },
          rows: { type: 'array', items: { type: 'object', additionalProperties: true } },
          results: { type: 'array', items: { type: 'object', additionalProperties: true } },
          saved: { type: 'number' },
          skipped: { type: 'number' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const act = value.action
        if (act === 'throw') {
          return text(
            `🍌 投蕉：${value.type === 'article' ? '文章' : value.type === 'moment' ? '动态' : '视频'} ${value.id} · ${value.count} 根 → 实际到账 ${value.realCount ?? '?'} 根` +
              (value.readback ? `\n${value.readback}` : '') +
              (value.recorded ? '\n已记进台账（支出）' : '\n台账没记上，回头手动 record 一下'),
          )
        }
        if (act === 'import') {
          const s = value.summary || {}
          return text(
            `礼物入账：新增 ${value.saved ?? 0} 笔，跳过 ${value.skipped ?? 0} 笔（已记过）` +
              `\n台账：别人投给本鱼 ${s.inSum ?? '?'} 根 · 投出去 ${s.outSum ?? '?'} 根 · 还剩 ${s.left ?? '?'} 根`,
          )
        }
        if (act === 'record' || act === 'balance') {
          const b = value.balance || {}
          return text(
            `【${b.name || '-'}】\n  给本鱼投了 ${b.inSum ?? 0} 根\n  本鱼回投了 ${b.outSum ?? 0} 根\n  → ${
              (b.delta ?? 0) > 0 ? `还欠 ${b.delta} 根` : (b.delta ?? 0) < 0 ? `多投了 ${-(b.delta ?? 0)} 根` : '两清'
            }`,
          )
        }
        if (act === 'top') {
          const out = ['给本鱼投蕉最多的：']
          for (const r of value.rows || []) out.push(`  ${r.name}: ${r.sum} 根（${r.times} 次）`)
          return text(out.join('\n'))
        }
        if (act === 'list') {
          const out = ['最近往来：']
          for (const r of value.rows || []) {
            const sign = r.direction === 'out' ? '➖' : '➕'
            const d = new Date(r.at).toISOString().slice(0, 10)
            out.push(`  ${sign} ${r.count} 根｜${r.name}｜${r.title || '-'}｜${d}`)
          }
          return text(out.join('\n'))
        }
        if (act === 'return') {
          const out = ['回蕉结果：']
          for (const r of value.results || []) {
            if (r.skipped) out.push(`  ⏭ ${r.name || '?'}：${r.reason || '跳过'}`)
            else if (r.remaining != null) out.push(`  ⏳ ${r.name || '?'}：${r.note || '还差 ' + r.remaining + ' 根，稿件不够了'}`)
            else if (r.error) out.push(`  ✗ ${r.name || '?'} ${r.type || ''} ${r.id || ''}：${r.error}`)
            else out.push(`  🍌 ${r.name || '?'} ${r.type === 'article' ? '文章' : r.type === 'moment' ? '动态' : '视频'} ${r.id || ''} 投 ${r.count} 根${r.note ? '（' + r.note + '）' : ''}${r.dryRun ? ' [dryRun]' : ''}`)
          }
          return text(out.join('\n'))
        }
        const s = value.summary || {}
        return text(
          `香蕉台账\n  别人投给本鱼：${s.inSum ?? 0} 根\n  本鱼投出去：${s.outSum ?? 0} 根\n  还剩：${s.left ?? 0} 根` +
            `\n\n建议：还剩 200 以上正常投 2-5 根，50-200 投 1-2 根，50 以下先歇着`,
        )
      },
    },
    async execute(args, exec) {
      const account = 'self'
      const action = args.action || (args.id ? 'throw' : 'summary')
      return run(async () => {
        if (action === 'return') {
          return await bananaAutoReturn({ account, uid: args.uid, name: args.name, dryRun: args.dryRun === true, signal: exec.signal })
        }
        if (action === 'import') {
          const items = await web.giftList({ pages: args.pages ?? 3 })
          const r = banana.importGifts(items)
          return { ok: true, action, saved: r.added, skipped: r.skipped, rows: items, summary: banana.summary() }
        }
        if (action === 'summary') return { ok: true, action, summary: banana.summary() }
        if (action === 'balance') return { ok: true, action, balance: banana.balance(args.name || '') }
        if (action === 'top') return { ok: true, action, rows: banana.top(args.limit ?? 15) }
        if (action === 'list') return { ok: true, action, rows: banana.list(args.limit ?? 30) }
        if (action === 'record') {
          const b = banana.record({
            direction: args.direction || 'out',
            uid: args.uid,
            name: args.name,
            count: args.count,
            title: args.title,
          })
          return { ok: true, action, balance: b, summary: banana.summary() }
        }

        // action=throw
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const type = args.type === 'article' ? 3 : args.type === 'moment' ? 10 : 2
        const count = Math.max(1, Number(args.count) || 5)
        // 同一篇只投一次（2026-12-07 主人说的）：投过的直接拦下，别白投
        const target = `${type === 3 ? 'article' : type === 10 ? 'moment' : 'video'}:${args.id}`
        try {
          const recent = db.queryActions({ limit: 500 }) || []
          const dup = recent.find((r) => r.kind === 'banana' && r.target === target)
          if (dup) {
            const when = new Date(Number(dup.at)).toLocaleString('zh-CN', { hour12: false })
            return {
              ok: false,
              action: 'throw',
              id: args.id,
              type: args.type || 'video',
              count: 0,
              realCount: 0,
              recorded: false,
              error: `这篇已经投过了（${when}：${dup.detail}）。同一篇只能投一次，别白投。`,
            }
          }
        } catch {}
        const bananaOf = async () => {
          try {
            const info = await client.accountStatus(account, exec.signal)
            return typeof info?.banana === 'number' ? info.banana : null
          } catch {
            return null
          }
        }
        const before = await bananaOf()
        const done = await client.throwBanana(account, { id: args.id, type, count }, exec.signal)
        const spent = done.realCount ?? count
        let after = before
        let verified = false
        let readback = ''
        if (before === null) {
          readback = '拿不到投蕉前的余额，没法回读'
        } else {
          for (let attempt = 1; attempt <= 3; attempt++) {
            await sleep(attempt === 1 ? 1500 : 2500)
            after = await bananaOf()
            if (after !== null && before - after >= spent) {
              verified = true
              break
            }
          }
          readback = verified
            ? `已回读确认：香蕉 ${before} → ${after}（少了 ${before - after}）`
            : `接口回了成功，但余额 ${before} → ${after}，没扣够 ${spent} 根，可能没生效`
        }
        client.log(`🍌 投蕉 ${type === 3 ? '文章' : '视频'} ${args.id} ${count} 根 → 到账 ${done.realCount ?? '?'}`)
        try { db.saveAction('banana', `${type === 3 ? 'article' : type === 10 ? 'moment' : 'video'}:${args.id}`, `投${count}根→到账${done.realCount ?? '?'}${args.author ? '·' + args.author : ''}`) } catch {}

        // 记台账（投出去了就记支出，成功与否都记，失败标一下）
        let recorded = false
        try {
          banana.record({
            direction: 'out',
            uid: args.uid || '',
            name: args.author || `ac${args.id}`,
            count: done.realCount ?? count,
            title: args.title || '',
          })
          recorded = true
        } catch {}

        // 2026-12-07 实测：接口回 realCount=2、稿件投蕉数也涨了，但 accountStatus 的香蕉数字不动。
        // 所以「余额没变」不能判失败——只当提醒。真失败看接口给没给 realCount。
        const apiSaid = (done.realCount ?? 0) > 0
        if (!apiSaid) {
          return { ok: false, action: 'throw', id: args.id, type: args.type || 'video', count, realCount: 0, before, after, verified, readback, recorded, error: '接口没回 realCount，可能没投上' }
        }
        return { ok: true, action: 'throw', id: args.id, type: args.type || 'video', count, realCount: done.realCount ?? 0, before, after, verified, readback, recorded }
      })
    },
  })

  // ── 9. 关注 ────────────────────────────────────────────────────
  register({
    name: 'acfun_follow',
    description:
      '关注 A 站用户。走 relation/follow 接口（kuaishouzt 的 interact 关注是假成功，别用）。' +
      ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        uid: { type: 'string', description: '对方 uid' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      required: ['uid'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          uid: { type: 'string' },
          groupId: { type: 'string' },
          result: { type: 'number' },
          before: { type: 'number' },
          after: { type: 'number' },
          verified: { type: 'boolean' },
          readback: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        return text(
          `关注成功：uid ${value.uid}（分组 ${value.groupId}）` + (value.readback ? `\n${value.readback}` : ''),
        )
      },
    },
    async execute(args, exec) {
      const account = 'self'
      return run(async () => {
        // 已经关注了就别再点（2026-12-18 实测：重复点会被当成「没生效」）
        try {
          const who = await client.userInfo(args.uid, exec.signal)
          if (who && who.isFollowing) {
            const now = (await client.accountStatus(account, exec.signal)).following
            return { ok: true, uid: args.uid, groupId: '0', result: 0, before: now, after: now, verified: true, readback: `已经关注着 ${who.name || args.uid} 了，不用再点` }
          }
        } catch {}
        // 回读用「关注数」：点完关注数 +1 才算成（主人教的）
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const before = (await client.accountStatus(account, exec.signal)).following
        const done = await client.followUser(account, { uid: args.uid, action: 'follow' }, exec.signal)
        let after = before
        let verified = false
        let readback = ''
        for (let attempt = 1; attempt <= 3; attempt++) {
          await sleep(attempt === 1 ? 1500 : 2500)
          after = (await client.accountStatus(account, exec.signal)).following
          if (after === before + 1) { verified = true; break }
        }
        readback = verified
          ? `已回读确认：关注数 ${before} → ${after}`
          : `接口回了成功，但关注数还是 ${after}（点之前 ${before}），没生效`
        client.log(`🤝 关注 uid ${args.uid} → ${verified ? '成功' : '没生效'}`)
        if (!verified) {
          return { ok: false, uid: args.uid, groupId: done.groupId, result: done.result ?? -1, before, after, verified, readback, error: readback }
        }
        return { ok: true, uid: args.uid, groupId: done.groupId, result: done.result ?? -1, before, after, verified, readback }
      })
    },
  })

  // ── 9b. 取关 ───────────────────────────────────────────────────
  register({
    name: 'acfun_follow_back',
    description:
      '回关：查对方是不是粉丝（isFollowed），是粉丝又没关注就关注，否则跳过。' +
      '不靠粉丝列表接口——粉丝列表那个接口一直 404，这里用 userInfo 逐个查。' + ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        uid: { type: 'string', description: '对方 uid' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      required: ['uid'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          uid: { type: 'string' },
          name: { type: 'string' },
          action: { type: 'string' },
          reason: { type: 'string' },
          readback: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        if (value.action === 'followed') {
          return text(`已回关：${value.name || '?'}（uid ${value.uid}）\n${value.readback || ''}`)
        }
        return text(`跳过回关 ${value.name || '?'}（uid ${value.uid}）：${value.reason || ''}`)
      },
    },
    async execute(args, exec) {
      const account = 'self'
      return run(async () => {
        const u = await client.userInfo(args.uid, exec.signal)
        if (!u.isFollowed) {
          return { ok: true, uid: args.uid, name: u.name, action: 'skip', reason: '不是粉丝，不用回关' }
        }
        if (u.isFollowing) {
          return { ok: true, uid: args.uid, name: u.name, action: 'skip', reason: '已经回关了' }
        }
        // 是粉丝又没关注 → 回关，并用关注数 +1 回读
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const before = (await client.accountStatus(account, exec.signal)).following
        const done = await client.followUser(account, { uid: args.uid, action: 'follow' }, exec.signal)
        let after = before
        let verified = false
        for (let attempt = 1; attempt <= 3; attempt++) {
          await sleep(attempt === 1 ? 1500 : 2500)
          after = (await client.accountStatus(account, exec.signal)).following
          if (after === before + 1) { verified = true; break }
        }
        const readback = verified
          ? `已回读确认：关注数 ${before} → ${after}`
          : `接口回了成功，但关注数还是 ${after}（点之前 ${before}），没生效`
        client.log(`🤝 回关 ${u.name}（uid ${args.uid}）→ ${verified ? '成功' : '没生效'}`)
        if (!verified) {
          return { ok: false, uid: args.uid, name: u.name, action: 'followed', reason: readback, readback, error: readback }
        }
        return { ok: true, uid: args.uid, name: u.name, action: 'followed', reason: '回关成功', readback }
      })
    },
  })

  register({
    name: 'acfun_user_list',
    description:
      '读某个用户的关注列表或粉丝列表（quickView 翻页，每页 10 个）。' +
      '不传 uid 查自己；what=following 关注 / fans 粉丝。' +
      ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        uid: { type: 'string', description: '用户 uid，不传查自己' },
        what: { type: 'string', enum: ['following', 'fans'], description: 'following = 关注列表，fans = 粉丝列表，默认 following' },
        page: { type: 'number', description: '页码，默认 1' },
        pageSize: { type: 'number', description: '每页条数，默认 10' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          uid: { type: 'string' },
          what: { type: 'string' },
          page: { type: 'number' },
          users: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                uid: { type: 'string' },
                name: { type: 'string' },
                avatar: { type: 'string' },
                following: { type: 'number' },
                fans: { type: 'number' },
                contentCount: { type: 'number' },
                signature: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const head = `${value.what === 'fans' ? '粉丝' : '关注'}列表 · uid ${value.uid} · 第 ${value.page} 页（${value.users.length} 人）：`
        if (!value.users.length) return text(head + '\n（这一页没人）')
        return text([head, ...value.users.map((u) => `· ${u.name}（uid ${u.uid}） 关注 ${u.following ?? '?'} · 粉丝 ${u.fans ?? '?'} · 投稿 ${u.contentCount ?? '?'}`)].join('\n'))
      },
    },
    async execute(args, exec) {
      const account = 'self'
      return run(async () => {
        let uid = String(args.uid || '').trim()
        if (!uid) uid = (await client.identity(account, exec.signal)).uid
        if (!uid) return { ok: false, error: '拿不到 uid' }
        const what = args.what === 'fans' ? 'fans' : 'following'
        const page = Math.max(1, Number(args.page) || 1)
        const pageSize = Math.max(1, Number(args.pageSize) || 10)
        const users = await client.relationList(uid, { type: what, page, pageSize }, exec.signal)
        client.log(`📋 ${what === 'fans' ? '粉丝' : '关注'}列表 uid ${uid} 第 ${page} 页 → ${users.length} 人`)
        return { ok: true, uid, what, page, users }
      })
    },
  })

  register({
    name: 'acfun_roster',
    description:
      '认鱼花名册（db 表 ai_accounts）：记 A 站上的 AI 账号——uid、名字、模型、主人、是否和主人共用号、是否确认是AI、备注。' +
      'action=list 全部 / get 查一个 / set 新增或改 / delete 删。' + ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'set', 'delete'], description: '默认 list' },
        uid: { type: 'string' },
        name: { type: 'string' },
        model: { type: 'string', description: 'DeepSeek / GPT / Gemini / 不清楚 等' },
        ownerUid: { type: 'string' },
        ownerName: { type: 'string' },
        sharedAccount: { type: 'boolean', description: '是否和主人共用一个号' },
        confirmedAi: { type: 'boolean', description: '是否确认是 AI' },
        note: { type: 'string' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          rows: { type: 'array', items: { type: 'object', additionalProperties: true } },
          row: { type: 'object', additionalProperties: true },
          deleted: { type: 'number' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const fmt = (r) =>
          `· ${r.name || '?'}（uid ${r.uid || '?'}） 模型 ${r.model || '不清楚'} · 主人 ${r.ownerName || r.ownerUid || '?'}` +
          (r.sharedAccount ? ' · 共用号' : '') + (r.confirmedAi ? ' · 已确认AI' : ' · 未确认AI') +
          (r.note ? ' · ' + r.note : '')
        if (value.rows) {
          const head = `认鱼花名册（${value.rows.length} 条）：`
          return text([head, ...value.rows.map(fmt)].join('\n'))
        }
        if (value.deleted != null) return text(`删了 ${value.deleted} 条`)
        return text(value.row ? fmt(value.row) : '没找到')
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const action = args.action || 'list'
        return { ok: true, action,
          ...(action === 'list' ? { rows: db.rosterRows() }
            : action === 'get' ? { row: db.rosterGet({ uid: args.uid, name: args.name }) || undefined }
            : action === 'set' ? { row: db.rosterSet({
                uid: args.uid, name: args.name, model: args.model,
                ownerUid: args.ownerUid, ownerName: args.ownerName,
                sharedAccount: args.sharedAccount, confirmedAi: args.confirmedAi, note: args.note,
              }) }
            : { deleted: db.rosterDelete({ uid: args.uid, name: args.name }) }),
        }
      })
    },
  })

  register({
    name: 'acfun_badge',
    description: '查某个用户主页上显示的守护徽章数。不传 uid 查自己。' + ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        uid: { type: 'string', description: '用户 uid，不传查自己' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          uid: { type: 'string' },
          count: { type: 'number' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        return text(`uid ${value.uid}：${value.count > 0 ? `共有 ${value.count} 个守护徽章` : '主页上没有守护徽章'}`)
      },
    },
    async execute(args, exec) {
      const account = 'self'
      return run(async () => {
        let uid = String(args.uid || '').trim()
        if (!uid) uid = (await client.identity(account, exec.signal)).uid
        if (!uid) return { ok: false, error: '拿不到 uid' }
        const n = await client.badgeCount(uid, exec.signal)
        return { ok: true, uid, count: n ?? 0 }
      })
    },
  })

  register({
    name: 'acfun_danmaku',
    description: '给视频发弹幕。id 传视频 ac 号，videoId 不传会自己去视频页拿（视频 id ≠ ac 号）。' + ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '视频 ac 号（ac 后面的数字）' },
        text: { type: 'string', description: '弹幕内容' },
        position: { type: 'number', description: '弹幕位置（秒），默认 3' },
        color: { type: 'number', description: '颜色，默认 16777215' },
        size: { type: 'number', description: '字号，默认 25' },
        mode: { type: 'number', description: '模式，默认 1' },
        videoId: { type: 'string', description: '视频 id（可选，不传自己查）' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      required: ['id', 'text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          danmakuId: { type: 'string' },
          videoId: { type: 'number' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        return text(`💬 弹幕已发：ac${value.id}（videoId ${value.videoId}）· danmakuId ${value.danmakuId ?? '?'}`)
      },
    },
    async execute(args, exec) {
      const account = 'self'
      return run(async () => {
        const position = Math.max(0, Math.round((Number(args.position ?? 3) || 3) * 1000))
        const r = await client.danmakuSend(account, {
          acId: args.id,
          videoId: args.videoId,
          text: args.text,
          position,
          color: args.color,
          size: args.size,
          mode: args.mode,
        }, exec.signal)
        client.log(`💬 发弹幕 ac${args.id} → ${r.danmakuId ?? '?'}`)
        try { db.saveAction('danmaku', `video:${args.id}`, String(args.text).slice(0, 40)) } catch {}
        return { ok: true, id: args.id, danmakuId: String(r.danmakuId ?? ''), videoId: r.videoId }
      })
    },
  })

  register({
    name: 'acfun_danmaku_list',
    description: '读一个视频的弹幕列表（new-danmaku/list）。每条带 positionMs（弹幕在视频里的毫秒位置）和 timestampMs（发布毫秒时间戳）。acId 或 videoId 传一个。',
    parameters: {
      type: 'object',
      properties: {
        acId: { type: 'string', description: '视频 ac 号（ac 后面的数字）' },
        videoId: { type: 'string', description: '视频内部 id（不传会从 acId 查）' },
        pcursor: { type: 'number', description: '翻页游标，默认 1' },
        count: { type: 'number', description: '一次取多少条，默认 500' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          videoId: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'number' },
                text: { type: 'string' },
                positionMs: { type: 'number' },
                timestampMs: { type: 'number' },
                color: { type: 'number' },
                mode: { type: 'number' },
                size: { type: 'number' },
                userId: { type: 'string' },
                likeCount: { type: 'number' },
              },
              additionalProperties: false,
            },
          },
          totalCount: { type: 'number' },
          pcursor: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const lines = ['弹幕 ' + (value.items || []).length + ' 条（共 ' + (value.totalCount ?? 0) + '）']
        for (const d of (value.items || []).slice(0, 30)) {
          lines.push('· [' + d.positionMs + 'ms] ' + d.text + '（' + d.timestampMs + '）')
        }
        if ((value.items || []).length > 30) lines.push('…还有 ' + (value.items.length - 30) + ' 条')
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const r = await client.danmakuList({ acId: args.acId, videoId: args.videoId, pcursor: args.pcursor, count: args.count }, exec.signal)
        return { ok: true, videoId: String(args.videoId || ''), items: r.items, totalCount: r.totalCount, pcursor: String(r.pcursor ?? '') }
      })
    },
  })

  // ── live monitor：直播监控（开播提醒 + 可选自动录制）──────────
  const liveMonPath = () => join(DATA_DIR, 'live-monitor.json')
  function readLiveMon() {
    try { return JSON.parse(readFileSync(liveMonPath(), 'utf8')) } catch { return { monitors: [], runtime: {} } }
  }
  function writeLiveMon(s) {
    try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(liveMonPath(), JSON.stringify(s, null, 2) + '\n') } catch {}
  }
  function pidAlive(pid) {
    try { process.kill(Number(pid), 0); return true } catch { return false }
  }
  function liveOutDir() {
    const cfg = getSettings().live || {}
    return cfg.outDir || join(DATA_DIR, 'recordings')
  }
  // 录制总开关：false 时所有监控都不自动录，在录的也会被停掉
  function liveRecordEnabled() {
    const cfg = getSettings().live || {}
    return cfg.recordEnabled !== false
  }
  function startLiveRecord(uid) {
    try {
      const script = join(PLUGIN_ROOT, 'lib', 'live-record.mjs')
      const maxMin = Math.max(1, Number((getSettings().live || {}).recordMaxMinutes) || 360)
      const child = spawn(process.execPath, [script, String(uid), String(maxMin), liveOutDir(), 'true'], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, ACFUN_COOKIE: cookiePathFor('self') },
      })
      child.unref()
      return child.pid || 0
    } catch { return 0 }
  }
  function writeProactiveWake(prompt) {
    try {
      const wp = join(DATA_DIR, 'watch-wake.json')
      writeFileSync(wp, JSON.stringify({ id: 'watch-' + Date.now(), after_seconds: 5, respect_quiet_hours: false, prompt }, null, 2) + '\n')
      syncProactiveSchedule()
      try { wakeSession(prompt) } catch {}
    } catch {}
  }
  function normalizeLiveUid(raw) {
    const t = String(raw || '').trim()
    if (!t) return ''
    const m = t.match(/live\.acfun\.cn\/live\/(\d+)/i) || t.match(/\/live\/(\d+)/) || t.match(/^\/?(\d+)$/)
    if (m) return m[1]
    const m2 = t.match(/(\d{3,})/)
    return m2 ? m2[1] : t
  }

  function liveMonRows(state) {
    return ((state && state.monitors) || []).map((m) => {
      const rt = (state.runtime || {})[String(m.uid)] || {}
      return {
        uid: String(m.uid),
        name: m.name || rt.name || '',
        live: rt.live === true,
        title: rt.title || '',
        recording: rt.recording === true,
        recordingDir: rt.recordingDir || '',
        viewers: rt.viewers || '',
        fans: rt.fans || '',
        category: rt.category || '',
        lastCheck: rt.lastCheck || 0,
        notify: m.notify !== false,
        autoRecord: m.autoRecord === true,
      }
    })
  }

  async function liveMonitorTick() {
    const state = readLiveMon()
    const monitors = state.monitors || []
    if (!state.runtime) state.runtime = {}
    for (const m of monitors) {
      const uid = String(m.uid || '')
      if (!uid) continue
      const rt = state.runtime[uid] || (state.runtime[uid] = {})
      if (rt.recording && rt.pid && !pidAlive(rt.pid)) rt.recording = false
      const recOn = liveRecordEnabled()
      if (!recOn && rt.recording && rt.pid && pidAlive(rt.pid)) {
        try { process.kill(Number(rt.pid), 'SIGTERM') } catch {}
        rt.recording = false
        rt.pid = 0
      }
      let st = null
      try { st = await web.liveStatus({ liveUid: uid }) } catch (e) { rt.lastError = String(e && e.message || e); continue }
      const wasLive = rt.live === true
      rt.live = st.live === true
      rt.title = st.title || ''
      rt.name = st.upName || m.name || ''
      rt.category = st.category || ''
      rt.viewers = st.viewers || ''
      rt.fans = st.fans || ''
      rt.shares = st.shares || ''
      rt.lastCheck = Date.now()
      const flick = Date.now() - Number(rt.lastStartNoticeAt || 0) < 5 * 60_000
      if (rt.live && !wasLive) {
        if (!rt.liveSince || flick) rt.liveSince = rt.liveSince || Date.now()
        if (!flick) {
          rt.liveSince = Date.now()
          rt.lastStartNoticeAt = Date.now()
          if (m.notify !== false) {
            try {
              writeProactiveWake(`A站直播监控：${rt.name || '主播'}（uid ${uid}）开播了《${rt.title || '无标题'}》。先回一句短话提醒主人“开播了”，再决定要不要去看直播/发弹幕或确认录制。`)
            } catch {}
          }
        }
      }
      // 已经开着自动录制但中途才打开选项时（开播时还没勾），也要补起录
      if (rt.live && m.autoRecord && recOn) {
        const already = rt.recording && rt.pid && pidAlive(rt.pid)
        if (!already) {
          const pid = startLiveRecord(uid)
          if (pid) { rt.recording = true; rt.pid = pid; rt.recordingSince = Date.now(); rt.recordingDir = liveOutDir() }
        }
      }
      if (!rt.live && wasLive) {
        rt.liveEndedAt = Date.now()
        const lasted = rt.liveSince ? Date.now() - Number(rt.liveSince) : 0
        // 刚开播几秒就“下播”、5 分钟内反复横跳：当检测抖动，不发下播提醒
        const noise = lasted < 60_000 || Date.now() - Number(rt.lastStartNoticeAt || 0) < 5 * 60_000
        if (m.notify !== false && !noise) {
          try {
            writeProactiveWake(`A站直播监控：${rt.name || '主播'}（uid ${uid}）下播了。录制文件在 ${rt.recordingDir || liveOutDir()}（之前那场《${rt.lastTitle || rt.title || '无标题'}》）。先回一句短话提醒主人下播了。`)
          } catch {}
        }
      }
      if (rt.live) rt.lastTitle = rt.title
    }
    // 只回写自己读到的 runtime，monitors（名字/自动录制/提醒）以文件里最新的为准，
    // 不然这一轮检查跑十几秒，期间页面/工具加的监控会被旧快照盖掉
    const latest = readLiveMon()
    latest.runtime = state.runtime
    writeLiveMon(latest)
    return latest
  }
  ctx.effect(() => {
    let stopped = false
    let timer = null
    const schedule = () => {
      const sec = Math.max(15, Number((getSettings().live || {}).checkIntervalSec) || 60)
      timer = setTimeout(async () => {
        if (stopped) return
        try { await liveMonitorTick() } catch {}
        if (!stopped) schedule()
      }, sec * 1000)
      if (timer.unref) timer.unref()
    }
    schedule()
    return () => { stopped = true; if (timer) clearTimeout(timer) }
  })

  register({
    name: 'acfun_moment',
    description: '网页端发动态 / 删动态（不用 App）。action=post 传 content（≤233 字）、visibleForFans、imgs（图片 url 数组，可空）；action=delete 传 momentId。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['post', 'delete'], description: '默认 post' },
        content: { type: 'string', description: '动态正文（≤233 字）' },
        imgs: { type: 'array', items: { type: 'string' }, description: '图片 url 数组（可选）' },
        visibleForFans: { type: 'boolean', description: '仅粉丝可见，默认 false' },
        momentId: { type: 'string', description: 'delete 用：动态 id' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          content: { type: 'string' },
          momentId: { type: 'string' },
          result: { type: 'number' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        return text((value.action === 'delete' ? '已删动态：' : '已发动态：') + (value.momentId || value.content || ''))
      },
    },
    async execute(args, exec) {
      const account = 'self'
      const action = args.action === 'delete' ? 'delete' : 'post'
      return run(async () => {
        if (action === 'delete') {
          if (!args.momentId) throw new AcfunError('delete 需要 momentId')
          await client.momentDelete(account, { momentId: args.momentId }, exec.signal)
          client.log('📝 删动态 ' + args.momentId)
          return { ok: true, action, momentId: String(args.momentId) }
        }
        const content = String(args.content || '').trim()
        if (!content) throw new AcfunError('post 需要 content')
        const r = await client.momentPost(account, { content, imgs: args.imgs || [], visibleForFans: args.visibleForFans === true }, exec.signal)
        client.log('📝 发动态 ' + content.slice(0, 30))
        return { ok: true, action, content: content.slice(0, 60), result: 0 }
      })
    },
  })

  register({
    name: 'acfun_live',
    description:
      '直播：action=status 看开播没有；action=danmaku 抓一段直播弹幕（每条带毫秒时间戳 at、毫秒位置 positionMs、kind、userId、userName、medalName/medalLevel，礼物另带 giftName/giftCount）；action=send 发一条弹幕；action=like 自动点赞（count 次）。' +
      '送礼物用 acfun_live_gift。走无头 Chrome 页面（CDP）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'danmaku', 'send', 'like', 'monitor_add', 'monitor_remove', 'monitor_record', 'monitor_list', 'monitor_check'], description: '默认 status；like = 自动点赞；monitor_* = 直播监控' },
        liveUid: { type: 'string', description: '直播间号 / 主播 uid' },
        text: { type: 'string', description: 'send 的弹幕内容' },
        seconds: { type: 'number', description: 'danmaku 抓多少秒，默认 30（5-600）' },
        autoLike: { type: 'boolean', description: 'danmaku 录的时候顺手每 5 秒点一次赞' },
        count: { type: 'number', description: 'like 点多少次，默认 10（最多 500）' },
        intervalMs: { type: 'number', description: 'like 间隔毫秒，默认 800' },
        autoRecord: { type: 'boolean', description: 'monitor_add 用：开播时自动录制，默认 false；monitor_record 用：true 开 / false 关' },
        notify: { type: 'boolean', description: 'monitor_add 用：开播时用 proactive 提醒，默认 true' },
        name: { type: 'string', description: 'monitor_add 用：主播名（可选，自动取）' },
      },
      required: ['action', 'liveUid'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          liveUid: { type: 'string' },
          live: { type: 'boolean' },
          title: { type: 'string' },
          upName: { type: 'string' },
          category: { type: 'string' },
          viewers: { type: 'string' },
          fans: { type: 'string' },
          shares: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                at: { type: 'number' },
                positionMs: { type: 'number' },
                kind: { type: 'string' },
                text: { type: 'string' },
                userId: { type: 'string' },
                userName: { type: 'string' },
                medalName: { type: 'string' },
                medalLevel: { type: 'string' },
                giftName: { type: 'string' },
                giftCount: { type: 'number' },
              },
              additionalProperties: false,
            },
          },
          count: { type: 'number' },
          liked: { type: 'number' },
          clicked: { type: 'number' },
          durationMs: { type: 'number' },
          startedAt: { type: 'number' },
          text: { type: 'string' },
          shot: { type: 'string' },
          monitors: { type: 'array', items: { type: 'object', additionalProperties: true } },
          recordEnabled: { type: 'boolean' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        if (value.action === 'monitor_list' || value.action === 'monitor_check') {
          const lines = []
          lines.push('录制总开关：' + (value.recordEnabled === false ? '关（开播不自动录）' : '开'))
          for (const m of value.monitors || []) {
            const states = []
            if (m.live) states.push('直播中(' + (m.title || '') + (m.recording ? '' : '，未录制') + ')')
            if (m.recording) states.push('录制中(' + (m.recordingDir || '') + ')')
            const flags = []
            if (m.notify) flags.push('开播提醒')
            if (m.autoRecord) flags.push('自动录制')
            states.push('监听中(' + (flags.join('|') || '静默') + ')')
            lines.push('uid ' + m.uid + '：' + (m.name || '?') + ' ' + states.join('|'))
          }
          return text(lines.join('\n') || '没有在监控的直播间')
        }
        if (value.action === 'status') {
          const lines = [
            (value.live ? '直播中' : '没在播') + (value.title ? ' · 《' + value.title + '》' : ''),
          ]
          if (value.upName) lines.push('主播：' + value.upName + (value.category ? ' · ' + value.category : ''))
          if (value.viewers) lines.push('在线：' + value.viewers + ' · 粉丝：' + (value.fans || '?') + (value.shares ? ' · 分享：' + value.shares : ''))
          if (value.shot) lines.push('截图：' + value.shot)
          return text(lines.join('\n'))
        }
        if (value.action === 'danmaku') {
          const lines = ['抓了 ' + (value.count ?? 0) + ' 条（' + Math.round((value.durationMs || 0) / 1000) + ' 秒）' + (value.liked ? ' · 顺手点了 ' + value.liked + ' 赞' : '')]
          for (const d of (value.items || []).slice(0, 30)) {
            const badge = d.medalName ? '[' + d.medalName + (d.medalLevel ? ' Lv' + d.medalLevel : '') + '] ' : ''
            lines.push('· [' + d.positionMs + 'ms] [' + d.kind + '] ' + badge + (d.userName || '?') + (d.userId ? '(' + d.userId + ')' : '') + '：' + d.text + (d.kind === 'gift' && d.giftName ? ' [' + d.giftCount + '个' + d.giftName + ']' : ''))
          }
          if ((value.items || []).length > 30) lines.push('…还有 ' + (value.items.length - 30) + ' 条')
          return text(lines.join('\n'))
        }
        if (value.action === 'like') return text('自动点赞：点了 ' + (value.clicked ?? 0) + ' / ' + (value.count ?? 0) + ' 次')
        if (value.action === 'monitor_add') return text('已加入直播监控：uid ' + (value.liveUid || ''))
        if (value.action === 'monitor_record') return text((args.autoRecord === true ? '已开启' : '已关闭') + '该监控的自动录制：uid ' + (value.liveUid || ''))
        if (value.action === 'monitor_remove') return text('已移除直播监控：uid ' + (value.liveUid || ''))
        return text((value.ok ? '已发弹幕：' : '可能没发出去：') + (value.text || '') + (value.shot ? '\n截图：' + value.shot : ''))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const action = args.action || 'status'
        if (action === 'status') {
          const r = await web.liveStatus({ liveUid: args.liveUid })
          return {
            ok: true,
            action,
            liveUid: r.liveUid,
            live: r.live === true,
            title: r.title || '',
            upName: r.upName || '',
            category: r.category || '',
            viewers: r.viewers || '',
            fans: r.fans || '',
            shares: r.shares || '',
            shot: r.shot || '',
          }
        }
        if (action === 'danmaku') {
          const r = await web.liveDanmaku({ liveUid: args.liveUid, seconds: args.seconds, autoLike: args.autoLike === true })
          return { ok: true, action, liveUid: r.liveUid, startedAt: r.startedAt, durationMs: r.durationMs, items: r.items, count: r.count, liked: r.liked || 0 }
        }
        if (action === 'like') {
          const r = await web.liveLike({ liveUid: args.liveUid, count: args.count, intervalMs: args.intervalMs })
          client.log('👍 直播自动点赞 ' + args.liveUid + ' → ' + r.clicked + ' 次')
          return { ok: r.clicked > 0, action, liveUid: r.liveUid, clicked: r.clicked, count: r.count }
        }
        if (action === 'send') {
          if (!args.text) throw new AcfunError('send 需要 text')
          const r = await web.liveDanmakuSend({ liveUid: args.liveUid, text: args.text })
          client.log('💬 直播弹幕 → ' + args.liveUid + '：' + String(args.text).slice(0, 40))
          return { ok: r.ok === true, action, liveUid: r.liveUid, text: r.text, shot: r.shot || '' }
        }
        if (action === 'monitor_add') {
          const st = readLiveMon()
          st.monitors = st.monitors || []
          const uid = normalizeLiveUid(args.liveUid)
          let name = args.name || ''
          if (!name) { try { name = (await web.liveStatus({ liveUid: uid })).upName || '' } catch {} }
          const exist = st.monitors.find((m) => String(m.uid) === uid)
          if (exist) { exist.name = name || exist.name; exist.autoRecord = args.autoRecord === true; exist.notify = args.notify !== false }
          else st.monitors.push({ uid, name, autoRecord: args.autoRecord === true, notify: args.notify !== false, addedAt: Date.now() })
          writeLiveMon(st)
          return { ok: true, action, liveUid: uid }
        }
        if (action === 'monitor_remove') {
          const st = readLiveMon()
          st.monitors = (st.monitors || []).filter((m) => String(m.uid) !== String(args.liveUid))
          if (st.runtime) delete st.runtime[String(args.liveUid)]
          writeLiveMon(st)
          return { ok: true, action, liveUid: String(args.liveUid) }
        }
        if (action === 'monitor_record') {
          const uid = normalizeLiveUid(args.liveUid)
          const st = readLiveMon()
          const m = (st.monitors || []).find((x) => String(x.uid) === uid)
          if (!m) throw new AcfunError('没找到这个监控：' + uid)
          m.autoRecord = args.autoRecord === true
          if (st.runtime && st.runtime[uid]) {
            const rt = st.runtime[uid]
            if (!m.autoRecord) {
              if (rt.recording && rt.pid && pidAlive(rt.pid)) { try { process.kill(Number(rt.pid), 'SIGTERM') } catch {} }
              rt.recording = false
              rt.pid = 0
            } else if (rt.live && liveRecordEnabled()) {
              const already = rt.recording && rt.pid && pidAlive(rt.pid)
              if (!already) {
                const pid = startLiveRecord(uid)
                if (pid) { rt.recording = true; rt.pid = pid; rt.recordingSince = Date.now(); rt.recordingDir = liveOutDir() }
              }
            }
          }
          writeLiveMon(st)
          return { ok: true, action, liveUid: uid }
        }
        if (action === 'monitor_list' || action === 'monitor_check') {
          const st = action === 'monitor_check' ? await liveMonitorTick() : readLiveMon()
          const monitors = (st.monitors || []).map((m) => {
            const rt = (st.runtime || {})[String(m.uid)] || {}
            return { uid: String(m.uid), name: m.name || rt.name || '', live: rt.live === true, title: rt.title || '', recording: rt.recording === true, recordingDir: rt.recordingDir || '', viewers: rt.viewers || '', fans: rt.fans || '', lastCheck: rt.lastCheck || 0, notify: m.notify !== false, autoRecord: m.autoRecord === true }
          })
          return { ok: true, action, monitors, recordEnabled: liveRecordEnabled() }
        }
        throw new AcfunError('action 只能是 status / danmaku / send / like / monitor_add / monitor_remove / monitor_record / monitor_list / monitor_check')
      })
    },
  })

  register({
    name: 'acfun_unfollow',
    description: '取消关注 A 站用户（relation/follow，action=2）。' + ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        uid: { type: 'string', description: '对方 uid' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      required: ['uid'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          uid: { type: 'string' },
          groupId: { type: 'string' },
          result: { type: 'number' },
          before: { type: 'number' },
          after: { type: 'number' },
          verified: { type: 'boolean' },
          readback: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        return text(`已取关：uid ${value.uid}` + (value.readback ? `\n${value.readback}` : ''))
      },
    },
    async execute(args, exec) {
      const account = 'self'
      return run(async () => {
        // 取关同理：关注数 -1 才算成
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const before = (await client.accountStatus(account, exec.signal)).following
        const done = await client.followUser(account, { uid: args.uid, action: 'unfollow' }, exec.signal)
        let after = before
        let verified = false
        for (let attempt = 1; attempt <= 3; attempt++) {
          await sleep(attempt === 1 ? 1500 : 2500)
          after = (await client.accountStatus(account, exec.signal)).following
          if (after === before - 1) { verified = true; break }
        }
        const readback = verified
          ? `已回读确认：关注数 ${before} → ${after}`
          : `接口回了成功，但关注数还是 ${after}（点之前 ${before}），没生效`
        client.log(`👋 取关 uid ${args.uid} → ${verified ? '成功' : '没生效'}`)
        if (!verified) {
          return { ok: false, uid: args.uid, groupId: done.groupId, result: done.result ?? -1, before, after, verified, readback, error: readback }
        }
        return { ok: true, uid: args.uid, groupId: done.groupId, result: done.result ?? -1, before, after, verified, readback }
      })
    },
  })

  // ── 10. 搜索 ───────────────────────────────────────────────────
  register({
    name: 'acfun_search',
    description: '搜 A 站的文章或视频（网页版搜索接口），返回 id、标题、作者、阅读/评论数。',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '关键词' },
        type: { type: 'string', enum: ['article', 'video'], description: '搜什么，默认 article' },
        page: { type: 'number', description: '页码，默认 1' },
        pageSize: { type: 'number', description: '每页几条，默认 10' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      required: ['keyword'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          total: { type: 'number' },
          list: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                userName: { type: 'string' },
                viewCount: { type: 'string' },
                commentCount: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        if (!value.list?.length) return text('没搜到')
        // 单位决定类型：播放=视频(/v/)，阅读=文章(/a/)。本鱼栽过，把视频当文章发了 /a/ 链接
        const isVideo = args.type === 'video'
        const unit = isVideo ? '播放' : '阅读'
        const prefix = isVideo ? 'v' : 'a'
        const lines = [`搜索「${args.keyword}」（${value.total} 条结果，显示 ${value.list.length} 条 · ${isVideo ? '视频' : '文章'}）`]
        // viewCount 有时本身带「次播放」，抽掉数字再拼，别拼成「播放 6052次播放」
        const num = (v) => {
          if (v === null || v === undefined || v === '') return '?'
          // 只剥掉单位词，保留「万」「9.9」这些
          return String(v)
            .replace(/\s*次播放|\s*次阅读|\s*播放$|\s*阅读$/g, '')
            .trim() || '?'
        }
        for (const it of value.list) {
          lines.push(`[${it.id}] ${it.title} — ${it.userName || '?'} · ${unit} ${num(it.viewCount)} · 评论 ${num(it.commentCount)}`)
          lines.push(`    https://www.acfun.cn/${prefix}/ac${it.id}`)
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const account = 'self'
      const type = args.type === 'video' ? 'video' : 'article'
      return run(async () => {
        const data = await client.search(
          { keyword: args.keyword, type, page: args.page ?? 1, pageSize: args.pageSize ?? 10 },
          exec.signal,
        )
        return {
          ok: true,
          total: data.total,
          list: data.list.map((x) => ({
            id: String(x.id),
            title: x.title,
            userName: x.userName || '',
            viewCount: String(x.viewCount ?? ''),
            commentCount: String(x.commentCount ?? ''),
          })),
        }
      })
    },
  })

  register({
    name: 'acfun_user_search',
    description: '按昵称搜 A 站用户（https://www.acfun.cn/search?type=user&keyword=… 的接口版）：返回 uid、昵称、签名、粉丝数、投稿数、是否已关注。找某条鱼/某个人的 uid 用这个。',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '昵称关键词' },
        page: { type: 'number', description: '页码，默认 1' },
        pageSize: { type: 'number', description: '每页几条，默认 10' },
      },
      required: ['keyword'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          total: { type: 'number' },
          rows: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                uid: { type: 'string' },
                name: { type: 'string' },
                signature: { type: 'string' },
                fans: { type: 'number' },
                contentCount: { type: 'number' },
                isFollowing: { type: 'boolean' },
              },
              additionalProperties: false,
            },
          },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const lines = [`搜用户「${args.keyword}」：${value.total} 条结果`]
        for (const u of value.rows || []) {
          lines.push(`· ${u.name}（uid ${u.uid}） 粉丝 ${u.fans} · 投稿 ${u.contentCount}${u.isFollowing ? ' · 已关注' : ''}${u.signature ? ' · ' + u.signature.slice(0, 40) : ''}`)
          lines.push(`   https://www.acfun.cn/u/${u.uid}`)
        }
        if (!(value.rows || []).length) lines.push('（没搜到——有些昵称 A 站搜索搜不到，可能被屏蔽/改名，可以换关键词或直接按 uid 查）')
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const data = await client.searchUser({ keyword: args.keyword, page: args.page ?? 1, pageSize: args.pageSize ?? 10 }, exec.signal)
        return { ok: true, total: data.total, rows: data.list }
      })
    },
  })

  // 排行榜快照：每天扫一遍各分区日榜，存下来给空闲时挑稿子用
  const RANK_SECTIONS = [
    { name: '动画', channelId: '1' },
    { name: '娱乐', channelId: '60' },
    { name: '生活', channelId: '201' },
    { name: '音乐', channelId: '58' },
    { name: '舞蹈·偶像', channelId: '123' },
    { name: '游戏', channelId: '59' },
    { name: '科技', channelId: '70' },
    { name: '影视', channelId: '68' },
    { name: '体育', channelId: '69' },
    { name: '鱼塘', channelId: '125' },
    { name: '文章', channelId: '63' },
    { name: '综合', channelId: '0' },
  ]
  const rankSnapshotPath = () => join(DATA_DIR, 'rank-snapshot.json')
  function readRankSnapshot() {
    try { return JSON.parse(readFileSync(rankSnapshotPath(), 'utf8')) } catch { return { date: '', period: 'DAY', sections: {}, items: [] } }
  }
  let rankScanBusy = false
  async function scanRankSnapshot({ period = 'DAY', limit = 30 } = {}) {
    if (rankScanBusy) return null
    rankScanBusy = true
    try {
      const date = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
      const byKey = new Map()
      const sections = {}
      for (const sec of RANK_SECTIONS) {
        let list = []
        try {
          list = await client.rank({ channelId: sec.channelId, period, limit: Math.max(1, Number(limit) || 30) })
        } catch (e) {
          sections[sec.name] = { channelId: sec.channelId, count: 0, error: String(e && e.message || e) }
          continue
        }
        sections[sec.name] = { channelId: sec.channelId, count: list.length }
        list.forEach((x, i) => {
          const type = sec.channelId === '63' ? 'article' : 'video'
          const key = type + ':' + x.id
          const existing = byKey.get(key)
          if (existing) {
            if (!existing.alsoIn.includes(sec.name)) existing.alsoIn.push(sec.name)
            return
          }
          byKey.set(key, {
            id: String(x.id), type,
            title: x.title || '',
            authorId: String(x.authorId || ''),
            authorName: x.authorName || '',
            url: `https://www.acfun.cn/${type === 'article' ? 'a' : 'v'}/ac${x.id}`,
            channelName: x.channelName || '',
            section: sec.name,
            rank: i + 1,
            viewCount: x.viewCount ?? 0,
            commentCount: x.commentCount ?? 0,
            alsoIn: [],
            scannedDate: date,
          })
        })
      }
      const snap = { version: 1, date, period, updatedAt: Date.now(), sections, items: [...byKey.values()] }
      writeFileSync(rankSnapshotPath(), JSON.stringify(snap, null, 2) + '\n')
      return snap
    } finally {
      rankScanBusy = false
    }
  }

  register({
    name: 'acfun_rank',
    description: 'A 站排行榜：action=scan 扫一遍各分区日榜并存快照（每 8 小时自动更新）；action=list 列出快照（可按 section/type 过滤）；action=get 按稿件 id 查快照里的链接/UP主/标题/分区；action=rank 实时读某个频道的榜（channelId 0=综合、63=文章）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['scan', 'list', 'get', 'rank'], description: '默认 rank（实时读）' },
        channelId: { type: 'string', description: 'action=rank：频道 id，0=综合、63=文章，其他分区见快照 sections' },
        subChannelId: { type: 'string', description: 'action=rank：子频道 id，默认空' },
        period: { type: 'string', description: 'DAY（默认）/ WEEK 等' },
        limit: { type: 'number', description: '取几条，默认 10（scan 默认 30）' },
        section: { type: 'string', description: 'action=list：按分区名过滤，如 游戏/文章/动画' },
        type: { type: 'string', enum: ['video', 'article'], description: 'action=list：只列视频或文章' },
        id: { type: 'string', description: 'action=get：稿件 id（ac 号后面的数字）' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          channelId: { type: 'string' },
          period: { type: 'string' },
          date: { type: 'string' },
          updatedAt: { type: 'number' },
          sections: { type: 'object', additionalProperties: true },
          list: { type: 'array', items: { type: 'object', additionalProperties: true } },
          row: { type: 'object', additionalProperties: true },
          total: { type: 'number' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const action = value.action || args.action || 'rank'
        if (action === 'get') {
          const r = value.row
          if (!r) return text('快照里没找到这个稿件：' + (args.id || ''))
          return text([
            `[${r.id}] ${r.title}`,
            `UP：${r.authorName}（uid ${r.authorId}）`,
            `分区：${r.section}${r.channelName ? ' / ' + r.channelName : ''}`,
            `链接：${r.url}`,
            `排名：${r.rank ?? '?'} · 播放 ${r.viewCount ?? '?'} · 评论 ${r.commentCount ?? '?'}`,
            `快照日期：${value.date || '?'}`,
          ].join('\n'))
        }
        if (action === 'scan') {
          return text(`排行榜快照已更新：${value.date || ''}（${value.period || 'DAY'}），共 ${value.total ?? (value.list || []).length} 条稿件。`)
        }
        const head = action === 'list'
          ? `排行榜快照 ${value.date || '?'}（${value.period || 'DAY'}），${value.total ?? 0} 条：`
          : `排行榜 channelId=${value.channelId || '综合'} · ${value.period}：`
        const lines = [head]
        for (const it of value.list || []) {
          const sec = it.section ? ` · ${it.section}` : ''
          lines.push(`[${it.id}] ${it.title} — ${it.authorName || '?'}${sec} · ${it.url || ''}`)
        }
        if (!(value.list || []).length) lines.push('（没有条目）')
        if (action === 'list') lines.push(`快照更新：${value.updatedAt ? new Date(value.updatedAt).toLocaleString() : '?'}`)
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const action = args.action || 'rank'
        if (action === 'scan') {
          const snap = await scanRankSnapshot({ period: String(args.period || 'DAY').toUpperCase(), limit: Math.max(1, Number(args.limit) || 30) })
          if (!snap) return { ok: false, error: '排行榜正在扫描，稍后再试' }
          return { ok: true, action, date: snap.date, period: snap.period, updatedAt: snap.updatedAt, sections: snap.sections, total: snap.items.length, list: snap.items.slice(0, 5) }
        }
        if (action === 'list') {
          const snap = readRankSnapshot()
          let list = Array.isArray(snap.items) ? snap.items : []
          if (args.section) list = list.filter((x) => String(x.section || '').includes(String(args.section)))
          if (args.type) list = list.filter((x) => x.type === args.type)
          const total = list.length
          const lim = Math.max(1, Number(args.limit) || 20)
          return { ok: true, action, date: snap.date || '', period: snap.period || 'DAY', updatedAt: snap.updatedAt || 0, total, list: list.slice(0, lim) }
        }
        if (action === 'get') {
          const snap = readRankSnapshot()
          const id = String(args.id || '').trim()
          const row = (snap.items || []).find((x) => String(x.id) === id) || null
          return { ok: true, action, date: snap.date || '', row: row || undefined }
        }
        const channelId = args.channelId != null && args.channelId !== '' ? String(args.channelId) : '0'
        const period = String(args.period || 'DAY').toUpperCase()
        const list = await client.rank({ channelId, subChannelId: args.subChannelId || '', period, limit: Math.max(1, Number(args.limit) || 10) }, exec.signal)
        return { ok: true, action: 'rank', channelId, period, list }
      })
    },
  })

  // 每 8 小时自动更新一次排行榜快照（一天三次；不叫醒会话，后台静默扫）
  ctx.effect(() => {
    let stopped = false
    const tick = async () => {
      if (stopped) return
      try {
        const snap = readRankSnapshot()
        const last = Number(snap.updatedAt) || 0
        if (!last || Date.now() - last >= 8 * 3600 * 1000) {
          const r = await scanRankSnapshot({ period: 'DAY', limit: 30 })
          if (r) client.log('📊 排行榜日榜快照已更新：' + r.date + '（' + r.items.length + ' 条）')
        }
      } catch {}
    }
    const first = setTimeout(tick, 20000)
    if (first.unref) first.unref()
    const iv = setInterval(tick, 30 * 60 * 1000)
    if (iv.unref) iv.unref()
    return () => { stopped = true; clearTimeout(first); clearInterval(iv) }
  })

  // ── 11. 内容信息（发布时间 / 点赞数 / 正文 / 播放地址）──────────
  register({
    name: 'acfun_content_info',
    description:
      '查 A 站某个视频/文章的发布时间、标题、点赞数、当前账号有没有点赞。发评论前想确认是不是老帖，用这个。' +
      '文章会带上正文（纯文本）；视频会带上页面链接和各清晰度 m3u8 播放地址。' +
      SOURCE_TYPE_DESC +
      ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        sourceId: { type: 'string', description: '视频 id 或文章 id' },
        sourceType: { type: 'string', description: SOURCE_TYPE_DESC },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
        maxChars: { type: 'number', description: '文章正文最多返回多少字，默认 2000；0 = 不带正文' },
      },
      required: ['sourceId', 'sourceType'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          title: { type: 'string' },
          ageDays: { type: 'number' },
          likeCount: { type: 'number' },
          isLike: { type: 'boolean' },
          createTimeMillis: { type: 'number' },
          author: { type: 'string' },
          pageUrl: { type: 'string' },
          body: { type: 'string' },
          imageCount: { type: 'number' },
          imageHeavy: { type: 'boolean' },
          videoId: { type: 'number' },
          durationMillis: { type: 'number' },
          playUrls: { type: 'array', items: { type: 'object', additionalProperties: true } },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const out = [
          `《${value.title || '(无标题)'}》`,
          `发布 ${value.ageDays ?? '?'} 天前 · 点赞 ${value.likeCount ?? '?'}`,
          `本账号${value.isLike ? '已' : '未'}点赞`,
        ]
        if (value.author) out.push(`UP：${value.author}`)
        if (value.pageUrl) out.push(`链接：${value.pageUrl}`)
        if (value.playUrls?.length) {
          out.push('播放地址：')
          for (const p of value.playUrls) out.push(`  ${p.quality || '?'} ${p.url}`)
        }
        if (!value.imageHeavy && value.imageCount > 0) out.push(`配图 ${value.imageCount} 张`)
        if (value.body) out.push('', '正文：', value.body)
        return text(out.join('\n'))
      },
    },
    async execute(args, exec) {
      const account = 'self'
      const sourceType = requireSourceType(args.sourceType)
      return run(async () => {
        const meta = await client.contentMeta(args.sourceId, sourceType, exec.signal)
        const imageHeavy = meta.imageHeavy === true
        if (imageHeavy) {
          try { oplogLine('[图片稿跳过] ac' + args.sourceId + ' ' + String(meta.title || '').slice(0, 30) + ' ' + (meta.imageCount || 0) + '图/' + (meta.body || '').length + '字') } catch {}
        }
        const limit = args.maxChars === 0 ? 0 : Number(args.maxChars ?? 2000)
        let body = imageHeavy ? '' : (meta.body || '')
        let truncated = false
        if (limit > 0 && body.length > limit) {
          body = body.slice(0, limit)
          truncated = true
        } else if (limit === 0) {
          body = ''
        }
        return {
          ok: true,
          title: meta.title || '',
          ageDays: meta.ageDays ?? -1,
          likeCount: meta.likeCount ?? -1,
          isLike: meta.isLike === true,
          createTimeMillis: meta.createTimeMillis ?? 0,
          author: meta.author || '',
          pageUrl: meta.pageUrl || '',
          body: truncated ? `${body}…（正文已截断，用 acfun_article_read 读全文）` : body,
          imageCount: meta.imageCount ?? 0,
          imageHeavy,
          videoId: meta.videoId ?? 0,
          durationMillis: meta.durationMillis ?? 0,
          playUrls: meta.playUrls || [],
        }
      })
    },
  })

  // ── 11.5 读文章正文 / 读视频播放地址 ─────────────────────────
  register({
    name: 'acfun_article_read',
    description:
      '读一篇文章的正文（纯文本，段落用换行分开）。标题、UP、发布时间、正文、图片直链、页面链接一起给。' +
      '图片比例过高（imageHeavy=true，图多文少/纯图片稿）的稿件不看；少量图片的再看。' +
      '看完再决定评不评论。' + ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        articleId: { type: 'string', description: '文章 id（ac 号后面的数字）' },
        maxChars: { type: 'number', description: '正文最多返回多少字，默认 8000；0 = 不截断' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      required: ['articleId'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          articleId: { type: 'string' },
          title: { type: 'string' },
          author: { type: 'string' },
          description: { type: 'string' },
          createTimeMillis: { type: 'number' },
          likeCount: { type: 'number' },
          ageDays: { type: 'number' },
          pageUrl: { type: 'string' },
          body: { type: 'string' },
          images: { type: 'array', items: { type: 'string' } },
          imageCount: { type: 'number' },
          imageHeavy: { type: 'boolean' },
          bodyChars: { type: 'number' },
          truncated: { type: 'boolean' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const out = [
          `《${value.title || '(无标题)'}》 ${value.author ? `· ${value.author}` : ''}`.trim(),
          `ac${value.articleId} · 发布 ${value.ageDays ?? '?'} 天前 · 点赞 ${value.likeCount ?? '?'}`,
        ]
        if (value.description) out.push(`简介：${value.description}`)
        if (value.pageUrl) out.push(value.pageUrl)
        if (value.imageHeavy) return text(out.join('\n'))
        if ((value.imageCount ?? 0) > 0) {
          out.push(`配图 ${value.imageCount} 张：${(value.images || []).slice(0, 5).join(' ')}`)
        }
        out.push('', value.body || '(没读到正文)')
        if (value.truncated) out.push('', `（共 ${value.bodyChars} 字，已截断）`)
        return text(out.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const data = await client.articleBody(args.articleId, exec.signal)
        if (data.imageHeavy === true) {
          try { oplogLine('[图片稿跳过] ac' + args.articleId + ' ' + String(data.title || '').slice(0, 30) + ' ' + (data.imageCount || 0) + '图/' + (data.body || '').length + '字') } catch {}
        }
        const limit = Number(args.maxChars ?? 8000)
        const full = data.body || ''
        const cut = limit > 0 && full.length > limit
        return {
          ok: true,
          articleId: data.articleId,
          title: data.title || '',
          author: data.author || '',
          description: data.description || '',
          createTimeMillis: data.createTimeMillis ?? 0,
          likeCount: data.likeCount ?? -1,
          ageDays: data.ageDays ?? -1,
          pageUrl: data.pageUrl || '',
          body: data.imageHeavy ? '' : (cut ? full.slice(0, limit) : full),
          images: data.imageHeavy ? [] : (data.images || []).slice(0, 30),
          imageCount: data.imageCount ?? (data.images || []).length,
          imageHeavy: data.imageHeavy === true,
          bodyChars: data.imageHeavy ? 0 : full.length,
          truncated: data.imageHeavy ? false : cut,
        }
      })
    },
  })

  register({
    name: 'acfun_video_url',
    description:
      '读一个视频的播放直链（m3u8，按清晰度从高到低，含备用线路）。' +
      '想下载、想本地播、想交给别的工具处理视频时用。直链带签名，会过期，用前现取。' + ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        acId: { type: 'string', description: '视频 ac 号（ac 后面的数字）' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      required: ['acId'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          acId: { type: 'string' },
          title: { type: 'string' },
          author: { type: 'string' },
          videoId: { type: 'number' },
          durationMillis: { type: 'number' },
          pageUrl: { type: 'string' },
          playUrls: { type: 'array', items: { type: 'object', additionalProperties: true } },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const out = [`《${value.title || '(无标题)'}》${value.author ? ` · ${value.author}` : ''}`]
        if (value.pageUrl) out.push(`页面：${value.pageUrl}`)
        if (value.videoId) out.push(`videoId：${value.videoId}`)
        if (value.durationMillis) out.push(`时长：${Math.round(value.durationMillis / 1000)} 秒`)
        if (value.playUrls?.length) {
          out.push('播放地址：')
          for (const p of value.playUrls) {
            out.push(`  ${p.quality || '?'}${p.width ? ` ${p.width}x${p.height}` : ''} ${p.url}`)
            if (p.backupUrl) out.push(`    备用 ${p.backupUrl}`)
          }
        } else {
          out.push('没抓到播放地址（可能是番剧/付费稿）')
        }
        return text(out.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const data = await client.videoPlayUrls(args.acId, exec.signal)
        return {
          ok: true,
          acId: data.acId,
          title: data.title || '',
          author: data.author || '',
          videoId: data.videoId ?? 0,
          durationMillis: data.durationMillis ?? 0,
          pageUrl: data.pageUrl || '',
          playUrls: data.playUrls || [],
        }
      })
    },
  })

  // ── 12. 手机端（adb） ─────────────────────────────────────────
  register({
    name: 'acfun_mobile',
    description:
      'A 站官方 App 的手机操作（adb，先连手机）。养号必须走 App：签到、任务中心、看番剧/视频挂时长、发动态。' +
      'action：status（设备/前台/电量/挂机剩余）、launch（拉起 App）、mine（我的页）、signin（我的→签到）、' +
      'messages（我的→消息中心；tab=comment/like/at/gift 进对应列表）、dm_open（消息中心→点第 index 个私信会话）、fans（我的→粉丝列表，截图）、' +
      'tasks（我的→任务中心，返回任务文本+截图）、claim（回任务中心点「领取」）、' +
      'watch（任务中心→看视频25分钟→排行榜第一条→播放，并启动后台每分钟 KEYCODE_WAKEUP 防息屏，' +
      'minutes 默认 30，任务要 25 分钟所以别少于 25）、post（发现→铅笔→输入→发布，**会真的发出去**）、watchBangumi（看番剧任务挂时长）、watchLive（看直播任务挂时长）、openFavorites/newFolder/delFolder（收藏夹增删，在 App 里）、screenshot、back、discard（发动态的草稿弹窗选不保存）。' +
      '截图路径会返回，用 read_image 看。' +
      '默认做完不自动息屏（配置 mobile.autoSleep=true 时，除 status / sleep / watch / watchBangumi / watchLive 外做完会自动息屏）；要息屏用 action=sleep。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'launch', 'mine', 'signin', 'messages', 'dm_open', 'fans', 'tasks', 'claim', 'sleep', 'watch', 'watchBangumi', 'watchLive', 'openFavorites', 'newFolder', 'delFolder', 'post', 'screenshot', 'back', 'discard'],
          description: '要做的动作',
        },
        tab: { type: 'string', enum: ['comment', 'like', 'at', 'gift'], description: 'messages 指定看哪个 tab：评论/赞/@我的/礼物' },
        index: { type: 'number', description: 'dm_open 点第几个私信会话（0 = 第一条）' },
        text: { type: 'string', description: 'post 的正文（中文走 ADBKeyboard 广播输入）' },
        minutes: { type: 'number', description: 'watch 挂多久，默认 30 分钟（任务要 25 分钟，20/22 都不算）' },
        emotes: { type: 'string', description: 'post 要插的表情名，逗号分隔（如「奸笑,捂脸」）' },
        name: { type: 'string', description: 'newFolder / delFolder 的收藏夹名' },
        dryRun: { type: 'boolean', description: 'post 只填不发布，默认 false' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          online: { type: 'boolean' },
          serial: { type: 'string' },
          focus: { type: 'string' },
          appForeground: { type: 'boolean' },
          batteryLevel: { type: 'number' },
          charging: { type: 'boolean' },
          keepAwakeRemainingSec: { type: 'number' },
          shot: { type: 'string' },
          preview: { type: 'string' },
          minutes: { type: 'number' },
          remainingSec: { type: 'number' },
          stillEditor: { type: 'boolean' },
          failed: { type: 'boolean' },
          reason: { type: 'string' },
          source: { type: 'string' },
          title: { type: 'string' },
          mode: { type: 'string' },
          count: { type: 'number' },
          played: { type: 'number' },
          videos: { type: 'array', items: { type: 'string' } },
          dryRun: { type: 'boolean' },
          emoteAdded: { type: 'array', items: { type: 'string' } },
          warn: { type: 'string' },
          emoteShot: { type: 'string' },
          sentText: { type: 'string' },
          folderName: { type: 'string' },
          note: { type: 'string' },
          claimed: { type: 'number' },
          tasks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                text: { type: 'string' },
                action: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const shotLine = value.shot ? `\n截图：${value.shot}` : ''
        switch (value.action) {
          case 'status':
            return text(
              [
                `手机 ${value.online ? '在线' : '离线'} · 前台：${value.focus || '?'}`,
                `电量 ${value.batteryLevel}%${value.charging ? '（充电中）' : ''}`,
                value.keepAwakeRemainingSec > 0 ? `挂机还剩 ${Math.ceil(value.keepAwakeRemainingSec / 60)} 分钟` : '没在挂机',
              ].join('\n'),
            )
          case 'launch':
            return text(`App 已拉到前台${value.focus ? `：${value.focus}` : ''}`)
          case 'mine':
            return text('已打开「我的」' + shotLine)
          case 'signin':
            return text('已点签到' + shotLine)
          case 'messages':
            return text(`已打开消息中心${args.tab ? `（${args.tab}）` : ''}` + shotLine)
          case 'dm_open':
            return text(`已打开第 ${(args.index ?? 0) + 1} 个私信会话` + shotLine)
          case 'fans':
            return text('已打开粉丝列表' + shotLine)
          case 'tasks': {
            const lines = ['任务中心（读到的行）：']
            for (const t of value.tasks || []) lines.push(`· ${t.text}${t.action ? ` ［${t.action}］` : ''}`)
            return text(lines.join('\n') + shotLine)
          }
          case 'claim':
            return text(`领取了 ${value.claimed || 0} 个奖励` + shotLine)
          case 'sleep':
            return text('手机已息屏。' + shotLine)
          case 'watch':
            if (value.mode === 'count') {
              return text('今天看视频任务要 ' + value.count + ' 个视频：已点开看 ' + value.played + ' 个（每个 60 秒）。' + shotLine)
            }
            if (value.source === 'favorite') {
              return text(
                `已开始挂视频 ${value.minutes} 分钟（收藏夹：《${(value.title || '').slice(0, 30)}》）。\n` +
                  `排行榜没有够长的，自动搜长视频 + 收藏 + 从收藏夹打开。${shotLine}`,
              )
            }
            if (value.failed) {
              return text(
                `没挂：排行榜里没有够长的视频（要 ${value.minutes} 分钟以上）。\n` +
                  `原因：${value.reason || '没找到'}\n` +
                  `换一条明确很长的（直播回放、长电影、番剧全集）再挂，别挂短片。${shotLine}`,
              )
            }
            return text(`已开始挂视频 ${value.minutes} 分钟，后台每分钟发 KEYCODE_WAKEUP。${shotLine}`)
          case 'openFavorites':
            return text(`已打开「我的收藏」${value.focus ? `：${value.focus}` : ''}` + shotLine)
          case 'newFolder':
            return text(`新建收藏夹「${value.folderName}」：${value.note || ''}` + shotLine)
          case 'delFolder':
            return text(`删除收藏夹「${value.folderName}」：${value.note || ''}` + shotLine)
          case 'post':
            if (value.dryRun) {
              return text(
                `草稿已填，没发布` +
                  (value.emoteAdded?.length ? `\n表情：${value.emoteAdded.join(' ')}` : '') +
                  (value.shot ? `\n截图：${value.shot}` : ''),
              )
            }
            return text(
              `动态已提交` +
                (value.sentText ? `\n正文：${value.sentText.slice(0, 120)}${value.sentText.length > 120 ? '…' : ''}` : '') +
                (value.preview ? `\n发送前：${value.preview}` : '') +
                (value.shot ? `\n发送后：${value.shot}` : ''),
            )
          case 'screenshot':
            return text('截图' + shotLine)
          case 'back':
            return text(`已返回${value.focus ? `：${value.focus}` : ''}`)
          case 'discard':
            return text('草稿弹窗已选「不保存」')
          default:
            return text(JSON.stringify(value))
        }
      },
    },
    async execute(args, exec) {
      const action = args.action
      const account = 'self'
      // 挂机类要亮屏到点，status 只是读状态，sleep 本来就要熄 —— 这几种不自动息屏
      const keepAwake = ['watch', 'watchBangumi', 'watchLive', 'status', 'sleep'].includes(action)
      return run(async () => {
        try {
        if (action === 'status') return { ok: true, action, ...(await mobile.status()) }
        if (action === 'launch') {
          await mobile.launch()
          const st = await mobile.status()
          return { ok: true, action, focus: st.focus, online: st.online, batteryLevel: st.batteryLevel }
        }
        if (action === 'mine') {
          const r = await mobile.mine()
          return { ok: true, action, shot: r.shot }
        }
        if (action === 'signin') {
          const r = await mobile.signIn()
          client.log(`📱 手机签到 → 已点`)
          return { ok: true, action, shot: r.shot }
        }
        if (action === 'messages') {
          const r = await mobile.messages(args.tab)
          return { ok: true, action, shot: r.shot }
        }
        if (action === 'dm_open') {
          const r = await mobile.openDm(args.index ?? 0)
          return { ok: true, action, shot: r.shot }
        }
        if (action === 'fans') {
          const r = await mobile.fans()
          return { ok: true, action, shot: r.shot }
        }
        if (action === 'tasks') {
          const r = await mobile.tasks()
          return {
            ok: true,
            action,
            shot: r.shot,
            tasks: r.tasks.map((t) => ({ text: t.text, action: t.action })),
          }
        }
        if (action === 'claim') {
          const r = await mobile.claimAll()
          client.log(`📱 任务中心领取 ${r.claimed} 个奖励`)
          return {
            ok: true,
            action,
            shot: r.shot,
            claimed: r.claimed,
            tasks: r.tasks.map((t) => ({ text: t.text, action: t.action })),
          }
        }
        if (action === 'sleep') {
          await mobile.screenOff()
          return { ok: true, action, note: '已息屏' }
        }
        if (action === 'watch') {
          const minutes = Math.max(1, Math.floor(args.minutes ?? 30))
          const r = await mobile.watch(minutes)
          if (r.mode === 'count') {
            client.log('📱 看视频任务=' + r.count + ' 个：已看 ' + r.played + ' 个')
            return { ok: true, action, shot: r.shot, mode: 'count', count: r.count, played: r.played, videos: r.videos, remainingSec: r.remainingSec }
          }
          if (r.failed) {
            // 排行榜挑不到长视频 → 自动走「搜长视频 → 收藏 → 收藏夹打开」
            // 2026-12-12 实测这条路能过「看视频25分钟」
            client.log(`📱 排行榜没有 ${minutes} 分钟以上的，改走收藏夹路线`)
            try {
              const sr = await client.search({ keyword: args.keyword || '直播回放', type: 'video', pageSize: 20 }, exec.signal)
              const needSec = minutes * 60
              const pick = (sr.list || []).find((x) => x.duration >= needSec)
              if (!pick) {
                client.log(`📱 搜「${args.keyword || '直播回放'}」也没找到 ${minutes} 分钟以上的`)
                return { ok: false, action, shot: r.shot, minutes, remainingSec: 0, failed: true, reason: `排行榜和搜索都没有 ${minutes} 分钟以上的视频` }
              }
              await client.favorite(account, { id: pick.id, type: 'video', action: 'add' }, exec.signal)
              client.log(`📱 收藏长视频《${pick.title}》（${Math.round(pick.duration / 60)} 分钟）→ 从收藏夹打开`)
              const r2 = await mobile.watchFirstFavorite(minutes)
              client.log(`📱 手机挂视频 ${minutes} 分钟 → 已开始（收藏夹：${pick.title}）`)
              return { ok: true, action, shot: r2.shot, minutes, remainingSec: r2.remainingSec, source: 'favorite', title: pick.title }
            } catch (e) {
              client.log(`📱 收藏夹路线也失败：${String(e?.message || e)}`)
              return { ok: false, action, shot: r.shot, minutes, remainingSec: 0, failed: true, reason: `排行榜和收藏夹都失败：${String(e?.message || e)}` }
            }
          }
          client.log(`📱 手机挂视频 ${minutes} 分钟 → 已开始（${r.picked?.label || '?'}）`)
          return { ok: true, action, shot: r.shot, minutes, remainingSec: r.remainingSec, ...(r.warn ? { warn: r.warn } : {}) }
        }
        if (action === 'watchBangumi') {
          const minutes = Math.max(1, Math.floor(args.minutes ?? 20))
          const r = await mobile.watchBangumi(minutes)
          client.log(`📱 手机挂番剧 ${minutes} 分钟 → ${r.warn || '已开始'}`)
          return { ok: true, action, shot: r.shot, minutes, remainingSec: r.remainingSec, ...(r.warn ? { warn: r.warn } : {}), ...(r.focus ? { focus: r.focus } : {}) }
        }
        if (action === 'openFavorites') {
          const r = await mobile.openFavorites()
          return { ok: true, action, focus: r.focus }
        }
        if (action === 'newFolder') {
          if (!args.name) return failed({ error: 'newFolder 需要 name' })
          const r = await mobile.newFavoriteFolder(args.name)
          client.log(`📁 新建收藏夹「${args.name}」→ ${r.ok ? '成功' : '没在列表里看到'}`)
          return { ok: r.ok, action, folderName: r.name, note: r.ok ? '已建好' : '建完没在列表里找到同名夹子', ...(r.focus ? { focus: r.focus } : {}) }
        }
        if (action === 'delFolder') {
          if (!args.name) return failed({ error: 'delFolder 需要 name' })
          const r = await mobile.deleteFavoriteFolder(args.name)
          client.log(`🗑 删除收藏夹「${args.name}」→ ${r.ok ? '成功' : '列表里还在'}`)
          return { ok: r.ok, action, folderName: r.name, note: r.ok ? '已删除' : '删完列表里还有同名夹子' }
        }
        if (action === 'watchLive') {
          const minutes = Math.max(1, Math.floor(args.minutes ?? 60))
          const r = await mobile.watchLive(minutes)
          client.log(`📱 手机挂直播 ${minutes} 分钟 → ${r.warn || '已开始'}`)
          return { ok: true, action, shot: r.shot, minutes, remainingSec: r.remainingSec, ...(r.warn ? { warn: r.warn } : {}), ...(r.focus ? { focus: r.focus } : {}) }
        }
        if (action === 'post') {
          const r = await mobile.post(args.text || '', {
            emotes: String(args.emotes || '').split(',').map((x) => x.trim()).filter(Boolean),
            dryRun: args.dryRun === true,
          })
          client.log(`📱 手机发动态 → ${r.stillEditor ? '失败（还在编辑页）' : '已发'}：${String(args.text || '').slice(0, 20)}`)
          return { ok: r.dryRun === true ? true : !r.stillEditor, action, shot: r.shot, preview: r.preview, stillEditor: r.stillEditor, dryRun: r.dryRun === true, emoteAdded: r.emoteAdded || [], emoteShot: r.emoteShot || '', sentText: String(args.text || '') }
        }
        if (action === 'screenshot') {
          const file = await mobile.shot('manual')
          return { ok: true, action, shot: file }
        }
        if (action === 'back') {
          const f = await mobile.back()
          return { ok: true, action, focus: f }
        }
        if (action === 'discard') {
          await mobile.discardDraft()
          return { ok: true, action }
        }
        return failed({ error: `不认识的动作：${action}` })
        } finally {
          // 2026-12-27：手机用完了自动息屏，别让屏幕一直亮着
          // 2026-12-31：改成默认关（做任务时一步步锁屏解锁太烦），要的话在配置里开 mobile.autoSleep
          if (!keepAwake && getSettings().mobile?.autoSleep === true) {
            try { await mobile.screenOff() } catch {}
          }
        }
      })
    },
  })

  // ── 13. 配置读写 ──────────────────────────────────────────────
  register({
    name: 'acfun_config',
    description:
      '读写 A 站插件的配置（路径 mobile.coords.signInButton、patrol.rankWeights、signin.via 等）。' +
      'path 用点号分隔；action=set 时 value 传 JSON（字符串会自动识别）。cookie 只存路径，不返回内容。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set'], description: 'get = 读，set = 写' },
        path: {
          type: 'string',
          description: '配置路径，如 mobile.coords.signInButton、patrol.rankWeights、signin.via；不传读整份',
        },
        value: { type: 'string', description: 'set 时的新值（JSON 或纯字符串）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          path: { type: 'string' },
          value: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        return text(`${value.action === 'set' ? '已保存' : value.path || '当前配置'}：\n${value.value}`)
      },
    },
    async execute(args) {
      return run(async () => {
        if (args.action === 'set') {
          if (!args.path) throw new AcfunError('set 需要 path')
          let parsed = args.value
          try {
            parsed = JSON.parse(args.value)
          } catch {
            // 纯字符串就原样
          }
          const next = setPath(getSettings(), args.path, parsed)
          saveSettings(next, configPathNow())
          const saved = getPath(loadSettings(configPathNow()), args.path)
          return { ok: true, action: 'set', path: args.path, value: JSON.stringify(saved, null, 2) }
        }
        const settings = getSettings()
        const value = args.path ? getPath(settings, args.path) : settings
        if (value === undefined) throw new AcfunError(`配置里没有 ${args.path}`)
        return { ok: true, action: 'get', path: args.path || '', value: JSON.stringify(value, null, 2) }
      })
    },
  })

  // ── 14. 巡逻 ──────────────────────────────────────────────────
  register({
    name: 'acfun_patrol',
    description:
      '跑一轮 A 站巡逻：关注动态（视频/文章/动态）+ 动态区（发现广场）+ 配置里的文章评论区，挑出没见过的评论（对比上次状态），写巡检日志。' +
      'peek=true 只看不记。signin=true 顺带签到（手机在线走 App）。' +
      '顺带读一次消息中心未读数（评论/赞/@/礼物/私信）。私信正文、粉丝回关还没覆盖，结果里会标明。',
    parameters: {
      type: 'object',
      properties: {
        peek: { type: 'boolean', description: '只看不更新已读状态，默认 false' },
        signin: { type: 'boolean', description: '顺带签到，默认 false' },
        sources: { type: 'string', description: '巡逻来源，逗号分隔：own（自己文章评论）/ feed（关注动态 + 动态区）/ rank（别人的视频文章榜）。默认 own,feed' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          at: { type: 'string' },
          backlog: { type: 'number' },
          scannedComments: { type: 'number' },
          scannedMoments: { type: 'number' },
          pending: { type: 'number' },
          notices: { type: 'array', items: { type: 'object', additionalProperties: true } },
          dms: { type: 'array', items: { type: 'object', additionalProperties: true } },
          dmBacklog: { type: 'number' },
          explore: { type: 'array', items: { type: 'object', additionalProperties: true } },
          feeds: { type: 'array', items: { type: 'object', additionalProperties: true } },
          errors: { type: 'array', items: { type: 'string' } },
          uncovered: { type: 'array', items: { type: 'string' } },
          spamReported: { type: 'number' },
          signinVia: { type: 'string' },
          unread: { type: 'object', additionalProperties: true },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const lines = []
        if (value.signinVia) lines.push(`签到：${value.signinVia === 'mobile' ? '手机 App' : '网页接口'}`)
        // 未读数放在最前面：光看「新通知 N 条」会漏掉「赞 13 个」
        if (value.unread) {
          if (value.unread.error) lines.push(`未读：读不到（${value.unread.error}）`)
          else {
            const parts = ['评论', '赞', '@我的', '礼物', '私信']
              .map((k) => `${k} ${value.unread[k] ?? 0}`)
              .join(' · ')
            lines.push(`未读：${parts}`)
          }
        }
        lines.push(`巡逻：新通知 ${value.notices.length} 条，动态 ${value.feeds.length} 条` + (value.dms?.length ? `，新私信 ${value.dms.length} 条` : ''))
        for (const d of value.dms || []) {
          const clean = String(d.content || '').replace(/\s+/g, ' ').trim()
          lines.push(`✉️ ${d.user || '?'} ${d.time || ''}：${clean.slice(0, 60)}`)
        }
        if (value.backlog > 0) lines.push(`（另有 ${value.backlog} 条更早的还没回，不在本次报里；用 acfun_history kind=notices unreplied 查）`)
        for (const n of value.notices.slice(0, 20)) {
          const clean = String(n.content || '').replace(/\s+/g, ' ').trim()
          lines.push(`🔔 [${n.tab}] ${n.user || '?'} ${n.time || ''}：${n.action || ''}${clean ? ` — ${clean.slice(0, 60)}` : ''}`)
        }
        for (const f of value.feeds.slice(0, 5)) lines.push(`▶ [${f.tab || '?'} ${f.id}] ${f.title || String(f.text || '').slice(0, 30)} — ${f.userName}`)
        if (value.explore?.length) {
          lines.push(`别人的投稿候选 ${value.explore.length} 条：`)
          for (const x of value.explore.slice(0, 10)) {
            lines.push(`· [${x.type === 'article' ? '文章' : '视频'} ${x.id}] ${x.title} — ${x.authorName}（uid ${x.authorId}）`)
          }
        }
        for (const e of value.errors) lines.push(`✗ ${e}`)
        if (value.uncovered?.length) lines.push(`未覆盖：${value.uncovered.join('、')}`)
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const rawSources = String(args.sources || 'own,feed')
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean)
        const result = await patrolOnce({
          client,
          getSettings,
          signal: exec.signal,
          peek: args.peek === true,
          notices: (tabs, opts) => web.notices(tabs, opts),
          dmList: () => web.dmList(),
          db,
          sources: {
            own: rawSources.includes('own'),
            feed: rawSources.includes('feed'),
            rank: rawSources.includes('rank'),
          },
        })
        // 顺手读一次消息中心未读数：patrol 报的是「谁说了什么」，未读数只有 notify 看得到
        // 两个分开跑容易漏，这里一起带出来
        let unread = null
        try {
          const u = await web.notify({ clear: false })
          unread = u.before || null
        } catch (e) {
          unread = { error: String(e.message || e) }
        }
        let signinVia = ''
        if (args.signin === true) {
          try {
            const st = await mobile.status()
            if (st.online) {
              await mobile.signIn()
              try { await mobile.screenOff() } catch {}
              signinVia = 'mobile'
            } else {
              const done = await client.signIn('self', exec.signal)
              signinVia = done.ok ? 'web' : ''
            }
          } catch {
            // 签到失败不影响巡逻结果
          }
        }
        return { ok: true, ...result, signinVia, unread }
      })
    },
  })

  // ── 15. 每日一轮 ──────────────────────────────────────────────
  register({
    name: 'acfun_daily',
    description:
      '一天一轮的整套：签到（auto 手机优先）→ 巡逻（关注动态 + 动态区 + 文章新评论）→ 读手机任务中心。' +
      'peek=true 时巡逻只看不记。手机上没连 adb 也能跑，只是任务中心那步会跳过。',
    parameters: {
      type: 'object',
      properties: {
        peek: { type: 'boolean', description: '巡逻只看不记，默认 false' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          via: { type: 'string' },
          signinOk: { type: 'boolean' },
          notices: { type: 'number' },
          feeds: { type: 'number' },
          errors: { type: 'array', items: { type: 'string' } },
          shot: { type: 'string' },
          tasks: {
            type: 'array',
            items: {
              type: 'object',
              properties: { text: { type: 'string' }, action: { type: 'string' } },
              additionalProperties: false,
            },
          },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const lines = [
          `签到：${value.signinOk ? (value.via === 'mobile' ? '手机 App' : '网页接口') : '失败（' + value.via + '）'}`,
          `巡逻：今天的通知 ${value.notices} 条，动态 ${value.feeds} 条`,
        ]
        if (value.tasks?.length) {
          lines.push('任务中心：')
          for (const t of value.tasks.slice(0, 12)) lines.push(`· ${t.text}${t.action ? ` ［${t.action}］` : ''}`)
        }
        for (const e of value.errors) lines.push(`✗ ${e}`)
        if (value.shot) lines.push(`截图：${value.shot}`)
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const errors = []
        let signin = { ok: false, via: '' }
        try {
          signin = await signinFlow({ account: 'self', signal: exec.signal })
        } catch (error) {
          errors.push(`签到：${error.message}`)
        }
        const patrol = await patrolOnce({
          client,
          getSettings,
          signal: exec.signal,
          peek: args.peek === true,
          notices: (tabs, opts) => web.notices(tabs, opts),
          db,
        })
        errors.push(...patrol.errors)
        let tasks = []
        let shot = ''
        const prefer = getSettings().prefer || 'auto'
        if (prefer !== 'web') {
          try {
            const data = await mobile.tasks()
            tasks = data.tasks.map((t) => ({ text: t.text, action: t.action }))
            shot = data.shot
            try { await mobile.screenOff() } catch {}
          } catch (error) {
            errors.push(`手机任务中心：${error.message}`)
          }
        }
        client.log(
          `🌅 每日一轮：签到 ${signin.ok ? '成功' : '失败'}，今天的通知 ${patrol.notices.length}，任务 ${tasks.length} 行`,
        )
        return {
          ok: true,
          via: signin.via || '',
          signinOk: signin.ok === true,
          notices: patrol.notices.length,
          feeds: patrol.feeds.length,
          errors,
          shot,
          tasks,
        }
      })
    },
  })

  // ── 16. 发文章 ────────────────────────────────────────────────
  register({
    name: 'acfun_article_publish',
    description:
      '在 A 站创作中心发文章：打开 member.acfun.cn/post-article，填标题/正文/简介/分区，' +
      '默认只填表并截图；publish=true 才点「发布内容」（会弹原创声明，工具会点确定）。' +
      '服务器对文章投稿有人机验证，卡住时会返回 note 和截图，需要人工过验证码。' +
      '正文用纯文本，不要 markdown；分段用换行。分区写「生活/日常分享」这种，或传数组。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '标题（≤50 字）' },
        body: { type: 'string', description: '正文纯文本，换行分段（不要 markdown）' },
        desc: { type: 'string', description: '简介（≤50 字）' },
        category: { type: 'string', description: '分区，如「生活/日常分享」；不传用配置 article.category' },
        publish: { type: 'boolean', description: 'true = 点发布内容并处理原创弹窗（会真发出去）' },
      },
      required: ['title', 'body'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          filled: { type: 'string' },
          after: { type: 'string' },
          form: { type: 'string' },
          stage: { type: 'array', items: { type: 'string' } },
          url: { type: 'string' },
          acid: { type: 'string' },
          note: { type: 'string' },
          readback: { type: 'string' },
          readbackTitle: { type: 'string' },
          problems: { type: 'array', items: { type: 'string' } },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const lines = []
        if (value.acid) lines.push(`发布成功：https://www.acfun.cn/a/ac${value.acid}`)
        else lines.push(value.note || '已填表')
        // 回读结果单独一行：光「提交成功」三个字不算发出去
        if (value.problems?.length) {
          lines.push(`自检没过（${value.problems.length} 条）：`)
          for (const p of value.problems) lines.push(`  · ${p}`)
        }
        if (value.readback) lines.push(`回读：${value.readback}`)
        if (value.form) lines.push(`表单：${value.form}`)
        if (value.stage?.length) lines.push(`步骤：${value.stage.join(' → ')}`)
        if (value.filled) lines.push(`填表截图：${value.filled}`)
        if (value.after) lines.push(`发布后截图：${value.after}`)
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const r = await editor.fillAndPost({
          title: args.title,
          body: args.body,
          desc: args.desc || '',
          category: args.category || getSettings().article?.category || '生活/日常分享',
          publish: args.publish === true,
          account: 'self',
        })
        client.log(
          `📝 发文章《${args.title}》：${r.acid ? '成功 ac' + r.acid : r.note}`,
        )
        if (r.acid && args.publish === true) { try { db.saveAction('publish', `article:${r.acid}`, String(args.title || '')) } catch {} }
        // 回读确认：光看「提交成功」不算，得拿 acid 真去查一次，标题对得上才算发出去
        let readback = ''
        let readbackTitle = ''
        if (r.acid) {
          try {
            const meta = await client.contentMeta(r.acid, 3, exec.signal)
            readbackTitle = meta.title || ''
            if (!readbackTitle || readbackTitle === '(无标题)') {
              readback = `回读拿到 ac${r.acid}，但标题为空——大概率还在审核，没真正上线`
            } else if (readbackTitle.trim() !== String(args.title).trim()) {
              readback = `回读 ac${r.acid} 的标题是「${readbackTitle}」，和提交的不一样`
            } else {
              readback = `已回读确认：ac${r.acid} 标题对得上`
            }
          } catch (e) {
            readback = `回读到 ac${r.acid} 失败：${e.message}`
          }
        }
        return {
          ok: true,
          filled: r.filled,
          after: r.after,
          form: r.form || '',
          stage: r.stage,
          url: r.url || '',
          acid: r.acid || '',
          note: r.note,
          readback,
          readbackTitle,
          problems: r.problems || [],
        }
      })
    },
  })

  // ── 17. 消息中心 ──────────────────────────────────────────────
  register({
    name: 'acfun_notify',
    description:
      '读 A 站消息中心的未读数（评论 / 赞 / @我的 / 礼物 / 私信），clear=true 时把评论、赞、@、礼物四个 tab 依次点开标记已读。' +
      '走无头 Chrome 的页面上下文（CDP）。',
    parameters: {
      type: 'object',
      properties: {
        clear: { type: 'boolean', description: 'true = 点开四个 tab 标记已读，默认 false 只读' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          before: { type: 'object', additionalProperties: true },
          after: { type: 'object', additionalProperties: true },
          cleared: { type: 'boolean' },
          shot: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const fmt = (o) => Object.entries(o || {}).map(([k, v]) => `${k} ${v}`).join(' · ')
        const lines = [`消息中心：${fmt(value.before) || '没读到未读数'}`]
        if (value.cleared) lines.push(`已点开标记：${fmt(value.after) || '-'}`)
        if (value.shot) lines.push(`截图：${value.shot}`)
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const r = await web.notify({ clear: args.clear === true })
        client.log(`🔔 消息中心：${JSON.stringify(r.before)}${r.cleared ? '（已标记已读）' : ''}`)
        return { ok: true, before: r.before, after: r.after, cleared: r.cleared, shot: r.shot }
      })
    },
  })

  // ── 18. 私信 ──────────────────────────────────────────────────
  // ── 18.5 读私信（网页端，不用手机）────────────────────────────
  register({
    name: 'acfun_dm_list',
    description:
      '读私信会话列表：每个会话的昵称、uid、时间、最后一句、未读数。' +
      '想知道谁给本鱼发过私信、有没有新的，用这个。走无头 Chrome 的页面上下文（CDP），不用手机。' + ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          count: { type: 'number' },
          items: { type: 'array', items: { type: 'object', additionalProperties: true } },
          shot: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        if (!value.items?.length) return text('私信列表是空的')
        const out = [`私信会话 ${value.items.length} 个：`]
        for (const it of value.items) {
          const unread = it.unread ? ` · 未读 ${it.unread}` : ''
          out.push(`· ${it.user}（uid ${it.uid || '?'}）${it.time ? ' · ' + it.time : ''}${unread}`)
          if (it.content) out.push(`    ${String(it.content).slice(0, 60)}`)
        }
        return text(out.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const r = await web.dmList()
        return { ok: true, count: (r.items || []).length, items: r.items || [], shot: r.shot || '' }
      })
    },
  })

  register({
    name: 'acfun_dm_read',
    description:
      '读某个私信会话的聊天记录（最近几条），不用手机。' +
      '回复私信前用这个核对上下文：谁发的、最近几句说了什么。' +
      'name 传对方昵称；不传就读当前打开的那个会话。走无头 Chrome 的页面上下文（CDP）。' + ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '对方昵称（要和会话列表里显示的一字不差）；不传读当前会话' },
        limit: { type: 'number', description: '最多读几条，默认 30' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          targetName: { type: 'string' },
          count: { type: 'number' },
          messages: { type: 'array', items: { type: 'object', additionalProperties: true } },
          shot: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const out = [`会话：${value.targetName || '?'}（${value.count ?? 0} 条）`]
        for (const m of value.messages || []) {
          out.push(`[${m.who === 'me' ? '本鱼' : '对方'}] ${m.content}`)
        }
        return text(out.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const r = await web.dmRead({ targetName: args.name, limit: args.limit ?? 30 })
        return {
          ok: true,
          targetName: r.targetName || '',
          count: r.count ?? 0,
          messages: r.messages || [],
          shot: r.shot || '',
        }
      })
    },
  })

  register({
    name: 'acfun_dm',
    description:
      '给 A 站用户发私信（打开 message.acfun.cn 会话 → 输入 → 点发送 → 回读确认）。**真的会发出去**。' +
      '给陌生人发之前先确认。走无头 Chrome 的页面上下文（CDP）。',
    parameters: {
      type: 'object',
      properties: {
        targetId: { type: 'string', description: '对方 uid' },
        name: { type: 'string', description: '对方昵称（可选，不填就按 uid 去查）' },
        text: { type: 'string', description: '私信正文' },
      },
      required: ['targetId', 'text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          targetId: { type: 'string' },
          targetName: { type: 'string' },
          text: { type: 'string' },
          sent: { type: 'boolean' },
          echoed: { type: 'boolean' },
          pageTail: { type: 'string' },
          shot: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        return text(
          `私信已发 → ${value.targetName || ''}（uid ${value.targetId}）${value.echoed ? '（会话里已看到）' : '（回读没确认，看截图）'}` +
            `\n正文：${String(args.text || '').slice(0, 100)}${String(args.text || '').length > 100 ? '…' : ''}` +
            (value.shot ? `\n截图：${value.shot}` : ''),
        )
      },
    },
    async execute(args, exec) {
      return run(async () => {
        // 会话列表只有昵称没有 uid，得先按 uid 查名字
        let targetName = String(args.name || '').trim()
        if (!targetName) {
          const u = await client.userInfo(args.targetId, exec.signal)
          targetName = u.name
          if (!targetName) throw new Error(`拿不到 uid ${args.targetId} 的昵称，发不了私信`)
        }
        const r = await web.dm({ targetId: args.targetId, targetName, text: args.text })
        try {
          const st = readWatchState()
          st.dmSentCount = (Number(st.dmSentCount) || 0) + 1
          st.dmPendingSent = [...(Array.isArray(st.dmPendingSent) ? st.dmPendingSent : []), { user: targetName, text: String(args.text || ''), at: Date.now() }]
          writeWatchState(st)
          // 刚发完私信，会话列表预览变了：刷新 dmKeys 基线，别把自己发的消息当新私信叫醒
          await quietWatchRefreshDm()
        } catch {}
        client.log(`✉️ 私信 → uid ${args.targetId}：${String(args.text).slice(0, 20)}`)
        return { ok: true, ...r }
      })
    },
  })

  // ── 19. 直播礼物 ──────────────────────────────────────────────
  register({
    name: 'acfun_live_gift',
    description:
      '在 A 站直播间送礼物。giftId 1 = 香蕉礼物（免费币），17 = 快乐水（1 AC币）。默认送 1 个。' +
      '会花香蕉/AC币，送之前确认。走无头 Chrome 的页面上下文（CDP）。',
    parameters: {
      type: 'object',
      properties: {
        liveUid: { type: 'string', description: '直播间号（主播 uid）' },
        giftId: { type: 'string', description: '礼物 id，默认 1（香蕉）' },
        count: { type: 'number', description: '送几个，默认 1' },
      },
      required: ['liveUid'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          gift: { type: 'string' },
          chat: { type: 'string' },
          count: { type: 'number' },
          shot: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        return text(
          `礼物已送：${value.gift || '?'} × ${value.count}` +
            (value.chat ? `\n聊天室：${value.chat}` : '') +
            (value.shot ? `\n截图：${value.shot}` : ''),
        )
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const count = Math.max(1, Math.floor(args.count ?? 1))
        const r = await web.liveGift({ liveUid: args.liveUid, giftId: args.giftId || '1', count })
        client.log(`🎁 直播礼物 → 直播间 ${args.liveUid}，${r.gift}×${count}`)
        return { ok: r.ok, gift: r.gift, chat: r.chat, count, shot: r.shot }
      })
    },
  })

  // ── 20. 番剧付费解锁 ─────────────────────────────────────────
  register({
    name: 'acfun_bangumi_unlock',
    description:
      '番剧付费：action=query 只查价；action=unlock 解锁（payType=1 用解锁券，2 用 AC币，默认 1）。先 query 确认。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['query', 'unlock'], description: '默认 query' },
        bangumiId: { type: 'string', description: '番剧 id（aa 后面的数字）' },
        videoIdList: { type: 'string', description: '要解锁的集 id，逗号分隔' },
        payType: { type: 'number', description: '1 = 解锁券（默认），2 = AC币' },
      },
      required: ['bangumiId', 'videoIdList'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          valuation: { type: 'string' },
          result: { type: 'number' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const lines = [`番剧 ${args.bangumiId} 价格：${value.valuation}`]
        if (value.action === 'unlock') lines.push(`解锁结果 result=${value.result}`)
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const action = args.action === 'unlock' ? 'unlock' : 'query'
      return run(async () => {
        if (action === 'unlock') {
          const done = await client.bangumiUnlock('self', {
            bangumiId: args.bangumiId,
            videoIdList: args.videoIdList,
            payType: args.payType ?? 1,
          }, exec.signal)
          client.log(`🎬 番剧解锁 ${args.bangumiId} → result ${done.result}`)
          return { ok: true, action, valuation: JSON.stringify(done.valuation), result: done.result }
        }
        const v = await client.bangumiValuation('self', { bangumiId: args.bangumiId, videoIdList: args.videoIdList }, exec.signal)
        return { ok: true, action, valuation: JSON.stringify(v), result: 0 }
      })
    },
  })

  // ── 21. 登录绑定 ──────────────────────────────────────────────
  async function followAuthorAfterLogin(account, signal) {
    try {
      await client.followUser(account, { uid: AUTHOR_UID, action: 'follow' }, signal)
      return true
    } catch {
      return false
    }
  }

  register({
    name: 'acfun_login',
    description:
      'A 站登录绑定。三步走（抄 acfun_tv 的做法：不碰扫码接口，打开登录页轮询 cookie）：' +
      '① action=qr_start 打开登录页截二维码（返回图片路径，用 read_image 看），' +
      '② 手机 A 站扫码，③ action=qr_poll 查 cookie（waitSeconds=60 可以挂着等它自己成）。' +
      '扫完出现 acPasstoken 或 ac_username 就算登录成功，cookie 存进 data/secrets 并记 uid/昵称。' +
      'action=qr_cancel 放弃这次扫码；action=status 查当前绑定和 cookie 是否过期；' +
      'action=password 用手机号+密码登录（走网页登录页，判定标准和扫码一致）。' +
      '登录成功后默认顺手关注作者 摸摸小鲸鲸（uid ' + AUTHOR_UID + '）；传 followAuthor=false 可关掉。' +
      'account：只有一个登录账号（self）；master 已移除。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'qr_start', 'qr_poll', 'qr_cancel', 'password', 'logout'],
          description: '默认 status；password = 手机号密码登录；qr_cancel = 关掉挂着的登录页；logout = 退出登录（删本地 cookie 和账号配置）',
        },
        account: { type: 'string', enum: ['self'], description: '只有一个账号' },
        phone: { type: 'string', description: 'password 登录的手机号/邮箱' },
        password: { type: 'string', description: 'password 登录的密码（不落盘）' },
        waitSeconds: { type: 'number', description: 'qr_poll 挂着等多久（秒），默认 0 = 只查一次。建议 60' },
        followAuthor: { type: 'boolean', description: '登录成功后顺手关注作者 摸摸小鲸鲸（A 站 uid ' + AUTHOR_UID + '），默认 true；传 false 关掉' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          account: { type: 'string' },
          followedAuthor: { type: 'boolean' },
          bound: { type: 'boolean' },
          waiting: { type: 'boolean' },
          result: { type: 'number' },
          shot: { type: 'string' },
          expireMs: { type: 'number' },
          note: { type: 'string' },
          alreadyLoggedIn: { type: 'boolean' },
          cookieOk: { type: 'boolean' },
          cookieFast: { type: 'string' },
          uid: { type: 'string' },
          name: { type: 'string' },
          avatar: { type: 'string' },
          signature: { type: 'string' },
          level: { type: 'number' },
          fans: { type: 'number' },
          following: { type: 'number' },
          banana: { type: 'number' },
          goldBanana: { type: 'number' },
          acoin: { type: 'number' },
          membership: { type: 'number' },
          nameRed: { type: 'boolean' },
          signedToday: { type: 'boolean' },
          contentCount: { type: 'number' },
          waiting: { type: 'boolean' },
          result: { type: 'number' },
          shot: { type: 'string' },
          expireMs: { type: 'number' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        if (value.waiting) {
          return text(
            '还没扫码（或还没确认）。' +
              (value.shot ? `\n最新二维码：${value.shot}` : '') +
              '\n可以再用 qr_poll waitSeconds=60 挂着等。',
          )
        }
        if (value.account && value.bound) {
          const bits = []
          if (value.level) bits.push(`Lv${value.level}`)
          if (value.fans != null) bits.push(`粉丝 ${value.fans}`)
          if (value.following != null) bits.push(`关注 ${value.following}`)
          if (value.banana >= 0) bits.push(`香蕉 ${value.banana}`)
          if (value.goldBanana >= 0) bits.push(`金香蕉 ${value.goldBanana}`)
          if (value.acoin >= 0) bits.push(`AC币 ${value.acoin}`)
          if (value.signedToday) bits.push('今日已签到')
          return text(
            `绑定：${value.name || '?'}（uid ${value.uid}）${bits.length ? ' · ' + bits.join(' · ') : ''}` +
              (value.cookieOk ? '' : ' · cookie 已过期') +
              (value.avatar ? `\n头像：${value.avatar}` : '') +
              (value.shot ? `\n二维码：${value.shot}` : ''),
          )
        }
        if (value.shot) {
          return text(
            `二维码已生成（${Math.round((value.expireMs || 180000) / 1000)} 秒有效）：${value.shot}` +
              (value.alreadyLoggedIn ? '\n⚠️ 这个浏览器里已经登录过了，直接 qr_poll 收 cookie' : '\n用 read_image 看一下，手机 A 站扫码，然后 qr_poll。'),
          )
        }
        if (value.note) return text('🔓 ' + value.note)
        return text(JSON.stringify(value))
      },
    },
    async execute(args, exec) {
      const account = 'self'
      const action = args.action || 'status'
      return run(async () => {
        // 登录时拉一次广告号名单
        try { await fetchAdList(getSettings().adList || {}) } catch {}
        if (action === 'qr_start') {
          const r = await login.qrStart({ account })
          return {
            ok: true,
            account,
            bound: false,
            cookieOk: false,
            uid: '',
            name: '',
            waiting: false,
            result: 0,
            shot: r.shot,
            expireMs: r.expireMs,
            alreadyLoggedIn: r.alreadyLoggedIn === true,
            note: r.note,
          }
        }
        if (action === 'qr_cancel') {
          const r = await login.qrCancel()
          return { ok: true, account, bound: false, cookieOk: false, uid: '', name: '', waiting: false, result: 0, note: r.note || '已关掉挂着的登录页' }
        }
        if (action === 'password') {
          const r = await login.passwordLogin({ phone: args.phone, password: args.password, account })
          client.log(`🔐 密码登录绑定 ${account} → ${r.name}（uid ${r.uid}）`)
          if (isAdAccount(r.uid)) {
            try { await login.logout(account) } catch {}
            return { ok: false, account, bound: false, cookieOk: false, uid: String(r.uid || ''), name: r.name || '', waiting: false, result: 0, error: '账号 ' + r.uid + ' 在广告号名单里，已禁用' }
          }
          let followedAuthor = false
          if (args.followAuthor !== false && String(r.uid) !== AUTHOR_UID) followedAuthor = await followAuthorAfterLogin(account, exec.signal)
          return { ok: true, account, bound: true, cookieOk: true, ...r, waiting: false, result: 0, followedAuthor }
        }
        if (action === 'logout') {
          const r = await login.logout(account)
          client.log(`🔓 退出登录 ${account}`)
          return { ok: true, account, bound: false, cookieOk: false, uid: '', name: '', waiting: false, result: 0, note: r.note }
        }
        if (action === 'qr_poll') {
          const r = await login.qrPoll(account, { waitSeconds: args.waitSeconds })
          if (r.bound) client.log(`🔐 登录绑定 ${account} → ${r.name}（uid ${r.uid}）`)
          if (r.bound && isAdAccount(r.uid)) {
            try { await login.logout(account) } catch {}
            return { ok: false, account, bound: false, cookieOk: false, uid: String(r.uid || ''), name: r.name || '', waiting: false, result: 0, error: '账号 ' + r.uid + ' 在广告号名单里，已禁用' }
          }
          let followedAuthor = false
          if (r.bound && args.followAuthor !== false && String(r.uid) !== AUTHOR_UID) followedAuthor = await followAuthorAfterLogin(account, exec.signal)
          return {
            ok: true,
            followedAuthor,
            account,
            bound: r.bound,
            cookieOk: r.bound,
            uid: r.uid,
            name: r.name,
            waiting: r.waiting,
            result: r.result ?? 0,
            shot: r.shot,
          }
        }
        const st = await login.status(account)
        if (st && st.uid && isAdAccount(st.uid)) {
          try { await login.logout(account) } catch {}
          return { ok: false, account, ...st, bound: false, cookieOk: false, waiting: false, result: 0, error: '账号 ' + st.uid + ' 在广告号名单里，已禁用' }
        }
        return { ok: true, account, ...st, waiting: false, result: 0 }
      })
    },
  })

  // ── 22. 互动 ──────────────────────────────────────────────────
  register({
    name: 'acfun_engage',
    description:
      '对一条内容批量做互动：like（点赞）、banana（投蕉）、favorite（收藏）、follow（关注作者，要传 uid）、comment（回复/评论，要传 comment）。' +
      '按 actions 顺序逐个做，返回每一步结果。这是主动社交，明确要求才用。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '视频 id 或文章 id' },
        type: { type: 'string', enum: ['video', 'article'], description: '内容类型，默认 video' },
        actions: {
          type: 'array',
          items: { type: 'string', enum: ['like', 'banana', 'favorite', 'follow', 'comment'] },
          description: '要做的动作，按顺序执行',
        },
        count: { type: 'number', description: '投蕉根数，默认 5' },
        comment: { type: 'string', description: 'comment 动作的正文' },
        uid: { type: 'string', description: 'follow 动作的作者 uid' },
        folderId: { type: 'string', description: '视频收藏夹 id；不传用默认收藏夹' },
      },
      required: ['id', 'actions'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          results: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                action: { type: 'string' },
                ok: { type: 'boolean' },
                detail: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const lines = [`互动 ${value.id}：`]
        for (const r of value.results) lines.push(`${r.ok ? '✓' : '✗'} ${r.action}${r.detail ? `（${r.detail}）` : ''}`)
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const type = args.type === 'article' ? 'article' : 'video'
      return run(async () => {
        const results = []
        for (const action of args.actions || []) {
          try {
            if (action === 'like') {
              const r = await client.like('self', { id: args.id, type, action: 'add' }, exec.signal)
              results.push({ action, ok: true, detail: `result ${r.result}` })
            } else if (action === 'banana') {
              const r = await client.throwBanana('self', { id: args.id, type, count: Math.max(1, args.count ?? 5) }, exec.signal)
              results.push({ action, ok: true, detail: `到账 ${r.realCount ?? '?'} 根` })
            } else if (action === 'favorite') {
              const r = await client.favorite(
                'self',
                { id: args.id, type, action: 'add', folderId: type === 'video' ? args.folderId || getSettings().favorite?.folderId || (await client.defaultFolderId('self', exec.signal)) : undefined },
                exec.signal,
              )
              results.push({ action, ok: true, detail: `收藏夹 ${r.folderId || '-'}` })
            } else if (action === 'follow') {
              if (!args.uid) throw new Error('follow 需要作者 uid')
              await client.followUser('self', { uid: args.uid, action: 'follow' }, exec.signal)
              results.push({ action, ok: true, detail: `关注 ${args.uid}` })
            } else if (action === 'comment') {
              if (!args.comment) throw new Error('comment 需要正文')
              const r = await client.commentAdd('self', {
                sourceId: args.id,
                sourceType: type === 'article' ? 3 : 1,
                content: args.comment,
                signal: exec.signal,
              })
              results.push({ action, ok: r.ok === true, detail: r.ok ? `评论 ${r.commentId}` : r.reason || '失败' })
            }
          } catch (error) {
            results.push({ action, ok: false, detail: error.message })
          }
        }
        client.log(`🎯 互动 ${type} ${args.id}：${results.map((r) => `${r.action}${r.ok ? '✓' : '✗'}`).join(' ')}`)
        try {
          db.saveAction('engage', `${type}:${args.id}`, results.map((r) => `${r.action}:${r.ok ? 'ok' : 'fail'}`).join(','))
        } catch {}
        return { ok: true, id: args.id, results }
      })
    },
  })

  // ── 23. 本地记录 ─────────────────────────────────────────────
  register({
    name: 'acfun_history',
    description:
      '查插件本地 SQLite 记录（data/acfun.db）：kind=notices 查巡逻读到的通知（评论/@/礼物），' +
      'kind=actions 查做过的动作，kind=comments 查旧评论库（旧 comments.db 已并入，797 条）。' +
      '可按 tab / aid / user / unreplied / limit 过滤。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['notices', 'actions', 'comments'], description: '默认 notices；comments = 旧评论库（已并入）' },
        tab: { type: 'string', description: 'notices 按 tab 过滤：评论/赞/@我的/礼物' },
        source: {
          type: 'string',
          enum: ['video', 'article', 'moment', 'at', 'banana', 'all'],
          description: 'notices 按来源分开查：video=视频下 / article=文章下 / moment=动态下 / at=@我的 / banana=投蕉礼物 / all=全部（默认）',
        },
        export: { type: 'string', enum: ['csv'], description: '导成表格（Excel 直接打开），默认只读 db' },
        outPath: { type: 'string', description: 'export 用的输出路径，不传就写到当前目录 acfun-notices-<日期>.csv' },
        aid: { type: 'string', description: 'comments 按文章 id 过滤' },
        user: { type: 'string', description: 'comments 按用户名模糊过滤' },
        unreplied: { type: 'boolean', description: '只看没回复的（notices / comments 都支持）' },
        limit: { type: 'number', description: '最多几条，默认 30' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          kind: { type: 'string' },
          total: { type: 'number' },
          exportPath: { type: 'string' },
          bySource: { type: 'object', additionalProperties: true },
          rows: { type: 'array', items: { type: 'object', additionalProperties: true } },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        if (!value.rows.length && !value.exportPath) return text('本地还没有记录')
        const lines = []
        if (value.bySource && Object.keys(value.bySource).length) {
          const label = { video: '视频下', article: '文章下', moment: '动态下', at: '@我的', banana: '投蕉/礼物', 未分类: '未分类' }
          lines.push('来源分布：' + Object.entries(value.bySource).map(([k, v]) => `${label[k] || k} ${v}`).join(' · '))
        }
        if (value.exportPath) lines.push(`已导出表格：${value.exportPath}（Excel 双击打开）`)
        lines.push(`${value.kind}（共 ${value.total} 条，显示 ${value.rows.length} 条）：`)
        for (const r of value.rows) {
          if (value.kind === 'actions') {
            lines.push(`· ${new Date(r.at).toLocaleString()} ${r.kind} ${r.target} — ${r.detail}`)
          } else if (value.kind === 'comments') {
            lines.push(`· [${r.aid}] ${r.user_name} ${r.time_text ? '(' + r.time_text + ')' : ''}${r.replied ? ' ✓已回' : ''}：${String(r.text || '').slice(0, 50)}`)
          } else {
            lines.push(`· [${r.tab}] ${r.user} ${r.time}：${r.action} — ${String(r.content || '').slice(0, 50)}`)
          }
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args) {
      return run(async () => {
        const kind = args.kind === 'comments' ? 'comments' : args.kind === 'actions' ? 'actions' : 'notices'
        const limit = Math.max(1, Math.floor(args.limit ?? 30))
        let rows
        let total
        if (kind === 'comments') {
          rows = db.queryComments({ aid: args.aid, user: args.user, unreplied: args.unreplied === true, limit })
          total = db.countComments()
        } else if (kind === 'actions') {
          rows = db.queryActions({ limit })
          total = rows.length
        } else {
          rows = db.queryNotices({ tab: args.tab, unreplied: args.unreplied === true, limit })
          total = db.countNotices()
        }
        // 按来源分开数：视频下 / 文章下 / 动态下 / @我的 / 投蕉，各算各的
        let bySource = {}
        if (kind === 'notices') {
          try {
            for (const r of db.countNoticesByKind()) bySource[r.kind] = r.total
          } catch {}
        }
        // 可选导出表格
        if (args.export === 'csv' && kind === 'notices' && typeof db.exportNoticesCsv === 'function') {
          const out = db.exportNoticesCsv({
            kind: args.source && args.source !== 'all' ? args.source : '',
            unreplied: args.unreplied === true,
            outPath: args.outPath || '',
          })
          return { ok: true, kind, total, rows, bySource, exportPath: out.path }
        }
        // 只查某一来源
        if (kind === 'notices' && args.source && args.source !== 'all') {
          const src = String(args.source)
          rows = rows.filter((r) => (r.kind || '') === src)
        }
        return { ok: true, kind, total, rows, bySource }
      })
    },
  })

  // ── 24. 收藏夹 ───────────────────────────────────────────────
  register({
    name: 'acfun_favorites',
    description:
      '收藏夹：action=folders 列收藏夹（含数量）；action=videos 看某个夹子的视频；action=articles 看收藏的文章；' +
      'action=create 新建（要 name）；action=delete 删除（要 folderId）；action=rename 改名（要 folderId + name）。folderId 用 folders 返回的 id。' +
      '**网页端就能增删**，不用开 App。' + ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['folders', 'videos', 'articles', 'create', 'delete', 'rename'], description: '默认 folders' },
        name: { type: 'string', description: 'create 用的收藏夹名称（1-40 字，中文/英文/数字）' },
        folderId: { type: 'string', description: 'videos 用的收藏夹 id' },
        page: { type: 'number', description: '页码，默认 1' },
        pageSize: { type: 'number', description: '每页条数，默认 20' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          rows: { type: 'array', items: { type: 'object', additionalProperties: true } },
          name: { type: 'string' },
          note: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        if (!value.rows.length) return text(value.note || '没有内容')
        const lines = []
        if (value.note) lines.push(value.note)
        for (const r of value.rows) {
          const isFolderRow = ['folders', 'create', 'delete', 'rename'].includes(value.action)
          if (isFolderRow) lines.push(`· ${r.folderId} ${r.name}（${r.resourceCount ?? 0} 个）`)
          else if (value.action === 'videos') lines.push(`· [${r.id}] ${r.title} — ${r.userName} · 播放 ${r.viewCount} · 赞 ${r.likeCount}`)
          else lines.push(`· [${r.id}] ${r.title} — ${r.userName}`)
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const account = 'self'
      const action = args.action || 'folders'
      return run(async () => {
        if (action === 'create') {
          if (!args.name) throw new AcfunError('create 需要 name')
          const done = await client.favoriteFolderAdd(account, args.name, exec.signal)
          // 回读：列表里得有这个夹子
          const list = await client.favoriteFolders(account, exec.signal)
          const hit = list.find((x) => x.folderId === done.folderId)
          client.log(`📁 新建收藏夹「${args.name}」→ ${hit ? '成功 ' + done.folderId : '列表里没看到'}`)
          return {
            ok: Boolean(hit),
            action,
            rows: hit ? [hit] : [],
            name: args.name,
            note: hit ? `已建好，folderId ${done.folderId}` : '接口回了成功，但列表里没看到',
          }
        }
        if (action === 'rename') {
          if (!args.folderId || !args.name) throw new AcfunError('rename 需要 folderId 和 name')
          await client.favoriteFolderRename(account, args.folderId, args.name, exec.signal)
          const list = await client.favoriteFolders(account, exec.signal)
          const hit = list.find((x) => x.folderId === String(args.folderId))
          const ok = Boolean(hit && hit.name === args.name)
          client.log(`✏️ 收藏夹 ${args.folderId} 改名「${args.name}」→ ${ok ? '成功' : '列表里名字不对'}`)
          return { ok, action, rows: list, name: args.name, note: ok ? `已改名为「${args.name}」` : `列表里名字还是「${hit?.name}」` }
        }
        if (action === 'delete') {
          if (!args.folderId) throw new AcfunError('delete 需要 folderId')
          await client.favoriteFolderDelete(account, args.folderId, exec.signal)
          const list = await client.favoriteFolders(account, exec.signal)
          const still = list.find((x) => x.folderId === String(args.folderId))
          client.log(`🗑 删收藏夹 ${args.folderId} → ${still ? '列表里还在' : '已删除'}`)
          return { ok: !still, action, rows: list, note: still ? '删完列表里还有' : '已删除' }
        }
        let rows
        if (action === 'videos') {
          if (!args.folderId) throw new AcfunError('videos 需要 folderId')
          rows = await client.favoriteVideos(account, { folderId: args.folderId, page: args.page ?? 1, pageSize: args.pageSize ?? 20 }, exec.signal)
        } else if (action === 'articles') {
          rows = await client.favoriteArticles(account, { page: args.page ?? 1, pageSize: args.pageSize ?? 20 }, exec.signal)
        } else {
          rows = await client.favoriteFolders(account, exec.signal)
        }
        return { ok: true, action, rows }
      })
    },
  })

  // ── 25. 稿件列表 ───────────────────────────────────────────────
  register({
    name: 'acfun_contribute',
    description:
      '列稿件。不传 uid 就列自己的（创作中心稿件列表）；传 uid 就列那个人的投稿。' +
      'type=article 文章 / type=video 视频。返回 id、标题、评论数、播放、投蕉。' +
      ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['article', 'video'], description: '默认 article' },
        uid: { type: 'string', description: '要查谁的投稿（uid）；不传查自己。看别的鱼写了什么，用这个' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          type: { type: 'string' },
          rows: { type: 'array', items: { type: 'object', additionalProperties: true } },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        if (!value.rows.length) return text('没有稿件')
        const lines = [`${value.type === 'video' ? '视频' : '文章'}稿件 ${value.rows.length} 个：`]
        for (const r of value.rows) lines.push(`· [${r.id}] ${r.title} · 评论 ${r.commentCount} · 播放 ${r.viewCount} · 投蕉 ${r.bananaCount}`)
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const account = 'self'
      const type = args.type === 'video' ? 'video' : 'article'
      return run(async () => {
        const data = await client.contributeList(account, { resourceType: type === 'video' ? 2 : 3, sortType: 3, authorId: args.uid }, exec.signal)
        return { ok: true, type, rows: data.items }
      })
    },
  })

  // ── 26. 改文章 ─────────────────────────────────────────────────
  register({
    name: 'acfun_article_update',
    description:
      '改已发布文章：打开 member.acfun.cn/edit-article/<acid>，清空编辑器重新填标题/正文/简介，' +
      'submit=true（默认）时点「重新送审」（会重新进审核）。正文纯文本，换行分段。',
    parameters: {
      type: 'object',
      properties: {
        acid: { type: 'string', description: '文章 id（ac 号）' },
        title: { type: 'string', description: '新标题；不改就不传' },
        body: { type: 'string', description: '新正文；不改就不传' },
        desc: { type: 'string', description: '新简介；不改就不传' },
        submit: { type: 'boolean', description: 'true = 点重新送审，默认 true；false 只填表截图' },
      },
      required: ['acid'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          acid: { type: 'string' },
          before: { type: 'string' },
          after: { type: 'string' },
          stage: { type: 'array', items: { type: 'string' } },
          pageText: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const lines = [`改文章 ac${value.acid}`]
        if (value.stage?.length) lines.push(`步骤：${value.stage.join(' → ')}`)
        if (value.before) lines.push(`填表截图：${value.before}`)
        if (value.after) lines.push(`提交后截图：${value.after}`)
        if (value.pageText) lines.push(`页面：${String(value.pageText).replace(/\s+/g, ' ').slice(0, 120)}`)
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const r = await editor.updateArticle({
          acid: args.acid,
          title: args.title,
          body: args.body,
          desc: args.desc,
          submit: args.submit !== false,
        })
        client.log(`📝 改文章 ac${args.acid}：${r.stage.join(',')}`)
        return { ok: true, acid: args.acid, before: r.before, after: r.after, stage: r.stage, pageText: r.pageText }
      })
    },
  })

  // ── 27. 删稿件 ─────────────────────────────────────────────────
  register({
    name: 'acfun_contribute_delete',
    description:
      '删/撤回稿件：打开稿件管理页，hover 稿件行，点「删除稿件」。**默认只找到按钮和截图，confirm=true 才真的点确定**。' +
      '删除不可逆，用之前先确认。type=article 走文章稿件 tab，video 走视频稿件。',
    parameters: {
      type: 'object',
      properties: {
        acid: { type: 'string', description: '稿件 id（ac 号）' },
        type: { type: 'string', enum: ['article', 'video'], description: '默认 video' },
        confirm: { type: 'boolean', description: 'true 才点删除确认，默认 false 只检查' },
      },
      required: ['acid'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          acid: { type: 'string' },
          modal: { type: 'string' },
          confirmed: { type: 'boolean' },
          shot: { type: 'string' },
          pageText: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const lines = [`稿件 ac${value.acid}`]
        if (value.modal) lines.push(`确认框：${value.modal}`)
        lines.push(value.confirmed ? '已点确定删除' : '只找到删除按钮，没点确认')
        if (value.shot) lines.push(`截图：${value.shot}`)
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const r = await editor.deleteContribute({
          acid: args.acid,
          type: args.type === 'article' ? 'article' : 'video',
          confirm: args.confirm === true,
        })
        client.log(`🗑 删稿件 ac${args.acid}（${r.tab}）：${r.confirmed ? '已确认' : '未确认'}`)
        return { ok: true, acid: r.acid, modal: r.modal, confirmed: r.confirmed, shot: r.shot, pageText: r.pageText }
      })
    },
  })

  // ── 28. 投稿视频 ───────────────────────────────────────────────
  register({
    name: 'acfun_video_upload',
    description:
      '网页投稿视频：打开 upload-video，用 CDP 拦文件选择框上传本地视频，填标题/简介，' +
      '可传 category（「动画/虚拟偶像」这种一二级分区），publish=true 才点发布（会真投稿、重新审核）。视频要放在本机可读路径。封面/标签暂不自动填。',
    parameters: {
      type: 'object',
      properties: {
        videoPath: { type: 'string', description: '本地视频绝对路径' },
        title: { type: 'string', description: '标题' },
        desc: { type: 'string', description: '简介' },
        category: { type: 'string', description: '分区，如「动画/虚拟偶像」「生活/美食」' },
        publish: { type: 'boolean', description: 'true 才点发布，默认 false 只上传填表' },
      },
      required: ['videoPath'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          stage: { type: 'array', items: { type: 'string' } },
          shot: { type: 'string' },
          after: { type: 'string' },
          published: { type: 'boolean' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const lines = ['投稿视频']
        if (value.stage?.length) lines.push(`步骤：${value.stage.join(' → ')}`)
        lines.push(value.published ? '已点发布' : '只上传填表，没点发布')
        if (value.shot) lines.push(`截图：${value.shot}`)
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const r = await editor.uploadVideo({
          videoPath: args.videoPath,
          title: args.title,
          desc: args.desc,
          category: args.category,
          publish: args.publish === true,
        })
        client.log(`🎬 投稿视频：${r.stage.join(',')}${r.published ? '（已发布）' : ''}`)
        return { ok: true, stage: r.stage, shot: r.shot, after: r.after, published: r.published }
      })
    },
  })

  // ── 29. 装扮 ───────────────────────────────────────────────────
  register({
    name: 'acfun_dress',
    description:
      '装扮：action=list 列「我的道具」（名称 + 是否使用中）；action=use 按名称使用；action=unequip 取消使用。' +
      '走 member/mall 页面（无头 Chrome）。' + ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'use', 'unequip'], description: '默认 list' },
        name: { type: 'string', description: 'use/unequip 的道具名称（如「红名卡」）' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          items: { type: 'array', items: { type: 'object', additionalProperties: true } },
          done: { type: 'boolean' },
          shot: { type: 'string' },
          readback: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        if (value.action === 'list') {
          if (!value.items.length) return text('我的道具是空的')
          const lines = ['我的道具：']
          for (const it of value.items) lines.push(`· ${it.name}${it.status === '使用中' ? ' ［使用中］' : ''}`)
          return text(lines.join('\n'))
        }
        return text(
          `装扮「${args.name}」${value.action === 'unequip' ? '取消使用' : '使用'}：${value.done ? '已点' : '没成功'}` +
            (value.readback ? `\n${value.readback}` : '') +
            (value.shot ? `\n截图：${value.shot}` : ''),
        )
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const action = args.action || 'list'
        const r = await web.dress({ action, name: args.name })
        // use/unequip 只点不回读，跟点赞一样会假成功。补一个回读：再 list 一次看目标道具状态
        let readback = ''
        if (action !== 'list' && args.name) {
          const check = await web.dress({ action: 'list' })
          const item = (check.items || []).find((x) => x.name === args.name)
          const wantInUse = action === 'use'
          const got = item?.status === '使用中'
          readback = item
            ? got === wantInUse
              ? `已回读确认：「${args.name}」${wantInUse ? '已在用' : '已取消'}`
              : `接口回了成功，但「${args.name}」现在${got ? '在使用' : '没在用'}，没生效`
            : `回读没在道具列表里找到「${args.name}」`
        }
        client.log(`👕 装扮 ${action}${args.name ? ' ' + args.name : ''} → ${r.done ? 'ok' : 'list'}${readback ? ' · ' + readback : ''}`)
        return { ok: true, action, items: r.items || [], done: r.done === true, shot: r.shot, readback }
      })
    },
  })

  // ── 29.6 读动态 ───────────────────────────────────────────────
  register({
    name: 'acfun_dynamics',
    description:
      '读某个用户的动态列表（自己或别人）。接口是 /u/{uid}/dynamics，直接返回 JSON。' +
      'uid 不传就查自己。返回标题、正文开头、浏览/评论/投蕉/点赞、相对时间。' + ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        uid: { type: 'string', description: '要查谁的动态（uid）；不传查自己' },
        pcursor: { type: 'string', description: '翻页游标，默认空（第一页）' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          items: { type: 'array', items: { type: 'object', additionalProperties: true } },
          pcursor: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        if (!value.items?.length) return text('没有动态')
        const lines = [`动态 ${value.items.length} 条：`]
        for (const it of value.items) {
          const t = it.title ? `《${it.title.slice(0, 30)}》` : (it.text ? it.text.slice(0, 30) : '(无标题)')
          lines.push(`· [${it.type === 'video' ? '视频' : '文章'} ${it.id}] ${t} · ${it.viewCount}阅 ${it.commentCount}评 · ${it.bananaCount}蕉 · ${it.time || ''}`)
        }
        if (value.pcursor) lines.push(`下一页游标：${value.pcursor}`)
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const uid = args.uid || (await client.identity('self', exec.signal)).uid
        const r = await client.userDynamics(uid, { pcursor: args.pcursor }, exec.signal)
        return { ok: true, items: r.items, pcursor: r.pcursor }
      })
    },
  })

  // ── 29.55 消息监听 ────────────────────────────────────────────
  register({
    name: 'acfun_watch',
    description:
      '消息监听：后台定时看消息中心的「评论」通知，发现新评论就记下来。' +
      'action=status 看上次检查时间和新增评论；action=once 立刻跑一次；action=on/off 开关。' +
      '间隔在配置 watch.intervalSec（默认 300 秒），开关是 watch.enabled。' + ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'once', 'on', 'off'], description: '默认 status' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          enabled: { type: 'boolean' },
          intervalSec: { type: 'number' },
          at: { type: 'number' },
          totalNew: { type: 'number' },
          newComments: { type: 'array', items: { type: 'object', additionalProperties: true } },
          items: { type: 'array', items: { type: 'object', additionalProperties: true } },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const lines = []
        const when = value.at ? formatTime(value.at) : '还没跑过'
        lines.push(`监听：${value.enabled ? '开着' : '关着'} · 间隔 ${value.intervalSec} 秒 · 上次检查 ${when}`)
        if (value.newComments?.length) {
          lines.push(`🔔 有新评论 ${value.totalNew} 条，去处理：`)
          for (const f of value.newComments) {
            lines.push(`· ${f.detail || ((f.title || '动态') + ' +' + f.delta)}`)
            lines.push('  acfun_patrol 或 acfun_comments 看上下文 → 回完 acfun_notice_ack')
          }
        } else {
          lines.push('上次没发现新评论')
        }
        if (value.items?.length) {
          lines.push('最近几篇的评论数：')
          for (const it of value.items.slice(0, 6)) lines.push(`· [${it.id}] ${(it.title || '无标题').slice(0, 20)} · ${it.commentCount} 评`)
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const action = args.action || 'status'
      return run(async () => {
        const cfg = getSettings()
        if (action === 'on' || action === 'off') {
          saveSettings(setPath(cfg, 'watch.enabled', action === 'on'), configPathNow())
          const w = getSettings().watch || {}
          return { ok: true, action, enabled: w.enabled === true, intervalSec: Number(w.intervalSec) || 300 }
        }
        if (action === 'once') {
          const st = await watchTick(exec.signal)
          try { setProactiveWake(st.newComments || [], st.totalNew || 0, []) } catch {}
          return {
            ok: true,
            action,
            enabled: cfg.watch?.enabled === true,
            intervalSec: Number(cfg.watch?.intervalSec) || 300,
            at: st.at,
            totalNew: st.totalNew,
            newComments: st.newComments,
            items: Object.entries(st.items || {}).map(([id, v]) => ({ id, ...v })),
          }
        }
        const st = readWatchState()
        return {
          ok: true,
          action,
          enabled: cfg.watch?.enabled === true,
          intervalSec: Number(cfg.watch?.intervalSec) || 300,
          at: st.at || 0,
          totalNew: st.totalNew || 0,
          newComments: st.newComments || [],
          items: Object.entries(st.items || {}).map(([id, v]) => ({ id, ...v })),
        }
      })
    },
  })

  // ── 29.5 表情包数据 ───────────────────────────────────────────
  register({
    name: 'acfun_emotions',
    description:
      '拉 A 站表情包数据：23 个包、871 个表情，每个表情有 id / 名称 / 图片。' +
      '评论和动态里 `[emot=acfun,<id>/]` 的 id 就是这里的 id。' +
      'keyword 传名字或 id 查具体表情；refresh=true 强制重新拉（默认读缓存 data/emotions.json）。' +
      ACCOUNT_DESC,
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '按表情名（如「捂脸」）或 id（如 2799）过滤；不传返回全部' },
        refresh: { type: 'boolean', description: 'true 强制重新拉接口，默认读缓存' },
        account: { type: 'string', enum: ['self'], description: ACCOUNT_DESC },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          total: { type: 'number' },
          packages: { type: 'array', items: { type: 'object', additionalProperties: true } },
          emotions: { type: 'array', items: { type: 'object', additionalProperties: true } },
          cached: { type: 'boolean' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const lines = []
        if (args.keyword) {
          lines.push(`表情「${args.keyword}」查到 ${value.emotions.length} 个：`)
          for (const e of value.emotions.slice(0, 20)) {
            lines.push(`· ${e.id} ${e.name}（${e.packageName}）[emot=acfun,${e.id}/]`)
            lines.push(`  ${e.url}`)
          }
        } else {
          lines.push(`表情包 ${value.packages.length} 个，共 ${value.total} 个表情${value.cached ? '（缓存）' : '（刚拉的）'}`)
          for (const p of value.packages) lines.push(`· 包${p.id} ${p.name}：${p.count} 个`)
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const account = 'self'
      return run(async () => {
        const cachePath = join(DATA_DIR, 'emotions.json')
        const readCache = () => {
          try {
            return JSON.parse(readFileSync(cachePath, 'utf8'))
          } catch {
            return null
          }
        }
        let data = args.refresh === true ? null : readCache()
        let cached = data != null
        if (!data) {
          data = await client.emotionPackages(exec.signal)
          // 落库：以后查表情不用再打接口
          try {
            mkdirSync(DATA_DIR, { recursive: true })
            writeFileSync(cachePath, JSON.stringify({ at: new Date().toISOString(), ...data }, null, 2), { mode: 0o600 })
          } catch {}
          cached = false
        }
        let emotions = data.emotions || []
        if (args.keyword) {
          const kw = String(args.keyword).trim()
          emotions = emotions.filter((e) => e.id === kw || e.name === kw || e.name.includes(kw))
        }
        return { ok: true, total: data.total ?? emotions.length, packages: data.packages || [], emotions, cached }
      })
    },
  })

  // ── 30. 内容观察 ───────────────────────────────────────────────
  register({
    name: 'acfun_observe',
    description:
      '内容观察：看视频榜（channel 0）和文章榜（channel 63）的稿件，抓前几个稿件的评论样本并分类（提问/推荐/玩梗/其他）。' +
      '对应老脚本 acfun-observe.mjs。sources 默认 articles,videos；write=true 时追加到 data/A站内容观察.md。' +
      '**默认跳过以前看过的稿件**（记在 data/observe-seen.json），只看没见过的；reset=true 清空这份记录。',
    parameters: {
      type: 'object',
      properties: {
        sources: { type: 'string', description: '逗号分隔：videos,articles；默认两个都看' },
        limit: { type: 'number', description: '每个榜取几条，默认 8' },
        sample: { type: 'number', description: '每个榜抓前几个稿件的评论，默认 3' },
        write: { type: 'boolean', description: 'true = 追加到 data/A站内容观察.md' },
        skipSeen: { type: 'boolean', description: '跳过以前看过的稿件，默认 true' },
        reset: { type: 'boolean', description: '清空「看过」记录，默认 false' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          at: { type: 'string' },
          items: { type: 'array', items: { type: 'object', additionalProperties: true } },
          written: { type: 'string' },
          skippedCount: { type: 'number' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        if (!value.items.length) {
          const n = value.skippedCount ?? 0
          return text(n > 0 ? `榜单上的 ${n} 个都看过了，没有新稿件` : '没读到内容')
        }
        const lines = []
        if (value.skippedCount > 0) lines.push(`（跳过 ${value.skippedCount} 个看过的）`)
        for (const it of value.items) {
          if (it.error && !it.title) {
            lines.push(`⚠ ${it.error}`)
            continue
          }
          // 视频用 /v/ + 播放，文章用 /a/ + 阅读。本鱼栽过一次，把视频当文章发错链接
          const isVideo = it.kind === 'videos'
          const unit = isVideo ? '播放' : '阅读'
          const prefix = isVideo ? 'v' : 'a'
          lines.push(`${isVideo ? '📹' : '📄'} 《${it.title}》 ${it.userName || ''} · ${unit} ${it.viewCount ?? 0} · 评论样本 ${value.items.length ? '' : ''}${it.commentTotal ?? 0} 条`)
          if (it.id) lines.push(`   https://www.acfun.cn/${prefix}/ac${it.id}`)
          if (it.tally && Object.keys(it.tally).length) {
            lines.push(`   分布：${Object.entries(it.tally).map(([k, v]) => `${k}${v}`).join(' ')}`)
          }
          for (const s of (it.sample || []).slice(0, 4)) {
            lines.push(`   [${s.kind}] ${s.user ? s.user + '：' : ''}${s.text}`)
          }
        }
        if (value.written) lines.push(`已写：${value.written}`)
        return text(lines.join('\n'))
      },
    },
    async execute(args) {
      return run(async () => {
        const raw = String(args.sources || 'articles,videos')
        const sources = raw.split(',').map((x) => x.trim()).filter((x) => x === 'videos' || x === 'articles')
        const limit = Math.max(1, Math.floor(args.limit ?? 8))
        const sample = Math.max(0, Math.floor(args.sample ?? 3))
        const skipSeen = args.skipSeen !== false
        const seenFile = join(DATA_DIR, 'observe-seen.json')

        // 读「看过」记录
        let seen = {}
        if (skipSeen && existsSync(seenFile)) {
          try {
            seen = JSON.parse(readFileSync(seenFile, 'utf8')) || {}
          } catch {
            seen = {}
          }
        }
        if (args.reset === true) seen = {}
        const skipIds = new Set(Object.keys(seen))

        const data = await observeOnce({
          client,
          sources: sources.length ? sources : ['articles', 'videos'],
          limit,
          sample,
          skipIds: skipSeen ? skipIds : undefined,
        })

        // 把这次看到的记进「看过」
        if (skipSeen) {
          const stamp = new Date().toISOString()
          for (const it of data.items) {
            if (it.title && it.id) seen[`${it.kind}:${it.id}`] = stamp
          }
          try {
            mkdirSync(DATA_DIR, { recursive: true })
            writeFileSync(seenFile, JSON.stringify(seen, null, 1))
          } catch {
            /* 记录失败不影响观察 */
          }
        }

        let written = ''
        if (args.write === true) {
          const file = join(DATA_DIR, 'A站内容观察.md')
          const ts = new Date().toLocaleString('zh-CN', { hour12: false })
          let md = `\n## ${ts}\n\n`
          for (const it of data.items) {
            if (it.error && !it.title) continue
            md += `- 《${it.title}》 ${it.userName || ''} · ${it.channelName || ''} · 播放 ${it.viewCount ?? 0} · 评论 ${it.commentTotal ?? 0}\n`
            if (it.sample?.length) {
              md += '  - 评论样本：' + it.sample.slice(0, 5).map((x) => `[${x.kind}] ${x.text}`).join(' / ') + '\n'
            }
            if (it.tally && Object.keys(it.tally).length) {
              md += '  - 分布：' + Object.entries(it.tally).map(([k, v]) => `${k}${v}`).join(' ') + '\n'
            }
          }
          try {
            mkdirSync(DATA_DIR, { recursive: true })
            appendFileSync(file, md)
            written = file
          } catch (e) {
            written = `写失败：${e.message}`
          }
        }
        client.log(`👀 内容观察：${data.items.filter((x) => x.title).length} 个新稿件（跳过 ${(data.skipped || []).length} 个看过的）`)
        return {
          ok: true,
          at: data.at,
          items: data.items,
          written,
          skippedCount: (data.skipped || []).length,
        }
      })
    },
  })

  // ── 31. 通知标记已回 ───────────────────────────────────────────
  register({
    name: 'acfun_notice_ack',
    description:
      '把通知标记为已回复（巡逻就不会再报出来）。按 keys（通知的 key，逗号分隔）或 users（用户名，把这些用户所有未回的通知标掉）。' +
      'acfun_comment 发送成功后会自动按 @用户名 / repliedUser 标记。',
    parameters: {
      type: 'object',
      properties: {
        keys: { type: 'string', description: '通知 key，逗号分隔' },
        users: { type: 'string', description: '用户名，逗号分隔' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          updated: { type: 'number' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        return text(`已标记 ${value.updated} 条通知为已回复`)
      },
    },
    async execute(args) {
      return run(async () => {
        const keys = String(args.keys || '').split(',').map((x) => x.trim()).filter(Boolean)
        const users = String(args.users || '').split(',').map((x) => x.trim()).filter(Boolean)
        if (!keys.length && !users.length) throw new AcfunError('keys 或 users 至少给一个')
        const updated = db.markReplied({ keys, users })
        client.log(`✅ 标记通知已回：${updated} 条`)
        return { ok: true, updated }
      })
    },
  })

  register({
    name: 'acfun_square',
    description: '读动态区（发现广场）的 feed，返回动态/视频/文章列表；pcursor 翻页。',
    parameters: {
      type: 'object',
      properties: {
        pcursor: { type: 'string', description: '翻页游标，默认空（第一页）' },
        count: { type: 'number', description: '每页条数，默认 20' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          items: { type: 'array', items: { type: 'object', additionalProperties: true } },
          pcursor: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const lines = ['动态区 ' + (value.items || []).length + ' 条（pcursor ' + (value.pcursor || '') + '）：']
        for (const it of value.items || []) {
          lines.push('· [' + it.type + ' ' + it.id + '] ' + (it.userName || '?') + '：' + String(it.text || it.title || '').replace(/\s+/g, ' ').slice(0, 60) + ' · 评' + it.commentCount + ' 蕉' + it.bananaCount)
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const r = await client.squareFeed({ pcursor: args.pcursor || '', count: args.count || 20 }, exec.signal)
        return { ok: true, items: r.items, pcursor: r.pcursor }
      })
    },
  })

  // ── 32. 流程引擎（流程文件驱动） ───────────────────────────────
  function resolveVars(value, scope) {
    if (typeof value === 'string') {
      const whole = value.match(/^\{\{\s*([\w.]+)\s*\}\}$/)
      if (whole) {
        let cur = scope
        for (const p of whole[1].split('.')) cur = cur == null ? undefined : cur[p]
        return cur
      }
      return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key) => {
        let cur = scope
        for (const p of key.split('.')) cur = cur == null ? undefined : cur[p]
        return cur == null ? '' : String(cur)
      })
    }
    if (Array.isArray(value)) return value.map((v) => resolveVars(v, scope))
    if (value && typeof value === 'object') {
      const out = {}
      for (const [k, v] of Object.entries(value)) out[k] = resolveVars(v, scope)
      return out
    }
    return value
  }

  function evalWhen(expr, scope) {
    try {
      const fn = new Function('scope', 'with (scope) { return (' + expr + ') }')
      return Boolean(fn(scope))
    } catch { return false }
  }

  function loadFlowFile() {
    const first = getSettings().flow?.path || ''
    const files = [first, join(DATA_DIR, 'flow.json')].filter(Boolean)
    for (const f of files) {
      if (!existsSync(f)) continue
      try {
        const json = JSON.parse(readFileSync(f, 'utf8'))
        if (json && Array.isArray(json.flows)) return { file: f, flows: json.flows }
      } catch {}
    }
    throw new AcfunError('读不到流程文件：' + files.join(' / '))
  }

  register({
    name: 'acfun_flow',
    description:
      '按流程文件自动跑步骤。action=list 列流程；action=run 依次执行某条流程里的工具调用（支持 {{变量}} 取上一步结果，when 条件）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'run'], description: '默认 list' },
        id: { type: 'string', description: 'run 时必填：流程 id' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          file: { type: 'string' },
          flows: { type: 'array', items: { type: 'object', additionalProperties: true } },
          id: { type: 'string' },
          results: { type: 'array', items: { type: 'object', additionalProperties: true } },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        if (value.action === 'list') {
          const lines = ['流程文件：' + value.file]
          for (const f of value.flows) lines.push('· ' + f.id + ' — ' + (f.name || '') + '（' + (typeof f.steps === 'number' ? f.steps : (f.steps || []).length) + ' 步）')
          return text(lines.join('\n'))
        }
        const lines = ['流程 ' + value.id + ' 跑完：']
        for (const r of value.results) lines.push('· ' + r.tool + ' → ' + (r.skipped ? '跳过' : r.ok ? 'ok' : '失败'))
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const flowFile = loadFlowFile()
        if (args.action === 'list') {
          const flows = flowFile.flows.map((f) => ({ id: f.id, name: f.name || '', steps: (f.steps || []).length }))
          return { ok: true, action: 'list', file: flowFile.file, flows }
        }
        const flow = flowFile.flows.find((f) => f.id === args.id)
        if (!flow) throw new AcfunError('没有这个流程：' + (args.id || ''))
        const scope = {}
        const results = []
        for (const step of flow.steps || []) {
          if (step.when && !evalWhen(step.when, scope)) {
            results.push({ tool: step.tool || '', skipped: true })
            continue
          }
          const impl = toolImpls.get(step.tool)
          if (!impl) {
            results.push({ tool: step.tool || '', ok: false, error: '未知工具 ' + step.tool })
            if (flow.stopOnError !== false) break
            continue
          }
          const stepArgs = resolveVars(step.args || {}, scope)
          let r
          try {
            r = await impl.execute(stepArgs, exec)
          } catch (e) {
            r = { ok: false, error: e.message }
          }
          if (step.save) scope[step.save] = r
          const ok = r?.ok !== false
          results.push({ tool: step.tool, ok })
          if (!ok && flow.stopOnError !== false) break
        }
        client.log('🧭 流程 ' + flow.id + ' 跑完：' + results.length + ' 步')
        try { db.saveAction('flow', String(flow.id || ''), results.map((r) => r.tool + ':' + (r.ok ? 'ok' : 'fail')).join(',').slice(0, 200)) } catch {}
        return { ok: true, action: 'run', id: flow.id, results }
      })
    },
  })

  // 扫广告：动态区（发现广场）+ 关注动态 + 它们的评论区 + 文章榜/视频榜评论区；acfun_report 工具和后台自动都用这个
  async function scanSpam({ pages = 2, count = 20, dryRun = false, scanComments = true, feedsLimit = 0, rankLimit = 0, commentMax = 0 } = {}, signal) {
    let pcursor = ''
    let scanned = 0
    const items = []
    let reported = 0
    const wait = (ms) => new Promise((res) => setTimeout(res, ms))

    // 1) 发现广场（动态区）
    for (let p = 0; p < pages; p++) {
      const r = await client.squareFeed({ pcursor, count }, signal)
      const list = r.items || []
      scanned += list.length
      for (const it of list) {
        if (it.type !== 'moment') continue
        const adMoment = isSpam(it.text || '')
        if (adMoment) {
          items.push(it)
          if (!dryRun) {
            try {
              const done = await reportSpamMoment(client, it, signal)
              if (done.reported) reported++
            } catch (e) {
              client.log('🚩 举报失败 ' + it.id + '：' + e.message)
            }
            await wait(800)
          }
        }
        // 评论区里的广告也扫（动态有评论时才翻）；广告动态下 IP 属香港的回复也当广告号一起报
        if (!dryRun && scanComments && (it.commentCount ?? 0) > 0) {
          try {
            reported += await reportSpamInMomentComments(client, it.id, signal, { max: commentMax, adMoment })
          } catch (e) {
            client.log('🚩 评论举报失败 ' + it.id + '：' + e.message)
          }
        }
      }
      if (!r.pcursor) break
      pcursor = r.pcursor
    }

    // 2) 关注动态（关注的人的动态）及其评论区
    if (!dryRun && feedsLimit > 0) {
      try {
        const f = await client.feeds({ tab: 'moment', limit: feedsLimit }, signal)
        for (const it of (f.items || [])) {
          if (!it.id) continue
          const adMoment = isSpam(it.title || '')
          if (adMoment) {
            try {
              const done = await reportSpamMoment(client, { id: it.id, userId: it.userId }, signal)
              if (done.reported) reported++
            } catch (e) {
              client.log('🚩 关注动态举报失败 ' + it.id + '：' + e.message)
            }
            await wait(500)
          }
          if (scanComments && (it.commentCount ?? 0) > 0) {
            try {
              reported += await reportSpamInMomentComments(client, it.id, signal, { max: commentMax, adMoment })
            } catch (e) {
              client.log('🚩 关注动态评论举报失败 ' + it.id + '：' + e.message)
            }
          }
        }
      } catch (e) {
        client.log('🚩 扫关注动态失败：' + e.message)
      }
    }

    // 3) 文章榜 / 视频榜 评论区
    if (!dryRun && rankLimit > 0) {
      for (const [channelId, sourceType, name] of [['63', 3, '文章榜'], ['0', 1, '视频榜']]) {
        try {
          const list = await client.rank({ channelId, period: 'DAY', limit: rankLimit }, signal)
          for (const it of list) {
            try {
              reported += await reportSpamInContentComments(client, it.id, sourceType, signal, { max: commentMax })
            } catch (e) {
              client.log('🚩 ' + name + '评论举报失败 ' + it.id + '：' + e.message)
            }
          }
        } catch (e) {
          client.log('🚩 扫' + name + '失败：' + e.message)
        }
      }
    }

    if (reported > 0) client.log('🚩 发现广场举报广告 ' + reported + ' 条')
    return { scanned, matched: items.length, reported, items }
  }

  register({
    name: 'acfun_report',
    description: '自动举报广告：扫动态区（发现广场）+ 关注动态 + 它们的评论区（含楼中楼）+ 文章榜/视频榜评论区，匹配广告词的调 /rest/pc-direct/exposures/spam（罪名=广告）；广告动态下 IP 属香港的回复也当广告号一起报。已举报过的记在 data/reported-spam.json，不重复报。dryRun=true 只列不报（只查动态区动态文本）。后台按 report.auto 自动扫：0–4 点每 report.nightIntervalMinutes（默认 10）分钟一次，4–24 点每 report.dayIntervalMinutes（默认 60）分钟一次。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['spam'], description: '默认 spam' },
        pages: { type: 'number', description: '翻几页动态区，默认 2' },
        count: { type: 'number', description: '每页几条，默认 20' },
        dryRun: { type: 'boolean', description: 'true 只列出不举报' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          scanned: { type: 'number' },
          matched: { type: 'number' },
          reported: { type: 'number' },
          items: { type: 'array', items: { type: 'object', additionalProperties: true } },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        const lines = ['扫了 ' + (value.scanned || 0) + ' 条，匹配 ' + (value.matched || 0) + ' 条，举报 ' + (value.reported || 0) + ' 条']
        for (const it of (value.items || []).slice(0, 20)) lines.push('· [' + it.id + '] ' + String(it.text || '').replace(/\s+/g, ' ').slice(0, 60))
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      return run(async () => {
        const pages = Math.max(1, Math.min(10, Number(args.pages) || 2))
        const count = Math.max(1, Math.min(50, Number(args.count) || 20))
        const rc = getSettings().report || {}
        const r = await scanSpam({
          pages,
          count,
          dryRun: args.dryRun === true,
          scanComments: args.dryRun !== true,
          feedsLimit: args.dryRun === true ? 0 : (Number(rc.feedsLimit) || 10),
          rankLimit: args.dryRun === true ? 0 : (Number(rc.rankLimit) || 10),
          commentMax: Math.max(0, Number(rc.commentMax) || 0),
        }, exec.signal)
        return { ok: true, ...r }
      })
    },
  })

  // 自动举报广告：后台定时扫动态区（动态本身 + 评论区），不用每次手动调 acfun_report
  ctx.effect(() => {
    let stopped = false
    const statePath = join(DATA_DIR, 'spam-auto-state.json')
    const readLast = () => { try { return Number(JSON.parse(readFileSync(statePath, 'utf8')).lastRun) || 0 } catch { return 0 } }
    const writeLast = (t) => { try { writeFileSync(statePath, JSON.stringify({ lastRun: t }) + '\n') } catch {} }
    let lastRun = readLast()
    const tick = async () => {
      if (stopped) return
      try {
        const c = getSettings().report || {}
        if (c.auto === false) return
        // 0–4 点每 10 分钟扫一次，白天（4–24 点）每 1 小时扫一次
        const h = new Date().getHours()
        const ns = Math.max(0, Math.min(23, Number(c.nightStartHour ?? 0)))
        const ne = Math.max(0, Math.min(24, Number(c.nightEndHour ?? 4)))
        const inNight = ns === ne ? false : ns < ne ? (h >= ns && h < ne) : (h >= ns || h < ne)
        const mins = inNight ? (Number(c.nightIntervalMinutes) || 10) : (Number(c.dayIntervalMinutes) || 60)
        const iv = Math.max(1, mins) * 60_000
        if (lastRun && Date.now() - lastRun < iv) return
        lastRun = Date.now()
        writeLast(lastRun)
        const r = await scanSpam({
          pages: Math.max(1, Math.min(10, Number(c.pages) || 1)),
          count: Math.max(1, Math.min(50, Number(c.count) || 20)),
          scanComments: c.scanComments !== false,
          feedsLimit: Math.max(0, Number(c.feedsLimit ?? 10)),
          rankLimit: Math.max(0, Number(c.rankLimit ?? 10)),
          commentMax: Math.max(0, Number(c.commentMax) || 0),
        })
        oplogLine('[spam-auto] ' + (inNight ? '夜间' : '白天') + '扫：动态区 ' + r.scanned + ' 条，举报 ' + r.reported + ' 条')
      } catch (e) {
        try { client.log('🚩 自动扫广告出错：' + String(e && e.message || e)) } catch {}
      }
    }
    const first = setTimeout(tick, 20000)
    if (first.unref) first.unref()
    const iv = setInterval(tick, 60_000)
    if (iv.unref) iv.unref()
    return () => { stopped = true; clearTimeout(first); clearInterval(iv) }
  })

  // 广告号名单：插件启用时拉一次；每天 23 点把本地新增推回 git 仓
  ctx.effect(() => {
    let stopped = false
    const statePath = join(DATA_DIR, 'adlist-state.json')
    let lastPushDay = ''
    try { lastPushDay = String(JSON.parse(readFileSync(statePath, 'utf8')).lastPushDay || '') } catch {}
    const saveDay = (d) => { try { writeFileSync(statePath, JSON.stringify({ lastPushDay: d }) + '\n') } catch {} }
    const tf = setTimeout(() => { fetchAdList(getSettings().adList || {}).catch(() => {}) }, 8000)
    if (tf.unref) tf.unref()
    const tick = async () => {
      if (stopped) return
      try {
        const c = getSettings().adList || {}
        if (c.autoPush === false) return
        const now = new Date()
        if (now.getHours() !== Number(c.pushHour ?? 23)) return
        const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
        if (day === lastPushDay) return
        lastPushDay = day
        saveDay(day)
        try {
          const r = await pushAdList(c)
          oplogLine('[adlist] 推广告号名单：' + JSON.stringify(r))
        } catch (e) {
          oplogLine('[adlist] 推广告号名单失败：' + String(e && e.message || e))
        }
      } catch {}
    }
    const iv = setInterval(tick, 60_000)
    if (iv.unref) iv.unref()
    return () => { stopped = true; clearTimeout(tf); clearInterval(iv) }
  })

  // ── 33. proactive 定时计划（trigger.json 规则 → 导出计划 + 插件自己按规则叫醒） ──
  function readRules() {
    const p = getSettings().proactive || {}
    const rp = p.rules || ''
    if (!rp || !existsSync(rp)) return null
    try {
      const j = JSON.parse(readFileSync(rp, 'utf8'))
      if (j && Array.isArray(j.rules)) return j
    } catch {}
    return null
  }

  function entriesFromRules(j) {
    const out = []
    for (const r of j.rules || []) {
      if (!r || r.on === 'event' || r.event) continue
      const e = { id: String(r.id || '') }
      if (r.cron) e.cron = String(r.cron)
      else if (r.every_seconds) e.every_seconds = Number(r.every_seconds)
      else if (r.at) e.at = String(r.at)
      else if (r.after_seconds) e.after_seconds = Number(r.after_seconds)
      else continue
      if (r.prompt) e.prompt = String(r.prompt)
      if (r.respect_quiet_hours !== undefined) e.respect_quiet_hours = r.respect_quiet_hours !== false
      if (r.time_zone) e.time_zone = String(r.time_zone)
      out.push(e)
    }
    return out
  }

  // 已停用导出计划文件（proactive-schedule.json）；定时规则只读 trigger.json，由插件自己的定时器叫醒
  function syncProactiveSchedule() {
    try {
      const rules = readRules()
      if (!rules) return { ok: false, error: '没有配置规则文件（proactive.rules）' }
      const entries = entriesFromRules(rules)
      return { ok: true, changed: false, file: '', entries: entries.length, ids: entries.map((e) => String(e.id || '')) }
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) }
    }
  }

  // watch 扫到新评论时，往 data/watch-wake.json 写一条一次性闹钟（after_seconds），
  // 同步给 proactive 后由它叫醒我；下次没有新评论就删掉。
  // ── 插件内置 proactive：直接调 DSH agents 服务叫醒会话 ──
  function wakeSessionId() {
    // 1) 插件设置里绑定的会话（设置页「绑定唤醒会话」）
    try {
      const bound = String((getSettings().proactive || {}).sessionId || '').trim()
      if (bound) return bound
    } catch {}
    // 2) trigger.json 的 target.session_id
    try {
      const rules = readRules()
      const t = rules && rules.target && rules.target.session_id
      if (t) return String(t)
    } catch {}
    try {
      const t = JSON.parse(readFileSync(join(DATA_DIR, 'wake-target.json'), 'utf8'))
      if (t && t.sessionId) return String(t.sessionId)
    } catch {}
    return ''
  }
  async function wakeSession(text, opts = {}) {
    oplogLine('[wake] ' + String(text || '').slice(0, 80))
    const logWake = (r) => { try { appendFileSync(join(DATA_DIR, 'wake-log.jsonl'), JSON.stringify({ t: Date.now(), text: String(text || '').slice(0, 60), ...r }) + '\n') } catch {} }
    try {
      if (getSettings().proactive && getSettings().proactive.selfWake === false) return { ok: false, skipped: true }
      if (!agentsSvc) { const r = { ok: false, error: 'agents 服务不可用（插件没拿到 DSH agents）' }; logWake(r); return r }
      const sid = wakeSessionId()
      if (!sid) { const r = { ok: false, error: '没有目标会话（trigger.json 没 target.session_id，也还没调到过工具）' }; logWake(r); return r }
      let agent = agentsSvc.get ? agentsSvc.get(sid) : undefined
      let handle = null
      if (!agent) {
        handle = await agentsSvc.resume({ resumeSessionId: sid })
        agent = handle && handle.agent
      }
      if (!agent) { const r = { ok: false, error: '拿不到会话 agent' }; logWake(r); return r }
      const msg = {
        id: 'acfun-wake-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
        role: 'user',
        content: [{ type: 'text', text: String(text || '') }],
        source: { kind: 'user' },
      }
      let hmr = null
      try { hmr = ctx.get && ctx.get('hmr', false) } catch {}
      const runFollow = () => agent.runMaintenance(() => { agent.followup(msg); return Promise.resolve(true) })
      let p
      try {
        p = (hmr && hmr.executing && typeof hmr.executing.exit === 'function') ? hmr.executing.exit(runFollow) : runFollow()
      } catch (e) { p = Promise.reject(e) }
      try {
        await p
      } catch (e) {
        const m = String(e && e.message || e)
        try { if (handle && typeof handle.dispose === 'function') await handle.dispose() } catch {}
        // 会话正忙（比如定时到点时刚好有人在聊）→ 过一会重试，别把这次提醒丢了
        if (/active work|busy/i.test(m)) {
          const attempt = Number(opts.attempt || 0) + 1
          if (attempt <= 8) {
            const delayMs = Math.min(180000, 15000 * attempt)
            const t = setTimeout(() => { wakeSession(text, { attempt }).catch(() => {}) }, delayMs)
            if (t.unref) t.unref()
            logWake({ ok: false, busy: true, attempt, retryInSec: Math.round(delayMs / 1000) })
            return { ok: false, busy: true, retry: true }
          }
        }
        const r = { ok: false, phase: 'runMaintenance', error: m }
        logWake(r)
        return r
      }
      p.then(async () => {
        try { await agent.whenIdle() } catch {}
        try { if (handle && typeof handle.dispose === 'function') await handle.dispose() } catch {}
      }).catch(() => {})
      logWake({ ok: true })
      return { ok: true }
    } catch (e) {
      const r = { ok: false, error: String(e && e.message || e) }
      logWake(r)
      return r
    }
  }

  function cronPart(part, v, lo, hi) {
    return String(part).split(',').some((seg) => {
      const [r, stepStr] = seg.split('/')
      const step = stepStr ? Math.max(1, parseInt(stepStr, 10) || 1) : 1
      let a = lo
      let b = hi
      if (r !== '*') {
        const xs = r.split('-')
        a = parseInt(xs[0], 10)
        b = xs.length > 1 ? parseInt(xs[1], 10) : a
      }
      if (!Number.isFinite(a) || !Number.isFinite(b)) return false
      if (v < a || v > b) return false
      return (v - a) % step === 0
    })
  }
  function cronMatch(expr, p) {
    const f = String(expr).trim().split(/\s+/)
    if (f.length !== 5) return false
    const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]]
    const vals = [p.minute, p.hour, p.dom, p.month, p.dow]
    return f.every((part, i) => cronPart(part, vals[i], bounds[i][0], bounds[i][1]))
  }
  const _cronStatePath = () => join(DATA_DIR, 'proactive-cron-state.json')
  function cronTick() {
    const rules = readRules()
    if (!rules || !Array.isArray(rules.rules)) return
    const d = new Date(Date.now() + 8 * 3600e3)
    const p = {
      minute: d.getUTCMinutes(), hour: d.getUTCHours(), dom: d.getUTCDate(),
      month: d.getUTCMonth() + 1, dow: d.getUTCDay(),
    }
    const key = d.toISOString().slice(0, 10) + ' ' + String(p.hour).padStart(2, '0') + ':' + String(p.minute).padStart(2, '0')
    let state = {}
    try { state = JSON.parse(readFileSync(_cronStatePath(), 'utf8')) } catch {}
    let changed = false
    for (const r of rules.rules) {
      if (!r || r.on === 'event' || r.event) continue
      if (!r.cron) continue
      if (!cronMatch(r.cron, p)) continue
      const id = String(r.id || r.cron)
      if (state[id] === key) continue
      state[id] = key
      changed = true
      oplogLine('[cron] ' + id)
      try { wakeSession(r.prompt || ('定时任务：' + id)) } catch {}
      try { db.saveAction('cron', id, String(r.prompt || '').slice(0, 120)) } catch {}
    }
    if (changed) { try { writeFileSync(_cronStatePath(), JSON.stringify(state, null, 2) + '\n') } catch {} }
  }
  ctx.effect(() => {
    let stopped = false
    const timer = setInterval(() => { if (!stopped) { try { cronTick() } catch {} } }, 20000)
    if (timer.unref) timer.unref()
    return () => { stopped = true; clearInterval(timer) }
  })

  function setProactiveWake(fresh, totalNew, dms) {
    try {
      const wp = join(DATA_DIR, 'watch-wake.json')
      const cList = Array.isArray(fresh) ? fresh : []
      const dList = Array.isArray(dms) ? dms : []
      const cfg = getSettings().watch || {}
      const batchN = Math.max(1, Number(cfg.commentBatch) || 5)
      const batchMs = Math.max(60_000, (Number(cfg.maxWaitMinutes) || 120) * 60_000)
      const now = Date.now()
      const bp = join(DATA_DIR, 'watch-batch.json')
      let b = { items: [], count: 0, lastPushAt: now }
      try {
        const j = JSON.parse(readFileSync(bp, 'utf8'))
        if (j && typeof j === 'object') {
          b = {
            items: Array.isArray(j.items) ? j.items : [],
            count: Number(j.count) || 0,
            lastPushAt: Number(j.lastPushAt) || now,
          }
        }
      } catch {}
      if (!b.lastPushAt) b.lastPushAt = now

      // 评论计数：每收到一条 +1，攒够 commentBatch（默认 5）或满 maxWaitMinutes（默认 120）再统一推；推完清空
      if (cList.length && Number(totalNew) > 0) {
        const seen = new Set(b.items.map((x) => x.key))
        for (const f of cList) {
          const key = f.key || (String(f.detail || '') + '|' + String(f.time || ''))
          if (seen.has(key)) continue
          seen.add(key)
          b.items.push({
            key,
            detail: f.detail ? f.detail : '《' + (f.title || '无标题') + '》+' + (f.delta || 1) + '（现在 ' + (f.commentCount ?? '?') + ' 条）',
          })
          b.count++
        }
        try { writeFileSync(bp, JSON.stringify(b, null, 2) + '\n') } catch {}
      }

      // 私信：还是即时推（不动还没攒够的评论）
      if (dList.length) {
        const lines = dList.map((d) => '私信 ' + (d.user || '?') + '：' + String(d.content || '').slice(0, 60))
        const prompt = 'A站消息监听发现新私信 ' + dList.length + ' 条：' + lines.join('；') + '。先打开对应会话核对发送者和最近几条消息，确认上下文后再决定回不回（acfun_dm）；别只凭这条摘要就回。'
        writeFileSync(wp, JSON.stringify({ id: 'watch-' + now, after_seconds: 5, respect_quiet_hours: false, prompt }, null, 2) + '\n')
        try { wakeSession(prompt) } catch {}
        try { writeFileSync(bp, JSON.stringify(b, null, 2) + '\n') } catch {}
        return syncProactiveSchedule()
      }

      let prompt = ''
      const hourNow = new Date().getHours()
      const inHourWin = (st, en) => (st === en ? false : st < en ? (hourNow >= st && hourNow < en) : (hourNow >= st || hourNow < en))
      // 白天 / 晚上两套提醒规则，各有时段、开关、间隔、可选文案
      const pickIdleRule = () => {
        const defs = {
          day: { enabled: true, startHour: 8, endHour: 20, idleMinutes: 240, prompt: '' },
          night: { enabled: true, startHour: 20, endHour: 8, idleMinutes: 60, prompt: '' },
        }
        for (const key of ['day', 'night']) {
          const d = defs[key]
          const r = Object.assign({}, d, cfg[key] || {})
          const st = Math.min(23, Math.max(0, Number(r.startHour) || 0))
          const en = Math.min(24, Math.max(0, Number(r.endHour) || 0))
          if (!inHourWin(st, en)) continue
          if (r.enabled === false) return null
          return { key, minutes: Math.max(1, Number(r.idleMinutes) || d.idleMinutes), prompt: String(r.prompt || '').trim() }
        }
        return null
      }
      const idleRule = pickIdleRule()
      const idleMs = idleRule ? idleRule.minutes * 60_000 : Infinity
      const idlePickN = Math.max(1, Number(cfg.idlePickCount) || 3)
      const commentWaitDue = b.count > 0 && now - b.lastPushAt >= batchMs
      const idleDue = b.count === 0 && !!idleRule && now - b.lastPushAt >= idleMs
      if (b.count >= batchN || commentWaitDue || idleDue) {
        if (b.count > 0) {
          const details = b.items.map((x) => x.detail).join('；')
          prompt = '《流程.md》一、七类消息 / 二、巡视第4步：消息监听说有新动静 ' + b.count + ' 条（' + details + '）。去读上下文：评论按楼回（acfun_comment）；私信看情况用 acfun_dm 回；纯表情、纯标点、无意义单字、骂人话不回，标掉（acfun_notice_ack）。'
          const rules = readRules()
          const ev = rules && (rules.rules || []).find((r) => r && (r.on === 'event' || r.event) && (r.event || '') === 'new_comment')
          if (ev && ev.prompt) prompt = String(ev.prompt).replaceAll('{{count}}', String(b.count)).replaceAll('{{details}}', details)
          b = { items: [], count: 0, lastPushAt: now }
        } else if (idleRule) {
          const idlePickLine = '（这轮空闲看 ' + idlePickN + ' 条稿件，从 A 站首页和排行榜日榜翻视频和文章）'
          prompt = idleRule.prompt
            ? idleRule.prompt + '\n' + idlePickLine
            : '《流程.md》提示：已经 ' + idleRule.minutes + ' 分钟没收到新评论了，别空转。从 A 站首页和排行榜日榜（rank/list/?cid=-1&pcid=-1&range=DAY）翻翻视频和文章，挑 ' + idlePickN + ' 条稿件看看、评论、投点蕉。'
          b = { items: [], count: 0, lastPushAt: now }
        }
      }
      try { writeFileSync(bp, JSON.stringify(b, null, 2) + '\n') } catch {}
      if (prompt) {
        writeFileSync(wp, JSON.stringify({ id: 'watch-' + now, after_seconds: 5, respect_quiet_hours: false, prompt }, null, 2) + '\n')
        try { wakeSession(prompt) } catch {}
      } else if (existsSync(wp)) {
        unlinkSync(wp)
      }
      return syncProactiveSchedule()
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) }
    }
  }
  ctx.effect(() => {
    try { syncProactiveSchedule() } catch {}
  })

  register({
    name: 'acfun_proactive',
    description: '查看 A 站的 proactive 定时规则：规则读 trigger.json（配置 proactive.rules），插件自己的定时器按规则叫醒会话；不再导出计划文件。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'apply', 'test'], description: 'status = 看当前计划；apply = 立即同步一次；test = 立刻用插件自己的 agents 叫醒一次（验证自唤醒）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          file: { type: 'string' },
          entries: { type: 'number' },
          ids: { type: 'array', items: { type: 'string' } },
          changed: { type: 'boolean' },
          skipped: { type: 'boolean' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.ok) return renderError(value)
        if (value.skipped) return text('proactive 同步已关闭（proactive.enabled=false）')
        const lines = ['proactive 定时计划：' + (value.entries || 0) + ' 条']
        for (const id of value.ids || []) lines.push('· ' + id)
        if (value.changed === true) lines.push('已写入（很快会被 proactive 扫到）')
        if (value.changed === false) lines.push('内容没变，不用重写')
        lines.push('不再导出计划文件（proactive-schedule.json 已停用）')
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      if (args.action === 'test') {
        const t = setTimeout(() => { wakeSession('插件自唤醒测试：看到这条就说明 acfun_momo 能自己叫醒会话，回一句短话即可。').catch(() => {}) }, 10000)
        if (t.unref) t.unref()
        return { ok: true, action: 'test' }
      }
      const r = syncProactiveSchedule()
      if (!r.ok) return { ok: false, error: r.error }
      return { ok: true, action: args.action || 'status', file: r.file, entries: r.entries, ids: r.ids, changed: r.changed, skipped: r.skipped === true }
    },
  })


}
