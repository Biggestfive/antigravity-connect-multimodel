// Quota sampling, snapshot caching and usage aggregation helpers.
//
// No external dependencies: Node built-ins plus `src/state/json-store.mjs` only.
//
// Three concerns live here:
//   1. pure value helpers   -> firstNumber / quotaDeltaOf / extractRouteQuotaNumber / buildUsageStats
//   2. the cheap probe      -> createQuotaSampler(), a single route's comparable balance
//   3. the full sweep       -> createQuotaSnapshotService(), a TTL'd + disk-backed cache around a
//      whole multi-channel quota probe, with single-flight de-duplication so N concurrent
//      dispatches that all notice "the quota looks stale" cannot fan out into N upstream sweeps
//      (each sweep hits 5-6 provider endpoints: that burst is what trips upstream rate limits).

import fs from 'node:fs'
import path from 'node:path'

import { readJsonSafe, writeJsonAtomic } from '../state/json-store.mjs'

const DEFAULT_QUOTA_SAMPLE_TIMEOUT_MS = 5000

/** How long a persisted quota snapshot stays trustworthy across a process restart. */
export const DEFAULT_QUOTA_SNAPSHOT_TTL_MS = 15000

export function firstNumber(...values) {
  for (const value of values) {
    const number = typeof value === 'string' ? Number(value) : value
    if (typeof number === 'number' && Number.isFinite(number)) return number
  }
  return null
}

export function quotaDeltaOf(before, after, options = {}) {
  const start = firstNumber(before)
  const end = firstNumber(after)
  if (start === null || end === null) return null
  // A pool can grow between samples (recharge, new accounts, account rotation).
  // Such jumps are not consumption and must not create negative quota spend.
  if (end > start && !options?.allowNegative) return 0
  return Number((start - end).toFixed(4))
}

function doubaoRemainingAmount(q) {
  if (!q || !q.ok) return null
  const direct = firstNumber(q.remaining)
  if (direct !== null) return Number(direct.toFixed(4))
  const windows = Array.isArray(q.windows) ? q.windows : []
  let sum = 0
  let counted = 0
  for (const window of windows) {
    if (!window || typeof window !== 'object') continue
    const remaining = firstNumber(window.remaining)
    if (remaining !== null) {
      sum += Math.max(0, remaining)
      counted += 1
      continue
    }
    const total = firstNumber(window.totalAmount)
    const used = firstNumber(window.usedAmount)
    const usedPercent = firstNumber(window.usedPercent)
    if (total !== null && used !== null) {
      sum += Math.max(0, total - used)
      counted += 1
    } else if (total !== null && usedPercent !== null) {
      sum += Math.max(0, total * (1 - usedPercent / 100))
      counted += 1
    }
  }
  return counted ? firstNumber(Number(sum.toFixed(4))) : null
}

function apikeyCnyBalance(q) {
  if (!q || !q.ok) return null
  const list = Array.isArray(q.balances) ? q.balances : []
  const cny = list.find((balance) =>
    String((balance && balance.currency) || '').toUpperCase() === 'CNY') || list[0]
  if (!cny) return null
  return firstNumber(cny.total_balance, cny.totalBalance, cny.topped_up_balance, cny.granted_balance)
}

// Extract one comparable pool-wide balance from a channel's quota response.
export function extractRouteQuotaNumber(route, quotaResult) {
  const key = String(route || '').trim().toLowerCase()
  if (!quotaResult || !quotaResult.ok) return null
  if (key === 'workbuddy') return firstNumber(quotaResult.totalCredits)
  if (key === 'qwenwork') return firstNumber(quotaResult.totalRemaining, quotaResult.remaining)
  if (key === 'trae') return firstNumber(quotaResult.totalBalance)
  if (key === 'doubao') return doubaoRemainingAmount(quotaResult)
  if (key === 'apikey') return apikeyCnyBalance(quotaResult)
  return null
}

