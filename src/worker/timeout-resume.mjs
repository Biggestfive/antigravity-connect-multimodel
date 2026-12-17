// ---------------------------------------------------------------------------
// Worker timeout resume — bounded automatic hand-off for hard-timeout runs.
//
// Pure logic, Node built-ins only (this module imports nothing). It can run both
// in the host and in a worker bridge. The module answers one question:
//
//   "The sub-agent wrote most of the code but died on the hard timeout — is it
//    worth resuming the same session to finish the remaining wrap-up?"
//
// Only a *hard* timeout with real progress qualifies. Silent stalls, tool-call
// budget overruns and cancellations are excluded: resuming those would just
// repeat the same failure. Resumes are capped at MAX_AUTO_RESUME_ROUNDS (2) so
// a bad session can never consume an unbounded amount of time.
//
// Round numbering: `shouldAutoResumeTimeout` takes a 0-based index (number of
// resumes already done); user-facing round numbers in prompts, `onResume`
// callbacks and `resumeHistory` are 1-based. `runTimeoutAutoResume` bridges the
// two so a budget of 2 yields exactly two resumes (rounds 1 and 2).
//
// Optional shared attempt budget: pass `attemptBudget` (see
// `createAttemptBudget` in ./concurrency-gate.mjs) to charge every resume to a
// single total that verify auto-fix draws from too. Without it the engine keeps
// its own 0..2 cap, i.e. behaviour is unchanged.
// ---------------------------------------------------------------------------

/** Hard cap for automatic timeout resumes, regardless of the requested value. */
export const MAX_AUTO_RESUME_ROUNDS = 2

/** Maximum number of changed files listed in a resume prompt. */
export const RESUME_PROMPT_FILE_LIMIT = 20

/** Attempt-budget kind consumed by every timeout resume. */
export const TIMEOUT_RESUME_ATTEMPT_KIND = 'timeout_resume'

function toNonNegativeNumber(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return n
}

function sessionIdOf(report) {
  if (!report || typeof report !== 'object') return ''
  return typeof report.sessionId === 'string' ? report.sessionId.trim() : ''
}

function safeCall(fn, payload) {
  if (typeof fn !== 'function') return
  try {
    fn(payload)
  } catch {
    // A misbehaving observer must never break the resume engine.
  }
}

function errorMessage(error) {
  if (error === undefined || error === null) return null
  if (error instanceof Error) return error.message || error.name
  return String(error)
}

/**
 * Charge one resume to the shared budget.
 *
 * Returns `{ tracked, allowed, lease }`: without a usable budget every attempt
 * is allowed (the module's own round cap still applies). A budget that already
 * reported `allowed: false` stops the hand-off loop.
 */
function consumeResumeAttempt(attemptBudget) {
  if (!attemptBudget || typeof attemptBudget.consume !== 'function') {
    return { tracked: false, allowed: true, lease: null }
  }
  const lease = attemptBudget.consume(TIMEOUT_RESUME_ATTEMPT_KIND)
  return { tracked: true, allowed: Boolean(lease && lease.allowed === true), lease }
}

/** A stable identity for a changed entry (file path string or `{path}` object). */
function changeKey(item) {
  if (typeof item === 'string') return `s:${item.trim()}`
  if (item && typeof item === 'object') {
    for (const key of ['path', 'file', 'filename', 'name']) {
      if (typeof item[key] === 'string' && item[key].trim()) return `s:${item[key].trim()}`
    }
    try { return `o:${JSON.stringify(item)}` } catch { return `o:${String(item)}` }
  }
  return `x:${String(item)}`
}

function displayChange(item) {
  if (typeof item === 'string') return item
  if (item && typeof item === 'object') {
    for (const key of ['path', 'file', 'filename', 'name']) {
      if (typeof item[key] === 'string' && item[key].trim()) return item[key].trim()
    }
    try { return JSON.stringify(item) } catch { return String(item) }
  }
  return String(item)
}

function changedArray(report) {
  return report && Array.isArray(report.changed) ? report.changed : []
}

