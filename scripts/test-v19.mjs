#!/usr/bin/env node
// v1.9 end-to-end wiring test: the four new modules must be reachable THROUGH the MCP surface,
// not just importable on their own (the modules' own suites live in test-watchdog /
// test-verifier / test-pipeline / test-panel-loader).
//
// Covered here:
//   1. Static wiring in server.mjs — watchdog (flags, SIGINT grace, kill bookkeeping), host
//      verification (+ auto-repair), multimodel_pipeline job lifecycle, panel-loader assembly —
//      and the stall_timeout classification that makes a stalled run fail over automatically.
//   2. package.json exposes test:watchdog / test:verifier / test:pipeline / test:panel / test:v19.
//   3. MCP tools/list over real JSON-RPC: multimodel_pipeline is advertised, and deepseek_code /
//      deepseek_parallel carry stallTimeoutMs / maxToolCalls / verifyCmd / autoFixRounds /
//      autoResumeOnTimeout.
//   4. MCP resources/read: the panel resource is assembled by src/ui/panel-loader.mjs and matches
//      the loader's own output (a complete, self-contained HTML document).
//   5. multimodel_pipeline end to end: a pure `verify` pipeline runs synchronously, a failing
//      verify command fails the pipeline, an invalid spec is rejected, and an async pipeline is
//      registered as a live `kind: 'pipeline'` job that multimodel_jobs can wait on.
//   6. dispatcher hardening (unit, no MCP session needed): the per-route thinking-effort clamp,
//      the top-level `error` digest of a failed parallel batch, and the "long task gets one
//      automatic timeout resume by default" rule.
//
// The MCP session is driven through FILES (requests written up front, answers written to an output
// file) exactly like scripts/test-accounts-auth.mjs: a sandbox that refuses piped child stdio is
// still able to run this test.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createWorkerDispatcher } from '../src/worker/dispatcher.mjs'
import { createToolRouter } from '../src/mcp/tool-router.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(__dirname, '..')
const serverPath = path.join(pluginRoot, 'server.mjs')
const packageJsonPath = path.join(pluginRoot, 'package.json')
const panelDir = path.join(pluginRoot, 'resources', 'panel')
const panelFallbackPath = path.join(pluginRoot, 'resources', 'panel.html')

let passed = 0
let failed = 0
let skipped = 0

function check(cond, label, detail) {
  if (cond) {
    passed += 1
    console.log('  ✓ ' + label)
    return true
  }
  failed += 1
  console.error('  ✗ ' + label + (detail === undefined ? '' : ' — ' + detail))
  return false
}

function skip(label, why) {
  skipped += 1
  console.log('  - ' + label + '（跳过：' + why + '）')
}

function step(title) {
  console.log('\n=== ' + title + ' ===')
}

// ---------------------------------------------------------------------------
// 1. static wiring in server.mjs
// ---------------------------------------------------------------------------

/**
 * Pull the body of a named top-level `function name(...) { ... }` by brace matching instead of
 * slicing between two neighbouring `if (name === '...')` lines. This keeps the assertions
 * semantic: reordering unrelated branches in server.mjs no longer breaks the suite.
 */
function functionBodyOf(src, name) {
  const match = src.match(new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\('))
  if (!match || match.index === undefined) return ''
  // Skip the parameter list first (default params can contain `{}`, e.g. `opts = {}`).
  const parenOpen = src.indexOf('(', match.index)
  let parenDepth = 0
  let parenEnd = -1
  for (let i = parenOpen; i < src.length; i += 1) {
    if (src[i] === '(') parenDepth += 1
    else if (src[i] === ')') {
      parenDepth -= 1
      if (parenDepth === 0) { parenEnd = i; break }
    }
  }
  if (parenEnd < 0) return ''
  const open = src.indexOf('{', parenEnd)
  if (open < 0) return ''
  let depth = 0
  let inString = null
  let escaped = false
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i]
    if (inString) {
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === inString) inString = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { inString = ch; continue }
    if (ch === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i += 1; continue }
    if (ch === '/' && src[i + 1] === '*') { const end = src.indexOf('*/', i + 2); i = end < 0 ? src.length : end + 1; continue }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return src.slice(open, i + 1)
    }
  }
  return ''
}

