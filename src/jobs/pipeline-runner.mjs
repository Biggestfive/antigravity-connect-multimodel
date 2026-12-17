// Background multi-stage pipeline engine for MCP worker jobs.
// Chains implementation -> self-check -> independent review stages inside a
// single background job so the main model does not have to poll repeatedly.
// Pure ESM, Node built-ins only.

import path from 'node:path'

const STAGE_KINDS = new Set(['single', 'parallel', 'verify'])
// `mode` of a parallel stage: 'partition' (default, every branch owns its own slice) or 'race'
// (Best-of-N: the first branch that succeeds wins and the others are cancelled).
const PARALLEL_MODES = new Set(['partition', 'race'])
// `stage.when`: when a stage participates in the DAG scheduler.
//   always      -> runs no matter how its predecessors ended
//   on_success  -> default: runs only when every predecessor succeeded
//   on_failure  -> runs only when at least one predecessor failed (cleanup / rollback / report)
const STAGE_WHEN_VALUES = new Set(['always', 'on_success', 'on_failure'])
const DEFAULT_STAGE_WHEN = 'on_success'
// Ceiling of the evaluator-optimizer review loop (`stage.reviewBy.maxRounds`).
const REVIEW_MAX_ROUNDS_CAP = 3
const MAX_STAGES = 12

// Marker of the injected read-only shared contract notice. A task that already carries it is never
// wrapped twice, so a rework round (which reuses the same prompt) cannot stack notices.
export const SHARED_CONTRACT_TITLE = '[共享契约 / Shared Contract (Read-Only)]'

function hasOwn(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key)
}

function stringifyScalar(value) {
  if (value === undefined || value === null) return ''
  if (value instanceof Error) return value.message || ''
  if (typeof value === 'object') {
    try { return JSON.stringify(value) } catch { return '' }
  }
  return String(value)
}

function stringifyField(field, value) {
  if (value === undefined || value === null) return ''
  // `changed` is a file list: join with newlines so it can be pasted directly
  // into a follow-up task prompt.
  if (field === 'changed' && Array.isArray(value)) {
    return value.map(stringifyScalar).filter((s) => s !== '').join('\n')
  }
  return stringifyScalar(value)
}

/**
 * Safely substitute stage placeholders in a task template.
 *
 * Supported placeholders:
 *   {{prev.final}} / {{prev.changed}} / {{prev.ok}} / {{prev.error}}
 *   {{stages.<stageId>.final}} / .changed / .ok / .error
 *
 * Unknown fields resolve to an empty string; no exception is ever thrown for
 * missing context. Non-string input is returned unchanged. Replacement is a
 * single pass, so injected `{{...}}` text is never re-evaluated.
 *
 * @param {*} text
 * @param {{prev?: object, stages?: Record<string, object>}} [context]
 * @returns {*} rendered text, or the original value when it is not a string
 */
export function renderStageTemplate(text, context = {}) {
  if (typeof text !== 'string') return text
  if (!text.includes('{{')) return text

  const ctx = context && typeof context === 'object' ? context : {}
  const placeholder = /\{\{\s*(?:prev|stages\.([^{}]+?))\.(final|changed|ok|error)\s*\}\}/g
  return text.replace(placeholder, (match, stageId, field) => {
    let source
    if (stageId === undefined) {
      source = ctx.prev
    } else {
      const id = String(stageId).trim()
      const stages = ctx.stages && typeof ctx.stages === 'object' ? ctx.stages : null
      source = stages && hasOwn(stages, id) ? stages[id] : undefined
    }
    if (!source || typeof source !== 'object') return ''
    if (!hasOwn(source, field)) return ''
    return stringifyField(field, source[field])
  })
}

// ---------- shared contract (contractFile) ----------

