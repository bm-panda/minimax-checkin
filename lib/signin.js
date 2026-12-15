// lib/signin.js — MiniMax Code 签到接口
//
//   GET  <matrix>/minimax-cloud/api/v1/signin/status?timezone_id=<IANA>
//   POST <matrix>/minimax-cloud/api/v1/signin/claim?timezone_id=<IANA>
//
// 两个接口都要 Authorization: Bearer <access token>。
// 2026-11-26 起网关要求请求签名：
//   x-timestamp = unix 秒
//   x-signature = md5('<x-timestamp>' + SIGN_SALT + '<请求体原文>')，GET 请求体为空串

import { createHash } from 'node:crypto'
import { matrixOrigin } from './paths.js'

const SIGN_SALT = 'I*7Cf%WZ#S&%1RlZJ&C2'

export function signRequest({ timestamp = Math.floor(Date.now() / 1000), body = '' } = {}) {
  const signature = createHash('md5').update(`${timestamp}${SIGN_SALT}${body}`).digest('hex')
  return { 'x-timestamp': String(timestamp), 'x-signature': signature }
}

export const DAY_STATUS = { upcoming: 1, claimable: 2, claimed: 3, disabled: 4 }
export const CLAIM_RESULT = { claimed: 1, alreadyClaimed: 2 }

export class SigninError extends Error {
  constructor(code, message, detail) {
    super(message)
    this.code = code
    this.detail = detail
  }
}

function statusUrl(origin, timeZone) {
  return `${origin}/minimax-cloud/api/v1/signin/status?timezone_id=${encodeURIComponent(timeZone)}`
}

function claimUrl(origin, timeZone) {
  return `${origin}/minimax-cloud/api/v1/signin/claim?timezone_id=${encodeURIComponent(timeZone)}`
}

const HEADERS = {
  accept: 'application/json',
  'user-agent': 'MiniMaxCode',
  'x-mavis-desktop-channel': 'desktop',
}

/** 把服务端的错误原文挤成一句话，方便定位 */
function reason(text, status) {
  const raw = String(text || '').trim().replace(/\s+/g, ' ')
  if (!raw) return status === 401 ? '（服务端拒绝这个 token，且没给原因）' : '（服务端没给原因）'
  let message = raw
  try {
    const json = JSON.parse(raw)
    message = json.error || (json.base_resp && json.base_resp.status_msg) || json.message || raw
  } catch { /* 非 JSON 就用原文 */ }
  return `（服务端：${String(message).slice(0, 120)}）`
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])

/**
 * 自己跟跳转，而不是让 fetch 跟。
 * 跨源重定向时 fetch 会剥掉 Authorization，导致落到服务端的是没带 token 的请求，
 * 只回一个空体 401。这里每跳都重新带上 token 与签名。
 */
