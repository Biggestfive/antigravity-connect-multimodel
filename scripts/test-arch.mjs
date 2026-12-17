#!/usr/bin/env node
// Architecture integration test suite:
//   1. Job persistence across server restarts (restoreFromDisk + interrupted orphan handling)
//   2. Route health cooldowns (402/429 marks route cooling down, success clears, exposed in multimodel_jobs)
//   3. Route cooldown unit tests (tiered durations, shouldSkipRoute, selectHealthyCandidate, clearRouteCooldown)
//   4. Cross-platform scripts/install.mjs --dry-run --json + scripts/install.ps1 UTF-8 BOM & AST check
import { spawn, execFileSync } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { createRouteHealthTracker } from '../src/routes/health-cooldown.mjs'
import { createConnectorUpdater } from '../src/routes/connector-updater.mjs'
import {
  getGlobalConcurrencyGate,
  resetGlobalConcurrencyGate,
  createAttemptBudget,
  DEFAULT_MAX_TOTAL_ATTEMPTS,
} from '../src/worker/concurrency-gate.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(__dirname, '..')
const serverPath = path.join(pluginRoot, 'server.mjs')
const installMjsPath = path.join(pluginRoot, 'scripts', 'install.mjs')
const installPs1Path = path.join(pluginRoot, 'scripts', 'install.ps1')

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-arch-test-'))
const tmpRoutesDir = path.join(tmpRoot, 'routes')
const tmpDataDir = path.join(tmpRoot, 'data')
const mockWorkerPath = path.join(tmpRoot, 'mock-worker.mjs')

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg)
}

function setupFixtures() {
  fs.mkdirSync(tmpRoutesDir, { recursive: true })
  fs.mkdirSync(tmpDataDir, { recursive: true })
  fs.copyFileSync(path.join(pluginRoot, 'routes', 'channels.json'), path.join(tmpRoutesDir, 'channels.json'))
  fs.copyFileSync(path.join(pluginRoot, 'routes', 'apikey.yml'), path.join(tmpRoutesDir, 'apikey.yml'))
  fs.copyFileSync(path.join(pluginRoot, 'routes', 'account.yml'), path.join(tmpRoutesDir, 'account.yml'))
  fs.writeFileSync(path.join(tmpRoutesDir, 'workbuddy.yml'), '- id: dsh-connect-workbuddy\n  config:\n    regions:\n      cn:\n        enabledModelIds:\n          - deepseek-v4.1-flash\n', 'utf8')
  fs.writeFileSync(path.join(tmpRoutesDir, 'qwenwork.yml'), '- insert:\n    - id: llm-qwenwork\n      config:\n        enabledSites: [cn]\n', 'utf8')

  // Cross-platform mock worker: plain Node.js, no PowerShell dependency. The MCP server
  // launches a non-`.ps1` NEON_DSH_WORKER on process.execPath, so this runs on Linux CI too.
  // Accepts both `--route value` and `--route=value` (and the same for `--model`).
  fs.writeFileSync(
    mockWorkerPath,
    `#!/usr/bin/env node
// Mock worker for arch tests — pure Node.js, no PowerShell required.
function argValue(argv, name) {
  const prefix = '--' + name
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === prefix) {
      const next = argv[i + 1]
      return typeof next === 'string' && !next.startsWith('--') ? next : ''
    }
    if (token.startsWith(prefix + '=')) return token.slice(prefix.length + 1)
  }
  return ''
}
const argv = process.argv.slice(2)
const route = argValue(argv, 'route')
const model = argValue(argv, 'model')
if (route === 'workbuddy') {
  process.stdout.write(JSON.stringify({
    ok: false, exitCode: 1, route, model, toolCalls: 0, changed: [],
    error: 'HTTP 402 hard_credit', errors: ['402 hard_credit'],
  }) + '\\n')
  process.exit(1)
}
process.stdout.write(JSON.stringify({
  ok: true, exitCode: 0, durationMs: 50, route, model,
  sessionId: 'sid-arch', toolCalls: 1, final: 'ARCH_OK',
  errors: [], changed: [], warnings: [],
}) + '\\n')
process.exit(0)
`,
    'utf8',
  )
}

