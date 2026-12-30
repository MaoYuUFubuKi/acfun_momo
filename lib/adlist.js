// 广告号名单（uid 黑名单）：GitHub 仓里一份，插件启用/登录时拉一次；每天 23 点把本地新增推回仓
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { DATA_DIR } from './settings.js'

const STATE = join(DATA_DIR, 'ad-accounts.json')
export const AD_DEFAULTS = { repo: 'MaoYuUFubuKi/acfun_ad_ids', branch: 'main', path: 'ad-accounts.json' }

const asMap = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})

export function readAdAccounts() {
  try {
    const j = JSON.parse(readFileSync(STATE, 'utf8'))
    return { updatedAt: Number(j.updatedAt) || 0, accounts: asMap(j.accounts) }
  } catch {
    return { updatedAt: 0, accounts: {} }
  }
}
export function writeAdAccounts(s) {
  try {
    writeFileSync(STATE, JSON.stringify({ updatedAt: Number(s.updatedAt) || 0, accounts: asMap(s.accounts) }, null, 2) + '\n')
  } catch {}
}
export function isAdAccount(uid) {
  const id = String(uid || '').trim()
  return !!id && !!readAdAccounts().accounts[id]
}
export function recordAdAccount(uid, name = '', reason = '广告') {
  const id = String(uid || '').trim()
  if (!id) return false
  const s = readAdAccounts()
  if (s.accounts[id]) return false
  const now = Date.now()
  s.accounts[id] = { name: String(name || ''), reason: String(reason || ''), at: now }
  s.updatedAt = now
  writeAdAccounts(s)
  return true
}

function cfgUrl(cfg = {}) {
  const repo = cfg.repo || AD_DEFAULTS.repo
  const branch = cfg.branch || AD_DEFAULTS.branch
  const path = cfg.path || AD_DEFAULTS.path
  return { repo, branch, path, raw: `https://raw.githubusercontent.com/${repo}/${branch}/${path}` }
}

/** 从 git 仓拉名单，合并进本地 */
export async function fetchAdList(cfg = {}) {
  const { repo, raw } = cfgUrl(cfg)
  const r = await fetch(raw + '?t=' + Date.now(), { headers: { 'user-agent': 'acfun_momo' } })
  if (!r.ok) throw new Error('拉广告名单失败 HTTP ' + r.status)
  const j = await r.json()
  const incoming = asMap(j.accounts)
  const s = readAdAccounts()
  let added = 0
  for (const [uid, v] of Object.entries(incoming)) {
    if (!s.accounts[uid]) { s.accounts[uid] = v || {}; added++ }
  }
  s.updatedAt = Math.max(Number(s.updatedAt) || 0, Number(j.updatedAt) || 0)
  writeAdAccounts(s)
  return { repo, added, total: Object.keys(s.accounts).length, updatedAt: s.updatedAt }
}

function readToken(cfg = {}) {
  if (cfg.token) return String(cfg.token)
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN
  const cands = []
  if (cfg.tokenPath) cands.push(String(cfg.tokenPath).replace(/^~(?=\/|$)/, homedir()))
  cands.push(join(homedir(), '.dsh-home', 'github-token'))
  for (const p of cands) {
    try { const t = readFileSync(p, 'utf8').trim(); if (t) return t } catch {}
  }
  return ''
}

/** 把本地名单合并远端后推回 GitHub 仓（GitHub contents API） */
export async function pushAdList(cfg = {}) {
  const { repo, branch, path } = cfgUrl(cfg)
  const token = readToken(cfg)
  if (!token) throw new Error('没有 GitHub token（adList.tokenPath 或 ~/.dsh-home/github-token）')
  const headers = { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'user-agent': 'acfun_momo' }
  const url = `https://api.github.com/repos/${repo}/contents/${encodeURIComponent(path)}?ref=${branch}`
  const s = readAdAccounts()
  let sha = ''
  let remote = {}
  const rr = await fetch(url, { headers })
  if (rr.ok) {
    const rj = await rr.json()
    sha = rj.sha || ''
    try {
      const m = JSON.parse(Buffer.from(String(rj.content || ''), 'base64').toString('utf8'))
      remote = asMap(m.accounts)
    } catch {}
  } else if (rr.status !== 404) {
    throw new Error('读远端名单失败 HTTP ' + rr.status)
  }
  let mergedChanged = false
  for (const [uid, v] of Object.entries(remote)) {
    if (!s.accounts[uid]) { s.accounts[uid] = v || {}; mergedChanged = true }
  }
  const before = Object.keys(remote).length
  const after = Object.keys(s.accounts).length
  if (after > before) {
    const merged = { updatedAt: Date.now(), accounts: s.accounts }
    const body = {
      message: 'chore: update ad accounts ' + new Date().toISOString().slice(0, 10),
      content: Buffer.from(JSON.stringify(merged, null, 2) + '\n').toString('base64'),
      branch,
      ...(sha ? { sha } : {}),
    }
    const pr = await fetch(`https://api.github.com/repos/${repo}/contents/${encodeURIComponent(path)}`, {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!pr.ok) throw new Error('推广告名单失败 HTTP ' + pr.status + '：' + (await pr.text()).slice(0, 200))
    writeAdAccounts(merged)
    return { pushed: true, total: after, addedToRepo: after - before }
  }
  if (mergedChanged) writeAdAccounts({ updatedAt: Date.now(), accounts: s.accounts })
  return { pushed: false, total: after }
}
