// 内容观察：榜单稿件 + 评论区样本分类（提问 / 推荐 / 玩梗 / 其他）
// 对应老脚本 acfun-observe.mjs

const CHANNELS = {
  videos: { channelId: 0, sourceType: 1, name: '视频' },
  articles: { channelId: 63, sourceType: 3, name: '文章' },
}

/** 评论分类：提问 / 推荐 / 玩梗 / 其他 */
function classify(text) {
  const t = String(text || '').replace(/\[[^\]]*\]/g, '')
  if (/[?？]|吗|怎么|多少|哪里|有没有|求|谁能|请问/.test(t)) return '提问'
  if (/推荐|安利|快看|看看|去听|搜一下|去玩/.test(t)) return '推荐'
  if (/梗|笑死|草|绝了|哈哈|awsl|蚌|典|开摆|高能|前排|泪目|离谱|神作/.test(t)) return '玩梗'
  if (t.trim().length <= 6) return '玩梗'
  return '其他'
}

export async function observeOnce({ client, sources = ['articles', 'videos'], limit = 8, sample = 3, skipIds, signal }) {
  const items = []
  const skipped = []
  for (const key of ['videos', 'articles']) {
    if (!sources.includes(key)) continue
    const conf = CHANNELS[key]
    let rows = []
    try {
      // 取更多候选，好在去掉看过的之后仍然凑得够
      rows = await client.rank({ channelId: conf.channelId, period: 'WEEK', limit: Math.max(limit, 30) }, signal)
    } catch (error) {
      items.push({ kind: key, error: `榜单失败：${error.message}` })
      continue
    }
    // 已经看过的直接排除
    const fresh = []
    for (const r of rows) {
      const key2 = `${key}:${r.id}`
      if (skipIds && skipIds.has(key2)) skipped.push({ kind: key, id: String(r.id || ''), title: String(r.title || '') })
      else fresh.push(r)
    }
    for (const it of fresh.slice(0, Math.max(0, sample))) {
      let c = { hot: [], roots: [] }
      let error
      try {
        c = await client.comments({ sourceId: it.id, sourceType: conf.sourceType, page: 1 }, signal)
      } catch (e) {
        error = e.message
      }
      const pool = [...(c.hot || []), ...(c.roots || [])].slice(0, 8)
      const samples = pool.map((x) => ({
        user: x.userName || '',
        text: String(x.content || '').replace(/\s+/g, ' ').slice(0, 60),
        kind: classify(x.content || ''),
      }))
      const tally = samples.reduce((m, x) => {
        m[x.kind] = (m[x.kind] || 0) + 1
        return m
      }, {})
      items.push({
        kind: key,
        id: String(it.id || ''),
        title: String(it.title || ''),
        userName: String(it.userName || ''),
        channelName: String(it.channelName || ''),
        viewCount: Number(it.viewCount || 0),
        likeCount: Number(it.likeCount || 0),
        commentTotal: (c.hot?.length || 0) + (c.roots?.length || 0),
        sample: samples,
        tally,
        ...(error ? { error: String(error) } : {}),
      })
      await new Promise((r) => setTimeout(r, 800))
    }
  }
  return { at: new Date().toISOString(), items, skipped }
}
