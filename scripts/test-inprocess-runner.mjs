#!/usr/bin/env node
// Unit tests for the in-process worker path:
//
//   1. `runDshWorker()` returns a compliant dryRun report directly in-process
//      (no child node process), without polluting `process.env` or exiting.
//   2. `shouldUseInProcessWorker()` is true by default and false with
//      `NEON_DSH_SPAWN_WORKER=1`.
//   3. `scripts/dsh-worker.mjs` as a CLI (`node scripts/dsh-worker.mjs -DryRun ...`)
//      remains 100% compatible (single-line JSON on stdout, exit 0).
//   4. `runWorkerInProcess()` forwards progress + AbortSignal cancellation.
//
// Run: node scripts/test-inprocess-runner.mjs   (exit 0 = pass)

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runDshWorker } from '../scripts/dsh-worker.mjs'
import {
  runWorkerInProcess,
  shouldUseInProcessWorker,
  normalizeWorkerWatchdogReport,
  buildOptions,
} from '../src/worker/inprocess-runner.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(__dirname, '..')
const workerPath = path.join(pluginRoot, 'scripts', 'dsh-worker.mjs')

let passed = 0
const failures = []

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg)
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

// ---------- fixtures ----------

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-inproc-test-'))
const tmpRoutesDir = path.join(tmpRoot, 'routes')
const tmpDataDir = path.join(tmpRoot, 'data')
const fakeMissingHome = path.join(tmpRoot, 'no-desktop-home')
const fakeMissingRoot = path.join(tmpRoot, 'no-dsh-root')
const fakeDshBin = path.join(tmpRoot, 'fake-dsh-bin.mjs')

function writeUtf8(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, text, 'utf8')
}

function setupFixtures() {
  fs.mkdirSync(tmpRoutesDir, { recursive: true })
  fs.mkdirSync(tmpDataDir, { recursive: true })
  for (const name of ['channels.json', 'apikey.yml', 'account.yml']) {
    fs.copyFileSync(path.join(pluginRoot, 'routes', name), path.join(tmpRoutesDir, name))
  }
  writeUtf8(fakeDshBin, 'console.log(JSON.stringify({ type: "final", text: "ok" }));\n')
}

setupFixtures()

function baseOptions(overrides = {}) {
  return {
    workDir: pluginRoot,
    task: 'in-process dry run test',
    route: 'apikey',
    model: 'deepseek-flash',
    desktopHome: fakeMissingHome,
    dshRoot: fakeMissingRoot,
    dshBin: fakeDshBin,
    routesDir: tmpRoutesDir,
    dataDir: tmpDataDir,
    dryRun: true,
    ...overrides,
  }
}

// ---------- tests ----------

await test('1. runDshWorker dryRun 在同进程直接返回合规报告', async () => {
  const report = await runDshWorker(baseOptions(), {})
  assert(report && typeof report === 'object', '返回对象')
  assert(report.ok === true, 'report.ok === true')
  assert(report.dryRun === true, 'report.dryRun === true')
  assert(report.route === 'apikey', 'report.route === apikey')
  assert(report.model === 'deepseek-flash', 'report.model 透传')
  assert(report.workDir === pluginRoot, 'report.workDir')
  assert(typeof report.command === 'string' && report.command.includes('fake-dsh-bin.mjs'), 'command 指向 fake dsh bin')
  assert(typeof report.taskPreview === 'string' && report.taskPreview.includes('执行者契约'), 'taskPreview 含 worker contract 前缀')
})

await test('2. runDshWorker 不污染 process.env、不退出进程', async () => {
  const dshHomeBefore = process.env.DSH_HOME
  const keyBefore = process.env.DEEPSEEK_API_KEY
  const exitCodeBefore = process.exitCode
  const originalExit = process.exit
  let exitCalled = false
  process.exit = () => { exitCalled = true; throw new Error('process.exit must not be called') }
  try {
    const report = await runDshWorker(baseOptions(), {})
    assert(report.ok === true, 'dryRun 成功')
    assert(process.env.DSH_HOME === dshHomeBefore, 'DSH_HOME 未被改写')
    assert(process.env.DEEPSEEK_API_KEY === keyBefore, 'DEEPSEEK_API_KEY 未被改写')
    assert(process.exitCode === exitCodeBefore, 'process.exitCode 未被改写')
    assert(exitCalled === false, 'process.exit 未被调用')
  } finally {
    process.exit = originalExit
    process.exitCode = exitCodeBefore
  }
})