/** Normalize a `contractFile` value: null when absent, otherwise a trimmed path. */
function normalizeContractFile(value, label) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} 必须是非空字符串（相对或绝对路径）`)
  }
  return value.trim()
}

function isAbsolutePath(value) {
  return typeof value === 'string' && (path.isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value))
}

/** Absolute contract path when it can be anchored on `workDir`, otherwise the raw value. */
export function resolveContractPath(contractFile, workDir) {
  const raw = typeof contractFile === 'string' ? contractFile.trim() : ''
  if (!raw) return ''
  if (isAbsolutePath(raw) || !workDir || typeof workDir !== 'string' || !workDir.trim()) return raw
  try { return path.resolve(workDir.trim(), raw) } catch { return raw }
}

function normalizePathForCompare(value) {
  return String(value === undefined || value === null ? '' : value)
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
}

/**
 * True when `allowPaths` is declared and the contract file falls outside every writable slice —
 * i.e. the notice must additionally spell out that writing to it is an out-of-scope violation.
 */
export function contractIsOutOfScope(allowPaths, contractFile, workDir) {
  if (!Array.isArray(allowPaths) || allowPaths.length === 0) return false
  const target = normalizePathForCompare(resolveContractPath(contractFile, workDir))
  if (!target) return false
  const anchor = typeof workDir === 'string' && workDir.trim() ? workDir.trim() : '.'
  for (const entry of allowPaths) {
    const raw = normalizePathForCompare(entry)
    if (!raw) continue
    let absolute
    try {
      absolute = normalizePathForCompare(isAbsolutePath(raw) ? raw : path.resolve(anchor, raw))
    } catch {
      absolute = raw
    }
    if (target === absolute) return false
    if (absolute && target.startsWith(`${absolute}/`)) return false
  }
  return true
}

/**
 * Build the read-only contract notice prepended to a dispatch prompt.
 * Returns '' when no contract file is configured.
 */
export function sharedContractNotice(contractFile, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const target = resolveContractPath(contractFile, opts.workDir)
  if (!target) return ''
  const lines = [
    SHARED_CONTRACT_TITLE,
    `契约文件（只读）：${target}`,
    '开始前先读取该文件，并严格遵循其中的接口签名 / 类型 / 命名 / 边界条件；它是本任务的唯一契约来源。',
    '禁止修改、移动或删除该契约文件（只读遵守）；若确实需要变更契约，先在最终报告里说明理由，由主模型裁决。',
  ]
  if (opts.forbidEdit) {
    lines.push('注意：该契约文件不在你的 allowPaths 可写范围内，任何写入都会被判定为越界（out-of-scope violation）。')
  }
  return lines.join('\n')
}

/**
 * Prepend the shared contract notice to a task prompt. Idempotent: a prompt that already carries
 * the notice (a rework round re-uses the rendered task) is returned untouched. A non-string /
 * empty task is returned as-is: the worker reads `taskFile` when no prompt is given, so injecting a
 * notice there would either be ignored (taskFile wins) or shadow the real brief.
 */
export function applySharedContract(task, contractFile, options = {}) {
  if (typeof task !== 'string' || !task.trim()) return task
  const notice = sharedContractNotice(contractFile, options)
  if (!notice) return task
  if (task.includes(SHARED_CONTRACT_TITLE)) return task
  return `${notice}\n\n${task}`
}

// ---------- stage normalization ----------

/** Validate and normalize `stage.dependsOn` (array of stage ids, duplicates dropped). */
function normalizeDependsOn(value, label) {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw new Error(`${label}.dependsOn 必须是阶段 id 字符串数组`)
  const deps = []
  for (const dep of value) {
    if (typeof dep !== 'string' || !dep.trim()) {
      throw new Error(`${label}.dependsOn 必须是非空字符串数组`)
    }
    const id = dep.trim()
    if (!deps.includes(id)) deps.push(id)
  }
  return deps
}

/** Validate and normalize `stage.when`. */
function normalizeStageWhen(value, label) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${label}.when 必须是 'always' | 'on_success' | 'on_failure'`)
  const when = value.trim().toLowerCase()
  if (!STAGE_WHEN_VALUES.has(when)) {
    throw new Error(`${label}.when 必须是 always | on_success | on_failure，实际：${String(value)}`)
  }
  return when
}

