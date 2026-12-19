// 发现广场广告/色情 spam 检测 + 去重记录
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './settings.js'

const STATE = join(DATA_DIR, 'reported-spam.json')
const RULES = [
  ['浏览器', /浏[\s\S]{0,6}览[\s\S]{0,6}器/],
  ['自录视频', /自录视频/],
  ['可调教', /可调教/],
  ['可月', /可[\u{1F237}\u{1F236}]?月/],
  ['裙号', /[裙群]\s*[:：]\s*\d{5,}/],
  ['无偿看', /无偿.{0,3}看/],
  ['免费看', /免费看/],
  ['黄网', /\b\d+(?:n|u)\.(?:top|xyz|vip|icu|cc)\b/i],
]

export function spamHits(text) {
  const t = String(text || '')
  return RULES.filter(([, re]) => re.test(t)).map(([name]) => name)
}
export function isSpam(text) {
  return spamHits(text).length >= 2
}
export function readReportedSpam() {
  try { return JSON.parse(readFileSync(STATE, 'utf8')) } catch { return {} }
}
export function markReportedSpam(id) {
  try {
    const m = readReportedSpam()
    m[String(id)] = Date.now()
    writeFileSync(STATE, JSON.stringify(m, null, 2) + '\n')
  } catch {}
}
export async function reportSpamMoment(client, item, signal) {
  const id = String(item && item.id || '')
  if (!id) return { reported: false }
  const seen = readReportedSpam()
  if (seen[id]) return { reported: false, skipped: true }
  const url = item.shareUrl || ('https://m.acfun.cn/communityCircle/moment/' + id)
  try {
    await client.reportSpam('self', { resourceId: id, resourceType: 10, url, defendantUserId: String(item.userId || '') }, signal)
    markReportedSpam(id)
    return { reported: true }
  } catch (e) {
    const msg = String(e && e.message || e)
    // 服务端说重复了 → 也记上，下次不再试
    if (/重复/.test(msg)) {
      markReportedSpam(id)
      return { reported: false, duplicate: true }
    }
    throw e
  }
}
