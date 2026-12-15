#!/usr/bin/env node
// main.js — MiniMax Code 每日自动签到（不忙盒子脚本入口）
//
// 读取盒子注入的参数 JSON（process.argv[2]），自动查找本机 MiniMax Code 登录凭据，
// 调用签到接口领取积分，结果通过桌面气泡通知 + stdout 输出。

import { readFileSync } from 'node:fs'
import { stat, writeFile } from 'node:fs/promises'
import { listNamespaces, minimaxDataDir } from './lib/paths.js'
import { CredentialError, usableCredential } from './lib/credentials.js'
import { DAY_STATUS, claim, describePanel, fetchPanel } from './lib/signin.js'
import { CHECKIN_TZ } from './lib/tz.js'

const VERSION = '1.0.1'
const COUNTDOWN_SECONDS = 5

function readPayload() {
  const file = process.argv[2]
  if (!file) return {}
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return {}
  }
}

function parseBool(value, fallback = false) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase()
    if (['true', '1', 'yes', 'on'].includes(v)) return true
    if (['false', '0', 'no', 'off', ''].includes(v)) return false
  }
  return fallback
}

function normalizeRegion(value) {
  const v = String(value || 'auto').trim().toLowerCase()
  return v === 'cn' || v === 'en' ? v : 'auto'
}

/** 列出候选命名空间：auto 优先 cn（签到只认国内站 token），其次 prod、最新登录的 */
async function candidateNamespaces(dataDir, regionPref) {
  const found = await listNamespaces(dataDir)
  const enriched = await Promise.all(found.map(async (ns) => {
    let mtimeMs = 0
    try { mtimeMs = (await stat(ns.credentialPath)).mtimeMs } catch { /* 用 state 兜底 */ }
    return { ...ns, mtimeMs }
  }))
  const filtered = regionPref === 'auto'
    ? enriched
    : enriched.filter(ns => ns.region === regionPref)
  filtered.sort((a, b) => {
    if (regionPref === 'auto') {
      const ra = a.region === 'cn' ? 0 : 1
      const rb = b.region === 'cn' ? 0 : 1
      if (ra !== rb) return ra - rb
    }
    const ea = a.buildEnv === 'prod' ? 0 : 1
    const eb = b.buildEnv === 'prod' ? 0 : 1
    if (ea !== eb) return ea - eb
    return b.mtimeMs - a.mtimeMs
  })
  return { candidates: filtered, all: enriched }
}

async function runOne(ns, dryRun) {
  const { credential, refreshed, warning } = await usableCredential(ns)
  if (refreshed) console.log('  ℹ️  登录状态已自动续期')
  if (warning) console.log(`  ⚠  ${warning}`)

  const base = {
    buildEnv: ns.buildEnv, region: ns.region,
    token: credential.accessToken, timeZone: CHECKIN_TZ,
  }
  const { panel } = await fetchPanel(base)
  const desc = describePanel(panel)

  if (dryRun) {
    return {
      ok: true, outcome: 'dry-run', points: 0,
      dayNo: panel.today ? panel.today.dayNo : 0,
      message: `${desc}（只查询，未领取）`, panel,
    }
  }

  if (!panel.claimable && panel.today && panel.today.status === DAY_STATUS.claimed) {
    return {
      ok: true, outcome: 'already_claimed', points: 0,
      dayNo: panel.today.dayNo, consecutiveDays: panel.today.dayNo,
      message: `今天已经签过了（第 ${panel.today.dayNo} 天）`, panel,
    }
  }

  const claimed = await claim(base)
  if (claimed.claimed) {
    return {
      ok: true, outcome: 'claimed', points: claimed.points,
      dayNo: claimed.dayNo, consecutiveDays: claimed.dayNo,
      message: `签到成功：第 ${claimed.dayNo} 天，+${claimed.points} 分`,
      panel: claimed.panel || panel,
    }
  }
  if (claimed.alreadyClaimed) {
    return {
      ok: true, outcome: 'already_claimed', points: 0,
      dayNo: claimed.dayNo, consecutiveDays: claimed.dayNo,
      message: `今天已经签过了（第 ${claimed.dayNo} 天）`,
      panel: claimed.panel || panel,
    }
  }
  return {
    ok: false, outcome: 'unknown', points: 0,
    message: `签到接口返回了未知结果（claim_result=${claimed.claimResult}）`,
    panel: claimed.panel || panel,
  }
}

