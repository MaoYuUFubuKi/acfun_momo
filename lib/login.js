// 登录绑定：扫码登录 → 保存 cookie 到插件 data/secrets → 记录账号身份。
//
// 扫码的思路是抄 acfun_tv（actv）的：**不调扫码接口，直接打开登录页，轮询 cookie**。
// actv 实测这条路走得通，而且不用管二维码接口的 token/signature 怎么刷新。
//
// 判断登录成功看 cookie：出现 acPasstoken 或 ac_username 就算成了。
// 昵称、头像、uid 直接从 cookie 里解，省一次接口调用（也是抄 actv 的）。

import { chmodSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { cookiePathFor, DATA_DIR } from './settings.js'
import { ensureChrome, cdpHelp } from './chrome.js'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
const LOGIN_PAGE = 'https://www.acfun.cn/login'

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 从 cookie 里解身份（actv 的做法：这些字段登录后 A 站直接写进 cookie） */
function identityFromCookie(cookieText) {
  const pick = (name) => {
    const m = String(cookieText || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`))
    return m ? m[1] : ''
  }
  const dec = (v) => {
    try {
      return decodeURIComponent(v || '')
    } catch {
      return v || ''
    }
  }
  return {
    uid: pick('auth_key'),
    name: dec(pick('ac_username')),
    avatar: dec(pick('ac_userimg')),
    udid: pick('_did'),
    loggedIn: Boolean(pick('acPasstoken') || pick('ac_username')),
  }
}

export function createLogin(getSettings) {
  const settings = () => (typeof getSettings === 'function' ? getSettings() : getSettings)
  const cookiePath = (account) => cookiePathFor(account)
  const qrStatePath = () => join(DATA_DIR, 'login-qr.json')
  const accountsPath = () => join(DATA_DIR, 'accounts.json')
  const shotDir = () => settings().mobile?.shotDir || join(DATA_DIR, 'shots')
  const cdpPort = () => settings().web?.cdpPort || 9344

  async function me(cookieText) {
    const [infoRes, walletRes] = await Promise.all([
      fetch('https://www.acfun.cn/rest/pc-direct/user/personalInfo', {
        headers: { 'User-Agent': UA, Cookie: cookieText },
      }),
      fetch('https://www.acfun.cn/rest/pc-direct/pay/wallet/acoinBalance', {
        headers: { 'User-Agent': UA, Cookie: cookieText },
      }).catch(() => null),
    ])
    const json = await infoRes.json().catch(() => ({}))
    if (!json.info) throw new Error('cookie 无效或已过期')
    let acoin = null
    try {
      const wallet = await walletRes?.json()
      acoin = Number(wallet?.data?.aCoinAmount ?? -1)
    } catch {
      acoin = null
    }
    const info = json.info
    return {
      uid: String(info.userId || ''),
      name: info.userName || '',
      avatar: info.headUrl || info.avatarImage || '',
      signature: info.signature || '',
      level: Number(info.level ?? 0) || 0,
      fans: Number(info.followedNum ?? info.followed ?? 0) || 0,
      following: Number(info.following ?? 0) || 0,
      banana: Number(info.banana ?? 0) || 0,
      goldBanana: Number(info.goldBanana ?? 0) || 0,
      acoin,
      membership: Number(info.membershipState ?? 0) || 0,
      nameRed: info.nameRed === true,
      signedToday: info.signIn === true,
      contentCount: Number(info.contentCount ?? 0) || 0,
    }
  }

  function saveCookie(account, cookieText) {
    const path = cookiePath(account)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, cookieText, { mode: 0o600 })
    try {
      chmodSync(path, 0o600)
    } catch {}
  }

  // 账号配置：每个 uid 单独一个文件 data/accounts/<uid>.json；
  // accounts.json 只做索引：槽位（self/master）→ uid
  const accountsDir = () => join(DATA_DIR, 'accounts')
  const accountFile = (uid) => join(accountsDir(), String(uid) + '.json')
  function readIndex() {
    return readJson(accountsPath(), {})
  }
  function writeIndex(v) {
    writeJson(accountsPath(), v)
  }
  function readAccountByUid(uid) {
    if (!uid) return null
    return readJson(accountFile(uid), null)
  }
  function accountBySlot(account) {
    const e = readIndex()[account]
    if (!e) return null
    if (typeof e === 'string') return readAccountByUid(e)
    if (e.uid) return readAccountByUid(e.uid)
    return null
  }
  // 旧格式（accounts.json 里直接存 profile）自动迁到 data/accounts/<uid>.json
  function migrateLegacyAccounts() {
    try {
      const idx = readIndex()
      let changed = false
      for (const [slot, v] of Object.entries(idx)) {
        if (v && typeof v === 'object' && v.uid && (v.name || v.avatar || v.level !== undefined)) {
          writeJson(accountFile(v.uid), Object.assign({}, v, { slot }))
          idx[slot] = { uid: String(v.uid) }
          changed = true
        }
      }
      if (changed) writeIndex(idx)
    } catch {}
  }
  migrateLegacyAccounts()

  function bindAccount(account, profile) {
    if (!profile || !profile.uid) return
    writeJson(accountFile(profile.uid), {
      uid: String(profile.uid),
      name: profile.name || '',
      avatar: profile.avatar || '',
      fans: profile.fans || 0,
      following: profile.following || 0,
      banana: profile.banana || 0,
      goldBanana: profile.goldBanana || 0,
      acoin: profile.acoin,
      level: profile.level || 0,
      slot: account,
      boundAt: new Date().toISOString(),
    })
    const idx = readIndex()
    idx[account] = { uid: String(profile.uid) }
    writeIndex(idx)
  }

  async function status(account = 'self') {
    const path = cookiePath(account)
    let cookieText
    try {
      cookieText = readFileSync(path, 'utf8').trim()
    } catch {
      return { bound: false, cookieOk: false, uid: '', name: '', error: `还没有绑定 ${account}（没有 cookie 文件）` }
    }
    try {
      const profile = await me(cookieText)
      bindAccount(account, profile)
      return { bound: true, cookieOk: true, ...profile }
    } catch (error) {
      const saved = accountBySlot(account)
      return {
        bound: true,
        cookieOk: false,
        uid: saved?.uid || '',
        name: saved?.name || '',
        error: `cookie 已过期：${error.message}`,
      }
    }
  }

  // ── CDP 小工具：登录相关的三条路都要用 ──────────────────────
  async function connect() {
    let ver
    try {
      ver = await (await fetch(`http://127.0.0.1:${cdpPort()}/json/version`)).json()
    } catch {
      const ok = await ensureChrome(cdpPort())
      if (ok) { try { ver = await (await fetch(`http://127.0.0.1:${cdpPort()}/json/version`)).json() } catch {} }
      if (!ver) throw new Error(cdpHelp(cdpPort()))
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
    return { ws, send }
  }

  /** 读某个 browserContext 下的 acfun cookie，拼成 Cookie 头；顺带返回 cookie 名集合 */
  async function readCookies(send, browserContextId, sessionId) {
    let all
    try {
      all = await send('Storage.getCookies', { browserContextId }, sessionId)
    } catch {
      // 老版本 Chrome 没有 Storage.getCookies(browserContextId)，退回 Network.getAllCookies
      all = await send('Network.getAllCookies', {}, sessionId)
    }
    const list = (all.cookies || []).filter((c) => String(c.domain || '').includes('acfun.cn'))
    const byName = new Map(list.map((c) => [c.name, c.value]))
    const cookieText = list.map((c) => `${c.name}=${c.value}`).join('; ')
    return { cookieText, byName, count: list.length }
  }

  async function shotTo(send, sessionId, name, clip) {
    const dir = shotDir()
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${name}-${Date.now()}.png`)
    const params = { format: 'png' }
    if (clip) params.clip = clip
    const data = (await send('Page.captureScreenshot', params, sessionId)).data
    writeFileSync(file, Buffer.from(data, 'base64'))
    return file
  }

  /**
   * 扫码第一步：打开 A 站登录页，截二维码，**浏览器上下文不关**，留给 qr_poll 接着查 cookie。
   * 抄 actv：不碰扫码接口，就盯着 cookie。
   */
  async function qrStart({ account = 'self' } = {}) {
    const { ws, send } = await connect()
    let browserContextId
    let targetId
    try {
      const ctx = await send('Target.createBrowserContext', { disposeOnDetach: false })
      browserContextId = ctx.browserContextId
      const t = await send('Target.createTarget', {
        url: 'about:blank',
        browserContextId,
        width: 1200,
        height: 900,
      })
      targetId = t.targetId
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
      await send('Page.enable', {}, sessionId)
      await send('Emulation.setDeviceMetricsOverride', {
        width: 1200,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      }, sessionId)
      await send('Page.navigate', { url: LOGIN_PAGE }, sessionId)
      // 等登录页渲染出二维码（页面打开速度不稳，轮询找它；二维码是 data:image/png 的 img）
      await sleep(1500)
      let clip = null
      for (let i = 0; i < 40 && !clip; i++) {
        try {
          const rr = await send('Runtime.evaluate', { expression: `(() => {
            const cands = [...document.querySelectorAll('img, canvas, .qrcode, [class*="qrcode"], [class*="qr-code"]')]
            for (const el of cands) {
              const r = el.getBoundingClientRect()
              if (r.width < 90 || r.height < 90) continue
              const cls = String(el.className || '')
              const isQrImg = el.tagName === 'IMG' && String(el.src || '').slice(0, 11) === 'data:image/'
              if (isQrImg || el.tagName === 'CANVAS' || /qr/i.test(cls)) {
                return JSON.stringify({ x: r.x, y: r.y, width: r.width, height: r.height })
              }
            }
            return ''
          })()`, returnByValue: true }, sessionId)
          const v = String(rr.result?.value || '')
          if (v) {
            const rect = JSON.parse(v)
            const pad = 8
            clip = { x: Math.max(0, rect.x - pad), y: Math.max(0, rect.y - pad), width: rect.width + pad * 2, height: rect.height + pad * 2, scale: 2 }
            break
          }
        } catch {}
        await sleep(500)
      }
      if (!clip) await sleep(4000)
      const shot = await shotTo(send, sessionId, 'login-qr', clip)
      const { byName } = await readCookies(send, browserContextId, sessionId)
      writeJson(qrStatePath(), {
        browserContextId,
        targetId,
        at: Date.now(),
        expireMs: 180000,
        account,
      })
      const already = Boolean(byName.get('acPasstoken') || byName.get('ac_username'))
      return {
        shot,
        expireMs: 180000,
        alreadyLoggedIn: already,
        note: already
          ? '这个浏览器里已经登录过了，直接 qr_poll 收 cookie 就行'
          : '用手机 A 站扫这张图，扫完调 qr_poll',
      }
    } catch (e) {
      // 失败了别留下半死的页面
      try {
        if (targetId) await send('Target.closeTarget', { targetId })
        if (browserContextId) await send('Target.disposeBrowserContext', { browserContextId })
      } catch {}
      throw e
    } finally {
      try {
        ws.close()
      } catch {}
    }
  }

  /**
   * 扫码第二步：接着上一次的浏览器上下文查 cookie。
   * waitSeconds > 0 时自己轮询（默认 0 = 只查一次）。
   */
  async function qrPoll(account = 'self', { waitSeconds = 0 } = {}) {
    const state = readJson(qrStatePath(), null)
    if (!state?.targetId) throw new Error('还没有生成二维码，先 qr_start')
    if (Date.now() - Number(state.at || 0) > Number(state.expireMs || 180000)) {
      throw new Error('二维码过期了，重新 qr_start')
    }
    const { ws, send } = await connect()
    let sessionId
    try {
      try {
        const r = await send('Target.attachToTarget', { targetId: state.targetId, flatten: true })
        sessionId = r.sessionId
      } catch {
        throw new Error('登录页已经关了（Chrome 可能重启过），重新 qr_start')
      }
      const deadline = Date.now() + Math.max(0, Number(waitSeconds) || 0) * 1000
      let shot = ''
      for (;;) {
        const { cookieText, byName } = await readCookies(send, state.browserContextId, sessionId)
        const loggedIn = Boolean(byName.get('acPasstoken') || byName.get('ac_username'))
        if (loggedIn) {
          // 收工：存 cookie → 关页面 → 绑身份
          saveCookie(account, cookieText)
          const fast = identityFromCookie(cookieText)
          let profile
          try {
            profile = await me(cookieText)
          } catch (e) {
            throw new Error(`拿到 cookie 但接口不认（${e.message}），可能刚扫码还没同步，过几秒再 qr_poll`)
          }
          bindAccount(account, profile)
          try {
            await send('Target.closeTarget', { targetId: state.targetId })
            await send('Target.disposeBrowserContext', { browserContextId: state.browserContextId })
          } catch {}
          try {
            writeJson(qrStatePath(), { done: true, at: Date.now() })
          } catch {}
          return { waiting: false, bound: true, cookieFast: fast, ...profile }
        }
        if (Date.now() >= deadline) {
          // 还没扫：顺手重截一张，二维码可能刷新了
          try {
            shot = await shotTo(send, sessionId, 'login-qr-wait')
          } catch {}
          return { waiting: true, bound: false, uid: '', name: '', shot }
        }
        await sleep(1500)
      }
    } finally {
      try {
        ws.close()
      } catch {}
    }
  }

  /** 放弃这次扫码，把挂着的登录页关掉 */
  async function qrCancel() {
    const state = readJson(qrStatePath(), null)
    if (!state?.targetId) return { ok: true, note: '没有进行中的扫码' }
    const { ws, send } = await connect()
    try {
      try {
        await send('Target.closeTarget', { targetId: state.targetId })
      } catch {}
      try {
        await send('Target.disposeBrowserContext', { browserContextId: state.browserContextId })
      } catch {}
      writeJson(qrStatePath(), { done: true, cancelled: true, at: Date.now() })
      return { ok: true }
    } finally {
      try {
        ws.close()
      } catch {}
    }
  }

  /** 密码登录（手机号/邮箱 + 密码）：走网页登录页，成功后存 cookie。密码不落盘。 */
  async function passwordLogin({ phone, password, account = 'self', submit = true }) {
    if (!phone || !password) throw new Error('密码登录需要 phone 和 password')
    const { ws, send } = await connect()
    let browserContextId
    let targetId
    try {
      const ctx = await send('Target.createBrowserContext', { disposeOnDetach: false })
      browserContextId = ctx.browserContextId
      const t = await send('Target.createTarget', { url: 'about:blank', browserContextId })
      targetId = t.targetId
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
      await send('Page.enable', {}, sessionId)
      await send('Page.navigate', { url: LOGIN_PAGE }, sessionId)
      await sleep(9000)
      const ev = async (expr) => {
        try {
          const r = await send('Runtime.evaluate', {
            expression: expr,
            awaitPromise: true,
            returnByValue: true,
            userGesture: true,
          }, sessionId)
          return r.result?.value ?? null
        } catch (e) {
          return `[eval-error] ${e.message}`
        }
      }
      // 登录页默认是「扫码」，密码表单在「账号登录」后面。
      // 坑（2026-12-11）：二维码页里 #ipt-account-login 也存在、也有 274x20 的尺寸，
      // 用 querySelector / offsetParent / getBoundingClientRect 都判断不出「不可见」。
      // 唯一可靠的办法：不管当前状态，能点到「账号登录」就点（幂等，密码页里根本没这个链接）。
      const switched = await ev(`(() => {
        const cands = [...document.querySelectorAll('a,div,span,button')].filter((x) => {
          const t = (x.innerText || '').replace(/\s+/g, '')
          const r = x.getBoundingClientRect()
          return t === '账号登录' && r.width > 0 && r.height > 0
        })
        if (!cands.length) return 'no-switch'
        cands[0].click()
        return 'switched'
      })()`)
      if (switched === 'switched') await sleep(2500)
      const fill = await ev(`(() => {
        const acc = document.querySelector('#ipt-account-login')
        const pwd = document.querySelector('#ipt-pwd-login')
        if (!acc || !pwd) return 'no-input'
        const setVal = (el, v) => {
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
          const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
          setter.call(el, v)
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
        }
        setVal(acc, ${JSON.stringify(String(phone))})
        setVal(pwd, ${JSON.stringify(String(password))})
        return 'filled'
      })()`)
      if (fill !== 'filled') {
        const shot = await shotTo(send, sessionId, 'login-fill-fail')
        throw new Error(`登录页输入框没找到（${fill}），截图：${shot}`)
      }
      if (submit) {
        // 实测：登录按钮是 DIV.btn-login（不是 button），先按类名点，再退回文字匹配
        const clicked = await ev(`(() => {
          const byClass = document.querySelector('.btn-login')
          const byText = [...document.querySelectorAll('button,a,div')].find(x => {
            const t = (x.innerText || '').replace(/\\s+/g, '')
            const r = x.getBoundingClientRect()
            return (t === '登录' || t === '登 录') && r.width > 20 && r.height > 10
          })
          const el = byClass || byText
          if (!el) return 'no-btn'
          el.click()
          return 'clicked:' + el.tagName + '.' + String(el.className || '').slice(0, 30)
        })()`)
        // 返回的是 'clicked:DIV.btn-login'，用 startsWith 判断，别写 !== 'clicked'
        if (typeof clicked !== 'string' || !clicked.startsWith('clicked')) {
          const shot = await shotTo(send, sessionId, 'login-btn-fail')
          throw new Error(`登录按钮没找到（${clicked}），截图：${shot}`)
        }
        await sleep(7000)
      }
      const { cookieText, byName } = await readCookies(send, browserContextId, sessionId)
      // 判定标准和扫码一致：acPasstoken 或 ac_username（actv 就是这么判的）
      if (!byName.get('acPasstoken') && !byName.get('ac_username')) {
        const shot = await shotTo(send, sessionId, 'login-fail')
        const pageText = String(await ev('document.body.innerText') || '').replace(/\s+/g, ' ').slice(0, 300)
        // 把常见的拦路虎点出来，别只丢一句「登录没成功」
        const hints = []
        if (/验证码|滑块|拖动|拼图/.test(pageText)) hints.push('卡在验证码/滑块')
        if (/密码错误|账号或密码|不匹配/.test(pageText)) hints.push('密码不对')
        if (/账号不存在|用户不存在/.test(pageText)) hints.push('账号不存在')
        if (!hints.length) hints.push('看不出原因，看截图')
        throw new Error(`登录没成功（没拿到 acPasstoken/ac_username）：${hints.join('、')}。截图：${shot} 页面：${pageText}`)
      }
      saveCookie(account, cookieText)
      const fast = identityFromCookie(cookieText)
      const profile = await me(cookieText)
      bindAccount(account, profile)
      return { ok: true, account, cookieFast: fast, ...profile }
    } finally {
      try {
        if (targetId) await send('Target.closeTarget', { targetId })
      } catch {}
      try {
        if (browserContextId) await send('Target.disposeBrowserContext', { browserContextId })
      } catch {}
      try {
        ws.close()
      } catch {}
    }
  }

  /** 退出登录：删掉本地 cookie 和绑定记录（不清浏览器里的，那个用户自己管） */
  async function logout(account = 'self') {
    const path = cookiePath(account)
    const idx = readIndex()
    let uid = ''
    try { uid = String(idx[account] && (idx[account].uid || idx[account]) || '') } catch {}
    if (!uid) {
      try {
        const ck = readFileSync(path, 'utf8')
        uid = identityFromCookie(ck).uid || ''
      } catch {}
    }
    try {
      unlinkSync(path)
    } catch {}
    delete idx[account]
    writeIndex(idx)
    // 同 uid 还被别的槽位占着就别删它的配置文件
    const stillUsed = Object.values(idx).some((e) => String(e && (e.uid || e)) === uid)
    if (uid && !stillUsed) {
      try { unlinkSync(accountFile(uid)) } catch {}
    }
    // 兜底：扫一遍 accounts 目录，slot === account 的残留也清掉
    try {
      for (const f of readdirSync(accountsDir())) {
        if (!f.endsWith('.json')) continue
        const p = join(accountsDir(), f)
        const a = readJson(p, null)
        if (a && a.slot === account && !stillUsed) { try { unlinkSync(p) } catch {} }
      }
    } catch {}
    return { ok: true, note: `已退出 ${account}，cookie 和账号配置都清了` }
  }

  return { status, qrStart, qrPoll, qrCancel, passwordLogin, logout }
}
