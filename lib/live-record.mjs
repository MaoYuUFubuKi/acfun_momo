// AcFun 直播录制器
// 用法: node record.mjs <liveId> [最长分钟] [输出目录] [存弹幕] [清晰度优先级]
//   node lib/live-record.mjs 179922 180 <输出目录> true "8M,4M,2M,1M"
//   输出目录不传时默认写到插件 data/recordings
//
// 产物: <输出目录>/<主播名>-<标题>-<时间>/<标题>.mkv (+ <标题>.txt/.jsonl/.ass)
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, appendFileSync } from 'node:fs'
import { writeAssFromJsonl } from './danmaku-ass.mjs'
import { spawn } from 'node:child_process'

const liveId = process.argv[2] || '23682490'
const maxMin = Number(process.argv[3] || 180)
let outRoot = process.argv[4] || process.env.RECORD_DIR || ''
const saveDanmaku = String(process.argv[5] ?? 'true') !== 'false'
const qualityOrder = (process.argv[6] || '8M,4M,2M,1M').split(',').map(s => s.trim().toUpperCase()).filter(Boolean)

import { fileURLToPath as _f2p } from 'node:url'
import { dirname as _dn, join as _jn } from 'node:path'
const _here = _dn(_f2p(import.meta.url))
const _defaultOut = _jn(_here, '..', 'data', 'recordings')
if (!outRoot) outRoot = _defaultOut
const cookieRaw = readFileSync(process.env.ACFUN_COOKIE || _jn(_here, '..', 'data', 'secrets', 'self-cookie.txt'), 'utf8').trim()
const cookies = cookieRaw.split(';').map(s => s.trim()).filter(Boolean).map(p => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: '.acfun.cn', path: '/' } })

const ver = await (await fetch('http://127.0.0.1:9344/json/version')).json()
const ws = new WebSocket(ver.webSocketDebuggerUrl)
let id = 0
const pending = new Map()
const found = []
const send = (m, p = {}, s) => { const i = ++id; ws.send(JSON.stringify({ id: i, method: m, params: p, ...(s ? { sessionId: s } : {}) })); return new Promise((r, j) => pending.set(i, { res: r, rej: j })) }
await new Promise(r => ws.addEventListener('open', r))
ws.addEventListener('message', e => {
  const m = JSON.parse(e.data)
  if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result) }
  else if (m.method === 'Network.requestWillBeSent') {
    const u = m.params?.request?.url || ''
    if (/\.(flv|m3u8)(\?|$)/i.test(u)) found.push(u)
  }
})
const sleep = ms => new Promise(r => setTimeout(r, ms))
const { browserContextId } = await send('Target.createBrowserContext')
const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId, width: 1600, height: 950 })
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
const ev = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId)).result.value

await send('Storage.setCookies', { cookies, browserContextId })
await send('Network.enable', {}, sessionId)

// ---- 打开直播间，拿信息 + 抓流 ----
await send('Page.navigate', { url: `https://live.acfun.cn/live/${liveId}` }, sessionId)
await sleep(12000)
const upName = (await ev(`(() => { const e = document.querySelector('.up-name'); return e ? e.innerText.trim() : '' })()`)).trim()
const liveTitle = (await ev(`document.title.replace(' - 直播 - AcFun弹幕视频网', '').replace('直播 - AcFun弹幕视频网 - 认真你就输啦', '').trim()`)) || ''
await ev(`(() => { const v=document.querySelector('video'); if(v){v.muted=true; v.play().catch(()=>{})} return !!v })()`)
for (let i = 0; i < 20 && !found.length; i++) await sleep(2000)

