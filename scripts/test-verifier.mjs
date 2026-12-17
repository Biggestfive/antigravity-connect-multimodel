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
  sanitizeVerifyEnv,
  isPathInside,
  SENSITIVE_ENV_PATTERN,
  VERIFY_ERROR_CWD_OUTSIDE,
} from '../src/worker/verifier.mjs'
import {
  createConcurrencyGate,
  getGlobalConcurrencyGate,
  resetGlobalConcurrencyGate,
  createAttemptBudget,
  clampMaxConcurrency,
  DEFAULT_MAX_CONCURRENCY,
  MAX_MAX_CONCURRENCY,
  DEFAULT_MAX_TOTAL_ATTEMPTS,
  CONCURRENCY_ENV_KEY,
  ATTEMPT_KINDS,
} from '../src/worker/concurrency-gate.mjs'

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
const envProbeScript = fixture('env-probe.mjs', [
  'const safe = Boolean(process.env.PATH || process.env.Path)',
  "console.log(JSON.stringify({",
  '  path: safe,',
  "  secret: process.env.HOST_VERIFIER_SECRET_KEY || null,",
  "  token: process.env.HOST_VERIFIER_GITHUB_TOKEN || null,",
  "  allowed: process.env.HOST_VERIFIER_ALLOWED || null,",
  '}))',
  '',
].join('\n'))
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
  'runHostVerification 用 argv 以 shell:false 执行命令',
  'runHostVerification 默认剥离敏感环境变量并支持 preserveEnv',
  'runVerifyAndAutoFix 验证通过时不调用 resumeWorker',
  'runVerifyAndAutoFix 第 1 轮返工仍失败、第 2 轮修复通过',
  'runVerifyAndAutoFix 与 attemptBudget 共享总预算',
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

test('normalizeVerifyCommands 支持 argv 参数化命令（shell: false）', () => {
  assert.deepEqual(normalizeVerifyCommands({ argv: ['node', '-e', 'x'] }), [{
    cmd: 'node -e x',
    timeoutMs: undefined,
    cwd: undefined,
    continueOnError: false,
    argv: ['node', '-e', 'x'],
  }])
  assert.deepEqual(
    normalizeVerifyCommands({ cmd: ['node', '-e', 'x'], timeoutMs: 1000, cwd: 'sub', continueOnError: true }),
    [{
      cmd: 'node -e x',
      timeoutMs: 1000,
      cwd: 'sub',
      continueOnError: true,
      argv: ['node', '-e', 'x'],
    }],
  )
  // 显式 cmd 字符串优先作为展示名，argv 仍然是实际执行向量
  assert.deepEqual(normalizeVerifyCommands({ cmd: 'lint', argv: ['node', 'lint.mjs'] }), [{
    cmd: 'lint',
    timeoutMs: undefined,
    cwd: undefined,
    continueOnError: false,
    argv: ['node', 'lint.mjs'],
  }])
  // 含空白的参数在展示串里加引号
  assert.equal(
    normalizeVerifyCommands({ argv: ['node', '-e', 'console.log(1)'] })[0].argv.length,
    3,
  )
  // 普通字符串命令不带 argv 键，保持历史形状
  assert.equal('argv' in normalizeVerifyCommands('node --version')[0], false)
  // 不可用的 argv 要被丢弃
  assert.deepEqual(normalizeVerifyCommands({ argv: [] }), [])
  assert.deepEqual(normalizeVerifyCommands({ argv: ['', '-e'] }), [])
  assert.deepEqual(normalizeVerifyCommands([['node', '-e', 'x']]), [])
  assert.deepEqual(normalizeVerifyCommands([{ argv: ['node'], timeoutMs: -1 }]), [{
    cmd: 'node',
    timeoutMs: undefined,
    cwd: undefined,
    continueOnError: false,
    argv: ['node'],
  }])
})

