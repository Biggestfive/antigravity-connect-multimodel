// Per-route health cooldown tracker used to temporarily skip routes that failed
// with retryable upstream errors (429 / 402 / 503). Zero external dependencies.
//
// Cooldowns are recorded at two granularities:
//   * route level         -> "workbuddy"                      (the whole channel is parked)
//   * route + model level -> "workbuddy/deepseek-v4.1-flash"  (a single model is parked)
//
// A failure reported with a model parks the channel *and* that model (scope "both"),
// because a 402 / 429 answer from the upstream account poisons every model served by
// it. Callers that only know one model is unreliable can scope the record to the
// model with `{ scope: "model" }`, leaving sibling models of the same channel usable.
//
// Tiered cooldown durations (the whole point of this module: never burn 10+ seconds
// of wall clock on a channel that is already known to be dead):
//   * credit_402                -> 5 min (300000 ms). An exhausted quota only recovers
//       through a manual quota refresh or a fresh account login, so retrying sooner is
//       pure latency. `clearRouteCooldown()` exists for exactly that recovery signal.
//   * rate_429 / rate_limit_429 -> 90 s (90000 ms). Throttle windows are short, but the
//       old 45 s guess still produced avoidable 429 piggy-backing in practice.
//   * anything else (connection
//       reset / 5xx / unknown)  -> 45 s (45000 ms). Cheap to retry, so park briefly.
//
// Persistence is opt-in: pass `persistPath` and the tracker survives a process restart
// (a 402 park must not evaporate because `dsh` was restarted 3 s later, or the very first
// dispatch after the restart burns another 10 s proving the account is still empty).
// Without `persistPath` the tracker stays exactly what it always was: pure memory, fully
// isolated, zero filesystem access. Writes go through `writeJsonAtomic` (temp file +
// rename), reads through `readJsonSafe` (corrupt state is quarantined, never swallowed).

import path from 'node:path'

import { readJsonSafe, writeJsonAtomic } from '../state/json-store.mjs'

/** Cooldown duration per (normalized) failure reason, in milliseconds. */
export const DEFAULT_COOLDOWN_MS = Object.freeze({
  credit_402: 300000,
  rate_429: 90000,
  // Legacy alias still emitted by server.mjs classifyFailoverError().
  rate_limit_429: 90000,
  service_503: 45000,
})

/** Duration applied to reasons that are not configured and not classified below. */
export const FALLBACK_COOLDOWN_MS = 45000

/** Reasons that mean "the account ran out of credit / quota" (5 min park). */
const CREDIT_REASONS = new Set([
  'credit_402',
  'credit',
  'hard_credit',
  'insufficient_credit',
  'insufficient_quota',
  'quota_exceeded',
  'balance_empty',
  '402',
])

/** Reasons that mean "the upstream throttled us" (90 s park). */
const RATE_LIMIT_REASONS = new Set([
  'rate_429',
  'rate_limit_429',
  'rate_limit',
  'rate_limit_exceeded',
  'too_many_requests',
  'throttled',
  '429',
])

/** Reasons that mean "transient connection / service failure" (45 s park). */
const TRANSIENT_REASONS = new Set([
  'service_503',
  'service_unavailable',
  'connection_error',
  'network_error',
  'econnreset',
  'econnrefused',
  'etimedout',
  'timeout',
  'overloaded',
  '503',
  '502',
])

/** Default upper bound on tracked cooldown entries (route + model levels together). */
const DEFAULT_MAX_ENTRIES = 512

/** Tracker id used by the module level helpers, see `getSharedRouteHealthTracker()`. */
export const SHARED_TRACKER_ID = '__shared_route_health__'

// Named cooldown states let two tracker instances (e.g. the one server.mjs keeps and
// the module level helpers below) read/write the very same entries. Trackers created
// without a `trackerId` stay fully isolated, which is what tests want.
const namedStates = new Map()

function resolveState(trackerId) {
  const id = String(trackerId ?? '').trim()
  if (!id) return new Map()
  let state = namedStates.get(id)
  if (!state) {
    state = new Map()
    namedStates.set(id, state)
  }
  return state
}

/**
 * Map a raw failure reason onto one of the three cooldown tiers.
 * @param {string} reason
 * @returns {'credit_402'|'rate_429'|'service_503'|null}
 */