function localDateKey(value) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const pad = (number) => String(number).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// Preserve the original per-route shape and add per-model metrics. Success rate
// is a percentage from 0 to 100, rounded to four decimal places.
export function buildUsageStats(history, nowMs = Date.now()) {
  const stats = {}
  const today = localDateKey(new Date(nowMs))
  for (const entry of Array.isArray(history) ? history : []) {
    if (!entry || typeof entry !== 'object') continue
    const route = String(entry.route || 'auto')
    if (!stats[route]) {
      stats[route] = {
        route,
        runs: 0,
        succeeded: 0,
        totalDurationMs: 0,
        totalQuotaSpent: 0,
        todayRuns: 0,
        todayQuotaSpent: 0,
        lastRunAt: null,
        byModel: {},
      }
    }
    const routeStats = stats[route]
    const model = String(entry.model || 'unknown')
    if (!routeStats.byModel[model]) {
      routeStats.byModel[model] = {
        runs: 0,
        succeeded: 0,
        totalDurationMs: 0,
        totalQuotaSpent: 0,
      }
    }
    const modelStats = routeStats.byModel[model]
    routeStats.runs += 1
    modelStats.runs += 1
    if (entry.ok) {
      routeStats.succeeded += 1
      modelStats.succeeded += 1
    }
    if (typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs)) {
      routeStats.totalDurationMs += entry.durationMs
      modelStats.totalDurationMs += entry.durationMs
    }
    const spent = typeof entry.quotaDelta === 'number' && Number.isFinite(entry.quotaDelta)
      ? entry.quotaDelta
      : 0
    routeStats.totalQuotaSpent += spent
    modelStats.totalQuotaSpent += spent
    if (entry.at && (!routeStats.lastRunAt || String(entry.at) > routeStats.lastRunAt)) {
      routeStats.lastRunAt = String(entry.at)
    }
    if (entry.at && localDateKey(entry.at) === today) {
      routeStats.todayRuns += 1
      routeStats.todayQuotaSpent += spent
    }
  }
  for (const routeStats of Object.values(stats)) {
    routeStats.totalQuotaSpent = Number(routeStats.totalQuotaSpent.toFixed(4))
    routeStats.todayQuotaSpent = Number(routeStats.todayQuotaSpent.toFixed(4))
    routeStats.avgDurationMs = routeStats.runs
      ? Math.round(routeStats.totalDurationMs / routeStats.runs)
      : 0
    routeStats.successRate = Number(((routeStats.succeeded / routeStats.runs) * 100).toFixed(4))
    for (const modelStats of Object.values(routeStats.byModel)) {
      modelStats.totalQuotaSpent = Number(modelStats.totalQuotaSpent.toFixed(4))
    }
  }
  return stats
}

/** Default structured warning sink for quota probe failures (never throws). */
function defaultQuotaWarning(info) {
  try {
    console.error(`[quota-service] ${JSON.stringify(info)}`)
  } catch { /* console unavailable during shutdown */ }
}

// Providers are zero-argument (or route-argument) query functions keyed by route.
// The returned probe always resolves to a finite balance or null, never rejects.
//
// A failure here used to be swallowed by a bare `catch { return null }`, which made a
// permanently broken provider (revoked token, renamed endpoint) indistinguishable from a
// genuinely empty balance: quota accounting silently measured `0` consumption forever.
// Provider errors are now recorded on the sampler (`errorCount` / `lastError`) and reported
// through `onError` (default: one structured `console.error` line). Timeouts stay quiet on
// purpose - they are expected on slow channels - but are counted too.
export function createQuotaSampler({ providers = {}, timeoutMs, onError, logErrors } = {}) {
  const configuredTimeout = Number.isFinite(timeoutMs) && timeoutMs >= 0
    ? timeoutMs
    : DEFAULT_QUOTA_SAMPLE_TIMEOUT_MS
  const reportError = typeof onError === 'function'
    ? onError
    : (info) => {
      if (logErrors === false) return
      defaultQuotaWarning(info)
    }
  let errorCount = 0
  let timeoutCount = 0
  let lastError = null

  async function sampleRouteQuotaNumber(route, overrideTimeoutMs) {
    const key = String(route || '').trim().toLowerCase()
    if (!key || key === 'auto') return null
    const provider = providers?.[key]
    if (typeof provider !== 'function') return null
    const limit = Number.isFinite(overrideTimeoutMs) && overrideTimeoutMs >= 0
      ? overrideTimeoutMs
      : configuredTimeout
    let timer
    let timedOut = false
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        resolve(null)
      }, limit)
    })
    try {
      const probe = Promise.resolve().then(() => provider(key)).then((result) =>
        extractRouteQuotaNumber(key, result))
      const value = await Promise.race([probe, deadline])
      if (value === null) {
        if (timedOut) {
          timeoutCount += 1
          lastError = {
            event: 'quota-sample.timeout',
            route: key,
            timeoutMs: limit,
            at: new Date().toISOString(),
          }
        }
        return null
      }
      return Number(Number(value).toFixed(4))
    } catch (err) {
      errorCount += 1
      lastError = {
        event: 'quota-sample.error',
        route: key,
        code: (err && err.code) || null,
        message: String((err && err.message) || err),
        at: new Date().toISOString(),
      }
      try {
        reportError(lastError)
      } catch {
        defaultQuotaWarning(lastError)
      }
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  Object.defineProperties(sampleRouteQuotaNumber, {
    errorCount: { get: () => errorCount },
    timeoutCount: { get: () => timeoutCount },
    lastError: { get: () => lastError },
  })
  return sampleRouteQuotaNumber
}