/** Validate and normalize `stage.reviewBy` (heterogeneous evaluator-optimizer reviewer). */
function normalizeReviewBy(value, label, kind) {
  if (value === undefined || value === null) return undefined
  if (kind !== 'single') throw new Error(`${label}.reviewBy 仅支持 kind='single' 阶段`)
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label}.reviewBy 必须是对象 { route, model, thinkingEffort?, maxRounds? }`)
  }
  const route = typeof value.route === 'string' ? value.route.trim() : ''
  if (!route) throw new Error(`${label}.reviewBy.route 必须是非空字符串（通道 route id 或 auto）`)
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (!model) throw new Error(`${label}.reviewBy.model 必须是非空字符串（评审模型 id）`)
  const review = { route, model }
  if (value.thinkingEffort !== undefined && value.thinkingEffort !== null) {
    if (typeof value.thinkingEffort !== 'string') {
      throw new Error(`${label}.reviewBy.thinkingEffort 必须是字符串`)
    }
    const effort = value.thinkingEffort.trim()
    if (effort) review.thinkingEffort = effort
  }
  let rounds = 1
  if (value.maxRounds !== undefined && value.maxRounds !== null && value.maxRounds !== '') {
    const parsed = Number(value.maxRounds)
    if (!Number.isFinite(parsed)) {
      throw new Error(`${label}.reviewBy.maxRounds 必须是正整数（默认 1，上限 ${REVIEW_MAX_ROUNDS_CAP}）`)
    }
    rounds = Math.max(1, Math.min(REVIEW_MAX_ROUNDS_CAP, Math.trunc(parsed)))
  }
  review.maxRounds = rounds
  return review
}

/**
 * Reject a dependency graph that references an unknown stage or contains a cycle.
 * Iterative-safe (<= MAX_STAGES nodes), clear message either way.
 */
function validateStageGraph(stages, depsOf) {
  const byId = new Map(stages.map((stage) => [stage.id, stage]))
  for (const stage of stages) {
    for (const dep of depsOf(stage)) {
      if (dep === stage.id) {
        throw new Error(`阶段「${stage.id}」的 dependsOn 不能引用自身（会形成依赖环）`)
      }
      if (!byId.has(dep)) {
        throw new Error(`阶段「${stage.id}」的 dependsOn 引用了不存在的阶段：${dep}`)
      }
    }
  }
  const marks = new Map()
  const stack = []
  const visit = (stage) => {
    const mark = marks.get(stage.id)
    if (mark === 2) return
    if (mark === 1) {
      throw new Error(`pipeline 阶段依赖存在环（cycle detected）：${[...stack, stage.id].join(' -> ')}`)
    }
    marks.set(stage.id, 1)
    stack.push(stage.id)
    for (const dep of depsOf(stage)) visit(byId.get(dep))
    stack.pop()
    marks.set(stage.id, 2)
  }
  for (const stage of stages) visit(stage)
}

/**
 * Validate and normalize a pipeline spec.
 *
 * Optional per-stage knobs handled here:
 *   - `mode: 'partition' | 'race'` + `allowPaidInRace` (kind='parallel'): forwarded verbatim to
 *     `runParallelTasks` via `args.stage`, so a stage can opt into Best-of-N.
 *   - `dependsOn: string[]`: DAG edges. Referencing an unknown stage or building a cycle throws a
 *     clear error; a stage without `dependsOn` keeps the authored order (it waits for the previous
 *     stage), while `dependsOn: []` opts out and lets every such stage start in the first wave.
 *   - `when: 'always' | 'on_success' | 'on_failure'` (default `on_success`): conditional execution.
 *   - `reviewBy: { route, model, thinkingEffort?, maxRounds? }` (kind='single'): heterogeneous
 *     evaluator-optimizer review loop executed by the dispatcher after a passing run.
 *   - `contractFile` (pipeline level or stage level): read-only shared contract injected into the
 *     dispatch prompt.
 *
 * @param {object} raw
 * @returns {{name: string, defaultWorkDir: string|null, stopOnFailure: boolean, contractFile: string|null, stages: object[]}}
 */
export function normalizePipelineSpec(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('pipeline spec 必须是对象')
  }

  const rawStages = raw.stages
  if (!Array.isArray(rawStages) || rawStages.length === 0) {
    throw new Error('pipeline spec.stages 必须是非空数组')
  }
  if (rawStages.length > MAX_STAGES) {
    throw new Error(`pipeline spec.stages 最多 ${MAX_STAGES} 个阶段，实际 ${rawStages.length} 个`)
  }

  const name = raw.name === undefined ? 'pipeline' : raw.name
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('pipeline spec.name 必须是非空字符串')
  }

  const defaultWorkDir = raw.defaultWorkDir === undefined ? null : raw.defaultWorkDir
  if (defaultWorkDir !== null && typeof defaultWorkDir !== 'string') {
    throw new Error('pipeline spec.defaultWorkDir 必须是字符串')
  }

  const stopOnFailure = raw.stopOnFailure === undefined ? true : raw.stopOnFailure
  if (typeof stopOnFailure !== 'boolean') {
    throw new Error('pipeline spec.stopOnFailure 必须是布尔值')
  }

  const contractFile = normalizeContractFile(raw.contractFile, 'pipeline spec.contractFile')

  const seenIds = new Set()
  const stages = rawStages.map((item, index) => {
    const label = `stages[${index}]`
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${label} 必须是对象`)
    }

    let id = item.id === undefined || item.id === null || item.id === ''
      ? `stage-${index + 1}`
      : item.id
    if (typeof id === 'number' && Number.isFinite(id)) id = String(id)
    if (typeof id !== 'string' || !id.trim()) {
      throw new Error(`${label}.id 必须是非空字符串`)
    }
    id = id.trim()
    if (seenIds.has(id)) throw new Error(`${label}.id 重复：${id}`)
    seenIds.add(id)

    const stageName = item.name === undefined ? id : item.name
    if (typeof stageName !== 'string' || !stageName.trim()) {
      throw new Error(`${label}.name 必须是非空字符串`)
    }

    const kind = item.kind === undefined ? 'single' : item.kind
    if (!STAGE_KINDS.has(kind)) {
      throw new Error(`${label}.kind 必须是 single | parallel | verify，实际：${String(kind)}`)
    }

    const continueOnFailure = item.continueOnFailure === undefined ? false : item.continueOnFailure
    if (typeof continueOnFailure !== 'boolean') {
      throw new Error(`${label}.continueOnFailure 必须是布尔值`)
    }

    if (kind === 'single' && (typeof item.task !== 'string' || !item.task.trim())) {
      throw new Error(`${label}.task 必须是非空字符串（kind=single）`)
    }
    if (kind === 'verify' && item.task !== undefined && typeof item.task !== 'string') {
      throw new Error(`${label}.task 必须是字符串（kind=verify）`)
    }
    if (kind === 'parallel') {
      if (!Array.isArray(item.tasks) || item.tasks.length === 0) {
        throw new Error(`${label}.tasks 必须是非空数组（kind=parallel）`)
      }
      item.tasks.forEach((sub, subIndex) => {
        const subLabel = `${label}.tasks[${subIndex}]`
        if (typeof sub === 'string') {
          if (!sub.trim()) throw new Error(`${subLabel} 不能为空字符串`)
        } else if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
          if (typeof sub.task !== 'string' || !sub.task.trim()) {
            throw new Error(`${subLabel}.task 必须是非空字符串`)
          }
        } else {
          throw new Error(`${subLabel} 必须是字符串或含 task 字段的对象`)
        }
      })
    }

    // Parallel stage scheduling knobs. Both are optional; when present they are forwarded verbatim
    // to `runParallelTasks` (via `args.stage`), so a stage can opt into Best-of-N with `mode: 'race'`.
    let mode
    let allowPaidInRace
    if (kind === 'parallel') {
      if (item.mode !== undefined && item.mode !== null) {
        if (typeof item.mode !== 'string') {
          throw new Error(`${label}.mode 必须是 'partition' | 'race'`)
        }
        mode = item.mode.trim().toLowerCase()
        if (!PARALLEL_MODES.has(mode)) {
          throw new Error(`${label}.mode 必须是 partition | race，实际：${String(item.mode)}`)
        }
      }
      if (item.allowPaidInRace !== undefined) {
        if (typeof item.allowPaidInRace !== 'boolean') {
          throw new Error(`${label}.allowPaidInRace 必须是布尔值`)
        }
        allowPaidInRace = item.allowPaidInRace
      }
    }

    const dependsOn = normalizeDependsOn(item.dependsOn, label)
    const when = normalizeStageWhen(item.when, label)
    const reviewBy = normalizeReviewBy(item.reviewBy, label, kind)
    const stageContractFile = normalizeContractFile(item.contractFile, `${label}.contractFile`)

    const stage = { ...item, id, name: stageName.trim(), kind, continueOnFailure }
    if (mode !== undefined) stage.mode = mode
    if (allowPaidInRace !== undefined) stage.allowPaidInRace = allowPaidInRace
    if (dependsOn !== undefined) stage.dependsOn = dependsOn
    if (when !== undefined) stage.when = when
    if (reviewBy !== undefined) stage.reviewBy = reviewBy
    else delete stage.reviewBy
    if (stageContractFile !== null) stage.contractFile = stageContractFile
    else delete stage.contractFile
    return stage
  })

  // Explicit edges must exist and must not form a cycle. A stage without `dependsOn` keeps the
  // authored order (implicit edge to the previous stage), so it participates in cycle detection too.
  const indexById = new Map(stages.map((stage, index) => [stage.id, index]))
  const effectiveDeps = (stage) => {
    if (stage.dependsOn !== undefined) return stage.dependsOn
    const index = indexById.get(stage.id)
    return index > 0 ? [stages[index - 1].id] : []
  }
  validateStageGraph(stages, effectiveDeps)

  return { ...raw, name: name.trim(), defaultWorkDir, stopOnFailure, contractFile, stages }
}