function staticChecks() {
  step('1. server.mjs 接线（静态断言）')
  const src = fs.readFileSync(serverPath, 'utf8')

  const imports = [
    "import { createWorkerWatchdog, classifyWatchdogKill } from './src/worker/watchdog.mjs'",
    "import { runHostVerification, runVerifyAndAutoFix } from './src/worker/verifier.mjs'",
    "import { normalizePipelineSpec, runPipeline } from './src/jobs/pipeline-runner.mjs'",
    "import { loadPanelHtml } from './src/ui/panel-loader.mjs'",
    "import { getGlobalConcurrencyGate, createAttemptBudget } from './src/worker/concurrency-gate.mjs'",
  ]
  for (const line of imports) {
    check(src.includes(line), '引入 ' + line.replace(/^import \{ /, '').replace(/ \} from.*$/, ''))
  }
  check(/createQuotaSnapshotService[\s\S]{0,80}from '\.\/src\/quota\/quota-service\.mjs'/.test(src) || src.includes('  createQuotaSnapshotService,'), '引入 createQuotaSnapshotService')

  // -- watchdog --
  const runWorkerBody = functionBodyOf(src, 'runWorker')
  const runWorkerWithFallbackBody = functionBodyOf(src, 'runWorkerWithFallback')
  check(runWorkerBody !== '', '可在 server.mjs 中定位 runWorker 函数体（按花括号而非行顺序）')
  check(runWorkerWithFallbackBody !== '', '可在 server.mjs 中定位 runWorkerWithFallback 函数体')
  check(/const watchdogEnabled = !dryRun/.test(src), 'dryRun 时不启用 watchdog（watchdogEnabled = !dryRun）')
  for (const flag of ['TimeoutMs', 'StallTimeoutMs', 'SoftDeadlineMs', 'GraceExtensionMs', 'MaxToolCalls']) {
    check(src.includes(`pushValueArg('${flag}'`), `nodeWorker 透传 --${flag.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()}`)
  }
  check(src.includes("child.kill('SIGINT')"), '触发 kill 时先发 SIGINT 让 worker 输出恢复报告')
  check(src.includes('WATCHDOG_KILL_GRACE_MS'), 'SIGINT 之后有 3s 宽限窗口')
  check(src.includes('killProcessTree(child)'), '宽限超时后 killProcessTree 清理进程树')
  for (const field of ['killReason', 'killClass', 'stallDetected', 'budgetExceeded']) {
    check(src.includes(field), 'report 记录 ' + field)
  }
  check(src.includes('watchdog.recordActivity('), 'stdout/stderr 与 status file 进度喂给 watchdog')

  // The failover classifier was extracted to a zero-dependency module. Scan BOTH files so the
  // assertion follows the function to its new home instead of locking it to server.mjs's layout.
  const failoverSrc = fs.readFileSync(path.join(pluginRoot, 'src', 'worker', 'failover-classifier.mjs'), 'utf8')
  const classifyBody = functionBodyOf(src, 'classifyFailoverError') || functionBodyOf(failoverSrc, 'classifyFailoverError')
  check(
    classifyBody.includes("return 'stall_timeout'") && /stall_timeout/i.test(classifyBody),
    'classifyFailoverError（server.mjs + failover-classifier.mjs 跨文件定位）识别 stall_timeout 并进入故障切换',
  )
  check(src.includes("from './src/worker/failover-classifier.mjs'"), 'server.mjs 引入 failover-classifier.mjs 并继续调用分类器')

  // -- host verification --
  check(runWorkerWithFallbackBody.includes('runVerifyAndAutoFix({'), 'runWorkerWithFallback 调用 runVerifyAndAutoFix')
  check(src.includes('finalReport.verification') && src.includes('finalReport.fixRounds'), 'verification / fixRounds 写入 report')
  check(src.includes("'host verification failed'"), '验证失败时把 ok 置为 false 并写入 error')

  // -- pipeline (now routed through src/mcp/tool-router.mjs) --
  // The branch used to live in server.mjs's callHostTool(). Scan BOTH files so the assertion does
  // not lock the pipeline wiring to a single file.
  const routerSrc = fs.readFileSync(path.join(pluginRoot, 'src', 'mcp', 'tool-router.mjs'), 'utf8')
  const pipelineSrc = src + routerSrc
  check(pipelineSrc.includes("name === 'multimodel_pipeline'"), 'multimodel_pipeline 分支存在（server.mjs + tool-router.mjs）')
  check(pipelineSrc.includes('normalizePipelineSpec(args)'), 'pipeline spec 先经 normalizePipelineSpec 校验')
  check(pipelineSrc.includes("kind: 'pipeline'"), '注册 kind: \'pipeline\' 的 live job')
  for (const call of ['runSingle:', 'runParallel:', 'runVerify:']) {
    check(pipelineSrc.includes(call), 'pipeline ' + call.replace(':', '') + ' 委托给宿主侧实现')
  }
  for (const persistCall of ['storeJobResult(jobId, report)', 'finishJob(jobId,', 'persistJob(job, report)']) {
    check(pipelineSrc.includes(persistCall), '完成后写入 ' + persistCall)
  }
  check(pipelineSrc.includes('async: true'), '支持 async:true 立即返回 jobId')

  // -- cross-module contract: all four formerly-hosted tools are answered by tool-router --
  for (const tool of ['multimodel_pipeline', 'deepseek_manage_models', 'deepseek_accounts']) {
    check(routerSrc.includes("'" + tool + "'"), `tool-router 覆盖宿主工具 ${tool}`)
  }
  check(!/function\s+callHostTool\s*\(/.test(src) && !/\bcallHostTool\s*,/.test(src), 'server.mjs 不再保留 callHostTool 后门实现/注入')
  check(!/await\s+callHostTool\s*\(/.test(routerSrc) && !/^\s*callHostTool\s*,/m.test(routerSrc), 'tool-router.mjs 不再依赖 callHostTool 后门委派')

  // -- panel loader --
  check(src.includes('loadPanelHtml({'), 'readResource 改用 loadPanelHtml 装配面板')
  check(src.includes('panelDir: PANEL_DIR') && src.includes("const PANEL_DIR = path.join(BASE_DIR, 'resources', 'panel')"), '面板目录指向 resources/panel')

  // -- CI workflow (npm install hardening + timeout-resume suite) --
  const ciPath = path.join(pluginRoot, '.github', 'workflows', 'ci.yml')
  const ci = fs.readFileSync(ciPath, 'utf8')
  check(/\s--force(?:\s|$)/m.test(ci), 'ci.yml 的 npm 安装命令带 --force')
  check(ci.includes('npm run test:timeout-resume'), 'ci.yml 包含 npm run test:timeout-resume')

  // -- package.json --
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))
  for (const name of ['test:watchdog', 'test:verifier', 'test:pipeline', 'test:panel', 'test:v19']) {
    check(typeof pkg.scripts?.[name] === 'string' && pkg.scripts[name].startsWith('node scripts/'), 'package.json 提供 npm run ' + name)
  }

  // -- dispatcher hardening: thinking-effort clamp wiring (function-body based) --
  check(
    runWorkerBody.includes('clampThinkingEffortForRoute(route, model, thinkingEffort)'),
    'runWorker 在派单前调用 clampThinkingEffortForRoute',
  )
  check(
    runWorkerBody.includes("pushValueArg('ThinkingEffort', effectiveEffort)"),
    'worker 只收到钳制后的 effectiveEffort',
  )
  check(
    src.includes('clampThinkingEffortForRoute(cand.route, cand.model'),
    'fallback 切换候选通道时重新钳制 thinkingEffort',
  )
  check(
    /export \{[^}]*clampThinkingEffortForRoute[^}]*\}/.test(src),
    'server.mjs 导出 clampThinkingEffortForRoute',
  )

  // -- global concurrency gate + unified attempt budget wiring --
  check(
    /getGlobalConcurrencyGate\(\)\.run\(/.test(runWorkerBody),
    'runWorker 把真实子进程执行包入全局并发闸门 getGlobalConcurrencyGate().run(...)',
  )
  check(
    runWorkerWithFallbackBody.includes('createAttemptBudget({ maxTotalAttempts: 4 })'),
    'runWorkerWithFallback 为每次任务创建统一总预算（默认 4）',
  )
  check(
    runWorkerWithFallbackBody.includes('attemptBudget') && runWorkerWithFallbackBody.includes('maybeResumeTimeout({'),
    'runWorkerWithFallback 把 attemptBudget 传给超时接力',
  )
  check(
    /runVerifyAndAutoFix\(\{[\s\S]*?attemptBudget/.test(runWorkerWithFallbackBody),
    'runWorkerWithFallback 把 attemptBudget 传给 runVerifyAndAutoFix',
  )
  const dispatcherSrc = fs.readFileSync(path.join(pluginRoot, 'src', 'worker', 'dispatcher.mjs'), 'utf8')
  check(
    /runTimeoutAutoResume\(\{[\s\S]*?attemptBudget/.test(dispatcherSrc),
    'dispatcher.maybeResumeTimeout 把 attemptBudget 传给 runTimeoutAutoResume',
  )
  check(
    /function hasVerifyCommand\([^)]*\)[\s\S]*?verifyCmd\.argv/.test(dispatcherSrc),
    'dispatcher.hasVerifyCommand 支持 { argv: [...] }',
  )
  check(
    /function hasVerifyCommand\([^)]*\)[\s\S]*?Array\.isArray\(verifyCmd\.cmd\)/.test(dispatcherSrc),
    'dispatcher.hasVerifyCommand 支持 { cmd: [...] }',
  )
  check(
    /function hasVerifyCommand\([^)]*\)[\s\S]*?verifyCmd\.argv/.test(routerSrc),
    'tool-router.hasVerifyCommand 支持 { argv: [...] }',
  )
  const schemaSrc = fs.readFileSync(path.join(pluginRoot, 'src', 'mcp', 'tools-schema.mjs'), 'utf8')
  check(/verifyCmd[\s\S]{0,600}argv/.test(schemaSrc), 'tools-schema.verifyCmd 描述涵盖 { argv } 参数化命令')

  // -- state persistence wiring --
  check(
    /createRouteHealthTracker\(\{[\s\S]*?persistPath:\s*path\.join\(DATA_DIR, 'route-health\.json'\)/.test(src),
    'ROUTE_HEALTH 接线 persistPath（<DATA_DIR>/route-health.json）',
  )
  check(
    /createQuotaSnapshotService\(\{[\s\S]*?cachePath:\s*path\.join\(DATA_DIR, 'quota-cache\.json'\)/.test(src),
    '配额快照服务接线 cachePath（<DATA_DIR>/quota-cache.json）',
  )

  // -- cross-module behavioural probe: hasVerifyCommand must judge parameterized commands --
  const router = createToolRouter({
    newJobId: () => 'id',
    ACTIVE_JOBS: new Map(),
    JOB_RESULTS: new Map(),
    listRoutes: () => [],
    readPanelState: () => ({}),
  })
  check(typeof router.callTool === 'function', 'createToolRouter 暴露 callTool（工具层可实例化）')
}

// ---------------------------------------------------------------------------
// 2. dispatcher hardening (unit): effort clamp / parallel digest / timeout resume default
// ---------------------------------------------------------------------------

/** Minimal route catalogue mirroring the shape server.mjs `listRoutes()` returns. */
function fakeRouteCatalog() {
  return [
    {
      route: 'qwenwork',
      models: [
        { id: 'deepseek-flash', supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'high' },
        { id: 'no-effort-model', supportedEfforts: [], defaultEffort: null },
        { id: 'no-meta-model' },
      ],
    },
    {
      route: 'trae',
      models: [
        { id: 'mimo-v2.6-flash', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
      ],
    },
  ]
}

function makeDispatcher(overrides = {}) {
  return createWorkerDispatcher({
    listRoutes: () => fakeRouteCatalog(),
    newJobId: () => 'job-test-' + Math.random().toString(36).slice(2),
    recordDispatchHistory: () => {},
    shouldSkipRoute: () => ({ skip: false }),
    selectHealthyCandidate: (candidates) => ({ candidate: candidates[0] || null, index: 0, skipped: false, skippedCandidates: [] }),
    attributeParallelChanges: () => ({ conflicts: [], violations: [] }),
    quotaDeltaOf: (before, after) => (typeof before === 'number' && typeof after === 'number'
      ? Number((after - before).toFixed(4))
      : null),
    ...overrides,
  })
}

async function dispatcherChecks() {
  step('2a. clampThinkingEffortForRoute：思考强度前置钳制')
  const { clampThinkingEffortForRoute, buildFallbackCandidates, runParallelTasks, maybeResumeTimeout } = makeDispatcher()

  const medium = clampThinkingEffortForRoute('qwenwork', 'deepseek-flash', 'medium')
  check(
    medium.thinkingEffort === 'high' && medium.clamped === true,
    '不支持的 medium 自动钳制为相邻档 high',
    JSON.stringify(medium),
  )
  check(
    typeof medium.warning === 'string' && medium.warning.includes('medium') && medium.warning.includes('high'),
    '钳制结果附带可读 warning',
    String(medium.warning),
  )
  const upperCase = clampThinkingEffortForRoute('qwenwork', 'deepseek-flash', 'MEDIUM')
  check(upperCase.thinkingEffort === 'high' && upperCase.clamped === true, 'effort 匹配大小写不敏感', JSON.stringify(upperCase))
  const supported = clampThinkingEffortForRoute('qwenwork', 'deepseek-flash', 'max')
  check(
    supported.thinkingEffort === 'max' && supported.clamped === false && supported.warning === null,
    '受支持的 effort 原样保留',
    JSON.stringify(supported),
  )
  const stripped = clampThinkingEffortForRoute('qwenwork', 'no-effort-model', 'high')
  check(
    stripped.thinkingEffort === null && stripped.clamped === true && typeof stripped.warning === 'string',
    '空 supportedEfforts 列表 → 剥离 thinkingEffort',
    JSON.stringify(stripped),
  )
  const unknownModel = clampThinkingEffortForRoute('qwenwork', 'unknown-model', 'high')
  check(
    unknownModel.thinkingEffort === 'high' && unknownModel.clamped === false,
    '找不到模型元数据 → 原样透传',
    JSON.stringify(unknownModel),
  )
  const absent = clampThinkingEffortForRoute('qwenwork', 'deepseek-flash', undefined)
  check(
    absent.thinkingEffort === undefined && absent.clamped === false,
    '未传 thinkingEffort → 不做钳制',
    JSON.stringify(absent),
  )
  const unknownEffort = clampThinkingEffortForRoute('qwenwork', 'deepseek-flash', 'ultra')
  check(unknownEffort.thinkingEffort === 'high' && unknownEffort.clamped === true, '未知档位回退 defaultEffort（high）', JSON.stringify(unknownEffort))
  const traeMax = clampThinkingEffortForRoute('trae', 'mimo-v2.6-flash', 'max')
  check(traeMax.thinkingEffort === 'xhigh' && traeMax.clamped === true, 'trae/mimo-v2.6-flash 不接受 max → xhigh', JSON.stringify(traeMax))
  const traeMedium = clampThinkingEffortForRoute('trae', 'mimo-v2.6-flash', 'medium')
  check(traeMedium.thinkingEffort === 'medium' && traeMedium.clamped === false, 'trae 支持的 medium 原样保留')

  step('2a2. hasVerifyCommand：字符串 / 数组 / { argv } / { cmd: [] } 参数化命令')
  const { hasVerifyCommand } = makeDispatcher()
  check(hasVerifyCommand(undefined) === false && hasVerifyCommand(null) === false, '未传 verifyCmd → false')
  check(hasVerifyCommand('') === false && hasVerifyCommand('  ') === false, '空字符串 → false')
  check(hasVerifyCommand('node --version') === true, '字符串命令 → true')
  check(hasVerifyCommand(['node --version']) === true, '非空字符串数组 → true')
  check(hasVerifyCommand([]) === false, '空数组 → false')
  check(hasVerifyCommand({ argv: ['node', '--version'] }) === true, '{ argv: [...] } 参数化命令 → true')
  check(hasVerifyCommand({ argv: [] }) === false, '{ argv: [] } 空数组 → false')
  check(hasVerifyCommand({ cmd: ['node', '--version'] }) === true, '{ cmd: [...] } 参数化命令 → true')
  check(hasVerifyCommand({ cmd: 'node --version' }) === true, '{ cmd: "..." } 仍受支持 → true')
  check(hasVerifyCommand({ cmd: '' }) === false, '{ cmd: "" } 空字符串 → false')

  step('2b. buildFallbackCandidates：候选通道按自身元数据钳制')
  const candidates = buildFallbackCandidates({
    fallback: [{ route: 'trae', model: 'mimo-v2.6-flash' }],
    thinkingEffort: 'max',
  })
  check(
    candidates.length === 1 && candidates[0].route === 'trae' && candidates[0].thinkingEffort === 'xhigh',
    'fallback 候选带入不支持的 max → 钳制为 xhigh',
    JSON.stringify(candidates),
  )
  const strippedCandidate = buildFallbackCandidates({
    fallback: [{ route: 'qwenwork', model: 'no-effort-model' }],
    thinkingEffort: 'high',
  })
  check(
    strippedCandidate.length === 1 && strippedCandidate[0].thinkingEffort === null,
    '候选模型无思考强度轴 → 候选不再携带 thinkingEffort',
    JSON.stringify(strippedCandidate),
  )

  // Auto-fallback model equivalence with date-suffixed model IDs.
  const dateCatalog = [
    { route: 'qwenwork', models: [{ id: 'deepseek-flash' }] },
    { route: 'maas', models: [{ id: 'deepseek-v4.1-flash-1214' }] },
    { route: 'glm', models: [{ id: 'glm-5.4-2026-12-14' }] },
    { route: 'foo', models: [{ id: 'foo' }] },
  ]
  const { buildFallbackCandidates: buildDateCandidates } = makeDispatcher({ listRoutes: () => dateCatalog })
  const flashBase = buildDateCandidates({ route: 'qwenwork', model: 'deepseek-v4.1-flash', autoFallback: true })
  check(
    flashBase.some((c) => c.route === 'maas' && c.model === 'deepseek-v4.1-flash-1214'),
    '日期后缀等价：deepseek-v4.1-flash 命中 maas/deepseek-v4.1-flash-1214',
    JSON.stringify(flashBase),
  )
  const flashAlias = buildDateCandidates({ route: 'qwenwork', model: 'deepseek-flash', autoFallback: true })
  check(
    flashAlias.some((c) => c.route === 'maas' && c.model === 'deepseek-v4.1-flash-1214'),
    '等价组 + 日期后缀：deepseek-flash 命中 maas/deepseek-v4.1-flash-1214',
    JSON.stringify(flashAlias),
  )
  const flashReverse = buildDateCandidates({ route: 'maas', model: 'deepseek-v4.1-flash-1214', autoFallback: true })
  check(
    flashReverse.some((c) => c.route === 'qwenwork' && c.model === 'deepseek-flash'),
    '反向等价组匹配：deepseek-v4.1-flash-1214 命中 qwenwork/deepseek-flash',
    JSON.stringify(flashReverse),
  )
  const glmDated = buildDateCandidates({ route: 'qwenwork', model: 'glm-5.4', autoFallback: true })
  check(
    glmDated.some((c) => c.route === 'glm' && c.model === 'glm-5.4-2026-12-14'),
    '日期后缀等价：glm-5.4 命中 glm-5.4-2026-12-14',
    JSON.stringify(glmDated),
  )
  const nonDateVersion = buildDateCandidates({ route: 'maas', model: 'foo-1000', autoFallback: true })
  check(
    nonDateVersion.length === 0,
    '非日期版本号不误匹配：foo-1000 不命中 foo',
    JSON.stringify(nonDateVersion),
  )

  step('2c. runParallelTasks：失败子任务的顶层 error 摘要')
  const failing = makeDispatcher({
    runWorkerWithFallback: async (input) => (input.role === 'a'
      ? { ok: true, toolCalls: 1, changed: [] }
      : { ok: false, error: 'boom: model rejected', toolCalls: 0, changed: [] }),
  })
  const batchJob = { jobId: 'batch-1' }
  const failedSummary = await failing.runParallelTasks({
    tasks: [
      { id: 'a', role: 'a', workDir: pluginRoot, task: 'task a' },
      { id: 'b', role: 'b', workDir: pluginRoot, task: 'task b' },
    ],
    defaultWorkDir: pluginRoot,
    maxConcurrency: 2,
    batchJob,
  })
  check(
    failedSummary.ok === false && failedSummary.succeeded === 1 && failedSummary.failed === 1,
    '批次统计成功 1 / 失败 1',
    JSON.stringify({ ok: failedSummary.ok, succeeded: failedSummary.succeeded, failed: failedSummary.failed }),
  )
  check(
    typeof failedSummary.error === 'string' && failedSummary.error.includes('b: boom'),
    '失败批次在返回值顶层聚合 error（id: error）',
    String(failedSummary.error),
  )
  check(!String(failedSummary.error).includes('a:'), '成功的子任务不出现在 error 摘要中', String(failedSummary.error))
  check(
    typeof batchJob.lastEvent === 'string' && batchJob.lastEvent.includes('失败 1') && batchJob.lastEvent.includes('b: boom'),
    'batchJob.lastEvent 保留进度与失败摘要',
    String(batchJob.lastEvent),
  )

  const allOk = makeDispatcher({ runWorkerWithFallback: async () => ({ ok: true, toolCalls: 1, changed: [] }) })
  const okBatchJob = { jobId: 'batch-2' }
  const okSummary = await allOk.runParallelTasks({
    tasks: [{ id: 'a', role: 'a', workDir: pluginRoot, task: 'task a' }],
    defaultWorkDir: pluginRoot,
    batchJob: okBatchJob,
  })
  check(okSummary.ok === true && !Object.prototype.hasOwnProperty.call(okSummary, 'error'), '全部成功时顶层不含 error')
  check(
    typeof okBatchJob.lastEvent === 'string' && /批次完成：成功 1\/1/.test(okBatchJob.lastEvent),
    '全部成功时 lastEvent 仍报告成功进度',
    String(okBatchJob.lastEvent),
  )

  const longError = makeDispatcher({
    runWorkerWithFallback: async () => ({ ok: false, error: 'x'.repeat(300), toolCalls: 0, changed: [] }),
  })
  const longSummary = await longError.runParallelTasks({
    tasks: [
      { id: 'a', role: 'a', workDir: pluginRoot, task: 'task a' },
      { id: 'b', role: 'b', workDir: pluginRoot, task: 'task b' },
    ],
    defaultWorkDir: pluginRoot,
    maxConcurrency: 2,
  })
  check(
    typeof longSummary.error === 'string' && longSummary.error.endsWith('…') && longSummary.error.length <= 401,
    'error 摘要超过 400 字符时截断并追加省略号',
    String(longSummary.error && longSummary.error.length),
  )

  step('2d. maybeResumeTimeout：长任务默认 1 轮超时接力')
  const hardTimeoutReport = {
    ok: false,
    killed: true,
    killReason: 'hard_timeout',
    sessionId: 'sess-test',
    toolCalls: 5,
    changed: ['src/a.mjs'],
    durationMs: 10,
  }
  let resumeCalls = 0
  const resumeOnce = async () => {
    resumeCalls += 1
    return { ok: true, toolCalls: 2, changed: ['src/b.mjs'] }
  }

  const byDefault = await maybeResumeTimeout({ input: { timeoutMs: 600000 }, report: hardTimeoutReport, runWorker: resumeOnce })
  check(
    byDefault.resumeRounds === 1 && resumeCalls === 1 && byDefault.report && byDefault.report.ok === true,
    '未显式配置 + 长任务 → 默认接力 1 轮并合并成功报告',
    JSON.stringify({ rounds: byDefault.resumeRounds, calls: resumeCalls, ok: byDefault.report && byDefault.report.ok }),
  )
  check(byDefault.maxRounds === 1, '默认接力预算为 1 轮', String(byDefault.maxRounds))

  resumeCalls = 0
  const explicitZero = await maybeResumeTimeout({
    input: { timeoutMs: 600000, autoResumeOnTimeout: 0 },
    report: hardTimeoutReport,
    runWorker: resumeOnce,
  })
  check(explicitZero.resumeRounds === 0 && resumeCalls === 0, '显式 autoResumeOnTimeout:0 保持不接力')

  const dryRun = await maybeResumeTimeout({
    input: { timeoutMs: 600000, dryRun: true },
    report: hardTimeoutReport,
    runWorker: resumeOnce,
  })
  check(dryRun.resumeRounds === 0, 'dryRun 默认不接力')

  const shortTask = await maybeResumeTimeout({
    input: { timeoutMs: 60000 },
    report: hardTimeoutReport,
    runWorker: resumeOnce,
  })
  check(shortTask.resumeRounds === 0, '短任务（timeoutMs < 5 分钟）默认不接力')

  let twoRoundCalls = 0
  const twoRounds = await maybeResumeTimeout({
    input: { timeoutMs: 600000, autoResumeOnTimeout: 2 },
    report: hardTimeoutReport,
    runWorker: async () => {
      twoRoundCalls += 1
      return { ok: false, killed: true, killReason: 'hard_timeout', sessionId: 'sess-test', toolCalls: 3, changed: [] }
    },
  })
  check(
    twoRounds.resumeRounds === 2 && twoRoundCalls === 2 && twoRounds.maxRounds === 2,
    '显式 2 轮时接力 2 次（预算不被默认值覆盖）',
    JSON.stringify({ rounds: twoRounds.resumeRounds, calls: twoRoundCalls, max: twoRounds.maxRounds }),
  )
}

// ---------------------------------------------------------------------------
// 3. MCP session (file-backed stdio)
// ---------------------------------------------------------------------------

function readJsonLines(file) {
  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  const messages = []
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    try { messages.push(JSON.parse(line)) } catch { /* partial / log noise */ }
  }
  return messages
}

async function runServerSession({ fixtures, requests, timeoutMs = 120000 }) {
  const reqFile = path.join(fixtures.root, 'requests.jsonl')
  const outFile = path.join(fixtures.root, 'responses.jsonl')
  const errFile = path.join(fixtures.root, 'server-stderr.log')
  fs.writeFileSync(reqFile, requests.map((request) => JSON.stringify({ jsonrpc: '2.0', ...request })).join('\n') + '\n', 'utf8')

  const inFd = fs.openSync(reqFile, 'r')
  const outFd = fs.openSync(outFile, 'w')
  const errFd = fs.openSync(errFile, 'w')
  let child
  try {
    child = spawn(process.execPath, [serverPath], {
      stdio: [inFd, outFd, errFd],
      windowsHide: true,
      env: {
        ...process.env,
        // Never claim a real daily reward while a test runs.
        NEON_DSH_AUTO_CHECKIN: '0',
        NEON_DSH_ROUTES: fixtures.routesDir,
        NEON_DSH_DATA_DIR: fixtures.dataDir,
        NEON_DSH_DESKTOP_HOME: fixtures.dshHome,
        APPDATA: fixtures.appData,
        USERPROFILE: fixtures.home,
        HOME: fixtures.home,
        XDG_CONFIG_HOME: path.join(fixtures.home, '.config'),
      },
    })
  } finally {
    fs.closeSync(inFd)
    fs.closeSync(outFd)
    fs.closeSync(errFd)
  }

  const exit = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      resolve({ timedOut: true })
    }, timeoutMs)
    child.on('error', (error) => { clearTimeout(timer); resolve({ error: String((error && error.message) || error) }) })
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code }) })
  })

  const responses = new Map()
  for (const message of readJsonLines(outFile)) {
    if (message && message.id !== undefined) {
      responses.set(message.id, message.error ? { error: message.error } : message.result)
    }
  }
  const stderr = fs.existsSync(errFile) ? fs.readFileSync(errFile, 'utf8') : ''
  return { responses, raw: fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '', stderr, exit }
}