/**
 * Read the `force` flag out of the several shapes callers use.
 * `get()`, `get(false)`, `get(true)` and `get({ force })` are all accepted so this can be
 * dropped in where `getQuota(force)` used to be called.
 * @param {any} optionsOrForce
 * @returns {boolean}
 */
function normalizeForceOption(optionsOrForce) {
  if (optionsOrForce === undefined || optionsOrForce === null) return false
  if (typeof optionsOrForce === 'boolean') return optionsOrForce
  if (typeof optionsOrForce === 'object') return !!optionsOrForce.force
  return !!optionsOrForce
}

/**
 * Cache a full multi-channel quota snapshot in memory *and* on disk, with single-flight
 * de-duplication around the underlying probe.
 *
 * Why a disk layer: the in-memory TTL dies with the process, so every restart immediately
 * re-ran the complete 5-6 endpoint sweep. `npm`-driven reloads, crash loops and the panel's
 * refresh button all landed on that path at once, which is exactly the burst that makes the
 * upstream answer 429 to the *first* real dispatch. A snapshot younger than `ttlMs` is now
 * reused straight from disk (`cachedAt` is persisted, so TTL survives the restart).
 *
 * Why single-flight: `probe` is expensive and slow (seconds). Ten concurrent dispatches that
 * all see a stale cache used to start ten sweeps. Non-`force` callers now share one in-flight
 * promise; only `force: true` (explicit user refresh, post-login refresh) starts a new sweep,
 * and even then the newest snapshot wins the cache so a slow force probe cannot roll it back.
 *
 * Intended wiring (server.mjs owns the paths):
 *
 *   const QUOTA = createQuotaSnapshotService({
 *     probe: (opts) => getQuota(!!opts?.force),
 *     cachePath: path.join(DATA_DIR, 'quota-snapshot.json'),
 *   })
 *   const data = await QUOTA.get({ force })
 *
 * @param {object} options
 * @param {(options: { force: boolean }) => any|Promise<any>} options.probe upstream sweep
 * @param {string} [options.cachePath] optional JSON cache file (omit for memory-only)
 * @param {number} [options.ttlMs=15000] freshness window, in memory and on disk
 * @param {() => number} [options.now=Date.now] injectable clock (tests)
 * @param {(info: object) => void} [options.onError] structured error sink
 * @param {boolean} [options.persist=true] write the snapshot to `cachePath` when set
 */
