// A 站（acfun.cn）接口层。
//
// 只做三件事：读 cookie、发请求、把返回整理成顺手的数据。
// 不打印 cookie；所有错误信息里只有路径，没有内容。

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { currentUid, DATA_DIR } from './settings.js'
import { isAdAccount } from './adlist.js'

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

const ORIGIN = 'https://www.acfun.cn'
const REQUEST_TIMEOUT_MS = 25_000

export class AcfunError extends Error {
  constructor(message, extra = {}) {
    super(message)
    this.name = 'AcfunError'
    this.extra = extra
  }
}

/** 评论里是不是在贴代码——插件层先拦下，别交给 A 站风控（风控会吞成仅自己可见）。 */
export function looksLikeCode(text) {
  const s = String(text || '')
  if (!s.trim()) return false
  const pats = [
    /```/,                                       // 代码块
    /`[^`\n]{4,}`/,                              // 行内代码
    /^\s*(?:import|from)\s+[\w.]+/m,             // import
    /^\s*(?:def|class|function)\s+\w+/m,
    /^\s*(?:const|let|var)\s+\w+\s*=/m,
    /^\s*(?:if|for|while|switch)\s*\(/m,
    /^\s*(?:print|console\.log|printf)\s*\(/m,
    /=>/,
    /^\s*#!/m,
    /\b(?:requests\.(?:get|post|Session)\s*\(|fetch\s*\()/,
    /^\s*(?:npm|pnpm|pip3?|apt|sudo)\s+(?:install|i|add)\b/m,
  ]
  if (pats.some((re) => re.test(s))) return true
  // 没有明显语句，但符号满屏的多行文本
  const lines = s.split(/\n/).filter((l) => l.trim().length > 0)
  const sym = (s.match(/[{}()\[\];=<>]/g) || []).length
  if (lines.length >= 2 && sym / s.length > 0.22) return true
  return false
}

/** 图片稿记录：在获取稿件信息时就把「图多文少」的稿子记下来，后面直接跳过不抓正文。 */
const IMAGE_HEAVY_FILE = join(DATA_DIR, 'image-heavy.json')

export function recordImageHeavy(acid, info = {}) {
  try {
    let state = { articles: {} }
    try { state = JSON.parse(readFileSync(IMAGE_HEAVY_FILE, 'utf8')) || { articles: {} } } catch {}
    if (!state.articles || typeof state.articles !== 'object') state.articles = {}
    state.articles[String(acid)] = {
      title: String(info.title || ''),
      imageCount: Number(info.imageCount) || 0,
      chars: Number(info.chars) || 0,
      at: Date.now(),
    }
    writeFileSync(IMAGE_HEAVY_FILE, JSON.stringify(state, null, 2) + '\n')
    return true
  } catch {
    return false
  }
}

export function isRecordedImageHeavy(acid) {
  try {
    const state = JSON.parse(readFileSync(IMAGE_HEAVY_FILE, 'utf8'))
    return !!(state && state.articles && state.articles[String(acid)])
  } catch {
    return false
  }
}

/** 读一个文本文件；读不到就给一句人话。 */
function readText(path, what) {
  try {
    return readFileSync(path, 'utf8').trim()
  } catch (error) {
    throw new AcfunError(`${what}读不到：${path}（${error.code || error.message}）`)
  }
}

/** 从 HTML 里抠出从 marker 后第一个 { 开始的完整 JSON 对象。 */
export function extractJsonAfter(text, marker) {
  const at = text.indexOf(marker)
  if (at < 0) return null
  const start = text.indexOf('{', at)
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

/** 从 HTML 里抠 `window.xxx = {...}` 这种内联 JSON。 */
function extractInlineJson(html, assign) {
  const at = html.indexOf(assign)
  if (at < 0) return null
  const start = html.indexOf('{', at + assign.length)
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < html.length; i++) {
    const ch = html[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 正文 HTML → 纯文本：<p>/<br> 换行，其余标签去掉，常见实体还原。 */
export function htmlToText(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 视频页内联的 ksPlayJson → [{quality,width,height,url,backupUrl}]，按清晰度从高到低。 */
function playUrlsFrom(inline) {
  const raw = inline?.currentVideoInfo?.ksPlayJson
  if (!raw) return []
  let ks = null
  try {
    ks = typeof raw === 'string' ? JSON.parse(raw) : raw
  } catch {
    return []
  }
  const out = []
  for (const set of ks?.adaptationSet || []) {
    for (const rep of set?.representation || []) {
      if (!rep?.url) continue
      out.push({
        quality: rep.qualityLabel || rep.qualityType || (rep.height ? `${rep.height}p` : ''),
        width: rep.width ?? null,
        height: rep.height ?? null,
        url: String(rep.url),
        backupUrl: Array.isArray(rep.backupUrl) && rep.backupUrl[0] ? String(rep.backupUrl[0]) : '',
      })
    }
  }
  return out.sort((a, b) => (b.height ?? 0) - (a.height ?? 0))
}

function timeoutSignal(signal, ms = REQUEST_TIMEOUT_MS) {
  const timer = AbortSignal.timeout(ms)
  if (!signal) return timer
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timer])
  return timer
}

function nowText() {
  const d = new Date(Date.now() + 8 * 3600e3)
  return d.toISOString().replace('T', ' ').slice(0, 19)
}

/** sourceType: 1 = 视频，3 = 文章 */
export function normalizeSourceType(value) {
  if (value === 1 || value === '1' || value === 'video') return 1
  if (value === 3 || value === '3' || value === 'article') return 3
  // 动态的评论：2026-12-08 实测评论接口认 sourceType=4（投蕉那边是 resourceType=10，别混）
  if (value === 4 || value === '4' || value === 'moment') return 4
  return null
}

export function createClient(configSource) {
  // config 可以是对象，也可以是每次调用都取的函数（设置页改完立刻生效）
  const cfg = () => (typeof configSource === 'function' ? configSource() : configSource)
  const lastCommentAt = { self: 0 }
  const identityCache = new Map()

  function cookieFor(account = 'self') {
    if (account !== 'self') {
      throw new AcfunError(`只有一个登录账号（self）；master 已移除`)
    }
    return readText(cfg().cookiePath, '登录账号的 cookie ')
  }

  function headersFor(account, extra = {}) {
    return {
      'User-Agent': UA,
      Cookie: cookieFor(account),
      Referer: `${ORIGIN}/`,
      ...extra,
    }
  }

  async function request(path, { account = 'self', method = 'GET', form, referer, signal, headersExtra } = {}) {
    const url = path.startsWith('http') ? path : `${ORIGIN}${path}`
    const headers = headersFor(account, { ...(referer ? { Referer: referer } : {}), ...(headersExtra || {}) })
    let body
    if (form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
      body = new URLSearchParams(form).toString()
    }
    let res
    try {
      res = await fetch(url, { method, headers, body, signal: timeoutSignal(signal), redirect: 'follow' })
    } catch (error) {
      const reason = error.name === 'TimeoutError' ? '请求超时' : error.message
      throw new AcfunError(`请求失败：${reason}`, { url })
    }
    const text = await res.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      // 不是 JSON 的接口（比如动态页）由调用方自己解析 HTML
    }
    return { status: res.status, text, json, url }
  }

  function unwrap(result, what) {
    const json = result.json
    if (!json) {
      throw new AcfunError(`${what}返回的不是 JSON（HTTP ${result.status}）`, { url: result.url })
    }
    if (typeof json.result === 'number' && json.result !== 0) {
      const message = json.error_msg || json.msg || `result=${json.result}`
      throw new AcfunError(`${what}失败：${message}`, { result: json.result, url: result.url })
    }
    return json
  }

  async function personalInfo(account = 'self', signal) {
    const result = await request('/rest/pc-direct/user/personalInfo', { account, signal })
    const json = unwrap(result, '读账号信息')
    return json.info || {}
  }

  async function identity(account = 'self', signal) {
    const hit = identityCache.get(account)
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.info
    const info = await personalInfo(account, signal)
    const slim = { uid: String(info.userId ?? ''), userName: info.userName || '' }
    identityCache.set(account, { at: Date.now(), info: slim })
    return slim
  }

  async function wallet(account = 'self', signal) {
    const result = await request('/rest/pc-direct/pay/wallet/acoinBalance', { account, signal })
    const json = unwrap(result, '读 AC 币余额')
    return json.data || {}
  }

  async function accountStatus(account = 'self', signal) {
    const [info, walletData] = await Promise.all([personalInfo(account, signal), wallet(account, signal)])
    return {
      account,
      uid: String(info.userId ?? ''),
      userName: info.userName || '',
      banana: info.banana ?? null,
      goldBanana: info.goldBanana ?? null,
      acoin: walletData.aCoinAmount ?? null,
      signedToday: info.signIn === true,
      membership: info.membershipState ?? null,
      following: Number(info.following ?? 0) || 0,
      fans: Number(info.followedNum ?? info.followed ?? 0) || 0,
      level: Number(info.level ?? 0) || 0,
      avatar: info.headUrl || info.avatarImage || '',
      signature: info.signature || '',
    }
  }

  async function signIn(account = 'self', signal) {
    const result = await request('/rest/pc-direct/user/signIn', { account, method: 'POST', signal })
    const json = result.json
    if (!json) throw new AcfunError(`签到返回的不是 JSON（HTTP ${result.status}）`)
    if (json.result !== 0) {
      const message = json.error_msg || json.msg || `result=${json.result}`
      return { ok: false, message, result: json.result }
    }
    return { ok: true, message: json.msg || '签到成功', bananaDelta: json.bananaDelta ?? null }
  }

  async function midgroundToken(account = 'self', signal) {
    const result = await request('https://id.app.acfun.cn/rest/web/token/get', {
      account,
      method: 'POST',
      form: { sid: 'acfun.midground.api' },
      signal,
    })
    const json = result.json || {}
    const token = json['acfun.midground.api_st']
    if (!token) throw new AcfunError('拿不到点赞用的 midground token（cookie 可能过期）')
    return token
  }

  async function interact(account, { action = 'add', objectType, objectId }, signal) {
    const token = await midgroundToken(account, signal)
    const result = await request(`https://kuaishouzt.com/rest/zt/interact/${action}`, {
      account,
      method: 'POST',
      form: {
        kpn: 'ACFUN_APP',
        kpf: 'PC_WEB',
        subBiz: 'mainApp',
        interactType: 1,
        objectType: String(objectType),
        objectId: String(objectId),
        'acfun.midground.api_st': token,
      },
      signal,
    })
    const json = result.json || {}
    return { result: json.result ?? null, raw: json }
  }

  async function follow(account, { uid, action = 'follow' }, signal) {
    const groups = await request('/rest/pc-direct/relation/getGroups', { account, signal })
    const groupJson = unwrap(groups, '读关注分组')
    const groupId = groupJson.groupList?.[0]?.groupId ?? '0'
    const result = await request('/rest/pc-direct/relation/follow', {
      account,
      method: 'POST',
      form: {
        toUserId: String(uid),
        action: action === 'unfollow' ? '2' : '1',
        groupId: String(groupId),
      },
      signal,
    })
    const json = unwrap(result, action === 'unfollow' ? '取关' : '关注')
    return { groupId: String(groupId), result: json.result ?? 0 }
  }

  async function commentList({ sourceId, sourceType, page = 1 }, signal) {
    const result = await request(
      `/rest/pc-direct/comment/list?sourceId=${encodeURIComponent(sourceId)}&sourceType=${sourceType}&page=${page}`,
      { signal },
    )
    return unwrap(result, '读评论')
  }

  function slimComment(c) {
    return {
      commentId: c.commentId,
      userId: String(c.userId ?? ''),
      userName: c.userName || '',
      content: c.content || '',
      postDate: c.postDate ?? null,
      likeCount: c.likeCount ?? 0,
      floor: c.floor ?? null,
      isUp: Boolean(c.isUp),
      subCommentCount: c.subCommentCount ?? 0,
      ipLocation: c.ipLocation || '',
    }
  }

  // 2026-12-18 实测：主评论接口每楼只回前 3 条楼中楼，subCommentCount 可能更多。
  // 要看完得单独调 /rest/pc-direct/comment/sublist（按 rootCommentId 翻页）。
  async function commentSubList({ sourceId, sourceType, rootCommentId, page = 1 }, signal) {
    const q = new URLSearchParams({
      sourceId: String(sourceId),
      sourceType: String(sourceType),
      rootCommentId: String(rootCommentId),
      page: String(page),
      supportZtEmot: 'true',
    })
    const result = await request(`/rest/pc-direct/comment/sublist?${q}`, { signal })
    const json = unwrap(result, '读楼中楼')
    return {
      subComments: (json.subComments || []).map(slimComment),
      subCommentCount: json.subCommentCount ?? 0,
      totalPage: json.totalPage ?? 1,
    }
  }

  async function comments({ sourceId, sourceType, page = 1, minLikes = 0, includeSub = true }, signal) {
    const json = await commentList({ sourceId, sourceType, page }, signal)
    const pick = (arr) =>
      (arr || [])
        .map(slimComment)
        .filter((c) => (c.likeCount || 0) >= minLikes)
    const hot = pick(json.hotComments)
    const roots = pick(json.rootComments)
    const subs = {}
    if (includeSub) {
      for (const [rootId, value] of Object.entries(json.subCommentsMap || {})) {
        subs[rootId] = (value?.subComments || []).map(slimComment)
      }
      const seen = new Set()
      for (const root of [...hot, ...roots]) {
        const rootId = String(root.commentId)
        if (seen.has(rootId)) continue
        seen.add(rootId)
        const need = Number(root.subCommentCount ?? 0)
        if (need > (subs[rootId]?.length ?? 0)) {
          try {
            const all = []
            let p = 1
            let totalPage = 1
            do {
              const res = await commentSubList({ sourceId, sourceType, rootCommentId: rootId, page: p }, signal)
              all.push(...res.subComments)
              totalPage = res.totalPage || 1
              p++
              if (p <= totalPage) await new Promise((r) => setTimeout(r, 100))
            } while (p <= totalPage && p <= 5000)
            subs[rootId] = all
          } catch {}
        }
      }
    }
    return {
      commentCount: json.commentCount ?? 0,
      totalPage: json.totalPage ?? 1,
      hot,
      roots,
      subs,
    }
  }

  async function commentAdd(account, { sourceId, sourceType, content, commentId, forceAge = false, signal }) {
    // 广告号名单：用 cookie 发评论前先对比当前账号 uid，命中就禁用（不让发）
    const uid = currentUid()
    if (uid && isAdAccount(uid)) throw new AcfunError('账号 ' + uid + ' 在广告号名单里，已禁用，不能发评论')
    // 评论里禁止贴代码（会被 A 站风控吞成仅自己可见）
    if (looksLikeCode(content)) throw new AcfunError('评论里不能贴代码（会被风控吞），换个说法')
    // 1) 防重复：这个楼层里已经回过就不再发
    if (commentId && commentId !== 'root') {
      try {
        const list = await commentList({ sourceId, sourceType, page: 1 }, signal)
        const me = await identity(account, signal)
        const mine = (list.subCommentsMap?.[String(commentId)]?.subComments || []).filter(
          (x) => String(x.userId) === me.uid,
        )
        if (mine.length > 0) {
          return {
            ok: false,
            skipped: true,
            reason: `楼层 ${commentId} 里这个号已经回过 ${mine.length} 条，不再重复`,
          }
        }
        // 一个根评论下的回复有上限（每个回复算一条，默认 10，可在 comment.maxReplies 改，0 = 不限制）
        const cid = String(commentId)
        const allRoots = [...(list.rootComments || []), ...(list.hotComments || [])]
        const subOf = async (rid) => {
          const all = []
          let p = 1
          let totalPage = 1
          do {
            const res = await commentSubList({ sourceId, sourceType, rootCommentId: rid, page: p }, signal)
            all.push(...(res.subComments || []))
            totalPage = res.totalPage || 1
            p++
            if (p <= totalPage) await new Promise((r) => setTimeout(r, 100))
          } while (p <= totalPage && p <= 5000)
          return all
        }
        let rootId = ''
        let total = 0
        if (allRoots.some((r) => String(r.commentId) === cid)) rootId = cid
        if (!rootId) {
          for (const [rid, v] of Object.entries(list.subCommentsMap || {})) {
            if ((v?.subComments || []).some((x) => String(x.commentId) === cid)) { rootId = String(rid); break }
          }
        }
        if (rootId) {
          const rootObj = allRoots.find((r) => String(r.commentId) === rootId)
          const maxReplies = Math.max(0, Number(cfg().maxReplies ?? 10) || 0)
          const declared = Number(rootObj?.subCommentCount ?? 0) || 0
          if (maxReplies > 0 && declared >= maxReplies) total = declared
          else {
            try {
              const subs = await subOf(rootId)
              total = Math.max(subs.length, declared)
            } catch {
              total = Math.max((list.subCommentsMap?.[rootId]?.subComments || []).length, declared)
            }
          }
        } else {
          // 首 3 条楼中楼里没找到目标楼层：逐楼翻，确认它在哪个根评论下面
          for (const r of allRoots) {
            const rid = String(r.commentId)
            if (!(Number(r.subCommentCount ?? 0) > 0)) continue
            try {
              const subs = await subOf(rid)
              if (subs.some((x) => String(x.commentId) === cid)) {
                rootId = rid
                total = Math.max(subs.length, Number(r.subCommentCount ?? 0))
                break
              }
            } catch {}
          }
        }
        const maxReplies = Math.max(0, Number(cfg().maxReplies ?? 10) || 0)
        if (rootId && maxReplies > 0 && total >= maxReplies) {
          return {
            ok: false,
            skipped: true,
            reason: `根评论 ${rootId} 下已经有 ${total} 条回复，超过上限 ${maxReplies} 条，不再回复`,
          }
        }
      } catch {
        // 查不到就不拦（和原来的脚本一个态度）
      }
    }

    // 2) 防挖坟：发布超过半年，不评论
    let pageMeta = null
    if (!forceAge) {
      pageMeta = await contentMeta(sourceId, sourceType, signal)
      if (pageMeta.ageDays !== null && pageMeta.ageDays > cfg().maxAgeDays) {
        const updated = new RegExp(`(${new Date().getFullYear()}|${new Date().getFullYear() - 1})\\s*版|更新|新版|修订`).test(
          pageMeta.title || '',
        )
        if (!updated) {
          return {
            ok: false,
            skipped: true,
            reason: `内容已发布 ${pageMeta.ageDays} 天（>${cfg().maxAgeDays} 天），按规矩不挖坟`,
            title: pageMeta.title,
            ageDays: pageMeta.ageDays,
          }
        }
      }
    }

    // 3) 限流：同一个号两条评论至少隔 minCommentGapSeconds
    const gap = (cfg().minCommentGapSeconds ?? 6) * 1000
    const wait = lastCommentAt[account] + gap - Date.now()
    if (wait > 0) await sleep(Math.min(wait, gap))

    const form = {
      sourceId: String(sourceId),
      sourceType: String(sourceType),
      content,
    }
    if (commentId && commentId !== 'root') {
      form.commentId = String(commentId)
      form.replyToCommentId = String(commentId)
    }
    const referer = sourceType === 3 ? `${ORIGIN}/a/ac${sourceId}` : `${ORIGIN}/v/ac${sourceId}`
    const result = await request('/rest/pc-direct/comment/add', {
      account,
      method: 'POST',
      form,
      referer,
      signal,
    })
    const json = result.json || {}
    lastCommentAt[account] = Date.now()
    if (!json.commentId) {
      return {
        ok: false,
        reason: json.error_msg || json.msg || `result=${json.result ?? '?'}`,
        result: json.result ?? null,
      }
    }

    // 4) 回读：刚发完评论列表刷新有延迟，先等一会儿；还没出现再补一次
    let verified = false
    const needle = String(content).slice(0, 20)
    for (const waitMs of [1500, 2000]) {
      await sleep(waitMs)
      try {
        const after = await commentList({ sourceId, sourceType, page: 1 }, signal)
        const all = [...(after.rootComments || []), ...Object.values(after.subCommentsMap || {}).flatMap((v) => v?.subComments || [])]
        verified = all.some((c) => String(c.commentId) === String(json.commentId) || String(c.content || '').includes(needle))
        if (verified) break
      } catch {
        verified = false
      }
    }

    return {
      ok: true,
      commentId: json.commentId,
      verified,
      ageDays: pageMeta?.ageDays ?? null,
      title: pageMeta?.title || '',
    }
  }

  /** 创作中心稿件列表（resourceType 3=文章）；自己的文章从这里拿，不写死 id。 */
  async function contributeList(account = 'self', { resourceType = 3, sortType = 3, pcursor = 0, authorId } = {}, signal) {
    const me = authorId ? { uid: String(authorId) } : await identity(account, signal)
    const result = await request('https://member.acfun.cn/list/api/queryContributeList', {
      account,
      method: 'POST',
      form: {
        pcursor: String(pcursor),
        resourceType: String(resourceType),
        sortType: String(sortType),
        authorId: me.uid,
        keyword: '',
      },
      referer: 'https://member.acfun.cn/video-history',
      signal,
    })
    const json = unwrap(result, '读稿件列表')
    return {
      items: (json.feed || []).map((x) => ({
        id: String(x.resourceId ?? x.dougaId ?? x.contentId ?? ''),
        title: x.contentTitle || x.title || '',
        commentCount: x.commentCount ?? 0,
        viewCount: x.viewCount ?? 0,
        bananaCount: x.bananaCount ?? 0,
        type: 'article',
      })),
    }
  }

  /** 全站/分区排行榜。channelId 0=视频全站，63=文章全站。 */
  async function rank({ channelId = 0, subChannelId = '', period = 'WEEK', limit = 10 } = {}, signal) {
    const result = await request(
      `/rest/pc-direct/rank/channel?channelId=${encodeURIComponent(channelId)}&subChannelId=${encodeURIComponent(subChannelId)}&rankPeriod=${period}&rankLimit=${limit}`,
      { signal },
    )
    const json = unwrap(result, '读排行榜')
    return (json.rankList || [])
      .map((x) => ({
        id: String(x.contentId ?? x.dougaId ?? ''),
        title: x.contentTitle || x.title || '',
        authorId: String(x.authorId ?? x.userId ?? ''),
        authorName: x.userName || '',
        type: String(channelId) === '63' ? 'article' : 'video',
        channelName: x.channelName || '',
        viewCount: x.viewCount ?? 0,
        commentCount: x.commentCount ?? 0,
      }))
      .filter((x) => x.id && x.title)
  }

  /** 番剧付费：查价（valuation）/ 解锁（videoList，payType 1=解锁券） */
  async function bangumiValuation(account, { bangumiId, videoIdList }, signal) {
    const list = Array.isArray(videoIdList) ? videoIdList.join(',') : String(videoIdList || '')
    const result = await request('/rest/pc-direct/new-bangumi/pay/valuation', {
      account,
      method: 'POST',
      form: { bangumiId: String(bangumiId), videoIdList: list },
      referer: `${ORIGIN}/bangumi/aa${bangumiId}`,
      signal,
    })
    return unwrap(result, '查番剧价格')
  }

  async function bangumiUnlock(account, { bangumiId, videoIdList, payType = 1 }, signal) {
    const valuation = await bangumiValuation(account, { bangumiId, videoIdList }, signal)
    const list = Array.isArray(videoIdList) ? videoIdList.join(',') : String(videoIdList || '')
    const result = await request('/rest/pc-direct/new-bangumi/pay/videoList', {
      account,
      method: 'POST',
      form: { bangumiId: String(bangumiId), videoIdList: list, payType: String(payType) },
      referer: `${ORIGIN}/bangumi/aa${bangumiId}`,
      signal,
    })
    const json = unwrap(result, '番剧解锁')
    return { valuation, result: json.result ?? 0 }
  }

  async function commentLike(account, { sourceId, sourceType, commentId, action = 'add' }, signal) {
    const referer = sourceType === 3 ? `${ORIGIN}/a/ac${sourceId}` : `${ORIGIN}/v/ac${sourceId}`
    const result = await request(action === 'delete' ? '/rest/pc-direct/comment/unlike' : '/rest/pc-direct/comment/like', {
      account,
      method: 'POST',
      form: { sourceId: String(sourceId), sourceType: String(sourceType), commentId: String(commentId) },
      referer,
      signal,
    })
    const json = unwrap(result, action === 'delete' ? '取消评论点赞' : '给评论点赞')
    return { result: json.result ?? 0 }
  }

  async function commentDelete(account, { sourceId, sourceType, commentId }, signal) {
    const referer = sourceType === 3 ? `${ORIGIN}/a/ac${sourceId}` : `${ORIGIN}/v/ac${sourceId}`
    const result = await request('/rest/pc-direct/comment/delete', {
      account,
      method: 'POST',
      form: { commentId: String(commentId), sourceId: String(sourceId), sourceType: String(sourceType) },
      referer,
      signal,
    })
    const json = unwrap(result, '删评论')
    return { result: json.result ?? 0 }
  }

  function resolveType(type) {
    if (type === 'video' || type === '2' || type === 2) return 2
    if (type === 'article' || type === '3' || type === 3) return 3
    // 动态：2026-12-07 抓包实测，resourceType=10（不是 4/5）
    if (type === 'moment') return 10
    if (/^\d+$/.test(String(type))) return Number(type)
    return null
  }

  async function like(account, { id, type = 'video', action = 'add' }, signal) {
    if (type === 'moment') {
      // 2026-12-18 实测：动态点赞走 zt interact，result=1 才是成功
      const token = await midgroundToken(account, signal)
      const result = await request(
        action === 'delete' ? 'https://kuaishouzt.com/rest/zt/interact/delete' : 'https://kuaishouzt.com/rest/zt/interact/add',
        {
          account,
          method: 'POST',
          form: {
            objectId: String(id),
            objectType: '10',
            userId: '',
            'acfun.midground.api_st': token,
            kpn: 'ACFUN_APP',
            kpf: 'PC_WEB',
            subBiz: 'mainApp',
            interactType: '1',
          },
          referer: `${ORIGIN}/moment/am${id}`,
          signal,
        },
      )
      const json = (result && result.json) || {}
      if (json.result !== 1) throw new AcfunError(json.error_msg || '动态点赞失败')
      return { type: 10, action, result: 1 }
    }
    const t = resolveType(type)
    if (!t) throw new AcfunError('type 只能是 video 或 article')
    const objectType = t === 2 ? 2 : 3
    const done = await interact(account, { action: action === 'delete' ? 'delete' : 'add', objectType, objectId: id }, signal)
    return { type: t, action, result: done.result }
  }

  /** 收藏夹：夹子列表 / 视频内容 / 文章内容 */
  async function favoriteFolders(account = 'self', signal) {
    const result = await request('/rest/pc-direct/favorite/folder/list', { account, signal })
    const json = unwrap(result, '读收藏夹')
    return (json.dataList || []).map((x) => ({
      folderId: String(x.folderId),
      name: x.name || '',
      resourceCount: x.resourceCount ?? 0,
      type: x.type ?? 1,
    }))
  }

  /**
   * 新建收藏夹。2026-11-29 实测：参数就是最朴素的 name，但 Referer 必须是
   * https://www.acfun.cn/member/favourite （英式拼写 favourite，不是 favorite）。
   * 之前一直失败就是 referer 不对 + 路径拼错。
   */
  async function favoriteFolderAdd(account = 'self', name, signal) {
    if (!name) throw new AcfunError('新建收藏夹要给 name')
    const result = await request('/rest/pc-direct/favorite/folder/add', {
      account,
      method: 'POST',
      form: { name: String(name) },
      referer: `${ORIGIN}/member/favourite`,
      signal,
    })
    const json = unwrap(result, '新建收藏夹')
    return { folderId: String(json.data?.folderId ?? ''), name: json.data?.name || String(name) }
  }

  /** 改收藏夹名：folder/update，form folderId + name，同一个 referer */
  async function favoriteFolderRename(account = 'self', folderId, name, signal) {
    if (!folderId || !name) throw new AcfunError('改收藏夹名要给 folderId 和 name')
    const result = await request('/rest/pc-direct/favorite/folder/update', {
      account,
      method: 'POST',
      form: { folderId: String(folderId), name: String(name) },
      referer: `${ORIGIN}/member/favourite`,
      signal,
    })
    const json = unwrap(result, '改收藏夹名')
    return { result: json.result ?? 0 }
  }

  /** 删收藏夹：form folderId，同样要 favourite 那个 referer */
  async function favoriteFolderDelete(account = 'self', folderId, signal) {
    if (!folderId) throw new AcfunError('删收藏夹要给 folderId')
    const result = await request('/rest/pc-direct/favorite/folder/delete', {
      account,
      method: 'POST',
      form: { folderId: String(folderId) },
      referer: `${ORIGIN}/member/favourite`,
      signal,
    })
    const json = unwrap(result, '删收藏夹')
    // 删完清缓存，免得 defaultFolderId 还指着删掉的夹子
    folderCache.delete(account)
    return { result: json.result ?? 0 }
  }

  /** 默认收藏夹：优先缓存，没有就查第一个夹子。换账号不用硬编码夹子 id。 */
  const folderCache = new Map()
  async function defaultFolderId(account = 'self', signal) {
    if (folderCache.has(account)) return folderCache.get(account)
    const folders = await favoriteFolders(account, signal)
    const first = (folders || [])[0]
    const id = first ? String(first.folderId) : '0'
    folderCache.set(account, id)
    return id
  }

  async function favoriteVideos(account = 'self', { folderId, page = 1, pageSize = 20 }, signal) {
    const result = await request('/rest/pc-direct/favorite/resource/dougaList', {
      account,
      method: 'POST',
      form: { folderId: String(folderId), page: String(page), perpage: String(pageSize) },
      signal,
    })
    const json = unwrap(result, '读收藏视频')
    return (json.favoriteList || []).map((x) => ({
      id: String(x.contentId ?? ''),
      title: x.contentTitle || '',
      userName: x.userName || '',
      viewCount: x.views ?? 0,
      likeCount: x.likeCount ?? 0,
      commentCount: x.comments ?? 0,
    }))
  }

  async function favoriteArticles(account = 'self', { page = 1, pageSize = 20 }, signal) {
    const result = await request('/rest/pc-direct/favorite/articleList', {
      account,
      method: 'POST',
      form: { page: String(page), perpage: String(pageSize) },
      signal,
    })
    const json = unwrap(result, '读收藏文章')
    return (json.favoriteList || []).map((x) => ({
      id: String(x.resourceId ?? x.contentId ?? ''),
      title: x.title || x.contentTitle || '',
      userName: x.userName || '',
    }))
  }

  // 视频收藏：resourceType=9 + addFolderIds 直接写文件夹 id（2026-11-28 实测）
  // 文章收藏：走 /rest/pc-direct/favorite，resourceType=3
  async function favorite(account, { id, type = 'video', action = 'add', folderId }, signal) {
    const t = resolveType(type)
    if (!t) throw new AcfunError('type 只能是 video 或 article')
    const referer =
      t === 3 ? `${ORIGIN}/a/ac${id}` : t === 10 ? `${ORIGIN}/moment/am${id}` : `${ORIGIN}/v/ac${id}`
    if (action === 'remove') {
      const result = await request('/rest/pc-direct/unFavorite', {
        account,
        method: 'POST',
        form: { resourceIds: String(id), resourceType: t === 3 ? '3' : '9' },
        referer,
        signal,
      })
      const json = unwrap(result, '取消收藏')
      return { type: t, action, result: json.result ?? 0, folderId: '' }
    }
    if (t === 2) {
      const result = await request('/rest/pc-direct/favorite/resource/add', {
        account,
        method: 'POST',
        form: { resourceId: String(id), resourceType: '9', addFolderIds: String(folderId) },
        referer,
        signal,
      })
      const json = unwrap(result, '收藏视频')
      const failList = json.failFolderIdList || []
      if (Array.isArray(failList) && failList.length > 0) {
        throw new AcfunError(`收藏失败：接口拒绝了这些文件夹 ${failList.join(',')}`)
      }
      return { type: t, action, result: json.result ?? 0, folderId: String(folderId) }
    }
    const result = await request('/rest/pc-direct/favorite', {
      account,
      method: 'POST',
      form: { resourceId: String(id), resourceType: '3' },
      referer,
      signal,
    })
    const json = unwrap(result, '收藏文章')
    return { type: t, action, result: json.result ?? 0, folderId: '' }
  }

  /** 查这个视频在哪些收藏夹里（folderId 可指定）。 */
  async function favoriteState(account, { id, folderId }, signal) {
    const result = await request('/rest/pc-direct/favorite/folder/list', {
      account,
      method: 'POST',
      form: { resourceId: String(id) },
      referer: `${ORIGIN}/v/ac${id}`,
      signal,
    })
    const json = unwrap(result, '查收藏状态')
    const list = json.dataList || []
    const hit = list.find((x) => String(x.folderId) === String(folderId))
    return {
      inFolder: Boolean(hit && hit.inFolder),
      folders: list.map((x) => ({ folderId: String(x.folderId), name: x.name, inFolder: Boolean(x.inFolder) })),
    }
  }

  async function throwBanana(account, { id, type = 'video', count = 5 }, signal) {
    const t = resolveType(type)
    if (!t) throw new AcfunError('type 只能是 video 或 article')
    const cookie = cookieFor(account)
    const did = (cookie.match(/_did=([^;]+)/) || [])[1] || ''
    const referer = t === 3 ? `${ORIGIN}/a/ac${id}` : `${ORIGIN}/v/ac${id}`
    const result = await request('/rest/pc-direct/banana/throwBanana', {
      account,
      method: 'POST',
      form: { resourceId: String(id), resourceType: String(t), count: String(count), orignResourceId: '' },
      signal,
      referer,
      headersExtra: { udid: did },
    })
    const json = unwrap(result, '投蕉')
    const realCount = json.extData?.bananaRealCount ?? json.bananaRealCount ?? null
    return { type: t, count, realCount }
  }

  async function followUser(account, { uid, action = 'follow' }, signal) {
    return follow(account, { uid, action }, signal)
  }

  async function search({ keyword, type = 'article', page = 1, pageSize = 10 }, signal) {
    const kind = type === 'video' ? 'video' : 'article'
    const result = await request(
      `/rest/pc-direct/search/${kind}?keyword=${encodeURIComponent(keyword)}&page=${page}&pageSize=${pageSize}`,
      { signal },
    )
    const json = unwrap(result, '搜索')
    const list = ((kind === 'video' ? json.videoList : json.articleList) || []).slice(0, Math.max(1, pageSize))
    return {
      total: json.totalNum ?? 0,
      list: list.map((x) => ({
        id: String(x.id ?? x.videoId ?? ''),
        title: (x.title || x.emTitle || '').replace(/<[^>]+>/g, ''),
        userName: x.userName || '',
        viewCount: x.viewCountInfo ?? x.viewCount ?? null,
        commentCount: x.commentCountInfo ?? x.commentCount ?? null,
        // playDuration 是 "43:20" 这种字符串；秒数算出来方便筛长视频（挂机任务用）
        duration: (() => {
          const m = String(x.playDuration || '').match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/)
          if (!m) return 0
          return m[3] ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : Number(m[1]) * 60 + Number(m[2])
        })(),
      })),
    }
  }

  async function searchUser({ keyword, page = 1, pageSize = 10 }, signal) {
    const kw = String(keyword || '').trim()
    if (!kw) throw new AcfunError('搜用户：keyword 不能为空')
    const result = await request(
      `/rest/pc-direct/search/user?keyword=${encodeURIComponent(kw)}&page=${Number(page) || 1}&pageSize=${Number(pageSize) || 10}`,
      { signal },
    )
    const json = unwrap(result, '搜用户')
    const list = (json.userList || []).slice(0, Math.max(1, Number(pageSize) || 10))
    return {
      total: Number(json.totalNum ?? list.length) || 0,
      list: list.map((x) => ({
        uid: String(x.userId ?? x.id ?? ''),
        name: (x.userName || String(x.emTitle || '').replace(/<[^>]+>/g, '')).trim(),
        signature: String(x.signature || ''),
        fans: Number(x.fansCount) || 0,
        contentCount: Number(x.contentCount) || 0,
        isFollowing: Boolean(x.isFollowing),
      })),
    }
  }

  async function feeds({ tab = 'video', limit = 10 }, signal) {
    if (tab === 'moment') {
      // 2026-12-18 实测：关注的人的动态走 followFeedV2，resourceTypes=10 出动态
      const r = await request(
        `/rest/pc-direct/feed/followFeedV2?pcursor=0&count=${Math.max(1, Number(limit) || 10)}&resourceTypes=10`,
        { signal },
      )
      const j = unwrap(r, '读关注动态')
      const list = (j.feedList || []).slice(0, Math.max(1, Number(limit) || 10))
      return {
        tab: 'moment',
        items: list.map((f) => ({
          id: String(f.resourceId ?? f.moment?.momentId ?? ''),
          title: String(f.moment?.text || f.discoveryResourceFeedShowContent || '').slice(0, 120),
          userName: f.userInfo?.name || f.user?.userName || '',
          userId: String(f.authorId ?? f.userInfo?.id ?? f.user?.userId ?? ''),
          createTime: f.createTime ?? 0,
          resourceType: Number(f.resourceType ?? 10),
          commentCount: f.commentCount ?? 0,
          viewCount: f.viewCount ?? 0,
        })),
      }
    }
    const result = await request(`/member/feeds?tab=${tab === 'article' ? 'article' : 'video'}`, { signal })
    if (result.status !== 200) throw new AcfunError(`动态页返回 HTTP ${result.status}`)
    const state = extractJsonAfter(result.text, '__INITIAL_STATE__')
    if (!state) throw new AcfunError('动态页结构变了：没解析出 __INITIAL_STATE__（cookie 过期也会这样）')
    const member = state.member
    if (!member?.feeds) throw new AcfunError('动态页里没有 member.feeds（cookie 可能过期）')
    const key = tab === 'article' ? 'feedsArticle' : 'feedsDogua'
    const items = (member.feeds[key] || []).slice(0, Math.max(1, limit)).map((it) => ({
      id: String(it.resourceId ?? it.videoId ?? ''),
      title: it.articleTitle || it.caption || it.title || '',
      userName:
        it.userName ||
        it.userInfo?.userName ||
        it.userInfo?.name ||
        it.user?.userName ||
        it.user?.name ||
        '',
      userId: String(it.authorId ?? it.userId ?? ''),
      createTime: it.createTime ?? 0,
      resourceType: it.resourceType ?? (tab === 'article' ? 3 : 2),
      commentCount: it.commentCount ?? -1,
      viewCount: it.viewCount ?? -1,
    }))
    return { tab, items }
  }

  /** 抓内容页上的发布时间 / 标题，用于防挖坟。 */
  /**
   * 表情包数据：拉全部表情包 + 每个表情的 id/名称/图片。
   * 接口 GET/POST /rest/pc-direct/emotion/getUserEmotion，返回 emotionPackageList。
   * 2026-11-29 实测：23 个包，871 个表情。
   * 用途：评论/动态里 `[emot=acfun,<id>/]` 的 <id> 对应的就是这里的 id，按名字查 id、按 id 查名字。
   */
  /**
   * 读某个用户（自己或别人）的动态列表。
   * 2026-11-29 摸出来的接口：GET /u/{uid}/dynamics?pcursor=，直接返回 JSON feedList。
   * 之前猜 /rest/pc-direct/moment/list 等全 404，就是没找对。
   */
  async function userDynamics(uid, { pcursor = '' } = {}, signal) {
    const result = await request(`/u/${encodeURIComponent(uid)}/dynamics?pcursor=${encodeURIComponent(pcursor)}`, { signal })
    if (result.status !== 200 || !result.json) {
      throw new AcfunError(`动态接口返回 ${result.status}（可能 uid 不对）`)
    }
    const list = result.json.feedList || []
    return {
      items: list.map((f) => ({
        id: String(f.resourceId ?? f.groupId ?? ''),
        // 原始 resourceType 必须留着：动态和文章在上面那行都变成 article，分不开就没法查评论
        resourceType: Number(f.resourceType ?? 0),
        type: Number(f.resourceType) === 2 ? 'video' : Number(f.resourceType) === 3 ? 'article' : 'moment',
        title: f.articleTitle || f.title || '',
        text: String(f.beginParagraph || f.articleBody || '').slice(0, 120),
        viewCount: f.viewCount ?? 0,
        commentCount: f.commentCount ?? 0,
        bananaCount: f.bananaCount ?? 0,
        likeCount: f.likeCount ?? 0,
        time: f.time || '',
        createTime: f.createTime ?? 0,
        url: f.shareUrl || '',
      })),
      pcursor: result.json.pcursor || '',
    }
  }

  /** 动态区（发现广场）feed：2026-12-18 实测 /rest/pc-direct/feed/feedSquareV3 */
  async function squareFeed({ pcursor = '', count = 20 } = {}, signal) {
    const result = await request(
      `/rest/pc-direct/feed/feedSquareV3?pcursor=${encodeURIComponent(pcursor)}&count=${Number(count) || 20}`,
      { signal },
    )
    const json = unwrap(result, '读动态区')
    const list = json.feedList || []
    return {
      items: list.map((f) => {
        const rt = Number(f.resourceType ?? 0)
        return {
          id: String(f.resourceId ?? f.moment?.momentId ?? ''),
          resourceType: rt,
          type: rt === 10 ? 'moment' : rt === 3 ? 'article' : 'video',
          title: f.title || f.articleTitle || '',
          text: String(f.moment?.text || f.discoveryResourceFeedShowContent || '').slice(0, 200),
          userId: String(f.authorId ?? f.userInfo?.id ?? f.user?.userId ?? ''),
          userName: f.userInfo?.name || f.user?.userName || '',
          avatar: f.userInfo?.headUrl || f.user?.userHead || '',
          time: f.time || '',
          createTime: f.createTime ?? 0,
          commentCount: f.commentCount ?? 0,
          bananaCount: f.bananaCount ?? 0,
          likeCount: f.likeCount ?? 0,
          viewCount: f.viewCount ?? 0,
          isLike: f.isLike === true,
          isThrowBanana: f.isThrowBanana === true,
          shareUrl: f.shareUrl || '',
        }
      }),
      pcursor: json.pcursor || '',
    }
  }

  async function emotionPackages(signal) {
    const result = await request('/rest/pc-direct/emotion/getUserEmotion', { method: 'POST', signal })
    const json = unwrap(result, '读表情包')
    const pkgs = json.emotionPackageList || []
    const picUrl = (info) => {
      // 图片藏在深层 cdnUrls 里，取第一个，http 转 https
      const url = info?.thumbnailImage?.cdnUrls?.[0]?.url
        || info?.smallSharedImage?.cdnUrls?.[0]?.url
        || info?.originImage?.cdnUrls?.[0]?.url
        || ''
      return String(url || '').replace(/^http:/, 'https:')
    }
    const packages = pkgs.map((p) => ({
      id: String(p.id ?? ''),
      name: p.name || '',
      count: (p.emotions || []).length,
      icon: picUrl(p.iconImageInfo),
    }))
    const emotions = []
    for (const p of pkgs) {
      for (const e of p.emotions || []) {
        emotions.push({
          id: String(e.id ?? ''),
          name: e.name || '',
          packageId: String(p.id ?? ''),
          packageName: p.name || '',
          url: picUrl(e.smallImageInfo || e.bigImageInfo),
          bigUrl: picUrl(e.bigImageInfo || e.smallImageInfo),
        })
      }
    }
    return { packages, emotions, total: emotions.length }
  }

  /** 按 uid 查一个人：名字、头像、是否互关（2026-11-29 实测可用） */
  async function userInfo(uid, signal) {
    const result = await request(`/rest/pc-direct/user/userInfo?userId=${encodeURIComponent(uid)}`, { signal })
    const json = unwrap(result, '读用户信息')
    const p = json.profile || {}
    return {
      uid: String(p.userId ?? uid),
      name: p.name || p.userName || '',
      avatar: p.headUrl || p.avatarImage || '',
      signature: p.signature || '',
      following: Number(p.following ?? 0) || 0,
      fans: Number(p.followed ?? 0) || 0,
      // isFollowing = 我关注了 ta；isFollowed = ta 关注了我
      isFollowing: p.isFollowing === true,
      isFollowed: p.isFollowed === true,
      contentCount: Number(p.contentCount ?? 0) || 0,
      ipLocation: p.ipLocation || '',
    }
  }

  async function contentMeta(sourceId, sourceType, signal) {
    const isArticle = sourceType === 3
    const url = isArticle ? `${ORIGIN}/a/ac${sourceId}` : `${ORIGIN}/v/ac${sourceId}`
    try {
      const result = await request(url, { signal })
      if (result.status !== 200) return { ageDays: null, title: '' }
      const html = result.text
      const inline =
        extractInlineJson(html, 'window.articleInfo = ') ||
        extractInlineJson(html, 'window.pageInfo = window.videoInfo = ') ||
        extractInlineJson(html, 'window.videoInfo = ') ||
        extractJsonAfter(html, '__INITIAL_STATE__') || {}
      const title = inline.title || (html.match(/<title[^>]*>([^<]*)<\/title>/) || [])[1] || ''
      let publishAt = Number(inline.createTimeMillis ?? 0) || null
      if (!publishAt) {
        const m = html.match(/"(?:createTimeMillis|publishTime)"\s*:\s*(\d{10,13})/)
        publishAt = m ? Number(m[1]) : null
      }
      if (publishAt && publishAt < 1e12) publishAt *= 1000
      const ageDays = publishAt ? Math.floor((Date.now() - publishAt) / 86_400_000) : null
      // 文章：parts[].content 就是正文（HTML），转纯文本后拼起来。
      // 视频：currentVideoInfo.ksPlayJson 里有各清晰度的 m3u8 直链。
      const parts = Array.isArray(inline.parts) ? inline.parts : []
      const body = isArticle
        ? parts.map((p) => htmlToText(p?.content || '')).filter(Boolean).join('\n\n')
        : ''
      // 文章里的图片直链（正文 HTML 的 <img src>）
      const images = isArticle
        ? parts.flatMap((p) => [...String(p?.content || '').matchAll(/<img[^>]+src=["']([^"']+)["']/gi)].map((m) => m[1]))
        : []
      const playUrls = isArticle ? [] : playUrlsFrom(inline)
      // 图片稿判定：五张图以内不看比例；超过五张且图多文少 → 图片稿，记下来，后面不抓正文
      const imageHeavy = isArticle && images.length > 5 && (body.length === 0 || images.length * 100 > body.length * 3)
      if (imageHeavy) recordImageHeavy(sourceId, { title, imageCount: images.length, chars: body.length })
      return {
        ageDays,
        title,
        likeCount: inline.likeCount ?? null,
        isLike: inline.isLike ?? null,
        isFavorite: inline.isFavorite ?? null,
        createTimeMillis: publishAt,
        pageUrl: url,
        author: inline.user?.name || '',
        description: inline.description || '',
        body,
        images,
        imageCount: images.length,
        imageHeavy,
        videoId: isArticle ? null : (inline.currentVideoId ?? null),
        durationMillis: isArticle ? null : (inline.durationMillis ?? inline.currentVideoInfo?.durationMillis ?? null),
        playUrls,
      }
    } catch {
      return { ageDays: null, title: '' }
    }
  }

  async function articleMeta(sourceId, signal) {
    return contentMeta(sourceId, 3, signal)
  }

  /** 读一篇文章的正文（纯文本）。读不到正文时 body 为空串，不报错。 */
  async function articleBody(sourceId, signal) {
    const meta = await contentMeta(sourceId, 3, signal)
    const images = Array.isArray(meta.images) ? meta.images : []
    const body = meta.body || ''
    const imageHeavy = meta.imageHeavy === true
    return {
      articleId: String(sourceId),
      title: meta.title || '',
      author: meta.author || '',
      description: meta.description || '',
      createTimeMillis: meta.createTimeMillis ?? null,
      likeCount: meta.likeCount ?? null,
      ageDays: meta.ageDays ?? null,
      pageUrl: meta.pageUrl || `${ORIGIN}/a/ac${sourceId}`,
      body,
      images,
      imageCount: images.length,
      imageHeavy,
    }
  }

  /** 读一个视频的播放直链（m3u8，按清晰度从高到低）。读不到就返回空数组，不报错。 */
  async function videoPlayUrls(acId, signal) {
    const meta = await contentMeta(acId, 1, signal)
    return {
      acId: String(acId),
      title: meta.title || '',
      author: meta.author || '',
      videoId: meta.videoId ?? null,
      durationMillis: meta.durationMillis ?? null,
      pageUrl: meta.pageUrl || `${ORIGIN}/v/ac${acId}`,
      playUrls: meta.playUrls || [],
    }
  }

  // ── @我的 ────────────────────────────────────────────────────
  // message.acfun.cn/atmine 返回 ajaxpipe JSON，body 里是一段 HTML。
  // 每条都带指向原文的链接（//www.acfun.cn/a/ac<aid>#ncid=<cid>），
  // 所以「别人在哪儿 @ 的我」一次就能拿到 aid + cid，不用挨个翻自己的稿子。
  async function atMine({ account = 'self', limit = 20, signal } = {}) {
    const url = `https://message.acfun.cn/atmine?quickViewId=upCollageMain&reqID=0&ajaxpipe=1&t=${Date.now()}`
    const result = await request(url, { account, referer: 'https://message.acfun.cn/', signal })
    const cleaned = result.text.replace(/\/\*<!--[\s\S]*?-->\*\/\s*$/, '').trim()
    let json
    try {
      json = JSON.parse(cleaned)
    } catch {
      throw new AcfunError('@我的 返回的不是 JSON（cookie 可能过期）', { url })
    }
    const html = String(json.html || '')
    const out = []
    for (const block of html.split('<ul class="at-mine-item').slice(1)) {
      const uid = (block.match(/href="\/\/www\.acfun\.cn\/u\/(\d+)"/) || [])[1] || ''
      const name = unescapeHtml((block.match(/<a class="name"[^>]*>([^<]+)<\/a>/) || [])[1] || '')
      const time = (block.match(/<span class="time">([^<]+)<\/span>/) || [])[1] || ''
      const linkMatch = block.match(/href="(\/\/www\.acfun\.cn\/([av])\/ac(\d+)#(?:ncid|cid)=(\d+))"/)
      // 注意：<a class="msg-text"> 在服务端 HTML 里是空标签，正文由前端 JS 填，
      // 所以这里拿不到原话；拿到 aid + cid 后用 acfun_comments 读那条评论即可。
      const intro = unescapeHtml((block.match(/<div class="intro">([^<]*)<\/div>/) || [])[1] || '')
      if (!name) continue
      out.push({
        uid,
        name,
        time,
        intro,
        kind: linkMatch ? (linkMatch[2] === 'a' ? 'article' : 'video') : '',
        sourceId: linkMatch ? linkMatch[3] : '',
        commentId: linkMatch ? linkMatch[4] : '',
        link: linkMatch ? `https:${linkMatch[1]}` : '',
      })
      if (out.length >= limit) break
    }
    return out
  }

  function unescapeHtml(input) {
    return String(input)
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
  }

  function log(line) {
    const logPath = cfg().logPath
    if (!logPath) return
    try {
      mkdirSync(dirname(logPath), { recursive: true })
      appendFileSync(logPath, `- [${nowText()}] ${line}\n`)
    } catch {
      // 日志写不进去不影响主操作
    }
  }


  // ── 关注 / 粉丝列表（2026-12-18 实测）──────────────────────────
  // 主页 HTML 里只嵌了前 10 个；翻页走 quickView：
  // /u/<uid>?quickViewId=ac-space-following-user-list&ajaxpipe=1&type=following&page=N&pageSize=10
  async function relationList(uid, { type = 'following', page = 1, pageSize = 10 } = {}, signal) {
    const t = type === 'fans' || type === 'followed' ? 'followed' : 'following'
    const qv = t === 'following' ? 'ac-space-following-user-list' : 'ac-space-followed-user-list'
    const url = `${ORIGIN}/u/${encodeURIComponent(uid)}?quickViewId=${qv}&ajaxpipe=1&type=${t}&page=${Number(page) || 1}&pageSize=${Number(pageSize) || 10}`
    const result = await request(url, { signal })
    let html = result.text
    try {
      // ajaxpipe 的响应 = JSON + /*<!-- fetch-stream -->*/，直接 JSON.parse 会炸
      const body = result.text.replace(/\/\*<!-- fetch-stream -->\*\/\s*$/, '')
      const j = JSON.parse(body)
      if (j && typeof j.html === 'string') html = j.html
    } catch {}
    const strip = (x) => String(x || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()
    const list = []
    for (const m of html.matchAll(/<li>([\s\S]*?)<\/li>/g)) {
      const chunk = m[1]
      let uid2 = ''
      let name = ''
      for (const a of chunk.matchAll(/<a[^>]*href="\/u\/(\d+)"[^>]*>([\s\S]*?)<\/a>/g)) {
        const txt = strip(a[2])
        if (!uid2) uid2 = a[1]
        if (txt && !name) name = txt
      }
      if (!uid2) continue
      const num = (label) => {
        const r = chunk.match(new RegExp(label + '<span class="nums">([^<]+)</span>'))
        if (!r) return 0
        const t = strip(r[1])
        const m = t.match(/([\d.]+)\s*(万|亿)?/)
        if (!m) return 0
        let v = Number(m[1]) || 0
        if (m[2] === '万') v *= 10000
        if (m[2] === '亿') v *= 100000000
        return Math.round(v)
      }
      list.push({
        uid: uid2,
        name,
        avatar: (chunk.match(/<img[^>]*src="([^"]+)"/) || [])[1] || '',
        following: num('关注'),
        fans: num('粉丝'),
        contentCount: num('投稿'),
        signature: strip((chunk.match(/<p class="desc">([\s\S]*?)<\/p>/) || [])[1] || ''),
      })
    }
    return list
  }

  // ── 守护徽章（个人主页 HTML 里一句「共有 N 个守护徽章」）──────
  async function badgeCount(uid, signal) {
    const result = await request(`${ORIGIN}/u/${encodeURIComponent(uid)}`, { signal })
    const m = result.text.match(/共有\s*(\d+)\s*个守护徽章/)
    return m ? Number(m[1]) : null
  }

  // ── 发弹幕（2026-12-18 实测）───────────────────────────────
  // 视频 id ≠ ac 号，得从视频页拿 currentVideoId
  async function videoIdOf(acId, signal) {
    const result = await request(`${ORIGIN}/v/ac${acId}`, { signal })
    const m = result.text.match(/"currentVideoId"\s*:\s*(\d+)/)
    if (!m) throw new AcfunError('视频页里没找到 currentVideoId')
    return Number(m[1])
  }

  async function danmakuSend(account, { acId, videoId, text, position = 3000, color = 16777215, size = 25, mode = 1 }, signal) {
    if (!acId) throw new AcfunError('需要视频 ac 号')
    if (!text) throw new AcfunError('弹幕内容不能为空')
    const vid = videoId || (await videoIdOf(acId, signal))
    const result = await request('/rest/pc-direct/new-danmaku/add', {
      account,
      method: 'POST',
      referer: `${ORIGIN}/v/ac${acId}`,
      form: {
        mode: String(mode),
        color: String(color),
        size: String(size),
        body: text,
        videoId: String(vid),
        position: String(position),
        type: 'douga',
        id: String(acId),
        subChannelId: '0',
        subChannelName: '',
        roleId: '',
      },
      signal,
    })
    const json = unwrap(result, '发弹幕')
    return { danmakuId: json.danmakuId ?? null, videoId: vid }
  }

  /** 视频弹幕列表：position 是弹幕在视频里的毫秒位置，createTime 是毫秒时间戳 */
  async function danmakuList({ acId, videoId, pcursor = 1, count = 500 } = {}, signal) {
    const vid = videoId || (acId ? await videoIdOf(acId, signal) : '')
    if (!vid) throw new AcfunError('danmakuList 需要 acId 或 videoId')
    const result = await request('/rest/pc-direct/new-danmaku/list', {
      method: 'POST',
      referer: acId ? `${ORIGIN}/v/ac${acId}` : ORIGIN,
      form: {
        resourceId: String(vid),
        resourceType: '9',
        enableAdvanced: 'true',
        pcursor: String(pcursor ?? 1),
        count: String(count),
        sortType: 1,
        asc: 'false',
      },
      signal,
    })
    const json = unwrap(result, '读弹幕')
    const items = (json.danmakus || []).map((d) => ({
      id: d.danmakuId,
      text: d.body,
      positionMs: d.position ?? null,
      timestampMs: d.createTime ?? null,
      color: d.color ?? null,
      mode: d.mode ?? null,
      size: d.size ?? null,
      userId: d.userId != null ? String(d.userId) : '',
      likeCount: d.likeCount ?? 0,
    }))
    return { items, totalCount: json.totalCount ?? items.length, pcursor: json.pcursor ?? '' }
  }

  // ── 网页端发动态（从油猴脚本 acfun动态 0.8.43 抄的接口）──
  // 网页登录态换 app token（acfun.midground.api.at），调 app 的 moment/add、moment/delete
  const MOMENT_DEVICE = {
    market: 'appstore',
    app_version: '6.79.1.635',
    appVersion: '6.79.1.635',
    product: 'ACFUN_APP',
    sys_version: '17.0',
    sys_name: 'ios',
    origin: 'ios',
    resolution: '1284x2778',
    acPlatform: 'IPHONE',
    productId: '2000',
    deviceType: '0',
    net: 'WIFI',
    mod: 'iPhone13,4',
    userAgent: 'AcFun/6.79.1 (iPhone; iOS 17.0; Scale/3.00)',
  }
  function genTokenHeader() {
    const ts = String(Date.now())
    const bytes = [0x08, 0x01, 0x12, ts.length]
    for (let i = 0; i < ts.length; i++) bytes.push(ts.charCodeAt(i))
    return Buffer.from(bytes).toString('base64')
  }
  function uuid4() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0
      const v = c === 'x' ? r : (r & 0x3) | 0x8
      return v.toString(16).toUpperCase()
    })
  }
  async function momentAccessToken(account = 'self', signal) {
    const result = await request('https://id.app.acfun.cn/rest/web/token/get', {
      account,
      method: 'POST',
      form: { sid: 'acfun.midground.api' },
      signal,
    })
    const json = result.json || {}
    if (json.result !== 0) throw new AcfunError('换取 token 失败(' + json.result + ')：' + (json.error_msg || ''))
    const at = json['acfun.midground.api.at']
    if (!at) throw new AcfunError('响应缺少 access_token')
    return at
  }
  function momentHeaders(account, at) {
    const cookie = cookieFor(account)
    const ck = (name) => {
      const m = cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'))
      return m ? decodeURIComponent(m[1]) : ''
    }
    const uid = ck('auth_key') || ck('userId') || ''
    const did = ck('_did') || uuid4()
    let gid = ck('gid') || ''
    if (!gid) gid = 'DFP' + Array.from({ length: 61 }, () => '0123456789ABCDEF'[(Math.random() * 16) | 0]).join('')
    const headers = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'User-Agent': MOMENT_DEVICE.userAgent,
      token: genTokenHeader(),
      random: uuid4(),
      access_token: at,
      uid,
      deviceType: MOMENT_DEVICE.deviceType,
      acPlatform: MOMENT_DEVICE.acPlatform,
      appVersion: MOMENT_DEVICE.appVersion,
      productId: MOMENT_DEVICE.productId,
      market: MOMENT_DEVICE.market,
      resolution: MOMENT_DEVICE.resolution,
      net: '--_5',
      mod: MOMENT_DEVICE.mod,
      gid,
      udid: did,
      isChildPattern: 'false',
    }
    const q = new URLSearchParams({
      market: MOMENT_DEVICE.market,
      app_version: MOMENT_DEVICE.app_version,
      product: MOMENT_DEVICE.product,
      sys_version: MOMENT_DEVICE.sys_version,
      egid: gid,
      origin: MOMENT_DEVICE.origin,
      sys_name: MOMENT_DEVICE.sys_name,
      resolution: MOMENT_DEVICE.resolution,
      access_token: at,
    }).toString()
    return { headers, q }
  }
  async function momentPost(account, { content, imgs = [], visibleForFans = false } = {}, signal) {
    const text = String(content || '').trim()
    if (!text) throw new AcfunError('动态内容不能为空')
    if ([...text].length > 233) throw new AcfunError('动态正文最多 233 字')
    const at = await momentAccessToken(account, signal)
    const { headers, q } = momentHeaders(account, at)
    const params = JSON.stringify({ content: text, imgs: imgs || [], shareResourceType: 0, visibleForFans: !!visibleForFans })
    const result = await request('https://api-ipv6.app.acfun.cn/rest/app/moment/add?' + q, {
      account,
      method: 'POST',
      form: { params },
      signal,
      headersExtra: headers,
      referer: ORIGIN + '/',
    })
    const json = result.json || {}
    if (json.result !== 0) throw new AcfunError('发布动态失败(' + json.result + ')：' + (json.error_msg || ''))
    return { result: 0, raw: json }
  }
  async function momentDelete(account, { momentId } = {}, signal) {
    if (!momentId) throw new AcfunError('删动态需要 momentId')
    const at = await momentAccessToken(account, signal)
    const { headers, q } = momentHeaders(account, at)
    const result = await request('https://api-ipv6.app.acfun.cn/rest/app/moment/delete?' + q, {
      account,
      method: 'POST',
      form: { momentId: String(momentId) },
      signal,
      headersExtra: headers,
      referer: ORIGIN + '/',
    })
    const json = result.json || {}
    if (json.result !== 0) throw new AcfunError('删动态失败(' + json.result + ')：' + (json.error_msg || ''))
    return { result: 0, raw: json }
  }

  /** 举报：发现广场的色情广告动态（/rest/pc-direct/exposures/spam） */
  async function reportSpam(account = 'self', { resourceId, resourceType = 10, url = '', description = '广告刷屏，色情引流', crime = 7, proof = '无罪证', defendantUserId = '' } = {}, signal) {
    if (!resourceId) throw new AcfunError('reportSpam 需要 resourceId')
    const result = await request('/rest/pc-direct/exposures/spam', {
      account,
      method: 'POST',
      form: {
        resourceId: String(resourceId),
        resourceType: String(resourceType),
        proof,
        crime: String(crime),
        description,
        url,
        defendantUserId: String(defendantUserId || ''),
      },
      referer: 'https://www.acfun.cn/report/',
      signal,
    })
    const json = result.json || {}
    if (typeof json.result === 'number' && json.result !== 0) throw new AcfunError('举报失败：' + (json.error_msg || json.result))
    return { result: json.result ?? 0, raw: json }
  }

  return {
    accountStatus,
    signIn,
    like,
    favorite,
    favoriteState,
    favoriteFolders,
    favoriteFolderAdd,
    favoriteFolderDelete,
    favoriteFolderRename,
    defaultFolderId,
    favoriteVideos,
    favoriteArticles,
    throwBanana,
    followUser,
    commentAdd,
    commentDelete,
    commentLike,
    bangumiValuation,
    contributeList,
    rank,
    bangumiUnlock,
    comments,
    search,
    searchUser,
    feeds,
    contentMeta,
    userInfo,
    emotionPackages,
    squareFeed,
    userDynamics,
    articleMeta,
    articleBody,
    videoPlayUrls,
    atMine,
    relationList,
    badgeCount,
    videoIdOf,
    danmakuSend,
    danmakuList,
    momentPost,
    momentDelete,
    reportSpam,
    log,
    identity,
    cookieFor,
  }
}