function normalizeChanged(value) {
  if (Array.isArray(value)) {
    return value.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
  }
  if (typeof value === 'string') {
    return value.split(/[\n,]+/).map((v) => v.trim()).filter(Boolean)
  }
  return []
}

function pickString(report, keys) {
  for (const key of keys) {
    const value = report[key]
    if (typeof value === 'string') return value
    if (value instanceof Error) return value.message || ''
  }
  return ''
}

function normalizeStageResult(stage, report, elapsedMs, startedAtMs, finishedAtMs) {
  const r = report && typeof report === 'object' ? report : {}
  const ok = r.ok !== false
  const final = pickString(r, ['final', 'finalText', 'output'])
  const changed = normalizeChanged(r.changed)
  let error = pickString(r, ['error', 'errorMessage'])
  if (!ok && !error) error = '阶段执行失败'

  const toolCalls = Number.isFinite(Number(r.toolCalls)) && r.toolCalls !== null && r.toolCalls !== ''
    ? Number(r.toolCalls)
    : 0
  const durationMs = typeof r.durationMs === 'number' && Number.isFinite(r.durationMs)
    ? r.durationMs
    : elapsedMs

  const result = {
    id: stage.id,
    name: stage.name,
    kind: stage.kind,
    ok,
    final,
    changed,
    error,
    toolCalls,
    durationMs,
    startedAtMs,
    finishedAtMs,
    report: report === undefined ? null : report,
  }
  // Evaluator-optimizer verdict (stage.reviewBy) is surfaced at the stage level as well, so a
  // caller can read `stages[i].review` without digging into the nested report.
  if (r.review && typeof r.review === 'object' && !Array.isArray(r.review)) result.review = r.review
  return result
}

