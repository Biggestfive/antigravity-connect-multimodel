// Failover / account-exhaustion classification for worker reports.
//
// Extracted verbatim from server.mjs as a zero-dependency, individually testable module. server.mjs
// imports both classifiers and keeps using them in `runWorkerWithFallback` (the worker process
// adapter + watchdog + SIGINT grace + host verification stays in server.mjs, see scripts/test-v19.mjs
// §1); the only new dependency here is the `failureTextOf` helper, injected by the caller so the
// shared failure-text digest from src/worker/dispatcher.mjs keeps a single implementation.
//
// Usage:
//   import { classifyFailoverError, classifyAccountExhaustion } from './src/worker/failover-classifier.mjs'
//   classifyFailoverError(report, failureTextOf)

/** Regex constants kept as named values so both classifiers share one definition of each class. */
const RE_STALL = /stall_timeout/i
const RE_CREDIT_402 = /(?:^|[^\d])402(?:[^\d]|$)|hard_credit|insufficient_credit|insufficient credit|quota_exceeded|insufficient_quota|余额不足|积分不足/i
const RE_RATE_LIMIT_429 = /(?:^|[^\d])429(?:[^\d]|$)|soft_rate|rate_limit|rate limit|too many requests|throttl/i
const RE_SERVICE_503 = /(?:^|[^\d])503(?:[^\d]|$)|(?:^|[^\d])502(?:[^\d]|$)|service unavailable|overloaded/i
const RE_AUTH_401 = /(?:^|[^\d])401(?:[^\d]|$)|unauthorized|invalid[_-]?token|token[ _-]?(?:expired|invalid|revoked)|access[ _-]?token[^\n]{0,24}(?:expired|invalid)|登录(?:状态)?(?:已)?(?:失效|过期)/i
const RE_CREDIT_INSUFFICIENT = /credit|quota|insufficient|余额|积分/i

/**
 * Classify a worker report for CHANNEL failover. Returns one of
 * 'stall_timeout' | 'credit_402' | 'rate_limit_429' | 'service_503' | null.
 *
 * A watchdog kill says nothing about the model's quality — the run was dead or over budget — so it
 * must fail over exactly like an upstream 402/429/503 (the route is parked in ROUTE_HEALTH).
 *
 * @param {*} report
 * @param {(report: *) => string} [failureText] injected failure-text digest (defaults to a local one)
 */
export function classifyFailoverError(report, failureText) {
  if (report && typeof report === 'object') {
    if (report.killReason === 'stall_timeout' || report.killClass === 'stall_timeout') return 'stall_timeout'
  }
  const text = typeof failureText === 'function' ? failureText(report) : defaultFailureText(report)
  if (!text) return null
  // The worker reports its own stall kill in `reason` / `error`, which only survives here as text.
  if (RE_STALL.test(text)) return 'stall_timeout'
  if (RE_CREDIT_402.test(text)) return 'credit_402'
  if (RE_RATE_LIMIT_429.test(text)) return 'rate_limit_429'
  if (RE_SERVICE_503.test(text)) return 'service_503'
  return null
}

/**
 * Whether a first attempt failed because of the ACCOUNT rather than the channel or the model.
 *
 * Those failures are worth retrying on another account of the SAME channel: a spent pool member
 * (`402` / "credit exhausted") and a revoked / expired credential (`401`) say nothing about the
 * channel's other accounts, and switching channel would give up the model and the session affinity
 * for a problem one rotation fixes.
 *
 * @param {*} report
 * @param {(report: *) => string} [failureText] injected failure-text digest
 */
export function classifyAccountExhaustion(report, failureText) {
  if (!report || typeof report !== 'object') return null
  const channelClass = classifyFailoverError(report, failureText)
  if (channelClass === 'credit_402') return channelClass
  const text = typeof failureText === 'function' ? failureText(report) : defaultFailureText(report)
  if (!text) return null
  if (RE_AUTH_401.test(text)) return 'auth_401'
  if (RE_CREDIT_INSUFFICIENT.test(text)) return 'credit_insufficient'
  return null
}

/** Fallback digest when no caller injects the dispatcher's `failureTextOf`. */
function defaultFailureText(report) {
  if (!report || typeof report !== 'object') return ''
  const parts = []
  for (const value of [report.error, report.errors, report.final, report.stderrTail]) {
    if (value === undefined || value === null) continue
    if (typeof value === 'string') parts.push(value)
    else if (typeof value === 'number' || typeof value === 'boolean') parts.push(String(value))
    else {
      try { parts.push(JSON.stringify(value)) } catch (error) {
        // A circular / non-serialisable field carries no usable failure text; skip it.
        void error
      }
    }
  }
  return parts.join('\n')
}

// Named constant exports let tests (and future callers) assert the exact patterns without
// duplicating the literals.
export const FAILOVER_PATTERNS = Object.freeze({
  stall: RE_STALL,
  credit402: RE_CREDIT_402,
  rateLimit429: RE_RATE_LIMIT_429,
  service503: RE_SERVICE_503,
  auth401: RE_AUTH_401,
  creditInsufficient: RE_CREDIT_INSUFFICIENT,
})
