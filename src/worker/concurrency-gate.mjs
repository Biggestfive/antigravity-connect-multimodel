// ---------------------------------------------------------------------------
// Process-wide concurrency gate + unified attempt budget.
//
// Node built-ins only: this module imports nothing, so it can run in the host,
// in a worker bridge, or inside a test script without pulling in dependencies.
//
// Two separate problems are solved here:
//
//   1. Global concurrency gate — every dispatch (single / parallel / race /
//      fallback) ultimately spawns a child process. Without a process-wide cap a
//      burst of parallel dispatches can fork dozens of workers and starve the
//      host. `createConcurrencyGate()` is a FIFO semaphore: the first
//      `maxConcurrency` callers hold a slot, the rest wait in arrival order.
//      Waiting is cancellable through an `AbortSignal` (queued waiters are
//      removed and rejected immediately), and the released slot is handed to the
//      next waiter *before* the caller's promise settles, so repeated
//      acquire/release cycles can never leak capacity. `release()` is idempotent:
//      calling it twice only frees one slot (a double release is a bug that must
//      not inflate the limit).
//
//   2. Unified attempt budget — timeout-resume (max 2) and verify auto-fix
//      (max 3) used to be independent caps, so one job could burn 2 + 3 = 5
//      extra worker runs. `createAttemptBudget()` tracks a single total budget
//      (default 4) shared by both loops, with a per-kind breakdown so the
//      report can still say where the attempts went.
//
// The module deliberately keeps state in closures (no module-level mutable
// state except the lazily created shared gate), so tests can build isolated
// instances and never interfere with each other.
// ---------------------------------------------------------------------------

/** Default process-wide concurrency ceiling. */
export const DEFAULT_MAX_CONCURRENCY = 6

/** Smallest accepted concurrency ceiling (a gate of 0 would deadlock). */
export const MIN_MAX_CONCURRENCY = 1

/** Largest accepted concurrency ceiling; beyond this a host is certainly thrashing. */
export const MAX_MAX_CONCURRENCY = 32

/** Environment variable that seeds the shared gate. */
export const CONCURRENCY_ENV_KEY = 'NEON_DSH_MAX_CONCURRENCY'

/** Default shared attempt budget for one dispatch. */
export const DEFAULT_MAX_TOTAL_ATTEMPTS = 4

/** Upper bound for `maxTotalAttempts` so a typo cannot disable the cap. */
export const MAX_MAX_TOTAL_ATTEMPTS = 64

/**
 * Attempt kinds that share one budget. `timeout-resume.mjs` consumes
 * `timeout_resume`, `verifier.mjs` consumes `auto_fix`; the breakdown then shows
 * how the total was spent.
 */
export const ATTEMPT_KINDS = Object.freeze({
  timeoutResume: 'timeout_resume',
  autoFix: 'auto_fix',
})

/** Fallback bucket for `consume()` calls without a usable kind label. */
const UNKNOWN_ATTEMPT_KIND = 'unknown'

/**
 * Clamp a requested concurrency ceiling into `1..32`.
 *
 * @param {unknown} value raw value (string numbers are accepted)
 * @param {number} [fallback=DEFAULT_MAX_CONCURRENCY] used when `value` is not a positive number
 * @returns {number} integer in `1..32`
 */
export function clampMaxConcurrency(value, fallback = DEFAULT_MAX_CONCURRENCY) {
  const n = Number(value)
  if (Number.isFinite(n) && n > 0) {
    return Math.min(MAX_MAX_CONCURRENCY, Math.max(MIN_MAX_CONCURRENCY, Math.floor(n)))
  }
  const f = Number(fallback)
  if (Number.isFinite(f) && f > 0) {
    return Math.min(MAX_MAX_CONCURRENCY, Math.max(MIN_MAX_CONCURRENCY, Math.floor(f)))
  }
  return DEFAULT_MAX_CONCURRENCY
}

/**
 * Clamp a requested total attempt budget into `0..64`. Invalid / missing values
 * fall back to the default (4); an explicit `0` is honoured and means "no extra
 * attempts at all".
 *
 * @param {unknown} value
 * @param {number} [fallback=DEFAULT_MAX_TOTAL_ATTEMPTS]
 * @returns {number}
 */
export function clampMaxTotalAttempts(value, fallback = DEFAULT_MAX_TOTAL_ATTEMPTS) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.min(MAX_MAX_TOTAL_ATTEMPTS, Math.floor(n))
}