test('sanitizeVerifyEnv 剥离敏感环境变量并保留基础变量', () => {
  const base = {
    PATH: '/usr/bin',
    PATHEXT: '.EXE',
    SystemRoot: 'C:\\Windows',
    SystemDrive: 'C:',
    COMSPEC: 'cmd.exe',
    TEMP: '/tmp',
    TMP: '/tmp',
    HOME: '/home/u',
    USERPROFILE: 'C:\\Users\\u',
    NODE_ENV: 'test',
    // 敏感：必须剥离
    OPENAI_API_KEY: 'sk-1',
    GITHUB_TOKEN: 'ghp-1',
    MY_SECRET: 's',
    SESSION_COOKIE: 'c',
    DB_PASSWORD: 'p',
    NODE_AUTH: 'a',
    MY_CREDENTIAL: 'cred',
    GITHUB_PAT: 'pat',
    ACCESS_TOKEN: 'at',
    AUTH_TOKEN: 'aut',
    // 非敏感：保持透传
    SAFE_FLAG: '1',
    PATHS_LIKE: 'keep-me',
  }
  const env = sanitizeVerifyEnv(base)

  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'COMSPEC', 'TEMP', 'TMP',
    'HOME', 'USERPROFILE', 'NODE_ENV', 'SAFE_FLAG', 'PATHS_LIKE']) {
    assert.equal(env[key], base[key], `${key} 应保留`)
  }
  for (const key of ['OPENAI_API_KEY', 'GITHUB_TOKEN', 'MY_SECRET', 'SESSION_COOKIE', 'DB_PASSWORD',
    'NODE_AUTH', 'MY_CREDENTIAL', 'GITHUB_PAT', 'ACCESS_TOKEN', 'AUTH_TOKEN']) {
    assert.equal(env[key], undefined, `${key} 应被剥离`)
  }

  // 敏感判定规则本身
  assert.equal(SENSITIVE_ENV_PATTERN.test('OPENAI_API_KEY'), true)
  assert.equal(SENSITIVE_ENV_PATTERN.test('GITHUB_TOKEN'), true)
  assert.equal(SENSITIVE_ENV_PATTERN.test('PATH'), false)
  assert.equal(SENSITIVE_ENV_PATTERN.test('KEYBOARD'), false)

  // 严格白名单模式：只保留基础变量
  const strict = sanitizeVerifyEnv(base, [], { allowlistOnly: true })
  assert.equal(strict.PATH, '/usr/bin')
  assert.equal(strict.SAFE_FLAG, undefined)

  // 输入对象不被修改，非字符串值被转成字符串
  assert.equal(base.OPENAI_API_KEY, 'sk-1')
  assert.equal(sanitizeVerifyEnv({ PATH: '/bin', NUM: 42 }).NUM, '42')
  // 非法 baseEnv 回落到 process.env，且返回的是新对象
  const current = sanitizeVerifyEnv()
  assert.notEqual(current, process.env)
  assert.equal(typeof current.PATH === 'string' || typeof current.Path === 'string', true)
})

test('sanitizeVerifyEnv 支持 preserveEnv 显式透传', () => {
  const base = {
    PATH: '/usr/bin',
    HOST_VERIFIER_SECRET_KEY: 'sk-9',
    GH_TOKEN: 't',
    OTHER: 'o',
  }
  const env = sanitizeVerifyEnv(base, ['HOST_VERIFIER_SECRET_KEY', ' GH_TOKEN '])
  assert.equal(env.HOST_VERIFIER_SECRET_KEY, 'sk-9')
  assert.equal(env.GH_TOKEN, 't')
  assert.equal(env.OTHER, 'o')
  assert.equal(env.PATH, '/usr/bin')

  // 大小写不敏感，并支持对象形式的 preserveEnv
  const lower = sanitizeVerifyEnv({ api_key: 'k', Path: 'p2' }, { API_KEY: true, SKIP: false })
  assert.equal(lower.api_key, 'k')
  assert.equal(lower.Path, 'p2')

  // 没有 preserveEnv 时敏感键仍被剥离
  assert.equal(sanitizeVerifyEnv(base).HOST_VERIFIER_SECRET_KEY, undefined)
})

// ---------- 并发闸门 ----------

