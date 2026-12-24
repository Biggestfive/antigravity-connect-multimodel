// Worker dispatch engine for the neon-dsh MCP server.
//
// This is the dispatch layer that used to live inline in server.mjs: the per-dispatch context-window
// clamp / budget overlay, worker input normalization & validation, failover candidate building and
// route-health ordering, worker-stdout parsing, the parallel batch runner and the three pipeline
// stage executors. Every implementation was moved verbatim, so behaviour is unchanged.
//
// server.mjs instantiates the factory exactly once and destructures what it needs:
//
//   const { runParallelTasks, validateWorkerInput } = createWorkerDispatcher({ ... })
//
// Server-scope state arrives through `deps` (route catalogue, route-health tracker, job store, quota
// sampler, worktree isolation) instead of being closed over, so this module stays independently
// readable and testable.
//
// The worker PROCESS adapter - `runWorker` / `runWorkerWithFallback` plus their watchdog,
// SIGINT/3s-grace, process-tree-kill and host-verification glue, and the failover classifiers -
// stays in server.mjs: scripts/test-v19.mjs §1 asserts that wiring in server.mjs. It is injected back
// in as `deps.runWorkerWithFallback`, so a parallel or pipeline stage dispatches through exactly the
// same path (and the same watchdog / verification behaviour) as a single task.

import fs from 'node:fs'
import path from 'node:path'
import {
  runTimeoutAutoResume,
  clampAutoResumeRounds,
  MAX_AUTO_RESUME_ROUNDS,
} from './timeout-resume.mjs'
// The read-only shared contract notice is owned by the pipeline engine (one source of truth for
// the wording); the stage executors re-apply it so a direct dispatcher caller gets the same prompt.
import { applySharedContract, contractIsOutOfScope } from '../jobs/pipeline-runner.mjs'