function createAbortError(reason) {
  const error = new Error('并发闸门排队已被取消（aborted while waiting for a concurrency slot）')
  error.name = 'AbortError'
  error.code = 'GATE_ABORTED'
  if (reason !== undefined) error.cause = reason
  return error
}

function createClosedError() {
  const error = new Error('并发闸门已关闭（concurrency gate is closed）')
  error.name = 'Error'
  error.code = 'GATE_CLOSED'
  return error
}

/**
 * Create a FIFO concurrency gate.
 *
 * @param {object} [options]
 * @param {number} [options.maxConcurrency=DEFAULT_MAX_CONCURRENCY] 1..32, clamped
 * @returns {{
 *   run: <T>(fn: (release: () => boolean) => T|Promise<T>, options?: {signal?: AbortSignal}) => Promise<T>,
 *   acquire: (options?: {signal?: AbortSignal}) => Promise<() => boolean>,
 *   getStats: () => {active: number, queued: number, maxConcurrency: number},
 *   close: (reason?: unknown) => void,
 *   isClosed: () => boolean,
 *   maxConcurrency: number,
 * }}
 */
export function createConcurrencyGate(options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const maxConcurrency = clampMaxConcurrency(opts.maxConcurrency)

  /** Waiters in arrival order: `{ resolve, reject, signal, onAbort, settled, detached }`. */
  const queue = []
  let active = 0
  let closed = false

  function getStats() {
    return { active, queued: queue.length, maxConcurrency }
  }

  function detach(waiter) {
    if (waiter.detached) return
    waiter.detached = true
    const index = queue.indexOf(waiter)
    if (index !== -1) queue.splice(index, 1)
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort)
    }
  }

  /** Claim one slot and return an idempotent `release()`. */
  function allocate() {
    active += 1
    let released = false
    return function release() {
      // A second release must not free a slot it does not own; the caller gets
      // `false` so a double-release bug is visible instead of silently widening
      // the gate.
      if (released) return false
      released = true
      active = Math.max(0, active - 1)
      drain()
      return true
    }
  }

  function drain() {
    while (!closed && active < maxConcurrency && queue.length > 0) {
      const waiter = queue.shift()
      detach(waiter)
      if (waiter.settled) continue
      waiter.settled = true
      waiter.resolve(allocate())
    }
  }

  /**
   * Acquire one slot. Resolves with the idempotent `release()` function.
   *
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<() => boolean>}
   */
  function acquire(options2 = {}) {
    const o = options2 && typeof options2 === 'object' ? options2 : {}
    const signal = o.signal
    if (closed) return Promise.reject(createClosedError())
    if (signal && signal.aborted) return Promise.reject(createAbortError(signal.reason))
    if (active < maxConcurrency && queue.length === 0) {
      return Promise.resolve(allocate())
    }

    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null, settled: false, detached: false }
      if (signal) {
        waiter.onAbort = () => {
          const queued = queue.includes(waiter)
          detach(waiter)
          // An already-granted waiter keeps its slot: aborting a signal must not
          // push the released slot into a different order, and the caller may
          // already be running work.
          if (!queued || waiter.settled) return
          waiter.settled = true
          reject(createAbortError(signal.reason))
        }
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      queue.push(waiter)
      drain()
    })
  }

  /**
   * Run `fn` while holding a slot. The slot is always released, even when `fn`
   * throws or its promise rejects. `fn` receives the release function as its
   * only argument (calling it early is allowed and idempotent).
   *
   * @template T
   * @param {(release: () => boolean) => T|Promise<T>} fn
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<T>}
   */
  async function run(fn, options2 = {}) {
    if (typeof fn !== 'function') {
      throw new TypeError('concurrency gate run(fn) 需要一个函数（run expects a function）')
    }
    const release = await acquire(options2)
    try {
      return await fn(release)
    } finally {
      release()
    }
  }

  /** Reject every queued waiter; running holders keep their slot until released. */
  function close(reason) {
    if (closed) return
    closed = true
    while (queue.length > 0) {
      const waiter = queue.shift()
      detach(waiter)
      if (waiter.settled) continue
      waiter.settled = true
      if (reason === undefined) {
        waiter.reject(createClosedError())
      } else {
        const error = createClosedError()
        error.cause = reason
        waiter.reject(error)
      }
    }
  }

  return {
    run,
    acquire,
    getStats,
    close,
    isClosed: () => closed,
    maxConcurrency,
  }
}