test('createConcurrencyGate 限制并发数并保持 FIFO 顺序', async () => {
  const gate = createConcurrencyGate({ maxConcurrency: 2 })
  const order = []
  let active = 0
  let peak = 0

  const make = (id, ms) => () => new Promise((resolve) => {
    active += 1
    peak = Math.max(peak, active)
    order.push(id)
    setTimeout(() => {
      active -= 1
      resolve(id)
    }, ms)
  })

  const results = await Promise.all([
    gate.run(make('a', 30)),
    gate.run(make('b', 10)),
    gate.run(make('c', 5)),
    gate.run(make('d', 5)),
  ])

  assert.deepEqual(results, ['a', 'b', 'c', 'd'])
  assert.deepEqual(order, ['a', 'b', 'c', 'd'])
  assert.equal(peak, 2)
  assert.deepEqual(gate.getStats(), { active: 0, queued: 0, maxConcurrency: 2 })
})

test('createConcurrencyGate getStats 反映排队数量', async () => {
  const gate = createConcurrencyGate({ maxConcurrency: 2 })
  const resolvers = []
  const task = () => new Promise((resolve) => resolvers.push(resolve))
  const running = [gate.run(task), gate.run(task), gate.run(task)]
  const tick = () => new Promise((done) => setImmediate(done))

  // 前两个同步占住槽位，第三个进入队列
  assert.deepEqual(gate.getStats(), { active: 2, queued: 1, maxConcurrency: 2 })
  await tick()
  assert.equal(resolvers.length, 2)

  // 放行一个就自动启动下一个排队者
  for (let guard = 0; guard < 10 && resolvers.length > 0; guard += 1) {
    resolvers.shift()()
    await tick()
  }
  await Promise.all(running)
  assert.deepEqual(gate.getStats(), { active: 0, queued: 0, maxConcurrency: 2 })
})

test('createConcurrencyGate release 幂等，重复释放不放大并发', async () => {
  const gate = createConcurrencyGate({ maxConcurrency: 1 })
  const release = await gate.acquire()
  assert.deepEqual(gate.getStats(), { active: 1, queued: 0, maxConcurrency: 1 })
  assert.equal(release(), true)
  assert.equal(release(), false)
  assert.deepEqual(gate.getStats(), { active: 0, queued: 0, maxConcurrency: 1 })

  const second = await gate.acquire()
  assert.deepEqual(gate.getStats(), { active: 1, queued: 0, maxConcurrency: 1 })
  second()
  second()
  assert.deepEqual(gate.getStats(), { active: 0, queued: 0, maxConcurrency: 1 })
})

test('createConcurrencyGate 任务的异常也会释放槽位', async () => {
  const gate = createConcurrencyGate({ maxConcurrency: 1 })
  await assert.rejects(gate.run(async () => { throw new Error('boom') }), /boom/)
  assert.equal(gate.getStats().active, 0)
  assert.equal(await gate.run(async () => 'ok'), 'ok')
  await assert.rejects(gate.run(() => { throw new Error('sync-boom') }), /sync-boom/)
  assert.equal(gate.getStats().active, 0)
})

test('createConcurrencyGate AbortSignal 取消排队中的等待者', async () => {
  const gate = createConcurrencyGate({ maxConcurrency: 1 })
  const release = await gate.acquire()
  const controller = new AbortController()
  let ran = false
  const pending = gate.run(async () => { ran = true }, { signal: controller.signal })

  assert.deepEqual(gate.getStats(), { active: 1, queued: 1, maxConcurrency: 1 })
  controller.abort()
  await assert.rejects(pending, (error) => error.name === 'AbortError')
  assert.equal(ran, false)
  assert.deepEqual(gate.getStats(), { active: 1, queued: 0, maxConcurrency: 1 })

  // 已经 abort 的 signal 直接在排队前拒绝
  await assert.rejects(
    gate.run(async () => 'never', { signal: controller.signal }),
    (error) => error.name === 'AbortError',
  )

  release()
  const fresh = await gate.run(async (releaseSlot) => {
    assert.equal(typeof releaseSlot, 'function')
    return 'after-abort'
  })
  assert.equal(fresh, 'after-abort')
  assert.deepEqual(gate.getStats(), { active: 0, queued: 0, maxConcurrency: 1 })
})