async function fetchKeepingAuth(url, init, { timeoutMs = 20_000, maxHops = 3 } = {}) {
  let target = url
  let method = init.method || 'GET'
  let body = init.body
  for (let hop = 0; hop <= maxHops; hop += 1) {
    const headers = { ...init.headers }
    if (method === 'POST') headers['content-type'] = 'application/json'
    else delete headers['content-type']
    Object.assign(headers, signRequest({ body: method === 'POST' ? String(body ?? '{}') : '' }))
    const response = await fetch(target, {
      ...init,
      method,
      ...(method === 'POST' ? { body } : {}),
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!REDIRECT_STATUS.has(response.status)) return response
    const location = response.headers.get('location')
    if (!location) return response
    await response.text().catch(() => {})
    target = new URL(location, target).href
    if (response.status === 303 && method === 'POST') { method = 'GET'; body = undefined }
  }
  throw new SigninError('REDIRECT_LOOP', `签到接口反复跳转（${url} → ${target}）`)
}

async function call(url, { method = 'GET', token, body, timeoutMs = 20_000 } = {}) {
  const payload = method === 'POST' ? (body ?? '{}') : ''
  const response = await fetchKeepingAuth(url, {
    method,
    headers: {
      ...HEADERS,
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      authorization: `Bearer ${token}`,
    },
    ...(method === 'POST' ? { body: payload } : {}),
  }, { timeoutMs })
  const text = await response.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
  if (!response.ok) {
    throw new SigninError('HTTP_ERROR', `签到接口返回 HTTP ${response.status}${reason(text, response.status)}`, text.slice(0, 300))
  }
  if (!json) {
    throw new SigninError('BAD_RESPONSE', '签到接口返回的不是 JSON', text.slice(0, 300))
  }
  const base = json.base_resp || {}
  const code = typeof base.status_code === 'number' ? base.status_code : 0
  if (code !== 0) {
    throw new SigninError('API_ERROR', base.status_msg || `签到接口报错（${code}）`, { statusCode: code, base })
  }
  if (!json.data || typeof json.data !== 'object') {
    throw new SigninError('BAD_RESPONSE', '签到接口没有返回 data')
  }
  return json.data
}

/** 一周签到表校验 + 归一化 */
export function normalizePanel(panel) {
  const days = Array.isArray(panel && panel.days) ? panel.days : []
  const list = days.map(day => ({
    dayNo: Number(day.day_no) || 0,
    points: Number(day.points) || 0,
    bonusPoints: Number(day.bonus_points) || 0,
    status: Number(day.status) || DAY_STATUS.disabled,
    isToday: Boolean(day.is_today),
  })).sort((a, b) => a.dayNo - b.dayNo)
  const today = list.find(day => day.isToday) || null
  return {
    scene: Number(panel && panel.scene) || 0,
    days: list,
    today,
    claimable: list.some(day => day.status === DAY_STATUS.claimable),
    claimedDays: list.filter(day => day.status === DAY_STATUS.claimed).length,
    totalPoints: list.filter(day => day.status === DAY_STATUS.claimed)
      .reduce((sum, day) => sum + day.points + day.bonusPoints, 0),
  }
}

/** 读签到面板 */
export async function fetchPanel({ buildEnv, region, token, timeZone, timeoutMs } = {}) {
  const origin = matrixOrigin(buildEnv, region)
  const tz = timeZone || 'Asia/Shanghai'
  const data = await call(statusUrl(origin, tz), { token, timeoutMs })
  return { panel: normalizePanel(data), timeZone: tz, origin }
}

/** 领今天的分 */
export async function claim({ buildEnv, region, token, timeZone, timeoutMs } = {}) {
  const origin = matrixOrigin(buildEnv, region)
  const tz = timeZone || 'Asia/Shanghai'
  const data = await call(claimUrl(origin, tz), { method: 'POST', token, timeoutMs })
  const result = Number(data.claim_result) || 0
  return {
    claimResult: result,
    claimed: result === CLAIM_RESULT.claimed,
    alreadyClaimed: result === CLAIM_RESULT.alreadyClaimed,
    claimId: typeof data.claim_id === 'string' ? data.claim_id : '',
    dayNo: Number(data.day_no) || 0,
    points: Number(data.points) || 0,
    expireAtMs: Number(data.expire_at_ms) || 0,
    panel: data.panel ? normalizePanel(data.panel) : null,
    timeZone: tz,
  }
}

/** 一句话描述今天的状态 */
export function describePanel(panel) {
  if (!panel || !panel.days.length) return '签到表读不出来'
  const today = panel.today
  if (!today) return '签到表里没有今天'
  if (today.status === DAY_STATUS.claimed) {
    return `今天（第 ${today.dayNo} 天）已经签过了，+${today.points + today.bonusPoints} 分`
  }
  if (today.status === DAY_STATUS.claimable) {
    return `今天（第 ${today.dayNo} 天）可以领 ${today.points + today.bonusPoints} 分`
  }
  return `今天（第 ${today.dayNo} 天）现在不可领（status=${today.status}）`
}
