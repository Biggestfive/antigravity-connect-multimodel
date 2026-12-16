// ---------------------------------------------------------------------------
// Worker watchdog — soft deadline, liveness heartbeat, silent-stall breaker and
// tool-call budget for the `dsh` worker bridge (scripts/dsh-worker.mjs).
//
// Node built-ins only: this module imports nothing.
//
// Three failure modes are covered:
//
//   1. Silent stall: `toolCalls === 0` and no progress at all since the start or
//      the last effective progress. This is the "0 toolCalls 卡死" case — waiting
//      for the full hard timeout wastes the whole dispatch budget, so it is
//      killed fast with `reason: 'stall_timeout'` (classifies as
//      `stall_timeout`, i.e. failover eligible).
//   2. Tool-call budget: `maxToolCalls > 0` caps an agent loop that keeps calling
//      tools forever (`reason: 'max_tool_calls'` -> `budget_exceeded`).
//   3. The hard timeout is no longer a blind guillotine: a soft deadline fires
//      first, and while output/progress keeps arriving the hard deadline is
//      pushed back 15s at a time, at most `graceExtensionMs` in total. Only a
//      genuinely quiet run is killed (`reason: 'hard_timeout'` -> `timeout`).
//
// Activity model (all timestamps are `now()` epoch milliseconds):
//
//   lastActivityMs    any `recordActivity()` call: stdout/stderr chunk or event.
//   lastEventAtMs     last call that carried a `lastEvent` label.
//   lastProgressAtMs  last *effective* progress: the tool-call total grew, the
//                     event label changed, or new bytes arrived. Stall detection
//                     measures this, so a chatty-but-idle run is not mistaken for
//                     a dead one.
//
// `recordActivity()` argument semantics:
//   toolCalls        absolute total (never a delta; a lower value is ignored).
//   toolCallsDelta   convenience for "add N tool calls".
//   bytes            bytes received since the previous call (a delta).
//   lastEvent        current event name / phase label.
// ---------------------------------------------------------------------------

/** Defaults; every one of them can be overridden through `options`. */
export const WATCHDOG_DEFAULTS = {
  timeoutMs: 600_000,
  softDeadlineMs: 30_000,
  graceExtensionMs: 60_000,
  stallTimeoutMs: 60_000,
  maxToolCalls: 0,
  pollIntervalMs: 1_000,
}

/** A run counts as "active" for the hard-timeout grace when it produced output in this window. */
export const HARD_TIMEOUT_ACTIVE_WINDOW_MS = 15_000

/** One grace step at a time; the total is capped by `graceExtensionMs`. */
export const GRACE_STEP_MS = 15_000

/** Fraction of `maxToolCalls` at which `state.budgetWarned` flips to true. */
export const BUDGET_WARN_RATIO = 0.8

function nonNegativeInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.floor(n)
}

function safeCall(fn, payload) {
  if (typeof fn !== 'function') return
  try {
    fn(payload)
  } catch {
    // A misbehaving callback must never break the watch loop.
  }
}

/**
 * Create a watchdog for one worker run. Call `start()` before the child process
 * is spawned and `stop()` in a `finally` block.
 *
 * @param {object} [options]
 * @param {number} [options.timeoutMs=600000] hard deadline, `0` disables it
 * @param {number} [options.softDeadlineMs=30000] warning lead time, capped at `timeoutMs / 3`
 * @param {number} [options.graceExtensionMs=60000] total grace granted to an active run, `0` disables
 * @param {number} [options.stallTimeoutMs=60000] silent-stall breaker, `0` disables
 * @param {number} [options.maxToolCalls=0] tool-call budget, `0` disables
 * @param {(info: {remainingMs: number, active: boolean, state: object}) => void} [options.onSoftDeadline]
 * @param {(info: {reason: string, message: string, state: object}) => void} [options.onKill]
 * @param {() => number} [options.now=Date.now] injectable clock (tests)
 * @param {number} [options.pollIntervalMs=1000] watch loop granularity
 * @returns {{
 *   start: () => object,
 *   stop: () => object,
 *   check: () => object,
 *   recordActivity: (info?: {toolCalls?: number, toolCallsDelta?: number, bytes?: number, lastEvent?: string}) => object,
 *   getState: () => object,
 *   options: object,
 * }}
 */