function startServer() {
  const child = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NEON_DSH_WORKER: mockWorkerPath,
      NEON_DSH_ROUTES: tmpRoutesDir,
      NEON_DSH_DATA_DIR: tmpDataDir,
    },
  })
  const rl = readline.createInterface({ input: child.stdout })
  const pending = new Map()
  let nextId = 1
  rl.on('line', (line) => {
    if (!line.trim()) return
    const msg = JSON.parse(line)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)))
      else resolve(msg.result)
    }
  })
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  return { child, rpc }
}

async function testPersistenceAndCooldown() {
  // Server instance #1: run async failover job (workbuddy 402 -> qwenwork ok)
  const s1 = startServer()
  let jobId = ''
  try {
    await s1.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'arch-1', version: '1.0' } })
    const disp = await s1.rpc('tools/call', {
      name: 'deepseek_code',
      arguments: {
        workDir: pluginRoot,
        route: 'workbuddy',
        model: 'deepseek-v4.1-flash',
        task: 'arch test',
        async: true,
        fallback: [{ route: 'qwenwork', model: 'deepseek-flash' }],
      },
    })
    assert(disp.isError === false && disp.structuredContent?.jobId, 'instance 1 async dispatch ok')
    jobId = disp.structuredContent.jobId

    const waited = await s1.rpc('tools/call', { name: 'multimodel_jobs', arguments: { action: 'wait', jobId, waitMs: 10000 } })
    assert(waited.structuredContent?.done === true && waited.structuredContent?.report?.ok === true, 'instance 1 job completed')

    const jobs1 = await s1.rpc('tools/call', { name: 'multimodel_jobs', arguments: { action: 'list' } })
    const cooldowns = jobs1.structuredContent?.routeCooldowns || []
    assert(cooldowns.some((c) => c.route === 'workbuddy' && c.reason === 'credit_402'), 'workbuddy entered credit_402 cooldown')
    assert(!cooldowns.some((c) => c.route === 'qwenwork'), 'qwenwork is healthy (not cooling down)')
    console.log('[OK] 1. Route health cooldown tracked 402 and cleared healthy route')
  } finally {
    s1.child.stdin.end()
    s1.child.kill()
  }

  // Inject an orphaned running job file with dead PID to verify interrupted recovery
  const jobsDir = path.join(tmpDataDir, 'jobs')
  fs.writeFileSync(
    path.join(jobsDir, 'job-orphan-dead.json'),
    JSON.stringify({
      job: {
        jobId: 'job-orphan-dead',
        kind: 'single',
        route: 'qwenwork',
        model: 'deepseek-flash',
        startedAt: new Date().toISOString(),
        status: 'running',
      },
      pid: 999999,
      savedAt: new Date().toISOString(),
      report: null,
    }),
    'utf8',
  )

  // Server instance #2: fresh process must restore completed job + report & mark orphan as interrupted
  const s2 = startServer()
  try {
    await s2.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'arch-2', version: '1.0' } })
    const restored = await s2.rpc('tools/call', { name: 'multimodel_jobs', arguments: { action: 'result', jobId } })
    assert(restored.isError === false && restored.structuredContent?.done === true && restored.structuredContent?.report?.final === 'ARCH_OK', 'instance 2 restored finished job report from disk')

    const orphan = await s2.rpc('tools/call', { name: 'multimodel_jobs', arguments: { action: 'status', jobId: 'job-orphan-dead' } })
    assert(orphan.structuredContent?.job?.status === 'interrupted', 'dead orphaned job marked as interrupted on restart')
    console.log('[OK] 3. Job store persisted & restored reports across MCP server restart')
  } finally {
    s2.child.stdin.end()
    s2.child.kill()
  }
}

