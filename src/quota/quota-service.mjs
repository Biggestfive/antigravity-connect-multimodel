// Pure quota sampling and usage aggregation helpers (no external dependencies).

const DEFAULT_QUOTA_SAMPLE_TIMEOUT_MS = 5000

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

// Providers are zero-argument (or route-argument) query functions keyed by route.
// The returned probe always resolves to a finite balance or null, never rejects.
export function createQuotaSampler({ providers = {}, timeoutMs } = {}) {
  const configuredTimeout = Number.isFinite(timeoutMs) && timeoutMs >= 0
    ? timeoutMs
    : DEFAULT_QUOTA_SAMPLE_TIMEOUT_MS
  return async function sampleRouteQuotaNumber(route, overrideTimeoutMs) {
    const key = String(route || '').trim().toLowerCase()
    if (!key || key === 'auto') return null
    const provider = providers?.[key]
    if (typeof provider !== 'function') return null
    const limit = Number.isFinite(overrideTimeoutMs) && overrideTimeoutMs >= 0
      ? overrideTimeoutMs
      : configuredTimeout
    let timer
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), limit)
    })
    try {
      const probe = Promise.resolve().then(() => provider(key)).then((result) =>
        extractRouteQuotaNumber(key, result))
      const value = await Promise.race([probe, deadline])
      return value === null ? null : Number(Number(value).toFixed(4))
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }
}