const clean = t => String(t || '').replace(/[\\/:*?"<>|\n\r\t]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 50)
const who = clean(upName) || `up${liveId}`
const what = clean(liveTitle) || '直播'
const _d = new Date(Date.now() + 8 * 3600 * 1000)
const stamp = _d.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19)

// ---- 挑流（按自定义优先级）----
const QMATCH = {
  '8M': /GameAvcFhd|Fhd/i,
  '4M': /hd4000/i,
  '2M': /hd2000/i,
  '1M': /sd1000/i,
}
const rank = (u) => {
  const name = u.match(/([a-zA-Z0-9_]+\.flv)/)?.[1] || u
  // 先按用户优先级
  for (let i = 0; i < qualityOrder.length; i++) {
    const re = QMATCH[qualityOrder[i]]
    if (re && re.test(name)) return 1000 - i
  }
  // 用户优先级里没有这个档 → 按内置默认（越高越好）
  if (/GameAvcFhd|Fhd/i.test(name)) return 100
  if (/hd4000/i.test(name)) return 50
  if (/hd2000/i.test(name)) return 30
  if (/sd1000/i.test(name)) return 10
  return 5
}
const uniq = [...new Set(found)].sort((a, b) => rank(b) - rank(a))
if (!uniq.length) { console.log('❌ 没抓到流（可能没开播）'); process.exit(2) }
console.log(`✅ ${who} | ${what}`)
console.log('   所有流:', [...new Set(found)].map(u => (u.match(/([a-zA-Z0-9_]+\.flv)/)?.[1] || '?')).join(', '))
console.log('   选流:', uniq[0].match(/([a-zA-Z0-9_]+\.flv)/)?.[1] || '?')

// ---- 建文件夹 ----
const dirName = `${who}-${what}-${stamp}`
let outDir = `${outRoot}/${dirName}`
try { mkdirSync(outDir, { recursive: true }) } catch (e) {
  console.log('⚠️ NAS 不可写，改存本地:', e.message)
  outDir = new URL(`../data/${dirName}`, import.meta.url).pathname
  mkdirSync(outDir, { recursive: true })
}
const videoOut = `${outDir}/${what}.mkv`
const danmakuOut = `${outDir}/${what}.txt`
const danmakuJsonlOut = `${outDir}/${what}.jsonl`
const danmakuAssOut = `${outDir}/${what}.ass`

// ---- ffmpeg + timeout 兜底 ----
const recStart = Date.now()
const ff = spawn('ffmpeg', ['-y', '-i', uniq[0], '-c', 'copy', '-t', String(maxMin * 60), videoOut], { stdio: ['ignore', 'ignore', 'ignore'] })
// 拿到流地址后主页面就没用了：立刻关掉，别让直播页在无头 Chrome 里继续占 CPU（之前两个页各吃 140%）
try { await send('Target.closeTarget', { targetId }) } catch {}
try { await send('Target.disposeBrowserContext', { browserContextId }) } catch {}

// ---- 弹幕（可选）----
let danCount = 0
let dmTimer = null
let dmWs = null
let dmCleanup = null
if (saveDanmaku) {
  try {
    const ver2 = await (await fetch('http://127.0.0.1:9344/json/version')).json()
    dmWs = new WebSocket(ver2.webSocketDebuggerUrl)
    let id2 = 0; const pend2 = new Map()
    const send2 = (m, p = {}, s) => { const i = ++id2; dmWs.send(JSON.stringify({ id: i, method: m, params: p, ...(s ? { sessionId: s } : {}) })); return new Promise((r, j) => pend2.set(i, { res: r, rej: j })) }
    await new Promise(r => dmWs.addEventListener('open', r))
    dmWs.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && pend2.has(m.id)) { const { res, rej } = pend2.get(m.id); pend2.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result) } })
    const { browserContextId: bc2 } = await send2('Target.createBrowserContext')
    const { targetId: tid2 } = await send2('Target.createTarget', { url: 'about:blank', browserContextId: bc2, width: 1400, height: 900 })
    const { sessionId: sid2 } = await send2('Target.attachToTarget', { targetId: tid2, flatten: true })
    const ev2 = async (expr) => {
      const r = await send2('Runtime.evaluate', { expression: expr, returnByValue: true }, sid2)
      if (r && r.exceptionDetails) {
        try { appendFileSync(`${outDir}/record.log`, 'eval exception: ' + JSON.stringify(r.exceptionDetails).slice(0, 300) + '\n') } catch {}
      }
      return r && r.result ? r.result.value : undefined
    }
    await send2('Storage.setCookies', { cookies, browserContextId: bc2 })
    // 弹幕页只需要聊天 DOM：拦掉媒体流 + 禁掉视频播放，不然直播页会把 CPU 吃满
    await send2('Network.enable', {}, sid2)
    await send2('Network.setBlockedURLs', { urls: ['*.flv*', '*.m3u8*', '*.ts*'] }, sid2)
    try {
      await send2('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          const kill = () => { document.querySelectorAll('video,audio').forEach(v => { try { v.muted = true; v.pause(); v.removeAttribute('src'); v.load && v.load(); } catch {} }); };
          window.addEventListener('DOMContentLoaded', () => {
            kill();
            try {
              const st = document.createElement('style');
              st.textContent = '*,*::before,*::after{animation:none!important;transition:none!important} img,video,canvas{display:none!important}';
              document.head.appendChild(st);
            } catch {}
            try { new MutationObserver(kill).observe(document.documentElement, { childList: true, subtree: true }); } catch {}
            setTimeout(kill, 500); setTimeout(kill, 2000);
          });
          try { HTMLMediaElement.prototype.play = function () { return Promise.resolve(); }; } catch {}
        })()`,
      }, sid2)
    } catch {}
    await send2('Page.navigate', { url: `https://live.acfun.cn/live/${liveId}` }, sid2)
    // 等聊天列表容器出来就开轮询（最多等 15 秒），时间戳从录制开始算
    for (let i = 0; i < 30; i++) {
      try { const ok = await ev2(`!!document.querySelector('.live-feed-messages')`); if (ok === true) break } catch {}
      await sleep(500)
    }
    writeFileSync(danmakuOut, '')
    writeFileSync(danmakuJsonlOut, '')
    const start = recStart
    let prevKeys = []
    let warnLogged = false
    dmTimer = setInterval(async () => {
      try {
        const items = JSON.parse(await ev2(`JSON.stringify([...document.querySelectorAll('.live-feed-messages > *')].slice(-120).map(e => {
          const cls = String(e.className || '')
          const kind = cls.includes('gift') ? '礼物' : cls.includes('like') ? '点赞' : cls.includes('enter') ? '进入' : cls.includes('sys') ? '系统' : '弹幕'
          const nickEl = e.querySelector('.nickname')
          const ct = e.querySelector('.comment-text')
          const lt = e.querySelector('.like-text')
          let text = ''
          if (ct) text = (ct.textContent || '').trim()
          else if (lt) text = (lt.textContent || '').trim()
          if (!text) text = (e.innerText || '').replace(/\\s+/g, ' ').trim()
          text = text.replace(/^[：:]\\s*/, '')
          const nick = nickEl ? (nickEl.textContent || '').trim() : ''
          if (nick && text.startsWith(nick)) {
            const rest = text.slice(nick.length).replace(/^[：:]\s*/, '').trim()
            if (rest) text = rest
          }
          const userId = nickEl ? String(nickEl.getAttribute('data-user-id') || '') : ''
          const mw = e.querySelector('.medal-wrapper')
          let medalName = '', medalLevel = ''
          if (mw) {
            const mn = mw.querySelector('.medal-name'); medalName = mn ? (mn.textContent || '').trim() : ''
            const ml = mw.querySelector('.medal-level'); medalLevel = ml ? (ml.textContent || '').trim() : ''
            const mm = String(mw.className || '').match(/medal-lv-(\\d+)/); if (mm) medalLevel = medalLevel || mm[1]
          }
          if (!text) return null
          return { kind, userName: nick, userId, medalName, medalLevel, text, className: cls.slice(0, 80) }
        }).filter(Boolean))`))
        const now = Date.now()
        const keys = items.map((it) => [it.kind, it.userId, it.medalName, it.medalLevel, it.text].join('|'))
        // 聊天列表会一直留着旧消息（慢的时候一条能挂很久），所以不能按 30 秒时间窗去重；
        // 拿上一轮和这一轮对齐（上一轮尾部 == 这一轮头部），只记新增的部分。
        let overlap = 0
        for (let k = Math.min(prevKeys.length, keys.length); k > 0; k--) {
          let same = true
          for (let i = 0; i < k; i++) {
            if (prevKeys[prevKeys.length - k + i] !== keys[i]) { same = false; break }
          }
          if (same) { overlap = k; break }
        }
        for (const it of items.slice(overlap)) {
          danCount++
          const sec = Math.round((now - start) / 10) / 100
          const medal = [it.medalName, it.medalLevel].filter(Boolean).join(' ')
          const line = `[${sec.toFixed(2)}s] ${it.kind} | ${it.userName}${medal ? '[' + medal + ']' : ''}：${it.text}`
          appendFileSync(danmakuOut, line + '\n')
          appendFileSync(danmakuJsonlOut, JSON.stringify({ at: now, offsetSec: sec, offsetMs: now - start, ...it }) + '\n')
        }
        prevKeys = keys
        if (!items.length && !warnLogged) {
          warnLogged = true
          try { appendFileSync(`${outDir}/record.log`, '⚠️ 弹幕轮询没读到节点（检查页面结构/登录）\n') } catch {}
        }
      } catch (e) {
        if (!warnLogged) {
          warnLogged = true
          try { appendFileSync(`${outDir}/record.log`, '⚠️ 弹幕轮询出错：' + String(e && e.message || e) + '\n') } catch {}
        }
      }
    }, 300)
    // 清理
    const cleanup = async () => {
      if (dmTimer) clearInterval(dmTimer)
      try { await send2('Target.closeTarget', { targetId: tid2 }) } catch {}
      try { await send2('Target.disposeBrowserContext', { browserContextId: bc2 }) } catch {}
      try { dmWs.close() } catch {}
    }
    dmCleanup = cleanup
    ff.on('exit', cleanup)
  } catch (e) {
    console.log('⚠️ 弹幕抓取失败:', e.message)
    try { appendFileSync(`${outDir}/record.log`, '⚠️ 弹幕抓取失败：' + String(e && e.message || e) + '\n') } catch {}
  }
}

