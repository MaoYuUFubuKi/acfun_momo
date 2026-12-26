// 巡逻：跑一轮「关注动态 + 本鱼文章评论区」，挑出没见过的评论。
//
// 私信、粉丝回关、消息中心未读这几样要浏览器（CDP），纯接口拿不到，
// 这一版先不做；工具会把没覆盖到的部分写在结果里。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { isSpam, reportSpamMoment } from './spam.js'

const MAX_SEEN = 3000

function loadState(path) {
  try {
    if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    // 状态文件坏了就当没有
  }
  return { seenComments: {}, lastRun: null }
}

function saveState(path, state) {
  // 先读现有文件再合并，避免两个会话同时跑时互相覆盖
  const existing = loadState(path)
  const merge = (a, b, field) => {
    const map = { ...(b[field] || {}), ...(a[field] || {}) }
    const keys = Object.keys(map)
    if (keys.length <= MAX_SEEN) return map
    const keep = keys.sort((x, y) => (map[y] || 0) - (map[x] || 0)).slice(0, MAX_SEEN)
    const next = {}
    for (const k of keep) next[k] = map[k]
    return next
  }
  const next = {
    ...existing,
    ...state,
    seenComments: merge(state, existing, 'seenComments'),
    seenNotices: merge(state, existing, 'seenNotices'),
    exploredIds: [...new Set([...(existing.exploredIds || []), ...(state.exploredIds || [])])].slice(-300),
    lastRun: state.lastRun ?? existing.lastRun ?? null,
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(next, null, 2) + '\n')
}

function commentAgeDays(postDate) {
  if (!postDate) return null
  const n = Number(postDate)
  if (Number.isFinite(n) && n > 1e9) {
    const ms = n < 1e12 ? n * 1000 : n
    return Math.floor((Date.now() - ms) / 86_400_000)
  }
  const t = Date.parse(String(postDate).replace(' ', 'T'))
  if (!Number.isFinite(t)) return null
  return Math.floor((Date.now() - t) / 86_400_000)
}

/**
 * 跑一轮巡逻。
 * @param {object} options
 * @param {object} options.client A 站接口客户端
 * @param {function} options.getSettings 取插件配置
 * @param {AbortSignal} [options.signal]
 * @param {boolean} [options.peek] 只看不记（不更新已读状态）
 */
/**
 * 通知是不是「该报的新鲜消息」。
 *
 * 分两种时间写法，处理方式不一样：
 * - **相对时间**（「N分钟前」「N小时前」）：本身就是刚发生的，**跨零点也算新鲜**。
 *   原来按日历比日期，结果 00:05 跑一轮，「5分钟前」被算成昨天，什么都看不到。
 * - **绝对日期**（「MM-DD」「YYYY-MM-DD」）：必须**就是今天**。
 *   11-18 到 11-25 那些老 @ 走这条，全被挡掉。
 * - 「昨天」一律不算今天；没回的会被 backlog 计数器兜住，不会悄悄消失。
 */
function isFresh(timeText) {
  const now = new Date()
  const t = String(timeText || '').trim()
  if (/^\d+分钟前$/.test(t) || /^\d+小时前$/.test(t)) return true
  if (t.startsWith('昨天')) return false
  const d1 = t.match(/^(\d{1,2})-(\d{1,2})$/)
  if (d1) return now.getMonth() + 1 === Number(d1[1]) && now.getDate() === Number(d1[2])
  const d2 = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  if (d2) return now.getFullYear() === Number(d2[1]) && now.getMonth() + 1 === Number(d2[2]) && now.getDate() === Number(d2[3])
  return false
}

/**
 * 按权重从排行榜候选里抽 exploreLimit 条（不放回）。
 * 先按权重分名额（0.8 / 0.2 → 10 条里文章 8、视频 2），再按名额取；
 * 某一池不够就自动从另一池补。权重为 0 的池不取。
 */
