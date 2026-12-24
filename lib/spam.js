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

/** 举报动态评论区里的广告评论：resourceType=6，resourceId=评论 id */
export async function reportSpamComment(client, { commentId, defendantUserId = '', url = '' }, signal) {
  const id = String(commentId || '')
  if (!id) return { reported: false }
  const key = 'c:' + id
  const seen = readReportedSpam()
  if (seen[key]) return { reported: false, skipped: true }
  try {
    await client.reportSpam('self', {
      resourceId: id,
      resourceType: 6,
      url,
      defendantUserId: String(defendantUserId || ''),
      description: '评论区广告刷屏，色情引流',
    }, signal)
    markReportedSpam(key)
    return { reported: true }
  } catch (e) {
    const msg = String(e && e.message || e)
    if (/重复/.test(msg)) { markReportedSpam(key); return { reported: false, duplicate: true } }
    throw e
  }
}

/** 扫一条动态的评论（含楼中楼）里的广告评论 */
export async function reportSpamInMomentComments(client, momentId, signal, { max = 80 } = {}) {
  let reported = 0
  try {
    const cr = await client.comments({ sourceId: String(momentId), sourceType: 4, page: 1, includeSub: true }, signal)
    const all = []
    for (const c of cr.hot || []) all.push(c)
    for (const c of cr.roots || []) all.push(c)
    for (const arr of Object.values(cr.subs || {})) for (const c of arr || []) all.push(c)
    const uniq = new Map()
    for (const c of all) if (c && c.commentId) uniq.set(String(c.commentId), c)
    for (const c of [...uniq.values()].slice(0, max)) {
      if (!isSpam(c.content || '')) continue
      const r = await reportSpamComment(client, {
        commentId: c.commentId,
        defendantUserId: c.userId || '',
        url: 'https://www.acfun.cn/moment/am' + momentId,
      }, signal)
      if (r.reported) reported++
      await new Promise((res) => setTimeout(res, 600))
    }
  } catch {}
  return reported
}
