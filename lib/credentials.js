// lib/credentials.js — 读写 MiniMax Code 的登录凭据
//
// 读：从 auth.json 里取 access token / refresh token。
// 续期：access token 快过期时用 refresh token 换新的，并写回 auth.json / auth-state.json。
// MiniMax Code 的 refresh token 是一次性的，换一次就作废，所以必须写回，
// 否则用户下次打开桌面端会被要求重新登录。

import { mkdir, open, readFile, rename, rm, stat, utimes, writeFile, chmod } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'
import {
  CLIENT_ID, OAUTH_AUDIENCE, OAUTH_SCOPES, accountOrigin, credentialKey,
} from './paths.js'

const FILE_SCHEMA_VERSION = 1
const STATE_SCHEMA_VERSION = 2
const STALE_LOCK_MS = 30_000
const LOCK_WAIT_MS = 15_000

export class CredentialError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** 目录 0700、文件 0600；App 会检查，权限太宽会拒绝读 */
async function ensurePrivateDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  try { await chmod(dir, 0o700) } catch { /* 不是自己的就算了 */ }
}

async function writePrivateFile(file, text) {
  await ensurePrivateDir(dirname(file))
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  const handle = await open(tmp, 'w', 0o600)
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(tmp, file)
  try { await chmod(file, 0o600) } catch { /* 同上 */ }
}

// ── 跨进程锁：和 App 的 proper-lockfile 兼容（都锁 <auth.lock>.lock 目录） ──

async function withAuthLock(lockPath, fn) {
  const lockDir = `${lockPath}.lock`
  await ensurePrivateDir(dirname(lockPath))
  try { await writeFile(lockPath, '', { flag: 'a', mode: 0o600 }) } catch { /* 存在就行 */ }

  const deadline = Date.now() + LOCK_WAIT_MS
  let held = false
  while (!held) {
    try {
      await mkdir(lockDir, { mode: 0o700 })
      held = true
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      try {
        const info = await stat(lockDir)
        if (Date.now() - info.mtimeMs > STALE_LOCK_MS) {
          await rm(lockDir, { recursive: true, force: true })
          continue
        }
      } catch { continue }
      if (Date.now() > deadline) {
        throw new CredentialError('AUTH_LOCK_TIMEOUT', 'MiniMax Code 的登录凭据正被占用（auth.lock），稍后再试')
      }
      await new Promise(r => setTimeout(r, 60 + Math.floor(Math.random() * 120)))
    }
  }

  const heartbeat = setInterval(() => {
    utimes(lockDir, new Date(), new Date()).catch(() => {})
  }, 10_000)
  heartbeat.unref?.()

  try {
    return await fn()
  } finally {
    clearInterval(heartbeat)
    await rm(lockDir, { recursive: true, force: true }).catch(() => {})
  }
}

// ── 读 ──

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw new CredentialError('AUTH_STORE_CORRUPT', `${file} 读不出来：${error.message}`)
  }
}

/**
 * 在 records 里挑出这个命名空间的那条。
 * 正常 key 是算出来的（service\0base64url(sha256("<authHome>\0mcode-public"))），
 * 但凭据从别的机器拷来时路径变了 key 会对不上，所以再按 service 前缀兜底。
 */
export function pickRecord(records, buildEnv, region, authHome) {
  const exact = credentialKey(buildEnv, region, authHome)
  if (records[exact] && typeof records[exact] === 'object') {
    return { key: exact, raw: records[exact], matched: 'exact' }
  }
  const service = `com.minimax.mcode.oauth.${buildEnv}.${region}\0`
  const candidates = Object.entries(records)
    .filter(([key, value]) => key.startsWith(service) && value && typeof value === 'object'
      && typeof value.accessToken === 'string' && value.accessToken)
    .sort((a, b) => (Number(b[1].generation) || 0) - (Number(a[1].generation) || 0))
  if (!candidates.length) return null
  return { key: candidates[0][0], raw: candidates[0][1], matched: 'prefix' }
}

/** 读一个命名空间的凭据；没有登录返回 null */
export async function readCredential(ns) {
  const payload = await readJson(ns.credentialPath)
  if (!payload || typeof payload !== 'object') return null
  const records = payload.records
  if (!records || typeof records !== 'object') return null
  const picked = pickRecord(records, ns.buildEnv, ns.region, ns.authHome)
  if (!picked) return null
  const raw = picked.raw
  if (typeof raw.accessToken !== 'string' || !raw.accessToken) return null
  return {
    accessToken: raw.accessToken,
    refreshToken: typeof raw.refreshToken === 'string' ? raw.refreshToken : '',
    expiresAtMs: Number(raw.expiresAtMs) || 0,
    generation: Number(raw.generation) || 0,
    loginEpoch: typeof raw.loginEpoch === 'string' ? raw.loginEpoch : '',
    scopes: Array.isArray(raw.scopes) ? raw.scopes : OAUTH_SCOPES,
    audience: raw.audience || OAUTH_AUDIENCE,
    tokenType: raw.tokenType || 'Bearer',
    clientId: raw.clientId || CLIENT_ID,
  }
}

export async function readState(ns) {
  return readJson(ns.statePath)
}

// ── 写（必须在锁里） ──