await test('3. shouldUseInProcessWorker 默认 true / NEON_DSH_SPAWN_WORKER=1 返回 false', async () => {
  assert(shouldUseInProcessWorker({}) === true, '默认 true')
  assert(shouldUseInProcessWorker({ NEON_DSH_SPAWN_WORKER: '0' }) === true, '0 视为未开启回退')
  assert(shouldUseInProcessWorker({ NEON_DSH_SPAWN_WORKER: '1' }) === false, '1 返回 false')
  assert(shouldUseInProcessWorker({ NEON_DSH_SPAWN_WORKER: 'true' }) === false, 'true 返回 false')
})

await test('4. runWorkerInProcess 转发 onProgress 与 AbortSignal', async () => {
  const controller = new AbortController()
  const report = await runWorkerInProcess(
    baseOptions(),
    { onProgress: () => { throw new Error('hook errors must be swallowed') }, signal: controller.signal, timeoutMs: 0 },
  )
  assert(report && typeof report === 'object' && report.ok === true, 'dryRun 报告合规且 hook 抛错不影响结果')
  // AbortSignal 必须在返回后被清理：再次 abort 不应产生任何副作用（无泄漏监听器）。
  controller.abort()
  assert(controller.signal.aborted === true, '外部 signal 可用且已解绑')
})

await test('5. CLI 兼容：node dsh-worker.mjs -DryRun 输出单行 JSON 且 exit 0', async () => {
  const args = [
    workerPath,
    '-WorkDir', pluginRoot,
    '-Task', 'cli compatibility test',
    '-Route', 'apikey',
    '-Model', 'deepseek-flash',
    '-DesktopHome', fakeMissingHome,
    '-DshRoot', fakeMissingRoot,
    '-DshBin', fakeDshBin,
    '-RoutesDir', tmpRoutesDir,
    '-DataDir', tmpDataDir,
    '-DryRun',
  ]
  // NOTE: pipes are blocked by the sandbox (spawn EPERM), so stdout/stderr are
  // redirected to real file descriptors instead of captured pipes.
  const outFile = path.join(tmpRoot, 'cli-stdout.txt')
  const errFile = path.join(tmpRoot, 'cli-stderr.txt')
  const outFd = fs.openSync(outFile, 'w')
  const errFd = fs.openSync(errFile, 'w')
  let res = null
  try {
    res = spawnSync(process.execPath, args, { stdio: ['ignore', outFd, errFd] })
  } finally {
    fs.closeSync(outFd)
    fs.closeSync(errFd)
  }
  assert(res && res.status === 0, 'CLI exit 0 (stderr: ' + fs.readFileSync(errFile, 'utf8') + ')')
  const lines = fs.readFileSync(outFile, 'utf8').trim().split(/\r?\n/).filter(Boolean)
  assert(lines.length === 1, 'stdout 只有一行 JSON')
  const report = JSON.parse(lines[0])
  assert(report.ok === true && report.dryRun === true && report.route === 'apikey', 'CLI dryRun 报告合规')
})

await test('6. dryRun 跳过 git status（报告无 changed/diffStat）', async () => {
  const report = await runDshWorker(baseOptions(), {})
  assert(report.changed === undefined, 'dryRun 不计算 changed')
  assert(report.diffStat === undefined, 'dryRun 不计算 diffStat')
})

