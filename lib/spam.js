// 发现广场广告/色情 spam 检测 + 去重记录
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './settings.js'
import { recordAdAccount } from './adlist.js'

const STATE = join(DATA_DIR, 'reported-spam.json')

// 广告会用零宽字符 / 组合符号 / 数学字母把字拆开（浏꯭览꯭器、𝟸𝟸𝑦𝑞.𝑐𝑐），先归一化再匹配
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF\u00AD]/g
export function normalizeSpamText(text) {
  return String(text || '')
    .normalize('NFKD')
    .replace(INVISIBLE, '')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
}

const RULES = [
  ['浏览器', /浏[\s\S]{0,4}览[\s\S]{0,4}器/],
  ['黄网域名', /[a-z0-9][a-z0-9-]{1,}\.(?:cc|sh|top|xyz|vip|icu|com|net|cn|tv|me|la|club|site|fun|online|win|link|info)\b/],
  ['自录视频', /自录视频/],
  ['可调教', /可调教/],
  ['调教', /调教/],
  ['母狗', /母狗/],
  ['处女', /处女/],
  ['小视频', /小视频|看片|黄片|色情/],
  ['约妹', /约妹|同城约|约炮|楼凤|外围/],
  ['可月', /可[\u{1F237}\u{1F236}]?月/],
  ['裙号', /[裙群]\s*[:：]?\s*\d{5,}/],
  ['进群', /进[裙群]|加[裙群]/],
  ['无偿看', /无偿.{0,3}看/],
  ['免费看', /免费看/],
]

export function spamHits(text) {
  // acfun 自家的域名不算
  const t = normalizeSpamText(text).replace(/\b(?:[a-z0-9-]+\.)*acfun\.(?:cn|com)\b/g, ' acfun ')
  return RULES.filter(([, re]) => re.test(t)).map(([name]) => name)
}
const WEAK = new Set(['浏览器', '黄网域名', '小视频'])
export function isSpam(text) {
  const hits = spamHits(text)
  if (hits.length < 2) return false
  // 两条以上，且至少一条不是「浏览器/域名/小视频」这种弱信号
  return hits.some((h) => !WEAK.has(h))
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
    recordAdAccount(item.userId, item.userName || '', '广告动态')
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
export async function reportSpamComment(client, { commentId, defendantUserId = '', userName = '', url = '' }, signal) {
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
    recordAdAccount(defendantUserId, userName, '广告评论')
    return { reported: true }
  } catch (e) {
    const msg = String(e && e.message || e)
    if (/重复/.test(msg)) { markReportedSpam(key); return { reported: false, duplicate: true } }
    throw e
  }
}

/** 把一条内容的评论全翻完（根评论按 totalPage 翻页，楼中楼随 comments includeSub 一起拉） */
async function collectAllComments(client, sourceId, sourceType, signal, { max = 0, maxPages = 30, sleepMs = 250 } = {}) {
  const uniq = new Map()
  let page = 1
  let totalPage = 1
  do {
    const cr = await client.comments({ sourceId: String(sourceId), sourceType: Number(sourceType), page, includeSub: true }, signal)
    totalPage = Math.min(maxPages, Math.max(1, Number(cr.totalPage) || 1))
    for (const c of cr.hot || []) if (c && c.commentId) { c._rootId = String(c.commentId); uniq.set(String(c.commentId), c) }
    for (const c of cr.roots || []) if (c && c.commentId) { c._rootId = String(c.commentId); uniq.set(String(c.commentId), c) }
    for (const [rid, arr] of Object.entries(cr.subs || {})) for (const c of arr || []) if (c && c.commentId) { c._rootId = String(rid); uniq.set(String(c.commentId), c) }
    page++
    if (page <= totalPage) await new Promise((r) => setTimeout(r, sleepMs))
  } while (page <= totalPage)
  const all = [...uniq.values()]
  return max > 0 ? all.slice(0, max) : all
}

/** 扫文章/视频等内容的评论区广告（只看内容匹配） */
export async function reportSpamInContentComments(client, sourceId, sourceType, signal, { max = 0 } = {}) {
  let reported = 0
  try {
    const all = await collectAllComments(client, sourceId, sourceType, signal, { max })
    const t = Number(sourceType) === 3 ? 'a' : Number(sourceType) === 1 ? 'v' : ''
    const url = t ? `https://www.acfun.cn/${t}/ac${sourceId}` : ''
    for (const c of all) {
      if (!isSpam(c.content || '')) continue
      const r = await reportSpamComment(client, { commentId: c.commentId, defendantUserId: c.userId || '', userName: c.userName || '', url }, signal)
      if (r.reported) reported++
      await new Promise((res) => setTimeout(res, 600))
    }
  } catch {}
  return reported
}

/** 扫一条动态的评论（含楼中楼）里的广告评论；adMoment=true 时，IP 属香港的回复也算广告号一起报 */
export async function reportSpamInMomentComments(client, momentId, signal, { max = 0, adMoment = false } = {}) {
  let reported = 0
  try {
    const all = await collectAllComments(client, momentId, 4, signal, { max })
    // 广告根评论（内容命中广告词）下面的楼中楼也按「广告楼」处理
    const adRoots = new Set()
    for (const c of all) {
      if (isSpam(c.content || '') && String(c._rootId || '') === String(c.commentId)) adRoots.add(String(c.commentId))
    }
    const ipCache = new Map()
    // 评论自己没带 IP（楼中楼都不带，广告号也常常没有）→ 去个人首页 userInfo 看上次登录的 ip 属地
    const getIp = async (c) => {
      if (c.ipLocation) return String(c.ipLocation)
      const uid = String(c.userId || '')
      if (!uid) return ''
      if (ipCache.has(uid)) return ipCache.get(uid)
      let ip = ''
      try {
        const u = await client.userInfo(uid, signal)
        ip = String((u && u.ipLocation) || '')
      } catch {}
      ipCache.set(uid, ip)
      return ip
    }
    for (const c of all) {
      const contentSpam = isSpam(c.content || '')
      const inAdThread = adMoment === true || adRoots.has(String(c._rootId || ''))
      let hkIp = false
      if (inAdThread && !contentSpam) {
        try { hkIp = (await getIp(c)).includes('香港') } catch {}
      }
      if (!contentSpam && !hkIp) continue
      const r = await reportSpamComment(client, {
        commentId: c.commentId,
        defendantUserId: c.userId || '',
        userName: c.userName || '',
        url: 'https://www.acfun.cn/moment/am' + momentId,
      }, signal)
      if (r.reported) reported++
      await new Promise((res) => setTimeout(res, 600))
    }
  } catch {}
  return reported
}