export function canonicalCooldownReason(reason) {
  const raw = String(reason ?? '').trim().toLowerCase()
  if (!raw) return null
  if (CREDIT_REASONS.has(raw)) return 'credit_402'
  if (RATE_LIMIT_REASONS.has(raw)) return 'rate_429'
  if (TRANSIENT_REASONS.has(raw)) return 'service_503'
  return null
}

/** Extract a lower-cased route name from a route string / route object. */
function normalizeRouteName(route) {
  if (route && typeof route === 'object') {
    return String(route.route || route.id || route.name || '').trim().toLowerCase()
  }
  return String(route ?? '').trim().toLowerCase()
}

/** Extract a lower-cased model id from a model string / model object. */
function normalizeModelName(model) {
  if (model && typeof model === 'object') {
    return String(model.model || model.id || model.name || '').trim().toLowerCase()
  }
  return String(model ?? '').trim().toLowerCase()
}

/** Resolve `Date.now()`-style timestamps while accepting an injected clock. */
function resolveNow(nowMs) {
  if (nowMs instanceof Date) {
    const t = nowMs.getTime()
    if (Number.isFinite(t)) return t
  }
  const n = Number(nowMs)
  return Number.isFinite(n) ? n : Date.now()
}

/** Split a composite cooldown key back into `{ route, model }` (model may be ''). */
function parseCooldownKey(key) {
  const str = String(key ?? '')
  const idx = str.indexOf('/')
  if (idx <= 0) return { route: str, model: '' }
  return { route: str.slice(0, idx), model: str.slice(idx + 1) }
}

/**
 * Resolve `(route, model|options)` into `{ route, model }`.
 * Accepts `route` as a name or as `{ route, model }`; `model` as a name, object or options.
 */
function resolveTarget(route, model) {
  const routeName = normalizeRouteName(route)
  let modelName = route && typeof route === 'object' ? normalizeModelName(route.model) : ''
  if (!modelName) modelName = normalizeModelName(model && typeof model === 'object' ? model.model : model)
  return { route: routeName, model: modelName }
}

/** Default structured warning sink for persistence failures (never throws). */
function defaultPersistWarning(info) {
  try {
    console.error(`[route-health] ${JSON.stringify(info)}`)
  } catch { /* console unavailable during shutdown */ }
}

/**
 * Validate one persisted cooldown entry, dropping anything that cannot be trusted.
 *
 * The state file is written by us but read by a *different* process (possibly an older
 * build, possibly a hand-edited file), so every field is re-validated instead of being
 * spread into the live map: a bogus `untilMs` of `Infinity` would park a channel forever.
 *
 * @param {any} raw
 * @param {number} now
 * @returns {object|null} a normalized entry, or null when it must be discarded
 */
function sanitizePersistedEntry(raw, now) {
  if (!raw || typeof raw !== 'object') return null
  const route = normalizeRouteName(raw.route)
  if (!route) return null
  const model = normalizeModelName(raw.model)
  const expectedKey = model ? `${route}/${model}` : route
  const key = String(raw.key ?? '').trim()
  if (key && key !== expectedKey) return null

  const untilMs = Number(raw.untilMs)
  if (!Number.isFinite(untilMs) || untilMs <= now) return null

  const cooldownMs = Number(raw.cooldownMs)
  const failures = Number(raw.failures)
  const lastFailureMs = Number(raw.lastFailureMs)
  const reason = String(raw.reason ?? '').trim().toLowerCase()
  const resolvedCooldownMs = Number.isFinite(cooldownMs) && cooldownMs > 0
    ? cooldownMs
    : Math.max(1, untilMs - now)
  const resolvedFailureMs = Number.isFinite(lastFailureMs) && lastFailureMs > 0
    ? lastFailureMs
    : Math.max(0, untilMs - resolvedCooldownMs)
  let lastFailureAt = typeof raw.lastFailureAt === 'string' && raw.lastFailureAt
    ? raw.lastFailureAt
    : null
  if (!lastFailureAt) {
    try { lastFailureAt = new Date(resolvedFailureMs).toISOString() } catch { lastFailureAt = null }
  }
  return {
    key: expectedKey,
    route,
    model: model || '',
    level: model ? 'model' : 'route',
    reason: reason || 'unknown',
    untilMs,
    cooldownMs: resolvedCooldownMs,
    failures: Number.isFinite(failures) && failures > 0 ? Math.floor(failures) : 1,
    lastDetail: raw.lastDetail === undefined ? null : raw.lastDetail,
    lastFailureAt,
    lastFailureMs: resolvedFailureMs,
  }
}

