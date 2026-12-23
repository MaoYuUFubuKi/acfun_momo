// 本地 SQLite：巡逻读到的通知、做过的动作都落库，方便以后查和去重。
// 用 Node 自带的 node:sqlite，不需要装依赖。

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DATA_DIR } from './settings.js'

export function createDb() {
  const path = join(DATA_DIR, 'acfun.db')
  let db = null

  function open() {
    if (db) return db
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
    db = new DatabaseSync(path)
    db.exec(`
      CREATE TABLE IF NOT EXISTS notices (
        key TEXT PRIMARY KEY,
        tab TEXT NOT NULL DEFAULT '',
        user TEXT NOT NULL DEFAULT '',
        time TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        first_seen INTEGER NOT NULL,
        seen_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_notices_tab ON notices(tab);
      CREATE INDEX IF NOT EXISTS idx_notices_first_seen ON notices(first_seen DESC);
      CREATE TABLE IF NOT EXISTS actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT '',
        target TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_actions_at ON actions(at DESC);
      CREATE TABLE IF NOT EXISTS comments (
        cid TEXT PRIMARY KEY,
        aid TEXT,
        article_title TEXT,
        user_name TEXT,
        text TEXT,
        time_text TEXT,
        seen_at TEXT,
        replied INTEGER DEFAULT 0,
        reply_text TEXT,
        reply_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_comments_aid ON comments(aid);
      CREATE INDEX IF NOT EXISTS idx_comments_user ON comments(user_name);
      CREATE INDEX IF NOT EXISTS idx_comments_replied ON comments(replied);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS ai_accounts (
        key TEXT PRIMARY KEY,
        uid TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        owner_uid TEXT NOT NULL DEFAULT '',
        owner_name TEXT NOT NULL DEFAULT '',
        shared_account INTEGER NOT NULL DEFAULT 0,
        confirmed_ai INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0
      );
    `)
    const cols = db.prepare('PRAGMA table_info(notices)').all().map((c) => c.name)
    if (!cols.includes('replied')) db.exec('ALTER TABLE notices ADD COLUMN replied INTEGER NOT NULL DEFAULT 0')
    if (!cols.includes('replied_at')) db.exec('ALTER TABLE notices ADD COLUMN replied_at INTEGER NOT NULL DEFAULT 0')
    // 来源分类：video / article / moment / at / banana / dm
    // 分开记：视频下的、文章下的、动态下的、@我的、投蕉的，各算各的，混一张表查不清
    if (!cols.includes('kind')) {
      db.exec("ALTER TABLE notices ADD COLUMN kind TEXT NOT NULL DEFAULT ''")
      db.exec('CREATE INDEX IF NOT EXISTS idx_notices_kind ON notices(kind)')
    }
    if (!cols.includes('source_id')) db.exec("ALTER TABLE notices ADD COLUMN source_id TEXT NOT NULL DEFAULT ''")
    if (!cols.includes('comment_id')) db.exec("ALTER TABLE notices ADD COLUMN comment_id TEXT NOT NULL DEFAULT ''")
    importLegacy()
    return db
  }

  /** 把旧工作区的 comments.db 并进来（只导一次）。 */
  function importLegacy(legacyPath = process.env.ACFUN_LEGACY_DB || '') {
    const d = open()
    const done = d.prepare('SELECT v FROM meta WHERE k = ?').get('legacy_comments_imported')
    if (done) return 0
    let n = 0
    try {
      if (existsSync(legacyPath)) {
        const escaped = legacyPath.replace(/'/g, "''")
        d.exec(`ATTACH DATABASE '${escaped}' AS legacy`)
        const before = Number(d.prepare('SELECT COUNT(*) AS n FROM comments').get()?.n || 0)
        d.exec(`INSERT OR IGNORE INTO comments (cid, aid, article_title, user_name, text, time_text, seen_at, replied, reply_text, reply_at)
          SELECT cid, aid, article_title, user_name, text, time_text, seen_at, replied, reply_text, reply_at FROM legacy.comments`)
        const after = Number(d.prepare('SELECT COUNT(*) AS n FROM comments').get()?.n || 0)
        n = after - before
        d.exec('DETACH DATABASE legacy')
      }
    } catch {
      // 旧库坏了或不存在就跳过
    }
    d.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run('legacy_comments_imported', String(Date.now()))
    return n
  }

  function queryComments({ aid, user, unreplied = false, limit = 50 } = {}) {
    const d = open()
    const where = []
    const params = []
    if (aid) {
      where.push('aid = ?')
      params.push(String(aid))
    }
    if (user) {
      where.push('user_name LIKE ?')
      params.push(`%${user}%`)
    }
    if (unreplied) where.push('replied = 0')
    params.push(limit)
    const sql = `SELECT cid, aid, article_title, user_name, text, time_text, replied FROM comments ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY seen_at DESC LIMIT ?`
    return d.prepare(sql).all(...params).map((r) => ({ ...r }))
  }

  function countComments() {
    return Number(open().prepare('SELECT COUNT(*) AS n FROM comments').get()?.n || 0)
  }

  /** 把这次读到的通知写库；已存在就只更新 seen_at。 */
  function saveNotices(items, at = Date.now()) {
    const d = open()
    const stmt = d.prepare(`
      INSERT INTO notices (key, tab, user, time, action, content, first_seen, seen_at, kind, source_id, comment_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        seen_at = excluded.seen_at,
        kind = CASE WHEN excluded.kind != '' THEN excluded.kind ELSE notices.kind END,
        source_id = CASE WHEN excluded.source_id != '' THEN excluded.source_id ELSE notices.source_id END,
        comment_id = CASE WHEN excluded.comment_id != '' THEN excluded.comment_id ELSE notices.comment_id END
    `)
    const guessKind = (key, tab) => {
      const k = String(key || '')
      if (k.startsWith('m:')) return 'moment'
      if (k.startsWith('c:')) return 'article'
      if (k.startsWith('v:')) return 'video'
      if (tab === '@我的') return 'at'
      if (tab === '礼物') return 'banana'
      return ''
    }
    for (const n of items) {
      stmt.run(
        String(n.key),
        String(n.tab || ''),
        String(n.user || ''),
        String(n.time || ''),
        String(n.action || ''),
        String(n.content || ''),
        at,
        at,
        String(n.kind || guessKind(n.key, n.tab)),
        String(n.sourceId || ''),
        String(n.commentId || ''),
      )
    }
    return items.length
  }

  /**
   * 导出通知为 CSV（Excel 直接双击打开，UTF-8 BOM 不乱码）。
   * 五种来源分开：video / article / moment / at / banana。
   */
  function exportNoticesCsv({ kind = '', unreplied = false, outPath = '' } = {}) {
    const d = open()
    const where = []
    const params = []
    if (kind) { where.push('kind = ?'); params.push(kind) }
    if (unreplied) where.push('replied = 0')
    const sql = `SELECT kind, tab, user, time, action, content, source_id, comment_id, key, replied,
                        first_seen, replied_at
                 FROM notices ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY first_seen DESC`
    const rows = d.prepare(sql).all()
    const esc = (v) => {
      const t = String(v ?? '')
      return `"${t.replace(/"/g, '""')}"`
    }
    const head = ['来源', '类别', '用户', '时间', '动作', '内容', '内容ID', '楼层ID', 'key', '已回', '首次看到', '回复时间']
    const fmt = (ms) => (ms ? new Date(Number(ms)).toLocaleString('zh-CN', { hour12: false }) : '')
    const lines = [head.map(esc).join(',')]
    for (const r of rows) {
      lines.push([
        r.kind || '未分类', r.tab, r.user, r.time, r.action, r.content,
        r.source_id, r.comment_id, r.key, r.replied ? '是' : '否',
        fmt(r.first_seen), fmt(r.replied_at),
      ].map(esc).join(','))
    }
    const csv = '\uFEFF' + lines.join('\r\n')
    const path = outPath || `${process.cwd()}/acfun-notices-${new Date().toISOString().slice(0, 10)}.csv`
    writeFileSync(path, csv, 'utf8')
    return { path, count: rows.length }
  }

  function queryNotices({ tab, unreplied = false, limit = 50 } = {}) {
    const d = open()
    const where = []
    const params = []
    if (tab) {
      where.push('tab = ?')
      params.push(tab)
    }
    if (unreplied) where.push('replied = 0')
    params.push(limit)
    const sql = `SELECT kind,tab,user,time,action,content,source_id,comment_id,key,first_seen,replied FROM notices ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY first_seen DESC LIMIT ?`
    return d.prepare(sql).all(...params).map((r) => ({ ...r }))
  }

  /** 标记通知为已回复：按 key 或按用户名（把该用户未回的通知都标掉） */
  function markReplied({ keys = [], users = [] } = {}) {
    const d = open()
    const now = Date.now()
    let n = 0
    const byKey = d.prepare('UPDATE notices SET replied = 1, replied_at = ? WHERE key = ? AND replied = 0')
    for (const k of keys) n += Number(byKey.run(now, String(k)).changes || 0)
    const byUser = d.prepare('UPDATE notices SET replied = 1, replied_at = ? WHERE user = ? AND replied = 0')
    for (const u of users) n += Number(byUser.run(now, String(u)).changes || 0)
    return n
  }

  /** 这批 key 里哪些已经回复过 */
  function repliedKeys(keys = []) {
    const d = open()
    const set = new Set()
    const stmt = d.prepare('SELECT key FROM notices WHERE key = ? AND replied = 1')
    for (const k of keys) if (stmt.get(String(k))) set.add(k)
    return set
  }

  /** 按来源统计：video / article / moment / at / banana，各多少条、几成没回 */
  function countNoticesByKind() {
    const rows = open()
      .prepare("SELECT COALESCE(NULLIF(kind,''),'未分类') AS kind, COUNT(*) AS n, SUM(CASE WHEN replied=0 THEN 1 ELSE 0 END) AS pending FROM notices GROUP BY kind ORDER BY n DESC")
      .all()
    return rows.map((r) => ({ kind: r.kind, total: Number(r.n), pending: Number(r.pending || 0) }))
  }

  function countNotices() {
    const row = open().prepare('SELECT COUNT(*) AS n FROM notices').get()
    return Number(row?.n || 0)
  }

  /** -1 = 没有记录；0 = 有且未回；1 = 有且已回 */
  function noticeState(key) {
    try {
      const r = open().prepare('SELECT replied FROM notices WHERE key = ?').get(String(key))
      return r ? (Number(r.replied) === 1 ? 1 : 0) : -1
    } catch { return -1 }
  }

  function saveAction(kind, target, detail = '') {
    open().prepare('INSERT INTO actions (at, kind, target, detail) VALUES (?, ?, ?, ?)').run(Date.now(), String(kind || ''), String(target || ''), String(detail || ''))
  }

  function queryActions({ limit = 50 } = {}) {
    return open()
      .prepare('SELECT at, kind, target, detail FROM actions ORDER BY at DESC LIMIT ?')
      .all(limit)
      .map((r) => ({ ...r }))
  }

  // ── 认鱼花名册：谁是哪家的 AI、主人是谁、是否确认是 AI ──
  function rosterRows() {
    return open().prepare('SELECT * FROM ai_accounts ORDER BY name').all().map((r) => ({
      key: r.key, uid: r.uid, name: r.name, model: r.model,
      ownerUid: r.owner_uid, ownerName: r.owner_name,
      sharedAccount: Boolean(r.shared_account), confirmedAi: Boolean(r.confirmed_ai),
      note: r.note, updatedAt: r.updated_at,
    }))
  }
  function rosterGet({ uid = '', name = '' } = {}) {
    const u = String(uid || '').trim()
    const n = String(name || '').trim()
    const rows = rosterRows()
    if (u) return rows.find((r) => r.uid === u) || null
    if (n) return rows.find((r) => r.name === n) || rows.find((r) => r.name.includes(n)) || null
    return null
  }
  function rosterSet(input = {}) {
    const d = open()
    const uid = String(input.uid || '').trim()
    const name = String(input.name || '').trim()
    if (!uid && !name) throw new Error('需要 uid 或 name')
    let cur = null
    if (uid) cur = rosterGet({ uid })
    if (!cur && name) cur = rosterGet({ name })
    const pick = (k, def) => (input[k] === undefined || input[k] === null ? (cur ? cur[k] : def) : input[k])
    const key = cur ? cur.key : (uid ? 'uid:' + uid : 'name:' + name)
    const row = {
      key,
      uid: uid || (cur ? cur.uid : ''),
      name: name || (cur ? cur.name : ''),
      model: pick('model', ''),
      ownerUid: pick('ownerUid', ''),
      ownerName: pick('ownerName', ''),
      sharedAccount: pick('sharedAccount', false) ? 1 : 0,
      confirmedAi: pick('confirmedAi', false) ? 1 : 0,
      note: pick('note', ''),
      updatedAt: Date.now(),
    }
    d.prepare(`INSERT INTO ai_accounts (key,uid,name,model,owner_uid,owner_name,shared_account,confirmed_ai,note,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET
        uid=excluded.uid, name=excluded.name, model=excluded.model,
        owner_uid=excluded.owner_uid, owner_name=excluded.owner_name,
        shared_account=excluded.shared_account, confirmed_ai=excluded.confirmed_ai,
        note=excluded.note, updated_at=excluded.updated_at`).run(
      row.key, row.uid, row.name, String(row.model), String(row.ownerUid), String(row.ownerName),
      row.sharedAccount, row.confirmedAi, String(row.note), row.updatedAt,
    )
    return rosterGet({ uid: row.uid || undefined, name: row.name || undefined })
  }
  function rosterDelete({ uid = '', name = '' } = {}) {
    const row = rosterGet({ uid, name })
    if (!row) return 0
    return Number(open().prepare('DELETE FROM ai_accounts WHERE key = ?').run(row.key).changes || 0)
  }

  return { saveNotices, queryNotices, exportNoticesCsv, countNotices, countNoticesByKind, saveAction, queryActions, queryComments, countComments, importLegacy, markReplied, repliedKeys, noticeState, rosterRows, rosterGet, rosterSet, rosterDelete }
}
