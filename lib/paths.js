// lib/paths.js — 本机 MiniMax Code 的目录约定（只读定位）
//
// MiniMax Code 把登录凭据放在：
//   <dataDir>/auth/<buildEnv>/<region>/mcode-public/auth.json
// 其中 dataDir 默认是 ~/.minimax（旧版本是 ~/.mavis）。

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const CLIENT_ID = 'mcode-public'
export const OAUTH_SCOPES = ['agent.default']
export const OAUTH_AUDIENCE = 'agent-backend'

/** MiniMax Code 的数据目录：参数指定优先，否则 ~/.minimax / ~/.mavis */
export function minimaxDataDir(env = process.env, override = '') {
  const custom = String(override || '').trim()
  if (custom) return custom
  const fromEnv = String(env.MINIMAX_DATA_DIR || '').trim()
  if (fromEnv) return fromEnv
  const home = env.HOME || homedir()
  for (const name of ['.minimax', '.mavis']) {
    const dir = join(home, name)
    if (existsSync(dir)) return dir
  }
  return join(home, '.minimax')
}

export function authHome(dataDir = minimaxDataDir()) {
  return join(dataDir, 'auth')
}

/** 凭据记录的 account 字段（sha256 前 32 字节的 base64url） */
export function credentialAccount(auth = authHome()) {
  return createHash('sha256').update(`${auth}\0${CLIENT_ID}`).digest('base64url')
}

/** 凭据记录的 key：service\0account */
export function credentialKey(buildEnv, region, auth = authHome()) {
  return `com.minimax.mcode.oauth.${buildEnv}.${region}\0${credentialAccount(auth)}`
}

/** 一个命名空间（buildEnv + region）下的所有路径 */
export function namespacePaths({ buildEnv, region }, dataDir = minimaxDataDir()) {
  const auth = authHome(dataDir)
  const home = join(auth, buildEnv, region, CLIENT_ID)
  return {
    authHome: auth,
    home,
    credentialPath: join(home, 'auth.json'),
    statePath: join(home, 'auth-state.json'),
    lockPath: join(home, 'auth.lock'),
  }
}

/** 找出本机已登录的命名空间（auth/<buildEnv>/<region>/mcode-public/） */
export async function listNamespaces(dataDir = minimaxDataDir()) {
  const auth = authHome(dataDir)
  const out = []
  let envs = []
  try {
    envs = await readdir(auth)
  } catch {
    return out
  }
  for (const buildEnv of envs) {
    if (!/^[a-z]+$/i.test(buildEnv)) continue
    let regions = []
    try {
      regions = await readdir(join(auth, buildEnv))
    } catch {
      continue
    }
    for (const region of regions) {
      if (region !== 'cn' && region !== 'en') continue
      const paths = namespacePaths({ buildEnv, region }, dataDir)
      if (existsSync(paths.credentialPath) || existsSync(paths.statePath)) {
        out.push({ buildEnv, region, ...paths })
      }
    }
  }
  return out
}

/** Matrix 网关（签到接口挂在它下面）按 region 分 */
export const MATRIX_ORIGINS = {
  cn: { prod: 'https://agent.minimax.cn', staging: 'https://matrix-pre.xaminim.com', test: 'https://matrix-test.xaminim.com' },
  en: { prod: 'https://agent.minimax.io', staging: 'https://matrix-overseas-pre.xaminim.com', test: 'https://matrix-overseas-test.xaminim.com' },
}

/** OAuth 服务器（刷新 token）按 region 分 */
export const ACCOUNT_ORIGINS = {
  cn: { prod: 'https://account.minimax.cn', staging: 'https://account-pre.xaminim.com', test: 'https://account-test.xaminim.com' },
  en: { prod: 'https://account.minimax.io', staging: 'https://account-overseas-pre.xaminim.com', test: 'https://account-overseas-test.xaminim.com' },
}

export function matrixOrigin(buildEnv, region) {
  const table = MATRIX_ORIGINS[region] || MATRIX_ORIGINS.en
  return table[buildEnv] || table.prod
}

export function accountOrigin(buildEnv, region) {
  const table = ACCOUNT_ORIGINS[region] || ACCOUNT_ORIGINS.en
  return table[buildEnv] || table.prod
}
