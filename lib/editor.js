// 创作中心发文章：用无头 Chrome 打开 member.acfun.cn/post-article 填表，
// 需要时点「发布内容」并处理原创声明弹窗。
//
// 为什么不直接打 postArticle：服务器对非浏览器请求直接 Forbidden（快手 WAF），
// 浏览器流程也会弹滑块验证码；验证码只能人工过，所以工具会停在截图那一步。

import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR, cookiePathFor } from './settings.js'
import { ensureChrome, cdpHelp } from './chrome.js'

const POST_URL = 'https://member.acfun.cn/post-article'

const CATEGORY_IDS = {
  动漫: 184,
  生活: 73,
  资讯: 110,
  游戏: 164,
  广而告之: 76,
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

export function createEditor(getSettings) {
  const settings = () => (typeof getSettings === 'function' ? getSettings() : getSettings)
  const cdpPort = () => settings().editor?.cdpPort || 9344
  const shotDir = () => settings().editor?.shotDir || settings().mobile?.shotDir || join(DATA_DIR, 'shots')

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
    const posts = []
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
        return
      }
      if (m.method === 'Network.requestWillBeSent' && /article\/api/.test(m.params?.request?.url || '')) {
        posts.push({ requestId: m.params.requestId, url: m.params.request.url })
      }
    })
    return { ws, send, posts }
  }

  async function fillAndPost({ title, body, desc, category, publish, account = 'self' }) {
    const ck = cookiePathFor(account === 'master' ? 'master' : 'self')
    const rawCookie = (await import('node:fs')).readFileSync(ck, 'utf8').trim()
    const cookies = rawCookie
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((pair) => {
        const i = pair.indexOf('=')
        return { name: pair.slice(0, i), value: pair.slice(i + 1), domain: '.acfun.cn', path: '/' }
      })

    const { ws, send, posts } = await connect()
    let browserContextId
    let targetId
    try {
      ;({ browserContextId } = await send('Target.createBrowserContext', { disposeOnDetach: false }))
      await send('Storage.setCookies', { cookies, browserContextId })
      ;({ targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId }))
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
      await send('Page.enable', {}, sessionId)
      await send('Network.enable', {}, sessionId)
      await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 2200, deviceScaleFactor: 1, mobile: false }, sessionId)
      await send('Page.navigate', { url: POST_URL }, sessionId)
      await sleep(12000)

      const ev = async (expr) => {
        try {
          const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId)
          return r.result?.value ?? null
        } catch (e) {
          return `[eval-error] ${e.message}`
        }
      }
      const clickAt = async (x, y) => {
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sessionId)
        await sleep(120)
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sessionId)
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sessionId)
      }
      const clickSelector = async (sel) => {
        const r = JSON.parse(
          await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'null'; el.scrollIntoView({block:'center'}); const b = el.getBoundingClientRect(); return JSON.stringify({x:b.x+b.width/2,y:b.y+b.height/2}); })()`),
        )
        if (!r) return `not-found ${sel}`
        await clickAt(r.x, r.y)
        return `clicked ${sel}`
      }

      // 分区：[一级, 二级]
      const cats = Array.isArray(category) ? category : String(category || '生活/日常分享').split('/')
      await clickSelector('.el-cascader input.el-input__inner')
      await sleep(900)
      const hoverNode = async (text) => {
        const r = JSON.parse(
          await ev(`(() => { const els = [...document.querySelectorAll('.el-cascader-node')].filter(n => (n.innerText||'').trim().startsWith(${JSON.stringify(text)}) && n.getBoundingClientRect().width > 0); const el = els[0]; if (!el) return 'null'; const b = el.getBoundingClientRect(); return JSON.stringify({x:b.x+b.width/2,y:b.y+b.height/2}); })()`),
        )
        if (!r) return `not-found ${text}`
        for (const type of ['mouseMoved', 'mouseMoved']) await send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'none' }, sessionId)
        return `hover ${text}`
      }
      const clickArea = async (text) => {
        const r = JSON.parse(
          await ev(`(() => { const els = [...document.querySelectorAll('.el-cascader-node')].filter(n => (n.innerText||'').trim().startsWith(${JSON.stringify(text)}) && n.getBoundingClientRect().width > 0); const el = els[els.length-1]; if (!el) return 'null'; const b = el.getBoundingClientRect(); return JSON.stringify({x:b.x+b.width/2,y:b.y+b.height/2}); })()`),
        )
        if (!r) return `not-found ${text}`
        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: 1 }, sessionId)
        return `clicked ${text}`
      }
      const stage = []
      stage.push(await hoverNode(cats[0]))
      await sleep(900)
      stage.push(await clickArea(cats[1] || cats[0]))
      await sleep(900)

      await clickSelector('input.ivu-input')
      await sleep(600)
      await send('Input.insertText', { text: title }, sessionId)
      await sleep(500)
      await clickSelector('.ql-editor')
      await sleep(600)
      await send('Input.insertText', { text: body }, sessionId)
      await sleep(1500)
      if (desc) {
        await clickSelector('textarea.ivu-input')
        await sleep(600)
        await send('Input.insertText', { text: desc }, sessionId)
        await sleep(800)
      }

      const formRaw = await ev(
        `JSON.stringify({title:document.querySelector('input.ivu-input')?.value, bodyLen:document.querySelector('.ql-editor')?.innerText.length, desc:document.querySelector('textarea.ivu-input')?.value, channel:document.querySelector('.el-cascader input.el-input__inner')?.value, pageText:(document.body.innerText||'').slice(0,4000)})`,
      )
      let formObj = {}
      try {
        formObj = JSON.parse(formRaw || '{}')
      } catch {
        formObj = {}
      }
      const form = JSON.stringify({
        title: formObj.title,
        bodyLen: formObj.bodyLen,
        desc: formObj.desc,
        channel: formObj.channel,
      })
      mkdirSync(shotDir(), { recursive: true })
      const filled = join(shotDir(), `article-filled-${Date.now()}.png`)
      writeFileSync(filled, Buffer.from((await send('Page.captureScreenshot', { format: 'png' }, sessionId)).data, 'base64'))

      // ── 发布前自检：填进去的东西和要填的对不上，就不点了 ──
      // 以前是「填完直接点发布」，填漏了也照发，发出去才发现不对
      const problems = []
      const wantTitle = String(title || '').trim()
      const gotTitle = String(formObj.title || '').trim()
      if (gotTitle !== wantTitle) {
        problems.push(`标题对不上：页面上是「${gotTitle}」，要填「${wantTitle}」`)
      }
      if (wantTitle.length > 50) problems.push(`标题 ${wantTitle.length} 字，A 站上限 50 字`)
      const wantBodyLen = String(body || '').replace(/\s/g, '').length
      const gotBodyLen = Number(formObj.bodyLen || 0)
      // 编辑器会把换行算进 innerText，所以只要求「不空」且「别少太多」
      if (gotBodyLen < 10) problems.push(`正文几乎是空的（编辑器里只有 ${gotBodyLen} 字）`)
      else if (wantBodyLen > 100 && gotBodyLen < wantBodyLen * 0.5) {
        problems.push(`正文灌进去不完整：要 ${wantBodyLen} 字，编辑器里只有 ${gotBodyLen}`)
      }
      if (desc && String(formObj.desc || '').trim() !== String(desc).trim()) {
        problems.push(`简介对不上：页面上是「${String(formObj.desc || '').slice(0, 20)}」`)
      }
      if (!String(formObj.channel || '').trim()) problems.push('分区没选上')
      const pageText = String(formObj.pageText || '')
      for (const kw of ['请输入标题', '请输入内容', '请选择分类', '标题不能为空', '内容不能为空', '超出字数']) {
        if (pageText.includes(kw)) problems.push(`页面报错：${kw}`)
      }

      let url = ''
      let acid = ''
      let note = '只填了表，没有点发布'
      if (publish && problems.length > 0) {
        // 自检没过：宁可这次不发，也别发出去一篇残的
        note = `自检没过，没点发布：${problems.join('；')}`
      } else if (publish) {
        let ok = false
        for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
          const r = await ev(`(() => {
            const btns = [...document.querySelectorAll('button')].filter(b => ((b.innerText||'').trim() === '发布' || (b.className||'').includes('article-post-confirm')))
            const b = btns[btns.length - 1]
            if (!b) return 'no-btn'
            b.scrollIntoView({block:'center'})
            b.click()
            return 'clicked:' + (b.innerText||'').trim()
          })()`)
          stage.push(`publish#${attempt}:${r}`)
          await sleep(3500)
          url = (await ev('location.href')) || ''
          if (url.includes('acid=')) {
            ok = true
            break
          }
        }
        // 原创声明弹窗
        const modal = await ev(`(() => {
          const ms = [...document.querySelectorAll('.ivu-modal,.el-dialog')].filter(n => n.offsetParent)
          const m = ms.find(n => (n.innerText||'').includes('原创规则'))
          if (!m) return 'no-modal'
          const b = [...m.querySelectorAll('button')].find(x => (x.innerText||'').trim() === '确定')
          if (!b) return 'no-confirm'
          b.click()
          return 'confirmed'
        })()`)
        stage.push(`origin-modal:${modal}`)
        await sleep(6000)
        url = (await ev('location.href')) || ''
        const m = url.match(/acid=(\d+)/)
        if (m) acid = m[1]
        if (!acid) note = '没拿到 acid，可能卡在人机验证（看截图）'
      }

      const after = join(shotDir(), `article-after-${Date.now()}.png`)
      writeFileSync(after, Buffer.from((await send('Page.captureScreenshot', { format: 'png' }, sessionId)).data, 'base64'))

      const api = []
      for (const p of posts) {
        try {
          const body = (await send('Network.getResponseBody', { requestId: p.requestId }, sessionId)).body?.slice(0, 300)
          api.push({ url: p.url, body })
        } catch {
          api.push({ url: p.url, body: null })
        }
      }

      return { filled, after, form, stage, url, acid, note, api, problems }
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

  /** 改已发布文章：编辑页 → 清空 Quill → 填新内容 → 重新送审 */
  async function updateArticle({ acid, title, body, desc, category, submit = true }) {
    const ck = cookiePathFor('self')
    const rawCookie = (await import('node:fs')).readFileSync(ck, 'utf8').trim()
    const cookies = rawCookie
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((pair) => {
        const i = pair.indexOf('=')
        return { name: pair.slice(0, i), value: pair.slice(i + 1), domain: '.acfun.cn', path: '/' }
      })
    const { ws, send } = await connect()
    let browserContextId
    let targetId
    try {
      ;({ browserContextId } = await send('Target.createBrowserContext', { disposeOnDetach: false }))
      await send('Storage.setCookies', { cookies, browserContextId })
      ;({ targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId }))
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
      await send('Page.enable', {}, sessionId)
      await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 2200, deviceScaleFactor: 1, mobile: false }, sessionId)
      await send('Page.navigate', { url: `https://member.acfun.cn/edit-article/${acid}` }, sessionId)
      await sleep(18000)
      const ev = async (expr) => {
        try {
          const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId)
          return r.result?.value ?? null
        } catch (e) {
          return `[eval-error] ${e.message}`
        }
      }
      const clickAt = async (x, y) => {
        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
          await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, sessionId)
        }
      }
      const stage = []
      if (title) {
        stage.push(
          await ev(`(() => {
            const el = [...document.querySelectorAll('input')].find(e => (e.placeholder || '').includes('好的标题'))
            if (!el) return 'no-title'
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
            setter.call(el, ${JSON.stringify(title)})
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
            return 'title-ok'
          })()`),
        )
      }
      if (body) {
        stage.push(
          await ev(`(() => {
            const ed = document.querySelector('.ql-editor')
            if (!ed) return 'no-editor'
            ed.innerHTML = '<p><br></p>'
            return 'cleared'
          })()`),
        )
        await sleep(600)
        const rect = JSON.parse(
          await ev(`(() => { const el=document.querySelector('.ql-editor'); if(!el) return 'null'; el.scrollIntoView({block:'center'}); const r=el.getBoundingClientRect(); return JSON.stringify({x:r.x+r.width/2,y:r.y+r.height/2}) })()`),
        )
        if (rect) {
          await clickAt(rect.x, rect.y)
          await sleep(500)
          await send('Input.insertText', { text: body }, sessionId)
          await sleep(1500)
          stage.push('body-ok')
        }
      }
      if (desc) {
        stage.push(
          await ev(`(() => {
            const el = document.querySelector('textarea.ivu-input')
            if (!el) return 'no-desc'
            const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
            setter.call(el, ${JSON.stringify(desc)})
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
            return 'desc-ok'
          })()`),
        )
      }
      const shot = (await import('node:fs')).writeFileSync
      mkdirSync(shotDir(), { recursive: true })
      const f1 = join(shotDir(), `article-edit-${Date.now()}.png`)
      shot(f1, Buffer.from((await send('Page.captureScreenshot', { format: 'png' }, sessionId)).data, 'base64'))
      if (submit) {
        const clicked = await ev(`(() => {
          const b = [...document.querySelectorAll('button')].find(x => (x.innerText || '').includes('重新送审') || (x.className || '').includes('article-post-confirm'))
          if (!b) return 'no-btn'
          b.scrollIntoView({ block: 'center' })
          b.click()
          return 'clicked:' + (b.innerText || '').trim()
        })()`)
        stage.push(clicked)
        await sleep(6000)
        // 可能弹确认
        const confirm = await ev(`(() => {
          const ms = [...document.querySelectorAll('.ivu-modal,.el-dialog')].filter(n => n.offsetParent)
          for (const m of ms) {
            const b = [...m.querySelectorAll('button')].find(x => (x.innerText || '').trim() === '确定' || (x.innerText || '').trim() === '确认')
            if (b) { b.click(); return 'confirmed' }
          }
          return 'no-modal'
        })()`)
        stage.push(confirm)
        await sleep(5000)
      }
      const f2 = join(shotDir(), `article-edit-after-${Date.now()}.png`)
      shot(f2, Buffer.from((await send('Page.captureScreenshot', { format: 'png' }, sessionId)).data, 'base64'))
      const text = await ev(`(document.body.innerText||'').slice(0,300)`)
      return { stage, before: f1, after: f2, pageText: String(text || '') }
    } finally {
      try { if (targetId) await send('Target.closeTarget', { targetId }) } catch {}
      try { if (browserContextId) await send('Target.disposeBrowserContext', { browserContextId }) } catch {}
      try { ws.close() } catch {}
    }
  }

  /** 删稿件：稿件管理页 hover 行 → 删除稿件 → 确认（默认只找到按钮，不点确认） */
  async function deleteContribute({ acid, type = 'video', confirm = false }) {
    const ck = cookiePathFor('self')
    const rawCookie = (await import('node:fs')).readFileSync(ck, 'utf8').trim()
    const cookies = rawCookie
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((pair) => {
        const i = pair.indexOf('=')
        return { name: pair.slice(0, i), value: pair.slice(i + 1), domain: '.acfun.cn', path: '/' }
      })
    const { ws, send } = await connect()
    let browserContextId
    let targetId
    try {
      ;({ browserContextId } = await send('Target.createBrowserContext', { disposeOnDetach: false }))
      await send('Storage.setCookies', { cookies, browserContextId })
      ;({ targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId }))
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
      await send('Page.enable', {}, sessionId)
      await send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1200, deviceScaleFactor: 1, mobile: false }, sessionId)
      await send('Page.navigate', { url: 'https://member.acfun.cn/video-history' }, sessionId)
      await sleep(9000)
      const ev = async (expr) => {
        try {
          const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId)
          return r.result?.value ?? null
        } catch (e) {
          return `[eval-error] ${e.message}`
        }
      }
      const tab = type === 'article' ? '文章稿件' : '视频稿件'
      await ev(`(() => { const els=[...document.querySelectorAll('div,span,a,li')].filter(e=>(e.innerText||'').trim()===${JSON.stringify(tab)} && e.getBoundingClientRect().width>0); const el=els[els.length-1]; if (el) el.click(); return 'tab' })()`)
      await sleep(3000)
      const row = JSON.parse(
        await ev(`(() => {
          const el = [...document.querySelectorAll('div,li,tr')].find(e => {
            const t = e.innerText || ''
            return t.includes(${JSON.stringify('AC ' + acid)}) && e.getBoundingClientRect().width > 200 && e.getBoundingClientRect().height < 400
          })
          if (!el) return 'null'
          const r = el.getBoundingClientRect()
          return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 })
        })()`) || 'null',
      )
      if (!row) throw new Error(`稿件 ${acid} 没找到（${tab}）`)
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: row.x, y: row.y }, sessionId)
      await sleep(1500)
      const delRect = JSON.parse(
        await ev(`(() => {
          const els = [...document.querySelectorAll('button,a,span,div')].filter(e => (e.innerText||'').trim() === '删除稿件' && e.getBoundingClientRect().width > 0)
          const el = els[els.length-1]
          if (!el) return 'null'
          const r = el.getBoundingClientRect()
          return JSON.stringify({ x: r.x + r.width/2, y: r.y + r.height/2 })
        })()`) || 'null',
      )
      if (!delRect) throw new Error('hover 后没找到「删除稿件」按钮')
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: delRect.x, y: delRect.y }, sessionId)
      await sleep(300)
      for (const type_ of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type: type_, x: delRect.x, y: delRect.y, button: 'left', clickCount: 1 }, sessionId)
      }
      await sleep(2500)
      const modal = await ev(`(() => {
        const ms = [...document.querySelectorAll('div')].filter(n => n.offsetParent && /确认要删除|确认删除|删除这个稿件/.test(n.innerText || '') && n.getBoundingClientRect().width < 700)
        const m = ms[ms.length - 1]
        if (!m) return 'no-modal'
        return (m.innerText || '').replace(/\\s+/g, ' ').slice(0, 100)
      })()`)
      mkdirSync(shotDir(), { recursive: true })
      const shot = join(shotDir(), `delete-${acid}-${Date.now()}.png`)
      ;(await import('node:fs')).writeFileSync(shot, Buffer.from((await send('Page.captureScreenshot', { format: 'png' }, sessionId)).data, 'base64'))
      let confirmed = false
      if (confirm) {
        const clicked = await ev(`(() => {
          const ms = [...document.querySelectorAll('div')].filter(n => n.offsetParent && /确认要删除|确认删除|删除这个稿件/.test(n.innerText || '') && n.getBoundingClientRect().width < 700)
          const m = ms[ms.length - 1]
          if (!m) return 'no-modal'
          const b = [...m.querySelectorAll('button,span,a,div')].find(x => /^(确定|确认|删除)$/.test((x.innerText || '').trim()))
          if (!b) return 'no-confirm'
          b.click()
          return 'confirmed'
        })()`)
        confirmed = clicked === 'confirmed'
        await sleep(4000)
      }
      await sleep(500)
      const pageText = await ev(`(document.body.innerText||'').replace(/\s+/g,' ').slice(0,200)`)
      return { acid, tab, modal, confirmed, shot, pageText: String(pageText || '') }
    } finally {
      try { if (targetId) await send('Target.closeTarget', { targetId }) } catch {}
      try { if (browserContextId) await send('Target.disposeBrowserContext', { browserContextId }) } catch {}
      try { ws.close() } catch {}
    }
  }

  /** 网页投稿视频：CDP 拦截文件选择框上传视频，填表单，可选发布 */
  async function uploadVideo({ videoPath, coverPath, title, desc, category, tags, publish = false }) {
    if (!videoPath) throw new Error('投稿需要 videoPath')
    const ck = cookiePathFor('self')
    const rawCookie = (await import('node:fs')).readFileSync(ck, 'utf8').trim()
    const cookies = rawCookie
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((pair) => {
        const i = pair.indexOf('=')
        return { name: pair.slice(0, i), value: pair.slice(i + 1), domain: '.acfun.cn', path: '/' }
      })
    const { ws, send } = await connect()
    let browserContextId
    let targetId
    let chooserNode = null
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data)
      if (m.method === 'Page.fileChooserOpened' && m.params?.backendNodeId) chooserNode = m.params.backendNodeId
    })
    try {
      ;({ browserContextId } = await send('Target.createBrowserContext', { disposeOnDetach: false }))
      await send('Storage.setCookies', { cookies, browserContextId })
      ;({ targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId }))
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
      await send('Page.enable', {}, sessionId)
      await send('DOM.enable', {}, sessionId)
      await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 2200, deviceScaleFactor: 1, mobile: false }, sessionId)
      await send('Page.navigate', { url: 'https://member.acfun.cn/upload-video' }, sessionId)
      await sleep(10000)
      const ev = async (expr) => {
        try {
          const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId)
          return r.result?.value ?? null
        } catch (e) {
          return `[eval-error] ${e.message}`
        }
      }
      const stage = []
      // 直接对隐藏的 <input type=file> 塞文件，绕开「点击上传按钮 + 等 chooser 事件」两个坑。
      // 2026-11-29 实测：页面有 3 个 file input，第 2 个 accept 含 mp4 的才是视频；
      // 之前点「上传视频」按钮会命中屏幕外的外层容器（坐标 0,-80），永远收不到 chooser。
      const root = await send('DOM.getDocument', { depth: -1, pierce: true }, sessionId)
      const q = await send('DOM.querySelectorAll', { nodeId: root.root.nodeId, selector: 'input[type=file]' }, sessionId)
      let videoNodeId = null
      for (const nid of q.nodeIds || []) {
        const attrs = await send('DOM.getAttributes', { nodeId: nid }, sessionId)
        const arr = attrs.attributes || []
        const accept = arr[arr.indexOf('accept') + 1] || ''
        if (/mp4|wmv|avi|mvb|rmvb|flv|3gp|mov|mkv|vob/i.test(accept)) {
          videoNodeId = nid
          break
        }
      }
      if (videoNodeId == null) throw new Error('没找到视频 file input（accept 含 mp4 的那个）')
      await send('DOM.setFileInputFiles', { files: [videoPath], nodeId: videoNodeId }, sessionId)
      stage.push('file-set')
      // 等上传出现进度/文件信息（大文件要很久：4GB 可能十几分钟；原来 24×5s=2分钟不够）
      for (let i = 0; i < 480; i++) {
        await sleep(5000)
        const t = await ev(`(document.body.innerText||'')`)
        if (/上传成功|上传完成|转码中|视频信息/.test(String(t))) break
      }
      // 填标题
      const filled = await ev(`(() => {
        const ta = [...document.querySelectorAll('textarea')].find(x => (x.placeholder || '').includes('好的标题'))
        const setVal = (el, v) => {
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
          const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
          setter.call(el, v)
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
        }
        if (!ta) return 'no-title'
        setVal(ta, ${JSON.stringify(String(title || ''))})
        const descEl = [...document.querySelectorAll('textarea')].find(x => (x.placeholder || '').includes('辛苦UP主'))
        if (descEl && ${JSON.stringify(String(desc || ''))}) setVal(descEl, ${JSON.stringify(String(desc || ''))})
        return 'form-filled'
      })()`)
      stage.push(filled)

      // 选类型（原创/转载 radio）：带 * 必填，默认两个都没选，这就是点发布没反应的真因
      // 2026-11-29 实测：两个 .ivu-radio-wrapper 都 unchecked
      stage.push(await ev(`(() => {
        const labels = [...document.querySelectorAll('.ivu-radio-wrapper')].filter(l => (l.innerText || '').trim() === '原创')
        if (!labels.length) return 'no-type-radio'
        labels[0].click()
        return 'type-selected:原创'
      })()`))
      await sleep(500)

      // 选分区：视频投稿的分区也是 el-cascader（.video-channel-area），一级 + 二级。
      // 2026-11-29 实测：一级有 动画/音乐/游戏/生活/…，二级「生活」下是「美食」等。
      // 之前发布失败就是因为没选分区。
      const cats = Array.isArray(category) ? category : String(category || '生活/美食').split('/')
      const clickAt = async (x, y) => {
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sessionId)
        await sleep(120)
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sessionId)
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sessionId)
      }
      const chInput = JSON.parse(await ev(`(() => { const el=document.querySelector('.video-channel-area input'); if(!el) return 'null'; el.scrollIntoView({block:'center'}); const b=el.getBoundingClientRect(); return JSON.stringify({x:b.x+b.width/2,y:b.y+b.height/2}) })()`) || 'null')
      if (!chInput) {
        stage.push('no-channel-input')
      } else {
        await clickAt(chInput.x, chInput.y)
        await sleep(1500)
        const lv1 = JSON.parse(await ev(`(() => { const n=[...document.querySelectorAll('.el-cascader-node')].find(n=>(n.innerText||'').trim().startsWith(${JSON.stringify(cats[0])})); if(!n) return 'null'; const b=n.getBoundingClientRect(); return JSON.stringify({x:b.x+b.width/2,y:b.y+b.height/2}) })()`) || 'null')
        if (!lv1) {
          stage.push('no-lv1:' + cats[0])
        } else {
          await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: lv1.x, y: lv1.y, button: 'none' }, sessionId)
          await sleep(1300)
          const lv2 = JSON.parse(await ev(`(() => { const ns=[...document.querySelectorAll('.el-cascader-node')].filter(n=>(n.innerText||'').trim().startsWith(${JSON.stringify(cats[1] || cats[0])})); const n=ns[ns.length-1]; if(!n) return 'null'; const b=n.getBoundingClientRect(); return JSON.stringify({x:b.x+b.width/2,y:b.y+b.height/2}) })()`) || 'null')
          if (!lv2) {
            stage.push('no-lv2:' + (cats[1] || cats[0]))
          } else {
            await clickAt(lv2.x, lv2.y)
            await sleep(800)
            stage.push('channel-selected:' + cats.join('/'))
          }
        }
      }

      // 选封面：等视频抽帧完成（「封面抽取中」消失），点第一张截图。
      // 2026-11-29 实测：截图 class 是 video-cover-img-horizontal，src 是 tx-video.acfun.cn/mediacloud；
      // 之前错在点了 .video-cover-water-item（那是水印，不是截图），而且点太早（截图还在抽取中）
      let coverReady = false
      for (let i = 0; i < 30; i++) {
        const t = await ev(`(document.body.innerText || '')`)
        if (/封面/.test(t) && !/封面抽取中/.test(t)) { coverReady = true; break }
        await sleep(3000)
      }
      stage.push(coverReady ? 'cover-ready' : 'cover-still-extracting')
      await sleep(1000)
      stage.push(await ev(`(() => {
        const items = [...document.querySelectorAll('[class*=video-cover-img]')]
        if (!items.length) return 'no-cover-img'
        items[0].click()
        return 'cover-selected'
      })()`))
      await sleep(1500)
      // 选截图后会弹「上传封面图片 640×400 拖动剪裁…确定」，要点确定才算选上
      // 2026-11-29 抓包发现：漏了这步，点发布永远不发 submit
      stage.push(await ev(`(() => {
        const modal = [...document.querySelectorAll('.ivu-modal,.el-dialog,.el-message-box')].filter(n => n.offsetParent).find(n => /封面|剪裁/.test(n.innerText || ''))
        if (!modal) return 'no-cover-modal'
        const btn = [...modal.querySelectorAll('button')].find(b => (b.innerText || '').trim() === '确定')
        if (!btn) return 'no-confirm-btn'
        btn.click()
        return 'cover-confirmed'
      })()`))
      await sleep(1000)
      // 封面图上传/生效要几秒：等 videoValidate.coverUrl 有值再点发布，不然会弹「请先上传封面」白点
      let coverOk = false
      for (let i = 0; i < 60; i++) {
        try {
          const cu = await ev(`(() => { const els=[...document.querySelectorAll('*')].filter(e=>e.__vue__); for (const e of els) { const c=e.__vue__; if (c.$data && c.$data.videoValidate) return c.$data.videoValidate.coverUrl || '' } return '' })()`)
          if (cu) { coverOk = true; break }
        } catch {}
        await sleep(500)
      }
      stage.push(coverOk ? 'cover-url-ready' : 'cover-url-missing')

      mkdirSync(shotDir(), { recursive: true })
      const shot = join(shotDir(), `video-upload-${Date.now()}.png`)
      ;(await import('node:fs')).writeFileSync(shot, Buffer.from((await send('Page.captureScreenshot', { format: 'png' }, sessionId)).data, 'base64'))
      let published = false
      if (publish) {
        const clicked = await ev(`(() => {
          const b = [...document.querySelectorAll('button')].find(x => /发布|投稿/.test((x.innerText || '').trim()) && x.getBoundingClientRect().width > 0)
          if (!b) return 'no-btn'
          b.scrollIntoView({ block: 'center' })
          b.click()
          return 'clicked:' + (b.innerText || '').trim()
        })()`)
        stage.push(clicked)
        // 等页面出现「提交成功」才算真发出去了（大视频封面生效慢，以前只 sleep 6 秒会假成功）
        let successSeen = false
        const seenToasts = []
        for (let i = 0; i < 80; i++) {
          await sleep(300)
          try {
            const r = JSON.parse(String(await ev(`(() => {
              const t = document.body.innerText || ''
              const ok = /提交成功|发布成功|投稿成功/.test(t)
              const sel = '.ivu-message,.el-message,.ivu-notice,.ivu-notification,.ivu-message-notice,.ivu-form-item-error-tip,.el-form-item__error'
              const ms = [...document.querySelectorAll(sel)].filter(n => n.offsetParent !== null).map(n => (n.innerText || '').trim().replace(/\s+/g, ' ')).filter(Boolean)
              return JSON.stringify({ ok, ms: ms.join(' | ').slice(0, 180) })
            })()`)))
            if (r.ok) { successSeen = true; break }
            if (r.ms && !seenToasts.includes(r.ms)) seenToasts.push(r.ms)
          } catch {}
        }
        if (successSeen) stage.push('success-page')
        else if (seenToasts.length) stage.push('toast:' + seenToasts.join(' ## ').slice(0, 200))
        published = successSeen
      }
      const after = join(shotDir(), `video-upload-after-${Date.now()}.png`)
      ;(await import('node:fs')).writeFileSync(after, Buffer.from((await send('Page.captureScreenshot', { format: 'png' }, sessionId)).data, 'base64'))
      return { stage, shot, after, published }
    } finally {
      try { if (targetId) await send('Target.closeTarget', { targetId }) } catch {}
      try { if (browserContextId) await send('Target.disposeBrowserContext', { browserContextId }) } catch {}
      try { ws.close() } catch {}
    }
  }

  return { fillAndPost, updateArticle, deleteContribute, uploadVideo, CATEGORY_IDS }
}
