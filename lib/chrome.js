// 无头 Chrome 的连接辅助：连不上 CDP 时自动拉起一个（Windows / macOS / Linux）。
// 插件只连 CDP，但新机器上常常还没起 Chrome —— 这里负责少让用户手动敲命令。
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { platform } from 'node:os'
import { DATA_DIR } from './settings.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 浏览器模式：先用环境变量判断，再看系统。
 *   ACFUN_MOMO_BROWSER=headed   → 有头
 *   ACFUN_MOMO_BROWSER=headless → 无头
 *   不设 → Windows（OS=Windows_NT / platform=win32）优先有头，Linux 优先无头；另一个当备选
 */
export function isWindowsEnv() {
  const os = String(process.env.OS || process.env.OSTYPE || '').toLowerCase()
  return process.platform === 'win32' || os.includes('windows') || os.includes('winnt')
}
export function browserPreference() {
  const forced = String(process.env.ACFUN_MOMO_BROWSER || '').trim().toLowerCase()
  if (forced === 'headed' || forced === 'headless') return { preferred: forced, forced: true, source: 'env' }
  const win = isWindowsEnv()
  return { preferred: win ? 'headed' : 'headless', forced: false, source: win ? 'windows' : 'linux' }
}
export function browserModeOrder() {
  const p = browserPreference().preferred
  return p === 'headed' ? [false, true] : [true, false] // false = 有头，true = 无头
}

export async function cdpAlive(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`)
    return r.ok
  } catch {
    return false
  }
}

function chromeCandidates() {
  const p = platform()
  if (p === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files'
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const local = process.env.LOCALAPPDATA || ''
    const list = [
      `${pf}\\Google\\Chrome\\Application\\chrome.exe`,
      `${pf86}\\Google\\Chrome\\Application\\chrome.exe`,
      local ? `${local}\\Google\\Chrome\\Application\\chrome.exe` : '',
      `${pf86}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${pf}\\Microsoft\\Edge\\Application\\msedge.exe`,
      local ? `${local}\\Microsoft\\Edge\\Application\\msedge.exe` : '',
    ]
    return list.filter(Boolean)
  }
  if (p === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ]
  }
  return []
}

function chromeArgs(port, headless) {
  const userDataDir = join(DATA_DIR, 'chrome-profile')
  const args = []
  if (headless) args.push('--headless=new')
  // 有头模式把窗口放到屏幕外，别抢前台焦点
  if (!headless) args.push('--window-position=-32000,-32000')
  args.push(
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  )
  return args
}

/** 拉起一个 Chrome，返回空字符串=已发出启动；返回文字=失败原因 */
function spawnChrome(bin, port, headless) {
  try {
    const child = spawn(bin, chromeArgs(port, headless), { detached: true, stdio: 'ignore', windowsHide: false })
    let errMsg = ''
    child.on('error', (e) => { errMsg = String((e && e.message) || e) })
    child.unref()
    return () => errMsg
  } catch (e) {
    return () => String((e && e.message) || e)
  }
}

let starting = null
let lastDiag = ''

export function chromeDiag() {
  return lastDiag
}

/** 确保 CDP 端口上有 Chrome；没有就试着拉起一个，返回是否可用。 */
export async function ensureChrome(port) {
  if (await cdpAlive(port)) return true
  if (starting) return starting
  starting = (async () => {
    const diag = []
    const all = chromeCandidates()
    const cands = all.filter((p) => existsSync(p))
    const bins = cands.length
      ? cands
      : (platform() === 'win32' ? ['chrome', 'msedge'] : ['google-chrome', 'chromium', 'chromium-browser', 'google-chrome-stable'])
    if (!cands.length && all.length) diag.push('没找到默认路径的 Chrome/Edge（查过：' + all.join(' | ') + '）')
    const modes = browserModeOrder()
    for (const headless of modes) {
      for (const bin of bins) {
        const err = spawnChrome(bin, port, headless)
        let alive = false
        for (let i = 0; i < 20; i++) {
          await sleep(500)
          if (await cdpAlive(port)) { alive = true; break }
        }
        if (alive) { lastDiag = ''; return true }
        const em = err()
        diag.push(em ? `启动 ${bin} 报错：${em}` : `已尝试启动 ${bin}（${headless ? '无头' : '有头'}），等 10 秒端口 ${port} 仍无响应`)
      }
    }
    lastDiag = diag.join('；') || '没有可用的 Chrome/Edge 启动项'
    return false
  })()
  try {
    return await starting
  } finally {
    starting = null
  }
}

export function cdpHelp(port) {
  const d = lastDiag ? `\n诊断：${lastDiag}` : ''
  const profileHint = `--user-data-dir=${join(DATA_DIR, 'chrome-profile')}`
  if (platform() === 'win32') {
    return `连不上 CDP ${port}。插件已尝试自动拉起 Chrome（有头/无头都试过）没成功，请手动启动 Chrome（或 Edge）：\n  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --remote-debugging-port=${port} ${profileHint} about:blank\n（有头无头都可以；或把设置里的 web.cdpPort 改成你 Chrome 实际监听的端口）${d}`
  }
  return `连不上 CDP ${port}。插件已尝试自动拉起 Chrome 没成功，请手动起无头 Chrome：google-chrome --headless=new --no-sandbox --disable-gpu --remote-debugging-port=${port} ${profileHint} about:blank${d}`
}