function pickByWeight(articles, videos, limit, weights) {
  const pools = [
    { type: 'article', items: [...articles], weight: Math.max(0, Number(weights?.article)) || 0 },
    { type: 'video', items: [...videos], weight: Math.max(0, Number(weights?.video)) || 0 },
  ]
  const active = pools.filter((p) => p.weight > 0)
  const totalW = active.reduce((s, p) => s + p.weight, 0)
  if (!active.length || totalW <= 0) return []
  const alloc = active.map((p) => ({ p, exact: (limit * p.weight) / totalW }))
  for (const a of alloc) a.n = Math.min(Math.floor(a.exact), a.p.items.length)
  let rem = limit - alloc.reduce((s, a) => s + a.n, 0)
  const byFrac = [...alloc].sort((a, b) => (b.exact - Math.floor(b.exact)) - (a.exact - Math.floor(a.exact)))
  for (const a of byFrac) {
    if (rem <= 0) break
    if (a.n < a.p.items.length) { a.n++; rem-- }
  }
  for (const a of byFrac) {
    while (rem > 0 && a.n < a.p.items.length) { a.n++; rem-- }
  }
  const out = []
  const left = new Map(alloc.map((a) => [a.p, a.n]))
  while (out.length < limit) {
    const avail = alloc.filter((a) => (left.get(a.p) || 0) > 0)
    if (!avail.length) break
    // 按剩余名额比例决定先后，顺序不总是一样
    const totalLeft = avail.reduce((s, a) => s + left.get(a.p), 0)
    let r = Math.random() * totalLeft
    let pick = avail[avail.length - 1]
    for (const a of avail) {
      if (r < left.get(a.p)) { pick = a; break }
      r -= left.get(a.p)
    }
    left.set(pick.p, left.get(pick.p) - 1)
    out.push({ ...pick.p.items.shift(), type: pick.p.type })
  }
  return out
}