export function createQuotaSnapshotService({
  probe,
  cachePath = '',
  ttlMs = DEFAULT_QUOTA_SNAPSHOT_TTL_MS,
  now = () => Date.now(),
  onError = null,
  persist = true,
} = {}) {
  if (typeof probe !== 'function') {
    throw new TypeError('createQuotaSnapshotService() requires a probe function')
  }
  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 0
    ? Number(ttlMs)
    : DEFAULT_QUOTA_SNAPSHOT_TTL_MS
  const target = String(cachePath ?? '').trim() ? path.resolve(String(cachePath).trim()) : ''
  const clock = typeof now === 'function' ? now : () => Date.now()
  const reportError = typeof onError === 'function' ? onError : defaultQuotaWarning
  const counters = { probes: 0, hits: 0, deduped: 0, errors: 0, cacheWrites: 0 }
  let cached = null // { data, cachedAt }
  let inFlight = null
  let restoredFromDisk = false
  let lastError = null

  /** Record + report a structured failure. Never throws. */
  function noteError(phase, err, extra) {
    counters.errors += 1
    const structured = err && typeof err === 'object' && typeof err.event === 'string'
    lastError = {
      event: 'quota-snapshot.error',
      phase,
      cachePath: target || null,
      code: (structured ? err.code : (err && err.code)) || null,
      message: structured ? String(err.message || '') : String((err && err.message) || err || ''),
      reason: (structured ? err.reason : (extra && extra.reason)) || null,
      at: new Date(clock()).toISOString(),
    }
    try {
      reportError(lastError)
    } catch {
      defaultQuotaWarning(lastError)
    }
    return lastError
  }

  /** Promote a snapshot into the cache, never letting an older write win. */
  function commit(data, cachedAt) {
    if (data === undefined || data === null) return false
    if (!Number.isFinite(cachedAt)) return false
    if (cached && cached.cachedAt > cachedAt) return false
    cached = { data, cachedAt }
    return true
  }

  /**
   * Restore the previous process's snapshot.
   * An expired snapshot is still kept as a last-good fallback (a failed fresh sweep is
   * better answered with 20 s old numbers than with nothing), it just never counts as fresh.
   * @returns {boolean} true when a snapshot was adopted
   */
  function restoreFromDisk() {
    if (!target || !persist) return false
    const payload = readJsonSafe(target, {
      fallback: null,
      onError: (info) => noteError('restore', info),
    })
    if (!payload || typeof payload !== 'object') return false
    const cachedAt = Number(payload.cachedAt)
    if (!Number.isFinite(cachedAt) || cachedAt <= 0) return false
    if (payload.data === undefined || payload.data === null) return false
    // Clock skew guard: a snapshot stamped further in the future than one full TTL is junk.
    if (cachedAt - clock() > ttl) {
      noteError('restore', new Error('cached snapshot is stamped in the future'), { reason: 'clock-skew' })
      return false
    }
    cached = { data: payload.data, cachedAt }
    restoredFromDisk = true
    return true
  }

  /** @returns {any|null} the cached snapshot when it is still within TTL */
  function freshSnapshot() {
    if (!cached) return null
    if (ttl <= 0) return null
    if (clock() - cached.cachedAt >= ttl) return null
    return cached.data
  }

  /** Mirror the current cache to disk; failures are reported, never thrown. */
  function persistSnapshot() {
    if (!target || !persist || !cached) return false
    try {
      writeJsonAtomic(target, {
        version: 1,
        cachedAt: cached.cachedAt,
        cachedAtIso: new Date(cached.cachedAt).toISOString(),
        savedAt: new Date(clock()).toISOString(),
        pid: process.pid,
        data: cached.data,
      })
      counters.cacheWrites += 1
      return true
    } catch (err) {
      // A quota cache that cannot be written is not worth failing a dispatch over.
      noteError('persist', err)
      return false
    }
  }

  /** Run the upstream sweep once and update (or keep) the cache. Never rejects. */
  async function runProbe(force) {
    counters.probes += 1
    try {
      const data = await Promise.resolve().then(() => probe({ force: true }))
      if (data === undefined || data === null) {
        noteError('probe', new Error('quota probe returned no snapshot'), { reason: 'empty' })
        return cached ? cached.data : null
      }
      if (commit(data, clock())) persistSnapshot()
      return data
    } catch (err) {
      noteError('probe', err, { force })
      // Serving the last known snapshot beats failing the whole quota view.
      return cached ? cached.data : null
    }
  }

  /**
   * Read the quota snapshot.
   * @param {boolean|{ force?: boolean }} [optionsOrForce] `true` bypasses the cache read
   *   and starts its own sweep (it does not join an in-flight non-forced sweep)
   * @returns {Promise<any|null>} never rejects; null only when there is nothing to serve
   */
  function get(optionsOrForce) {
    const force = normalizeForceOption(optionsOrForce)
    if (!force) {
      const fresh = freshSnapshot()
      if (fresh !== null) {
        counters.hits += 1
        return Promise.resolve(fresh)
      }
      if (inFlight) {
        // Single-flight: everybody who arrived while the sweep was running shares its result.
        counters.deduped += 1
        return inFlight
      }
    }
    const promise = runProbe(force)
    if (!force) {
      inFlight = promise
      const settle = () => { if (inFlight === promise) inFlight = null }
      promise.then(settle, settle)
    }
    return promise
  }

  /** Drop the in-memory snapshot (and optionally the on-disk one). */
  function invalidate({ disk = false } = {}) {
    cached = null
    if (!disk || !target) return false
    try {
      fs.rmSync(target, { force: true })
      return true
    } catch (err) {
      noteError('invalidate', err)
      return false
    }
  }

  restoreFromDisk()

  return {
    get,
    invalidate,
    cachePath: target || null,
    ttlMs: ttl,
    /** Current cache without triggering a probe (may be expired). */
    getCached: () => (cached ? { data: cached.data, cachedAt: cached.cachedAt } : null),
    isFresh: () => freshSnapshot() !== null,
    isProbing: () => inFlight !== null,
    restoredFromDisk: () => restoredFromDisk,
    lastError: () => lastError,
    stats: () => ({
      ...counters,
      cachedAt: cached ? cached.cachedAt : null,
      probing: inFlight !== null,
      restoredFromDisk,
      ttlMs: ttl,
    }),
  }
}
