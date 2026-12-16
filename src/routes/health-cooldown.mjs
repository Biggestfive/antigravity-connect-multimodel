// Per-route health cooldown tracker used to temporarily skip routes that failed
// with retryable upstream errors (429 / 402 / 503). Zero external dependencies.

const DEFAULT_COOLDOWN_MS = {
  rate_limit_429: 45000,
  credit_402: 180000,
  service_503: 30000,
}

const FALLBACK_COOLDOWN_MS = 30000

/**
 * Create a route health / cooldown tracker.
 * @param {object} [options]
 * @param {Record<string, number>} [options.cooldownMsByReason]
 */
export function createRouteHealthTracker({
  cooldownMsByReason = { ...DEFAULT_COOLDOWN_MS },
} = {}) {
  const cooldowns = new Map()
  const cooldownConfig = { ...DEFAULT_COOLDOWN_MS, ...(cooldownMsByReason || {}) }

  function routeKey(route) {
    if (route && typeof route === 'object') {
      return String(route.route || route.id || '').trim().toLowerCase()
    }
    return String(route || '').trim().toLowerCase()
  }

  function cooldownDurationFor(reason) {
    const ms = Number(cooldownConfig[reason])
    return Number.isFinite(ms) && ms > 0 ? ms : FALLBACK_COOLDOWN_MS
  }

  /** Drop an expired cooldown entry. */
  function pruneIfExpired(key, entry) {
    if (entry && entry.untilMs <= Date.now()) {
      cooldowns.delete(key)
      return true
    }
    return false
  }

  /**
   * Mark a route as cooling down after a classified failure.
   * @param {string} route
   * @param {string} reason
   * @param {any} [detail]
   * @returns {object|null} updated cooldown record
   */
  function markFailure(route, reason, detail) {
    const key = routeKey(route)
    if (!key) return null
    const now = Date.now()
    const normalizedReason = String(reason || '').trim() || 'unknown'
    const durationMs = cooldownDurationFor(normalizedReason)
    const existing = cooldowns.get(key)
    const failures = (existing && existing.failures ? existing.failures : 0) + 1
    const entry = {
      route: key,
      reason: normalizedReason,
      untilMs: now + durationMs,
      cooldownMs: durationMs,
      failures,
      lastDetail: detail === undefined ? null : detail,
      lastFailureAt: new Date(now).toISOString(),
      lastFailureMs: now,
    }
    cooldowns.set(key, entry)
    return { ...entry, remainingMs: durationMs, cooling: true }
  }

  /**
   * Clear a route's cooldown after a successful call.
   * @param {string} route
   * @returns {boolean} true if an entry was removed
   */
  function markSuccess(route) {
    const key = routeKey(route)
    if (!key) return false
    return cooldowns.delete(key)
  }

  /**
   * Check whether a route is currently cooling down (expired entries auto-cleaned).
   * @param {string} route
   * @returns {{ cooling: boolean, remainingMs: number, reason: string | null }}
   */
  function isCoolingDown(route) {
    const key = routeKey(route)
    if (!key) return { cooling: false, remainingMs: 0, reason: null }
    const entry = cooldowns.get(key)
    if (!entry) return { cooling: false, remainingMs: 0, reason: null }
    if (pruneIfExpired(key, entry)) return { cooling: false, remainingMs: 0, reason: null }
    return {
      cooling: true,
      remainingMs: Math.max(0, entry.untilMs - Date.now()),
      reason: entry.reason || null,
    }
  }

  /**
   * Return only eligible (not cooling down) routes, preserving input order.
   * Accepts route names or route objects with a `route` / `id` field.
   * @template T
   * @param {T[]} routes
   * @returns {T[]}
   */
  function filterEligibleRoutes(routes) {
    if (!Array.isArray(routes)) return []
    return routes.filter((r) => {
      const key = routeKey(r)
      if (!key) return false
      return !isCoolingDown(key).cooling
    })
  }

  /**
   * Snapshot of all currently cooling routes (expired entries pruned).
   * @returns {Array<object>}
   */
  function snapshot() {
    const now = Date.now()
    const out = []
    for (const [key, entry] of [...cooldowns.entries()]) {
      if (entry.untilMs <= now) {
        cooldowns.delete(key)
        continue
      }
      out.push({
        route: key,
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

  return {
    markFailure,
    markSuccess,
    isCoolingDown,
    filterEligibleRoutes,
    snapshot,
  }
}
