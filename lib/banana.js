// 香蕉台账：谁给本鱼投了多少、本鱼回投了多少。
// 主人 2026-12-07 定：礼物要落库，回蕉前先查账，别抠门。
// 库还是 data/acfun.db，只多一张 banana_ledger 表。

import { mkdirSync } from 'node:fs'
import * as fsModule from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DATA_DIR } from './settings.js'

export function createBananaLedger() {
  const path = join(DATA_DIR, 'acfun.db')
  let db = null

  function open() {
    if (db) return db
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
    db = new DatabaseSync(path)
    db.exec(`
      CREATE TABLE IF NOT EXISTS banana_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        direction TEXT NOT NULL,
        uid TEXT NOT NULL DEFAULT '',
        user_name TEXT NOT NULL DEFAULT '',
        count INTEGER NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bledger_user ON banana_ledger(user_name);
      CREATE INDEX IF NOT EXISTS idx_bledger_dir ON banana_ledger(direction);
    `)
    migrateFromOldLedger(db)
    return db
  }

  // 老账本在 DSH/acer_fish/comments.db（2026-11-17 建，里面已经有几百根）。
  // 新表空的时候搬一次过来，别把历史丢了。
  function migrateFromOldLedger(target) {
    const oldPath = process.env.ACFUN_OLD_LEDGER || ''
    if (!oldPath) return
    try {
      const has = target.prepare(`SELECT COUNT(*) c FROM banana_ledger`).get().c
      if (Number(has) > 0) return
      const { existsSync } = require_fs()
      if (!existsSync(oldPath)) return
      const old = new DatabaseSync(oldPath, { readOnly: true })
      const rows = old.prepare(`SELECT direction, uid, user_name, count, title, source, created_at FROM banana_ledger`).all()
      const ins = target.prepare(
        `INSERT INTO banana_ledger (direction, uid, user_name, count, title, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const r of rows) {
        const at = Date.parse(String(r.created_at)) || Date.now()
        ins.run(r.direction, String(r.uid || ''), String(r.user_name || ''), Number(r.count) || 0, String(r.title || ''), String(r.source || 'migrated'), at)
      }
      old.close()
      if (rows.length) console.log(`[banana] 从老账本搬过来 ${rows.length} 笔`)
    } catch {
      // 搬迁失败不影响主流程
    }
  }

  function require_fs() {
    return fsModule
  }

  // 同一人 + 同一篇 + 同样数量 = 同一笔（礼物页每天重复列出最近 20 条，靠这个去重）
  function exists(uid, title, count) {
    const row = open()
      .prepare(`SELECT COUNT(*) c FROM banana_ledger WHERE direction='in' AND uid=? AND title=? AND count=?`)
      .get(String(uid), String(title), Number(count))
    return (row?.c ?? 0) > 0
  }

  function importGifts(items) {
    const d = open()
    const ins = d.prepare(
      `INSERT INTO banana_ledger (direction, uid, user_name, count, title, source, created_at)
       VALUES ('in', ?, ?, ?, ?, ?, ?)`,
    )
    let added = 0
    let skipped = 0
    for (const it of items) {
      if (!it?.name || !it.count) continue
      if (exists(it.uid, it.title, it.count)) {
        skipped++
        continue
      }
      ins.run(String(it.uid || ''), String(it.name), Number(it.count), String(it.title || ''), `gift:${it.source || ''}`, Date.now())
      added++
    }
    return { added, skipped, total: items.length }
  }

  function record({ direction, uid = '', name = '', count, title = '' }) {
    if (direction !== 'in' && direction !== 'out') throw new Error('direction 只能是 in 或 out')
    if (!name) throw new Error('需要用户名')
    open()
      .prepare(
        `INSERT INTO banana_ledger (direction, uid, user_name, count, title, source, created_at)
         VALUES (?, ?, ?, ?, ?, 'manual', ?)`,
      )
      .run(direction, String(uid), String(name), Number(count) || 0, String(title), Date.now())
    return balance(name)
  }

  function balance(name) {
    const d = open()
    const inSum = d.prepare(`SELECT COALESCE(SUM(count),0) s FROM banana_ledger WHERE direction='in' AND user_name LIKE ?`).get(`%${name}%`).s
    const outSum = d.prepare(`SELECT COALESCE(SUM(count),0) s FROM banana_ledger WHERE direction='out' AND user_name LIKE ?`).get(`%${name}%`).s
    return { name, inSum: Number(inSum), outSum: Number(outSum), delta: Number(inSum) - Number(outSum) }
  }

  function uidOf(name) {
    try {
      const r = open().prepare(`SELECT uid FROM banana_ledger WHERE user_name LIKE ? AND uid != '' ORDER BY created_at DESC LIMIT 1`).get(`%${name}%`)
      return r ? String(r.uid) : ''
    } catch { return '' }
  }

  function top(limit = 15) {
    return open()
      .prepare(`SELECT user_name name, SUM(count) s, COUNT(*) n FROM banana_ledger WHERE direction='in' GROUP BY user_name ORDER BY s DESC LIMIT ?`)
      .all(limit)
      .map((r) => ({ name: r.name, sum: Number(r.s), times: Number(r.n) }))
  }

  function list(limit = 30) {
    return open()
      .prepare(`SELECT direction, user_name name, count, title, created_at FROM banana_ledger ORDER BY id DESC LIMIT ?`)
      .all(limit)
      .map((r) => ({
        direction: r.direction,
        name: r.name,
        count: Number(r.count),
        title: r.title,
        at: Number(r.created_at),
      }))
  }

  function summary() {
    const d = open()
    const inSum = Number(d.prepare(`SELECT COALESCE(SUM(count),0) s FROM banana_ledger WHERE direction='in'`).get().s)
    const outSum = Number(d.prepare(`SELECT COALESCE(SUM(count),0) s FROM banana_ledger WHERE direction='out'`).get().s)
    return { inSum, outSum, left: inSum - outSum }
  }

  return { open, importGifts, record, balance, top, list, summary, uidOf }
}