// 收尾：把弹幕页、主页面和浏览器上下文都关掉，别让 Chrome 标签页越攒越多吃 CPU
let cleanedAll = false
const cleanupAll = async () => {
  if (cleanedAll) return
  cleanedAll = true
  if (dmTimer) clearInterval(dmTimer)
  try { if (dmCleanup) await dmCleanup() } catch {}
  try { dmWs?.close() } catch {}
  try { await send('Target.closeTarget', { targetId }) } catch {}
  try { await send('Target.disposeBrowserContext', { browserContextId }) } catch {}
  try { ws.close() } catch {}
}
const onSignal = () => {
  try { ff.kill('SIGINT') } catch {}
  cleanupAll().catch(() => {})
  setTimeout(() => process.exit(0), 1200)
}
process.on('SIGINT', onSignal)
process.on('SIGTERM', onSignal)

await new Promise(r => ff.on('exit', r))


await cleanupAll()
if (dmTimer) clearInterval(dmTimer)
try { dmWs?.close() } catch {}

if (!existsSync(videoOut)) { console.log('❌ 录制失败'); process.exit(1) }
const size = statSync(videoOut).size
console.log(`✅ 录完: ${(size / 1024 / 1024).toFixed(1)} MB -> ${videoOut}`)
if (saveDanmaku) {
  console.log(`✅ 弹幕: ${danCount} 条 -> ${danmakuOut}`)
  try { appendFileSync(`${outDir}/record.log`, `弹幕 ${danCount} 条 -> ${danmakuOut}\n`) } catch {}
}
writeFileSync(`${outDir}/info.json`, JSON.stringify({ liveId, upName: who, title: what, startedAt: recStart, size, danmaku: saveDanmaku ? danCount : 0 }, null, 2))
// 顺便转一份 ASS 字幕：只取「弹幕」，6 条轨道、轨道满就丢，不铺满画面
if (saveDanmaku && existsSync(danmakuJsonlOut) && danCount > 0) {
  try {
    const r = writeAssFromJsonl(danmakuJsonlOut, danmakuAssOut, {})
    console.log(`✅ 弹幕字幕: ${r.kept} 条（轨道满跳过 ${r.dropped}）-> ${danmakuAssOut}`)
  } catch (e) {
    try { appendFileSync(`${outDir}/record.log`, '⚠️ ASS 生成失败：' + String(e && e.message || e) + '\n') } catch {}
  }
}

// 强制退出（CDP WebSocket / 弹幕轮询可能挂着不释放）
setTimeout(() => process.exit(0), 3000)
