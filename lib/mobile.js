// 手机端（adb）操作层：拉起 App、签到、任务中心、挂番剧、发动态、截图。
//
// 坐标按 MIX 3 的 1080x2340 实测写死，运行时用 wm size 换算，
// 换手机要重新量坐标（见 README）。

import { execFile } from 'node:child_process'
import { mkdirSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './settings.js'

const BASE_W = 1080
const BASE_H = 2340
const PKG = 'tv.acfundanmaku.video'
const IME = 'com.android.adbkeyboard/.AdbIME'

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

export function createMobile(getSettings) {
  const settings = () => (typeof getSettings === 'function' ? getSettings() : getSettings)
  const mobileCfg = () => settings().mobile || {}
  const serial = () => mobileCfg().deviceSerial || ''
  const shotDir = () => mobileCfg().shotDir || join(DATA_DIR, 'shots')
  const coords = () => mobileCfg().coords || {}
  let size = null
  let keepAwakeTimer = null
  let keepAwakeUntil = 0

  function adb(args, timeout = 25_000) {
    return new Promise((resolve, reject) => {
      if (!serial()) {
        reject(new Error('没配手机设备序列号。用 acfun_config 设置 mobile.deviceSerial，或跳过手机相关功能'))
        return
      }
      execFile('adb', ['-s', serial(), ...args], { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) reject(new Error(`adb ${args.join(' ')} 失败：${(stderr || err.message || '').trim().slice(0, 200)}`))
        else resolve(stdout)
      })
    })
  }

  function adbBuffer(args, timeout = 40_000) {
    return new Promise((resolve, reject) => {
      execFile(
        'adb',
        ['-s', serial(), ...args],
        { encoding: 'buffer', timeout, maxBuffer: 32 * 1024 * 1024 },
        (err, stdout) => {
          if (err) reject(new Error(`adb ${args.join(' ')} 失败：${err.message}`))
          else resolve(stdout)
        },
      )
    })
  }

  function rawAdb(args, timeout = 20_000) {
    return new Promise((resolve, reject) => {
      execFile('adb', args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) reject(new Error(`adb ${args.join(' ')} 失败：${(stderr || err.message || '').trim().slice(0, 200)}`))
        else resolve(stdout)
      })
    })
  }

  /** 连接手机：usb = 找已插线的；wifi = 先 adb connect 地址，再找。返回设备信息。 */
  async function connectPhone({ mode = 'usb', address } = {}) {
    if (mode === 'wifi') {
      if (!address) throw new Error('无线连接需要填 地址:端口（例如 192.168.1.5:5555）')
      try {
        await rawAdb(['connect', String(address)])
      } catch (error) {
        throw new Error(`无线连接失败：${error.message}`)
      }
      await sleep(1500)
    }
    const out = await rawAdb(['devices'])
    const serial = out
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.endsWith('\tdevice'))
      ?.split('\t')[0]
    if (!serial) {
      throw new Error('没找到在线设备。USB：插线并打开调试；无线：确认同一网络、填对 地址:端口。')
    }
    const q = async (args) => (await rawAdb(['-s', serial, ...args])).trim()
    let model = ''
    let size = ''
    let battery = -1
    let focus = ''
    try {
      model = await q(['shell', 'getprop', 'ro.product.model'])
    } catch {}
    try {
      const wm = await q(['shell', 'wm', 'size'])
      size = (wm.match(/\d+x\d+/) || [''])[0]
    } catch {}
    try {
      const b = await q(['shell', 'dumpsys', 'battery'])
      battery = Number((b.match(/level:\s*(\d+)/) || [])[1] || -1)
    } catch {}
    try {
      const f = await q(['shell', 'dumpsys', 'window'])
      focus = (f.match(/mCurrentFocus=Window\{[^ ]* [^ ]* ([^}]*)\}/) || [])[1] || ''
    } catch {}
    return { serial, model, size, battery, focus }
  }

  async function devSize() {
    if (size) return size
    // 优先拿截图尺寸：点击坐标和截图是同一个像素空间
    try {
      const buf = await adbBuffer(['exec-out', 'screencap', '-p'], 15_000)
      const w = buf.readUInt32BE(16)
      const h = buf.readUInt32BE(20)
      if (w > 0 && h > 0) size = { w, h }
    } catch {
      // 截图失败就退回 wm size
    }
    if (!size) {
      const out = await adb(['shell', 'wm', 'size'])
      const m = out.match(/(\d+)x(\d+)/)
      size = m ? { w: Number(m[1]), h: Number(m[2]) } : { w: BASE_W, h: BASE_H }
    }
    return size
  }

  /** 配置坐标是比例；兼容老配置里的像素值（>1 就按 1080x2340 除） */
  function toRatio(pair) {
    const [x, y] = pair
    return [Number(x) > 1 ? Number(x) / BASE_W : Number(x), Number(y) > 1 ? Number(y) / BASE_H : Number(y)]
  }

  // 坐标一律按 1080x2340 基准写，运行时按 wm size 换算
  async function tap(target) {
    const pair = Array.isArray(target) ? target : coords()[target]
    if (!Array.isArray(pair) || pair.length !== 2) {
      throw new Error(Array.isArray(target) ? '点击坐标必须是 [x, y]' : `配置里没有坐标 mobile.coords.${target}`)
    }
    const s = await devSize()
    const [rx, ry] = toRatio(pair)
    const x = Math.round(rx * s.w)
    const y = Math.round(ry * s.h)
    await adb(['shell', 'input', 'tap', String(x), String(y)])
  }

  async function key(code) {
    await adb(['shell', 'input', 'keyevent', String(code)])
  }

  // 息屏（KEYCODE_SLEEP = 223）；手机不用的时候别一直亮着
  async function screenOff() {
    try { await adb(['shell', 'input', 'keyevent', '223']) } catch {}
  }

  async function focus() {
    try {
      const out = await adb(['shell', 'dumpsys', 'window'])
      const m = out.match(/mCurrentFocus=Window\{[^ ]* [^ ]* ([^}]*)\}/)
      return m ? m[1] : ''
    } catch {
      return ''
    }
  }

  async function battery() {
    try {
      const out = await adb(['shell', 'dumpsys', 'battery'])
      const level = Number((out.match(/level:\s*(\d+)/) || [])[1] || -1)
      const status = Number((out.match(/status:\s*(\d+)/) || [])[1] || -1)
      return { level, charging: status === 2 || status === 5 }
    } catch {
      return { level: -1, charging: false }
    }
  }

  async function online() {
    if (!serial()) return false
    try {
      const out = await adb(['devices'])
      return out.includes(serial()) && !out.includes(`${serial()}\toffline`)
    } catch {
      return false
    }
  }

  async function shot(tag = 'shot') {
    mkdirSync(shotDir(), { recursive: true })
    const file = join(shotDir(), `${tag}-${Date.now()}.png`)
    const buf = await adbBuffer(['exec-out', 'screencap', '-p'])
    writeFileSync(file, buf)
    try {
      const files = readdirSync(shotDir()).filter((f) => f.startsWith(tag + '-') && f.endsWith('.png')).sort()
      for (const f of files.slice(0, Math.max(0, files.length - 30))) {
        try { unlinkSync(join(shotDir(), f)) } catch {}
      }
    } catch {}
    return file
  }

  /** 读当前界面的无障碍节点（任务中心这类页面能读到文字）。 */
  async function dumpNodes() {
    await adb(['shell', 'uiautomator', 'dump', '/sdcard/dsh-acfun.xml'])
    const raw = await adb(['exec-out', 'cat', '/sdcard/dsh-acfun.xml'])
    const nodes = []
    for (const m of String(raw).matchAll(/<node[^>]*>/g)) {
      const tag = m[0]
      const text = ((tag.match(/text="([^"]*)"/) || [])[1] || '').trim()
      const desc = ((tag.match(/content-desc="([^"]*)"/) || [])[1] || '').trim()
      const bounds = tag.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)
      if (!bounds) continue
      const [x1, y1, x2, y2] = bounds.slice(1).map(Number)
      nodes.push({
        text: text || desc,
        x: Math.round((x1 + x2) / 2),
        y: Math.round((y1 + y2) / 2),
        clickable: /clickable="true"/.test(tag),
      })
    }
    return nodes
  }

  /** 把节点按行聚合：同一行（y 相差 40px 内）的文本和按钮算一条任务。 */
  async function taskRows() {
    const nodes = await dumpNodes()
    const rows = []
    for (const node of nodes.filter((n) => n.text).sort((a, b) => a.y - b.y)) {
      let row = rows.find((r) => Math.abs(r.y - node.y) < 40)
      if (!row) {
        row = { y: node.y, texts: [], actions: [] }
        rows.push(row)
      }
      row.texts.push(node.text)
      if (node.clickable) row.actions.push({ text: node.text, x: node.x, y: node.y })
    }
    const sorted = rows
      .sort((a, b) => a.y - b.y)
      .map((r) => {
        const action = r.actions.find((a) => /去完成|已领取|领取|去邀请|已签到/.test(a.text)) || {}
        return {
          y: r.y,
          text: r.texts.join(' '),
          action: action.text || '',
          actionX: action.x || 0,
          actionY: action.y || 0,
        }
      })
    // 标题下面那一行是进度/奖励说明，并回上一条任务
    const compact = []
    for (const row of sorted) {
      const last = compact[compact.length - 1]
      const detail = !row.action && /完成|香蕉|解锁券|每成功/.test(row.text)
      if (last && detail && row.y - last.y < 140) {
        last.text += ' ｜ ' + row.text
        continue
      }
      compact.push(row)
    }
    return compact.map(({ y, ...rest }) => rest)
  }

  async function tasksDetail() {
    await openMine()
    await tap('taskCenter')
    await sleep(2800)
    const file = await shot('tasks')
    // uiautomator 有时会抓到下面那层旧页面（排行榜之类），没读到任务就重试
    let tasks = []
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        tasks = await taskRows()
      } catch {
        tasks = []
      }
      if (tasks.some((t) => /去完成|已领取|领取|已签到/.test(t.action))) break
      await sleep(1400)
    }
    return { shot: file, tasks }
  }

  /** 回任务中心把「领取」按钮点一遍。 */
  async function claimAll() {
    const data = await tasksDetail()
    const claimable = data.tasks.filter((t) => t.action === '领取')
    for (const t of claimable) {
      if (!t.actionX || !t.actionY) continue
      await adb(['shell', 'input', 'tap', String(t.actionX), String(t.actionY)])
      await sleep(1200)
    }
    const after = await tasksDetail()
    return { shot: after.shot, claimed: claimable.length, tasks: after.tasks }
  }

  async function launch() {
    await adb(['shell', 'monkey', '-p', PKG, '-c', 'android.intent.category.LAUNCHER', '1'])
    await sleep(3500)
  }

  async function ensureHome() {
    let f = await focus()
    // 息屏/AOD/锁屏时先点亮并上滑解锁，不然点哪儿都没用（2026-12-22 实测 AOD 下 watchLive 点不进直播间）
    if (!String(f).includes(PKG)) {
      try {
        await key(224)
        await sleep(900)
        const sz = await devSize()
        await adb(['shell', 'input', 'swipe', String(Math.round(sz.w / 2)), String(Math.round(sz.h * 0.78)), String(Math.round(sz.w / 2)), String(Math.round(sz.h * 0.3)), '300'])
        await sleep(1200)
      } catch {}
      f = await focus()
    }
    if (!f.includes('MainActivity')) {
      // 显式拉起主 Activity：monkey 只会把 intent 发给 top-most，播视频时回不去
      await adb(['shell', 'am', 'start', '-n', `${PKG}/tv.acfun.core.module.main.MainActivity`])
      // 2026-11-29 实测：am start 是延迟生效的（单例 Activity，intent 递给 top-most 后 3 秒才切过来）
      // 原来只等 2.5 秒，经常还没切完就往下走，导致 openMine 点空
      for (let i = 0; i < 6; i++) {
        await sleep(1200)
        f = await focus()
        if (f.includes('MainActivity')) break
      }
      if (!f.includes('MainActivity')) {
        await key(4)
        await sleep(1500)
        f = await focus()
        if (!f.includes('MainActivity')) await launch()
      }
    }
    await sleep(500)
    await tap('tabVideo')
    await sleep(1200)
  }

  async function openMine() {
    await ensureHome()
    await tap('tabMine')
    await sleep(2500)
  }

  async function status() {
    const [isOnline, f, b] = await Promise.all([online(), focus(), battery()])
    return {
      online: isOnline,
      serial: serial(),
      focus: f,
      appForeground: f.includes(PKG),
      batteryLevel: b.level,
      charging: b.charging,
      keepAwakeRemainingSec: Math.max(0, Math.round((keepAwakeUntil - Date.now()) / 1000)),
    }
  }

  async function mine() {
    await openMine()
    const file = await shot('mine')
    return { shot: file }
  }

  async function messages(tab) {
    await openMine()
    await tap('messagesIcon')
    await sleep(3000)
    const tabKey = { comment: 'messageTabComment', like: 'messageTabLike', at: 'messageTabAt', gift: 'messageTabGift' }[tab]
    if (tabKey) {
      await tap(tabKey)
      await sleep(2600)
    }
    const file = await shot(tab ? `messages-${tab}` : 'messages')
    return { shot: file }
  }

  /** 打开消息中心，点第 index 个私信会话（0 = 列表第一条） */
  async function openDm(index = 0) {
    await openMine()
    await tap('messagesIcon')
    await sleep(3000)
    const cfg = mobileCfg().dmList || { x: 0.2176, firstY: 0.4231, rowHeight: 0.0688 }
    const firstY = Number(cfg.firstY) > 1 ? Number(cfg.firstY) / BASE_H : Number(cfg.firstY)
    const rowHeight = Number(cfg.rowHeight) > 1 ? Number(cfg.rowHeight) / BASE_H : Number(cfg.rowHeight)
    const y = firstY + Math.max(0, Math.floor(index)) * rowHeight
    await tap([Number(cfg.x), y])
    await sleep(3500)
    const file = await shot('dm')
    return { shot: file, index }
  }

  async function fans() {
    await openMine()
    await tap('fansCount')
    await sleep(3000)
    const file = await shot('fans')
    return { shot: file }
  }

  async function signIn() {
    await openMine()
    await tap('signInButton')
    await sleep(2200)
    const file = await shot('signin')
    // 签到后会弹「AC 运势」卡片，按返回关掉，别挡后面的操作
    await key(4)
    await sleep(900)
    return { shot: file }
  }

  async function tasks() {
    return tasksDetail()
  }

  /** 读任务中心今天的「看视频」任务：是「看N个视频」还是「看视频M分钟」 */
  async function readVideoTask() {
    try {
      const rows = await taskRows()
      for (const r of rows) {
        const t = String(r.text || '')
        if (!/看视频|个视频/.test(t)) continue
        const mc = t.match(/看\s*(\d+)\s*个视频/)
        const mm = t.match(/看视频\s*(\d+)\s*分钟/) || t.match(/(\d+)\s*分钟/)
        return {
          text: t,
          mode: mc ? 'count' : 'minutes',
          count: mc ? Number(mc[1]) : 0,
          minutes: mm ? Number(mm[1]) : 0,
          actionX: Number(r.actionX) || 0,
          actionY: Number(r.actionY) || 0,
        }
      }
    } catch {}
    return { text: '', mode: 'minutes', count: 0, minutes: 0, actionX: 0, actionY: 0 }
  }

  /** 看 N 个视频模式：在列表页挨个点不同的视频，各看一会儿（60 秒），再返回 */
  async function watchVideosCount(count = 3) {
    const need = Math.max(1, Number(count) || 3)
    const done = []
    const tried = new Set()
    let attempts = 0
    while (done.length < need && attempts < need * 3) {
      attempts++
      let nodes = []
      try { nodes = await dumpNodes() } catch {}
      const cands = nodes
        .filter((n) => n.y > 300 && n.y < 2000 && n.x > 0 && n.text && n.text.length >= 5 && !tried.has(n.text) && !n.clickable && !/^\d+$/.test(n.text) && !/搜索|排行|关注|推荐|直播|动态|首页|我的|播放|评论|弹幕|换一换/.test(n.text))
        .sort((a, b) => a.y - b.y)
      const hit = cands[0]
      if (!hit) {
        try { await adb(['shell', 'input', 'swipe', '540', '1700', '540', '700', '350']) } catch {}
        await sleep(1500)
        continue
      }
      tried.add(hit.text)
      await adb(['shell', 'input', 'tap', String(Math.round(hit.x)), String(Math.round(hit.y))])
      await sleep(6000)
      let f = ''
      try { f = await focus() } catch {}
      if (!/VideoDetail|videodetail/i.test(f)) {
        try { await key(4); await sleep(1500) } catch {}
        continue
      }
      // 每个视频看 60 秒（只发 KEYCODE_WAKEUP，不点画面）
      for (let t = 0; t < 60; t += 10) {
        await sleep(10000)
        try { await key(224) } catch {}
      }
      done.push(hit.text)
      if (done.length < need) {
        try { await key(4); await sleep(2500) } catch {}
      }
    }
    try { await key(4); await sleep(1500) } catch {}
    try {
      let f = await focus()
      if (!f.includes('MainActivity')) await ensureHome()
      await screenOff()
    } catch {}
    const file = await shot('watch-count-done')
    return { shot: file, mode: 'count', count: need, played: done.length, videos: done, remainingSec: 0 }
  }

  async function watch(minutes = 20) {
    await openMine()
    await tap('taskCenter')
    await sleep(2600)
    // 每日看视频任务是随机的：「看3个视频」或「看视频25分钟」。先把任务行滚到屏幕上、拿到「去完成」按钮
    const reVideoTask = /看\s*\d+\s*个视频|看视频\s*\d+\s*分钟/
    let hit = null
    let btn = null
    for (let i = 0; i < 6 && !hit; i++) {
      let nodes = []
      try { nodes = await dumpNodes() } catch {}
      const h = nodes.find((n) => n.text && reVideoTask.test(n.text) && n.x > 0 && n.y > 0)
      if (h) {
        const b = nodes
          .filter((n) => Math.abs(n.y - h.y) <= 80 && /去完成|已领取|领取/.test(n.text) && n.x > 0 && n.y > 0)
          .sort((a, b2) => b2.x - a.x)[0]
        if (b) { hit = h; btn = b }
      }
      if (!hit) {
        await adb(['shell', 'input', 'swipe', '540', '1700', '540', '700', '350'])
        await sleep(1200)
      }
    }
    const taskText = hit ? hit.text : ''
    const mc = taskText.match(/看\s*(\d+)\s*个视频/)
    const mm = taskText.match(/看视频\s*(\d+)\s*分钟/) || taskText.match(/(\d+)\s*分钟/)
    const mode = mc ? 'count' : 'minutes'
    const count = mc ? Number(mc[1]) : 0
    let needMinutes = minutes
    if (mode === 'minutes' && mm) needMinutes = Number(mm[1]) + 3
    try {
      if (btn) {
        await adb(['shell', 'input', 'tap', String(Math.round(btn.x)), String(Math.round(btn.y))])
      } else {
        try { await tapTaskComplete('看视频') } catch { await tap('taskWatchVideo') }
      }
    } catch {
      await tap('taskWatchVideo')
    }
    await sleep(3500)
    if (mode === 'count') {
      return await watchVideosCount(count || 3)
    }
    await tap('rankFirst')
    await sleep(6000)
    // 挑一个够长的：排行榜第一条可能是几分钟的短片，播完就停，后面挂的时间一概不算
    // 2026-12-10 凌晨挂了三十分钟的短视频，任务还是 0/1，就是这条
    const picked = await pickLongVideo(needMinutes)
    // 没挑到够长的视频就别挂——挂了也是白挂（2026-12-10/12-11/12-12 连着三次都是这条）
    if (!picked.ok) {
      const file = await shot('watch-no-long-video')
      return { shot: file, minutes: needMinutes, remainingSec: 0, picked, failed: true, reason: picked.reason }
    }
    const file = await shot('watch-start')
    startKeepAwake(needMinutes)
    return { shot: file, minutes: needMinutes, remainingSec: needMinutes * 60, picked }
  }

  /**
   * 从默认收藏夹打开第一个视频并挂机。
   * 2026-12-12 实测：排行榜里全是短片，直接「网页搜长视频 → 收藏 → 这里打开」最稳。
   * 前提：调用方已经把长视频收藏进默认收藏夹（默认收藏夹按添加时间，最新的在最上面）。
   */
  async function watchFirstFavorite(minutes) {
    const need = Math.max(1, Number(minutes) || 25)
    await openFavorites()
    // 切「视频」tab
    await tap('favVideoTab')
    await sleep(2500)
    // 默认收藏夹（列表最上面那个）
    await tap('favDefaultFolder')
    await sleep(3500)
    const f = await focus()
    if (!f.includes('FavoriteGroupDetail')) throw new Error(`没进默认收藏夹（当前 ${f}）`)
    // 第一个视频（最新收藏的）
    await tap('favFirstVideo')
    await sleep(6000)
    const f2 = await focus()
    if (!f2.includes('VideoDetail') && !f2.includes('videodetail')) {
      throw new Error(`没打开视频详情页（当前 ${f2}）`)
    }
    const file = await shot('watch-favorite-start')
    startKeepAwake(need)
    return { shot: file, minutes: need, remainingSec: need * 60, from: 'favorite' }
  }

  // ── 收藏夹管理（2026-11-29 实测：在 App 里，不在网页）────────────
  // 网页版 member.acfun.cn/favorite 没有新建入口；App「我的」→「我的收藏」才有。

  async function openFavorites() {
    await openMine()
    await tap('mineFavorites')
    await sleep(3000)
    const f = await focus()
    if (!f.includes('favorite')) throw new Error(`没进收藏页（当前 ${f}）`)
    return { focus: f }
  }

  async function hasFolderText(name) {
    const texts = await uiTexts()
    return texts.some((t) => String(t.text).includes(String(name)))
  }

  /** 走 ADBKeyboard 输入（中文也能输），复用 post 那套 */
  // adb shell 会把参数拼成一条 shell 命令；带 # 空格 引号 的文本要自己加单引号
  function shQuote(s) {
    return "'" + String(s).replace(/'/g, "'\\''") + "'"
  }

  async function inputTextAdb(text) {
    await enableAdbIme()
    await adb(['shell', 'settings', 'put', 'secure', 'default_input_method', IME])
    await sleep(1000)
    await adb(['shell', 'am', 'broadcast', '-a', 'ADB_INPUT_TEXT', '--es', 'msg', shQuote(String(text))])
    await sleep(1500)
  }

  /** 新建收藏夹：+ 新建收藏夹 → 输标题 → 完成 */
  async function newFavoriteFolder(name) {
    if (!name) throw new Error('新建收藏夹要给 name')
    await openFavorites()
    await tap('newFolderBtn')
    await sleep(2500)
    const f = await focus()
    if (!f.includes('FavoriteGroupCreate')) throw new Error(`没进新建页（当前 ${f}）`)
    await tap('folderNameInput')
    await sleep(700)
    await inputTextAdb(String(name))
    await sleep(600)
    await tap('folderDoneBtn')
    await sleep(3500)
    const ok = await hasFolderText(String(name))
    const back = await focus()
    return { name: String(name), ok, focus: back }
  }

  /** 删收藏夹：点该夹子右边三点 → 删除收藏夹 */
  async function deleteFavoriteFolder(name) {
    if (!name) throw new Error('删收藏夹要给 name')
    await openFavorites()
    const texts = await uiTexts()
    const hit = texts.find((t) => String(t.text).includes(String(name)))
    if (!hit) throw new Error(`列表里没找到「${name}」`)
    // 三点是图标（没文字），固定在列表项最右边，y 跟着名字走
    await tap([1038, hit.y])
    await sleep(2000)
    await tap('folderDeleteBtn')
    await sleep(2500)
    const ok = !(await hasFolderText(String(name)))
    return { name: String(name), ok }
  }

  // 番剧挂时长：任务中心 → 看番剧20分钟 → 番剧列表第一个 → 全屏播放 → 挂机
  // 2026-11-29 实测：点番剧列表第一个（大风歌）直接进 BangumiFullscreenActivity，20 分钟能拿任务
  async function watchBangumi(minutes = 20) {
    await openMine()
    await tap('taskCenter')
    await sleep(2600)
    await tap('taskWatchBangumi')
    await sleep(3500)
    await tap('bangumiFirst')
    await sleep(6000)
    let f = await focus()
    // 番剧入口经常卡在详情页（BangumiDetailActivity），点选集也进不了全屏。
    // 2026-12-13 实测：改走首页「剧场」→ 第一个电视剧，直接进 BangumiFullscreenActivity。
    if (!f.includes('BangumiFullscreen') && !f.includes('bangumifullscreen')) {
      try {
        await key(4)
        await sleep(1500)
        await ensureHome()
        await tap('tabTheater')
        await sleep(3500)
        await tap('theaterFirstDrama')
        await sleep(6000)
        f = await focus()
      } catch {
        // 剧场路线失败就保留原来的 focus 结果
      }
    }
    // 还在详情页就找页面上的「全屏」按钮点一下（2026-12-20 子代理实测详情页要点全屏才进 Fullscreen）
    if (!f.includes('BangumiFullscreen') && !f.includes('bangumifullscreen')) {
      try {
        const nodes = await uiTexts()
        const btn = nodes.find((n) => /全屏/.test(n.text))
        if (btn) {
          await adb(['shell', 'input', 'tap', String(Math.round(btn.x)), String(Math.round(btn.y))])
          await sleep(3500)
          f = await focus()
        }
      } catch {}
    }
    const file = await shot('watch-bangumi-start')
    if (!f.includes('BangumiFullscreen') && !f.includes('bangumifullscreen')) {
      return { shot: file, minutes, remainingSec: 0, focus: f, warn: `没进全屏播放页（当前 ${f}）` }
    }
    startKeepAwake(minutes)
    return { shot: file, minutes, remainingSec: minutes * 60, focus: f }
  }

  // 直播挂时长：2026-12-22 实测走任务中心的「看直播」会停在任务中心 web 页，进不去直播间。
  // 改走首页「直播」tab → 我的关注里正在直播的第一个 → LiveSlideActivity → 挂机；不行再点推荐第一张卡片。
  async function watchLive(minutes = 60) {
    await ensureHome()
    await tap('tabLive')
    await sleep(3500)
    await tap('liveFollowFirst')
    await sleep(5000)
    let f = await focus()
    if (!f.includes('LiveSlide') && !f.includes('live')) {
      try {
        await tap('liveRecommendFirst')
        await sleep(5000)
        f = await focus()
      } catch {}
    }
    const file = await shot('watch-live-start')
    if (!f.includes('LiveSlide') && !f.includes('live') && !f.includes('Live')) {
      return { shot: file, minutes, remainingSec: 0, focus: f, warn: `没进直播间（当前 ${f}）` }
    }
    startKeepAwake(minutes)
    return { shot: file, minutes, remainingSec: minutes * 60, focus: f }
  }

  function startKeepAwake(minutes) {
    stopKeepAwake()
    keepAwakeUntil = Date.now() + minutes * 60_000
    // 只发 KEYCODE_WAKEUP，不点画面（点了会暂停/跳广告）
    keepAwakeTimer = setInterval(async () => {
      if (Date.now() > keepAwakeUntil) {
        stopKeepAwake()
        // 挂完顺手退出播放页：2026-12-12 实测，挂 5 分钟的视频在「单集循环」下自己播了 2 小时，
        // 手机一直在解码耗电。这里按两次 back（视频详情 → 列表 → 首页），退不出来就算了，别报错。
        try {
          await key(4)
          await sleep(1500)
          await key(4)
          await sleep(1500)
          let f = await focus()
          if (!f.includes('MainActivity')) {
            await key(4)
            await sleep(1500)
            f = await focus()
          }
          if (!f.includes('MainActivity')) await ensureHome()
          await screenOff()
        } catch {
          // 设备断了就忽略
        }
        return
      }
      try {
        await key(224)
      } catch {
        // 设备断了就停
        stopKeepAwake()
      }
    }, 60_000)
    keepAwakeTimer.unref?.()
  }

  function stopKeepAwake() {
    if (keepAwakeTimer) clearInterval(keepAwakeTimer)
    keepAwakeTimer = null
    keepAwakeUntil = 0
  }

  async function currentIme() {
    try {
      return (await adb(['shell', 'settings', 'get', 'secure', 'default_input_method'])).trim()
    } catch {
      return ''
    }
  }

  async function enableAdbIme() {
    try {
      const enabled = (await adb(['shell', 'settings', 'get', 'secure', 'enabled_input_methods'])).trim()
      if (!enabled.includes('com.android.adbkeyboard')) {
        await adb(['shell', 'settings', 'put', 'secure', 'enabled_input_methods', `${enabled}:${IME}`])
      }
    } catch {
      // 已经启用就算了
    }
  }

  /** 读当前界面所有文本节点（uiautomator dump），坐标是像素 */
  async function uiTexts() {
    try {
      await adb(['shell', 'uiautomator', 'dump', '/sdcard/ui.xml'], 20_000)
      const xml = await adb(['shell', 'cat', '/sdcard/ui.xml'], 20_000)
      const out = []
      for (const m of String(xml).matchAll(/(?:text|content-desc)="([^"]*)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)) {
        const t = m[1].trim()
        if (!t) continue
        out.push({ text: t, x: (Number(m[2]) + Number(m[4])) / 2, y: (Number(m[3]) + Number(m[5])) / 2 })
      }
      return out
    } catch {
      return []
    }
  }

  /**
   * 从当前列表里挑时长够长的视频点进去。
   *
   * 看视频任务按「累计播放时长」算，短片播完就停，挂着也不算。
   * 这里看屏幕上每个卡片的时长角标（形如 12:34 / 1:02:03），挑时长 >= 需要分钟数的。
   * 找不到就用当前页第一个（总比不点强）。
   */
  async function pickLongVideo(needMinutes) {
    const need = Math.max(1, Number(needMinutes) || 30) * 60
    const nodes = await uiTexts()
    const dur = (t) => {
      const m = String(t).match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/)
      if (!m) return 0
      return m[3] ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : Number(m[1]) * 60 + Number(m[2])
    }
    const cands = nodes
      .map((n) => ({ ...n, sec: dur(n.text) }))
      .filter((n) => n.sec >= need)
      .sort((a, b) => b.sec - a.sec)
    if (!cands.length) return { ok: false, reason: `没找到 >= ${needMinutes} 分钟的视频` }
    const pick = cands[0]
    await adb(['shell', 'input', 'tap', String(Math.round(pick.x)), String(Math.round(pick.y))])
    return { ok: true, label: pick.text, sec: pick.sec }
  }

  /**
   * 按任务名点它那一行的「去完成」。
   *
   * 任务中心的顺序每天会变（今天「完成一次点赞」排第一、看视频掉到第五），
   * 写死坐标就会点到别的任务上——2026-12-10 就这么白挂了三十分钟。
   * 这里先用 uiautomator 找「<任务名>」那一行的文字，再在同一行右侧找「去完成」。
   */
  async function tapTaskComplete(taskName) {
    const nodes = await uiTexts()
    const hit = nodes.find((n) => String(n.text).includes(String(taskName)))
    if (!hit) throw new Error(`任务页没找到「${taskName}」这一行`)
    // 同一行（y 差 80 像素内）最右边的「去完成」
    const row = nodes
      .filter((n) => Math.abs(n.y - hit.y) <= 80 && /去完成|已完成|已领取|去分享|去邀请/.test(n.text))
      .sort((a, b) => b.x - a.x)
    if (!row.length) throw new Error(`「${taskName}」那一行没找到可点的按钮`)
    await adb(['shell', 'input', 'tap', String(Math.round(row[0].x)), String(Math.round(row[0].y))])
    return { task: taskName, button: row[0].text, x: row[0].x, y: row[0].y }
  }

  /** 点像素坐标（换算成比例） */
  async function tapPx(x, y) {
    const { width, height } = await devSize()
    await adb(['shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y))])
  }

  async function post(text, { emotes = [], dryRun = false } = {}) {
    if (!text || !text.trim()) throw new Error('post 需要非空的 text')
    const originalIme = await currentIme()
    await ensureHome()
    await tap('tabDiscover')
    await sleep(2200)
    await tap('composePencil')
    await sleep(3200)
    await tap('composeText')
    await sleep(1000)
    try {
      await enableAdbIme()
      await adb(['shell', 'settings', 'put', 'secure', 'default_input_method', IME])
      await sleep(1200)
      await adb(['shell', 'am', 'broadcast', '-a', 'ADB_INPUT_TEXT', '--es', 'msg', shQuote(String(text))])
      await sleep(2000)
      let emoteAdded = []
      if (emotes && emotes.length) {
        await tap('composeText')
        await sleep(600)
        await tap('emoteButton')
        await sleep(2200)
        const items = await uiTexts()
        for (const name of emotes) {
          const hit = items.find((i) => i.text && (i.text === name || i.text.includes(name)))
          if (hit) {
            await tapPx(hit.x, hit.y)
            emoteAdded.push(hit.text)
            await sleep(900)
          }
        }
        const previewEmote = await shot('post-emote')
        var emoteShot = previewEmote
      }
      const preview = await shot('post-preview')
      if (dryRun) {
        return { ok: true, preview, emoteShot: emoteShot || '', emoteAdded, shot: preview, stillEditor: true, dryRun: true }
      }
      await tap('composeSend')
      await sleep(4000)
      let f = await focus()
      // 编辑页还在 = 没发出去，再点一次发布
      if (f.includes('MomentContribute')) {
        await tap('composeSend')
        await sleep(5000)
        f = await focus()
      }
      const after = await shot('post-sent')
      return { ok: true, preview, emoteShot: emoteShot || '', emoteAdded, shot: after, stillEditor: f.includes('MomentContribute'), dryRun: false }
    } finally {
      try {
        if (originalIme) await adb(['shell', 'settings', 'put', 'secure', 'default_input_method', originalIme])
      } catch {
        // 恢复失败不影响已发出的内容
      }
    }
  }

  async function discardDraft() {
    await tap('draftDiscard')
    await sleep(1200)
  }

  async function back() {
    await key(4)
    await sleep(800)
    return focus()
  }

  return {
    screenOff,
    status,
    connectPhone,
    launch,
    mine,
    messages,
    openDm,
    fans,
    signIn,
    tasks,
    claimAll,
    watch,
    watchBangumi,
    watchLive,
    openFavorites,
    watchFirstFavorite,
    newFavoriteFolder,
    deleteFavoriteFolder,
    post,
    uiTexts,
    tapPx,
    discardDraft,
    shot,
    back,
    stopKeepAwake,
    tap,
  }
}
