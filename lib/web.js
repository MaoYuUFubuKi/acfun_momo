// 需要浏览器上下文才行的网页动作：消息中心未读、发私信、直播间送礼物。
// 走无头 Chrome 的 CDP（默认 9333），在页面里真点真填。

import { mkdirSync, readFileSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR, cookiePathFor } from './settings.js'
import { ensureChrome, cdpHelp } from './chrome.js'

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

// 截图只留最近 keep 张（同前缀），不然消息监听每轮都截、几天就攒出 1G+
function pruneShots(dir, tag, keep = 10) {
  try {
    const files = readdirSync(dir)
      .filter((f) => f.startsWith(tag + '-') && f.endsWith('.png'))
      .sort()
    for (const f of files.slice(0, Math.max(0, files.length - keep))) {
      try { unlinkSync(join(dir, f)) } catch {}
    }
  } catch {}
}

function parseCookieFile(path) {
  const raw = readFileSync(path, 'utf8').trim()
  return raw
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf('=')
      return { name: pair.slice(0, i), value: pair.slice(i + 1), domain: '.acfun.cn', path: '/' }
    })
}

export function createWeb(getSettings) {
  const settings = () => (typeof getSettings === 'function' ? getSettings() : getSettings)
  const port = () => settings().web?.cdpPort || 9344
  const shotDir = () => settings().web?.shotDir || settings().mobile?.shotDir || join(DATA_DIR, 'shots')

  async function withPage(url, waitMs, fn, opts = {}) {
    let ver
    try {
      ver = await (await fetch(`http://127.0.0.1:${port()}/json/version`)).json()
    } catch {
      const ok = await ensureChrome(port())
      if (ok) { try { ver = await (await fetch(`http://127.0.0.1:${port()}/json/version`)).json() } catch {} }
      if (!ver) throw new Error(cdpHelp(port()))
    }
    const ws = new WebSocket(ver.webSocketDebuggerUrl)
    let id = 0
    const pending = new Map()
    const send = (method, params = {}, sessionId) => {
      const mid = ++id
      ws.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }))
      return new Promise((res, rej) => pending.set(mid, { res, rej }))
    }
    await new Promise((r) => ws.addEventListener('open', r))
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data)
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id)
        pending.delete(m.id)
        m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result)
      }
    })
    let browserContextId
    let targetId
    const reuseKey = opts.reuse || ''
    const store = globalThis.__acfunReusePages || (globalThis.__acfunReusePages = {})
    try {
      const ck = cookiePathFor('self')
      const cookies = parseCookieFile(ck)
      let reused = false
      if (reuseKey && store[reuseKey] && store[reuseKey].port === port()) {
        try {
          browserContextId = store[reuseKey].browserContextId
          targetId = store[reuseKey].targetId
          // 先确认这个页面还活着（用户可能把它关了）
          await send('Target.attachToTarget', { targetId, flatten: true })
          reused = true
        } catch {
          stored: {
            try { delete store[reuseKey] } catch {}
          }
          browserContextId = undefined
          targetId = undefined
        }
      }
      if (!reused) {
        ;({ browserContextId } = await send('Target.createBrowserContext', { disposeOnDetach: false }))
        await send('Storage.setCookies', { cookies, browserContextId })
        ;({ targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId, ...(reuseKey ? { background: true } : {}) }))
        if (reuseKey) store[reuseKey] = { browserContextId, targetId, port: port() }
      }
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
      await send('Page.enable', {}, sessionId)
      await send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1200, deviceScaleFactor: 1, mobile: false }, sessionId)
      await send('Page.navigate', { url }, sessionId)
      await sleep(waitMs)
      const ev = async (expr, awaitPromise = false) => {
        try {
          const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise, userGesture: true }, sessionId)
          return r.result?.value ?? null
        } catch (e) {
          return `[eval-error] ${e.message}`
        }
      }
      const clickRect = async (rect) => {
        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
          await send('Input.dispatchMouseEvent', { type, x: rect.x, y: rect.y, button: 'left', clickCount: 1 }, sessionId)
        }
      }
      const shot = async (tag) => {
        mkdirSync(shotDir(), { recursive: true })
        const file = join(shotDir(), `${tag}-${Date.now()}.png`)
        const data = (await send('Page.captureScreenshot', { format: 'png' }, sessionId)).data
        writeFileSync(file, Buffer.from(data, 'base64'))
        pruneShots(shotDir(), tag)
        return file
      }
      return await fn({ sessionId, ev, clickRect, shot, send })
    } finally {
      if (!reuseKey) {
        try {
          if (targetId) await send('Target.closeTarget', { targetId })
        } catch {}
        try {
          if (browserContextId) await send('Target.disposeBrowserContext', { browserContextId })
        } catch {}
      }
      try {
        ws.close()
      } catch {}
    }
  }

  /** 消息中心：读未读数；clear=true 时把 评论/赞/@我的/礼物 依次点开 */
  async function notify({ clear = false } = {}) {
    return withPage('https://message.acfun.cn/im', 12000, async ({ ev, clickRect, shot }) => {
      const readTab = async () => {
        const text = await ev('document.body.innerText')
        const lines = String(text || '')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
        const names = ['评论', '赞', '@我的', '礼物', '私信']
        const out = {}
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]
          const name = names.find((n) => line === n || line.startsWith(n))
          if (!name || out[name] !== undefined) continue
          const rest = line.slice(name.length).trim()
          const next = lines[i + 1] || ''
          const n = /^\d+$/.test(rest) ? Number(rest) : /^\d+$/.test(next) ? Number(next) : 0
          out[name] = n
        }
        return out
      }
      const before = await readTab()
      let after = before
      if (clear) {
        for (const name of ['评论', '赞', '@我的', '礼物']) {
          const rectRaw = await ev(`(() => {
            const els=[...document.querySelectorAll('div,span,a,li')].filter(n => { const r=n.getBoundingClientRect(); return r.x<500 && r.width>0 && (n.innerText||'').replace(/\\s+/g,'').startsWith(${JSON.stringify(name)}) })
            const el=els[0]
            if (!el) return 'null'
            const r=el.getBoundingClientRect()
            return JSON.stringify({x:r.x+r.width/2,y:r.y+r.height/2})
          })()`)
          if (rectRaw && rectRaw !== 'null') {
            await clickRect(JSON.parse(rectRaw))
            await sleep(3200)
          }
        }
        after = await readTab()
      }
      return { before, after, cleared: clear, shot: await shot('notify') }
    })
  }

  /** 消息中心通知列表：一次打开页面，依次读 comment / at / gift。
   *  滚动加载更多，直到读到 stopKeys（上次见过的 key）或没有新内容。 */
  async function notices(tabs = ['comment'], { stopKeys = [] } = {}) {
    // 私信也走同一个列表，只是 tab 名字不同（实测 message.acfun.cn 上叫「私信」）
    const tabNames = { comment: '评论', like: '赞', at: '@我的', gift: '礼物', dm: '私信', notice: '站内公告', system: '系统通知' }
    const stop = new Set(stopKeys)
    return withPage('https://message.acfun.cn/im', 12000, async ({ ev, clickRect, shot }) => {
      const parseItems = (text, tabName) => {
        const lines = String(text || '')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
        const items = []
        const pairMode = ['礼物', '站内公告', '系统通知'].includes(tabName)
        const TIME_ONLY = /^(\d+\s*秒前|\d+\s*分钟前|\d+\s*小时前|昨天.*|\d{1,2}-\d{1,2}|\d{4}-\d{1,2}-\d{1,2})$/
        let cur = null
        let pending = ''
        for (const line of lines) {
          const m = line.match(/^(.+?)\s+(\d+\s*分钟前|\d+\s*小时前|昨天.*|\d{1,2}-\d{1,2}|\d{4}-\d{1,2}-\d{1,2})$/)
          if (m) {
            if (cur) items.push(cur)
            cur = { user: m[1], time: m[2], action: '', content: '' }
            pending = ''
          } else if (pairMode) {
            if (TIME_ONLY.test(line)) {
              if (pending) { items.push({ user: '', time: line, action: pending, content: '' }); pending = '' }
            } else if (line) {
              pending = line
            }
          } else if (cur) {
            if (!cur.action) cur.action = line
            else cur.content = (cur.content ? cur.content + ' ' : '') + line
          }
        }
        if (cur) items.push(cur)
        return items
          .filter((x) => x.action)
          .map((x) => ({ tab: tabName, ...x, key: `${x.user}|${x.time}|${x.action}|${x.content.slice(0, 30)}` }))
      }
      const scrollDown = () => ev(`(() => {
        const els = [...document.querySelectorAll('div')].filter(n => n.scrollHeight > n.clientHeight + 100 && n.clientHeight > 300)
        const el = els.sort((a, b) => b.scrollHeight - a.scrollHeight)[0]
        if (el) { el.scrollTop = el.scrollHeight; return 'div' }
        window.scrollTo(0, document.body.scrollHeight)
        return 'window'
      })()`)

      const out = []
      for (const tab of tabs) {
        const tabName = tabNames[tab] || '评论'
        const rectRaw = await ev(`(() => {
          const els=[...document.querySelectorAll('div,span,a,li')].filter(n => { const r=n.getBoundingClientRect(); return r.x<500 && r.width>0 && (n.innerText||'').replace(/\\s+/g,'').startsWith(${JSON.stringify(tabName)}) })
          const el=els[0]
          if (!el) return 'null'
          const r=el.getBoundingClientRect()
          return JSON.stringify({x:r.x+r.width/2,y:r.y+r.height/2})
        })()`)
        if (rectRaw && rectRaw !== 'null') {
          await clickRect(JSON.parse(rectRaw))
          await sleep(3200)
        }
        const seen = new Map()
        for (let page = 0; page < 6; page++) {
          const text = await ev('document.body.innerText')
          const items = parseItems(text, tabName)
          let fresh = 0
          for (const it of items) {
            if (seen.has(it.key)) continue
            seen.set(it.key, it)
            if (!stop.has(it.key)) fresh++
          }
          if (page > 0 && fresh === 0) break
          if (page >= 2 && stop.size === 0) break
          await scrollDown()
          await sleep(2000)
        }
        for (const it of seen.values()) out.push(it)
      }
      return { items: out, shot: out.length ? undefined : await shot('notices') }
    })
  }

  /** 发私信：打开会话页，填内容，发送 */
  /**
   * 读私信列表。2026-11-29 摸清的结构：
   *  列表里每一条是「名字 / 时间 / 最后一句」三行一组，不是挤在一行，
   *  所以 notices() 那套日期正则（要求同一行里有名字+时间）一条都匹配不上，返回 0 条。
   *  这里单独按三行一组解析。
   */
  async function dmList() {
    return withPage('https://message.acfun.cn/im', 14000, async ({ ev, shot }) => {
      const tab = await ev(`(() => {
        const els = [...document.querySelectorAll('div,span,a,li')].filter(n => {
          const t = (n.innerText || '').replace(/\\s+/g, '')
          const r = n.getBoundingClientRect()
          return t.startsWith('私信') && r.width > 0 && r.height > 0 && r.height < 80 && r.x < 500
        })
        if (!els.length) return 'no-tab'
        els[0].click()
        return 'clicked'
      })()`)
      if (tab !== 'clicked') throw new Error('找不到「私信」tab')
      await sleep(4000)
      // 只读左侧会话列表的 .chat-nav-item，别扫整页 innerText：
      // 整页会把右边聊天面板、别的会话（比如主号）的文字也拼进来，读串成
      // 「蜮耳yuerear：真央ゆ吹雪。」这种鬼东西。DOM 里每个会话本来就有
      // 自己的 data-user-id / .nickName / .time-last-message / .content-last-message。
      const raw = String(await ev(`(() => {
        const out = [...document.querySelectorAll('.container-chat-nav .chat-nav-item')].map((el) => {
          const user = (el.querySelector('.nickName')?.textContent || '').trim()
          if (!user) return null
          const time = (el.querySelector('.time-last-message')?.textContent || '').trim()
          const content = (el.querySelector('.content-last-message')?.textContent || '').replace(/\\s+/g, ' ').trim()
          const uid = String(el.getAttribute('data-user-id') || '')
          const unread = Number(el.querySelector('.count-unread')?.getAttribute('data-count') || 0)
          return { user, time, content, uid, unread }
        }).filter(Boolean)
        return JSON.stringify(out)
      })()`) || '[]')
      let items = []
      try { items = JSON.parse(raw) } catch { items = [] }
      for (const it of items) it.key = `${it.user}|${it.time}|${String(it.content || '').slice(0, 30)}`
      return { items, pageTail: raw.slice(0, 200), shot: items.length ? undefined : await shot('dm-list') }
    })
  }

  /**
   * 发私信。2026-11-29 摸清的结构：
   *  - 会话页没有 URL（/im/chat/{uid} 是 404），整个 IM 是个 SPA
   *  - 必须先点左边「私信」tab，再点会话列表里那个人的名字
   *  - 输入框是 DIV.input（contenteditable），右边有「发送」
   * 所以得知道对方昵称，光有 uid 点不到。
   */
  async function dm({ targetId, targetName, text }) {
    const name = String(targetName || '').trim()
    if (!name) throw new Error('发私信要 targetName（对方昵称）：会话列表只有名字，没有 uid')
    return withPage('https://message.acfun.cn/im', 14000, async ({ sessionId, ev, clickRect, shot }) => {
      // 1) 点「私信」tab
      const tab = await ev(`(() => {
        const els = [...document.querySelectorAll('div,span,a,li')].filter(n => {
          const t = (n.innerText || '').replace(/\\s+/g, '')
          const r = n.getBoundingClientRect()
          return t.startsWith('私信') && r.width > 0 && r.height > 0 && r.height < 80 && r.x < 500
        })
        if (!els.length) return 'no-tab'
        els[0].click()
        return 'clicked'
      })()`)
      if (tab !== 'clicked') throw new Error('找不到「私信」tab')
      await sleep(4000)

      // 2) 点会话列表里那个人
      const conv = await ev(`(() => {
        const want = ${JSON.stringify(name)}
        const els = [...document.querySelectorAll('div,span,li')].filter(n => {
          const t = (n.innerText || '').replace(/\\s+/g, '')
          const r = n.getBoundingClientRect()
          return t.startsWith(want) && r.width > 0 && r.height > 0 && r.x < 500
        })
        if (!els.length) return 'no-conv'
        els[0].click()
        return 'clicked'
      })()`)
      if (conv !== 'clicked') {
        const shotFile = await shot('dm-no-conv')
        throw new Error(`会话列表里没找到「${name}」（得先跟 ta 有过私信往来才能从这里点进去）。截图：${shotFile}`)
      }
      await sleep(5000)

      // 3) 点输入框
      const rect = await ev(`(() => {
        const el = [...document.querySelectorAll('[contenteditable="true"],textarea')].filter(e => {
          const r = e.getBoundingClientRect()
          return r.width > 100 && r.height > 10
        }).pop()
        if (!el) return 'null'
        el.scrollIntoView({ block: 'center' })
        const r = el.getBoundingClientRect()
        return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 })
      })()`)
      if (!rect || rect === 'null') {
        const shotFile = await shot('dm-no-input')
        throw new Error(`没找到私信输入框。截图：${shotFile}`)
      }
      await clickRect(JSON.parse(rect))
      await sleep(700)
      const filled = await ev(`(() => {
        const el = [...document.querySelectorAll('[contenteditable="true"],textarea')].filter(e => {
          const r = e.getBoundingClientRect()
          return r.width > 100 && r.height > 10
        }).pop()
        if (!el) return 'no-el'
        el.focus()
        if (el.tagName === 'TEXTAREA') {
          const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
          set.call(el, ${JSON.stringify(String(text))})
        } else {
          el.textContent = ${JSON.stringify(String(text))}
          el.innerHTML = ${JSON.stringify(String(text))}
        }
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${JSON.stringify(String(text))} }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return 'filled:' + (el.textContent || '').length
      })()`)
      if (typeof filled !== 'string' || !filled.startsWith('filled')) {
        const shotFile = await shot('dm-fill-fail')
        throw new Error(`私信内容没填进去（${filled}）。截图：${shotFile}`)
      }
      await sleep(900)
      await sleep(900)

      // 4) 发
      const sent = await ev(`(() => {
        const b = [...document.querySelectorAll('button,span,div')].filter(x => {
          const t = (x.innerText || '').replace(/\\s+/g, '')
          const r = x.getBoundingClientRect()
          return (t === '发送') && r.width > 0 && r.height > 0 && r.height < 60
        })
        if (!b.length) return 'no-btn'
        b[0].click()
        return 'clicked'
      })()`)
      if (sent !== 'clicked') {
        const shotFile = await shot('dm-no-send')
        throw new Error(`没找到「发送」按钮。截图：${shotFile}`)
      }
      await sleep(3000)

      // 5) 回读：页面上得出现刚发的那句
      const pageText = String(await ev(`(document.body.innerText || '')`) || '')
      const needle = String(text).slice(0, 12)
      const echoed = needle.length >= 4 && pageText.includes(needle)
      return {
        ok: true,
        targetId: String(targetId || ''),
        targetName: name,
        text: String(text),
        echoed,
        pageTail: pageText.slice(-300),
        shot: await shot('dm'),
      }
    })
  }

  /**
   * 读某个私信会话的聊天记录。2026-12-27 摸清的 DOM 结构：
   *   .container-chat-right > .chat-name-current      会话名
   *   .container-chat-content .message-self.message   我发的
   *   .container-chat-content .message-target.message 对方发的
   *   正文在 .content 里（.btn-delete / .btn-report 是按钮，别当成正文）
   * targetName 传昵称；传了就点那个会话，不传就读当前打开着的那个。
   */
  async function dmRead({ targetName, limit = 30 } = {}) {
    const want = String(targetName || '').trim()
    return withPage('https://message.acfun.cn/im', 14000, async ({ ev, shot }) => {
      // 1) 点「私信」tab
      const tab = await ev(`(() => {
        const els = [...document.querySelectorAll('div,span,a,li')].filter(n => {
          const t = (n.innerText || '').replace(/\\s+/g, '')
          const r = n.getBoundingClientRect()
          return t.startsWith('私信') && r.width > 0 && r.height > 0 && r.height < 80 && r.x < 500
        })
        if (!els.length) return 'no-tab'
        els[0].click()
        return 'clicked'
      })()`)
      if (tab !== 'clicked') throw new Error('找不到「私信」tab')
      await sleep(4000)

      // 2) 点会话列表里那个人（不传名字就读当前开着的）
      if (want) {
        const conv = await ev(`(() => {
          const want = ${JSON.stringify(want)}
          const items = [...document.querySelectorAll('.container-chat-nav .chat-nav-item')]
          const hit = items.find(el => ((el.querySelector('.nickName')?.textContent || '').trim()) === want)
            || items.find(el => ((el.querySelector('.nickName')?.textContent || '').trim()).includes(want))
          if (!hit) return 'no-conv'
          hit.click()
          return 'clicked'
        })()`)
        if (conv !== 'clicked') {
          const shotFile = await shot('dm-read-no-conv')
          const names = String(await ev(`(() => JSON.stringify([...document.querySelectorAll('.container-chat-nav .chat-nav-item')].map(el => (el.querySelector('.nickName')?.textContent || '').trim()).filter(Boolean)))()`) || '[]')
          throw new Error(`会话列表里没找到「${want}」。现有会话：${names}。截图：${shotFile}`)
        }
        await sleep(4000)
      }

      // 3) 读标题和消息。
      // 坑：页面把所有会话的消息都挂在 DOM 上，各自一个 .chat-content-item，
      // 只有当前打开的那个带 .active。直接查 .container-chat-content .message
      // 会把 19 个会话一锅端（读串成别人的话），必须只取 .active 那一块。
      const raw = String(await ev(`(() => {
        const title = (document.querySelector('.chat-name-current')?.textContent || '').trim()
        const active = document.querySelector('.container-chat-content .chat-content-item.active')
        if (!active) return JSON.stringify({ title, msgs: [], noActive: true })
        const msgs = [...active.querySelectorAll('.message')].map(el => {
          const cls = String(el.className || '')
          const who = cls.includes('message-self') ? 'me' : 'them'
          const content = (el.querySelector('.content')?.textContent || '').replace(/\\s+/g, ' ').trim()
          return { who, content }
        }).filter(m => m.content)
        return JSON.stringify({ title, msgs })
      })()`) || '{}')
      let parsed = { title: '', msgs: [] }
      try { parsed = JSON.parse(raw) } catch {}
      if (parsed.noActive) {
        const shotFile = await shot('dm-read-no-active')
        throw new Error(`会话消息面板没找到 active 的会话块（页面可能没加载完）。截图：${shotFile}`)
      }
      const msgs = (parsed.msgs || []).slice(-Math.max(1, Number(limit) || 30))
      return {
        ok: true,
        targetName: parsed.title || want || '',
        count: msgs.length,
        messages: msgs,
        shot: msgs.length ? undefined : await shot('dm-read-empty'),
      }
    })
  }

  /** 直播间送礼物：打开直播间，点礼物按钮，选礼物，发送 */
  async function liveGift({ liveUid, giftId = '1', count = 1 }) {
    return withPage(`https://live.acfun.cn/live/${liveUid}`, 12000, async ({ ev, clickRect, shot }) => {
      // 打开礼物面板
      const giftBtn = await ev(`(() => {
        const els = [...document.querySelectorAll('[class*="gift"], button, span, div')].filter(n => {
          const c = String(n.className || '')
          return (c.includes('gift') || (n.innerText || '').includes('礼物')) && n.getBoundingClientRect().width > 0
        })
        const el = els[0]
        if (!el) return 'null'
        const r = el.getBoundingClientRect()
        return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 })
      })()`)
      if (!giftBtn || giftBtn === 'null') throw new Error('没找到礼物按钮')
      await clickRect(JSON.parse(giftBtn))
      await sleep(2500)
      // 选礼物：按 giftId 找卡片（列表顺序兜底）
      const picked = await ev(`(() => {
        const cards = [...document.querySelectorAll('[class*="gift"]')].filter(n => n.getBoundingClientRect().width > 40 && n.getBoundingClientRect().height > 40)
        if (!cards.length) return 'no-cards'
        const el = cards[0]
        el.click()
        return 'picked'
      })()`)
      if (picked !== 'picked') throw new Error('礼物面板里没找到礼物')
      await sleep(1000)
      // 发送
      const sendBtn = await ev(`(() => {
        const b = [...document.querySelectorAll('button,span,div')].find(x => /^(赠送|发送|送)/.test((x.innerText || '').trim()) && x.getBoundingClientRect().width > 0)
        if (!b) return 'null'
        const r = b.getBoundingClientRect()
        b.click()
        return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 })
      })()`)
      if (!sendBtn || sendBtn === 'null') throw new Error('没找到发送礼物按钮')
      await sleep(3000)
      const chat = await ev(`(() => {
        const t = document.body.innerText || ''
        const i = t.lastIndexOf('送出')
        return i >= 0 ? t.slice(Math.max(0, i - 40), i + 20) : ''
      })()`)
      return { ok: true, gift: `giftId=${giftId}`, chat: String(chat || ''), count, shot: await shot('live-gift') }
    })
  }

  /** 直播间状态：开没开播（纯 HTTP：https://live.acfun.cn/api/live/info?authorId=…） */
  async function liveStatus({ liveUid }) {
    if (!liveUid) throw new Error('liveStatus 需要 liveUid')
    let cookie = ''
    try { cookie = readFileSync(cookiePathFor('self'), 'utf8').trim() } catch {}
    let json
    try {
      const r = await fetch('https://live.acfun.cn/api/live/info?authorId=' + encodeURIComponent(liveUid), {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Cookie: cookie,
          Referer: 'https://live.acfun.cn/',
        },
      })
      json = await r.json()
    } catch (e) {
      throw new Error('直播状态接口请求失败：' + String((e && e.message) || e))
    }
    if (!json || json.result !== 0) throw new Error('直播状态接口返回异常')
    const u = json.user || {}
    const live = Boolean(json.liveId || json.streamName)
    const fmtCount = (n) => {
      const v = Number(n)
      if (!Number.isFinite(v)) return String(n ?? '')
      return v >= 10000 ? (v / 10000).toFixed(1).replace(/\.0$/, '') + '万' : String(v)
    }
    return {
      live,
      title: live ? String(json.title || '') : '',
      upName: String(u.name || ''),
      category: String((json.type && (json.type.name || json.type.categoryName)) || ''),
      viewers: live ? String(json.onlineCount ?? '') : '',
      fans: fmtCount(u.fanCountValue),
      shares: '',
      liveId: String(json.liveId || ''),
      streamName: String(json.streamName || ''),
      liveUid: String(liveUid),
      shot: '',
    }
  }

  /**
   * 直播弹幕抓取：每 500ms 读一次页面评论流，记下毫秒时间戳和相对开头的毫秒位置。
   * seconds: 抓多久（5~600 秒）。
   */
  async function liveDanmaku({ liveUid, seconds = 30, autoLike = false } = {}) {
    if (!liveUid) throw new Error('liveDanmaku 需要 liveUid')
    const duration = Math.min(600, Math.max(5, Number(seconds) || 30))
    return withPage(`https://live.acfun.cn/live/${liveUid}`, 12000, async ({ ev }) => {
      const start = Date.now()
      const seen = new Set()
      const items = []
      let liked = 0
      let lastLike = 0
      while (Date.now() - start < duration * 1000) {
        try {
          if (autoLike === true && Date.now() - lastLike > 5000) {
            lastLike = Date.now()
            const okLike = await ev(`(() => { const el = document.querySelector('.like-heart') || document.querySelector('.like-btn'); if (!el) return false; el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); return true })()`)
            if (okLike === true) liked++
          }
          const raw = await ev(`JSON.stringify([...document.querySelectorAll('.live-feed-messages > *')].slice(-80).map(e => {
            const nick = e.querySelector('.nickname')
            const ct = e.querySelector('.comment-text')
            const lt = e.querySelector('.like-text')
            const mw = e.querySelector('.medal-wrapper')
            let medalName = '', medalLevel = ''
            if (mw) {
              const mn = mw.querySelector('.medal-name'); medalName = mn ? (mn.textContent||'').trim() : ''
              const ml = mw.querySelector('.medal-level'); medalLevel = ml ? (ml.textContent||'').trim() : ''
              const mm = String(mw.className||'').match(/medal-lv-(\\d+)/); if (mm) medalLevel = medalLevel || mm[1]
            }
            let text = ''
            if (ct) text = (ct.textContent||'').replace(/^[：:]\\s*/, '').trim()
            else if (lt) text = (lt.textContent||'').replace(/^[：:]\\s*/, '').trim()
            else text = (e.innerText||'').replace(/\\s+/g,' ').trim()
            return {
              cls: String(e.className||''),
              userId: nick ? String(nick.getAttribute('data-user-id')||'') : '',
              userName: nick ? (nick.textContent||'').trim() : '',
              medalName, medalLevel, text,
              html: String(e.className||'')==='gift' ? e.outerHTML.slice(0, 400) : '',
            }
          }))`)
          let list = []
          try { list = JSON.parse(raw || '[]') } catch {}
          for (const it of list) {
            if (!it.text) continue
            const cls = String(it.cls || '')
            const kind = cls.includes('gift') ? 'gift' : cls.includes('like') ? 'like' : cls.includes('sys') ? 'sys' : 'danmaku'
            // 聊天消息里没有礼物 id（id 只在送出去那一刻用）；礼物消息只能从文字拆名字+数量
            let giftName = '', giftCount = 0
            if (kind === 'gift') {
              const gm = String(it.text || '').match(/送出\s*(\d+)\s*个\s*(.+)$/)
              if (gm) { giftCount = Number(gm[1]) || 0; giftName = gm[2].trim() }
            }
            const key = kind + '|' + it.userId + '|' + it.medalName + '|' + it.medalLevel + '|' + it.text
            if (seen.has(key)) continue
            seen.add(key)
            const at = Date.now()
            items.push({ at, positionMs: at - start, kind, text: it.text, userId: it.userId, userName: it.userName, medalName: it.medalName, medalLevel: it.medalLevel, giftName, giftCount })
          }
        } catch {}
        await sleep(500)
      }
      return { liveUid: String(liveUid), startedAt: start, durationMs: duration * 1000, items, count: items.length, liked }
    })
  }

  /** 直播自动点赞：隔一会儿点一次 .like-heart */
  async function liveLike({ liveUid, count = 10, intervalMs = 800 } = {}) {
    if (!liveUid) throw new Error('liveLike 需要 liveUid')
    const n = Math.min(500, Math.max(1, Number(count) || 10))
    const gap = Math.max(100, Number(intervalMs) || 800)
    return withPage(`https://live.acfun.cn/live/${liveUid}`, 12000, async ({ ev }) => {
      let clicked = 0
      for (let i = 0; i < n; i++) {
        const ok = await ev(`(() => { const el = document.querySelector('.like-heart') || document.querySelector('.like-btn'); if (!el) return false; el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); return true })()`)
        if (ok !== true) break
        clicked++
        await sleep(gap)
      }
      return { liveUid: String(liveUid), clicked, count: n }
    })
  }

  /** 直播间发弹幕：设 input 的 value + input 事件，然后按回车 */
  async function liveDanmakuSend({ liveUid, text } = {}) {
    if (!liveUid) throw new Error('liveDanmakuSend 需要 liveUid')
    if (!text) throw new Error('弹幕内容不能为空')
    return withPage(`https://live.acfun.cn/live/${liveUid}`, 12000, async ({ ev, sessionId, send, shot }) => {
      const okSet = await ev(`(() => {
        const el = document.querySelector('input[placeholder*="弹幕"]')
        if (!el) return false
        el.focus()
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        setter.call(el, ${JSON.stringify(String(text))})
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      })()`)
      if (okSet !== true) throw new Error('直播间没找到弹幕输入框')
      await sleep(500)
      for (const type of ['keyDown', 'keyUp']) {
        await send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, sessionId)
      }
      await sleep(2500)
      const body = String((await ev('document.body.innerText')) || '')
      return { ok: body.includes(String(text)), liveUid: String(liveUid), text: String(text), shot: await shot('live-danmaku') }
    })
  }

  /** 装扮：我的道具列表 / 使用 / 取消使用 */
  async function dress({ action = 'list', name } = {}) {
    return withPage('https://www.acfun.cn/member/mall', 9000, async ({ ev, clickRect, shot }) => {
      await ev(`(() => { const els=[...document.querySelectorAll('div,span,a,li')].filter(e=>(e.innerText||'').trim()==='我的道具' && e.getBoundingClientRect().width>0); const el=els[els.length-1]; if(el) el.click(); return 'ok' })()`)
      await sleep(3200)
      if (action === 'list') {
        const raw = await ev(`(() => {
          const t = document.body.innerText || ''
          const lines = t.split('\\n').map((x) => x.trim()).filter(Boolean)
          const out = []
          for (let i = 0; i < lines.length; i++) {
            if (!/^数量:\\s*\\d+$/.test(lines[i])) continue
            const btn = lines[i + 1] || ''
            if (!/^(使用|取消使用)$/.test(btn)) continue
            const price = lines[i - 1] || ''
            const name = lines[i - 2] || ''
            if (!name) continue
            out.push({ name, price, count: Number(lines[i].replace(/[^0-9]/g, '')), status: btn === '取消使用' ? '使用中' : '未使用' })
          }
          const seen = new Set()
          return JSON.stringify(out.filter((x) => (seen.has(x.name) ? false : (seen.add(x.name), true))))
        })()`)
        let items = []
        try {
          items = JSON.parse(raw || '[]')
        } catch {
          items = []
        }
        return { items, shot: await shot('dress') }
      }
      if (!name) throw new Error('use/unequip 需要 name')
      const btnText = action === 'unequip' ? '取消使用' : '使用'
      const rectRaw = await ev(`(() => {
        const name = ${JSON.stringify(name)}
        const btnText = ${JSON.stringify(btnText)}
        const btns = [...document.querySelectorAll('button,span,a,div')]
          .filter((x) => x.children.length === 0 && (x.innerText || '').trim() === btnText && x.getBoundingClientRect().width > 0)
        for (const b of btns) {
          let p = b
          for (let i = 0; i < 7 && p; i++) {
            const t = p.innerText || ''
            if (t.includes(name) && t.includes('数量')) {
              const r = b.getBoundingClientRect()
              return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 })
            }
            p = p.parentElement
          }
        }
        return 'no-btn'
      })()`)
      if (!rectRaw || rectRaw === 'no-btn') throw new Error(`没找到道具「${name}」的「${btnText}」按钮`)
      await clickRect(JSON.parse(rectRaw))
      await sleep(2200)
      return { done: true, shot: await shot('dress-after') }
    })
  }

  // ── 文章里的图 ────────────────────────────────────────────────
  // 有人留言「看到图中的同类了吗」时，光读正文没用——图不会出现在文字里。
  // 打开文章页把 <img> 直链抽出来，调用方自己下载看。
  async function articleImages(articleId, { limit = 60 } = {}) {
    if (!articleId) throw new Error('需要文章 id')
    return withPage(`https://www.acfun.cn/a/ac${articleId}`, 12000, async ({ ev }) => {
      const raw = await ev(`(() => {
        // 先只认正文容器：整页 <img> 会混进下载入口、头像、空状态 svg 这类噪声
        // （2026-12-03 实测 ac49043820：.article-content 里正好 30 张，整页 56 张）
        // 2026-12-18 实测：纯文字稿（.article-content 存在但没有 img）会回落到整页 img，
        // 把推荐位头像全扒出来（60 张）。改成：只认正文容器；容器在、里面没图就是没图。
        let root = document.querySelector('.article-content')
        if (!root) root = document.querySelector('.article-content-box, .article-area, .main-content')
        const nodes = root ? Array.from(root.querySelectorAll('img')) : []
        const out = []
        for (const n of nodes) {
          const src = n.src || n.getAttribute('data-src') || ''
          if (src && src.startsWith('http') && out.indexOf(src) < 0) out.push(src)
        }
        return JSON.stringify(out.slice(0, ${Number(limit) || 60}))
      })()`)
      let urls = []
      try {
        urls = JSON.parse(raw)
      } catch {
        urls = []
      }
      return Array.isArray(urls) ? urls : []
    })
  }

  // ── 礼物页：谁给哪篇稿子投了几根蕉 ──────────────────────────────
  // 坑（2026-12-07 主人提醒）：接口带 page= 参数没用，永远返回第 1 页。
  // 必须像人一样点页码，**并且点完等约 6 秒让它刷新**，第 2 页才出来。
  async function giftList({ pages = 3 } = {}) {
    const EXTRACT = String.raw`(() => {
      const items = []
      for (const el of document.querySelectorAll('.main-block-msg-item')) {
        const ua = el.querySelector('a[href*="/u/"]')
        const ca = el.querySelector('a[href*="/ac"]')
        const txt = el.innerText || ''
        const m = txt.match(/投了\s*(\d+)\s*根香蕉/)
        const t = el.querySelector('.msg-item-time')
        if (!ua || !m) continue
        items.push({
          uid: (ua.getAttribute('href').match(/\/u\/(\d+)/) || [])[1] || '',
          name: ua.innerText.trim(),
          title: ca ? ca.innerText.replace(/^《|》$/g, '').trim() : '',
          source: ca ? ((ca.getAttribute('href') || '').match(/([av]\/ac\d+)/) || [])[1] || '' : '',
          count: Number(m[1]),
          when: t ? t.innerText.trim() : ''
        })
      }
      const cur = (document.querySelector('.pager__btn__selected') || {}).innerText || ''
      return JSON.stringify({ items, current: cur.trim() })
    })()`

    return withPage('https://message.acfun.cn/gift', 14000, async ({ ev }) => {
      const out = []
      const seen = new Set()
      for (let p = 1; p <= pages; p++) {
        if (p > 1) {
          const clicked = await ev(`(() => {
            const want = String(${p})
            const btn = Array.from(document.querySelectorAll('.pager__btn')).find((b) => b.innerText.trim() === want)
            if (!btn) return 'no-btn'
            btn.click()
            return 'ok'
          })()`)
          if (clicked !== 'ok') break
          await sleep(6000) // 等它刷新，别催
        }
        const raw = await ev(EXTRACT)
        let data
        try {
          data = JSON.parse(raw)
        } catch {
          break
        }
        if (data.current && data.current !== String(p)) break
        let fresh = 0
        for (const it of data.items) {
          const k = `${it.uid}|${it.title}|${it.count}`
          if (seen.has(k)) continue
          seen.add(k)
          out.push(it)
          fresh++
        }
        if (!data.items.length || fresh === 0) break
        await sleep(1200)
      }
      return out
    })
  }

  return { notify, notices, dm, liveGift, liveStatus, liveDanmaku, liveDanmakuSend, liveLike, dress,
    dmList,
    dmRead,
    articleImages,
    giftList,
  }
}