/**
 * Clamp a requested resume budget into `0..2`. Invalid values default to `0`
 * (i.e. the feature is off unless explicitly enabled).
 *
 * @param {unknown} value
 * @returns {0|1|2}
 */
export function clampAutoResumeRounds(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(MAX_AUTO_RESUME_ROUNDS, Math.floor(n))
}

/** Soft failures must never be retried as if they were hard timeouts. */
function isSoftFailure(report) {
  const signals = [report.killReason, report.killClass, report.error]
    .map((value) => (value === undefined || value === null ? '' : String(value)))
    .join(' ')
  return /stall_timeout|budget_exceeded|max_tool_calls/i.test(signals)
}

function isHardTimeout(report) {
  if (report.killed === true) return true
  if (report.killReason === 'hard_timeout') return true
  if (report.killClass === 'timeout') return true
  const error = report.error === undefined || report.error === null ? '' : String(report.error)
  return /timed out|hard_timeout/i.test(error)
}

function hasSubstantialProgress(report) {
  if (report.partialWorkRecovered === true) return true
  if (changedArray(report).length > 0) return true
  return (Number(report.toolCalls) || 0) >= 3
}

/**
 * Decide whether a failed run is worth one more resume attempt.
 *
 * @param {object} [options]
 * @param {object} [options.input] worker input; `input.dryRun` disables resumes
 * @param {object} [options.report] latest worker report
 * @param {number} [options.round=0] 0-based number of resumes already performed
 * @param {number} [options.maxRounds=0] requested budget (clamped to 0..2)
 * @returns {boolean}
 */
export function shouldAutoResumeTimeout({
  input,
  report,
  round = 0,
  maxRounds = 0,
} = {}) {
  const budget = clampAutoResumeRounds(maxRounds)
  const done = toNonNegativeNumber(round, 0)
  if (input && typeof input === 'object' && input.dryRun) return false
  if (budget <= 0 || done >= budget) return false
  if (!report || typeof report !== 'object') return false
  if (report.ok !== false || report.cancelled) return false
  if (!sessionIdOf(report)) return false
  if (isSoftFailure(report)) return false
  if (!isHardTimeout(report)) return false
  return hasSubstantialProgress(report)
}

/**
 * Build the concise Chinese prompt handed to the resumed worker session.
 *
 * @param {object} [options]
 * @param {object} [options.report] the failed report (for `changed` / reason)
 * @param {number} [options.round=1] 1-based display round
 * @param {number} [options.maxRounds=2] effective resume budget
 * @returns {string}
 */
export function buildTimeoutResumePrompt({
  report,
  round = 1,
  maxRounds = MAX_AUTO_RESUME_ROUNDS,
} = {}) {
  const changes = changedArray(report)
  const shown = changes.slice(0, RESUME_PROMPT_FILE_LIMIT)
  const reason = report && typeof report === 'object'
    ? String(report.killReason || report.killClass || 'hard_timeout')
    : 'hard_timeout'

  const lines = [
    `第 ${round}/${maxRounds} 轮超时自动接力：上一轮 worker 因硬超时（${reason}）被终止，但已经完成了部分工作。`,
    '不要重复已完成的代码修改，不要从头重做；直接接手剩余部分，把收尾工作补完。',
    '请做到：',
    '1. 核对下面列出的已修改文件，确认其状态；',
    '2. 只补齐尚未完成的代码并修复遗留问题；',
    "3. 对改动的 JS/TS 文件运行 `node --check` 做语法检查；",
    '4. 用中文简要汇报改了哪些文件、自检结果与仍存在的问题。',
    '',
    `已修改文件（共 ${changes.length} 个${changes.length > RESUME_PROMPT_FILE_LIMIT
      ? `，仅列出前 ${RESUME_PROMPT_FILE_LIMIT} 个` : ''}）：`,
  ]

  if (shown.length === 0) {
    lines.push('（报告未给出明确文件列表，请先自行核对工作区改动。）')
  } else {
    shown.forEach((item, index) => lines.push(`${index + 1}. ${displayChange(item)}`))
  }

  return lines.join('\n')
}