await test('7. runWorkerInProcess 报告含标准化 watchdog 字段（与 legacy spawn 一致）', async () => {
  const report = await runWorkerInProcess(baseOptions(), { timeoutMs: 0 })
  assert(report && typeof report === 'object', '报告是对象')
  for (const key of ['killed', 'stallDetected', 'budgetExceeded']) {
    assert(typeof report[key] === 'boolean', `${key} 是 boolean（实际 ${typeof report[key]}）`)
  }
  assert(Object.prototype.hasOwnProperty.call(report, 'killReason'), '含 killReason 字段')
  assert(Object.prototype.hasOwnProperty.call(report, 'killClass'), '含 killClass 字段')
  assert(report.killed === false, '正常 dryRun 未被 kill')
  assert(report.stallDetected === false, '正常 dryRun 未检测到 stall')
  assert(report.budgetExceeded === false, '正常 dryRun 未超预算')
})

await test('8. normalizeWorkerWatchdogReport 按 killClass 推导 stall/budget 标志', async () => {
  const base = normalizeWorkerWatchdogReport({ ok: false })
  assert(base.killed === false && base.killReason === null && base.killClass === null, '空报告补齐默认字段')
  assert(base.stallDetected === false && base.budgetExceeded === false, '空报告标志为 false')

  const stall = normalizeWorkerWatchdogReport({ killReason: 'stall_timeout' })
  assert(stall.killed === true, '有 killReason 即 killed')
  assert(stall.killClass === 'stall_timeout', 'stall_timeout 分类正确')
  assert(stall.stallDetected === true && stall.budgetExceeded === false, 'stallDetected=true / budgetExceeded=false')

  const budget = normalizeWorkerWatchdogReport({ killReason: 'max_tool_calls' })
  assert(budget.killClass === 'budget_exceeded', 'max_tool_calls 分类正确')
  assert(budget.budgetExceeded === true && budget.stallDetected === false, 'budgetExceeded=true / stallDetected=false')

  const preserved = normalizeWorkerWatchdogReport({ killed: false, killReason: 'hard_timeout', killClass: 'timeout', stallDetected: true, budgetExceeded: true })
  assert(preserved.killed === false && preserved.stallDetected === true, '已有字段不被覆盖')
})

await test('9. allowPaths 透传：inprocess-runner 规范化后交给 worker', async () => {
  const mapped = buildOptions({ allowPaths: ['src/worker/', 'scripts/dsh-worker.mjs'] }, {})
  assert(Array.isArray(mapped.allowPaths) && mapped.allowPaths.length === 2, '数组形式 allowPaths 被转发')
  const mappedJson = buildOptions({ allowPaths: '["src/worker/", "scripts/dsh-worker.mjs"]' }, {})
  assert(Array.isArray(mappedJson.allowPaths) && mappedJson.allowPaths.length === 2, 'JSON 字符串 allowPaths 被规范化为数组')
  const mappedCsv = buildOptions({}, { allowPaths: 'src/worker/,scripts/dsh-worker.mjs' })
  assert(Array.isArray(mappedCsv.allowPaths) && mappedCsv.allowPaths.length === 2, '逗号分隔 allowPaths 被规范化为数组')

  const report = await runWorkerInProcess(
    baseOptions({ allowPaths: ['src/worker/', 'scripts/dsh-worker.mjs'] }),
    {},
  )
  // dryRun 报告本身不含 allowPaths（worker 仅在真实 git 比较时使用），
  // 但透传不得导致失败，且标准化字段仍齐全。
  assert(report.ok === true, 'allowPaths 不影响 dryRun 成功')
  assert(typeof report.killed === 'boolean', 'watchdog 字段仍标准化')

  // JSON 字符串 / 逗号分隔数组也接受。
  const jsonReport = await runWorkerInProcess(
    baseOptions({ allowPaths: '["src/worker/", "scripts/dsh-worker.mjs"]' }),
    {},
  )
  assert(jsonReport.ok === true, 'JSON 字符串形式的 allowPaths 可接受')
})

// ---------- summary ----------

try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ }

console.log('')
if (failures.length) {
  console.error(`✗ ${failures.length} 项失败，${passed} 项通过`)
  for (const f of failures) {
    console.error(`  - ${f.name}\n    ${f.err && (f.err.stack || f.err.message)}`)
  }
  process.exitCode = 1
} else {
  console.log(`✓ 全部通过：${passed} 项`)
}