// Pure unit tests for src/routes/health-cooldown.mjs: no server, no sleeping.
// Every case injects `nowMs` so cooldown expiry can be simulated instantly.
function testCooldownUnit() {
  const t0 = 1_000_000
  const tracker = createRouteHealthTracker()

  // ---- 1) Tiered cooldown durations -------------------------------------------------
  const c402 = tracker.markFailure('tier-402', 'credit_402', null, { nowMs: t0 })
  assert(c402 && c402.cooldownMs === 300000, 'credit_402 cools down for 300000ms (5 min)')
  assert(c402.untilMs === t0 + 300000, 'credit_402 untilMs = now + 300000ms')
  const c429 = tracker.markFailure('tier-429', 'rate_limit_429', null, { nowMs: t0 })
  assert(c429 && c429.cooldownMs === 90000, 'legacy rate_limit_429 alias cools down for 90000ms (90 s)')
  const c429b = tracker.markFailure('tier-429b', 'rate_429', null, { nowMs: t0 })
  assert(c429b.cooldownMs === 90000, 'rate_429 cools down for 90000ms (90 s)')
  const cTransient = tracker.markFailure('tier-503', 'service_503', null, { nowMs: t0 })
  assert(cTransient.cooldownMs === 45000, 'service_503 uses the 45000ms transient tier')
  const cUnknown = tracker.markFailure('tier-unknown', 'connection_reset', null, { nowMs: t0 })
  assert(cUnknown.cooldownMs === 45000, 'other connection errors default to 45000ms')
  assert(
    c402.cooldownMs > c429.cooldownMs && c429.cooldownMs > cUnknown.cooldownMs,
    'tier ordering credit_402 > rate_429 > other',
  )
  const custom = createRouteHealthTracker({ cooldownMsByReason: { credit_402: 1234 } })
  assert(
    custom.markFailure('tier-custom', 'credit_402', null, { nowMs: t0 }).cooldownMs === 1234,
    'cooldownMsByReason override still wins over the tier default',
  )

  // ---- 2) shouldSkipRoute -----------------------------------------------------------
  const skip402 = tracker.shouldSkipRoute('tier-402', undefined, t0 + 1000)
  assert(skip402.skip === true && skip402.reason === 'credit_402', 'shouldSkipRoute flags a 402-cooled channel')
  assert(skip402.retryAfterMs === 299000 && skip402.untilMs === t0 + 300000, 'shouldSkipRoute reports retryAfterMs/untilMs')
  const expired = tracker.shouldSkipRoute('tier-402', undefined, t0 + 300001)
  assert(expired.skip === false && expired.retryAfterMs === 0, 'shouldSkipRoute unparks the channel once the window elapses')
  const unknown = tracker.shouldSkipRoute('never-seen', undefined, t0)
  assert(unknown.skip === false && unknown.reason === null, 'unknown channel is never skipped')
  assert(tracker.cooldownMsFor('credit_402') === 300000, 'cooldownMsFor exposes the resolved tier duration')

  // ---- 3) route vs route/model granularity ------------------------------------------
  const t1 = 2_000_000
  tracker.markFailure({ route: 'gran-wb', model: 'model-a' }, 'credit_402', null, { nowMs: t1 })
  const snapKeys = tracker.snapshot(t1 + 1).map((s) => s.key)
  assert(
    snapKeys.includes('gran-wb') && snapKeys.includes('gran-wb/model-a'),
    'failure with a model records both route and route/model entries',
  )
  assert(tracker.shouldSkipRoute('gran-wb', 'model-a', t1 + 1).skip === true, 'model level cooldown is honoured')
  assert(
    tracker.shouldSkipRoute('gran-wb', 'model-b', t1 + 1).skip === true,
    'channel level cooldown parks sibling models too',
  )
  tracker.markFailure('gran-wb2', 'rate_429', null, { model: 'model-x', scope: 'model', nowMs: t1 })
  assert(
    tracker.shouldSkipRoute('gran-wb2', 'model-x', t1 + 1).skip === true,
    'model-scoped cooldown parks that model',
  )
  assert(
    tracker.shouldSkipRoute('gran-wb2', 'model-y', t1 + 1).skip === false,
    'model-scoped cooldown leaves sibling models eligible',
  )

  // ---- 4) selectHealthyCandidate ----------------------------------------------------
  const s0 = 3_000_000
  const sel = createRouteHealthTracker()
  sel.markFailure('cand-a', 'credit_402', null, { nowMs: s0 })
  const picked = sel.selectHealthyCandidate([
    { route: 'cand-a', model: 'm1' },
    { route: 'cand-b', model: 'm1' },
    { route: 'cand-c', model: 'm1' },
  ], s0 + 1000)
  assert(picked.candidate && picked.candidate.route === 'cand-b', 'selectHealthyCandidate skips the cooling candidate')
  assert(picked.index === 1 && picked.skipped === false, 'selectHealthyCandidate returns the first healthy index')
  assert(
    picked.skippedCandidates.length === 1
      && picked.skippedCandidates[0].route === 'cand-a'
      && picked.skippedCandidates[0].reason === 'credit_402',
    'skipped candidates are audited with route + reason',
  )
  assert(picked.skippedCandidates[0].retryAfterMs === 299000, 'audit entry carries the remaining cooldown')

  const allCooling = createRouteHealthTracker()
  allCooling.markFailure('all-a', 'credit_402', null, { nowMs: s0 })
  allCooling.markFailure('all-b', 'rate_429', null, { nowMs: s0 })
  allCooling.markFailure('all-c', 'totally_unknown', null, { nowMs: s0 })
  const forced = allCooling.selectHealthyCandidate([
    { route: 'all-a' },
    { route: 'all-b' },
    { route: 'all-c' },
  ], s0 + 1000)
  assert(forced.skipped === true && forced.candidate.route === 'all-c', 'all cooling -> earliest expiry candidate (no deadlock)')
  assert(forced.untilMs === s0 + 45000 && forced.retryAfterMs === 44000, 'earliest expiry is what gets reported')
  assert(forced.skippedCandidates.length === 3, 'every passed over candidate is audited')

  const partial = createRouteHealthTracker()
  partial.markFailure('mix', 'rate_429', null, { model: 'bad', scope: 'model', nowMs: s0 })
  const mixPick = partial.selectHealthyCandidate([
    { route: 'mix', model: 'bad' },
    { route: 'mix', model: 'good' },
  ], s0 + 10)
  assert(
    mixPick.index === 1 && mixPick.candidate.model === 'good',
    'selectHealthyCandidate prefers the sibling model of a partially parked channel',
  )
  assert(mixPick.skippedCandidates[0].model === 'bad', 'audit entry names the parked model')
  const plain = partial.selectHealthyCandidate(['plain-route'], s0 + 10)
  assert(plain.index === 0 && plain.skipped === false && plain.candidate === 'plain-route', 'plain string candidates still work')
  const empty = partial.selectHealthyCandidate([], s0 + 10)
  assert(empty.candidate === null && empty.index === -1 && empty.skipped === false, 'empty candidate list yields a null candidate')

  // ---- 5) clearRouteCooldown --------------------------------------------------------
  const q0 = 4_000_000
  const clr = createRouteHealthTracker()
  clr.markFailure('quota-wb', 'credit_402', null, { nowMs: q0 })
  clr.markFailure({ route: 'quota-wb', model: 'm1' }, 'credit_402', null, { nowMs: q0 })
  assert(clr.shouldSkipRoute('quota-wb', 'm1', q0 + 1).skip === true, 'channel + model cooling before the quota refresh')
  assert(clr.clearRouteCooldown('quota-wb') === true, 'clearRouteCooldown reports the release')
  assert(clr.shouldSkipRoute('quota-wb', 'm1', q0 + 1).skip === false, 'quota refresh releases the 402 cooldown')
  assert(clr.snapshot(q0 + 1).length === 0, 'no cooldown entry survives clearRouteCooldown')
  assert(clr.clearRouteCooldown('quota-wb') === false, 'clearRouteCooldown is idempotent')
  assert(clr.clearRouteCooldown('') === false, 'clearRouteCooldown ignores an empty route')

  // ---- 6) existing surface stays backward compatible --------------------------------
  const legacy = createRouteHealthTracker()
  legacy.markFailure('legacy-wb', 'credit_402', 'http 402', { nowMs: q0 })
  assert(legacy.isCoolingDown('legacy-wb', q0 + 1).cooling === true, 'isCoolingDown(route, nowMs) still reports cooling')
  assert(legacy.markSuccess('legacy-wb') === true, 'markSuccess clears the route cooldown')
  assert(legacy.isCoolingDown('legacy-wb', q0 + 1).cooling === false, 'route is healthy again after success')
  legacy.markFailure('legacy-cool', 'rate_429', null, { nowMs: q0 })
  const eligible = legacy.filterEligibleRoutes([{ route: 'legacy-cool' }, { route: 'legacy-wb' }, 'plain-route'], q0 + 1)
  assert(
    eligible.length === 2 && eligible[0].route === 'legacy-wb' && eligible[1] === 'plain-route',
    'filterEligibleRoutes still drops cooling routes and keeps order',
  )
  const legacySnap = legacy.snapshot(q0 + 1)
  assert(
    legacySnap.some((s) => s.route === 'legacy-cool' && s.reason === 'rate_429' && s.cooling === true),
    'snapshot keeps the legacy field semantics',
  )

  // ---- 7) optional named shared state (so module helpers see the same cooldowns) -----
  const sharedA = createRouteHealthTracker({ trackerId: 'unit-shared' })
  const sharedB = createRouteHealthTracker({ trackerId: 'unit-shared' })
  sharedA.markFailure('shared-wb', 'credit_402', null, { nowMs: q0 })
  assert(
    sharedB.shouldSkipRoute('shared-wb', undefined, q0 + 1).skip === true,
    'trackers sharing a trackerId observe the same cooldowns',
  )
  assert(sharedB.clearRouteCooldown('shared-wb') === true, 'either shared tracker can release the cooldown')
  assert(
    sharedA.shouldSkipRoute('shared-wb', undefined, q0 + 1).skip === false,
    'the release propagates to the other shared tracker',
  )
  assert(
    createRouteHealthTracker().shouldSkipRoute('shared-wb', undefined, q0 + 1).skip === false,
    'trackers without a trackerId stay isolated',
  )

  console.log('[OK] 2. Route cooldown tiers, shouldSkipRoute, selectHealthyCandidate & clearRouteCooldown verified')
}

