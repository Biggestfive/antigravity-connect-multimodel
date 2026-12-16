// Background multi-stage pipeline engine for MCP worker jobs.
// Chains implementation -> self-check -> independent review stages inside a
// single background job so the main model does not have to poll repeatedly.
// Pure ESM, Node built-ins only (no imports are required).

const STAGE_KINDS = new Set(['single', 'parallel', 'verify'])
const MAX_STAGES = 12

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

/**
 * Validate and normalize a pipeline spec.
 * @param {object} raw
 * @returns {{name: string, defaultWorkDir: string|null, stopOnFailure: boolean, stages: object[]}}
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

    return { ...item, id, name: stageName.trim(), kind, continueOnFailure }
  })

  return { ...raw, name: name.trim(), defaultWorkDir, stopOnFailure, stages }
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

  return {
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
}

/**
 * Execute all stages of a pipeline sequentially.
 *
 * Runner callbacks receive one options object:
 *   { ...stage, stage, task, tasks, workDir, job, context }
 * (`task` is the rendered string for single/verify; `tasks` is the rendered
 * array for parallel). They should return a report shaped like:
 *   { ok, final?, changed?, error?, toolCalls?, durationMs? }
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
  const stages = []
  const changed = []
  const seenChanged = new Set()
  let toolCalls = 0
  let durationMs = 0
  let failedStageId = null
  let cancelled = false
  let anyFailure = false

  // `prev` and `stages` hold the compact values exposed to later templates.
  const context = { prev: null, stages: {} }
  const isJob = job && typeof job === 'object'
  const updateJob = (patch) => { if (isJob) Object.assign(job, patch) }

  updateJob({
    stageIndex: 0,
    stageTotal: stagesTotal,
    currentStageId: null,
    lastEvent: `流水线「${pipeline.name}」开始，共 ${stagesTotal} 个阶段`,
    toolCalls: isJob && typeof job.toolCalls === 'number' ? job.toolCalls : 0,
    stageResults: [],
  })

  for (let i = 0; i < stagesTotal; i += 1) {
    if (typeof isCancelled === 'function' && isCancelled()) {
      cancelled = true
      break
    }

    const stage = pipeline.stages[i]
    const stageNo = i + 1
    updateJob({
      stageIndex: stageNo,
      currentStageId: stage.id,
      lastEvent: `阶段 ${stageNo}/${stagesTotal}「${stage.name}」开始`,
    })

    const args = {
      ...stage,
      stage,
      workDir: stage.workDir === undefined || stage.workDir === null
        ? (pipeline.defaultWorkDir === null ? undefined : pipeline.defaultWorkDir)
        : stage.workDir,
      job,
      context: {
        prev: context.prev ? { ...context.prev } : null,
        stages: { ...context.stages },
      },
    }
    if (stage.kind === 'parallel') {
      args.tasks = stage.tasks.map((task) => (typeof task === 'string'
        ? renderStageTemplate(task, context)
        : { ...task, task: renderStageTemplate(task.task, context) }))
    } else {
      args.task = renderStageTemplate(stage.task, context)
    }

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

    const stageResult = normalizeStageResult(stage, report, stageEndMs - stageStartMs, stageStartMs, stageEndMs)
    stages.push(stageResult)
    toolCalls += stageResult.toolCalls
    durationMs += stageResult.durationMs
    for (const file of stageResult.changed) {
      if (!seenChanged.has(file)) {
        seenChanged.add(file)
        changed.push(file)
      }
    }
    updateJob({
      toolCalls: (isJob && typeof job.toolCalls === 'number' ? job.toolCalls : 0) + stageResult.toolCalls,
      stageResults: stages.slice(),
    })

    const compact = {
      final: stageResult.final,
      changed: stageResult.changed,
      ok: stageResult.ok,
      error: stageResult.error,
    }
    context.prev = compact
    context.stages[stage.id] = compact

    if (!stageResult.ok) {
      anyFailure = true
      updateJob({ lastEvent: `阶段 ${stageNo}/${stagesTotal}「${stage.name}」失败${stageResult.error ? `：${stageResult.error}` : ''}` })
      if (!stage.continueOnFailure && pipeline.stopOnFailure !== false) {
        failedStageId = stage.id
        break
      }
      updateJob({ lastEvent: `阶段 ${stageNo}/${stagesTotal}「${stage.name}」失败，按配置继续执行` })
    } else {
      updateJob({ lastEvent: `阶段 ${stageNo}/${stagesTotal}「${stage.name}」完成` })
    }
  }

  const ok = !cancelled && !anyFailure && failedStageId === null
  updateJob({
    lastEvent: cancelled
      ? `流水线「${pipeline.name}」已取消（已完成 ${stages.length}/${stagesTotal} 个阶段）`
      : (ok ? `流水线「${pipeline.name}」完成` : `流水线「${pipeline.name}」失败`),
  })

  return {
    ok,
    cancelled,
    pipelineName: pipeline.name,
    stagesTotal,
    stagesCompleted: stages.length,
    failedStageId,
    durationMs,
    toolCalls,
    changed,
    stages,
    wallDurationMs: Date.now() - startedMs,
  }
}
