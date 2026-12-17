#!/usr/bin/env node
// Tests for Best-of-N race mode (`mode: 'race'`) across the three layers it touches:
//
//   1. src/mcp/tool-router.mjs — the pre-flight gate: `multimodel_parallel` and `deepseek_parallel`
//      must route to the same batch logic, `dryRun: true` bypasses the gate, and a real race needs an
//      objective referee (`verifyCmd`) plus an explicit `allowPaidInRace: true` opt-in before an
//      official paid channel (apikey / account) or a creditMultiplier > 1 model may take part.
//   2. src/worker/dispatcher.mjs + src/parallel/scope-guard.mjs — end-to-end inside a temporary git
//      repository with a simulated `runWorkerWithFallback`: the fast branch wins, the slow branch is
//      cancelled through `cancelJobDeep`, only the winner's worktree is synced back into the real
//      workspace, every loser is discarded (skipSync) and all temporary worktrees are cleaned up.
//   3. src/jobs/pipeline-runner.mjs — a `kind: 'parallel'` stage may declare `mode` /
//      `allowPaidInRace`; both are normalized there and forwarded to the parallel runner (and the
//      dispatcher stage executor hands them on to `runParallelTasks`).
//
// Node built-ins only (assert / fs / os / path / child_process). git is driven with file-descriptor
// capture instead of pipes, because pipes are blocked inside the test sandbox.
//
// Run: node scripts/test-parallel-race.mjs

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createToolRouter } from '../src/mcp/tool-router.mjs'
import { createWorkerDispatcher } from '../src/worker/dispatcher.mjs'
import { normalizePipelineSpec, runPipeline } from '../src/jobs/pipeline-runner.mjs'
import {
  attributeParallelChanges,
  createWorktreeForTask,
  syncAndCleanupWorktree,
} from '../src/parallel/scope-guard.mjs'

// ---------- tiny test harness ----------

let passed = 0
const failures = []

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Sleep in small steps and bail out as soon as `isCancelled()` flips: this is what a real
 * `runWorkerWithFallback` looks like from the race's point of view — `cancelJobDeep` kills the
 * worker process, so the branch stops early instead of running to its full duration.
 */
async function waitOrCancelled(ms, isCancelled) {
  const deadline = Date.now() + ms
  for (;;) {
    if (isCancelled && isCancelled()) return true
    const left = deadline - Date.now()
    if (left <= 0) return false
    await sleep(Math.min(20, left))
  }
}

// ---------- git helper (file-descriptor capture; pipes are blocked in sandboxes) ----------

function git(cwd, args) {
  const ioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-race-git-'))
  const outPath = path.join(ioDir, 'out.bin')
  const errPath = path.join(ioDir, 'err.bin')
  let outFd = null
  let errFd = null
  try {
    outFd = fs.openSync(outPath, 'w')
    errFd = fs.openSync(errPath, 'w')
    const res = spawnSync('git', args, {
      cwd,
      windowsHide: true,
      timeout: 120_000,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_PAGER: 'cat',
      },
      stdio: ['ignore', outFd, errFd],
    })
    if (res.error) throw new Error(`git ${args.join(' ')}: ${res.error.message}`)
    return {
      status: res.status,
      stdout: fs.readFileSync(outPath, 'utf8').replace(/\r/g, ''),
      stderr: fs.readFileSync(errPath, 'utf8').replace(/\r/g, ''),
    }
  } finally {
    if (outFd !== null) { try { fs.closeSync(outFd) } catch {} }
    if (errFd !== null) { try { fs.closeSync(errFd) } catch {} }
    try { fs.rmSync(ioDir, { recursive: true, force: true }) } catch {}
  }
}