test('createConcurrencyGate close 后拒绝新任务', async () => {
  const gate = createConcurrencyGate({ maxConcurrency: 1 })
  const release = await gate.acquire()
  const queued = gate.run(async () => 'queued')
  gate.close()
  await assert.rejects(queued, /closed|关闭/)
  release()
  await assert.rejects(gate.run(async () => 'x'), /closed|关闭/)
  assert.equal(gate.isClosed(), true)
})

test('getGlobalConcurrencyGate 读取 NEON_DSH_MAX_CONCURRENCY 并钳制在 1..32', () => {
  const original = process.env[CONCURRENCY_ENV_KEY]
  try {
    process.env[CONCURRENCY_ENV_KEY] = '3'
    assert.equal(resetGlobalConcurrencyGate().getStats().maxConcurrency, 3)
    assert.equal(getGlobalConcurrencyGate().getStats().maxConcurrency, 3)
    assert.equal(getGlobalConcurrencyGate(), getGlobalConcurrencyGate())

    process.env[CONCURRENCY_ENV_KEY] = '99'
    assert.equal(resetGlobalConcurrencyGate().maxConcurrency, MAX_MAX_CONCURRENCY)
    process.env[CONCURRENCY_ENV_KEY] = '0'
    assert.equal(resetGlobalConcurrencyGate().maxConcurrency, DEFAULT_MAX_CONCURRENCY)
    process.env[CONCURRENCY_ENV_KEY] = 'bogus'
    assert.equal(resetGlobalConcurrencyGate().maxConcurrency, DEFAULT_MAX_CONCURRENCY)
    delete process.env[CONCURRENCY_ENV_KEY]
    assert.equal(resetGlobalConcurrencyGate().maxConcurrency, DEFAULT_MAX_CONCURRENCY)

    // 显式上限优先于环境变量
    assert.equal(resetGlobalConcurrencyGate(2).maxConcurrency, 2)
    assert.equal(clampMaxConcurrency(7.9), 7)
    assert.equal(clampMaxConcurrency(-1), DEFAULT_MAX_CONCURRENCY)
  } finally {
    if (original === undefined) delete process.env[CONCURRENCY_ENV_KEY]
    else process.env[CONCURRENCY_ENV_KEY] = original
    resetGlobalConcurrencyGate()
  }
})

// ---------- 统一尝试总预算 ----------

test('createAttemptBudget 默认总上限 4 并统计 breakdown', () => {
  const budget = createAttemptBudget()
  assert.equal(budget.maxTotalAttempts, DEFAULT_MAX_TOTAL_ATTEMPTS)
  assert.deepEqual(budget.snapshot(), {
    used: 0, remaining: 4, maxTotalAttempts: 4, exhausted: false, breakdown: {},
  })

  const first = budget.consume(ATTEMPT_KINDS.timeoutResume)
  assert.equal(first.allowed, true)
  assert.equal(first.used, 1)
  assert.equal(first.remaining, 3)
  assert.deepEqual(first.breakdown, { timeout_resume: 1 })

  budget.consume('auto_fix')
  budget.consume('auto_fix')
  const last = budget.consume('auto_fix')
  assert.equal(last.allowed, true)
  assert.equal(last.remaining, 0)

  const denied = budget.consume('timeout_resume')
  assert.equal(denied.allowed, false)
  assert.equal(denied.used, 4)
  assert.equal(denied.remaining, 0)
  assert.deepEqual(denied.breakdown, { timeout_resume: 1, auto_fix: 3 })
  assert.equal(budget.snapshot().exhausted, true)
  // 拒绝不会改变计数
  assert.equal(budget.snapshot().used, 4)
})