/**
 * Create a route health / cooldown tracker.
 * @param {object} [options]
 * @param {Record<string, number>} [options.cooldownMsByReason] per-reason duration overrides
 * @param {number} [options.maxEntries] hard cap on tracked entries (default 512)
 * @param {string} [options.trackerId] join a named shared state instead of a fresh one.
 *   Pass `SHARED_TRACKER_ID` when a module also wants the module level helpers
 *   (`shouldSkipRoute` / `selectHealthyCandidate` / `clearRouteCooldown`) to see the
 *   same cooldowns. Trackers sharing an id should also share `cooldownMsByReason`.
 * @param {string} [options.persistPath] opt-in JSON state file. When set, unexpired
 *   cooldowns are restored on creation and re-persisted after every mutation. When not
 *   set the tracker never touches the filesystem (previous pure-memory behaviour).
 * @param {(info: object) => void} [options.onPersistError] structured sink for restore /
 *   write failures (default: one `console.error` JSON line). Persistence failures never
 *   throw into the dispatch path.
 */
export function createRouteHealthTracker({
  cooldownMsByReason = { ...DEFAULT_COOLDOWN_MS },
  maxEntries = DEFAULT_MAX_ENTRIES,
  trackerId = '',
  persistPath = '',
  onPersistError = null,
} = {}) {
  const cooldowns = resolveState(trackerId)
  const cooldownConfig = { ...DEFAULT_COOLDOWN_MS, ...(cooldownMsByReason || {}) }
  const entryCap = Number.isFinite(Number(maxEntries)) && Number(maxEntries) > 0
    ? Math.floor(Number(maxEntries))
    : DEFAULT_MAX_ENTRIES
  const persistTarget = String(persistPath ?? '').trim()
    ? path.resolve(String(persistPath).trim())
    : ''
  const persistErrorHandler = typeof onPersistError === 'function'
    ? onPersistError
    : defaultPersistWarning
  let lastPersistError = null

  /** Report a persistence problem structurally; never let logging break a dispatch. */
  function notePersistError(phase, err, extra) {
    const structured = err && typeof err === 'object' && typeof err.event === 'string'
    const info = {
      event: 'route-health.persist-error',
      phase,
      persistPath: persistTarget || null,
      code: (structured ? err.code : (err && err.code)) || null,
      message: structured ? String(err.message || '') : String((err && err.message) || err || ''),
      reason: (structured ? err.reason : (extra && extra.reason)) || null,
      backupPath: (structured ? err.backupPath : null) || null,
      at: new Date().toISOString(),
    }
    lastPersistError = info
    try {
      persistErrorHandler(info)
    } catch {
      defaultPersistWarning(info)
    }
    return info
  }

  /** Case-insensitive config lookup so `Credit_402` in user config still applies. */
  function lookupConfig(key) {
    if (!key) return undefined
    if (Object.prototype.hasOwnProperty.call(cooldownConfig, key)) return cooldownConfig[key]
    const lower = String(key).toLowerCase()
    for (const [k, v] of Object.entries(cooldownConfig)) {
      if (String(k).toLowerCase() === lower) return v
    }
    return undefined
  }

  /**
   * Resolve the cooldown duration for a failure reason.
   * Explicit config wins, then the canonical tier, then the 45 s fallback.
   * @param {string} reason
   * @returns {number}
   */
  function cooldownMsFor(reason) {
    const raw = String(reason ?? '').trim().toLowerCase() || 'unknown'
    const tier = canonicalCooldownReason(raw)
    for (const key of [raw, tier]) {
      const ms = Number(lookupConfig(key))
      if (Number.isFinite(ms) && ms > 0) return ms
    }
    return FALLBACK_COOLDOWN_MS
  }

  /** Composite map key: `route` or `route/model`. */
  function keyFor(route, model) {
    const routeName = normalizeRouteName(route)
    if (!routeName) return ''
    const modelName = normalizeModelName(model)
    return modelName ? `${routeName}/${modelName}` : routeName
  }

  /** Normalize the recording scope, defaulting to `both` whenever a model is known. */
  function normalizeScope(scope, modelName) {
    const raw = String(scope ?? '').trim().toLowerCase()
    if (raw === 'route' || raw === 'channel') return 'route'
    if (raw === 'model') return 'model'
    if (raw === 'both') return 'both'
    return modelName ? 'both' : 'route'
  }

  /** Drop expired entries when the map grows past the cap (oldest expiry first). */
  function enforceCapacity(now) {
    if (cooldowns.size <= entryCap) return
    for (const [key, entry] of [...cooldowns.entries()]) {
      if (!entry || entry.untilMs <= now) cooldowns.delete(key)
    }
    if (cooldowns.size <= entryCap) return
    const ordered = [...cooldowns.entries()].sort((a, b) => a[1].untilMs - b[1].untilMs)
    for (const [key] of ordered) {
      if (cooldowns.size <= entryCap) break
      cooldowns.delete(key)
    }
  }

  // -------------------------------------------------------------------------
  // Optional persistence (only active when `persistPath` was passed).
  // -------------------------------------------------------------------------

  /** Current cooling entries in a JSON-safe shape; expired entries are pruned first. */
  function collectPersistedEntries(now) {
    const entries = []
    for (const [key, entry] of [...cooldowns.entries()]) {
      if (!entry || !Number.isFinite(entry.untilMs) || entry.untilMs <= now) {
        cooldowns.delete(key)
        continue
      }
      const parsed = parseCooldownKey(key)
      const model = entry.model || parsed.model || ''
      entries.push({
        key,
        route: entry.route || parsed.route,
        model: model || '',
        level: entry.level || (model ? 'model' : 'route'),
        reason: entry.reason || 'unknown',
        untilMs: entry.untilMs,
        cooldownMs: Number.isFinite(entry.cooldownMs) ? entry.cooldownMs : null,
        failures: Number.isFinite(entry.failures) ? entry.failures : 1,
        lastDetail: entry.lastDetail === undefined ? null : entry.lastDetail,
        lastFailureAt: entry.lastFailureAt || null,
        lastFailureMs: Number.isFinite(entry.lastFailureMs) ? entry.lastFailureMs : null,
      })
    }
    return entries
  }

  /**
   * Persist the currently cooling entries. Never throws: a state file that cannot be
   * written must degrade to the old in-memory-only behaviour, not break the dispatch.
   * @param {number} [now]
   * @returns {boolean} true when the file was written
   */
  function persistCooldowns(now = Date.now()) {
    if (!persistTarget) return false
    try {
      const entries = collectPersistedEntries(now)
      writeJsonAtomic(persistTarget, {
        version: 1,
        savedAt: new Date(now).toISOString(),
        pid: process.pid,
        entries,
      })
      lastPersistError = null
      return true
    } catch (err) {
      notePersistError('write', err)
      return false
    }
  }

  /**
   * Restore unexpired cooldowns written by a previous process (or a previous tracker).
   * Entries that are already expired, malformed, or shorter than what this tracker
   * already knows about are ignored.
   * @returns {number} how many entries were adopted
   */
  function restoreCooldowns() {
    if (!persistTarget) return 0
    const payload = readJsonSafe(persistTarget, {
      fallback: null,
      onError: (info) => notePersistError('restore', info),
    })
    const list = Array.isArray(payload)
      ? payload
      : (payload && Array.isArray(payload.entries) ? payload.entries : [])
    if (!list.length) return 0
    const now = Date.now()
    let restored = 0
    for (const raw of list) {
      const entry = sanitizePersistedEntry(raw, now)
      if (!entry) continue
      const existing = cooldowns.get(entry.key)
      if (existing && Number.isFinite(existing.untilMs) && existing.untilMs >= entry.untilMs) continue
      cooldowns.set(entry.key, entry)
      restored += 1
    }
    if (restored) enforceCapacity(now)
    return restored
  }

  /** Create / refresh one cooldown entry. Never shortens an already longer park. */
  function record(key, routeName, modelName, reason, durationMs, detail, now) {
    const existing = cooldowns.get(key)
    const stillCooling = !!(existing && Number.isFinite(existing.untilMs) && existing.untilMs > now)
    const failures = ((stillCooling && existing.failures ? existing.failures : 0) + 1)
    const previousUntil = stillCooling ? existing.untilMs : 0
    const entry = {
      key,
      route: routeName,
      model: modelName || '',
      level: modelName ? 'model' : 'route',
      reason,
      untilMs: Math.max(now + durationMs, previousUntil),
      cooldownMs: durationMs,
      failures,
      lastDetail: detail === undefined ? null : detail,
      lastFailureAt: new Date(now).toISOString(),
      lastFailureMs: now,
    }
    cooldowns.set(key, entry)
    return entry
  }

  /**
   * Mark a route (and optionally a model) as cooling down after a classified failure.
   * Backward compatible: `markFailure(route, reason, detail)` behaves as before.
   * @param {string|{ route?: string, id?: string, model?: string }} route
   * @param {string} reason classified reason, e.g. `credit_402` / `rate_limit_429`
   * @param {any} [detail] free-form failure detail (string is the common case)
   * @param {{ model?: string, scope?: 'route'|'model'|'both', nowMs?: number }} [options]
   * @returns {object|null} the updated cooldown record (route level when present)
   */
  function markFailure(route, reason, detail, options) {
    const opts = options && typeof options === 'object' ? options : {}
    let rawDetail = detail
    let mergedOpts = opts
    if (detail && typeof detail === 'object') {
      // Callers may pass the options bag as the third argument:
      // markFailure(route, reason, { model, scope, error })
      mergedOpts = { ...detail, ...opts }
      rawDetail = detail.detail !== undefined
        ? detail.detail
        : (detail.error !== undefined ? detail.error : detail)
    }
    const target = resolveTarget(route, mergedOpts)
    if (!target.route) return null
    const now = resolveNow(mergedOpts.nowMs)
    const normalizedReason = String(reason ?? '').trim().toLowerCase() || 'unknown'
    const durationMs = cooldownMsFor(normalizedReason)
    const scope = normalizeScope(mergedOpts.scope, target.model)

    const keys = []
    if (scope !== 'model') keys.push(target.route)
    if (target.model && scope !== 'route') keys.push(`${target.route}/${target.model}`)
    if (!keys.length) return null

    let primary = null
    const written = []
    for (const key of keys) {
      const modelForEntry = key === target.route ? '' : target.model
      const entry = record(
        key,
        target.route,
        modelForEntry,
        normalizedReason,
        durationMs,
        rawDetail,
        now,
      )
      written.push(key)
      if (key === target.route) primary = entry
      if (!primary) primary = entry
    }
    enforceCapacity(now)
    persistCooldowns(now)
    return {
      ...primary,
      remainingMs: Math.max(0, primary.untilMs - now),
      cooling: true,
      keys: written,
    }
  }

  /**
   * Clear a route's cooldown after a successful call.
   * Clears the route level entry plus every model level entry of that route.
   * @param {string|object} route
   * @param {string} [model] when given only that model (and the channel entry) is cleared
   * @returns {boolean} true if at least one entry was removed
   */
  function markSuccess(route, model) {
    const target = resolveTarget(route, model)
    if (!target.route) return false
    let removed = false
    if (cooldowns.delete(target.route)) removed = true
    if (target.model) {
      if (cooldowns.delete(`${target.route}/${target.model}`)) removed = true
      if (removed) persistCooldowns()
      return removed
    }
    for (const key of [...cooldowns.keys()]) {
      if (key.startsWith(`${target.route}/`)) {
        cooldowns.delete(key)
        removed = true
      }
    }
    if (removed) persistCooldowns()
    return removed
  }

  /**
   * Clear cooldowns for a route (used when a refreshed quota / freshly logged in
   * account proves the channel is fundable again). Idempotent.
   * @param {string|{ route?: string, id?: string, model?: string }} route
   * @param {string} [model] when given, only that model's entry and the channel entry
   *   are released
   * @returns {boolean} true if at least one entry was removed
   */
  function clearRouteCooldown(route, model) {
    const target = resolveTarget(route, model)
    if (!target.route) return false
    let removed = false
    if (cooldowns.delete(target.route)) removed = true
    if (target.model) {
      if (cooldowns.delete(`${target.route}/${target.model}`)) removed = true
      if (removed) persistCooldowns()
      return removed
    }
    for (const key of [...cooldowns.keys()]) {
      if (key.startsWith(`${target.route}/`)) {
        cooldowns.delete(key)
        removed = true
      }
    }
    if (removed) persistCooldowns()
    return removed
  }

  /**
   * Drop every cooldown this tracker sees (route + model level) and persist the empty set.
   * Used by "reset everything" panel actions / tests; idempotent.
   * @returns {number} how many entries were removed
   */
  function clearAll() {
    const removed = cooldowns.size
    cooldowns.clear()
    persistCooldowns()
    return removed
  }

  /**
   * Check whether a route / model is currently cooling down (expired entries auto-cleaned).
   * Backward compatible: `isCoolingDown(route)` and `isCoolingDown(route, nowMs)` both work.
   * @param {string|object} route
   * @param {string|object|number} [model] model id, or a `nowMs` timestamp
   * @param {number} [nowMs]
   * @returns {{ cooling: boolean, remainingMs: number, reason: string|null,
   *            untilMs: number, key: string|null, route: string, model: string, level: string|null }}
   */
  function isCoolingDown(route, model, nowMs) {
    let modelArg = model
    let nowArg = nowMs
    if (typeof model === 'number' || model instanceof Date) {
      nowArg = model
      modelArg = undefined
    }
    const target = resolveTarget(route, modelArg)
    const now = resolveNow(nowArg)
    const base = {
      cooling: false,
      remainingMs: 0,
      reason: null,
      untilMs: 0,
      key: null,
      route: target.route,
      model: target.model || '',
      level: null,
    }
    if (!target.route) return base

    // Model level entry is more specific, so it wins over the channel level one.
    const keys = []
    if (target.model) keys.push(`${target.route}/${target.model}`)
    keys.push(target.route)

    for (const key of keys) {
      const entry = cooldowns.get(key)
      if (!entry) continue
      if (entry.untilMs <= now) {
        cooldowns.delete(key)
        continue
      }
      return {
        cooling: true,
        remainingMs: Math.max(0, entry.untilMs - now),
        reason: entry.reason || null,
        untilMs: entry.untilMs,
        key,
        route: target.route,
        model: entry.model || target.model || '',
        level: entry.level || (entry.model ? 'model' : 'route'),
      }
    }
    return base
  }

  /**
   * Decide whether a dispatch should skip this channel / model right now.
   * @param {string|object} route
   * @param {string} [model]
   * @param {number} [nowMs]
   * @returns {{ skip: boolean, reason: string|null, retryAfterMs: number, untilMs: number,
   *            route: string, model: string, key: string|null, level: string|null }}
   */
  function shouldSkipRoute(route, model, nowMs) {
    const state = isCoolingDown(route, model, nowMs)
    if (!state.cooling) {
      return {
        skip: false,
        reason: null,
        retryAfterMs: 0,
        untilMs: 0,
        route: state.route,
        model: state.model,
        key: null,
        level: null,
      }
    }
    return {
      skip: true,
      reason: state.reason,
      retryAfterMs: state.remainingMs,
      untilMs: state.untilMs,
      route: state.route,
      model: state.model,
      key: state.key,
      level: state.level,
    }
  }

  /**
   * Pick the candidate a dispatch should try first.
   *
   * Returns the first candidate that is not cooling down. When every candidate is
   * cooling down the earliest-expiring one is returned anyway (`skipped: true`) so a
   * dispatch can never deadlock with no route to try; `skippedCandidates` lists what
   * was passed over (plus the cooldown reason / retry delay) for log auditing.
   *
   * @param {Array<{ route?: string, model?: string }|string>} candidates ordered candidates
   * @param {number} [nowMs]
   * @returns {{ candidate: any|null, index: number, skipped: boolean, reason: string|null,
   *            retryAfterMs: number, untilMs: number, route: string|null, model: string|null,
   *            skippedCandidates: Array<object> }}
   */
  function selectHealthyCandidate(candidates, nowMs) {
    const list = Array.isArray(candidates) ? candidates : []
    const now = resolveNow(nowMs)
    const skippedCandidates = []
    let earliest = null

    for (let i = 0; i < list.length; i += 1) {
      const candidate = list[i]
      if (candidate === null || candidate === undefined) continue
      const target = resolveTarget(candidate, undefined)
      if (!target.route) continue
      const verdict = shouldSkipRoute(target.route, target.model || undefined, now)
      if (!verdict.skip) {
        return {
          candidate,
          index: i,
          skipped: false,
          reason: null,
          retryAfterMs: 0,
          untilMs: 0,
          route: target.route,
          model: target.model || null,
          skippedCandidates,
        }
      }
      const audit = {
        index: i,
        route: target.route,
        model: target.model || null,
        reason: verdict.reason,
        retryAfterMs: verdict.retryAfterMs,
        untilMs: verdict.untilMs,
        key: verdict.key,
        candidate,
      }
      skippedCandidates.push(audit)
      if (!earliest || verdict.untilMs < earliest.untilMs) earliest = audit
    }

    if (!earliest) {
      return {
        candidate: null,
        index: -1,
        skipped: false,
        reason: null,
        retryAfterMs: 0,
        untilMs: 0,
        route: null,
        model: null,
        skippedCandidates,
      }
    }
    // Everything is cooling down: never return "no route", take the one that unparks first.
    return {
      candidate: earliest.candidate,
      index: earliest.index,
      skipped: true,
      reason: earliest.reason,
      retryAfterMs: earliest.retryAfterMs,
      untilMs: earliest.untilMs,
      route: earliest.route,
      model: earliest.model,
      skippedCandidates,
    }
  }

  /**
   * Return only eligible (not cooling down) routes, preserving input order.
   * Accepts route names or route objects with a `route` / `id` / `model` field.
   * @template T
   * @param {T[]} routes
   * @param {number} [nowMs]
   * @returns {T[]}
   */
  function filterEligibleRoutes(routes, nowMs) {
    if (!Array.isArray(routes)) return []
    const now = resolveNow(nowMs)
    return routes.filter((r) => {
      const target = resolveTarget(r, undefined)
      if (!target.route) return false
      return !isCoolingDown(target.route, target.model || undefined, now).cooling
    })
  }

  /**
   * Snapshot of all currently cooling routes / models (expired entries pruned).
   * @param {number} [nowMs]
   * @returns {Array<object>}
   */
  function snapshot(nowMs) {
    const now = resolveNow(nowMs)
    const out = []
    for (const [key, entry] of [...cooldowns.entries()]) {
      if (!entry || entry.untilMs <= now) {
        cooldowns.delete(key)
        continue
      }
      const parsed = parseCooldownKey(key)
      const model = entry.model || parsed.model || ''
      out.push({
        key,
        route: entry.route || parsed.route,
        model: model || null,
        level: entry.level || (model ? 'model' : 'route'),
        reason: entry.reason,
        failures: entry.failures,
        lastDetail: entry.lastDetail ?? null,
        lastFailureAt: entry.lastFailureAt || null,
        untilMs: entry.untilMs,
        cooldownMs: entry.cooldownMs ?? null,
        remainingMs: Math.max(0, entry.untilMs - now),
        cooling: true,
      })
    }
    out.sort((a, b) => b.remainingMs - a.remainingMs)
    return out
  }

  // Load a previous run's park list before handing the tracker out, so the very first
  // dispatch after a restart already respects it.
  const restoredEntryCount = restoreCooldowns()

  return {
    // Backward compatible surface.
    markFailure,
    markSuccess,
    isCoolingDown,
    filterEligibleRoutes,
    snapshot,
    // Smart skip surface.
    cooldownMsFor,
    shouldSkipRoute,
    selectHealthyCandidate,
    clearRouteCooldown,
    // Persistence surface (no-ops unless `persistPath` was supplied).
    clearAll,
    flush: () => persistCooldowns(),
    persistPath: persistTarget || null,
    restoredEntryCount,
    lastPersistError: () => lastPersistError,
  }
}

