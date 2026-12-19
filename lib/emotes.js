/**
 * 表情包索引：名字 ↔ id ↔ 所属包。
 *
 * 数据在 data/emotions.json（871 个，23 个包），由 acfun_emotions(refresh=true) 生成。
 * **刷新会覆盖手工补的名字**——2026-12-07 有 202 个是空白，人工看图补的，别乱 refresh。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './settings.js'

let cache = null

function load() {
  if (cache) return cache
  const path = join(DATA_DIR, 'emotions.json')
  if (!existsSync(path)) {
    cache = { byId: new Map(), byName: new Map(), list: [] }
    return cache
  }
  let raw
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    cache = { byId: new Map(), byName: new Map(), list: [] }
    return cache
  }
  const list = Array.isArray(raw.emotions) ? raw.emotions : []
  const byId = new Map()
  const byName = new Map()
  for (const e of list) {
    const item = {
      id: String(e.id ?? ''),
      name: String(e.name ?? '').trim(),
      packageId: String(e.packageId ?? ''),
      packageName: String(e.packageName ?? ''),
      url: String(e.url || ''),
    }
    if (!item.id) continue
    byId.set(item.id, item)
    if (item.name) {
      // 同名可能跨包：保留第一个，另外存一份同名清单
      if (!byName.has(item.name)) byName.set(item.name, item)
    }
  }
  cache = { byId, byName, list }
  return cache
}

/** 全部表情（可按关键词过滤名字或包名） */
export function listEmotes(keyword = '') {
  const { list } = load()
  const kw = String(keyword || '').trim()
  if (!kw) return list
  return list.filter((e) => e.name.includes(kw) || e.packageName.includes(kw) || e.id === kw)
}

/**
 * 找表情：认「名字」（如 捂脸）也认「id」（如 2799）。
 * 找不到返回 null。
 */
export function findEmote(input) {
  const key = String(input || '').trim()
  if (!key) return null
  const { byId, byName } = load()
  if (/^\d+$/.test(key)) return byId.get(key) || null
  return byName.get(key) || null
}

/** 名字 → 评论里用的标记：[emot=acfun,<id>/] */
export function emotMark(id) {
  return `[emot=acfun,${id}/]`
}

/**
 * 把表情拼进正文。
 * - input 可传一个名字/id，也可传数组
 * - 拼在正文末尾，前面留个空格
 * - 已经含同样标记的不重复加
 */
export function appendEmotes(content, inputs) {
  const body = String(content ?? '')
  const arr = Array.isArray(inputs) ? inputs : [inputs]
  const marks = []
  const used = []
  const missing = []
  for (const raw of arr) {
    if (!raw) continue
    // 允许一次传「捂脸,震惊」这种
    for (const piece of String(raw).split(/[,，、\s]+/).filter(Boolean)) {
      const e = findEmote(piece)
      if (!e) {
        missing.push(piece)
        continue
      }
      const m = emotMark(e.id)
      if (body.includes(m) || marks.includes(m)) continue
      marks.push(m)
      used.push({ id: e.id, name: e.name, packageName: e.packageName })
    }
  }
  if (!marks.length) return { content: body, used, missing }
  const sep = body && !/\s$/.test(body) ? ' ' : ''
  return { content: `${body}${sep}${marks.join('')}`, used, missing }
}