test('createAttemptBudget 让 timeout-resume(2) 与 auto-fix(3) 共享一个总上限', () => {
  // 旧行为 2 + 3 = 5 次额外运行；共享预算后最多 2 次
  const tight = createAttemptBudget({ maxTotalAttempts: 2 })
  assert.equal(tight.consume('timeout_resume').allowed, true)
  assert.equal(tight.consume('timeout_resume').allowed, true)
  assert.equal(tight.consume('auto_fix').allowed, false)
  assert.equal(tight.snapshot().used, 2)

  assert.equal(createAttemptBudget({ maxTotalAttempts: 0 }).consume('auto_fix').allowed, false)
  assert.equal(createAttemptBudget({ maxTotalAttempts: 'abc' }).maxTotalAttempts, DEFAULT_MAX_TOTAL_ATTEMPTS)
  // 未知 kind 落到 unknown 桶
  assert.deepEqual(createAttemptBudget().consume('').breakdown, { unknown: 1 })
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
  assert.equal(result.commands[0].shellUsed, true)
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

test('runHostVerification 拒绝逃逸 workDir 的 cwd', async () => {
  const markerA = path.join(tempDir, 'escape-a')
  const markerB = path.join(tempDir, 'escape-b')
  const siblingDir = `${tempDir}-evil`

  // 默认短路：第一条被拒绝后不再执行第二条
  const shortCircuit = await runHostVerification({
    workDir: tempDir,
    verifyCmd: [
      { argv: [process.execPath, markerScript, markerA], cwd: '..' },
      { argv: [process.execPath, markerScript, markerB], cwd: '..' },
    ],
  })
  assert.equal(shortCircuit.ok, false)
  assert.equal(shortCircuit.error, VERIFY_ERROR_CWD_OUTSIDE)
  assert.equal(shortCircuit.commands.length, 1)
  assert.equal(shortCircuit.commands[0].ok, false)
  assert.equal(shortCircuit.commands[0].error, VERIFY_ERROR_CWD_OUTSIDE)
  assert.equal(shortCircuit.commands[0].exitCode, null)
  assert.equal(shortCircuit.commands[0].timedOut, false)
  assert.match(shortCircuit.commands[0].stderrTail, /cwd/)
  assert.equal(fs.existsSync(markerA), false)
  assert.equal(fs.existsSync(markerB), false)

  // continueOnError 时逐条拒绝（仍然一条都不会真的执行）
  const continued = await runHostVerification({
    workDir: tempDir,
    verifyCmd: [
      { argv: [process.execPath, markerScript, markerA], cwd: path.join('nested', '..', '..'), continueOnError: true },
      { argv: [process.execPath, markerScript, markerB], cwd: siblingDir, continueOnError: true },
    ],
  })
  assert.equal(continued.ok, false)
  assert.equal(continued.failed, 2)
  assert.equal(continued.commands.length, 2)
  for (const command of continued.commands) {
    assert.equal(command.error, VERIFY_ERROR_CWD_OUTSIDE)
    assert.equal(command.shellUsed, false)
  }
  assert.equal(fs.existsSync(markerA), false)
  assert.equal(fs.existsSync(markerB), false)

  // 相对子目录与 workDir 本身都在允许范围内
  assert.equal(isPathInside(tempDir, nestedDir), true)
  assert.equal(isPathInside(tempDir, tempDir), true)
  assert.equal(isPathInside(tempDir, path.join(tempDir, 'a', 'b')), true)
  assert.equal(isPathInside(tempDir, siblingDir), false)
  assert.equal(isPathInside(tempDir, path.join(tempDir, '..')), false)
  assert.equal(isPathInside(tempDir, path.dirname(tempDir)), false)
})

test('runHostVerification 用 argv 以 shell:false 执行命令', async () => {
  const result = await runHostVerification({
    workDir: tempDir,
    verifyCmd: {
      // 含 shell 元字符的实参：shell:true 时会被 cmd.exe 解释，shell:false 时原样传入
      argv: [process.execPath, '-e', "console.log('argv mode ' + process.argv[1])", 'a&b|c'],
    },
  })
  assert.equal(result.ok, true, result.commands[0]?.stderrTail)
  assert.equal(result.commands[0].shellUsed, false)
  assert.match(result.commands[0].stdoutTail, /argv mode a&b\|c/)

  const display = await runHostVerification({
    workDir: tempDir,
    verifyCmd: { cmd: [process.execPath, markerScript, path.join(tempDir, 'argv-marker')] },
  })
  assert.equal(display.ok, true, display.commands[0]?.stderrTail)
  assert.equal(display.commands[0].shellUsed, false)
  assert.equal(fs.existsSync(path.join(tempDir, 'argv-marker')), true)
})

test('runHostVerification 默认剥离敏感环境变量并支持 preserveEnv', async () => {
  const env = {
    ...process.env,
    HOST_VERIFIER_SECRET_KEY: 'sk-should-not-leak',
    HOST_VERIFIER_GITHUB_TOKEN: 'ghp-should-not-leak',
    HOST_VERIFIER_ALLOWED: 'kept-value',
  }
  const parse = (verification) => JSON.parse(verification.commands[0].stdoutTail.trim().split('\n').pop())

  const stripped = await runHostVerification({
    workDir: tempDir,
    verifyCmd: { argv: [process.execPath, envProbeScript] },
    env,
  })
  assert.equal(stripped.ok, true, stripped.commands[0]?.stderrTail)
  const payload = parse(stripped)
  assert.equal(payload.secret, null)
  assert.equal(payload.token, null)
  assert.equal(payload.allowed, 'kept-value')
  assert.equal(payload.path, true)

  const preserved = await runHostVerification({
    workDir: tempDir,
    verifyCmd: { argv: [process.execPath, envProbeScript] },
    env,
    preserveEnv: ['HOST_VERIFIER_SECRET_KEY'],
  })
  const kept = parse(preserved)
  assert.equal(kept.secret, 'sk-should-not-leak')
  assert.equal(kept.token, null)

  // sanitizeEnv: false 是显式的“我信任这份 env”
  const raw = await runHostVerification({
    workDir: tempDir,
    verifyCmd: { argv: [process.execPath, envProbeScript] },
    env,
    sanitizeEnv: false,
  })
  assert.equal(parse(raw).secret, 'sk-should-not-leak')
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
  // 未传 attemptBudget 时不改变历史行为
  assert.equal(result.budgetExhausted, false)
})

test('runVerifyAndAutoFix 与 attemptBudget 共享总预算', async () => {
  fs.writeFileSync(stateFile, 'fail', 'utf8')
  const budget = createAttemptBudget({ maxTotalAttempts: 2 })
  // 超时接力已经花掉 1 次，auto-fix 只剩 1 次
  assert.equal(budget.consume(ATTEMPT_KINDS.timeoutResume).allowed, true)

  let calls = 0
  const result = await runVerifyAndAutoFix({
    workDir: tempDir,
    verifyCmd: `${nodeCommand(stateScript)} "${stateFile}"`,
    autoFixRounds: 3,
    initialReport: { sessionId: 'session-budget', ok: false },
    attemptBudget: budget,
    resumeWorker: async () => {
      calls += 1
      return { ok: false }
    },
  })

  assert.equal(result.verification.ok, false)
  assert.equal(calls, 1)
  assert.equal(result.fixRounds, 1)
  assert.equal(result.fixHistory.length, 1)
  assert.equal(result.budgetExhausted, true)
  assert.deepEqual(budget.snapshot().breakdown, { timeout_resume: 1, auto_fix: 1 })
  assert.equal(budget.snapshot().remaining, 0)
})

test('runVerifyAndAutoFix 预算耗尽时不调用 resumeWorker', async () => {
  const budget = createAttemptBudget({ maxTotalAttempts: 1 })
  budget.consume('timeout_resume')
  let calls = 0
  const result = await runVerifyAndAutoFix({
    workDir: tempDir,
    // 用一个必然失败的验证（cwd 越界被拒绝，不涉及子进程）
    verifyCmd: { argv: [process.execPath, '-e', 'process.exit(1)'], cwd: '..' },
    autoFixRounds: 3,
    initialReport: { sessionId: 'session-budget-2', ok: false },
    attemptBudget: budget,
    resumeWorker: async () => { calls += 1 },
  })
  assert.equal(result.verification.ok, false)
  assert.equal(result.verification.error, VERIFY_ERROR_CWD_OUTSIDE)
  assert.equal(calls, 0)
  assert.equal(result.fixRounds, 0)
  assert.equal(result.budgetExhausted, true)
  assert.deepEqual(budget.snapshot().breakdown, { timeout_resume: 1 })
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