/** Result of a stage the DAG scheduler skipped through `when` / a skipped predecessor. */
function makeSkippedStageResult(stage, reason) {
  const now = Date.now()
  return {
    id: stage.id,
    name: stage.name,
    kind: stage.kind,
    ok: false,
    skipped: true,
    final: '',
    changed: [],
    error: `跳过：${reason}`,
    toolCalls: 0,
    durationMs: 0,
    startedAtMs: now,
    finishedAtMs: now,
    report: null,
  }
}

/**
 * Execute all stages of a pipeline.
 *
 * Runner callbacks receive one options object:
 *   { ...stage, stage, task, tasks, workDir, contractFile, job, context }
 * (`task` is the rendered string for single/verify; `tasks` is the rendered
 * array for parallel). They should return a report shaped like:
 *   { ok, final?, changed?, error?, toolCalls?, durationMs?, review? }
 *
 * Scheduling:
 *   - No stage declares `dependsOn` -> the original linear order, byte-identical behaviour.
 *   - Otherwise -> DAG mode: stages whose effective dependencies all finished run concurrently as
 *     one wave (`Promise.all`), then the next wave starts. `when` decides whether a stage runs.
 *
 * @param {object} options
 * @returns {Promise<object>} pipeline summary
 */
export async function runPipeline({
  spec,
  job = null,
  runSingle,
  runParallel,
  runVerify,
  isCancelled,
} = {}) {
  const pipeline = normalizePipelineSpec(spec)
  const startedMs = Date.now()
  const stagesTotal = pipeline.stages.length
  const isJob = job && typeof job === 'object'
  const updateJob = (patch) => { if (isJob) Object.assign(job, patch) }
  const cancelledNow = () => typeof isCancelled === 'function' && isCancelled()

  // `prev` and `stages` hold the compact values exposed to later templates.
  const state = {
    stages: [],
    changed: [],
    seenChanged: new Set(),
    toolCalls: 0,
    durationMs: 0,
    failedStageId: null,
    cancelled: false,
    anyFailure: false,
    skippedCount: 0,
    context: { prev: null, stages: {} },
    resultById: new Map(),
    compactById: new Map(),
  }

  updateJob({
    stageIndex: 0,
    stageTotal: stagesTotal,
    currentStageId: null,
    lastEvent: `流水线「${pipeline.name}」开始，共 ${stagesTotal} 个阶段`,
    toolCalls: isJob && typeof job.toolCalls === 'number' ? job.toolCalls : 0,
    stageResults: [],
  })

  const dagMode = pipeline.stages.some((stage) => stage.dependsOn !== undefined)

  function workDirOf(stage) {
    return stage.workDir === undefined || stage.workDir === null
      ? (pipeline.defaultWorkDir === null ? undefined : pipeline.defaultWorkDir)
      : stage.workDir
  }

  function contractOf(stage) {
    return stage.contractFile === undefined || stage.contractFile === null
      ? pipeline.contractFile
      : stage.contractFile
  }

  function buildStageArgs(stage, prev) {
    const workDir = workDirOf(stage)
    const contractFile = contractOf(stage)
    const context = {
      prev: prev ? { ...prev } : null,
      stages: { ...state.context.stages },
    }
    const args = { ...stage, stage, workDir, contractFile, job, context }
    if (stage.kind === 'parallel') {
      args.tasks = stage.tasks.map((task) => {
        if (typeof task === 'string') {
          return applySharedContract(renderStageTemplate(task, context), contractFile, {
            workDir,
            forbidEdit: contractIsOutOfScope(stage.allowPaths, contractFile, workDir),
          })
        }
        const entry = { ...task, task: renderStageTemplate(task.task, context) }
        const entryDir = entry.workDir || workDir
        entry.task = applySharedContract(entry.task, contractFile, {
          workDir: entryDir,
          forbidEdit: contractIsOutOfScope(entry.allowPaths, contractFile, entryDir),
        })
        return entry
      })
    } else {
      args.task = applySharedContract(renderStageTemplate(stage.task, context), contractFile, {
        workDir,
        forbidEdit: contractIsOutOfScope(stage.allowPaths, contractFile, workDir),
      })
    }
    return args
  }

  async function executeStage(stage, prev) {
    const args = buildStageArgs(stage, prev)
    const stageStartMs = Date.now()
    let report = null
    try {
      if (stage.kind === 'single') {
        if (typeof runSingle !== 'function') throw new Error('未提供 runSingle 回调')
        report = await runSingle(args)
      } else if (stage.kind === 'parallel') {
        if (typeof runParallel !== 'function') throw new Error('未提供 runParallel 回调')
        report = await runParallel(args)
      } else {
        if (typeof runVerify !== 'function') throw new Error('未提供 runVerify 回调')
        report = await runVerify(args)
      }
    } catch (err) {
      report = { ok: false, error: err && err.message ? err.message : String(err) }
    }
    const stageEndMs = Date.now()
    return normalizeStageResult(stage, report, stageEndMs - stageStartMs, stageStartMs, stageEndMs)
  }

  /** Register a finished (or skipped) stage into the summary and the template context. */
  function remember(stage, stageResult) {
    state.stages.push(stageResult)
    state.toolCalls += stageResult.toolCalls
    state.durationMs += stageResult.durationMs
    for (const file of stageResult.changed) {
      if (!state.seenChanged.has(file)) {
        state.seenChanged.add(file)
        state.changed.push(file)
      }
    }
    const compact = {
      final: stageResult.final,
      changed: stageResult.changed,
      ok: stageResult.ok,
      error: stageResult.error,
    }
    state.compactById.set(stage.id, compact)
    state.resultById.set(stage.id, stageResult)
    state.context.prev = compact
    state.context.stages[stage.id] = compact
    updateJob({
      toolCalls: (isJob && typeof job.toolCalls === 'number' ? job.toolCalls : 0) + stageResult.toolCalls,
      stageResults: state.stages.slice(),
    })
    return compact
  }

  // ---------- linear scheduling (unchanged behaviour) ----------

  async function runLinearStages() {
    for (let i = 0; i < stagesTotal; i += 1) {
      if (cancelledNow()) {
        state.cancelled = true
        break
      }

      const stage = pipeline.stages[i]
      const stageNo = i + 1
      updateJob({
        stageIndex: stageNo,
        currentStageId: stage.id,
        lastEvent: `阶段 ${stageNo}/${stagesTotal}「${stage.name}」开始`,
      })

      const stageResult = await executeStage(stage, state.context.prev)
      remember(stage, stageResult)

      if (!stageResult.ok) {
        state.anyFailure = true
        updateJob({ lastEvent: `阶段 ${stageNo}/${stagesTotal}「${stage.name}」失败${stageResult.error ? `：${stageResult.error}` : ''}` })
        if (!stage.continueOnFailure && pipeline.stopOnFailure !== false) {
          state.failedStageId = stage.id
          break
        }
        updateJob({ lastEvent: `阶段 ${stageNo}/${stagesTotal}「${stage.name}」失败，按配置继续执行` })
      } else {
        updateJob({ lastEvent: `阶段 ${stageNo}/${stagesTotal}「${stage.name}」完成` })
      }
    }
  }

  // ---------- DAG scheduling (dependsOn / when) ----------

  function gateStage(stage, depIds) {
    const when = stage.when || DEFAULT_STAGE_WHEN
    if (when === 'always') return { run: true }
    const depResults = depIds.map((dep) => state.resultById.get(dep)).filter(Boolean)
    if (depResults.some((result) => result.skipped === true)) {
      return { run: false, reason: '前驱阶段被跳过' }
    }
    const failedDeps = depResults.filter((result) => result.ok === false)
    if (when === 'on_failure') {
      return failedDeps.length
        ? { run: true }
        : { run: false, reason: '前驱阶段全部成功（when=on_failure 只在失败后执行）' }
    }
    return failedDeps.length
      ? { run: false, reason: `前驱阶段「${failedDeps[0].id}」失败（when=on_success）` }
      : { run: true }
  }

  async function runDagStages() {
    const indexById = new Map(pipeline.stages.map((stage, index) => [stage.id, index]))
    // A stage without `dependsOn` keeps the authored order (it waits for the previous stage), so a
    // mixed spec never loses its ordering. `dependsOn: []` is the explicit "no dependency" opt-out
    // that lets sibling stages start in the same first wave.
    const depsOf = (stage) => {
      if (stage.dependsOn !== undefined) return stage.dependsOn
      const index = indexById.get(stage.id)
      return index > 0 ? [pipeline.stages[index - 1].id] : []
    }
    const pending = new Set(pipeline.stages.map((stage) => stage.id))
    let stageNo = 0

    while (pending.size) {
      if (cancelledNow()) {
        state.cancelled = true
        break
      }

      const ready = []
      for (const stage of pipeline.stages) {
        if (!pending.has(stage.id)) continue
        if (depsOf(stage).every((dep) => state.resultById.has(dep))) ready.push(stage)
      }
      // Unreachable for a validated graph; fail loudly instead of spinning forever.
      if (!ready.length) throw new Error('pipeline 依赖图无法推进（存在依赖环或缺失引用）')

      const runnable = []
      for (const stage of ready) {
        pending.delete(stage.id)
        const gate = gateStage(stage, depsOf(stage))
        if (gate.run) {
          runnable.push(stage)
          continue
        }
        stageNo += 1
        state.skippedCount += 1
        remember(stage, makeSkippedStageResult(stage, gate.reason))
        updateJob({ lastEvent: `阶段 ${stageNo}/${stagesTotal}「${stage.name}」跳过：${gate.reason}` })
      }
      if (!runnable.length) continue

      // One wave: every ready stage runs concurrently; the next wave starts after all of them end.
      await Promise.all(runnable.map(async (stage) => {
        stageNo += 1
        const stageIndex = stageNo
        const depIds = depsOf(stage)
        const prev = depIds.length ? state.compactById.get(depIds[depIds.length - 1]) || null : null
        updateJob({
          stageIndex,
          currentStageId: stage.id,
          lastEvent: `阶段 ${stageIndex}/${stagesTotal}「${stage.name}」开始`,
        })
        const stageResult = await executeStage(stage, prev)
        remember(stage, stageResult)
        if (!stageResult.ok) {
          state.anyFailure = true
          if (state.failedStageId === null) state.failedStageId = stage.id
          updateJob({ lastEvent: `阶段「${stage.name}」失败${stageResult.error ? `：${stageResult.error}` : ''}` })
        } else {
          updateJob({ lastEvent: `阶段「${stage.name}」完成（${state.stages.length}/${stagesTotal}）` })
        }
      }))
    }

    // Report in spec order so a caller can map `stages` back onto the authored graph
    // deterministically; `job.stageResults` (written live) keeps the completion order.
    state.stages.sort((a, b) => indexById.get(a.id) - indexById.get(b.id))
  }

  try {
    if (dagMode) await runDagStages()
    else await runLinearStages()
  } catch (err) {
    // A validated graph cannot stall; convert any unexpected scheduler error into a pipeline
    // failure instead of throwing out of the background job wrapper.
    state.anyFailure = true
    updateJob({ lastEvent: `流水线「${pipeline.name}」调度失败：${err && err.message ? err.message : err}` })
  }

  const ok = !state.cancelled && !state.anyFailure && state.failedStageId === null
  updateJob({
    lastEvent: state.cancelled
      ? `流水线「${pipeline.name}」已取消（已完成 ${state.stages.length}/${stagesTotal} 个阶段）`
      : (ok ? `流水线「${pipeline.name}」完成` : `流水线「${pipeline.name}」失败`),
  })

  const summary = {
    ok,
    cancelled: state.cancelled,
    pipelineName: pipeline.name,
    stagesTotal,
    stagesCompleted: state.stages.length,
    failedStageId: state.failedStageId,
    durationMs: state.durationMs,
    toolCalls: state.toolCalls,
    changed: state.changed,
    stages: state.stages,
    wallDurationMs: Date.now() - startedMs,
  }
  // Additive keys only in DAG mode, so a linear run keeps its exact summary shape.
  if (dagMode) {
    summary.dag = true
    summary.stagesSkipped = state.skippedCount
  }
  return summary
}
