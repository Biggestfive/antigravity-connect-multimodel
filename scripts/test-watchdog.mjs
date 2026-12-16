#!/usr/bin/env node
// Tests for the worker watchdog (src/worker/watchdog.mjs) and the wiring of it
// into scripts/dsh-worker.mjs.
//
//   - silent-stall breaker (0 tool calls, no progress)
//   - an active run is NOT killed by the stall breaker
//   - soft deadline fires, then the hard timeout grants 15s steps of grace while
//     output keeps arriving, capped by graceExtensionMs, and finally kills
//   - a quiet run is killed at the hard timeout without grace
//   - maxToolCalls budget (80% warning + kill)
//   - classifyWatchdogKill mapping
//   - `node --check` syntax gate for both files + `--help` smoke run
//   - structural assertions for the dsh-worker status/heartbeat/report fields
//
// Run: node scripts/test-watchdog.mjs      (exit 0 = pass)

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  createWorkerWatchdog,
  classifyWatchdogKill,
  WATCHDOG_DEFAULTS,
  GRACE_STEP_MS,
} from '../src/worker/watchdog.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const WATCHDOG_FILE = path.join(REPO_ROOT, 'src', 'worker', 'watchdog.mjs')
const WORKER_FILE = path.join(REPO_ROOT, 'scripts', 'dsh-worker.mjs')

// ---------- tiny test harness (async-aware) ----------

let passed = 0
const failures = []
const skipped = []

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

function eq(actual, expected, msg) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(`${msg}\n    期望(expected): ${e}\n    实际(actual):   ${a}`)
}

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (err) {
    failures.push({ name, err })
    console.log(`  ✗ ${name}\n    ${err && err.message}`)
  }
}