// ---------------------------------------------------------------------------
// Module level helpers bound to a lazily created shared tracker.
//
// A caller that owns an instance (server.mjs keeps its own `ROUTE_HEALTH`) should use
// that instance's methods. These helpers exist for callers without a tracker at hand;
// they act on the shared state, which `createRouteHealthTracker({ trackerId:
// SHARED_TRACKER_ID })` can join so both views stay in sync.
// ---------------------------------------------------------------------------

let sharedTracker = null

/** Get (and lazily create) the shared default tracker. */
export function getSharedRouteHealthTracker() {
  if (!sharedTracker) sharedTracker = createRouteHealthTracker({ trackerId: SHARED_TRACKER_ID })
  return sharedTracker
}

/** @see createRouteHealthTracker - shouldSkipRoute */
export function shouldSkipRoute(route, model, nowMs) {
  return getSharedRouteHealthTracker().shouldSkipRoute(route, model, nowMs)
}

/** @see createRouteHealthTracker - selectHealthyCandidate */
export function selectHealthyCandidate(candidates, nowMs) {
  return getSharedRouteHealthTracker().selectHealthyCandidate(candidates, nowMs)
}

/** @see createRouteHealthTracker - clearRouteCooldown */
export function clearRouteCooldown(route, model) {
  return getSharedRouteHealthTracker().clearRouteCooldown(route, model)
}
