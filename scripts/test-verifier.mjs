#!/usr/bin/env node
// Standalone tests for src/worker/verifier.mjs.
// Run: node scripts/test-verifier.mjs

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  normalizeVerifyCommands,
  buildAutoFixPrompt,
  runHostVerification,
  runVerifyAndAutoFix,
} from '../src/worker/verifier.mjs'

const tests = []
let passed = 0
let skipped = 0

function test(name, fn) {
  tests.push({ name, fn })
}

function nodeCommand(scriptPath) {
  return `"${process.execPath}" "${scriptPath}"`
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-verifier-test-'))
const nestedDir = path.join(tempDir, 'nested')
fs.mkdirSync(nestedDir)

function fixture(name, source) {
  const file = path.join(tempDir, name)
  fs.writeFileSync(file, source, 'utf8')
  return file
}

const passScript = fixture('pass.mjs', "console.log('host verification passed')\n")
const failScript = fixture('fail.mjs', [
  "console.log('failure stdout')",
  "console.error('failure stderr')",
  'process.exit(7)',
  '',
].join('\n'))
const timeoutScript = fixture('timeout.mjs', [
  "console.log('before timeout')",
  'setInterval(() => {}, 1000)',
  '',
].join('\n'))
const markerScript = fixture('marker.mjs', [
  "import fs from 'node:fs'",
  "fs.writeFileSync(process.argv[2], 'ran')",
  '',
].join('\n'))
const outputScript = fixture('output.mjs', [
  "process.stdout.write('abcdefghij')",
  "process.stderr.write('ABCDEFGHIJ')",
  "console.log(process.env.HOST_VERIFIER_TEST || '')",
  '',
].join('\n'))
const cwdScript = fixture('cwd.mjs', "console.log(process.cwd())\n")
const stateFile = path.join(tempDir, 'state.txt')
const stateScript = fixture('state.mjs', [
  "import fs from 'node:fs'",
  "const state = fs.readFileSync(process.argv[2], 'utf8').trim()",
  "if (state !== 'pass') { console.error('state is still failing'); process.exit(1) }",
  "console.log('state passed')",
  '',
].join('\n'))

// Some CI sandboxes permit Node itself but deny child-process pipe creation.
// Detect that specific environment limitation instead of misreporting it as a
// verifier regression. On a normal host every test below runs.
const hostProbe = await runHostVerification({
  verifyCmd: `"${process.execPath}" --version`,
  timeoutMs: 5000,
})
const hostProcessBlocked = /EPERM/.test(hostProbe.commands[0]?.stderrTail || '')
const hostProcessTests = new Set([
  'runHostVerification 执行通过命令并返回输出',
  'runHostVerification 报告失败并在默认情况下短路',
  'runHostVerification 尊重 continueOnError 并支持相对 cwd 与环境变量',
  'runHostVerification 只保留输出尾部并透传 env',
  'runHostVerification 超时强杀并标记 timedOut',
  'runHostVerification 支持单命令超时覆盖',
  'runVerifyAndAutoFix 验证通过时不调用 resumeWorker',
  'runVerifyAndAutoFix 第 1 轮返工仍失败、第 2 轮修复通过',
])

test('normalizeVerifyCommands 支持字符串、字符串数组和对象数组', () => {
  assert.deepEqual(normalizeVerifyCommands('  node --version  '), [{
    cmd: 'node --version', timeoutMs: undefined, cwd: undefined, continueOnError: false,
  }])
  assert.deepEqual(normalizeVerifyCommands([' first ', '', '   ', 'second']), [
    { cmd: 'first', timeoutMs: undefined, cwd: undefined, continueOnError: false },
    { cmd: 'second', timeoutMs: undefined, cwd: undefined, continueOnError: false },
  ])
  assert.deepEqual(normalizeVerifyCommands([
    { cmd: ' test ', timeoutMs: 5000, cwd: 'sub', continueOnError: true },
    { cmd: '' },
    null,
    { cmd: '   ' },
    { cmd: 42 },
  ]), [
    { cmd: 'test', timeoutMs: 5000, cwd: 'sub', continueOnError: true },
  ])
  assert.deepEqual(normalizeVerifyCommands(undefined), [])
})

test('buildAutoFixPrompt 列出失败命令、退出码和输出，并限制修复范围', () => {
  const prompt = buildAutoFixPrompt({
    commands: [
      { cmd: 'npm test', ok: false, exitCode: 1, timedOut: false, stdoutTail: 'out', stderrTail: 'err' },
      { cmd: 'npm run build', ok: true, exitCode: 0 },
    ],
  }, 2, 3)
  assert.match(prompt, /第 2\/3 轮/)
  assert.match(prompt, /npm test/)
  assert.match(prompt, /退出码：1/)
  assert.match(prompt, /out/)
  assert.match(prompt, /err/)
  assert.match(prompt, /只修复导致以下测试或验证失败的问题/)
  assert.doesNotMatch(prompt, /npm run build/)
})

test('runHostVerification 执行通过命令并返回输出', async () => {
  const result = await runHostVerification({
    workDir: tempDir,
    verifyCmd: nodeCommand(passScript),
    env: { ...process.env },
  })
  assert.equal(result.ok, true)
  assert.equal(result.passed, 1)
  assert.equal(result.failed, 0)
  assert.equal(result.commands.length, 1)
  assert.equal(result.commands[0].ok, true)
  assert.equal(result.commands[0].exitCode, 0)
  assert.match(result.commands[0].stdoutTail, /host verification passed/)
  assert.ok(result.totalDurationMs >= 0)
})

test('runHostVerification 报告失败并在默认情况下短路', async () => {
  const marker = path.join(tempDir, 'should-not-exist')
  const result = await runHostVerification({
    workDir: tempDir,
    verifyCmd: [
      nodeCommand(failScript),
      `${nodeCommand(markerScript)} "${marker}"`,
    ],
  })
  assert.equal(result.ok, false)
  assert.equal(result.failed, 1)
  assert.equal(result.commands.length, 1)
  assert.equal(result.commands[0].exitCode, 7)
  assert.match(result.commands[0].stdoutTail, /failure stdout/)
  assert.match(result.commands[0].stderrTail, /failure stderr/)
  assert.equal(fs.existsSync(marker), false)
})

test('runHostVerification 尊重 continueOnError 并支持相对 cwd 与环境变量', async () => {
  const marker = path.join(tempDir, 'continued')
  const result = await runHostVerification({
    workDir: tempDir,
    verifyCmd: [
      { cmd: nodeCommand(failScript), continueOnError: true },
      `${nodeCommand(markerScript)} "${marker}"`,
    ],
  })
  assert.equal(result.ok, false)
  assert.equal(result.passed, 1)
  assert.equal(result.failed, 1)
  assert.equal(result.commands.length, 2)
  assert.equal(fs.existsSync(marker), true)

  const cwdResult = await runHostVerification({
    workDir: tempDir,
    verifyCmd: { cmd: nodeCommand(cwdScript), cwd: 'nested' },
  })
  assert.equal(cwdResult.ok, true)
  assert.equal(cwdResult.commands[0].stdoutTail.trim(), nestedDir)
})

test('runHostVerification 只保留输出尾部并透传 env', async () => {
  const result = await runHostVerification({
    workDir: tempDir,
    verifyCmd: nodeCommand(outputScript),
    env: { ...process.env, HOST_VERIFIER_TEST: 'custom-env-value' },
    maxOutputChars: 4,
  })
  assert.equal(result.ok, true)
  assert.equal(result.commands[0].stdoutTail, 'lue\n')
  assert.equal(result.commands[0].stderrTail, 'GHIJ')
})

test('runHostVerification 超时强杀并标记 timedOut', async () => {
  const result = await runHostVerification({
    workDir: tempDir,
    verifyCmd: nodeCommand(timeoutScript),
    timeoutMs: 250,
  })
  assert.equal(result.ok, false)
  assert.equal(result.commands.length, 1)
  assert.equal(result.commands[0].timedOut, true)
  assert.match(result.commands[0].stdoutTail, /before timeout/)
  assert.ok(result.commands[0].durationMs < 10_000)
})

test('runHostVerification 支持单命令超时覆盖', async () => {
  const result = await runHostVerification({
    workDir: tempDir,
    verifyCmd: { cmd: nodeCommand(timeoutScript), timeoutMs: 250 },
    timeoutMs: 30_000,
  })
  assert.equal(result.commands[0].timedOut, true)
  assert.ok(result.commands[0].durationMs < 10_000)
})

test('runVerifyAndAutoFix 验证通过时不调用 resumeWorker', async () => {
  const report = { sessionId: 'session-pass', ok: true }
  let calls = 0
  const result = await runVerifyAndAutoFix({
    workDir: tempDir,
    verifyCmd: nodeCommand(passScript),
    autoFixRounds: 3,
    initialReport: report,
    resumeWorker: async () => { calls += 1 },
  })
  assert.equal(result.report, report)
  assert.equal(result.verification.ok, true)
  assert.equal(result.fixRounds, 0)
  assert.deepEqual(result.fixHistory, [])
  assert.equal(calls, 0)
})

test('runVerifyAndAutoFix 第 1 轮返工仍失败、第 2 轮修复通过', async () => {
  fs.writeFileSync(stateFile, 'fail', 'utf8')
  const calls = []
  const result = await runVerifyAndAutoFix({
    workDir: tempDir,
    verifyCmd: `${nodeCommand(stateScript)} "${stateFile}"`,
    autoFixRounds: 3,
    initialReport: { sessionId: 'session-fix', ok: false, kept: 'metadata' },
    resumeWorker: async (request) => {
      calls.push(request)
      if (request.sessionId !== 'session-fix') throw new Error('错误的 sessionId')
      if (calls.length === 2) fs.writeFileSync(stateFile, 'pass', 'utf8')
      return { ok: true, fixRound: calls.length }
    },
  })
  assert.equal(calls.length, 2)
  assert.match(calls[0].task, /第 1\/3 轮/)
  assert.match(calls[1].task, /第 2\/3 轮/)
  assert.equal(result.verification.ok, true)
  assert.equal(result.fixRounds, 2)
  assert.equal(result.fixHistory.length, 2)
  assert.equal(result.report.fixRound, 2)
  assert.equal(result.report.kept, 'metadata')
})

test('runVerifyAndAutoFix 缺少 sessionId 时不返工', async () => {
  fs.writeFileSync(stateFile, 'fail', 'utf8')
  let calls = 0
  const result = await runVerifyAndAutoFix({
    workDir: tempDir,
    verifyCmd: `${nodeCommand(stateScript)} "${stateFile}"`,
    autoFixRounds: 3,
    initialReport: { ok: false },
    resumeWorker: async () => { calls += 1 },
  })
  assert.equal(result.verification.ok, false)
  assert.equal(result.fixRounds, 0)
  assert.equal(calls, 0)
})

test('runVerifyAndAutoFix 将返工轮数钳制为最多 3 轮', async () => {
  fs.writeFileSync(stateFile, 'fail', 'utf8')
  let calls = 0
  const result = await runVerifyAndAutoFix({
    workDir: tempDir,
    verifyCmd: `${nodeCommand(stateScript)} "${stateFile}"`,
    autoFixRounds: 99,
    initialReport: { sessionId: 'session-clamp', ok: false },
    resumeWorker: async () => {
      calls += 1
      return { ok: false }
    },
  })
  assert.equal(result.verification.ok, false)
  assert.equal(result.fixRounds, 3)
  assert.equal(result.fixHistory.length, 3)
  assert.equal(calls, 3)
})

try {
  for (const { name, fn } of tests) {
    if (hostProcessBlocked && hostProcessTests.has(name)) {
      skipped += 1
      console.log(`  - ${name}（跳过：沙箱禁止子进程创建管道，spawn EPERM）`)
      continue
    }
    try {
      await fn()
      passed += 1
      console.log(`  ✓ ${name}`)
    } catch (error) {
      console.error(`  ✗ ${name}`)
      console.error(error)
      process.exitCode = 1
    }
  }
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true })
}

console.log(`\n${passed}/${tests.length - skipped} tests passed, ${skipped} skipped`)
if (hostProcessBlocked) {
  console.log('宿主子进程测试未执行：当前沙箱返回 spawn EPERM；请在沙箱外运行 node scripts/test-verifier.mjs。')
}