function resultOf(session, id) {
  const found = session.responses.get(id)
  if (!found) {
    throw new Error(
      `server.mjs did not answer request #${id} (exit=${JSON.stringify(session.exit)})\n` +
      `${session.stderr.slice(-2000)}\n${session.raw.slice(-2000)}`,
    )
  }
  if (found.error) throw new Error(`server.mjs errored on request #${id}: ${JSON.stringify(found.error)}`)
  return found
}

function textOf(result) {
  const content = result && Array.isArray(result.content) ? result.content : []
  return content.map((item) => (item && typeof item.text === 'string' ? item.text : '')).join('\n')
}

/** Whether this host may spawn a child with piped stdio (the verifier needs it). */
function canSpawnChildWithPipes() {
  return new Promise((resolve) => {
    let child = null
    try {
      child = spawn(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true })
    } catch {
      resolve(false)
      return
    }
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    child.on('error', () => done(false))
    child.on('close', (code) => done(code === 0))
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      done(false)
    }, 10000)
    if (typeof timer.unref === 'function') timer.unref()
  })
}

/** Quote one path for a `shell: true` command line. */
function shellQuote(value) {
  return '"' + String(value).replace(/"/g, '\\"') + '"'
}

function verifyCommand(exitCode) {
  return `${shellQuote(process.execPath)} -e "process.exit(${exitCode})"`
}

async function mcpChecks() {
  step('3. MCP tools/list：multimodel_pipeline + deepseek_code/parallel 新参数')

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-v19-'))
  const fixtures = {
    root,
    routesDir: path.join(root, 'routes'),
    dataDir: path.join(root, 'data'),
    dshHome: path.join(root, 'dsh-home'),
    home: path.join(root, 'user-home'),
    appData: path.join(root, 'AppData'),
  }
  for (const dir of [fixtures.routesDir, fixtures.dataDir, fixtures.dshHome, fixtures.home, fixtures.appData]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  const pluginRoutes = path.join(pluginRoot, 'routes')
  // Copy the route fixtures file by file (a recursive cpSync trips sandboxed directory handles on
  // some Windows sandbox configurations).
  if (fs.existsSync(pluginRoutes)) {
    for (const entry of fs.readdirSync(pluginRoutes, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      fs.copyFileSync(path.join(pluginRoutes, entry.name), path.join(fixtures.routesDir, entry.name))
    }
  }

  const spawnable = await canSpawnChildWithPipes()
  if (!spawnable) {
    console.log('  ! 宿主子进程带管道 spawn 被沙箱拒绝（EPERM）：验证命令的「成功」路径跳过，改为断言失败语义。')
  }

  const okVerifyCmd = verifyCommand(0)
  const failVerifyCmd = verifyCommand(3)

  const requests = [
    {
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-v19', version: '1.0' } },
    },
    { id: 2, method: 'tools/list', params: {} },
    { id: 3, method: 'resources/list', params: {} },
    { id: 4, method: 'resources/read', params: { uri: 'ui://antigravity-connect-multimodel/panel.html' } },
    // Pure verify pipeline that should succeed.
    {
      id: 5,
      method: 'tools/call',
      params: {
        name: 'multimodel_pipeline',
        arguments: {
          name: 'verify-only',
          defaultWorkDir: root,
          stages: [{ id: 'check', name: '宿主侧验证', kind: 'verify', verifyCmd: okVerifyCmd }],
        },
      },
    },
    // Same pipeline with a failing command: the pipeline must fail, not silently pass.
    {
      id: 6,
      method: 'tools/call',
      params: {
        name: 'multimodel_pipeline',
        arguments: {
          stages: [{ id: 'check', kind: 'verify', verifyCmd: failVerifyCmd }],
        },
      },
    },
    // A verify stage without verifyCmd must be rejected instead of "passing" trivially.
    {
      id: 7,
      method: 'tools/call',
      params: { name: 'multimodel_pipeline', arguments: { stages: [{ kind: 'verify' }] } },
    },
    // Invalid spec: no stages at all.
    {
      id: 8,
      method: 'tools/call',
      params: { name: 'multimodel_pipeline', arguments: { stages: [] } },
    },
    // async pipeline: must register a live kind:'pipeline' job.
    {
      id: 9,
      method: 'tools/call',
      params: {
        name: 'multimodel_pipeline',
        arguments: {
          name: 'async-verify',
          async: true,
          stages: [{ id: 'check', kind: 'verify', verifyCmd: okVerifyCmd }],
        },
      },
    },
  ]

  const session = await runServerSession({ fixtures, requests })
  try {
    check(session.exit && session.exit.code === 0, 'server.mjs 正常退出（stdio 全部应答）', JSON.stringify(session.exit) + '\n' + session.stderr.slice(-1500))
    resultOf(session, 1)

    // -- tools/list --
    const list = resultOf(session, 2)
    const tools = Array.isArray(list.tools) ? list.tools : []
    check(tools.length > 0, 'tools/list 返回 ' + tools.length + ' 个工具')
    const byName = new Map(tools.map((tool) => [tool && tool.name, tool]))
    const pipelineTool = byName.get('multimodel_pipeline')
    check(!!pipelineTool, 'tools/list 包含 multimodel_pipeline')
    if (pipelineTool) {
      const props = pipelineTool.inputSchema?.properties || {}
      check(props.stages?.minItems === 1 && props.stages?.maxItems === 12, 'multimodel_pipeline.stages 声明 1..12 项')
      const stageProps = props.stages?.items?.properties || {}
      check(
        Array.isArray(stageProps.kind?.enum) && ['single', 'parallel', 'verify'].every((k) => stageProps.kind.enum.includes(k)),
        'stage.kind 枚举 single | parallel | verify',
      )
      check(!!stageProps.verifyCmd && !!stageProps.tasks && !!stageProps.task, 'stage 支持 task / tasks / verifyCmd')
      check(['stopOnFailure', 'async', 'defaultWorkDir', 'name'].every((k) => !!props[k]), 'multimodel_pipeline 支持 name / defaultWorkDir / stopOnFailure / async')
    }
    const codeTool = byName.get('deepseek_code')
    check(!!codeTool, 'tools/list 仍包含 deepseek_code')
    const codeProps = codeTool?.inputSchema?.properties || {}
    for (const key of ['stallTimeoutMs', 'maxToolCalls', 'verifyCmd', 'autoFixRounds', 'autoResumeOnTimeout']) {
      check(!!codeProps[key], 'deepseek_code schema 包含 ' + key)
    }
    check(codeProps.stallTimeoutMs?.type === 'integer' && codeProps.maxToolCalls?.type === 'integer', 'stallTimeoutMs / maxToolCalls 为 integer')
    const parallelTool = byName.get('deepseek_parallel')
    const parallelProps = parallelTool?.inputSchema?.properties || {}
    const parallelTaskProps = parallelProps.tasks?.items?.properties || {}
    for (const key of ['stallTimeoutMs', 'maxToolCalls', 'verifyCmd', 'autoFixRounds', 'autoResumeOnTimeout']) {
      check(!!parallelTaskProps[key], 'deepseek_parallel task schema 包含 ' + key)
    }

    // -- resources --
    const resList = resultOf(session, 3)
    check(
      Array.isArray(resList.resources) && resList.resources.some((r) => r && r.uri === 'ui://antigravity-connect-multimodel/panel.html'),
      'resources/list 声明 panel 资源',
    )
    const read = resultOf(session, 4)
    const html = read.contents?.[0]?.text || ''
    const { loadPanelHtml } = await import(pathToFileURL(path.join(pluginRoot, 'src', 'ui', 'panel-loader.mjs')).href)
    const expectedHtml = loadPanelHtml({ baseDir: pluginRoot, panelDir, fallbackHtmlPath: panelFallbackPath })
    check(html.length > 20000, 'resources/read 返回完整面板 HTML（' + html.length + ' chars）')
    check(/<html[\s>]/i.test(html) && html.includes('id="app-script"') && html.includes('</html>'), '面板 HTML 结构完整（<html> + app-script + </html>）')
    check(!html.includes('<!-- INLINE:'), 'panel-loader 已把 INLINE 占位符全部替换')
    check(html === expectedHtml, 'resources/read 输出与 loadPanelHtml 装配结果逐字节一致')
    check(read.contents?.[0]?.mimeType === 'text/html;profile=mcp-app', 'panel 资源 mimeType 正确')

    // -- pipeline: success path --
    const okRun = resultOf(session, 5)
    const okReport = okRun.structuredContent || JSON.parse(textOf(okRun) || '{}')
    check(okReport.kind === 'pipeline', "同步 pipeline 报告 kind='pipeline'")
    check(okReport.pipelineName === 'verify-only', 'pipelineName 来自 spec.name')
    check(okReport.stagesTotal === 1 && okReport.stagesCompleted === 1, 'pipeline 执行完 1/1 个阶段')
    check(Array.isArray(okReport.stages) && okReport.stages[0]?.kind === 'verify', '阶段结果标注 kind=verify')
    check(!!okReport.jobId, '同步 pipeline 仍返回 jobId')
    check(!!okReport.stages?.[0]?.report?.verification, '阶段报告携带 verification 明细')
    if (spawnable) {
      check(okReport.ok === true && okReport.stages[0].ok === true, 'verify 阶段执行成功（宿主侧 spawn 可用）', JSON.stringify(okReport).slice(0, 800))
      check(okReport.stages[0].report.verification?.passed === 1 && okReport.stages[0].report.verification?.failed === 0, 'verification 统计 passed=1 / failed=0')
      check(okRun.isError === false, '成功的 pipeline 返回 isError=false')
    } else {
      // The sandbox refuses piped child stdio, so the verifier itself cannot run: the pipeline must
      // still execute the stage and report the spawn failure instead of pretending it passed.
      check(okReport.ok === false, '沙箱内 verify 阶段如实报告失败（不假装通过）')
      check(/host verification failed/.test(String(okReport.error || '')), 'pipeline 错误信息指明宿主侧验证失败', JSON.stringify(okReport.error))
      const failedCmd = okReport.stages?.[0]?.report?.verification?.commands?.[0] || {}
      check(/EPERM|spawn/i.test(String(failedCmd.stderrTail || '')), 'verification 明细记录 spawn EPERM', String(failedCmd.stderrTail || '').slice(0, 300))
      check(okRun.isError === true, '失败的 pipeline 返回 isError=true')
      skip('verify 阶段成功路径（passed=1 / ok=true）', '沙箱禁止子进程创建管道，spawn EPERM')
    }

    // -- pipeline: failing verify command --
    const failRun = resultOf(session, 6)
    const failReport = failRun.structuredContent || JSON.parse(textOf(failRun) || '{}')
    check(failReport.ok === false, '失败的验证命令让 pipeline 失败')
    check(failReport.failedStageId === 'check', 'failedStageId 指向失败阶段')
    check(/host verification failed/.test(String(failReport.error || '')), 'pipeline 顶层 error 指明失败的阶段', String(failReport.error))
    check(failRun.isError === true, '失败的 pipeline 返回 isError=true')
    if (spawnable) {
      const cmd = failReport.stages?.[0]?.report?.verification?.commands?.[0] || {}
      check(cmd.ok === false && cmd.exitCode === 3, 'verification 记录退出码 3', JSON.stringify(cmd).slice(0, 400))
    } else {
      skip('verification 记录退出码 3', '沙箱禁止子进程创建管道，spawn EPERM')
    }

    // -- pipeline: bad specs --
    const noCmd = resultOf(session, 7)
    const noCmdReport = noCmd.structuredContent || JSON.parse(textOf(noCmd) || '{}')
    check(noCmd.isError === true && noCmdReport.ok === false, 'verify 阶段缺少 verifyCmd 时失败而不是默认通过')
    check(/verifyCmd/.test(textOf(noCmd) || JSON.stringify(noCmdReport)), '缺少 verifyCmd 的错误信息可读')

    const badSpec = resultOf(session, 8)
    check(badSpec.isError === true, 'stages 为空数组时 tool 返回 isError')
    check(/stages/.test(textOf(badSpec)), '非法 spec 的错误信息提到 stages', textOf(badSpec))

    // -- pipeline: async job lifecycle --
    const asyncRun = resultOf(session, 9)
    const asyncRes = asyncRun.structuredContent || JSON.parse(textOf(asyncRun) || '{}')
    check(asyncRes.async === true && asyncRes.kind === 'pipeline' && !!asyncRes.jobId, 'async pipeline 立即返回 kind=pipeline 的 jobId')
    const asyncJobId = asyncRes.jobId

    const waitSession = await runServerSession({
      fixtures,
      requests: [
        {
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-v19-wait', version: '1.0' } },
        },
        { id: 2, method: 'tools/call', params: { name: 'multimodel_jobs', arguments: { action: 'wait', jobId: asyncJobId, waitMs: 20000 } } },
        { id: 3, method: 'tools/call', params: { name: 'multimodel_jobs', arguments: { action: 'list' } } },
      ],
    })
    check(waitSession.exit && waitSession.exit.code === 0, '等待会话正常退出', waitSession.stderr.slice(-1000))
    const waited = resultOf(waitSession, 2)
    const waitedRes = waited.structuredContent || JSON.parse(textOf(waited) || '{}')
    check(waitedRes.done === true, 'multimodel_jobs action=wait 等到 pipeline 结束', JSON.stringify(waitedRes).slice(0, 600))
    check(waitedRes.status === 'done' || waitedRes.status === 'failed' || waitedRes.status === 'cancelled', 'pipeline job 状态为终态：' + String(waitedRes.status))
    check(waitedRes.report && waitedRes.report.kind === 'pipeline' && waitedRes.report.stagesTotal === 1, 'job 的最终报告是 pipeline 汇总')
    const jobsList = resultOf(waitSession, 3)
    const jobsRes = jobsList.structuredContent || JSON.parse(textOf(jobsList) || '{}')
    const recent = Array.isArray(jobsRes.recentDone) ? jobsRes.recentDone : []
    const pipelineJob = recent.find((job) => job && job.jobId === asyncJobId)
    check(!!pipelineJob, 'multimodel_jobs list 能看到已完成的 pipeline job')
    if (pipelineJob) check(pipelineJob.kind === 'pipeline', "job.kind = 'pipeline'", String(pipelineJob.kind))
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
  }
}

// ---------------------------------------------------------------------------

async function main() {
  console.log('v1.9 接线端到端测试（watchdog / verifier / pipeline / panel-loader）')
  staticChecks()
  await dispatcherChecks()
  await mcpChecks()

  console.log('\n----------------------------------------')
  console.log(`通过 ${passed} 项，失败 ${failed} 项，跳过 ${skipped} 项`)
  if (failed > 0) {
    console.error('FAILED')
    process.exitCode = 1
    return
  }
  if (skipped > 0) {
    console.log('（跳过项由沙箱的子进程管道限制导致：请在沙箱外重跑 node scripts/test-v19.mjs 覆盖完整路径）')
  }
  console.log('PASSED')
}

main().catch((err) => {
  console.error('[FATAL] ' + (err && err.stack || err))
  process.exitCode = 1
})