export function createWorkerWatchdog(options = {}) {
  const opts = (options && typeof options === 'object') ? options : {}
  const now = typeof opts.now === 'function' ? opts.now : Date.now

  const timeoutMs = nonNegativeInt(opts.timeoutMs, WATCHDOG_DEFAULTS.timeoutMs)
  const rawSoft = nonNegativeInt(opts.softDeadlineMs, WATCHDOG_DEFAULTS.softDeadlineMs)
  // A soft deadline that ate more than a third of the budget would leave no room
  // to react, so it is clamped (default 30s stays as-is for the 10min default).
  const softDeadlineMs = timeoutMs > 0 ? Math.min(rawSoft, Math.floor(timeoutMs / 3)) : 0
  const graceExtensionMs = nonNegativeInt(opts.graceExtensionMs, WATCHDOG_DEFAULTS.graceExtensionMs)
  const stallTimeoutMs = nonNegativeInt(opts.stallTimeoutMs, WATCHDOG_DEFAULTS.stallTimeoutMs)
  const maxToolCalls = nonNegativeInt(opts.maxToolCalls, WATCHDOG_DEFAULTS.maxToolCalls)
  const pollIntervalMs = Math.max(1, nonNegativeInt(opts.pollIntervalMs, WATCHDOG_DEFAULTS.pollIntervalMs))
  const onSoftDeadline = typeof opts.onSoftDeadline === 'function' ? opts.onSoftDeadline : null
  const onKill = typeof opts.onKill === 'function' ? opts.onKill : null

  let started = false
  let startedAtMs = 0
  let lastActivityMs = 0
  let lastEventAtMs = 0
  let lastProgressAtMs = 0
  let toolCalls = 0
  let bytes = 0
  let lastEvent = ''
  let softDeadlineFired = false
  let graceUsedMs = 0
  /** `null` means "no hard deadline" (`timeoutMs === 0`). */
  let hardDeadlineMs = null
  let budgetWarned = false
  let killed = false
  let killReason = ''
  let timer = null

  function clearTimer() {
    if (timer === null) return
    try { clearInterval(timer) } catch { /* ignore */ }
    timer = null
  }

  function isRecentlyActive(atMs) {
    if (!started) return false
    return (atMs - lastActivityMs) < HARD_TIMEOUT_ACTIVE_WINDOW_MS
  }

  function refreshBudgetFlag() {
    if (maxToolCalls > 0 && toolCalls >= Math.ceil(maxToolCalls * BUDGET_WARN_RATIO)) {
      budgetWarned = true
    }
  }

  function getState() {
    const atMs = now()
    const elapsedMs = started ? Math.max(0, atMs - startedAtMs) : 0
    const idleMs = started ? Math.max(0, atMs - lastActivityMs) : 0
    const active = started ? idleMs < HARD_TIMEOUT_ACTIVE_WINDOW_MS : false
    return {
      started,
      running: started && !killed,
      killed,
      killReason: killReason || null,
      startedAtMs: started ? startedAtMs : null,
      elapsedMs,
      remainingMs: hardDeadlineMs === null ? null : Math.max(0, hardDeadlineMs - atMs),
      hardDeadlineMs,
      softDeadlineMs,
      softDeadlineAtMs: (started && hardDeadlineMs !== null)
        ? startedAtMs + (timeoutMs - softDeadlineMs)
        : null,
      softDeadlineFired,
      graceExtensionMs,
      graceUsedMs,
      timeoutMs,
      stallTimeoutMs,
      maxToolCalls,
      budgetWarned,
      toolCalls,
      bytes,
      lastEvent,
      lastActivityMs: started ? lastActivityMs : null,
      lastEventAtMs: lastEventAtMs || null,
      lastProgressAtMs: started ? lastProgressAtMs : null,
      idleMs,
      active,
    }
  }

  function emitKill(reason, message) {
    if (killed) return
    killed = true
    killReason = reason
    clearTimer()
    safeCall(onKill, { reason, message, state: getState() })
  }

  /**
   * One watch pass: budget -> stall -> soft deadline -> hard timeout (with
   * grace). Exposed as `check()` so callers can enforce immediately instead of
   * waiting for the next poll tick.
   */
  function check() {
    if (!started || killed) return getState()
    const atMs = now()

    // 1. Tool-call budget.
    refreshBudgetFlag()
    if (maxToolCalls > 0 && toolCalls >= maxToolCalls) {
      emitKill(
        'max_tool_calls',
        '工具调用次数达到上限 ' + maxToolCalls + '（maxToolCalls budget exceeded, toolCalls=' + toolCalls + '）',
      )
      return getState()
    }

    // 2. Silent stall: nothing but silence since the start / last progress and no
    //    tool call at all — a dead run, not a slow one.
    if (stallTimeoutMs > 0 && toolCalls === 0 && (atMs - lastProgressAtMs) >= stallTimeoutMs) {
      emitKill(
        'stall_timeout',
        '静默空转：' + stallTimeoutMs + 'ms 内没有任何工具调用或进展，判定 worker 已卡死'
          + '（silent stall: no tool call and no progress since start/last progress）',
      )
      return getState()
    }

    if (hardDeadlineMs === null) return getState()

    // 3. Soft deadline: one warning so the caller can surface "about to time out".
    if (!softDeadlineFired) {
      const softAtMs = startedAtMs + (timeoutMs - softDeadlineMs)
      if (atMs >= softAtMs) {
        softDeadlineFired = true
        safeCall(onSoftDeadline, {
          remainingMs: Math.max(0, hardDeadlineMs - atMs),
          active: isRecentlyActive(atMs),
          state: getState(),
        })
        if (killed) return getState()
      }
    }

    // 4. Hard timeout, with an activity grace so a run that is still producing
    //    output is not guillotined mid-write.
    if (atMs >= hardDeadlineMs) {
      if (isRecentlyActive(atMs) && graceUsedMs < graceExtensionMs) {
        const step = Math.min(GRACE_STEP_MS, graceExtensionMs - graceUsedMs)
        graceUsedMs += step
        hardDeadlineMs += step
        return getState()
      }
      emitKill(
        'hard_timeout',
        '超过硬超时 ' + timeoutMs + 'ms（宽限已用 ' + graceUsedMs + 'ms）且无活跃输出（hard timeout without recent activity）',
      )
    }
    return getState()
  }

  function start() {
    if (started) return getState()
    const atMs = now()
    started = true
    startedAtMs = atMs
    lastActivityMs = atMs
    lastProgressAtMs = atMs
    hardDeadlineMs = timeoutMs > 0 ? atMs + timeoutMs : null
    clearTimer()
    timer = setInterval(check, pollIntervalMs)
    // Never keep the host process alive just for the watchdog.
    if (timer && typeof timer.unref === 'function') timer.unref()
    return getState()
  }

  function stop() {
    // Snapshot before flipping `started` so a caller that reports after the run
    // still gets the elapsed/idle numbers.
    const snapshot = getState()
    clearTimer()
    started = false
    return snapshot
  }

  function recordActivity(info = {}) {
    const atMs = now()
    const payload = (info && typeof info === 'object') ? info : {}
    let progressed = false

    const delta = Number(payload.toolCallsDelta)
    if (Number.isFinite(delta) && delta > 0) {
      toolCalls += Math.floor(delta)
      progressed = true
    }
    const total = Number(payload.toolCalls)
    if (Number.isFinite(total) && total >= 0) {
      const floor = Math.floor(total)
      // Absolute semantics: a regression (e.g. a restarted status file) is ignored
      // rather than rewarded with a progress reset.
      if (floor > toolCalls) {
        toolCalls = floor
        progressed = true
      }
    }

    const bytesDelta = Number(payload.bytes)
    if (Number.isFinite(bytesDelta) && bytesDelta > 0) {
      bytes += Math.floor(bytesDelta)
      progressed = true
    }

    if (payload.lastEvent !== undefined && payload.lastEvent !== null) {
      const label = String(payload.lastEvent)
      if (label !== '' && label !== lastEvent) {
        lastEvent = label
        progressed = true
      }
      if (label !== '') lastEventAtMs = atMs
    }

    lastActivityMs = atMs
    if (progressed) lastProgressAtMs = atMs
    refreshBudgetFlag()
    return getState()
  }

  return { start, stop, check, recordActivity, getState, options: { ...WATCHDOG_DEFAULTS, ...opts } }
}

/**
 * Map a watchdog kill reason onto the dispatcher's failure class.
 *
 *   stall_timeout  -> stall_timeout    (dead-on-arrival run, failover eligible)
 *   max_tool_calls -> budget_exceeded  (agent looped past its budget)
 *   hard_timeout   -> timeout          (plain timeout)
 *
 * Unknown / missing reasons map to `''` so callers can use a plain truthiness
 * check for "a watchdog kill happened".
 *
 * @param {unknown} reason
 * @returns {'stall_timeout'|'budget_exceeded'|'timeout'|''}
 */
export function classifyWatchdogKill(reason) {
  switch (String(reason === undefined || reason === null ? '' : reason).trim()) {
    case 'stall_timeout':
      return 'stall_timeout'
    case 'max_tool_calls':
      return 'budget_exceeded'
    case 'hard_timeout':
      return 'timeout'
    default:
      return ''
  }
}
