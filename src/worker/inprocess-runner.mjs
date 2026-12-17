// ---------------------------------------------------------------------------
// In-process worker runner — the clean call facade for `server.mjs`.
//
// The old dispatch chain was three hops:
//   MCP server -> spawn(node scripts/dsh-worker.mjs) -> spawn(dsh CLI)
//
// `runDshWorker()` (scripts/dsh-worker.mjs) removed the middle *process*: it can
// be imported and called directly, leaving two hops:
//   MCP server -> spawn(dsh CLI)
//
// This module is the adapter `server.mjs` uses to call that function. It:
//   * maps the server's `runWorker(input)` shape onto `runDshWorker(options)`;
//   * forwards the worker's progress ticks to the server's watchdog
//     (`onProgress`) without leaking process-level signal listeners;
//   * owns an AbortController so cancellation and a host-level timeout are
//     expressed as a standard AbortSignal (the worker graceful-stop path);
//   * exposes `shouldUseInProcessWorker()` so an operator can force the legacy
//     spawned-worker path with `NEON_DSH_SPAWN_WORKER=1`.
//
// Node built-ins + the local worker module only; no globals are mutated.
// ---------------------------------------------------------------------------

import path from 'node:path'
import { runDshWorker } from '../../scripts/dsh-worker.mjs'
import { classifyWatchdogKill } from './watchdog.mjs'

const SPAWN_FLAG = 'NEON_DSH_SPAWN_WORKER'

/** True when Node can host the worker in-process on this platform. */
function isPlatformSupported() {
  if (typeof AbortController !== 'function') return false
  if (typeof process === 'undefined' || !process.versions || !process.versions.node) return false
  const [major] = String(process.versions.node).split('.').map(Number)
  // AbortController became a global in Node 15; the worker needs it for cancel.
  if (!Number.isFinite(major) || major < 16) return false
  const supported = new Set(['win32', 'darwin', 'linux', 'freebsd', 'openbsd', 'aix', 'sunos'])
  return supported.has(process.platform)
}

/**
 * Whether `server.mjs` should call the worker in-process instead of spawning it.
 *
 * Defaults to true. Set `NEON_DSH_SPAWN_WORKER=1` (also `true` / `yes`) to fall
 * back to the original child-node worker for debugging or constrained hosts.
 * A platform without a usable AbortController also falls back.
 *
 * @param {object} [envObj] environment to inspect (defaults to `process.env`)
 * @returns {boolean}
 */
export function shouldUseInProcessWorker(envObj = process.env) {
  if (!isPlatformSupported()) return false
  const env = (envObj && typeof envObj === 'object') ? envObj : process.env
  const raw = String(env[SPAWN_FLAG] || '').trim().toLowerCase()
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return false
  return true
}

/**
 * Map the server's worker input + context onto `runDshWorker` options.
 * Explicit values in `ctx` always win over ambient `process.env`.
 */
export function buildOptions(input, ctx) {
  const inp = (input && typeof input === 'object') ? input : {}
  const c = (ctx && typeof ctx === 'object') ? ctx : {}
  const first = (...values) => {
    for (const value of values) {
      if (value !== undefined && value !== null && value !== '') return value
    }
    return undefined
  }
  const resolveIfNeeded = (value) => (typeof value === 'string' && value.trim() ? path.resolve(value) : undefined)

  const options = {}
  const assign = (key, value) => {
    if (value !== undefined) options[key] = value
  }

  assign('workDir', resolveIfNeeded(first(inp.workDir, c.workDir)))
  assign('task', first(inp.task, c.task))
  assign('taskFile', resolveIfNeeded(first(inp.taskFile, c.taskFile)))
  assign('sessionId', first(inp.sessionId, c.sessionId))
  assign('route', first(inp.route, c.route))
  assign('model', first(inp.model, c.model))
  assign('thinkingEffort', first(inp.thinkingEffort, c.thinkingEffort))
  assign('contextWindow', first(inp.contextWindow, c.contextWindow))
  assign('overlayFile', resolveIfNeeded(first(inp.overlayFile, c.overlayFile)))
  assign('noContract', first(inp.noContract, c.noContract))
  assign('dryRun', first(inp.dryRun, c.dryRun))
  // Optional scan scope. Accept a string array (or a JSON/comma string from
  // MCP-style callers) and forward it so the worker can limit `git status`.
  const rawAllow = first(inp.allowPaths, c.allowPaths)
  if (rawAllow !== undefined) {
    let allowPaths = rawAllow
    if (typeof allowPaths === 'string') {
      const text = allowPaths.trim()
      if (text.startsWith('[')) {
        try { allowPaths = JSON.parse(text) } catch { allowPaths = text.split(/[,;]/) }
      } else {
        allowPaths = text.split(/[,;]/)
      }
    }
    if (Array.isArray(allowPaths)) {
      assign('allowPaths', allowPaths.map((v) => String(v || '').trim()).filter(Boolean))
    }
  }

  // Path wiring: server.mjs resolves these once at startup; pass them through
  // so the worker does not have to guess (and never rewrites process.env).
  assign('statusFile', resolveIfNeeded(first(inp.statusFile, c.statusFile)))
  assign('routesDir', resolveIfNeeded(first(inp.routesDir, c.routesDir)))
  assign('dataDir', resolveIfNeeded(first(inp.dataDir, c.dataDir)))
  assign('logDir', resolveIfNeeded(first(inp.logDir, c.logDir)))
  assign('desktopHome', resolveIfNeeded(first(inp.desktopHome, c.desktopHome)))
  assign('dshHome', resolveIfNeeded(first(inp.dshHome, c.dshHome)))
  assign('dshRoot', resolveIfNeeded(first(inp.dshRoot, c.dshRoot)))
  assign('dshBin', first(inp.dshBin, c.dshBin))

  // Watchdog knobs: the worker owns its own watchdog; these are forwarded as-is.
  for (const key of [
    'timeoutMs', 'softDeadlineMs', 'graceExtensionMs', 'stallTimeoutMs', 'maxToolCalls',
  ]) {
    const value = first(inp[key], c[key])
    if (typeof value === 'number' || typeof value === 'string') assign(key, value)
  }

  return options
}