export function createWorkerDispatcher(deps = {}) {
  const {
    ROUTES_DIR,
    CUSTOM_API_KIND,
    WATCHDOG_DEFAULT_STALL_TIMEOUT_MS,
    WATCHDOG_DEFAULT_SOFT_DEADLINE_MS,
    WATCHDOG_DEFAULT_GRACE_EXTENSION_MS,
    WATCHDOG_DEFAULT_MAX_TOOL_CALLS,
    VERIFY_DEFAULT_TIMEOUT_MS,
    VERIFY_MAX_AUTO_FIX_ROUNDS,
    resolveConnectorMeta,
    loadYaml,
    findPiAiEntryAst,
    findRouteEntryAst,
    listRoutes,
    shouldSkipRoute,
    selectHealthyCandidate,
    newJobId,
    recordDispatchHistory,
    runWorkerWithFallback,
    runHostVerification,
    createWorktreeForTask,
    syncAndCleanupWorktree,
    attributeParallelChanges,
    quotaDeltaOf,
    // Race mode stops the losing branches through the host job store; absent in unit tests that
    // only exercise partition mode, so every call site re-checks it is a function.
    cancelJobDeep,
    // Structured warning sink from server.mjs; unit tests may omit it, so local calls guard it.
    warnPath,
  } = deps

  // Non-fatal degraded-path warning. Falls back to stderr when the host did not inject a sink
  // (standalone unit tests), so a swallowed failure is always observable.
  const reportWarn = (context, err) => {
    if (typeof warnPath === 'function') { warnPath(context, err); return }
    try {
      process.stderr.write(`[dispatcher] ${JSON.stringify({
        event: 'path-warning', context,
        message: String((err && err.message) || err || ''),
        at: new Date().toISOString(),
      })}\n`)
    } catch (writeError) {
      // stderr closed during shutdown; nothing more we can do. Keep the catch non-empty.
      void writeError
    }
  }

  // ---------- per-dispatch overlay (context window) ----------

  // Physical per-channel context ceiling (tokens). A dispatch that asks for more than the channel
  // can physically hold is rejected upstream with HTTP 400 ("context length exceeded") and the run
  // dies with zero tool calls, so the local dispatch layer clamps it and reports a warning instead.
  // Custom (custom-api) channels are user-defined and have no known physical ceiling.
  const ROUTE_CONTEXT_WINDOW_CAPS = Object.freeze({
    trae: 350000,
    doubao: 131072,
    workbuddy: 1000000,
    qwenwork: 1000000,
    apikey: 1000000,
    account: 1000000,
  })

  // Clamp a requested per-dispatch context window to the channel's physical ceiling.
  // Returns `{ contextWindow, clamped, warning }`; never throws, never blocks the dispatch.
  function clampContextWindowForRoute(route, contextWindow) {
    const unchanged = { contextWindow, clamped: false, warning: null }
    const key = String(route || '').trim().toLowerCase()
    if (!key || !Object.prototype.hasOwnProperty.call(ROUTE_CONTEXT_WINDOW_CAPS, key)) return unchanged
    const requested = toFiniteNumber(contextWindow)
    if (requested === null || requested <= 0) return unchanged
    const cap = ROUTE_CONTEXT_WINDOW_CAPS[key]
    const normalized = Math.round(requested)
    if (normalized <= cap) return unchanged
    return {
      contextWindow: cap,
      clamped: true,
      warning: `contextWindow ${normalized} 超出 ${key} 通道物理上限 ${cap}，已自动钳制为 ${cap}`,
    }
  }

  function buildBudgetOverlay(route, model, contextWindow) {
    const { key, pluginId, meta } = resolveConnectorMeta(route)
    const yaml = loadYaml()
    if (!yaml) throw new Error('yaml package not found (set NEON_DSH_YAML to its package.json)')
    const file = path.join(ROUTES_DIR, `${key}.yml`)
    if (!fs.existsSync(file)) throw new Error(`route file not found: ${file}`)
    const doc = yaml.parseDocument(fs.readFileSync(file, 'utf8'))
    // custom-api: the per-request window lives on the pi-ai provider's model entry.
    if (meta && String(meta.kind || '') === CUSTOM_API_KIND) {
      const piEntry = findPiAiEntryAst(doc)
      if (!piEntry) throw new Error(`entry llm-pi-ai not found in ${key}.yml`)
      const modelsNode = piEntry.getIn(['config', 'providers', key, 'models'])
      const items = modelsNode && Array.isArray(modelsNode.items) ? modelsNode.items : []
      const target = items.find((item) => item && typeof item.get === 'function' && String(item.get('id') || '') === String(model))
      if (!target) throw new Error(`model '${model}' 未在通道 '${key}' 中启用（routes/${key}.yml 里没有该模型）`)
      target.set('contextWindow', doc.createNode(contextWindow))
      return doc.toString()
    }
    const entry = findRouteEntryAst(doc, pluginId)
    if (!entry) throw new Error(`entry ${pluginId} not found in ${key}.yml`)
    if (pluginId === 'llm-qwenwork') {
      entry.setIn(['config', 'generation', 'contextWindowTier'], contextWindow)
      return doc.toString()
    }
    const cfg = entry.get('config')
    let regions = cfg.get('regions', true)
    let region = regions && regions.get && regions.get('cn')
    if (!region) {
      const keys = regions && regions.items ? regions.items.map((p) => p.key && p.key.value) : []
      for (const k of keys) {
        const r = regions.get(k, true)
        const ids = r && r.get && r.get('enabledModelIds')
        if (ids && ids.items && ids.items.some((v) => v && v.value === model)) { region = r; break }
      }
    }
    if (!region) throw new Error(`region not found in ${pluginId} config`)
    region.setIn(['contextBudgets', model], contextWindow)
    return doc.toString()
  }

  // ---------- per-dispatch overlay (thinking effort) ----------

  // Adjacent efforts tried, in order, when the requested one is not supported by the model. Same
  // spirit as the context-window clamp above: never fail a dispatch over a knob that a fallback
  // candidate or a stale panel setting carried in; pick the nearest supported value and report it.
  const THINKING_EFFORT_NEIGHBORS = Object.freeze({
    minimal: Object.freeze(['low', 'medium']),
    low: Object.freeze(['medium', 'high']),
    medium: Object.freeze(['high', 'low']),
    high: Object.freeze(['xhigh', 'medium', 'max']),
    xhigh: Object.freeze(['high', 'max']),
    max: Object.freeze(['xhigh', 'high']),
  })

  /**
   * Clamp a requested thinking effort to the target route/model's declared support.
   *
   * Real failures this prevents: a panel/CLI default of `medium` sent to a model that only
   * declares `low|high|max` (the worker rejects the effort and the whole dispatch dies with zero
   * tool calls), and an automatic failover that carries the first channel's effort onto
   * `trae/mimo-v2.6-flash`, which supports a different ladder.
   *
   * Returns `{ thinkingEffort, clamped, warning }`; never throws, never blocks the dispatch.
   * `thinkingEffort: null` means "the model has no thinking-effort axis — drop the flag".
   */
  function clampThinkingEffortForRoute(route, model, thinkingEffort) {
    const unchanged = { thinkingEffort, clamped: false, warning: null }
    const requested = typeof thinkingEffort === 'string' ? thinkingEffort.trim() : ''
    if (!requested) return unchanged
    const routeKey = String(route || '').trim().toLowerCase()
    const modelId = String(model || '').trim()
    if (!routeKey || routeKey === 'auto' || !modelId) return unchanged
    if (typeof listRoutes !== 'function') return unchanged
    let routes = []
    try { routes = listRoutes() } catch { routes = [] }
    if (!Array.isArray(routes) || !routes.length) return unchanged
    const target = routes.find((r) => r && String(r.route || '').trim().toLowerCase() === routeKey)
    if (!target || !Array.isArray(target.models)) return unchanged
    const entry = target.models.find((m) => m && String(m.id || '').trim().toLowerCase() === modelId.toLowerCase())
    // No metadata for this model (degraded route, custom channel, or the model list is stale):
    // the worker stays the authority and the effort is forwarded untouched.
    if (!entry || !Array.isArray(entry.supportedEfforts)) return unchanged
    const supported = entry.supportedEfforts
      .map((value) => (typeof value === 'string' ? value.trim() : ''))
      .filter(Boolean)
    if (!supported.length) {
      return {
        thinkingEffort: null,
        clamped: true,
        warning: `模型 '${modelId}'（${routeKey}）不支持思考强度，已忽略 thinkingEffort '${requested}'`,
      }
    }
    const wanted = requested.toLowerCase()
    if (supported.some((value) => value.toLowerCase() === wanted)) return unchanged
    let picked = null
    for (const neighbor of THINKING_EFFORT_NEIGHBORS[wanted] || []) {
      const hit = supported.find((value) => value.toLowerCase() === neighbor)
      if (hit) { picked = hit; break }
    }
    if (!picked) {
      const declaredDefault = typeof entry.defaultEffort === 'string' ? entry.defaultEffort.trim() : ''
      picked = (declaredDefault && supported.find((value) => value.toLowerCase() === declaredDefault.toLowerCase()))
        || supported[0]
    }
    return {
      thinkingEffort: picked,
      clamped: true,
      warning: `thinkingEffort '${requested}' 不在模型 '${modelId}'（${routeKey}）的支持列表 [${supported.join(', ')}] 中，已自动调整为 '${picked}'`,
    }
  }

  // ---------- input normalization & failover helpers ----------

  function toFiniteNumber(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null
    if (typeof v === 'string' && v.trim()) {
      const n = Number(v.trim())
      return Number.isFinite(n) ? n : null
    }
    return null
  }

  /** Non-negative integer (floored), or `fallback` when absent / unusable. */
  function toNonNegativeInt(v, fallback = null) {
    if (v === undefined || v === null || v === '') return fallback
    const n = Number(v)
    if (!Number.isFinite(n) || n < 0) return fallback
    return Math.floor(n)
  }

  /**
   * Watchdog knobs of one dispatch. `0` keeps its meaning all the way down: it disables the
   * stall breaker / tool-call budget instead of falling back to the default.
   */
  function watchdogOptionsOf(input) {
    const inp = input && typeof input === 'object' ? input : {}
    return {
      stallTimeoutMs: toNonNegativeInt(inp.stallTimeoutMs, WATCHDOG_DEFAULT_STALL_TIMEOUT_MS),
      softDeadlineMs: toNonNegativeInt(inp.softDeadlineMs, WATCHDOG_DEFAULT_SOFT_DEADLINE_MS),
      graceExtensionMs: toNonNegativeInt(inp.graceExtensionMs, WATCHDOG_DEFAULT_GRACE_EXTENSION_MS),
      maxToolCalls: toNonNegativeInt(inp.maxToolCalls, WATCHDOG_DEFAULT_MAX_TOOL_CALLS),
    }
  }

  /** True when a verify command was actually supplied (string, array, or a `{ argv: [...] }` / `{ cmd: [...] }` parameterized command). */
  function hasVerifyCommand(verifyCmd) {
    if (verifyCmd === undefined || verifyCmd === null) return false
    if (Array.isArray(verifyCmd)) return verifyCmd.length > 0
    if (typeof verifyCmd === 'string') return verifyCmd.trim() !== ''
    if (typeof verifyCmd === 'object') {
      if (Array.isArray(verifyCmd.argv)) return verifyCmd.argv.length > 0
      if (Array.isArray(verifyCmd.cmd)) return verifyCmd.cmd.length > 0
      return typeof verifyCmd.cmd === 'string' && verifyCmd.cmd.trim() !== ''
    }
    return false
  }

  /**
   * Validate the watchdog / verification knobs so a typo fails the dispatch up front instead of
   * silently disabling the breaker it was supposed to arm.
   *
   * @param {object} input
   * @returns {string|null} the error message, or null when everything is usable
   */
  function validateWorkerOptions(input) {
    const inp = input && typeof input === 'object' ? input : {}
    for (const key of ['stallTimeoutMs', 'softDeadlineMs', 'graceExtensionMs', 'maxToolCalls', 'verifyTimeoutMs']) {
      const raw = inp[key]
      if (raw === undefined || raw === null || raw === '') continue
      const n = Number(raw)
      if (!Number.isFinite(n) || n < 0) {
        return `${key} must be a non-negative integer in milliseconds / ${key} 必须是大于等于 0 的整数`
      }
    }
    const rawRounds = inp.autoFixRounds
    if (rawRounds !== undefined && rawRounds !== null && rawRounds !== '') {
      const rounds = Number(rawRounds)
      if (!Number.isFinite(rounds) || rounds < 0 || rounds > VERIFY_MAX_AUTO_FIX_ROUNDS) {
        return `autoFixRounds must be an integer between 0 and ${VERIFY_MAX_AUTO_FIX_ROUNDS} / autoFixRounds 必须是 0..${VERIFY_MAX_AUTO_FIX_ROUNDS} 的整数`
      }
    }
    const rawResumeRounds = inp.autoResumeOnTimeout
    if (rawResumeRounds !== undefined && rawResumeRounds !== null && rawResumeRounds !== '') {
      const rounds = Number(rawResumeRounds)
      if (!Number.isFinite(rounds) || rounds < 0 || rounds > MAX_AUTO_RESUME_ROUNDS) {
        return `autoResumeOnTimeout must be an integer between 0 and ${MAX_AUTO_RESUME_ROUNDS} / autoResumeOnTimeout 必须是 0..${MAX_AUTO_RESUME_ROUNDS} 的整数`
      }
    }
    if (inp.verifyCmd !== undefined && inp.verifyCmd !== null) {
      const list = Array.isArray(inp.verifyCmd) ? inp.verifyCmd : [inp.verifyCmd]
      for (const item of list) {
        if (typeof item === 'string') continue
        if (item && typeof item === 'object') {
          // Parameterized command: { argv: [...] } or { cmd: [...] } (shell:false).
          const argv = Array.isArray(item.argv) ? item.argv : (Array.isArray(item.cmd) ? item.cmd : null)
          if (argv) {
            if (argv.length === 0 || argv.every((v) => v === '' || v === null || v === undefined)) {
              return 'verifyCmd command array must be non-empty / verifyCmd 命令数组不能为空'
            }
            continue
          }
          if (typeof item.cmd === 'string') continue
        }
        return 'verifyCmd must be a string, a command array, or { argv } / { cmd } / verifyCmd 必须是字符串、命令数组或 { argv } / { cmd }'
      }
    }
    return null
  }

  // Normalize a fallback list (array / JSON string / single route string / object) into
  // [{ route, model?, thinkingEffort?, contextWindow? }, ...].
  function normalizeFallbackInput(raw) {
    const out = []
    const pushEntry = (entry, where) => {
      if (entry === undefined || entry === null) return
      if (typeof entry === 'string') {
        const s = entry.trim()
        if (!s) return
        if (s.startsWith('{') || s.startsWith('[')) {
          let parsed
          try { parsed = JSON.parse(s) } catch (err) { throw new Error(`${where} 不是有效的 JSON：${err.message}`) }
          if (Array.isArray(parsed)) parsed.forEach((x, i) => pushEntry(x, `${where}[${i}]`))
          else pushEntry(parsed, where)
          return
        }
        out.push({ route: s })
        return
      }
      if (Array.isArray(entry)) {
        entry.forEach((x, i) => pushEntry(x, `${where}[${i}]`))
        return
      }
      if (typeof entry === 'object') {
        const route = typeof entry.route === 'string' ? entry.route.trim() : ''
        if (!route) return
        const item = { route }
        if (typeof entry.model === 'string' && entry.model.trim()) item.model = entry.model.trim()
        else if (entry.model !== undefined && entry.model !== null) {
          const m = String(entry.model).trim()
          if (m) item.model = m
        }
        if (typeof entry.thinkingEffort === 'string' && entry.thinkingEffort.trim()) item.thinkingEffort = entry.thinkingEffort.trim()
        const cw = toFiniteNumber(entry.contextWindow)
        if (cw !== null) item.contextWindow = cw
        out.push(item)
      }
    }
    if (raw === undefined || raw === null || raw === '') return out
    if (typeof raw === 'string') {
      const s = raw.trim()
      if (!s) return out
      if (s.startsWith('[') || s.startsWith('{')) {
        let parsed
        try { parsed = JSON.parse(s) } catch (err) { throw new Error(`fallback 不是有效的 JSON：${err.message}`) }
        pushEntry(parsed, 'fallback')
      } else {
        pushEntry(s, 'fallback')
      }
      return out
    }
    pushEntry(raw, 'fallback')
    return out
  }

  // Lenient parser/validator for deepseek_parallel tasks: tolerates JSON-string tasks,
  // JSON-string allowPaths, numeric strings, and per-task fallback strings.
  function normalizeParallelTasks(rawTasks, defaultWorkDir) {
    let list = rawTasks
    if (typeof list === 'string') {
      const s = list.trim()
      if (!s) return { ok: false, error: 'tasks must be a non-empty array / tasks 必须是非空数组', errors: ['tasks must be a non-empty array'], tasks: [] }
      try { list = JSON.parse(s) } catch (err) {
        const msg = `tasks 不是有效的 JSON 数组（tasks is not a valid JSON array）：${err.message}`
        return { ok: false, error: msg, errors: [msg], tasks: [] }
      }
    }
    if (!Array.isArray(list) || !list.length) {
      const msg = 'tasks must be a non-empty array / tasks 必须是非空数组'
      return { ok: false, error: msg, errors: [msg], tasks: [] }
    }
    const defDir = typeof defaultWorkDir === 'string' ? defaultWorkDir.trim() : ''
    const errors = []
    const tasks = []
    for (let i = 0; i < list.length; i++) {
      const where = `tasks[${i}]`
      let t = list[i]
      if (typeof t === 'string') {
        const s = t.trim()
        try { t = JSON.parse(s) } catch (err) {
          errors.push(`${where} 不是有效的 JSON 对象（${where} is not a valid JSON object）：${err.message}`)
          continue
        }
      }
      if (!t || typeof t !== 'object' || Array.isArray(t)) {
        errors.push(`${where} 必须是对象（${where} must be an object）`)
        continue
      }
      const id = (typeof t.id === 'string' && t.id.trim()) ? t.id.trim() : `subagent-${i + 1}`
      const role = (typeof t.role === 'string' && t.role.trim()) ? t.role.trim() : id
      const workDir = (typeof t.workDir === 'string' && t.workDir.trim()) ? t.workDir.trim() : defDir
      const task = typeof t.task === 'string' ? t.task : (t.task !== undefined && t.task !== null ? String(t.task) : undefined)
      const taskFile = (typeof t.taskFile === 'string' && t.taskFile.trim()) ? t.taskFile.trim() : undefined
      if (!workDir) errors.push(`${where}.workDir 缺失：请提供 ${where}.workDir 或 defaultWorkDir（${where}.workDir is required）`)
      if (!task && !taskFile) errors.push(`${where}.task 缺失：请提供 ${where}.task 或 ${where}.taskFile（${where}.task is required）`)

      let allowPaths
      const rawAllow = t.allowPaths
      if (rawAllow !== undefined && rawAllow !== null) {
        let val = rawAllow
        if (typeof val === 'string') {
          const s = val.trim()
          if (s.startsWith('[')) {
            try { val = JSON.parse(s) } catch { val = [s] }
          } else if (s) {
            val = [s]
          } else {
            val = []
          }
        }
        if (Array.isArray(val)) allowPaths = val.map((x) => String(x || '').trim()).filter(Boolean)
      }

      let fallback
      if (t.fallback !== undefined && t.fallback !== null) {
        try { fallback = normalizeFallbackInput(t.fallback) } catch (err) {
          errors.push(`${where}.fallback 解析失败（${where}.fallback is invalid）：${err.message}`)
          fallback = undefined
        }
      }
      const contextWindow = toFiniteNumber(t.contextWindow)
      const timeoutMs = toFiniteNumber(t.timeoutMs)
      tasks.push({
        id,
        role,
        workDir,
        task,
        taskFile,
        allowPaths,
        route: typeof t.route === 'string' ? (t.route.trim() || undefined) : undefined,
        model: typeof t.model === 'string' ? (t.model.trim() || undefined) : undefined,
        thinkingEffort: typeof t.thinkingEffort === 'string' ? (t.thinkingEffort.trim() || undefined) : undefined,
        contextWindow: contextWindow !== null ? contextWindow : undefined,
        sessionId: t.sessionId,
        dryRun: t.dryRun,
        noContract: t.noContract,
        timeoutMs: timeoutMs !== null ? timeoutMs : undefined,
        fallback,
        autoFallback: t.autoFallback,
        // Per-subagent watchdog / verification knobs; undefined means "use the server default".
        stallTimeoutMs: toNonNegativeInt(t.stallTimeoutMs, undefined),
        softDeadlineMs: toNonNegativeInt(t.softDeadlineMs, undefined),
        graceExtensionMs: toNonNegativeInt(t.graceExtensionMs, undefined),
        maxToolCalls: toNonNegativeInt(t.maxToolCalls, undefined),
        verifyCmd: t.verifyCmd,
        verifyTimeoutMs: toNonNegativeInt(t.verifyTimeoutMs, undefined),
        autoFixRounds: toNonNegativeInt(t.autoFixRounds, undefined),
        autoResumeOnTimeout: toNonNegativeInt(t.autoResumeOnTimeout, undefined),
      })
    }
    if (errors.length) return { ok: false, error: errors.join('；'), errors, tasks }
    return { ok: true, tasks }
  }

  function validateWorkerInput(input) {
    const inp = input || {}
    if (!inp.workDir) return 'workDir is required'
    if (!inp.task && !inp.taskFile) return 'Provide task or taskFile'
    const optionError = validateWorkerOptions(inp)
    if (optionError) return optionError
    if (typeof inp.contextWindow === 'number' && inp.contextWindow > 0) {
      if (!inp.model) return 'contextWindow requires model'
      const route = inp.route
      const { meta } = resolveConnectorMeta(route)
      if (!route || route === 'auto' || (meta && meta.supportsContextOverride === false)) {
        return `contextWindow override is not supported for route '${route || 'auto'}'`
      }
    }
    // 强校验：显式派单的模型必须确实在该通道里「已启用」。listRoutes() 已经把
    // disabledModels 过滤掉，所以这里命中不到就等于用户没在「账号与模型」里勾选它。
    if (inp.route && inp.route !== 'auto' && inp.model) {
      const routeKey = String(inp.route).trim().toLowerCase()
      let routes = []
      try { routes = listRoutes() } catch { routes = [] }
      const target = routes.find((r) => r && String(r.route || '').toLowerCase() === routeKey)
      if (target && Array.isArray(target.models)) {
        // A route whose yml was never synced with a model list (metadataDegraded) cannot answer
        // "was this model enabled?", so it is left to the worker; a populated list that lacks the
        // model means the user did not enable it.
        const canJudge = target.models.length > 0 || !target.metadataDegraded
        const known = target.models.some((m) => m && m.id === inp.model)
        if (canJudge && !known) {
          return `模型 '${inp.model}' 未在通道 '${inp.route}' 中启用，请先在「账号与模型」中启用后再派单。`
        }
      }
    }
    return null
  }

  const MODEL_EQUIVALENCE_GROUPS = [
    ['deepseek-v4.1-flash', 'deepseek-flash'],
    ['deepseek-v4-pro'],
    ['minimax-m4'],
    ['kimi-k3.1-pro'],
    ['glm-5.4'],
    ['qwen4-max'],
    ['hy4flash-free', 'flash'],
  ]

  /** Every string an attempt's failure may hide in, joined; '' when it carries none. */
  function failureTextOf(report) {
    if (!report || typeof report !== 'object') return ''
    const parts = []
    const push = (v) => {
      if (v === undefined || v === null) return
      if (typeof v === 'string') { parts.push(v); return }
      if (typeof v === 'number' || typeof v === 'boolean') { parts.push(String(v)); return }
      if (Array.isArray(v)) { for (const x of v) push(x); return }
      if (typeof v === 'object') {
        try { parts.push(JSON.stringify(v)) } catch (error) {
          // Circular / non-serialisable detail carries no usable text; skip it rather than lose the whole digest.
          void error
        }
      }
    }
    push(report.error)
    push(report.errors)
    push(report.final)
    push(report.stderrTail)
    return parts.join('\n')
  }

  function buildFallbackCandidates(input) {
    const inp = input || {}
    const hasExplicit = inp.fallback !== undefined && inp.fallback !== null && !(typeof inp.fallback === 'string' && inp.fallback.trim() === '')
    if (hasExplicit) {
      let list = []
      try { list = normalizeFallbackInput(inp.fallback) } catch { list = [] }
      return list.filter((c) => c && c.route).map((c) => {
        // A fallback channel may declare a different effort ladder than the primary one, so the
        // effort is clamped against the CANDIDATE's own metadata instead of being carried over.
        const effort = clampThinkingEffortForRoute(c.route, c.model || null, c.thinkingEffort || inp.thinkingEffort || null)
        return {
          route: c.route,
          model: c.model || null,
          thinkingEffort: effort.thinkingEffort || null,
          contextWindow: typeof c.contextWindow === 'number'
            ? c.contextWindow
            : (typeof inp.contextWindow === 'number' ? inp.contextWindow : null),
        }
      })
    }
    if (inp.autoFallback === false) return []
    const currentRoute = String(inp.route || '').trim().toLowerCase()
    const currentModel = inp.model ? String(inp.model).trim() : ''
    // Strip only trailing date suffixes (-YYYY-MM-DD, -YYYYMMDD, -MMDD). Version-like
    // suffixes such as -v4, -m4 or -1000 are part of the model identity and stay intact.
    const DATE_SUFFIX_RE = /(?:-\d{4}-\d{2}-\d{2}|-\d{8}|-(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/
    const normalizeModelBase = (id) => String(id == null ? '' : id).trim().toLowerCase().replace(DATE_SUFFIX_RE, '')
    const findEquivalent = (models, wanted) => {
      if (!wanted) return null
      const w = String(wanted).trim().toLowerCase()
      const exact = models.find((m) => String(m && m.id || '').toLowerCase() === w)
      if (exact) return exact
      const wn = normalizeModelBase(w)
      const normalized = models.find((m) => normalizeModelBase(m && m.id) === wn)
      if (normalized) return normalized
      const group = MODEL_EQUIVALENCE_GROUPS.find((g) => g.some((x) => x.toLowerCase() === w || normalizeModelBase(x) === wn))
      if (!group) return null
      const set = new Set(group.flatMap((x) => [x.toLowerCase(), normalizeModelBase(x)]))
      return models.find((m) => {
        const mid = String(m && m.id || '').trim().toLowerCase()
        return set.has(mid) || set.has(normalizeModelBase(mid))
      }) || null
    }
    const candidates = []
    let routes = []
    try { routes = listRoutes() } catch { routes = [] }
    for (const r of routes) {
      if (!r) continue
      if (r.kind === 'official') continue
      if (r.autoEligible === false) continue
      const routeKey = String(r.route || '').toLowerCase()
      if (!routeKey) continue
      if (routeKey === 'apikey' || routeKey === 'account') continue
      if (routeKey === currentRoute) continue
      const models = Array.isArray(r.models) ? r.models : []
      let matched = null
      if (currentModel) {
        matched = findEquivalent(models, currentModel)
        if (!matched) continue
      } else {
        matched = models[0] || null
        if (!matched) continue
      }
      candidates.push({
        route: r.route,
        model: matched ? matched.id : null,
        thinkingEffort: clampThinkingEffortForRoute(r.route, matched ? matched.id : null, inp.thinkingEffort || null).thinkingEffort || null,
        contextWindow: typeof inp.contextWindow === 'number' ? inp.contextWindow : null,
      })
    }
    // Automatic failover prefers channels that are not cooling down after a 402/429/503.
    // When every candidate is parked the full list is returned so a dispatch still has a fallback.
    const ready = candidates.filter((c) => !shouldSkipRoute(c.route).skip)
    return ready.length ? ready : candidates
  }

  // Reorder fallback candidates so routes currently in a health cooldown are passed over:
  // healthy candidates come first, and every skipped candidate is returned for auditing.
  function orderCandidatesByHealth(candidates) {
    const remaining = candidates.map((candidate, index) => ({ candidate, index }))
    const ordered = []
    const skipped = []
    const seenSkipped = new Set()
    while (remaining.length) {
      const pick = selectHealthyCandidate(remaining.map((entry) => entry.candidate))
      if (!pick.candidate) {
        ordered.push(...remaining.map((entry) => entry.candidate))
        break
      }
      for (const s of pick.skippedCandidates || []) {
        const entry = remaining[s.index]
        if (!entry || seenSkipped.has(entry.index)) continue
        seenSkipped.add(entry.index)
        skipped.push({
          index: entry.index,
          route: s.route,
          model: s.model || null,
          reason: s.reason || null,
          retryAfterMs: s.retryAfterMs ?? null,
          untilMs: s.untilMs ?? null,
          key: s.key || null,
        })
      }
      const chosen = remaining[pick.index]
      if (pick.skipped) {
        // Every remaining candidate is cooling down: keep the earliest-expiring one first so a
        // dispatch never deadlocks, then preserve the original order of the others.
        ordered.push(chosen.candidate)
        for (const entry of remaining) {
          if (entry !== chosen) ordered.push(entry.candidate)
        }
        break
      }
      ordered.push(chosen.candidate)
      remaining.splice(pick.index, 1)
    }
    return { ordered, skipped }
  }

  function failoverEligible(input, report) {
    if (!report || typeof report !== 'object') return false
    if (input && input.dryRun) return false
    if (report.ok !== false) return false
    if (report.cancelled) return false
    if ((report.toolCalls || 0) !== 0) return false
    if (Array.isArray(report.changed) && report.changed.length > 0) return false
    return true
  }

  /**
   * Bounded automatic hand-off for a hard-timeout run that still left real progress in its
   * session. The host-side `runWorkerWithFallback` adapter calls this before host verification,
   * so a resumed (now successful) report still enters the verify / auto-fix loop.
   *
   * @param {object} [options]
   * @param {object} [options.input] original dispatch input (carries `autoResumeOnTimeout` / `dryRun`)
   * @param {object} [options.report] latest worker report
   * @param {(nextInput: object, opts: object) => Promise<object>} [options.runWorker] process adapter
   * @param {string} [options.jobId]
   * @param {string} [options.kind]
   * @param {() => object|null} [options.getLiveJob] live job accessor for progress labels
   * @param {{consume: (kind?: string) => {allowed?: boolean}}|null} [options.attemptBudget]
   *   unified attempt budget shared with verify auto-fix
   * @returns {Promise<{report: object, resumeRounds: number, resumeHistory: object[]}>}
   */
  async function maybeResumeTimeout({
    input,
    report,
    runWorker,
    jobId,
    kind = 'single',
    getLiveJob,
    attemptBudget = null,
  } = {}) {
    const inp = (input && typeof input === 'object') ? input : {}
    const requestedRounds = inp.autoResumeOnTimeout
    const roundsUnset = requestedRounds === undefined || requestedRounds === null || requestedRounds === ''
    // Long dispatches get ONE bounded hand-off by default: a run that burned its whole hard
    // timeout (default 10 min) usually died mid-wrap-up, and replaying the same session once
    // recovers far more than it costs. Explicit `0` still means "never resume", and short / dry
    // runs stay off so a quick validation dispatch is never replayed.
    const defaultOneRound = roundsUnset
      && !inp.dryRun
      && Number(inp.timeoutMs || 600000) >= 300000
    const budget = clampAutoResumeRounds(defaultOneRound ? 1 : requestedRounds)
    if (budget <= 0 || !report || report.ok !== false) {
      return { report, resumeRounds: 0, resumeHistory: [], maxRounds: budget }
    }
    const resumed = await runTimeoutAutoResume({
      input: inp,
      initialReport: report,
      maxRounds: budget,
      attemptBudget,
      onResume: ({ round, maxRounds }) => {
        const liveJob = typeof getLiveJob === 'function' ? getLiveJob() : null
        if (liveJob) liveJob.lastEvent = `硬超时自动接力收尾 (${round}/${maxRounds})`
      },
      resumeWorker: ({ sessionId, task }) => {
        const nextInput = { ...inp, task, sessionId }
        delete nextInput.taskFile
        return runWorker(nextInput, {
          jobId,
          reuseJob: true,
          keepActiveOnRetry: true,
          kind,
        })
      },
    })
    return { ...resumed, maxRounds: budget }
  }

  function reportFinalStatus(report) {
    if (!report || typeof report !== 'object') return 'failed'
    if (report.cancelled) return 'cancelled'
    if (report.killed) return 'timeout'
    if (report.ok === false || report.error) return 'failed'
    return 'done'
  }

  // ---------- worker stdout -> report ----------
  // The worker prints one compact JSON report as its LAST stdout line, but PowerShell (and the DSH
  // CLI it wraps) may prepend banner/progress noise, and old builds printed pretty-printed JSON.
  // A naive "lastIndexOf('\n{')" then sliced from the middle of a multi-line object and threw away
  // a perfectly good run (`ok`, `changed`, `sessionId`, `toolCalls` all lost). Parse defensively:
  //   1) the whole stdout as one JSON document (clean single-line report),
  //   2) otherwise every line that begins with '{', scanning bottom-up (the report is the LAST
  //      document in stdout); the suffix is parsed so a multi-line report is recovered too,
  //   3) otherwise the first '{' anywhere (JSON glued behind a same-line prefix).
  function parseWorkerJsonOutput(stdout) {
    const text = typeof stdout === 'string' ? stdout : String(stdout == null ? '' : stdout)
    const trimmed = text.trim()
    if (!trimmed) return null
    const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : null)

    // 1) clean stdout: the report is the entire output
    try {
      const whole = asObject(JSON.parse(trimmed))
      if (whole) return whole
    } catch (error) {
      // Strategy 1 missed: stdout carries noise around the report; fall through to line scanning.
      void error
    }

    // 2) bottom-up over '{' line starts: the rightmost document that parses wins, so trailing
    //    garbage/partial lines are skipped and a pretty-printed report still beats older noise.
    const normalized = trimmed.indexOf('\r\n') >= 0 ? trimmed.replace(/\r\n/g, '\n') : trimmed
    const starts = []
    let lineStart = 0
    for (const line of normalized.split('\n')) {
      const lead = line.length - line.replace(/^[ \t]+/, '').length
      if (line[lead] === '{') starts.push(lineStart + lead)
      lineStart += line.length + 1
    }
    // Cap the attempts so a pathological amount of brace-noise cannot turn this into O(n^2).
    let attempts = 0
    for (let i = starts.length - 1; i >= 0 && attempts < 32; i--) {
      attempts++
      const slice = normalized.slice(starts[i])
      const newlineAt = slice.indexOf('\n')
      // (a) a complete single-line report, even when later lines hold junk
      try {
        const parsed = asObject(JSON.parse(newlineAt >= 0 ? slice.slice(0, newlineAt) : slice))
        if (parsed) return parsed
      } catch (error) {
        // Not a complete single-line JSON document at this brace; try the remaining stdout below.
        void error
      }
      // (b) the rest of stdout, for a pretty-printed report from an older worker build
      try {
        const parsed = asObject(JSON.parse(slice))
        if (parsed) return parsed
      } catch (error) {
        // Partial / multi-line report at this brace; continue scanning earlier brace starts.
        void error
      }
    }

    // 3) last resort: JSON glued behind a same-line prefix ("... { \"ok\": true }")
    const firstBrace = normalized.indexOf('{')
    if (firstBrace >= 0) {
      try {
        const parsed = asObject(JSON.parse(normalized.slice(firstBrace)))
        if (parsed) return parsed
      } catch (error) {
        // Last resort also failed (glued prefix was noise); no recoverable report in stdout.
        void error
      }
    }
    return null
  }

  // ---------- parallel multi-route / multi-model subagents ----------

  /** Upper bound of the aggregated `error` digest returned by `runParallelTasks`. */
  const PARALLEL_ERROR_DIGEST_LIMIT = 400

  /**
   * Run one batch of subagents.
   *
   * `mode` selects how the batch treats its branches:
   *   - `'partition'` (default, unchanged): every branch runs to completion on its own slice of the
   *     work; the batch succeeds only when ALL of them succeed.
   *   - `'race'` (Best-of-N): the branches may all attempt the SAME work, so the first branch that
   *     reports `ok === true` is locked in as the winner, every other branch is cancelled through
   *     `cancelJobDeep` (and no queued task is started any more), and only the winner's worktree is
   *     synced back into the real workspace. The batch then succeeds even though the losers failed.
   *
   * Race mode forces worktree isolation: several branches write the same files, so a shared
   * workspace would interleave their edits and there would be nothing to discard on a loss.
   * `allowPaidInRace` is echoed on the summary for the caller's audit bookkeeping; an explicit
   * `mode: 'race'` is itself the consent to pay for N parallel attempts.
   */
  async function runParallelTasks({ tasks, defaultWorkDir, maxConcurrency, batchJob, isolate, mode, allowPaidInRace }) {
    const startedAt = Date.now()
    const limit = Math.max(1, Math.min(8, Number(maxConcurrency) || 4))
    const raceMode = String(mode === undefined || mode === null ? '' : mode).trim().toLowerCase() === 'race'
    const canIsolate = typeof createWorktreeForTask === 'function' && typeof syncAndCleanupWorktree === 'function'
    const worktreeIsolation = canIsolate && (raceMode || isolate === 'worktree')
    const results = new Array(tasks.length)
    let nextIdx = 0

    // Race bookkeeping. `winnerId` doubles as the "stop starting new branches" flag and as the
    // mutually-exclusive lock on the real workspace; `winner` is the public descriptor filled in
    // once the winning branch finished its worktree sync.
    let winnerId = null
    let winner = null
    const startedSubJobs = new Map()
    const cancelledLosers = []

    /** Lock the first successful branch in and stop everything else. Idempotent. */
    function lockRaceWinner(winningId) {
      if (winnerId) return
      winnerId = winningId
      if (batchJob) batchJob.lastEvent = `竞争模式：${winningId} 先胜出，正在取消其余分支`
      for (const [otherId, subJobId] of startedSubJobs) {
        if (otherId === winningId) continue
        let cancelled = null
        try {
          if (typeof cancelJobDeep === 'function') cancelled = cancelJobDeep(subJobId)
        } catch {
          cancelled = null
        }
        // A branch that already finished reports { ok: false } ("job already finished") and is not
        // a cancellation; a running branch returns { ok: true }; an uninstrumented test stub
        // returns nothing at all and still counts as handled.
        if (cancelled === undefined || cancelled === null || cancelled.ok !== false) {
          if (!cancelledLosers.includes(otherId)) cancelledLosers.push(otherId)
        }
      }
    }

    const bumpProgress = (id, ok) => {
      if (!batchJob) return
      if (!batchJob.progress || typeof batchJob.progress !== 'object') {
        batchJob.progress = { total: tasks.length, completed: 0, succeeded: 0, failed: 0 }
      }
      const p = batchJob.progress
      p.total = tasks.length
      p.completed = (Number(p.completed) || 0) + 1
      if (ok) p.succeeded = (Number(p.succeeded) || 0) + 1
      else p.failed = (Number(p.failed) || 0) + 1
      batchJob.lastEvent = `子任务 ${id} ${ok ? '完成' : '失败'} (${p.completed}/${p.total})`
    }

    async function workerLoop() {
      while (true) {
        if (batchJob && batchJob.cancelled) break
        // A won race must not start anything else: queued branches stay unstarted.
        if (raceMode && winnerId) break
        const idx = nextIdx++
        if (idx >= tasks.length) break
        if (batchJob && batchJob.cancelled) break
        if (raceMode && winnerId) break
        const t = tasks[idx] || {}
        const id = t.id || `subagent-${idx + 1}`
        const role = t.role || id
        const taskWorkDir = t.workDir || defaultWorkDir
        if (!taskWorkDir) {
          results[idx] = { id, role, ok: false, error: 'workDir is required (either per-task or defaultWorkDir)' }
          bumpProgress(id, false)
          continue
        }
        if (!t.task && !t.taskFile) {
          results[idx] = { id, role, ok: false, error: 'task or taskFile is required' }
          bumpProgress(id, false)
          continue
        }
        let worktreeInfo = null
        let taskResult = null
        let branchInput = null
        try {
          if (worktreeIsolation && !t.dryRun) {
            worktreeInfo = createWorktreeForTask({ repoDir: taskWorkDir, taskId: id })
          }
          const workDir = worktreeInfo ? worktreeInfo.worktreeDir : taskWorkDir
          let taskText = t.task
          if (taskText && Array.isArray(t.allowPaths) && t.allowPaths.length) {
            const scopeNote = `[并发子代理边界 / Parallel Subagent Scope]\n角色：${role} (${id})\n你仅允许修改以下文件/目录，绝对不要触碰其他并发子代理负责的文件：\n- ${t.allowPaths.join('\n- ')}\n`
            taskText = `${scopeNote}\n${taskText}`
          }
          const input = {
            role,
            task: taskText,
            taskFile: t.taskFile,
            workDir,
            sessionId: t.sessionId,
            route: t.route,
            model: t.model,
            thinkingEffort: t.thinkingEffort,
            contextWindow: typeof t.contextWindow === 'number' ? t.contextWindow : undefined,
            dryRun: t.dryRun,
            noContract: t.noContract,
            timeoutMs: t.timeoutMs,
            fallback: (t.fallback !== undefined && t.fallback !== null) ? t.fallback : undefined,
            autoFallback: t.autoFallback,
            stallTimeoutMs: t.stallTimeoutMs,
            softDeadlineMs: t.softDeadlineMs,
            graceExtensionMs: t.graceExtensionMs,
            maxToolCalls: t.maxToolCalls,
            verifyCmd: t.verifyCmd,
            verifyTimeoutMs: t.verifyTimeoutMs,
            autoFixRounds: t.autoFixRounds,
            autoResumeOnTimeout: t.autoResumeOnTimeout,
          }
          branchInput = input
          const subJobId = newJobId()
          if (batchJob) {
            if (!Array.isArray(batchJob.subJobIds)) batchJob.subJobIds = []
            batchJob.subJobIds.push(subJobId)
            batchJob.lastEvent = `启动子任务 ${id} (${t.route || 'auto'}/${t.model || 'default'})`
          }
          startedSubJobs.set(id, subJobId)
          const report = await runWorkerWithFallback(input, { jobId: subJobId, kind: 'single' })
          recordDispatchHistory(input, report)
          taskResult = { id, role, ...report }
          if (t.allowPaths !== undefined) taskResult.allowPaths = t.allowPaths
          results[idx] = taskResult
          bumpProgress(id, !!(report && report.ok))
          // Best-of-N: the FIRST ok branch owns the result; everything else is stopped right here
          // so a slow loser cannot keep burning quota or write into the winner's worktree.
          if (raceMode && report && report.ok === true) lockRaceWinner(id)
        } catch (err) {
          taskResult = { id, role, ok: false, error: String(err && err.message || err) }
          results[idx] = taskResult
          bumpProgress(id, false)
        } finally {
          const branchWon = raceMode && winnerId !== null && winnerId === id
          if (worktreeInfo) {
            let synced = null
            try {
              synced = syncAndCleanupWorktree({
                repoDir: taskWorkDir,
                worktreeDir: worktreeInfo.worktreeDir,
                allowPaths: t.allowPaths,
                baseCommit: worktreeInfo.baseCommit,
                // Only the winner may write into the real workspace; a loser's worktree is thrown
                // away untouched (skipSync) so it can never pollute the main checkout.
                skipSync: raceMode && !branchWon,
              })
            } catch (err) {
              synced = {
                syncedFiles: [],
                skippedOutOfScope: [],
                errors: [String(err && err.message || err)],
                cleaned: false,
              }
            }
            if (taskResult && typeof taskResult === 'object') {
              taskResult.syncedFiles = Array.isArray(synced.syncedFiles) ? synced.syncedFiles : []
              taskResult.skippedOutOfScope = Array.isArray(synced.skippedOutOfScope) ? synced.skippedOutOfScope : []
              taskResult.worktree = {
                worktreeDir: worktreeInfo.worktreeDir,
                baseCommit: worktreeInfo.baseCommit,
                syncedFiles: taskResult.syncedFiles,
                copiedFiles: Array.isArray(synced.copiedFiles) ? synced.copiedFiles : [],
                deletedFiles: Array.isArray(synced.deletedFiles) ? synced.deletedFiles : [],
                skippedOutOfScope: taskResult.skippedOutOfScope,
                blockedPaths: Array.isArray(synced.blockedPaths) ? synced.blockedPaths : [],
                errors: Array.isArray(synced.errors) ? synced.errors : [],
                cleaned: !!synced.cleaned,
              }
              results[idx] = taskResult
            }
          }
          // The public winner descriptor is completed only after the sync, so `syncedFiles` is the
          // real list of files the winning branch wrote into the main workspace.
          if (branchWon && !winner) {
            const report = taskResult && typeof taskResult === 'object' ? taskResult : {}
            winner = {
              id,
              role,
              route: report.route || (branchInput && branchInput.route) || null,
              model: report.model || (branchInput && branchInput.model) || null,
              durationMs: typeof report.durationMs === 'number' && Number.isFinite(report.durationMs)
                ? report.durationMs
                : Date.now() - startedAt,
              syncedFiles: Array.isArray(report.syncedFiles) ? report.syncedFiles : [],
            }
          }
        }
      }
    }

    const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => workerLoop())
    await Promise.all(workers)

    for (let i = 0; i < tasks.length; i++) {
      if (!results[i]) {
        const t = tasks[i] || {}
        const id = t.id || `subagent-${i + 1}`
        if (raceMode && winnerId) {
          // Never started: the race was already decided, so this branch was stopped on purpose.
          results[i] = {
            id,
            role: t.role || id,
            ok: false,
            cancelled: true,
            error: `race already won by ${winnerId} before start`,
          }
          if (!cancelledLosers.includes(id)) cancelledLosers.push(id)
        } else {
          results[i] = { id, role: t.role || id, ok: false, cancelled: true, error: 'batch cancelled before start' }
        }
      }
    }

    // Attribute shared-workspace changes by allowPaths instead of treating any file reported
    // twice as a conflict: eliminates pseudo conflicts and surfaces out-of-scope violations.
    const attribution = attributeParallelChanges(results, tasks)
    const conflicts = attribution.conflicts
    const violations = attribution.violations
    const succeeded = results.filter((r) => r && r.ok).length
    const raceWinner = raceMode ? winner : null
    // Partition mode: the batch only succeeds when every branch succeeded. Race mode: ONE winner is
    // enough — the cancelled / failed losers were stopped by the race itself, not by an error.
    const ok = raceMode ? !!raceWinner : succeeded === results.length
    // Top-level failure digest: an MCP caller / pipeline stage sees WHY a batch failed without
    // walking every `results[]` entry. Capped so an 8-way batch can never flood the report.
    let error
    if (!ok) {
      const digest = results
        .filter((r) => !(r && r.ok))
        .map((r) => `${(r && r.id) || 'subagent'}: ${(r && (r.error || r.killReason)) || 'failed'}`)
        .join('; ')
      error = digest.length > PARALLEL_ERROR_DIGEST_LIMIT ? digest.slice(0, PARALLEL_ERROR_DIGEST_LIMIT) + '…' : digest
    }
    if (batchJob) {
      if (raceMode) {
        batchJob.lastEvent = batchJob.cancelled
          ? `竞争批次已取消：${raceWinner ? `${raceWinner.id} 已胜出` : `已完成 ${succeeded}/${results.length}`}`
          : (raceWinner
            ? `竞争模式完成：${raceWinner.id} 胜出，取消其余 ${cancelledLosers.length} 个分支`
            : `竞争模式失败：${results.length} 个分支全部失败`)
      } else {
        batchJob.lastEvent = batchJob.cancelled
          ? `批次已取消：已完成 ${succeeded}/${results.length}`
          : (error
            ? `批次完成：成功 ${succeeded}/${results.length}；失败 ${results.length - succeeded} 个：${error.length > 200 ? error.slice(0, 200) + '…' : error}`
            : `批次完成：成功 ${succeeded}/${results.length}`)
      }
    }

    // Aggregate measured quota consumption (per-route window: first sample before → last sample after).
    const perRoute = new Map()
    for (const r of results) {
      if (!r || typeof r !== 'object') continue
      const routeKey = String(r.route || 'auto')
      if (!perRoute.has(routeKey)) perRoute.set(routeKey, { route: routeKey, before: null, after: null, delta: null })
      const slot = perRoute.get(routeKey)
      if (typeof r.quotaBefore === 'number' && slot.before === null) slot.before = r.quotaBefore
      if (typeof r.quotaAfter === 'number') slot.after = r.quotaAfter
    }
    const quotaByRoute = [...perRoute.values()].map((s) => ({
      ...s,
      delta: quotaDeltaOf(s.before, s.after),
    }))
    const sumOrNull = (values) => (values.length ? Number(values.reduce((a, b) => a + b, 0).toFixed(4)) : null)
    const quotaBefore = sumOrNull(quotaByRoute.filter((r) => typeof r.before === 'number').map((r) => r.before))
    const quotaAfter = sumOrNull(quotaByRoute.filter((r) => typeof r.after === 'number').map((r) => r.after))
    const quotaDelta = sumOrNull(quotaByRoute.filter((r) => typeof r.delta === 'number').map((r) => r.delta))

    const summary = {
      ok,
      total: results.length,
      succeeded,
      failed: results.length - succeeded,
      totalDurationMs: Date.now() - startedAt,
      quotaBefore,
      quotaAfter,
      quotaDelta,
      quotaByRoute,
      conflicts,
      violations,
      results,
    }
    if (raceMode) {
      // Additive keys only, and only in race mode, so a partition batch keeps its exact shape.
      summary.mode = 'race'
      summary.winner = raceWinner
      summary.cancelledLosers = cancelledLosers.slice()
      summary.allowPaidInRace = allowPaidInRace === true
    }
    if (error) summary.error = error
    return summary
  }

  // ---------- multi-stage pipelines (src/jobs/pipeline-runner.mjs) ----------
  //
  // A pipeline chains single / parallel / verify stages inside ONE background job, so the main model
  // does not have to babysit a sequence of dispatches. The engine itself is pure; the three callbacks
  // below are the wiring back into this server (worker dispatch, parallel batch, host verification).

  /** Compact single-line `final` for a pipeline stage that returns a structured summary. */
  function pipelineSummaryText(text, limit = 1200) {
    const flat = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim()
    return flat.length > limit ? flat.slice(0, limit) + '…' : flat
  }

  // ---------- evaluator-optimizer review loop (stage.reviewBy) ----------
  //
  // A `kind: 'single'` stage may name a DIFFERENT route/model as its judge (`reviewBy`). After the
  // executor finished AND passed its own verification, the judge reads the changed files and must
  // answer with a strict JSON verdict. A REJECT is fed back into the SAME executor session (the
  // agent still holds its context) and re-verified, until PASS or the round budget runs out.
  //
  // The judge is heterogeneous on purpose: a model reviewing its own work rubber-stamps it. A
  // failed / unparseable review degrades to a pass WITH a warning — a flaky judge must never turn a
  // green implementation red — and the degradation is always visible in `report.warnings`.
  const REVIEW_MAX_ROUNDS = 3

  /** Normalize `stage.reviewBy`; null when the stage has no judge configured. */
  function normalizeReviewSpec(reviewBy) {
    if (!reviewBy || typeof reviewBy !== 'object' || Array.isArray(reviewBy)) return null
    const route = typeof reviewBy.route === 'string' ? reviewBy.route.trim() : ''
    const model = typeof reviewBy.model === 'string' ? reviewBy.model.trim() : ''
    if (!route || !model) return null
    const requested = toFiniteNumber(reviewBy.maxRounds)
    const maxRounds = requested === null || requested < 1
      ? 1
      : Math.max(1, Math.min(REVIEW_MAX_ROUNDS, Math.trunc(requested)))
    const spec = { route, model, maxRounds }
    if (typeof reviewBy.thinkingEffort === 'string' && reviewBy.thinkingEffort.trim()) {
      spec.thinkingEffort = reviewBy.thinkingEffort.trim()
    }
    return spec
  }

  /** Turn a parsed reviewer payload into `{ verdict, issues }`; null when it is not a verdict. */
  function normalizeReviewPayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
    const rawVerdict = payload.verdict
    if (typeof rawVerdict !== 'string') return null
    const verdict = rawVerdict.trim().toUpperCase()
    if (verdict !== 'PASS' && verdict !== 'REJECT') return null
    const issues = Array.isArray(payload.issues)
      ? payload.issues.map((item) => {
        if (typeof item === 'string') return item.trim()
        if (item === undefined || item === null) return ''
        if (typeof item === 'object') {
          try { return JSON.stringify(item) } catch { return '' }
        }
        return String(item).trim()
      }).filter(Boolean)
      : []
    return { verdict, issues }
  }

  /**
   * Extract the verdict JSON from a reviewer's free-form answer.
   * Tolerates a fenced ```json block, prose around it, and a pretty-printed object; returns null
   * when nothing parses into `{ verdict: 'PASS' | 'REJECT', issues: [...] }`.
   */
  function reviewVerdictFromText(text) {
    const raw = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
    if (!raw.trim()) return null
    const candidates = []
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
    if (fenced && fenced[1]) candidates.push(fenced[1])
    candidates.push(raw)
    // Scan '{' positions bottom-up: the judgement is the LAST document the judge printed.
    const starts = []
    for (let i = 0; i < raw.length; i += 1) if (raw[i] === '{') starts.push(i)
    const close = raw.lastIndexOf('}')
    for (let i = starts.length - 1, tries = 0; i >= 0 && tries < 16; i -= 1, tries += 1) {
      if (close > starts[i]) candidates.push(raw.slice(starts[i], close + 1))
    }
    for (const candidate of candidates) {
      let parsed = null
      try { parsed = JSON.parse(String(candidate).trim()) } catch { continue }
      const verdict = normalizeReviewPayload(parsed)
      if (verdict) return verdict
    }
    return null
  }

  /** Reviewer brief: the objective, the claimed changes, and the required strict JSON answer. */
  function buildReviewerTask({ stage, task, report, round, maxRounds, workDir, contractFile } = {}) {
    const stageName = (stage && (stage.name || stage.id)) || 'stage'
    const changed = Array.isArray(report && report.changed) ? report.changed.filter(Boolean) : []
    const lines = [
      `[异构评审 / Evaluator-Optimizer · ${stageName} · 第 ${round}/${maxRounds} 轮]`,
      '角色：独立评审者（只读复核）。你没有写权限，不要修改、创建或删除任何文件。',
      `工作目录：${workDir || '（继承 pipeline defaultWorkDir）'}`,
    ]
    if (contractFile) lines.push(`只读共享契约（必须遵守，禁止修改）：${contractFile}`)
    lines.push(
      '',
      '## 任务目标（执行者收到的原始任务）',
      pipelineSummaryText(task, 4000) || '（未提供）',
      '',
      '## 执行者报告的改动文件',
      changed.length
        ? changed.map((file) => `- ${file}`).join('\n')
        : '- （执行者未报告改动文件，请自行在 workDir 中核对 git status / git diff）',
      '',
      '## 执行者的最终结论',
      pipelineSummaryText((report && report.final) || '（无）', 2000),
    )
    if (report && report.verification) {
      lines.push('', `宿主侧验证：${report.verification.ok ? 'PASS' : 'FAIL'}`)
    }
    lines.push(
      '',
      '## 评审要求',
      '1. 实际打开上述改动文件阅读关键 diff（必要时对比任务目标），不要只凭执行者的自述下结论。',
      '2. 逐条核对：任务目标是否真的完成、是否越界改动、是否有明显 bug / 遗漏、是否破坏既有行为、验证是否可信。',
      '3. 只输出一个严格 JSON 对象，不要任何解释文字、不要 markdown 代码块：',
      '{"verdict":"PASS"|"REJECT","issues":["具体问题1","具体问题2"]}',
      '   - PASS：issues 必须是空数组 []。',
      '   - REJECT：issues 每条写清「哪个文件 / 哪一行 / 什么不对 / 应改成什么」，执行者会照此返工。',
    )
    return lines.join('\n')
  }

  /** Rework brief fed back into the same executor session after a REJECT. */
  function buildReworkTask({ task, issues, round, maxRounds, contractFile } = {}) {
    const list = Array.isArray(issues) && issues.length
      ? issues.map((issue, index) => `${index + 1}. ${issue}`).join('\n')
      : '1. 评审者未给出具体问题，请自行复核任务目标与改动是否完整。'
    const lines = [
      `[评审返工 / Review Rework · 第 ${round}/${maxRounds} 轮]`,
      '独立评审者判定你上一轮的改动未通过（REJECT）。请在同一会话内逐条修复下列问题：',
      list,
      '',
      '要求：只修改与上述问题相关的代码，不要重写无关部分；修完重新运行验证命令，并汇总改动文件。',
    ]
    if (contractFile) lines.push('', `只读共享契约（禁止修改）：${contractFile}`)
    const objective = pipelineSummaryText(task, 2000)
    if (objective) lines.push('', '## 原始任务目标（供对照）', objective)
    return lines.join('\n')
  }

  /** Merge the review verdict into the stage report (`ok:false` + readable error on REJECT). */
  function attachReview(report, review, warnings, maxRounds) {
    const base = report && typeof report === 'object'
      ? { ...report }
      : { ok: false, error: '评审前执行者未返回报告', changed: [], toolCalls: 0 }
    base.review = review
    if (review.verdict === 'REJECT' && base.ok !== false) {
      base.ok = false
      base.error = `独立评审未通过（REJECT，${review.rounds}/${maxRounds} 轮）：${review.issues.join('；') || '评审者未给出具体问题'}`
    }
    if (Array.isArray(warnings) && warnings.length) {
      const existing = Array.isArray(base.warnings) ? base.warnings : []
      base.warnings = [...existing, ...warnings]
    }
    return base
  }

  /**
   * Drive the evaluator-optimizer loop for one finished `kind: 'single'` stage.
   * Returns the final (possibly reworked / rejected) report, always carrying
   * `review: { verdict, rounds, issues }` when a judge was configured and reached at all.
   */
  async function runStageReviewLoop({ stage, task, workDir, job, baseInput, report, contractFile } = {}) {
    const reviewSpec = normalizeReviewSpec(stage && stage.reviewBy)
    if (!reviewSpec) return report
    const stageName = (stage && (stage.name || stage.id)) || 'stage'
    const review = { verdict: 'PASS', rounds: 0, issues: [] }
    const warnings = []
    let current = report && typeof report === 'object' ? report : null
    // The executor failed (or its verification did): there is no finished work to judge, and the
    // stage already fails on its own. No judge dispatch, no `review` field (the loop never ran).
    if (!current || current.ok !== true) return current
    // A dryRun only validated the configuration — nothing was written, so a real judge dispatch
    // would burn quota to review an empty workspace.
    if (baseInput.dryRun) return current
    let sessionId = current.sessionId || baseInput.sessionId || null
    let exhausted = false
    const changedSeen = new Set(Array.isArray(current.changed) ? current.changed : [])
    const changedAll = Array.isArray(current.changed) ? current.changed.slice() : []
    const reviewTimeoutMs = toNonNegativeInt(stage.reviewTimeoutMs, undefined) !== undefined
      ? toNonNegativeInt(stage.reviewTimeoutMs, undefined)
      : toNonNegativeInt(stage.timeoutMs, undefined)

    for (let round = 1; round <= reviewSpec.maxRounds; round += 1) {
      review.rounds = round
      const reviewInput = {
        role: `${stage.role || stage.name || stage.id} 评审员`,
        task: buildReviewerTask({
          stage,
          task,
          report: current,
          round,
          maxRounds: reviewSpec.maxRounds,
          workDir,
          contractFile,
        }),
        workDir,
        route: reviewSpec.route,
        model: reviewSpec.model,
        thinkingEffort: reviewSpec.thinkingEffort,
        // A judge only reads: no verification command, no watchdog budget of its own, no worker contract.
        noContract: true,
        timeoutMs: reviewTimeoutMs,
      }
      const reviewValidation = validateWorkerInput(reviewInput)
      if (reviewValidation) {
        warnings.push(`评审者派单被拒，已降级放行（reviewer dispatch rejected）：${reviewValidation}`)
        break
      }
      const reviewJobId = newJobId()
      if (job && typeof job === 'object') {
        if (!Array.isArray(job.subJobIds)) job.subJobIds = []
        job.subJobIds.push(reviewJobId)
        job.lastEvent = `阶段「${stageName}」异构评审 ${round}/${reviewSpec.maxRounds} 轮（${reviewSpec.route}/${reviewSpec.model}）`
      }
      let reviewReport = null
      try {
        reviewReport = await runWorkerWithFallback(reviewInput, { jobId: reviewJobId, kind: 'single' })
      } catch (err) {
        reviewReport = { ok: false, error: String(err && err.message || err) }
      }
      const verdict = reviewReport && reviewReport.ok !== false
        ? reviewVerdictFromText(reviewReport.final)
        : null
      if (!verdict) {
        warnings.push(reviewReport && reviewReport.ok === false
          ? `评审者执行失败，已降级放行：${reviewReport.error || 'unknown error'}`
          : '评审者输出无法解析为 {"verdict":"PASS"|"REJECT","issues":[...]}，已降级放行')
        break
      }
      review.verdict = verdict.verdict
      review.issues = verdict.issues.slice()
      if (verdict.verdict === 'PASS') break
      if (round >= reviewSpec.maxRounds) {
        exhausted = true
        break
      }
      if (!sessionId) {
        warnings.push('评审 REJECT 但执行者没有 sessionId，无法自动返工（no session to resume）')
        break
      }

      // Rework in the SAME session so the executor keeps the context of what it just wrote.
      const reworkInput = {
        ...baseInput,
        task: buildReworkTask({
          task,
          issues: verdict.issues,
          round: round + 1,
          maxRounds: reviewSpec.maxRounds,
          contractFile,
        }),
        sessionId,
      }
      delete reworkInput.taskFile
      const reworkJobId = newJobId()
      if (job && typeof job === 'object') {
        if (!Array.isArray(job.subJobIds)) job.subJobIds = []
        job.subJobIds.push(reworkJobId)
        job.lastEvent = `阶段「${stageName}」评审返工 ${round + 1}/${reviewSpec.maxRounds}（session ${sessionId}）`
      }
      let reworkReport = null
      try {
        reworkReport = await runWorkerWithFallback(reworkInput, { jobId: reworkJobId, kind: 'single' })
      } catch (err) {
        reworkReport = { ok: false, error: String(err && err.message || err) }
      }
      try { recordDispatchHistory(reworkInput, reworkReport) } catch (err) { reportWarn('runStageReviewLoop.recordReworkHistory', err) }
      current = reworkReport && typeof reworkReport === 'object'
        ? reworkReport
        : { ok: false, error: '评审返工未返回报告', changed: [], toolCalls: 0 }
      // A rework round may touch additional files: keep the union so the pipeline report (and the
      // host's out-of-scope audit) still sees everything the stage wrote across rounds.
      for (const file of Array.isArray(current.changed) ? current.changed : []) {
        if (!changedSeen.has(file)) {
          changedSeen.add(file)
          changedAll.push(file)
        }
      }
      sessionId = current.sessionId || sessionId
      if (current.ok !== true) {
        // Rework (or its re-verification) failed: stop and let the stage fail with a REJECT trail.
        warnings.push(`评审返工执行失败：${current.error || 'unknown error'}`)
        break
      }
    }
    if (exhausted) warnings.push(`评审 ${reviewSpec.maxRounds} 轮后仍未通过（issues 未清空）`)
    const merged = { ...current }
    if (changedAll.length) merged.changed = changedAll
    return attachReview(merged, review, warnings, reviewSpec.maxRounds)
  }

  /** `kind: 'single'` stage -> one worker dispatch through the normal fallback path. */
  async function runPipelineSingleStage({ stage, task, workDir, job, contractFile } = {}) {
    // The read-only shared contract (pipeline-level or stage-level) travels inside the prompt, so it
    // survives failover / resume. Idempotent: a task the runner already annotated is left untouched.
    const effectiveContract = contractFile === undefined || contractFile === null
      ? stage.contractFile
      : contractFile
    const prompt = typeof task === 'string' && task.trim()
      ? applySharedContract(task, effectiveContract, { workDir })
      : task
    const input = {
      role: stage.role || stage.name || stage.id,
      task: prompt,
      taskFile: stage.taskFile,
      workDir,
      sessionId: stage.sessionId,
      route: stage.route,
      model: stage.model,
      thinkingEffort: stage.thinkingEffort,
      contextWindow: typeof stage.contextWindow === 'number' ? stage.contextWindow : undefined,
      dryRun: stage.dryRun,
      noContract: stage.noContract,
      timeoutMs: stage.timeoutMs,
      fallback: stage.fallback,
      autoFallback: stage.autoFallback,
      stallTimeoutMs: toNonNegativeInt(stage.stallTimeoutMs, undefined),
      softDeadlineMs: toNonNegativeInt(stage.softDeadlineMs, undefined),
      graceExtensionMs: toNonNegativeInt(stage.graceExtensionMs, undefined),
      maxToolCalls: toNonNegativeInt(stage.maxToolCalls, undefined),
      verifyCmd: stage.verifyCmd,
      verifyTimeoutMs: toNonNegativeInt(stage.verifyTimeoutMs, undefined),
      autoFixRounds: toNonNegativeInt(stage.autoFixRounds, undefined),
      autoResumeOnTimeout: toNonNegativeInt(stage.autoResumeOnTimeout, undefined),
    }
    const validationError = validateWorkerInput(input)
    if (validationError) return { ok: false, error: validationError, toolCalls: 0, changed: [], durationMs: 0 }
    const subJobId = newJobId()
    if (job && typeof job === 'object') {
      if (!Array.isArray(job.subJobIds)) job.subJobIds = []
      job.subJobIds.push(subJobId)
      job.lastEvent = `阶段「${stage.name}」派单 ${input.route || 'auto'}/${input.model || 'default'}`
    }
    const report = await runWorkerWithFallback(input, { jobId: subJobId, kind: 'single' })
    try { recordDispatchHistory(input, report) } catch (err) { reportWarn('runPipelineSingleStage.recordHistory', err) }
    return runStageReviewLoop({
      stage,
      task: prompt,
      workDir,
      job,
      baseInput: input,
      report,
      contractFile: effectiveContract,
    })
  }

  /**
   * `kind: 'parallel'` stage -> one parallel batch across the stage's tasks.
   *
   * A pipeline-level / stage-level `contractFile` is injected into every branch prompt. A branch
   * whose own `allowPaths` does not cover the contract file additionally gets the explicit
   * "writing to it is out of scope" warning, so a busy subagent cannot quietly rewrite the contract
   * the other branches are supposed to follow.
   */
  async function runPipelineParallelStage({ stage, tasks, workDir, job, contractFile } = {}) {
    const stageWorkDir = workDir
    const effectiveContract = contractFile === undefined || contractFile === null
      ? stage.contractFile
      : contractFile
    const withContract = (prompt, entryWorkDir, allowPaths) => applySharedContract(prompt, effectiveContract, {
      workDir: entryWorkDir,
      forbidEdit: contractIsOutOfScope(allowPaths, effectiveContract, entryWorkDir),
    })
    const rawTasks = (Array.isArray(tasks) ? tasks : []).map((item, index) => {
      const fallbackId = `${stage.id}-${index + 1}`
      if (typeof item === 'string') {
        return {
          id: fallbackId,
          role: fallbackId,
          task: withContract(item, stageWorkDir, stage.allowPaths),
          workDir: stageWorkDir,
        }
      }
      const entry = item && typeof item === 'object' ? item : {}
      const entryWorkDir = entry.workDir || stageWorkDir
      return {
        ...entry,
        task: withContract(entry.task, entryWorkDir, entry.allowPaths !== undefined ? entry.allowPaths : stage.allowPaths),
        id: entry.id || fallbackId,
        role: entry.role || entry.id || fallbackId,
        workDir: entryWorkDir,
      }
    })
    const normalized = normalizeParallelTasks(rawTasks, stageWorkDir)
    if (!normalized.ok) return { ok: false, error: normalized.error, toolCalls: 0, changed: [], durationMs: 0 }

    const summary = await runParallelTasks({
      tasks: normalized.tasks,
      defaultWorkDir: stageWorkDir,
      maxConcurrency: toNonNegativeInt(stage.maxConcurrency, undefined),
      batchJob: job && typeof job === 'object' ? job : undefined,
      isolate: stage.isolate,
      // Best-of-N travels straight from the stage spec: `mode: 'race'` races the branches,
      // `allowPaidInRace` is the stage-level acknowledgement of the extra quota.
      mode: stage.mode,
      allowPaidInRace: stage.allowPaidInRace,
    })

    const changed = []
    const seen = new Set()
    const cancelledIds = new Set(Array.isArray(summary.cancelledLosers) ? summary.cancelledLosers : [])
    let toolCalls = 0
    const lines = []
    for (const result of summary.results || []) {
      if (!result || typeof result !== 'object') continue
      toolCalls += typeof result.toolCalls === 'number' ? result.toolCalls : 0
      for (const file of Array.isArray(result.changed) ? result.changed : []) {
        if (seen.has(file)) continue
        seen.add(file)
        changed.push(file)
      }
      // ⊘ marks a branch the race stopped on purpose, so the digest is not mistaken for a failure.
      const mark = result.ok ? '✓' : (cancelledIds.has(result.id) ? '⊘' : '✗')
      lines.push(`${mark} ${result.id || 'task'}${result.ok ? '' : `：${result.error || '失败'}`}`)
    }

    const report = {
      ok: summary.ok,
      final: pipelineSummaryText(lines.join(' | ')),
      changed,
      toolCalls,
      durationMs: summary.totalDurationMs,
      error: summary.ok
        ? undefined
        : (summary.mode === 'race'
          ? `parallel 阶段竞争模式无胜出分支：${summary.failed}/${summary.total} 个子任务失败`
          : `parallel 阶段 ${summary.failed}/${summary.total} 个子任务失败`),
      results: summary.results,
    }
    if (summary.mode === 'race') {
      report.mode = 'race'
      report.winner = summary.winner || null
      report.cancelledLosers = [...cancelledIds]
    }
    return report
  }

  /** `kind: 'verify'` stage -> verify commands executed in the HOST process (no worker sandbox). */
  async function runPipelineVerifyStage({ stage, workDir } = {}) {
    if (!hasVerifyCommand(stage.verifyCmd)) {
      return {
        ok: false,
        error: 'verify 阶段缺少 verifyCmd（stage.verifyCmd is required for kind=verify）',
        toolCalls: 0,
        changed: [],
        durationMs: 0,
      }
    }
    const verification = await runHostVerification({
      workDir,
      verifyCmd: stage.verifyCmd,
      timeoutMs: toNonNegativeInt(stage.verifyTimeoutMs, VERIFY_DEFAULT_TIMEOUT_MS) || VERIFY_DEFAULT_TIMEOUT_MS,
    })
    const lines = (verification.commands || []).map(
      (command) => `${command.ok ? 'PASS' : 'FAIL'} (exit ${command.exitCode === null ? 'n/a' : command.exitCode}) ${command.cmd}`,
    )
    return {
      ok: verification.ok,
      final: pipelineSummaryText(lines.join(' | ')),
      changed: [],
      toolCalls: 0,
      durationMs: verification.totalDurationMs,
      error: verification.ok ? undefined : '宿主侧验证未通过（host verification failed）',
      verification,
    }
  }


  return {
    clampContextWindowForRoute,
    clampThinkingEffortForRoute,
    buildBudgetOverlay,
    normalizeFallbackInput,
    normalizeParallelTasks,
    validateWorkerInput,
    watchdogOptionsOf,
    hasVerifyCommand,
    toFiniteNumber,
    toNonNegativeInt,
    failureTextOf,
    buildFallbackCandidates,
    orderCandidatesByHealth,
    failoverEligible,
    reportFinalStatus,
    maybeResumeTimeout,
    parseWorkerJsonOutput,
    runParallelTasks,
    runPipelineSingleStage,
    runPipelineParallelStage,
    runPipelineVerifyStage,
    // Exposed for unit tests / callers that need to read a reviewer's verdict the same way.
    reviewVerdictFromText,
    normalizeReviewSpec,
  }
}