/** Lazily created shared gate, so `process.env` is read once per process. */
let globalGate = null

function resolveGlobalLimit(explicit) {
  if (explicit === undefined || explicit === null || explicit === '') {
    return clampMaxConcurrency(process.env?.[CONCURRENCY_ENV_KEY], DEFAULT_MAX_CONCURRENCY)
  }
  return clampMaxConcurrency(explicit, DEFAULT_MAX_CONCURRENCY)
}

/**
 * The shared process-wide gate. The ceiling comes from
 * `NEON_DSH_MAX_CONCURRENCY` (default 6, clamped to 1..32) and is read on first
 * use, so the env var must be set before the first dispatch.
 *
 * @returns {ReturnType<typeof createConcurrencyGate>}
 */
export function getGlobalConcurrencyGate() {
  if (!globalGate) globalGate = createConcurrencyGate({ maxConcurrency: resolveGlobalLimit() })
  return globalGate
}

/**
 * Replace the shared gate. Intended for tests and for hosts that re-read the
 * concurrency setting. The previous instance is closed instead of being dropped
 * silently: already running holders finish normally, while waiters still queued
 * on it are rejected with `GATE_CLOSED` rather than hanging forever.
 *
 * @param {unknown} [maxConcurrency] explicit ceiling; omitted => `NEON_DSH_MAX_CONCURRENCY` / default
 * @returns {ReturnType<typeof createConcurrencyGate>} the new shared gate
 */
export function resetGlobalConcurrencyGate(maxConcurrency) {
  if (globalGate) globalGate.close('global concurrency gate reset')
  globalGate = createConcurrencyGate({ maxConcurrency: resolveGlobalLimit(maxConcurrency) })
  return globalGate
}

/** `true` once the shared gate has been created (lets a caller avoid creating it). */
export function hasGlobalConcurrencyGate() {
  return globalGate !== null
}

/**
 * Convenience wrapper: run `fn` under the shared gate.
 *
 * @template T
 * @param {(release: () => boolean) => T|Promise<T>} fn
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<T>}
 */
export function runWithGlobalConcurrencyGate(fn, options) {
  return getGlobalConcurrencyGate().run(fn, options)
}

/**
 * Create the unified attempt budget shared by timeout-resume and auto-fix.
 *
 * `consume(kind)` grants an attempt while the total budget lasts and reports the
 * remaining count plus a per-kind breakdown; once exhausted it keeps returning
 * `allowed: false` without mutating the counters, so a loop can simply stop.
 *
 * @param {object} [options]
 * @param {number} [options.maxTotalAttempts=DEFAULT_MAX_TOTAL_ATTEMPTS] total across all kinds
 * @returns {{
 *   consume: (kind?: string) => {allowed: boolean, kind: string, used: number, remaining: number, maxTotalAttempts: number, breakdown: Record<string, number>},
 *   snapshot: () => {used: number, remaining: number, maxTotalAttempts: number, exhausted: boolean, breakdown: Record<string, number>},
 *   reset: () => void,
 *   maxTotalAttempts: number,
 * }}
 */
export function createAttemptBudget(options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const maxTotalAttempts = clampMaxTotalAttempts(opts.maxTotalAttempts)
  /** kind -> granted count (null prototype: a kind named `constructor` must not explode). */
  let breakdown = Object.create(null)
  let used = 0

  function snapshot() {
    return {
      used,
      remaining: Math.max(0, maxTotalAttempts - used),
      maxTotalAttempts,
      exhausted: used >= maxTotalAttempts,
      breakdown: { ...breakdown },
    }
  }

  function consume(kind) {
    const label = typeof kind === 'string' && kind.trim() ? kind.trim() : UNKNOWN_ATTEMPT_KIND
    const exhausted = used >= maxTotalAttempts
    if (!exhausted) {
      used += 1
      breakdown[label] = (breakdown[label] || 0) + 1
    }
    return {
      allowed: !exhausted,
      kind: label,
      used,
      remaining: Math.max(0, maxTotalAttempts - used),
      maxTotalAttempts,
      breakdown: { ...breakdown },
    }
  }

  function reset() {
    used = 0
    breakdown = Object.create(null)
  }

  return { consume, snapshot, reset, maxTotalAttempts }
}