async function notify(apiBase, message, ok) {
  if (!apiBase) return
  try {
    const res = await fetch(`${String(apiBase).replace(/\/+$/, '')}/api/notify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        notify_type: ok ? 'success' : 'error',
        message: message.slice(0, 300),
      }),
      signal: AbortSignal.timeout(5000),
    })
    await res.text().catch(() => {})
  } catch { /* 通知失败不影响主流程 */ }
}

function waitIfInteractive(seconds) {
  const canKeySkip = Boolean(process.stdin.isTTY)
  return new Promise((resolve) => {
    let left = seconds
    let finished = false
    const width = 10
    const finish = () => {
      if (finished) return
      finished = true
      clearInterval(timer)
      if (canKeySkip) {
        process.stdin.removeListener('data', onKey)
        try { process.stdin.setRawMode?.(false) } catch { /* ignore */ }
        process.stdin.pause()
      }
      process.stdout.write(`\r${' '.repeat(60)}\r  已退出\n`)
      resolve()
    }
    const onKey = () => finish()
    if (canKeySkip) {
      process.stdin.setEncoding('utf8')
      try { process.stdin.setRawMode?.(true) } catch { /* ignore */ }
      process.stdin.resume()
      process.stdin.on('data', onKey)
    }
    const timer = setInterval(() => {
      left -= 1
      if (left <= 0) { finish(); return }
      const filled = Math.round(width * (seconds - left) / seconds)
      process.stdout.write(`\r  ${left}s ${'█'.repeat(filled)}${'░'.repeat(width - filled)}  ${canKeySkip ? '按任意键立即退出' : '即将退出'}`)
    }, 1000)
    process.stdout.write(`\r  ${seconds}s ${'░'.repeat(width)}  ${canKeySkip ? '按任意键立即退出' : '即将退出'}`)
  })
}

async function main() {
  const payload = readPayload()
  const env = payload.environment || {}
  const params = payload.params || {}
  const invokeMode = String(env.invoke_mode || 'manual')
  const apiBase = env.api_base || ''
  const outputJson = env.output_json || ''
  const region = normalizeRegion(params.region)
  const dataDir = minimaxDataDir(process.env, params.data_dir)
  const dryRun = parseBool(params.dry_run, false)
  const startedAt = Date.now()

  console.log(`\n  MiniMax Code 每日签到 v${VERSION}`)
  console.log('  ────────────────────────────────')
  console.log(`  区域：${region}   时区：${CHECKIN_TZ}${dryRun ? '   模式：只查询不领取' : ''}`)
  console.log(`  数据目录：${dataDir}`)

  let result = null
  let resultTag = ''
  const failures = []

  try {
    const { candidates, all } = await candidateNamespaces(dataDir, region)
    if (!candidates.length) {
      if (!all.length) {
        throw new CredentialError('AUTH_REQUIRED', `未找到 MiniMax Code 登录状态（${dataDir}/auth），请先在本机登录 MiniMax Code 桌面端（推荐国内站账号）`)
      }
      const known = [...new Set(all.map(ns => `${ns.buildEnv}/${ns.region}`))].join('、')
      throw new CredentialError('AUTH_REQUIRED', `没有匹配区域 ${region} 的登录凭据（本机现有：${known}）`)
    }

    console.log(`  发现 ${candidates.length} 个候选登录区域`)
    for (let i = 0; i < candidates.length; i += 1) {
      const ns = candidates[i]
      const tag = `${ns.buildEnv}/${ns.region}`
      try {
        const outcome = await runOne(ns, dryRun)
        if (outcome.ok) {
          console.log(`  [${i + 1}/${candidates.length}] ✅ ${tag}  ${outcome.message}`)
          result = outcome
          resultTag = tag
          break
        }
        failures.push(`${tag}：${outcome.message}`)
        console.log(`  [${i + 1}/${candidates.length}] ❌ ${tag}  ${outcome.message}`)
      } catch (error) {
        const msg = (error && error.message) || String(error)
        failures.push(`${tag}：${msg}`)
        console.log(`  [${i + 1}/${candidates.length}] ❌ ${tag}  ${msg}`)
      }
    }
  } catch (error) {
    const msg = (error && error.message) || String(error)
    failures.push(msg)
    console.log(`  ❌ ${msg}`)
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
  let ok = false
  let finalMessage
  console.log('  ────────────────────────────────')
  if (result && result.ok) {
    ok = true
    finalMessage = `${result.message}（${resultTag}）`
    console.log(`  ✅ ${resultTag}  ${result.message}`)
    console.log(`  完成：成功，耗时 ${elapsed}s`)
  } else {
    const detail = failures.length ? failures.join('；') : '没有可用的登录凭据'
    finalMessage = `签到失败：${detail}`
    console.log(`  ❌ ${finalMessage}`)
    console.log(`  完成：失败，耗时 ${elapsed}s`)
  }

  if (invokeMode !== 'node') {
    await notify(apiBase, `MiniMax ${finalMessage}`, ok)
  }

  if (outputJson) {
    try {
      await writeFile(outputJson, JSON.stringify({ code: ok ? 0 : -1, msg: `MiniMax ${finalMessage}` }, null, 2), 'utf8')
    } catch (error) {
      console.log(`  ⚠  写入执行结果失败：${(error && error.message) || error}`)
      return 1
    }
  }

  if (invokeMode !== 'scheduled' && invokeMode !== 'node') {
    await waitIfInteractive(COUNTDOWN_SECONDS)
  }
  return ok ? 0 : 1
}

main().then((code) => {
  process.exitCode = code
}).catch((error) => {
  console.error('MiniMax 签到出现未预期的错误：', error)
  process.exitCode = 1
})