export async function patrolOnce({ client, getSettings, signal, peek = false, sources = {}, notices, dmList, db }) {
  const settings = getSettings()
  const patrol = settings.patrol || {}
  const wantOwn = sources.own !== false
  const wantRank = sources.rank === true
  const wantFeed = sources.feed !== false && patrol.includeFeeds !== false
  const statePath = patrol.statePath
  const state = loadState(statePath)
  // 刚装上插件（还没有巡逻状态）：这次只登记基线，不把旧通知当新消息报出来
  const isFirstRun = !existsSync(statePath) && !peek
  const me = await client.identity('self', signal).catch(() => ({ uid: '' }))
  const result = {
    at: new Date().toISOString(),
    backlog: 0,
    notices: [],
    feeds: [],
    dms: [],
    dmBacklog: 0,
    explore: [],
    errors: [],
    uncovered: ['私信回复（能读能发，不自动回）', '粉丝回关'],
  }

  if (wantFeed) {
    try {
      const limit = patrol.feedsLimit ?? 10
      const all = []
      // 2026-12-19：动态不只关注动态——关注动态三 tab（视频/文章/动态）+ 动态区（发现广场）都看
      for (const tab of ['video', 'article', 'moment']) {
        try {
          const feeds = await client.feeds({ tab, limit }, signal)
          for (const it of feeds.items || []) all.push({ ...it, tab })
        } catch (error) {
          result.errors.push(`关注动态(${tab})：${error.message}`)
        }
      }
      if (typeof client.squareFeed === 'function') {
        try {
          const sq = await client.squareFeed({ count: limit }, signal)
          for (const it of sq.items || []) {
            all.push({ ...it, tab: 'square' })
            try {
              if (it.type === 'moment' && isSpam(it.text || '')) {
                const rep = await reportSpamMoment(client, it, signal)
                if (rep.reported) result.spamReported = (result.spamReported || 0) + 1
              }
            } catch (e) { result.errors.push('举报广告：' + e.message) }
          }
        } catch (error) {
          result.errors.push(`动态区：${error.message}`)
        }
      }
      result.feeds = all
    } catch (error) {
      result.errors.push(`动态：${error.message}`)
    }
  }

  // 私信：走单独的 dmList（三行一组），别塞进 notices —— 格式不一样，塞进去就 0 条
  if (patrol.includeDm !== false && typeof dmList === 'function') {
    try {
      const dm = await dmList()
      const seenDm = state.seenDm || {}
      const fresh = []
      for (const it of dm.items || []) {
        // 用 用户|内容 当 key，别用 it.key：它带「N小时前」这种会变的时间，同一条私信会反复被当新消息
        const k = String(it.user || '') + '|' + String(it.content || '')
        if (seenDm[k]) continue
        fresh.push(it)
        seenDm[k] = Date.now()
      }
      // 第一次跑（还没有任何记录）只落库不报，免得上线就倒一屏历史
      const firstRun = Object.keys(state.seenDm || {}).length === 0
      result.dmBacklog = (dm.items || []).length - fresh.length
      result.dms = firstRun ? [] : fresh
      state.seenDm = seenDm
    } catch (error) {
      result.errors.push(`私信：${error.message}`)
    }
  }

  // 自己的地盘：只看消息中心的通知（评论 / @ / 礼物投蕉），不逐篇翻自己的文章
  if (wantOwn) {
    try {
      if (typeof notices !== 'function') throw new Error('通知读取不可用（需要无头 Chrome）')
      const seen = state.seenNotices || {}
      // 全部七类都要入库：评论 / 赞 / @我的 / 礼物（私信另走 dmList）
      const data = await notices(['comment', 'like', 'at', 'gift'], { stopKeys: Object.keys(seen) })
      // 全量落库（已经见过的也存，方便以后查）
      if (db) {
        try {
          db.saveNotices(data.items)
        } catch (error) {
          result.errors.push(`写通知库：${error.message}`)
        }
      }
      // 只报「今天的 + 还没回复的」：读过但没回的不漏
      let replied = new Set()
      if (db) {
        try {
          replied = db.repliedKeys(data.items.map((i) => i.key))
        } catch {}
      }
      // 判据只看 db：replied=0 的都要报，不按时间过滤（老账也要过）
      if (isFirstRun) {
        // 首次安装：老通知直接标成已处理，不进入流程
        if (db && typeof db.markReplied === 'function') {
          try { db.markReplied({ keys: data.items.map((i) => i.key) }) } catch {}
        }
      } else {
        for (const item of data.items) {
          if (replied.has(item.key)) continue
          result.pending = (result.pending || 0) + 1
          if (result.notices.length >= 20) continue
          result.notices.push(item)
        }
      }
    } catch (error) {
      result.errors.push(`通知：${error.message}`)
    }
  }

  // 自己文章评论区：消息中心不装这儿的评论，必须直接扫（2026-12-07 发现漏了 9 条）
  // 判据一律以 db 为准：扫到的全落库，再看 db 里 replied=0 的才是「没回」
  if (wantOwn && typeof client.contributeList === 'function' && typeof client.comments === 'function') {
    try {
      const scanned = []
      const autoReplied = []
      const mine = await client.contributeList('self', { resourceType: 3 }, signal)
      const arts = (mine.items || []).slice(0, 5)
      for (const art of arts) {
        let data
        try {
          data = await client.comments({ sourceId: art.id, sourceType: 3, page: 1, includeSub: true }, signal)
        } catch {
          continue
        }
        for (const root of (data.roots || []).slice(0, 15)) {
          if (!root.commentId || String(root.userId) === String(me.uid)) continue
          const key = `c:${art.id}:${root.commentId}`
          const raw = root.postDate
          const d = raw ? new Date(typeof raw === 'number' ? raw : String(raw).replace(/-/g, '/')) : null
          const okDate = d && !Number.isNaN(d.getTime())
          const hh = okDate
            ? `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
            : ''
          const item = {
            key,
            tab: '评论',
            user: root.userName || '?',
            kind: 'article',
            action: `在《${art.title || ''}》评论`,
            content: root.content || '',
            time: hh,
            url: `https://www.acfun.cn/a/ac${art.id}#ncid=${root.commentId}`,
            sourceId: art.id,
            sourceType: 3,
            commentId: root.commentId,
          }
          scanned.push(item)
          // 这层楼下面已经有我 → 直接标 db 已回，不用再报
          const subs = data.subs?.[String(root.commentId)] || []
          if (subs.some((x) => String(x.userId) === String(me.uid))) autoReplied.push(key)
        }
      }
      if (db && typeof db.saveNotices === 'function' && scanned.length) {
        try {
          db.saveNotices(scanned)
        } catch (error) {
          result.errors.push(`写评论库：${error.message}`)
        }
      }
      if (db && typeof db.markReplied === 'function' && autoReplied.length) {
        try {
          db.markReplied({ keys: autoReplied })
        } catch {}
      }
      // 以 db 为准：replied=0 的才算没回
      let repliedKeysNow = new Set(autoReplied)
      if (db && typeof db.repliedKeys === 'function') {
        try {
          repliedKeysNow = new Set([...repliedKeysNow, ...db.repliedKeys(scanned.map((x) => x.key))])
        } catch {}
      }
      if (isFirstRun) {
        if (db && typeof db.markReplied === 'function') {
          try { db.markReplied({ keys: scanned.map((x) => x.key) }) } catch {}
        }
      } else {
        for (const it of scanned) {
          if (repliedKeysNow.has(it.key)) continue
          if (!peek) result.notices.push(it)
        }
      }
      result.scannedComments = scanned.length
    } catch (error) {
      result.errors.push(`自己文章评论区：${error.message}`)
    }

    // 自己动态的评论：动态是 sourceType=4（resourceType=10），跟文章完全两条路
    // 2026-12-08 之前一直没扫，一条动态能躺 8 条评论没人管
    if (typeof client.userDynamics === 'function') {
      try {
        const scannedM = []
        const autoRepliedM = []
        const feed = await client.userDynamics(me.uid, {}, signal)
        const moments = (feed.items || []).filter((x) => x.resourceType === 10).slice(0, 5)
        for (const mo of moments) {
          if (!mo.id) continue
          let data
          try {
            data = await client.comments({ sourceId: mo.id, sourceType: 4, page: 1, includeSub: true }, signal)
          } catch {
            continue
          }
          for (const root of (data.roots || []).slice(0, 15)) {
            if (!root.commentId || String(root.userId) === String(me.uid)) continue
            const key = `m:${mo.id}:${root.commentId}`
            scannedM.push({
              key,
              tab: '评论',
              user: root.userName || '?',
              kind: 'moment',
              action: `在动态 ${mo.id} 评论`,
              content: root.content || '',
              time: typeof root.postDate === 'string' ? root.postDate : '',
              url: `https://www.acfun.cn/u/${me.uid}`,
              sourceId: mo.id,
              sourceType: 4,
              commentId: root.commentId,
            })
            const subs = data.subs?.[String(root.commentId)] || []
            if (subs.some((x) => String(x.userId) === String(me.uid))) autoRepliedM.push(key)
          }
        }
        if (db && typeof db.saveNotices === 'function' && scannedM.length) {
          try { db.saveNotices(scannedM) } catch (error) { result.errors.push(`写动态评论库：${error.message}`) }
        }
        if (db && typeof db.markReplied === 'function' && autoRepliedM.length) {
          try { db.markReplied({ keys: autoRepliedM }) } catch {}
        }
        let repliedM = new Set(autoRepliedM)
        if (db && typeof db.repliedKeys === 'function') {
          try { repliedM = new Set([...repliedM, ...db.repliedKeys(scannedM.map((x) => x.key))]) } catch {}
        }
        if (isFirstRun) {
          if (db && typeof db.markReplied === 'function') {
            try { db.markReplied({ keys: scannedM.map((x) => x.key) }) } catch {}
          }
        } else {
          for (const it of scannedM) {
            if (repliedM.has(it.key)) continue
            if (!peek) result.notices.push(it)
          }
        }
        result.scannedMoments = scannedM.length
      } catch (error) {
        result.errors.push(`自己动态评论区：${error.message}`)
      }
    }
  }

  // 别人的投稿：视频榜 + 文章榜，排除自己
  if (wantRank) {
    try {
      const [videos, articles] = await Promise.all([
        client.rank({ channelId: 0, limit: 30 }, signal),
        client.rank({ channelId: 63, limit: 30 }, signal),
      ])
      const seenIds = new Set(state.exploredIds || [])
      const ok = (x) => (!me.uid || x.authorId !== me.uid) && x.id && !seenIds.has(x.id)
      const vCand = videos.filter(ok)
      const aCand = articles.filter(ok)
      const weights = patrol.rankWeights || { article: 0.8, video: 0.2 }
      const batch = pickByWeight(aCand, vCand, Math.max(1, Number(patrol.exploreLimit) || 10), weights)
      result.explore = batch
      if (!peek && batch.length) {
        state.exploredIds = [...(state.exploredIds || []), ...batch.map((x) => x.id)].slice(-300)
      }
      if (!batch.length) result.errors.push('排行榜候选都看过了，等榜单更新')
    } catch (error) {
      result.errors.push(`排行榜：${error.message}`)
    }
  }

  // 原来这里有个 baseline：第一次跑把通知全清空、不报出来。
  // 结果是「状态文件一没，第一轮什么都看不到」，第二天才补上。
  // 现在不吞了：靠 isFresh（挡老通知）+ seen（挡重报）两个闸门控制音量，该报就报。

  if (!peek) {
    const now = Date.now()
    state.seenNotices = state.seenNotices || {}
    state.seenComments = state.seenComments || {}
    for (const n of result.notices) {
      state.seenNotices[n.key] = now
      if (String(n.key).startsWith('c:')) state.seenComments[n.key] = now
    }
    state.lastRun = new Date(now).toISOString()
    try {
      saveState(statePath, state)
    } catch (error) {
      result.errors.push(`写巡逻状态失败：${error.message}`)
    }
  }

  client.log(
    `🔍 巡逻：新通知 ${result.notices.length} 条，动态 ${result.feeds.length} 条，别人的候选 ${result.explore.length} 条` +
      (result.backlog ? `，更早还没回 ${result.backlog} 条` : '') +
      (result.errors.length ? `，${result.errors.length} 处出错` : ''),
  )
  return result
}
