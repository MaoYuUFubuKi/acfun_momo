// 把录制保存的 danmaku.jsonl（或 danmaku.txt）转成 ASS 滚动弹幕字幕。
// 难点在密：轨道有限，一条弹幕尾巴还没进屏就不许下一条进同一条轨道；
// 轨道满了直接丢，宁缺不叠，不要从上到下铺满整个画面。
//
// 用法:
//   node lib/danmaku-ass.mjs <danmaku.jsonl|danmaku.txt> [out.ass]
// 导入:
//   import { makeAss, writeAssFromJsonl } from './danmaku-ass.mjs'
import { readFileSync, writeFileSync } from 'node:fs'

const PLAY_W = 1920
const PLAY_H = 1080
const FONT_SIZE = 46
const LANE_H = 56
const LANE_TOP = 72
const LANES = 6          // 只在画面上半部分 6 条轨道，不铺满全屏
const SPEED = 230        // 像素/秒，1920 宽约 8.3 秒穿屏
const LANE_GAP_SEC = 0.6

const escAss = (s) =>
  String(s || '')
    .replace(/\r?\n/g, ' ')
    .replace(/\\/g, '＼')
    .replace(/\{/g, '｛')
    .replace(/\}/g, '｝')
    .trim()

function estWidth(text, size = FONT_SIZE) {
  let w = 0
  for (const ch of String(text || '')) {
    w += /[\u1100-\u11FF\u2E80-\u9FFF\uA960-\uA97F\uAC00-\uD7FF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/.test(ch) ? size : size * 0.56
  }
  return w
}

function fmtTime(sec) {
  sec = Math.max(0, Number(sec) || 0)
  const cs = Math.round(sec * 100)
  const h = Math.floor(cs / 360000)
  const m = Math.floor((cs % 360000) / 6000)
  const s = Math.floor((cs % 6000) / 100)
  const c = cs % 100
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`
}

/** 解析 danmaku.jsonl；不是 JSONL 就按 danmaku.txt 的 [秒] 类型 | 名字：内容 解析 */
export function parseDanmakuFile(path) {
  const raw = readFileSync(path, 'utf8')
  const rows = []
  if (path.endsWith('.jsonl')) {
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try { rows.push(JSON.parse(line)) } catch {}
    }
    return rows
  }
  for (const line of raw.split('\n')) {
    const m = line.match(/^\[(\d+(?:\.\d+)?)s\]\s*([^|]+)\|(.*)$/)
    if (!m) continue
    const kind = m[2].trim()
    const body = m[3].trim()
    const name = body.replace(/：.*$/, '')
    const text = body.replace(/^.*?：/, '')
    rows.push({ offsetSec: Number(m[1]), kind, userName: name, text: kind === '弹幕' ? text : body })
  }
  return rows
}

/** 生成 ASS 内容：只留真正的弹幕（默认 kind=弹幕），滚动轨道 6 条，满了就丢 */
export function makeAss(rows, opts = {}) {
  const lanes = Math.max(1, Number(opts.lanes) || LANES)
  const kinds = opts.kinds || ['弹幕']
  const list = rows
    .filter((r) => r && (kinds.includes(r.kind) || (r.kind == null && opts.allowUnknown)))
    .map((r) => ({
      t: Number(r.offsetSec ?? 0),
      text: String(r.text ?? r.userName ?? '').trim(),
      kind: r.kind || '弹幕',
    }))
    .filter((r) => r.text && r.text.length <= 120)
    .sort((a, b) => a.t - b.t)

  const laneFreeAt = new Array(lanes).fill(0)
  const events = []
  let kept = 0, dropped = 0
  for (const it of list) {
    const width = estWidth(it.text)
    let lane = -1
    for (let i = 0; i < lanes; i++) {
      if (it.t >= laneFreeAt[i]) { lane = i; break }
    }
    if (lane < 0) { dropped++; continue }
    const t0 = Math.max(0, it.t)
    // 同速滚动：尾巴完全进屏之前，这条轨道不接新弹幕
    laneFreeAt[lane] = t0 + width / SPEED + LANE_GAP_SEC
    const dur = (PLAY_W + width + 60) / SPEED
    const y = LANE_TOP + lane * LANE_H
    const x2 = Math.round(-width - 30)
    events.push(
      `Dialogue: 0,${fmtTime(t0)},${fmtTime(t0 + dur)},Chat,,0,0,0,,{\\move(${PLAY_W},${y},${x2},${y})}${escAss(it.text)}`,
    )
    kept++
  }
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${PLAY_W}
PlayResY: ${PLAY_H}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Chat,Microsoft YaHei,${FONT_SIZE},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,2,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`
  return { text: header + events.join('\n') + '\n', kept, dropped, total: list.length, lanes }
}

export function writeAssFromJsonl(input, outPath, opts = {}) {
  const rows = parseDanmakuFile(input)
  const r = makeAss(rows, opts)
  writeFileSync(outPath, r.text)
  return { ...r, path: outPath }
}

// CLI
if (process.argv[1] && /danmaku-ass\.mjs$/.test(process.argv[1])) {
  const [input, out] = process.argv.slice(2)
  if (!input) {
    console.error('用法: node lib/danmaku-ass.mjs <danmaku.jsonl|danmaku.txt> [out.ass]')
    process.exit(1)
  }
  const outPath = out || input.replace(/\.[^./]+$/, '') + '.ass'
  const r = writeAssFromJsonl(input, outPath, {})
  console.log(`✅ 弹幕字幕: ${r.kept} 条（轨道满丢弃 ${r.dropped} / 共 ${r.total}）-> ${outPath}`)
}