// Cross-module wiring check for the global concurrency gate + unified attempt budget.
// This asserts behaviour/contracts across server.mjs + dispatcher.mjs + tool-router.mjs by text
// (semantic anchors — function bodies / call sites), NOT by line order or neighbouring branches,
// so reordering unrelated code no longer breaks the architecture suite.
function testConcurrencyWiring() {
  const serverSrc = fs.readFileSync(serverPath, 'utf8')
  const dispatcherSrc = fs.readFileSync(path.join(pluginRoot, 'src', 'worker', 'dispatcher.mjs'), 'utf8')
  const routerSrc = fs.readFileSync(path.join(pluginRoot, 'src', 'mcp', 'tool-router.mjs'), 'utf8')

  assert(serverSrc.includes("import { getGlobalConcurrencyGate, createAttemptBudget } from './src/worker/concurrency-gate.mjs'"), 'server imports concurrency gate helpers')
  assert(/getGlobalConcurrencyGate\(\)\.run\(/.test(serverSrc), 'server wraps real dispatch in the global gate')
  assert(/createAttemptBudget\(\{ maxTotalAttempts: 4 \}\)/.test(serverSrc), 'server creates a per-dispatch unified budget')
  assert(/runVerifyAndAutoFix\(\{[\s\S]*?attemptBudget/.test(serverSrc), 'server shares budget with verify auto-fix')
  assert(/maybeResumeTimeout\(\{[\s\S]*?attemptBudget/.test(serverSrc), 'server shares budget with timeout resume')
  assert(/runTimeoutAutoResume\(\{[\s\S]*?attemptBudget/.test(dispatcherSrc), 'dispatcher forwards budget to timeout resume')
  assert(/verifyCmd\.argv/.test(dispatcherSrc) && /verifyCmd\.argv/.test(routerSrc), 'both hasVerifyCommand variants accept { argv }')

  // Behavioural (not textual): the shared gate really caps concurrent work, and the budget really
  // caps total attempts across both kinds.
  const prev = process.env.NEON_DSH_MAX_CONCURRENCY
  try {
    process.env.NEON_DSH_MAX_CONCURRENCY = '2'
    const gate = resetGlobalConcurrencyGate(2)
    assert(gate.getStats().maxConcurrency === 2, 'global gate honours the configured ceiling')
    assert(getGlobalConcurrencyGate() === gate, 'getGlobalConcurrencyGate returns the shared instance')
    const budget = createAttemptBudget()
    assert(budget.maxTotalAttempts === DEFAULT_MAX_TOTAL_ATTEMPTS, 'default total budget is 4')
    for (let i = 0; i < 4; i += 1) assert(budget.consume(i % 2 ? 'auto_fix' : 'timeout_resume').allowed === true, 'budget grants 4 attempts')
    assert(budget.consume('auto_fix').allowed === false, 'budget refuses the 5th attempt')
    assert(budget.snapshot().breakdown.timeout_resume === 2 && budget.snapshot().breakdown.auto_fix === 2, 'breakdown splits 2 + 2')
  } finally {
    resetGlobalConcurrencyGate()
    if (prev === undefined) delete process.env.NEON_DSH_MAX_CONCURRENCY
    else process.env.NEON_DSH_MAX_CONCURRENCY = prev
  }

  console.log('[OK] 6. Global concurrency gate & unified attempt budget wiring verified')
}

function testInstallers() {
  const out = execFileSync(process.execPath, [installMjsPath, '--dry-run', '--json'], { encoding: 'utf8' })
  const res = JSON.parse(out.trim())
  assert(res.ok === true && res.dryRun === true, 'install.mjs --dry-run --json ok')

  const psBuf = fs.readFileSync(installPs1Path)
  assert(psBuf.length >= 3 && psBuf[0] === 0xEF && psBuf[1] === 0xBB && psBuf[2] === 0xBF, 'install.ps1 has UTF-8 BOM')
  if (process.platform === 'win32') {
    const psErrs = execFileSync('powershell.exe', [
      '-NoProfile', '-Command',
      `$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${installPs1Path.replace(/'/g, "''")}',[ref]$t,[ref]$e);Write-Output $e.Count`,
    ], { encoding: 'utf8' }).trim()
    assert(psErrs === '0', `install.ps1 parse errors: ${psErrs}`)
  }
  console.log('[OK] 4. Cross-platform install.mjs dryRun & install.ps1 BOM/AST verified')
}

// Offline unit tests for src/routes/connector-updater.mjs: a mock `spawnImpl` simulates the
// package manager so no real npm/pnpm process (and no network registry) is ever touched.
function testConnectorUpdater() {
  const makeMockSpawn = (outcomes) => {
    const calls = []
    let i = 0
    const spawnImpl = (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts.cwd })
      // Only npm/pnpm invocations consume scripted outcomes; the sync-routes child is never
      // spawned because SYNC_SCRIPT points at a non-existent path (early-return fixture).
      const o = cmd === 'npm' || cmd === 'pnpm' ? (outcomes[i++] || { code: 0, stderr: '' }) : { code: 0 }
      const listeners = {}
      // Emit close on a later tick so data handlers fire first, like a real child process.
      setTimeout(() => listeners.close && listeners.close(o.code), 0)
      return {
        stdout: { on: (ev, fn) => { if (ev === 'data') fn(Buffer.from(o.stdout || '')) } },
        stderr: { on: (ev, fn) => { if (ev === 'data') fn(Buffer.from(o.stderr || '')) } },
        on: (ev, fn) => { listeners[ev] = fn },
      }
    }
    return { spawnImpl, calls }
  }

  const makeUpdater = (spawnImpl, overrides = {}) => createConnectorUpdater({
    DESKTOP_HOME: '/tmp/dsh',
    DESKTOP_PROFILE_DIR: '/tmp/dsh/profile',
    EFFECTIVE_DSH_HOME: '/tmp/dsh',
    POWER_SHELL: 'powershell.exe',
    ROUTES_DIR: '/tmp/dsh/routes',
    SYNC_SCRIPT: '/tmp/dsh/sync.mjs', // does not exist -> runSyncRoutes returns early, no spawn
    SYNC_MODE: 'node',
    __dirname: '/plugin',
    describeRuntime: () => ({}),
    killProcessTree: () => {},
    listRoutes: () => [],
    loadChannelRegistry: () => ({
      list: [{ kind: 'connector', route: 'wb', pluginPackage: 'pkg-conn', displayName: 'Conn' }],
    }),
    resolveConnectorPkgDir: () => '/plugin/node_modules/pkg-conn',
    // Return a fake registry response directly so checkConnectors never calls global fetch.
    withTimeout: async () => ({ version: '9.9.9' }),
    spawnImpl,
    ...overrides,
  })

  return (async () => {
    // 1) ERESOLVE on the first install -> one --force retry -> overall ok:true with markers.
    {
      const { spawnImpl, calls } = makeMockSpawn([
        { code: 1, stderr: 'npm ERR! ERESOLVE could not resolve dependency peer conflict' },
        { code: 0, stderr: '' },
      ])
      const r = await makeUpdater(spawnImpl).updateConnectors({ packages: ['wb'] })
      assert(r.ok === true, 'ERESOLVE retry path returns ok:true')
      assert(calls.length === 2, 'npm invoked exactly twice (initial + retry)')
      assert(calls[0].cmd === 'npm' && calls[1].cmd === 'npm', 'both invocations use npm')
      assert(calls[1].args.includes('--force'), 'retry uses --force')
      assert(!calls[1].args.includes('--legacy-peer-deps'), '--legacy-peer-deps is never used')
      assert(r.logs[0].usedForceFallback === true, 'final log entry has usedForceFallback')
      assert(r.logs[0].initialExitCode === 1, 'final log entry records initialExitCode')
    }

    // 2) A non-peer failure (EBUSY) must NOT trigger the --force fallback; locked hint preserved.
    {
      const { spawnImpl, calls } = makeMockSpawn([{ code: 1, stderr: 'EBUSY resource locked' }])
      const r = await makeUpdater(spawnImpl).updateConnectors({ packages: ['wb'] })
      assert(r.ok === false, 'EBUSY path reports failure')
      assert(calls.length === 1, 'no retry for non-peer failures')
      assert(!r.logs[0].usedForceFallback, 'no force fallback marker on EBUSY')
      assert(String(r.error).includes('DSH'), 'locked-file hint is preserved')
    }

    // 3) A file lock (EBUSY) on the desktop profile dir must transparently fall back to the
    //    plugin's own node_modules and still report success (zero downtime, DSH stays open).
    {
      const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-fallback-'))
      const pkgDir = path.join(profileDir, 'node_modules', 'pkg-conn')
      fs.mkdirSync(pkgDir, { recursive: true })
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ version: '1.0.0' }), 'utf8')
      const { spawnImpl, calls } = makeMockSpawn([
        { code: 1, stderr: 'EBUSY resource locked by another process' },
        { code: 0, stderr: '' },
      ])
      const r = await makeUpdater(spawnImpl, {
        DESKTOP_PROFILE_DIR: profileDir,
        resolveConnectorPkgDir: () => pkgDir,
      }).updateConnectors({ packages: ['wb'] })
      assert(r.ok === true, 'EBUSY on desktop profile dir returns ok:true after plugin fallback')
      assert(r.pluginFallbackUsed === true, 'top-level pluginFallbackUsed marker is set')
      assert(typeof r.note === 'string' && r.note.includes('无需关闭'), 'note explains zero-downtime fallback')
      assert(calls.length === 2, 'npm invoked twice (desktop attempt + plugin fallback)')
      assert(calls[0].cmd === 'npm' && calls[1].cmd === 'npm', 'both invocations use npm')
      assert(calls[0].cwd === profileDir, 'first install targeted the desktop profile dir')
      assert(calls[1].cwd === '/plugin', 'fallback install targeted the plugin dir __dirname')
      const last = r.logs[r.logs.length - 1]
      assert(last.usedPluginFallback === true, 'last log records usedPluginFallback === true')
      assert(last.fallbackWorkDir === '/plugin', 'last log records fallbackWorkDir === __dirname')
      assert(last.initialWorkDir === profileDir, 'last log records initialWorkDir === desktop profile dir')
      fs.rmSync(profileDir, { recursive: true, force: true })
    }

    console.log('[OK] 5. Connector updater ERESOLVE retry, EBUSY no-retry & plugin fallback verified')
  })()
}

// `--cooldown-unit-only` runs just the dependency-free cooldown unit tests. It is the
// sandbox-friendly path: no MCP server is spawned, so no piped stdio / named pipes are
// needed. Plain `node scripts/test-arch.mjs` (npm run test:arch) still runs everything.
const cliArgs = new Set(process.argv.slice(2))
const unitOnly = cliArgs.has('--cooldown-unit-only') || cliArgs.has('--unit-only')

try {
  if (unitOnly) {
    testCooldownUnit()
    testConcurrencyWiring()
    await testConnectorUpdater()
    console.log('\nUNIT TESTS PASSED!')
  } else {
    setupFixtures()
    await testPersistenceAndCooldown()
    testCooldownUnit()
    testConcurrencyWiring()
    testInstallers()
    await testConnectorUpdater()
    console.log('\nALL ARCH TESTS PASSED!')
  }
} catch (err) {
  console.error('\nARCH TEST FAILED:', err.message)
  process.exitCode = 1
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
}