function gitOk(cwd, args) {
  const res = git(cwd, args)
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败：${(res.stderr || res.stdout || '').trim()}`)
  }
  return res.stdout
}

function hasGit() {
  try {
    return git(process.cwd(), ['--version']).status === 0
  } catch {
    return false
  }
}

const GIT = hasGit()

function commitAll(dir, message) {
  gitOk(dir, ['add', '-A'])
  gitOk(dir, [
    '-c', 'user.email=race@test.local',
    '-c', 'user.name=Race Test',
    'commit', '-m', message, '--no-gpg-sign',
  ])
}

function statusPorcelain(dir) {
  return gitOk(dir, ['status', '--porcelain', '-uall'])
}

function worktreeMetaLeftovers(repoDir) {
  const dir = path.join(repoDir, '.git', 'worktrees')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter(Boolean)
}

const read = (file) => fs.readFileSync(file, 'utf8')

// ---------- shared fakes ----------

/** Route catalogue shaped like server.mjs `listRoutes()`, carrying the credit multipliers. */
function fakeRoutes() {
  return [
    {
      route: 'workbuddy',
      models: [
        { id: 'free-model', multiplier: 0 },
        { id: 'flash-free', multiplier: 1 },
        { id: 'paid-model', creditMultiplier: 2.5 },
      ],
    },
    { route: 'trae', models: [{ id: 'mimo-v2.6-flash', multiplier: 1 }] },
    { route: 'apikey', models: [{ id: 'deepseek-chat', multiplier: 1 }] },
    { route: 'account', models: [{ id: 'glm-5.4', multiplier: 1 }] },
    // 没有任何倍率元数据的通道/模型：门禁不能凭猜测误伤。
    { route: 'qwenwork', models: [{ id: 'mystery-model' }] },
  ]
}

/** Real dispatcher used to supply the router's normalization / validation surface. */
function makeBaseDispatcher(overrides = {}) {
  let seq = 0
  return createWorkerDispatcher({
    listRoutes: fakeRoutes,
    resolveConnectorMeta: (route) => ({ key: String(route || 'auto'), pluginId: 'llm-x', meta: {} }),
    newJobId: () => `race-job-${seq += 1}`,
    recordDispatchHistory: () => {},
    attributeParallelChanges,
    quotaDeltaOf: (before, after) => (typeof before === 'number' && typeof after === 'number'
      ? Number((after - before).toFixed(4))
      : null),
    VERIFY_MAX_AUTO_FIX_ROUNDS: 3,
    VERIFY_DEFAULT_TIMEOUT_MS: 120000,
    ...overrides,
  })
}

/**
 * Tool router wired to the real dispatcher normalizers, with `runParallelTasks` replaced by a spy so
 * a routing test can assert exactly what the batch layer would have received (and that a rejected
 * batch never reaches it at all).
 */
function makeRouter(overrides = {}) {
  const base = makeBaseDispatcher()
  const calls = []
  const router = createToolRouter({
    callHostTool: async () => null,
    listRoutes: fakeRoutes,
    getRouteCatalog: (route) => fakeRoutes().find((r) => r.route === String(route || '').toLowerCase()) || null,
    toFiniteNumber: base.toFiniteNumber,
    normalizeParallelTasks: base.normalizeParallelTasks,
    validateWorkerInput: base.validateWorkerInput,
    runParallelTasks: async (opts) => {
      calls.push(opts)
      return {
        ok: true,
        total: opts.tasks.length,
        succeeded: opts.tasks.length,
        failed: 0,
        mode: opts.mode === 'race' ? 'race' : undefined,
        winner: opts.mode === 'race' ? { id: opts.tasks[0].id, syncedFiles: [] } : undefined,
        cancelledLosers: opts.mode === 'race' ? opts.tasks.slice(1).map((t) => t.id) : undefined,
        allowPaidInRace: opts.allowPaidInRace === true,
        results: opts.tasks.map((t) => ({ id: t.id, ok: true, dryRun: t.dryRun === true, workDir: t.workDir })),
        conflicts: [],
        violations: [],
      }
    },
    ...overrides,
  })
  return { router, calls }
}

/** race 端到端用的 dispatcher：真实 worktree + 记录每一次 cancelJobDeep。 */
function makeRaceDispatcher({ worker, cancelJobDeep, worktree = true }) {
  let seq = 0
  return createWorkerDispatcher({
    listRoutes: fakeRoutes,
    resolveConnectorMeta: (route) => ({ key: String(route || 'auto'), pluginId: 'llm-x', meta: {} }),
    newJobId: () => `race-job-${seq += 1}`,
    recordDispatchHistory: () => {},
    attributeParallelChanges,
    quotaDeltaOf: (before, after) => (typeof before === 'number' && typeof after === 'number'
      ? Number((after - before).toFixed(4))
      : null),
    // worktree 依赖缺席时 race 仍按 partition 的共享工作区跑，用于只验证接线的用例。
    ...(worktree ? { createWorktreeForTask, syncAndCleanupWorktree } : {}),
    runWorkerWithFallback: worker,
    cancelJobDeep,
  })
}

// ===========================================================================
// 1. tool-router：race 路由与前置门禁
// ===========================================================================

section('tool-router：race 路由与 verifyCmd / 付费通道门禁')

const RACE_TASKS = () => ([
  { id: 'fast-winner', task: '实现方案 A', workDir: 'C:/repo', dryRun: true, route: 'workbuddy', model: 'free-model' },
  { id: 'slow-loser', task: '实现方案 B', workDir: 'C:/repo', dryRun: true, route: 'trae', model: 'mimo-v2.6-flash' },
])

await test('multimodel_parallel 与 deepseek_parallel 路由一致，dryRun 放行 race', async () => {
  const { router, calls } = makeRouter()
  const a = await router.callTool('multimodel_parallel', { mode: 'race', dryRun: true, tasks: RACE_TASKS() })
  const b = await router.callTool('deepseek_parallel', { mode: 'race', dryRun: true, tasks: RACE_TASKS() })

  assert.equal(a.isError, false, `multimodel_parallel 干跑不应报错：${a.content?.[0]?.text}`)
  assert.equal(b.isError, false, `deepseek_parallel 干跑不应报错：${b.content?.[0]?.text}`)
  assert.equal(
    JSON.stringify(a.structuredContent),
    JSON.stringify(b.structuredContent),
    '两个工具名必须给出完全一致的聚合结果',
  )
  assert.equal(a.structuredContent.ok, true, '结果形状来自批次层')
  assert.equal(a.structuredContent.mode, 'race', 'mode 透传到批次结果')

  assert.equal(calls.length, 2, '两个工具名各派发一次')
  assert.deepEqual(calls[0], calls[1], '两个工具名传给 runParallelTasks 的参数必须逐字段一致')
  assert.equal(calls[0].mode, 'race', 'race 模式透传')
  assert.equal(calls[0].allowPaidInRace, false, '未显式同意付费时透传 false')
  assert.deepEqual(calls[0].tasks.map((t) => t.id), ['fast-winner', 'slow-loser'], '任务顺序保持')
  assert.ok(
    calls.every((c) => c.tasks.every((t) => t.dryRun === true)),
    'dryRun 标记必须到达每个子任务（worktree 隔离在干跑时跳过）',
  )
})

await test('dryRun 时不要求 verifyCmd；非 dryRun 缺裁判则拒绝', async () => {
  const { router, calls } = makeRouter()
  const taskless = () => ([{ id: 'a', task: '写实现', workDir: 'C:/repo' }])

  const dry = await router.callTool('multimodel_parallel', { mode: 'race', dryRun: true, tasks: taskless() })
  assert.equal(dry.isError, false, `dryRun 只校验输入，应放行：${dry.content?.[0]?.text}`)
  assert.equal(calls.length, 1, 'dryRun 已派发')

  const real = await router.callTool('multimodel_parallel', { mode: 'race', tasks: taskless() })
  assert.equal(real.isError, true, '真实 race 缺少 verifyCmd 必须被拒绝')
  assert.equal(calls.length, 1, '被拒绝的批次不得进入派发层')
  assert.match(real.content[0].text, /race/, '错误信息点明 race 模式')
  assert.match(real.content[0].text, /verifyCmd/, '错误信息提示需要 verifyCmd')

  // 派发层拿到 verifyCmd 后同样能跑起来（正向护栏）。
  const ok = await router.callTool('multimodel_parallel', { mode: 'race', verifyCmd: 'npm test', tasks: taskless() })
  assert.equal(ok.isError, false, `带 verifyCmd 的 race 应放行：${ok.content?.[0]?.text}`)
  assert.equal(calls.length, 2, '放行后才派发')
  assert.equal(calls[1].tasks[0].verifyCmd, 'npm test', '顶层 verifyCmd 继承到每个子任务')
})

await test('verifyCmd 的“有没有”与 hasVerifyCommand 判定一致', async () => {
  const cases = [
    [undefined, false],
    [null, false],
    ['', false],
    ['   ', false],
    [[], false],
    [{}, false],
    [{ cmd: '' }, false],
    [{ cmd: 'npm test' }, true],
    ['npm test', true],
    [['node --check a.mjs'], true],
    [[''], true], // 非空数组即视为已给出裁判命令
  ]
  for (const [verifyCmd, expectPass] of cases) {
    const { router, calls } = makeRouter()
    const res = await router.callTool('multimodel_parallel', {
      mode: 'race',
      ...(verifyCmd === undefined ? {} : { verifyCmd }),
      tasks: [{ id: 'a', task: '写实现', workDir: 'C:/repo' }],
    })
    assert.equal(
      res.isError,
      !expectPass,
      `verifyCmd=${JSON.stringify(verifyCmd)} 期望${expectPass ? '放行' : '拒绝'}，实际 ${JSON.stringify(res.content?.[0]?.text)}`,
    )
    assert.equal(calls.length, expectPass ? 1 : 0, `verifyCmd=${JSON.stringify(verifyCmd)} 的派发次数`)
  }
})

await test('race 默认拒绝 apikey / account 官方付费通道，allowPaidInRace 后放行', async () => {
  for (const route of ['apikey', 'account']) {
    const { router, calls } = makeRouter()
    const tasks = () => ([{ id: 'a', task: '写实现', workDir: 'C:/repo', route }])
    const blocked = await router.callTool('multimodel_parallel', { mode: 'race', verifyCmd: 'npm test', tasks: tasks() })
    assert.equal(blocked.isError, true, `${route} 通道默认不得参与 race`)
    assert.equal(calls.length, 0, `${route} 被拒绝时不得派发`)
    assert.match(blocked.content[0].text, /race/, '错误信息点明 race 模式')
    assert.ok(blocked.content[0].text.includes(route), `错误信息点名 ${route} 通道`)
    assert.match(blocked.content[0].text, /allowPaidInRace/, '错误信息给出放行方式')

    // 字符串 'true' 不算同意：门禁要求真正的布尔 true。
    const strTrue = await router.callTool('multimodel_parallel', {
      mode: 'race', allowPaidInRace: 'true', verifyCmd: 'npm test', tasks: tasks(),
    })
    assert.equal(strTrue.isError, true, 'allowPaidInRace 必须是布尔 true')
    assert.equal(calls.length, 0, '字符串 true 不得放行')

    const allowed = await router.callTool('multimodel_parallel', {
      mode: 'race', allowPaidInRace: true, verifyCmd: 'npm test', tasks: tasks(),
    })
    assert.equal(allowed.isError, false, `allowPaidInRace: true 后 ${route} 应放行：${allowed.content?.[0]?.text}`)
    assert.equal(calls.length, 1, `${route} 放行后派发一次`)
    assert.equal(calls[0].allowPaidInRace, true, '放行标记透传')
    assert.equal(calls[0].mode, 'race', '模式仍是 race')
  }
})

await test('race 默认拒绝 creditMultiplier > 1 的模型，免费/未知倍率不误伤', async () => {
  const { router, calls } = makeRouter()
  const call = (route, model) => router.callTool('multimodel_parallel', {
    mode: 'race',
    verifyCmd: 'npm test',
    tasks: [{ id: 'a', task: '写实现', workDir: 'C:/repo', route, model }],
  })

  const paid = await call('workbuddy', 'paid-model')
  assert.equal(paid.isError, true, 'creditMultiplier 2.5 的模型默认不得参与 race')
  assert.equal(calls.length, 0, '被拒绝时不得派发')
  assert.match(paid.content[0].text, /倍率/, '错误信息说明是高倍率模型')
  assert.ok(paid.content[0].text.includes('paid-model'), '错误信息点名模型')
  assert.match(paid.content[0].text, /allowPaidInRace/, '错误信息给出放行方式')

  const paidOk = await router.callTool('multimodel_parallel', {
    mode: 'race',
    allowPaidInRace: true,
    verifyCmd: 'npm test',
    tasks: [{ id: 'a', task: '写实现', workDir: 'C:/repo', route: 'workbuddy', model: 'paid-model' }],
  })
  assert.equal(paidOk.isError, false, `allowPaidInRace: true 后高倍率模型应放行：${paidOk.content?.[0]?.text}`)
  assert.equal(calls.length, 1, '放行后派发一次')

  // multiplier === 1 属于「低倍率」，不在禁止范围内。
  assert.equal((await call('workbuddy', 'flash-free')).isError, false, '倍率 x1 模型放行')
  assert.equal((await call('trae', 'mimo-v2.6-flash')).isError, false, 'trae 免费模型放行')
  // 查不到倍率元数据时不得凭空拒绝（宁可放行，由真实额度层把关）。
  assert.equal((await call('qwenwork', 'mystery-model')).isError, false, '无倍率元数据的模型不误伤')
  assert.equal((await call('custom-relay', 'any-model')).isError, false, '通道目录里没有倍率信息时不误伤')
  assert.equal(calls.length, 5, '以上放行用例累计派发 5 次')
})

await test('非 race 批次不受门禁影响；mode 大小写/空白归一', async () => {
  const { router, calls } = makeRouter()

  const plain = await router.callTool('multimodel_parallel', {
    tasks: [{ id: 'a', task: '写实现', workDir: 'C:/repo', route: 'apikey' }],
  })
  assert.equal(plain.isError, false, `partition 批次无需 verifyCmd / allowPaidInRace：${plain.content?.[0]?.text}`)
  assert.equal(calls[0].mode, 'partition', '未传 mode 时按 partition')
  assert.equal(calls[0].allowPaidInRace, false, 'partition 下 allowPaidInRace 归一为 false')

  const explicit = await router.callTool('multimodel_parallel', {
    mode: 'partition',
    tasks: [{ id: 'a', task: '写实现', workDir: 'C:/repo' }],
  })
  assert.equal(explicit.isError, false, '显式 partition 照常放行')
  assert.equal(calls[1].mode, 'partition')

  const messy = await router.callTool('deepseek_parallel', {
    mode: '  RACE ',
    verifyCmd: ['npm test'],
    tasks: [{ id: 'a', task: '写实现', workDir: 'C:/repo' }],
  })
  assert.equal(messy.isError, false, `大小写/空白归一后仍识别为 race：${messy.content?.[0]?.text}`)
  assert.equal(calls[2].mode, 'race', '归一后的 race 透传给批次层')

  const bogus = await router.callTool('multimodel_parallel', {
    mode: 'duel',
    tasks: [{ id: 'a', task: '写实现', workDir: 'C:/repo', route: 'apikey' }],
  })
  assert.equal(bogus.isError, false, '未知 mode 退化为 partition，不触发 race 门禁')
  assert.equal(calls[3].mode, 'partition', '未知 mode 落回 partition')
})

await test('门禁在参数校验之前拦截：非法 tasks 仍给出参数错误', async () => {
  const { router, calls } = makeRouter()
  const empty = await router.callTool('multimodel_parallel', { mode: 'race', verifyCmd: 'npm test', tasks: [] })
  assert.equal(empty.isError, true, '空任务列表必须报错')
  assert.match(empty.content[0].text, /tasks/, '错误信息指向 tasks')
  assert.equal(calls.length, 0, '非法输入不得派发')

  const noWorkDir = await router.callTool('multimodel_parallel', {
    mode: 'race', verifyCmd: 'npm test', tasks: [{ id: 'a', task: '写实现' }],
  })
  assert.equal(noWorkDir.isError, true, '缺 workDir 必须报错')
  assert.equal(calls.length, 0, '校验失败不得派发')
})

// ===========================================================================
// 2. dispatcher + worktree 端到端（临时 git 仓库）
// ===========================================================================

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-race-test-'))

function setupRaceRepo(tag) {
  const repo = path.join(tmpRoot, `repo-${tag}`)
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  gitOk(repo, ['init'])
  // 固定换行符策略：worktree 检出结果必须与主工作区逐字节可比。
  gitOk(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'src', 'target.mjs'), 'export const impl = "base"\n')
  fs.writeFileSync(path.join(repo, 'README.md'), '# race fixture\n')
  commitAll(repo, `init ${tag}`)
  return repo
}

/** 模拟 worker：在自己的（worktree）目录里改同一个文件 + 落一个分支私有文件，然后按耗时/取消返回。 */
function makeWorker(delaysMs, seenJobs, { sharedFile = true } = {}) {
  return async (input, meta) => {
    const id = input.role
    const started = Date.now()
    if (meta && meta.jobId && seenJobs) seenJobs[id] = meta.jobId
    assert.ok(fs.existsSync(path.join(input.workDir, 'README.md')), `${id} 应在 worktree 检出目录里工作`)
    if (sharedFile) {
      fs.writeFileSync(path.join(input.workDir, 'src', 'target.mjs'), `export const impl = "${id}"\n`)
    }
    fs.writeFileSync(path.join(input.workDir, 'src', `${id}.mjs`), `export const branch = "${id}"\n`)
    const cancelled = await waitOrCancelled(delaysMs[id], () => (seenJobs && seenJobs.__isCancelled
      ? seenJobs.__isCancelled(meta.jobId)
      : false))
    if (cancelled) {
      return {
        ok: false,
        cancelled: true,
        error: `job ${meta.jobId} cancelled by race winner`,
        route: input.route || null,
        model: input.model || null,
        toolCalls: 2,
        durationMs: Date.now() - started,
        changed: [],
      }
    }
    return {
      ok: true,
      final: `${id} 完成`,
      route: input.route || null,
      model: input.model || null,
      toolCalls: 4,
      durationMs: Date.now() - started,
      changed: sharedFile ? ['src/target.mjs', `src/${id}.mjs`] : [`src/${id}.mjs`],
    }
  }
}

try {
  if (!GIT) {
    section('dispatcher + worktree：race 端到端（临时 git 仓库）')
    console.log('  ! 未找到 git，跳过 race 端到端测试')
  } else {
    section('dispatcher + worktree：race 端到端（临时 git 仓库）')

    await test('race：快分支胜出，慢分支被 cancelJobDeep 取消', async () => {
      const repo = setupRaceRepo('main')
      const jobIds = {}
      const cancelCalls = []
      const cancelledJobs = new Set()
      jobIds.__isCancelled = (jobId) => cancelledJobs.has(jobId)

      const dispatcher = makeRaceDispatcher({
        worker: makeWorker({ 'fast-winner': 120, 'slow-loser': 4000 }, jobIds),
        cancelJobDeep: (jobId) => {
          cancelCalls.push(jobId)
          cancelledJobs.add(jobId)
          return { ok: true, jobId, killed: true }
        },
      })
      const batchJob = { jobId: 'batch-race', subJobIds: [], lastEvent: '' }
      // 慢分支排在数组前面：证明胜出靠的是「先 ok」而不是「先声明」。
      const summary = await dispatcher.runParallelTasks({
        tasks: [
          { id: 'slow-loser', task: '实现方案 B', workDir: repo, route: 'workbuddy', model: 'free-model', verifyCmd: 'npm test' },
          { id: 'fast-winner', task: '实现方案 A', workDir: repo, route: 'trae', model: 'mimo-v2.6-flash', verifyCmd: 'npm test' },
        ],
        defaultWorkDir: repo,
        maxConcurrency: 2,
        mode: 'race',
        batchJob,
      })

      // ---- 批次结论 ----
      assert.equal(summary.ok, true, `race 只要有一个胜出就应整体成功：${summary.error}`)
      assert.equal(summary.mode, 'race', '结果标注 race 模式')
      assert.equal(summary.winner && summary.winner.id, 'fast-winner', 'winner 是先返回 ok 的分支')
      assert.equal(summary.winner.role, 'fast-winner', 'winner 附带 role')
      assert.deepEqual(summary.cancelledLosers, ['slow-loser'], '落败分支被记录为已取消')
      assert.equal(summary.allowPaidInRace, false, '未同意付费时结果如实回显 false')
      assert.equal(summary.total, 2)
      assert.equal(summary.succeeded, 1, '落败分支不计入成功')
      assert.equal(summary.failed, 1)
      assert.equal(summary.error, undefined, 'race 成功时不生成失败摘要')
      assert.deepEqual(summary.conflicts, [], '落败分支不上报改动，因此没有伪冲突')
      assert.deepEqual(summary.violations, [])

      // ---- 取消动作真的发生了 ----
      assert.ok(typeof jobIds['slow-loser'] === 'string', '慢分支拿到了自己的 subJobId')
      assert.deepEqual(cancelCalls, [jobIds['slow-loser']], 'cancelJobDeep 只对慢分支调用一次')
      assert.ok(!cancelCalls.includes(jobIds['fast-winner']), '胜者不会被取消')

      // ---- 只有胜者的改动回到主工作区 ----
      assert.equal(
        read(path.join(repo, 'src', 'target.mjs')),
        'export const impl = "fast-winner"\n',
        '共享文件保留胜者版本',
      )
      assert.ok(fs.existsSync(path.join(repo, 'src', 'fast-winner.mjs')), '胜者的新增文件已回写')
      assert.ok(!fs.existsSync(path.join(repo, 'src', 'slow-loser.mjs')), '败者的新增文件没有污染主工作区')
      const st = statusPorcelain(repo)
      assert.match(st, /^ M src\/target\.mjs$/m, '主工作区只剩胜者的修改')
      assert.match(st, /^\?\? src\/fast-winner\.mjs$/m, '主工作区只剩胜者的新增')
      assert.ok(!st.includes('slow-loser'), `主工作区不含败者痕迹：${st}`)

      // ---- 两侧 worktree 都清理干净 ----
      const win = summary.results.find((r) => r.id === 'fast-winner')
      const lose = summary.results.find((r) => r.id === 'slow-loser')
      assert.ok(win.worktree && win.worktree.worktreeDir !== repo, 'race 强制 worktree 隔离（未传 isolate 也生效）')
      assert.deepEqual([...win.syncedFiles].sort(), ['src/fast-winner.mjs', 'src/target.mjs'], '胜者同步清单')
      assert.deepEqual(win.worktree.errors, [], '胜者同步无错误')
      assert.equal(win.worktree.cleaned, true, '胜者 worktree 已清理')
      assert.ok(!fs.existsSync(win.worktree.worktreeDir), '胜者 worktree 目录已移除')
      assert.ok(!fs.existsSync(path.dirname(win.worktree.worktreeDir)), '胜者临时 holder 目录已移除')

      assert.equal(lose.ok, false, '败者分支自身以失败/取消收尾')
      assert.equal(lose.cancelled, true, '败者报告标注取消')
      assert.deepEqual(lose.syncedFiles, [], '败者改动被丢弃（skipSync），同步清单为空')
      assert.deepEqual(lose.worktree.copiedFiles, [], '败者没有任何拷贝回主工作区')
      assert.deepEqual(lose.worktree.skippedOutOfScope, [], '败者连收集改动都跳过了')
      assert.deepEqual(lose.worktree.errors, [], '败者丢弃过程无错误')
      assert.equal(lose.worktree.cleaned, true, '败者 worktree 同样已清理')
      assert.ok(!fs.existsSync(lose.worktree.worktreeDir), '败者 worktree 目录已移除')
      assert.ok(!fs.existsSync(path.dirname(lose.worktree.worktreeDir)), '败者临时 holder 目录已移除')

      assert.deepEqual(worktreeMetaLeftovers(repo), [], '.git/worktrees 无残留')
      assert.ok(!gitOk(repo, ['worktree', 'list', '--porcelain']).includes('acm-wt-'), 'git 不再登记任何测试 worktree')

      // ---- 批次进度与人类可读事件 ----
      assert.equal(batchJob.progress.completed, 2, '两个分支都计入了批次进度')
      assert.equal(batchJob.progress.succeeded, 1)
      assert.equal(batchJob.progress.failed, 1)
      assert.match(batchJob.lastEvent, /竞争模式完成：fast-winner 胜出，取消其余 1 个分支/, `批次事件：${batchJob.lastEvent}`)
    })

    await test('race：胜者诞生后不再启动排队分支', async () => {
      const repo = setupRaceRepo('queue')
      const started = []
      const dispatcher = makeRaceDispatcher({
        worker: async (input) => {
          started.push(input.role)
          fs.writeFileSync(path.join(input.workDir, 'src', 'target.mjs'), `export const impl = "${input.role}"\n`)
          await sleep(60)
          return { ok: true, final: `${input.role} 完成`, changed: ['src/target.mjs'], toolCalls: 1, durationMs: 60 }
        },
        cancelJobDeep: () => ({ ok: true }),
      })
      const summary = await dispatcher.runParallelTasks({
        tasks: [
          { id: 'solo-winner', task: '方案 A', workDir: repo, route: 'trae', model: 'mimo-v2.6-flash' },
          { id: 'queued-2', task: '方案 B', workDir: repo, route: 'workbuddy', model: 'free-model' },
          { id: 'queued-3', task: '方案 C', workDir: repo, route: 'workbuddy', model: 'flash-free' },
        ],
        defaultWorkDir: repo,
        // 单并发 = 后两个分支还在队列里，race 就已分出胜负。
        maxConcurrency: 1,
        mode: 'race',
      })

      assert.deepEqual(started, ['solo-winner'], '胜者之后不得再启动任何分支')
      assert.equal(summary.ok, true)
      assert.equal(summary.winner.id, 'solo-winner')
      assert.deepEqual(summary.cancelledLosers, ['queued-2', 'queued-3'], '未启动的分支计入 cancelledLosers')
      assert.equal(summary.succeeded, 1)
      assert.equal(summary.total, 3)
      for (const id of ['queued-2', 'queued-3']) {
        const r = summary.results.find((x) => x.id === id)
        assert.equal(r.ok, false, `${id} 未执行`)
        assert.equal(r.cancelled, true, `${id} 记为取消而非失败`)
        assert.match(r.error, new RegExp(`race already won by solo-winner before start`), `${id} 的错误说明`)
        assert.equal(r.worktree, undefined, `${id} 没有创建 worktree`)
      }
      assert.equal(read(path.join(repo, 'src', 'target.mjs')), 'export const impl = "solo-winner"\n', '只有胜者回写')
      assert.deepEqual(worktreeMetaLeftovers(repo), [], '无 worktree 残留')
    })

    await test('race：全部分支失败则顶层 ok:false、winner:null、主工作区保持干净', async () => {
      const repo = setupRaceRepo('allfail')
      const cleanBefore = statusPorcelain(repo)
      const baseContent = read(path.join(repo, 'src', 'target.mjs'))
      const cancelCalls = []
      const jobIds = {}
      const cancelledJobs = new Set()
      jobIds.__isCancelled = (jobId) => cancelledJobs.has(jobId)

      const dispatcher = makeRaceDispatcher({
        worker: async (input, meta) => {
          const id = input.role
          jobIds[id] = meta.jobId
          // 两个分支都写了文件，但都没有 ok:true —— 谁也不配回写。
          fs.writeFileSync(path.join(input.workDir, 'src', 'target.mjs'), `export const impl = "${id}"\n`)
          fs.writeFileSync(path.join(input.workDir, 'src', `${id}.mjs`), `export const branch = "${id}"\n`)
          await sleep(input.role === 'loser-a' ? 80 : 260)
          return {
            ok: false,
            error: `${id} 验证未通过：npm test exit 1`,
            changed: [],
            toolCalls: 3,
            durationMs: 100,
            route: input.route || null,
            model: input.model || null,
          }
        },
        cancelJobDeep: (jobId) => { cancelCalls.push(jobId); cancelledJobs.add(jobId); return { ok: true } },
      })

      const batchJob = { jobId: 'batch-allfail', subJobIds: [], lastEvent: '' }
      const summary = await dispatcher.runParallelTasks({
        tasks: [
          { id: 'loser-a', task: '方案 A', workDir: repo, route: 'trae', model: 'mimo-v2.6-flash' },
          { id: 'loser-b', task: '方案 B', workDir: repo, route: 'workbuddy', model: 'free-model' },
        ],
        defaultWorkDir: repo,
        maxConcurrency: 2,
        mode: 'race',
        allowPaidInRace: true,
        batchJob,
      })

      assert.equal(summary.ok, false, '没有任何分支胜出 → 批次失败')
      assert.equal(summary.mode, 'race')
      assert.equal(summary.winner, null, 'winner 为 null')
      assert.deepEqual(summary.cancelledLosers, [], '无人胜出就不会取消任何人')
      assert.deepEqual(cancelCalls, [], '无人胜出就不会调用 cancelJobDeep')
      assert.equal(summary.allowPaidInRace, true, '付费标记仍如实回显')
      assert.equal(summary.succeeded, 0)
      assert.equal(summary.failed, 2)
      assert.match(String(summary.error), /loser-a: .*npm test exit 1/, '顶层摘要给出失败原因')
      assert.match(String(summary.error), /loser-b/)

      // 主工作区必须分毫未动：两个分支的改动都随 worktree 一起丢弃。
      assert.equal(read(path.join(repo, 'src', 'target.mjs')), baseContent, '共享文件保持原状')
      assert.ok(!fs.existsSync(path.join(repo, 'src', 'loser-a.mjs')), 'loser-a 的新文件未落地')
      assert.ok(!fs.existsSync(path.join(repo, 'src', 'loser-b.mjs')), 'loser-b 的新文件未落地')
      assert.equal(statusPorcelain(repo), cleanBefore, '主工作区 git 状态与跑批前完全一致')

      for (const id of ['loser-a', 'loser-b']) {
        const r = summary.results.find((x) => x.id === id)
        assert.equal(r.ok, false)
        assert.deepEqual(r.syncedFiles, [], `${id} 无回写`)
        assert.equal(r.worktree.cleaned, true, `${id} 的 worktree 已清理`)
        assert.ok(!fs.existsSync(r.worktree.worktreeDir), `${id} worktree 目录已移除`)
      }
      assert.deepEqual(worktreeMetaLeftovers(repo), [], '.git/worktrees 无残留')
      assert.match(batchJob.lastEvent, /竞争模式失败：2 个分支全部失败/, `批次事件：${batchJob.lastEvent}`)
    })

    await test('回归护栏：partition 模式不携带 race 字段且两个分支都回写', async () => {
      const repo = setupRaceRepo('partition')
      const cancelCalls = []
      const dispatcher = makeRaceDispatcher({
        // partition 模式下两个分支各写各的文件（不碰共享文件），只用来核对「race 字段不泄漏」这条回归护栏。
        worker: async (input) => {
          const id = input.role
          fs.writeFileSync(path.join(input.workDir, 'src', `${id}.mjs`), `export const branch = "${id}"\n`)
          await sleep(id === 'be' ? 40 : 90)
          return { ok: true, final: `${id} 完成`, changed: [`src/${id}.mjs`], toolCalls: 2, durationMs: 50 }
        },
        cancelJobDeep: (jobId) => { cancelCalls.push(jobId); return { ok: true } },
      })
      const summary = await dispatcher.runParallelTasks({
        tasks: [
          { id: 'be', task: '后端', workDir: repo, route: 'trae', model: 'mimo-v2.6-flash', allowPaths: ['src/be.mjs'] },
          { id: 'fe', task: '前端', workDir: repo, route: 'workbuddy', model: 'free-model', allowPaths: ['src/fe.mjs'] },
        ],
        defaultWorkDir: repo,
        maxConcurrency: 2,
      })

      assert.equal(summary.ok, true, `partition 全部成功才 ok：${summary.error}`)
      assert.equal('mode' in summary, false, 'partition 结果不新增 mode 键')
      assert.equal('winner' in summary, false, 'partition 结果不新增 winner 键')
      assert.equal('cancelledLosers' in summary, false, 'partition 结果不新增 cancelledLosers 键')
      assert.deepEqual(cancelCalls, [], 'partition 不取消任何分支')
      assert.equal(summary.succeeded, 2)
      assert.ok(fs.existsSync(path.join(repo, 'src', 'be.mjs')), 'be 的改动回写')
      assert.ok(fs.existsSync(path.join(repo, 'src', 'fe.mjs')), 'fe 的改动回写')
      assert.deepEqual(worktreeMetaLeftovers(repo), [], '无 worktree 残留')
    })
  }
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
}

// ===========================================================================
// 3. pipeline-runner：race 阶段的规范化与透传
// ===========================================================================

section('pipeline-runner：kind=parallel 的 race 阶段')

await test('normalizePipelineSpec 规范化 mode / allowPaidInRace', async () => {
  const spec = normalizePipelineSpec({
    defaultWorkDir: 'C:/repo',
    stages: [
      { id: 'impl', task: '实现' },
      {
        id: 'race',
        kind: 'parallel',
        mode: '  RACE ',
        allowPaidInRace: true,
        tasks: ['方案 A {{prev.final}}', { id: 'b', task: '方案 B', allowPaths: ['src/'] }],
      },
    ],
  })
  assert.equal(spec.stages[1].mode, 'race', 'mode 去空白并转小写')
  assert.equal(spec.stages[1].allowPaidInRace, true, 'allowPaidInRace 保留')
  assert.equal(spec.stages[1].kind, 'parallel')
  assert.equal(Object.prototype.hasOwnProperty.call(spec.stages[0], 'mode'), false, 'single 阶段不注入 mode 默认值')
  assert.equal(Object.prototype.hasOwnProperty.call(spec.stages[1], 'allowPaidInRace'), true)

  const partition = normalizePipelineSpec({ stages: [{ id: 'p', kind: 'parallel', mode: 'partition', tasks: ['x'] }] })
  assert.equal(partition.stages[0].mode, 'partition', 'partition 原样规范化')

  const bare = normalizePipelineSpec({ stages: [{ id: 'p', kind: 'parallel', tasks: ['x'] }] })
  assert.equal(Object.prototype.hasOwnProperty.call(bare.stages[0], 'mode'), false, '未声明 mode 时不造假字段')

  assert.throws(() => normalizePipelineSpec({ stages: [{ id: 'p', kind: 'parallel', mode: 'duel', tasks: ['x'] }] }), /mode/)
  assert.throws(() => normalizePipelineSpec({ stages: [{ id: 'p', kind: 'parallel', mode: 42, tasks: ['x'] }] }), /mode/)
  assert.throws(() => normalizePipelineSpec({ stages: [{ id: 'p', kind: 'parallel', allowPaidInRace: 'yes', tasks: ['x'] }] }), /allowPaidInRace/)
})

await test('race 阶段参数透传给 parallel runner 并汇总胜出结果', async () => {
  const forwarded = []
  const spec = normalizePipelineSpec({
    name: 'best-of-n',
    defaultWorkDir: 'C:/repo',
    stages: [
      { id: 'impl', task: '实现功能' },
      {
        id: 'race',
        kind: 'parallel',
        mode: 'race',
        allowPaidInRace: true,
        isolate: 'worktree',
        tasks: ['用方案 A 实现 {{prev.final}}', { id: 'slow-loser', task: '用方案 B 实现 {{prev.final}}' }],
      },
    ],
  })
  const result = await runPipeline({
    spec,
    runSingle: async () => ({ ok: true, final: 'v1', changed: ['src/a.mjs'], toolCalls: 1, durationMs: 5 }),
    runParallel: async (args) => {
      forwarded.push(args)
      return {
        ok: true,
        mode: 'race',
        winner: { id: 'fast-winner', syncedFiles: ['src/a.mjs'] },
        cancelledLosers: ['slow-loser'],
        changed: ['src/a.mjs'],
        toolCalls: 6,
        durationMs: 30,
        results: [{ id: 'fast-winner', ok: true }, { id: 'slow-loser', ok: false, cancelled: true }],
      }
    },
  })

  assert.equal(forwarded.length, 1, 'parallel 阶段调用一次批次层')
  const args = forwarded[0]
  assert.equal(args.mode, 'race', 'stage.mode 透传到 runParallel 回调')
  assert.equal(args.allowPaidInRace, true, 'stage.allowPaidInRace 透传')
  assert.equal(args.isolate, 'worktree', '隔离方式同样透传')
  assert.equal(args.kind, 'parallel')
  assert.equal(args.workDir, 'C:/repo', 'defaultWorkDir 落到阶段上')
  assert.deepEqual(args.tasks, ['用方案 A 实现 v1', { id: 'slow-loser', task: '用方案 B 实现 v1' }], '子任务模板照常渲染')
  assert.equal(result.ok, true, 'race 阶段胜出即整条流水线成功')
  assert.equal(result.stages[1].ok, true)
  assert.deepEqual(result.stages[1].report.winner, { id: 'fast-winner', syncedFiles: ['src/a.mjs'] }, '胜出描述保留在阶段报告里')
  assert.deepEqual(result.changed, ['src/a.mjs'])
})

await test('流水线 race 阶段一路走到 runParallelTasks（dispatcher 接线）', async () => {
  const repo = GIT ? setupRaceRepo('pipeline') : tmpRoot
  const jobIds = {}
  const cancelledJobs = new Set()
  jobIds.__isCancelled = (jobId) => cancelledJobs.has(jobId)
  const cancelCalls = []
  const dispatcher = makeRaceDispatcher({
    worker: makeWorker({ 'fast-winner': 100, 'slow-loser': 4000 }, jobIds),
    cancelJobDeep: (jobId) => { cancelCalls.push(jobId); cancelledJobs.add(jobId); return { ok: true } },
  })
  const seen = []
  const spec = normalizePipelineSpec({
    name: 'race-e2e',
    defaultWorkDir: repo,
    stages: [
      {
        id: 'race',
        kind: 'parallel',
        mode: 'race',
        allowPaidInRace: true,
        maxConcurrency: 2,
        tasks: [
          { id: 'slow-loser', task: '方案 B', route: 'workbuddy', model: 'free-model', verifyCmd: 'npm test' },
          { id: 'fast-winner', task: '方案 A', route: 'trae', model: 'mimo-v2.6-flash', verifyCmd: 'npm test' },
        ],
      },
    ],
  })
  const result = await runPipeline({
    spec,
    runParallel: async (args) => {
      seen.push({ mode: args.mode, allowPaidInRace: args.allowPaidInRace, maxConcurrency: args.maxConcurrency })
      return dispatcher.runPipelineParallelStage(args)
    },
  })

  assert.deepEqual(seen, [{ mode: 'race', allowPaidInRace: true, maxConcurrency: 2 }], '阶段字段完整交给批次层')
  assert.equal(result.ok, true, `race 流水线应成功：${JSON.stringify(result.stages[0])}`)
  const stageReport = result.stages[0].report
  assert.equal(stageReport.mode, 'race', '阶段报告标注 race')
  assert.equal(stageReport.winner.id, 'fast-winner', '阶段报告带出胜者')
  assert.deepEqual(stageReport.cancelledLosers, ['slow-loser'], '阶段报告带出被取消分支')
  assert.match(stageReport.final, /⊘ slow-loser/, '落败分支以 ⊘ 标记，不当作普通失败')
  assert.match(stageReport.final, /✓ fast-winner/, '胜者以 ✓ 标记')
  assert.equal(stageReport.error, undefined, '胜出阶段不带错误')
  assert.deepEqual(cancelCalls, [jobIds['slow-loser']], 'dispatcher 确实调用了 cancelJobDeep')
  if (GIT) {
    assert.equal(read(path.join(repo, 'src', 'target.mjs')), 'export const impl = "fast-winner"\n', '流水线同样只回写胜者')
    assert.ok(!fs.existsSync(path.join(repo, 'src', 'slow-loser.mjs')), '败者文件不落地')
    assert.deepEqual(worktreeMetaLeftovers(repo), [], '无 worktree 残留')
    assert.deepEqual(result.changed, ['src/target.mjs', 'src/fast-winner.mjs'], '流水线的 changed 汇总自胜者报告')
  }
})

await test('dispatcher：race 阶段无胜者时阶段报告失败', async () => {
  const dispatcher = makeRaceDispatcher({
    worker: async (input) => ({ ok: false, error: `${input.role} 编译失败`, changed: [], toolCalls: 1, durationMs: 5 }),
    cancelJobDeep: () => ({ ok: true }),
    worktree: false,
  })
  const report = await dispatcher.runPipelineParallelStage({
    stage: { id: 'race', name: 'race', kind: 'parallel', mode: 'race' },
    tasks: [{ id: 'a', task: '方案 A' }, { id: 'b', task: '方案 B' }],
    workDir: tmpRoot,
    job: { jobId: 'job-pipeline' },
  })
  assert.equal(report.ok, false, '无胜者 → 阶段失败')
  assert.equal(report.mode, 'race')
  assert.equal(report.winner, null)
  assert.deepEqual(report.cancelledLosers, [])
  assert.match(report.error, /parallel 阶段竞争模式无胜出分支/, `失败摘要：${report.error}`)
  assert.match(report.final, /✗ a：a 编译失败/, `普通失败仍用 ✗ 标记：${report.final}`)
})

// ---------- summary ----------

console.log('')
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