function section(title) {
  console.log(`\n== ${title} ==`)
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// The watch loop runs on a real timer; the clock it reads is fake. `pollTick`
// is the real-time wait that guarantees a few watch passes for a frozen clock.
const POLL_MS = 5
const pollTick = () => delay(40)

// ---------- 1. defaults & clamping ----------

section('默认值与参数钳制')

await test('默认 600s 硬超时 / 30s 软截止 / 60s 静默 / 不限制工具调用', () => {
  const w = createWorkerWatchdog()
  const st = w.getState()
  eq(st.timeoutMs, WATCHDOG_DEFAULTS.timeoutMs, 'timeoutMs')
  eq(st.softDeadlineMs, WATCHDOG_DEFAULTS.softDeadlineMs, 'softDeadlineMs')
  eq(st.stallTimeoutMs, WATCHDOG_DEFAULTS.stallTimeoutMs, 'stallTimeoutMs')
  eq(st.graceExtensionMs, WATCHDOG_DEFAULTS.graceExtensionMs, 'graceExtensionMs')
  eq(st.maxToolCalls, 0, 'maxToolCalls 默认不限制')
  eq(st.started, false, '未 start 时 started=false')
  eq(st.killed, false, '未 start 时 killed=false')
  w.stop()
})

await test('softDeadlineMs 不超过 timeoutMs / 3', () => {
  const w = createWorkerWatchdog({ timeoutMs: 3000, softDeadlineMs: 30000 })
  eq(w.getState().softDeadlineMs, 1000, 'clamped to timeout/3')
  w.stop()
})

// ---------- 2. silent stall ----------

section('静默空转熔断 (stall_timeout)')

await test('0 toolCalls 且无任何进展：超过 stallTimeoutMs 即熔断', async () => {
  let clock = 0
  const kills = []
  const w = createWorkerWatchdog({
    now: () => clock,
    timeoutMs: 0,
    stallTimeoutMs: 100,
    pollIntervalMs: POLL_MS,
    onKill: (info) => kills.push(info),
  })
  w.start()
  clock = 150
  await pollTick()
  w.stop()
  eq(kills.length, 1, '只熔断一次')
  eq(kills[0].reason, 'stall_timeout', 'reason')
  assert(typeof kills[0].message === 'string' && kills[0].message.length > 0, 'message 非空')
  eq(kills[0].state.killed, true, 'state.killed')
  eq(kills[0].state.toolCalls, 0, 'state.toolCalls')
})

await test('stallTimeoutMs=0 时禁用静默熔断', async () => {
  let clock = 0
  const kills = []
  const w = createWorkerWatchdog({
    now: () => clock,
    timeoutMs: 0,
    stallTimeoutMs: 0,
    pollIntervalMs: POLL_MS,
    onKill: (info) => kills.push(info),
  })
  w.start()
  clock = 10 * 60 * 1000
  await pollTick()
  w.stop()
  eq(kills, [], '禁用后不熔断')
  eq(w.getState().killed, false, 'killed=false')
})

await test('有活跃进展不误熔断（工具调用持续增长）', async () => {
  let clock = 0
  const kills = []
  const w = createWorkerWatchdog({
    now: () => clock,
    timeoutMs: 0,
    stallTimeoutMs: 100,
    pollIntervalMs: POLL_MS,
    onKill: (info) => kills.push(info),
  })
  w.start()
  for (let i = 1; i <= 8; i += 1) {
    clock += 40 // 每 40ms 有一次进展，远小于 100ms 的静默阈值
    w.recordActivity({ toolCalls: i, lastEvent: 'tool_call' })
    await delay(POLL_MS * 2)
  }
  const st = w.stop()
  eq(kills, [], '持续进展时不应熔断')
  eq(st.toolCalls, 8, 'toolCalls 计数')
  eq(st.killed, false, 'killed=false')
})

await test('有活跃输出（bytes）也不误熔断：0 toolCalls 但有输出流', async () => {
  let clock = 0
  const kills = []
  const w = createWorkerWatchdog({
    now: () => clock,
    timeoutMs: 0,
    stallTimeoutMs: 100,
    pollIntervalMs: POLL_MS,
    onKill: (info) => kills.push(info),
  })
  w.start()
  for (let i = 0; i < 8; i += 1) {
    clock += 40
    w.recordActivity({ bytes: 128 })
    await delay(POLL_MS * 2)
  }
  const st = w.stop()
  eq(kills, [], '输出仍在流动时不判静默')
  eq(st.toolCalls, 0, 'toolCalls 仍为 0')
  assert(st.bytes === 8 * 128, 'bytes 累加')
})

// ---------- 3. soft deadline & hard timeout grace ----------

section('软截止与活跃宽限')

await test('软截止触发一次并带 remainingMs/active/state', async () => {
  let clock = 0
  const soft = []
  const kills = []
  const w = createWorkerWatchdog({
    now: () => clock,
    timeoutMs: 60000,
    softDeadlineMs: 20000,
    stallTimeoutMs: 0,
    pollIntervalMs: POLL_MS,
    onSoftDeadline: (info) => soft.push(info),
    onKill: (info) => kills.push(info),
  })
  w.start()
  clock = 40000 // 60000 - 20000
  await pollTick()
  eq(soft.length, 1, '软截止只回调一次')
  eq(soft[0].remainingMs, 20000, 'remainingMs')
  eq(soft[0].active, false, '启动后 40s 无任何输出，active=false')
  assert(soft[0].state && soft[0].state.softDeadlineFired === true, 'state.softDeadlineFired')
  clock = 40500
  await pollTick()
  eq(soft.length, 1, '不重复回调')
  eq(kills, [], '软截止本身不终止')
  w.stop()
})

await test('软截止时最近 15s 内有输出则 active=true', async () => {
  let clock = 0
  const soft = []
  const w = createWorkerWatchdog({
    now: () => clock,
    timeoutMs: 60000,
    softDeadlineMs: 20000,
    stallTimeoutMs: 0,
    pollIntervalMs: POLL_MS,
    onSoftDeadline: (info) => soft.push(info),
  })
  w.start()
  clock = 39000
  w.recordActivity({ bytes: 64 }) // 距软截止只有 1s
  clock = 40000
  await pollTick()
  w.stop()
  eq(soft.length, 1, '软截止触发')
  eq(soft[0].active, true, '刚有输出，active=true')
  eq(soft[0].remainingMs, 20000, 'remainingMs')
})

await test('活跃输出时硬超时按 15s 逐步宽限，累计封顶后熔断', async () => {
  let clock = 0
  const kills = []
  const w = createWorkerWatchdog({
    now: () => clock,
    timeoutMs: 1000,
    softDeadlineMs: 300,
    graceExtensionMs: 30000,
    stallTimeoutMs: 0,
    pollIntervalMs: POLL_MS,
    onKill: (info) => kills.push(info),
  })
  w.start()
  eq(w.getState().hardDeadlineMs, 1000, '初始硬截止')

  clock = 1000
  w.recordActivity({ toolCalls: 1 })
  await pollTick()
  let st = w.getState()
  eq(kills, [], '有活跃输出时先宽限，不熔断')
  eq(st.graceUsedMs, GRACE_STEP_MS, '第一次宽限 15s')
  eq(st.hardDeadlineMs, 1000 + GRACE_STEP_MS, '硬截止顺延 15s')

  clock = 1000 + GRACE_STEP_MS
  w.recordActivity({ toolCalls: 2 })
  await pollTick()
  st = w.getState()
  eq(kills, [], '仍在活跃，继续宽限')
  eq(st.graceUsedMs, GRACE_STEP_MS * 2, '累计宽限 30s')
  eq(st.hardDeadlineMs, 1000 + GRACE_STEP_MS * 2, '硬截止再次顺延')

  clock = 1000 + GRACE_STEP_MS * 2
  w.recordActivity({ toolCalls: 3 })
  await pollTick()
  st = w.getState()
  eq(st.graceUsedMs, 30000, '宽限已用满但不再增长')
  eq(kills.length, 1, '宽限用满后熔断')
  eq(kills[0].reason, 'hard_timeout', 'reason')
  assert(st.killed === true, 'state.killed')
})

await test('无活跃输出的硬超时直接熔断，不发放宽限', async () => {
  let clock = 0
  const kills = []
  const w = createWorkerWatchdog({
    now: () => clock,
    timeoutMs: 1000,
    softDeadlineMs: 300,
    graceExtensionMs: 60000,
    stallTimeoutMs: 0,
    pollIntervalMs: POLL_MS,
    onKill: (info) => kills.push(info),
  })
  w.start()
  clock = 100
  w.recordActivity({ toolCalls: 1 })
  clock = 20000 // 距上次活跃 19.9s > 15s 活跃窗口
  await pollTick()
  w.stop()
  eq(kills.length, 1, '熔断一次')
  eq(kills[0].reason, 'hard_timeout', 'reason')
  eq(kills[0].state.graceUsedMs, 0, '未使用宽限')
})

// ---------- 4. tool-call budget ----------

section('工具调用上限 (maxToolCalls)')

await test('80% 标记 budgetWarned，达到上限触发 max_tool_calls', async () => {
  let clock = 0
  const kills = []
  const w = createWorkerWatchdog({
    now: () => clock,
    timeoutMs: 0,
    stallTimeoutMs: 0,
    maxToolCalls: 5,
    pollIntervalMs: POLL_MS,
    onKill: (info) => kills.push(info),
  })
  w.start()

  w.recordActivity({ toolCalls: 3 })
  await pollTick()
  eq(w.getState().budgetWarned, false, '60% 未告警')
  eq(kills, [], '未超预算')

  w.recordActivity({ toolCalls: 4 })
  await pollTick()
  eq(w.getState().budgetWarned, true, '80% 标记 budgetWarned')
  eq(kills, [], '80% 不熔断')

  w.recordActivity({ toolCalls: 5 })
  await pollTick()
  w.stop()
  eq(kills.length, 1, '达到上限熔断')
  eq(kills[0].reason, 'max_tool_calls', 'reason')
  eq(kills[0].state.toolCalls, 5, 'state.toolCalls')
  eq(kills[0].state.budgetWarned, true, 'state 保留 budgetWarned')
})

await test('maxToolCalls=0 表示不限制，也不会告警', async () => {
  let clock = 0
  const kills = []
  const w = createWorkerWatchdog({
    now: () => clock,
    timeoutMs: 0,
    stallTimeoutMs: 0,
    maxToolCalls: 0,
    pollIntervalMs: POLL_MS,
    onKill: (info) => kills.push(info),
  })
  w.start()
  w.recordActivity({ toolCalls: 5000 })
  await pollTick()
  w.stop()
  eq(kills, [], '不限制时不熔断')
  eq(w.getState().budgetWarned, false, 'budgetWarned=false')
})

// ---------- 5. classifyWatchdogKill ----------

section('classifyWatchdogKill')

await test('三种原因映射到调度器的失败分类', () => {
  eq(classifyWatchdogKill('stall_timeout'), 'stall_timeout', '静默空转 -> stall_timeout')
  eq(classifyWatchdogKill('max_tool_calls'), 'budget_exceeded', '预算超限 -> budget_exceeded')
  eq(classifyWatchdogKill('hard_timeout'), 'timeout', '硬超时 -> timeout')
  eq(classifyWatchdogKill('  hard_timeout  '), 'timeout', '容忍空白')
  eq(classifyWatchdogKill('signal:SIGTERM'), '', '非 watchdog 原因返回空串')
  eq(classifyWatchdogKill(undefined), '', 'undefined')
  eq(classifyWatchdogKill(null), '', 'null')
})

// ---------- 6. syntax gate ----------

section('语法检查 (node --check)')

// Sandboxes may forbid piped stdio (spawn EPERM); routing stdout/stderr to file
// descriptors keeps this working where pipes are blocked.
function runNode(args) {
  const ioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-watchdog-io-'))
  const outPath = path.join(ioDir, 'out.txt')
  const errPath = path.join(ioDir, 'err.txt')
  let outFd = null
  let errFd = null
  try {
    outFd = fs.openSync(outPath, 'w')
    errFd = fs.openSync(errPath, 'w')
    const res = spawnSync(process.execPath, args, {
      cwd: REPO_ROOT,
      windowsHide: true,
      timeout: 120_000,
      stdio: ['ignore', outFd, errFd],
    })
    if (res.error) {
      const err = new Error(`node ${args.join(' ')}: ${res.error.message}`)
      err.code = res.error.code
      throw err
    }
    return {
      status: res.status,
      stdout: fs.readFileSync(outPath, 'utf8'),
      stderr: fs.readFileSync(errPath, 'utf8'),
    }
  } finally {
    if (outFd !== null) { try { fs.closeSync(outFd) } catch { /* ignore */ } }
    if (errFd !== null) { try { fs.closeSync(errFd) } catch { /* ignore */ } }
    try { fs.rmSync(ioDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

function isSpawnBlocked(err) {
  return Boolean(err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'ENOENT'))
}

for (const file of ['src/worker/watchdog.mjs', 'scripts/dsh-worker.mjs']) {
  await test(`node --check ${file}`, () => {
    let res = null
    try {
      res = runNode(['--check', path.join(REPO_ROOT, file)])
    } catch (err) {
      if (isSpawnBlocked(err)) {
        skipped.push(file)
        console.log(`    ! 沙箱禁止子进程/管道（${err.code}），跳过 ${file} 的 node --check`)
        return
      }
      throw err
    }
    if (res.status !== 0) {
      throw new Error(`node --check 失败 (exit ${res.status}):\n${(res.stderr || res.stdout).trim()}`)
    }
  })
}

await test('dsh-worker.mjs --help 可运行且列出新的 watchdog 参数', () => {
  let res = null
  try {
    res = runNode([path.join(REPO_ROOT, 'scripts', 'dsh-worker.mjs'), '--help'])
  } catch (err) {
    if (isSpawnBlocked(err)) {
      skipped.push('dsh-worker --help')
      console.log(`    ! 沙箱禁止子进程/管道（${err.code}），跳过 --help 冒烟`)
      return
    }
    throw err
  }
  eq(res.status, 0, '--help 退出码')
  assert(res.stdout.includes('--stall-timeout-ms'), '帮助里应列出 --stall-timeout-ms')
  assert(res.stdout.includes('--max-tool-calls'), '帮助里应列出 --max-tool-calls')
  assert(res.stdout.includes('--timeout-ms'), '帮助里应列出 --timeout-ms')
})

// ---------- 7. dsh-worker wiring (static) ----------

section('dsh-worker 接线（静态断言）')

const workerSource = fs.readFileSync(WORKER_FILE, 'utf8')

await test('引入 watchdog 并写入心跳/宽限字段', () => {
  assert(workerSource.includes("from '../src/worker/watchdog.mjs'"), '应 import watchdog 模块')
  assert(workerSource.includes('createWorkerWatchdog('), '应创建 watchdog')
  assert(workerSource.includes('watchdog.recordActivity('), '事件/输出应刷新 watchdog 活跃度')
  assert(workerSource.includes('lastActivityMs'), 'status 应写 lastActivityMs')
  assert(workerSource.includes('lastEventAtMs'), 'status 应写 lastEventAtMs')
  assert(workerSource.includes('updatedAtMs'), 'status 应写 updatedAtMs')
})

await test('SIGINT / SIGTERM 优雅收尾并输出 interrupted / partialWorkRecovered', () => {
  assert(workerSource.includes("process.on('SIGINT'"), '应捕获 SIGINT')
  assert(workerSource.includes("process.on('SIGTERM'"), '应捕获 SIGTERM')
  assert(workerSource.includes('partialWorkRecovered'), '报告应带 partialWorkRecovered')
  assert(/interrupted:\s*control\.interrupted/.test(workerSource), '报告应带 interrupted')
  assert(workerSource.includes('classifyWatchdogKill('), '报告应带 killClass')
})

await test('WORKER_CONTRACT 第 7 条：沙箱 spawn EPERM 时改用 node --check', () => {
  assert(workerSource.includes('spawn EPERM'), '契约应提到 spawn EPERM')
  assert(/^\s*'7\. /m.test(workerSource), '契约应有第 7 条')
  assert(workerSource.includes('node --check'), '契约应指引 node --check')
})

// ---------- summary ----------

console.log('')
if (skipped.length > 0) {
  console.log(`! 跳过 ${skipped.length} 项沙箱受限检查：${skipped.join(', ')}`)
}
if (failures.length) {
  console.error(`✗ ${failures.length} 项失败，${passed} 项通过（${failures.length} failed, ${passed} passed）`)
  for (const f of failures) {
    console.error(`  - ${f.name}`)
    console.error(`    ${f.err && (f.err.stack || f.err.message)}`)
  }
  process.exitCode = 1
} else {
  console.log(`✓ 全部通过：${passed} 项（all ${passed} checks passed）`)
}