async function writeCredentialUnlocked(ns, credential) {
  const payload = (await readJson(ns.credentialPath)) || { schemaVersion: FILE_SCHEMA_VERSION, records: {} }
  if (payload.schemaVersion !== FILE_SCHEMA_VERSION || !payload.records) {
    payload.schemaVersion = FILE_SCHEMA_VERSION
    payload.records = payload.records && typeof payload.records === 'object' ? payload.records : {}
  }
  const existing = pickRecord(payload.records, ns.buildEnv, ns.region, ns.authHome)
  const key = existing ? existing.key : credentialKey(ns.buildEnv, ns.region, ns.authHome)
  payload.records[key] = {
    schemaVersion: 1,
    accessToken: credential.accessToken,
    refreshToken: credential.refreshToken,
    tokenType: 'Bearer',
    clientId: CLIENT_ID,
    scopes: credential.scopes && credential.scopes.length ? credential.scopes : OAUTH_SCOPES,
    audience: OAUTH_AUDIENCE,
    expiresAtMs: credential.expiresAtMs,
    generation: credential.generation,
    ...(credential.loginEpoch ? { loginEpoch: credential.loginEpoch } : {}),
  }
  await writePrivateFile(ns.credentialPath, `${JSON.stringify(payload, null, 2)}\n`)

  // 状态文件必须跟着走，否则 App 认为代次对不上，要求重新登录
  const state = (await readJson(ns.statePath)) || {}
  const loginEpoch = credential.loginEpoch || (typeof state.loginEpoch === 'string' ? state.loginEpoch : '')
  const next = {
    schemaVersion: STATE_SCHEMA_VERSION,
    status: 'authenticated',
    storeKind: 'file',
    clientId: CLIENT_ID,
    scopes: OAUTH_SCOPES,
    audience: OAUTH_AUDIENCE,
    buildEnv: ns.buildEnv,
    region: ns.region,
    generation: credential.generation,
    ...(credential.expiresAtMs ? { expiresAtMs: credential.expiresAtMs } : {}),
    ...(loginEpoch ? { loginEpoch } : {}),
  }
  await writePrivateFile(ns.statePath, `${JSON.stringify(next, null, 2)}\n`)
  return next
}

// ── OAuth 续期 ──

async function postForm(url, fields, { headers = {}, timeoutMs = 20_000 } = {}) {
  const body = new URLSearchParams(fields).toString()
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'MiniMaxCode',
      ...headers,
    },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  })
  let json = null
  const text = await response.text()
  try { json = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
  return { ok: response.ok, status: response.status, body: json, text }
}

function grantFrom(body, previousRefreshToken) {
  const accessToken = typeof body.access_token === 'string' ? body.access_token : ''
  const refreshToken = typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : previousRefreshToken
  const expiresIn = Number(body.expires_in) || 0
  if (!accessToken || !refreshToken || !expiresIn) {
    throw new CredentialError('OAUTH_BAD_GRANT', 'OAuth 返回的 token 不完整')
  }
  const scopes = String(body.scope || '').split(/\s+/).filter(Boolean)
  return {
    accessToken,
    refreshToken,
    expiresAtMs: Date.now() + expiresIn * 1000,
    scopes: scopes.length ? scopes : OAUTH_SCOPES,
  }
}

/** 用 refresh token 换一个新的 access token（RT 是一次性的，换完必须写回） */
export async function refreshCredential(ns, credential) {
  if (!credential.refreshToken) {
    throw new CredentialError('AUTH_NO_REFRESH_TOKEN', '登录凭据里没有 refresh token')
  }
  const url = `${accountOrigin(ns.buildEnv, ns.region)}/oauth2/token`
  const { ok, status, body } = await postForm(url, {
    grant_type: 'refresh_token',
    refresh_token: credential.refreshToken,
    client_id: CLIENT_ID,
    scope: OAUTH_SCOPES.join(' '),
    audience: OAUTH_AUDIENCE,
  })
  if (!ok) {
    const code = (body && body.error) || `HTTP_${status}`
    if (code === 'invalid_grant') {
      throw new CredentialError('AUTH_INVALID_GRANT', 'refresh token 已经失效，需要重新登录 MiniMax Code')
    }
    throw new CredentialError('OAUTH_REFRESH_FAILED', `刷新登录状态失败（${code}）`)
  }
  return grantFrom(body, credential.refreshToken)
}

/** access token 还能用多久（毫秒；负数表示已过期） */
export function msUntilExpiry(credential, now = Date.now()) {
  return (credential && credential.expiresAtMs ? credential.expiresAtMs : 0) - now
}

/**
 * 拿一个可用的 access token。
 * 快过期（默认留 5 分钟余量）就刷新并写回；刷新失败且还没真的过期就先用旧的。
 */
export async function usableCredential(ns, { minValidityMs = 5 * 60_000, force = false } = {}) {
  const current = await readCredential(ns)
  if (!current) {
    throw new CredentialError('AUTH_REQUIRED', '这个区域还没有 MiniMax Code 的登录状态')
  }
  const remaining = msUntilExpiry(current)
  if (!force && remaining > minValidityMs) {
    return { credential: current, refreshed: false }
  }
  return withAuthLock(ns.lockPath, async () => {
    const fresh = await readCredential(ns)
    if (fresh && msUntilExpiry(fresh) > minValidityMs && fresh.accessToken !== current.accessToken) {
      return { credential: fresh, refreshed: false }
    }
    const base = fresh || current
    try {
      const grant = await refreshCredential(ns, base)
      const credential = {
        ...grant,
        generation: base.generation + 1,
        loginEpoch: base.loginEpoch,
      }
      await writeCredentialUnlocked(ns, credential)
      return { credential, refreshed: true }
    } catch (error) {
      if (msUntilExpiry(base) > 0 && error.code !== 'AUTH_INVALID_GRANT') {
        return { credential: base, refreshed: false, warning: error.message }
      }
      throw error
    }
  })
}