/**
 * Guarantee the worker report carries the same watchdog outcome fields as the
 * server.mjs legacy spawn path:
 *   killed (boolean), killReason, killClass, stallDetected, budgetExceeded.
 *
 * `runDshWorker()` supplies these on a real run; dryRun returns early without
 * them, and a defensive adapter must not assume every worker version does.
 * Existing truthy values are preserved (the worker is authoritative); only
 * missing fields are filled in.
 *
 * @param {object} report
 * @returns {object}
 */
export function normalizeWorkerWatchdogReport(report) {
  const out = (report && typeof report === 'object') ? report : {}
  const watchdogState = (out.watchdog && typeof out.watchdog === 'object') ? out.watchdog : null
  const killed = Boolean(
    out.killed
    || (watchdogState && watchdogState.killed)
    || out.killReason
    || out.interrupted,
  )
  const killReason = out.killReason || (watchdogState && watchdogState.killReason) || null
  const killClass = out.killClass || classifyWatchdogKill(killReason) || null
  if (out.killed === undefined) out.killed = killed
  if (out.killReason === undefined) out.killReason = killReason
  if (out.killClass === undefined) out.killClass = killClass
  if (out.stallDetected === undefined) out.stallDetected = Boolean(killClass === 'stall_timeout')
  if (out.budgetExceeded === undefined) out.budgetExceeded = Boolean(killClass === 'budget_exceeded')
  return out
}

/**
 * Call the worker in-process with watchdog progress + AbortSignal control.
 *
 * @param {object} input the same object `runWorker(input)` receives in server.mjs
 * @param {{
 *   onProgress?: (progress: object) => void,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   abortReason?: string,
 *   [key: string]: any,
 * }} [ctx] adapter context (paths, callbacks, host-level cancellation)
 * @returns {Promise<object>} the worker report object
 */
export async function runWorkerInProcess(input = {}, ctx = {}) {
  const c = (ctx && typeof ctx === 'object') ? ctx : {}
  const controller = new AbortController()
  const listeners = []
  let timer = null

  // Chain an external cancellation signal (job cancel / deep cancel) into the
  // controller. Registering on the caller's signal is side-effect free and is
  // always torn down in `finally`.
  const externalSignal = c.signal || (input && input.signal) || null
  if (externalSignal && typeof externalSignal.addEventListener === 'function') {
    const forward = () => controller.abort(c.abortReason || (externalSignal.reason ?? 'aborted'))
    listeners.push([externalSignal, forward])
    if (externalSignal.aborted) forward()
    else externalSignal.addEventListener('abort', forward)
  }

  // Optional host-level backstop. The worker's own watchdog is authoritative;
  // this only exists for callers that explicitly ask for an outer deadline.
  const hostTimeoutMs = Number(c.timeoutMs)
  if (Number.isFinite(hostTimeoutMs) && hostTimeoutMs > 0) {
    timer = setTimeout(() => controller.abort(c.abortReason || 'host_timeout'), hostTimeoutMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  try {
    const hooks = {
      signal: controller.signal,
      onProgress: typeof c.onProgress === 'function'
        ? c.onProgress
        : (typeof (input || {}).onProgress === 'function' ? input.onProgress : undefined),
    }
    return await runDshWorker(buildOptions(input, c), hooks)
      .then(normalizeWorkerWatchdogReport)
  } finally {
    if (timer !== null) clearTimeout(timer)
    for (const [source, fn] of listeners) {
      try { source.removeEventListener('abort', fn) } catch { /* ignore */ }
    }
  }
}

export default { runWorkerInProcess, shouldUseInProcessWorker, normalizeWorkerWatchdogReport }