/**
 * Resume a hard-timed-out run for at most `clampAutoResumeRounds(maxRounds)`
 * rounds, merging the reports into a single cumulative result.
 *
 * @param {object} [options]
 * @param {object} [options.input] worker input (`dryRun` disables resumes)
 * @param {object} [options.initialReport] the failed worker report
 * @param {number} [options.maxRounds=0] requested resume budget
 * @param {(request: {sessionId: string, task: string}) => Promise<object|undefined>} [options.resumeWorker]
 * @param {(info: {round: number, maxRounds: number, sessionId: string}) => void} [options.onResume]
 * @param {{consume: (kind?: string) => {allowed?: boolean}}|null} [options.attemptBudget]
 *   optional unified attempt budget shared with verify auto-fix; when it runs
 *   dry the loop stops and `budgetExhausted` becomes `true`
 * @returns {Promise<{report: object, resumeRounds: number, resumeHistory: Array<{round: number, ok: boolean, durationMs: number, toolCalls: number, error: string|null}>, budgetExhausted: boolean}>}
 */
export async function runTimeoutAutoResume({
  input,
  initialReport,
  maxRounds = 0,
  resumeWorker,
  onResume,
  attemptBudget = null,
} = {}) {
  const budget = clampAutoResumeRounds(maxRounds)
  const resumeHistory = []
  const mergedChanged = []
  const seen = new Set()
  let budgetExhausted = false

  const collectChanges = (report) => {
    for (const item of changedArray(report)) {
      const key = changeKey(item)
      if (seen.has(key)) continue
      seen.add(key)
      mergedChanged.push(item)
    }
  }
  collectChanges(initialReport)

  let report = initialReport
  let totalToolCalls = toNonNegativeNumber(initialReport?.toolCalls, 0)
  let totalDurationMs = toNonNegativeNumber(initialReport?.durationMs, 0)

  if (budget > 0 && typeof resumeWorker === 'function') {
    while (resumeHistory.length < budget) {
      const roundIndex = resumeHistory.length
      if (!shouldAutoResumeTimeout({
        input,
        report,
        round: roundIndex,
        maxRounds: budget,
      })) break

      const attempt = consumeResumeAttempt(attemptBudget)
      if (!attempt.allowed) {
        // Total attempt budget (timeout-resume + auto-fix) is spent: stop the
        // hand-off chain instead of the two loops stacking to 2 + 3 runs.
        budgetExhausted = true
        break
      }

      const round = roundIndex + 1
      const sessionId = sessionIdOf(report)
      safeCall(onResume, { round, maxRounds: budget, sessionId })

      const task = buildTimeoutResumePrompt({ report, round, maxRounds: budget })
      const startedAt = Date.now()
      let resumedReport
      try {
        resumedReport = await resumeWorker({ sessionId, task })
      } catch (error) {
        resumeHistory.push({
          round,
          ok: false,
          durationMs: Math.max(0, Date.now() - startedAt),
          toolCalls: 0,
          error: errorMessage(error),
        })
        // A throwing resume worker is broken; do not hammer it again.
        break
      }

      const durationMs = toNonNegativeNumber(resumedReport?.durationMs, Math.max(0, Date.now() - startedAt))
      const toolCalls = toNonNegativeNumber(resumedReport?.toolCalls, 0)
      const ok = Boolean(resumedReport)
        && resumedReport.ok !== false
        && !resumedReport.error

      resumeHistory.push({ round, ok, durationMs, toolCalls, error: errorMessage(resumedReport?.error) })

      if (resumedReport && typeof resumedReport === 'object') collectChanges(resumedReport)
      totalToolCalls += toolCalls
      totalDurationMs += durationMs
      report = {
        ...(report && typeof report === 'object' ? report : {}),
        ...(resumedReport && typeof resumedReport === 'object' ? resumedReport : {}),
        changed: [...mergedChanged],
        toolCalls: totalToolCalls,
        durationMs: totalDurationMs,
      }
    }
  }

  return { report, resumeRounds: resumeHistory.length, resumeHistory, budgetExhausted }
}
