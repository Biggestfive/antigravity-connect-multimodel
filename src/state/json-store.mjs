// Unified state persistence primitives: atomic JSON writes, non-silent safe reads and a
// cross-process file lock. Zero external dependencies (Node built-ins only).
//
// Why this module exists: several subsystems (route health cooldowns, quota snapshots,
// panel state) each grew their own ad-hoc `.tmp` + `rename` snippet, and every read path
// used to `catch {}` around JSON.parse. Losing a state file is acceptable; losing it
// *silently* is not - a corrupt cooldown table was indistinguishable from an empty one,
// so the only way to debug a "channel became eligible again out of nowhere" report was to
// guess. Everything here therefore either succeeds or reports a structured error, and
// every write lands through a same-directory temporary file followed by an atomic rename
// (on Windows EPERM/EBUSY is retried up to 3 times because antivirus / indexer / another
// process can hold the destination handle open for a few milliseconds).
//
// The three exports are intentionally small and synchronous where it matters:
//   writeJsonAtomic(filePath, data)          -> durable, crash-safe replace
//   readJsonSafe(filePath, { fallback })     -> never throws, quarantines corrupt files
//   withFileLock(lockPath, fn, options)      -> cross-process mutex (async, releases always)
//
// Nothing here touches the filesystem at import time, so importing this module is free.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** Default number of rename attempts (first try + retries) on Windows file-handle conflicts. */
const DEFAULT_RENAME_ATTEMPTS = 3

/** Default delay between rename retries, multiplied by the attempt index. */
const DEFAULT_RENAME_RETRY_MS = 20

/** Error codes that mean "the destination file is momentarily held", never "bad path". */
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EAGAIN'])

/** Error code surfaced when a lock cannot be acquired before its deadline. */
export const LOCK_TIMEOUT_CODE = 'ELOCKTIMEOUT'

/** Reusable 4-byte buffer so the synchronous sleep never allocates per call. */
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

/**
 * Block the current thread for `ms` milliseconds without spinning the CPU.
 * `Atomics.wait` is allowed on the Node.js main thread (unlike in browsers).
 * @param {number} ms
 */
function sleepSync(ms) {
  const waitMs = Math.max(1, Math.floor(Number(ms) || 0))
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, waitMs)
    return
  } catch {
    // Fall through to the bounded busy wait: some hardened runtimes forbid SharedArrayBuffer.
  }
  const until = Date.now() + waitMs
  while (Date.now() < until) { /* bounded busy wait */ }
}

/** @param {number} ms @returns {Promise<void>} */
function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, Math.max(1, Math.floor(Number(ms) || 0))) })
}

/** Compact random suffix used for temp-file / lock-token uniqueness. */
function randomSuffix(bytes = 4) {
  try {
    return crypto.randomBytes(bytes).toString('hex')
  } catch {
    return Math.random().toString(16).slice(2, 2 + bytes * 2).padEnd(bytes * 2, '0')
  }
}

/**
 * Default error reporter: one structured, grep-able line on stderr.
 * Never throws (logging must not be able to break a state write / read).
 * @param {object} info
 * @param {string} info.event
 * @param {string} info.filePath
 * @param {string|null} info.code
 * @param {string} info.message
 * @param {string|null} [info.backupPath]
 * @param {string|null} [info.reason]
 */
function defaultJsonStoreLogger(info) {
  try {
    console.error(`[json-store] ${JSON.stringify(info)}`)
  } catch { /* console may be gone during shutdown */ }
}

/**
 * Normalize a file path, rejecting empty input early with a clear message.
 * @param {string} filePath
 * @param {string} fnName
 * @returns {string} absolute resolved path
 */
function resolveTargetPath(filePath, fnName) {
  const raw = String(filePath ?? '').trim()
  if (!raw) throw new TypeError(`${fnName}(): filePath is required`)
  return path.resolve(raw)
}

/** Serialize the payload exactly like Node's `fs.writeFileSync(tmp, JSON.stringify(...))`. */
function serializeJson(data, fnName) {
  if (typeof data === 'string') return data
  const text = JSON.stringify(data, null, 2)
  if (typeof text !== 'string') {
    throw new TypeError(`${fnName}(): data is not JSON-serializable (got ${typeof data})`)
  }
  return text
}

/**
 * Atomically replace `filePath` with the JSON serialization of `data`.
 *
 * The payload is written to a unique sibling temp file, flushed (`fsync`) and only then
 * renamed over the destination, so a reader either sees the previous complete file or the
 * new complete file - never a half-written one.
 *
 * @param {string} filePath destination file (parent directories are created)
 * @param {any} data JSON-serializable value; a string is written verbatim (pre-serialized)
 * @param {object} [options]
 * @param {number} [options.renameAttempts=3] total rename attempts on Windows EPERM/EBUSY
 * @param {number} [options.retryMs=20] base delay between rename retries (linear backoff)
 * @param {number} [options.mode=0o600] file mode for the temp file (ignored on Windows)
 * @param {boolean} [options.fsync=true] fsync the temp file before the rename
 * @returns {string} the absolute path that was written
 * @throws when the temp file or the rename fails after all retries (temp file is cleaned up)
 */
export function writeJsonAtomic(filePath, data, options = {}) {
  const target = resolveTargetPath(filePath, 'writeJsonAtomic')
  const {
    renameAttempts = DEFAULT_RENAME_ATTEMPTS,
    retryMs = DEFAULT_RENAME_RETRY_MS,
    mode = 0o600,
    fsync = true,
  } = options || {}
  const attempts = Math.max(1, Math.floor(Number(renameAttempts) || DEFAULT_RENAME_ATTEMPTS))
  const retryDelay = Number.isFinite(Number(retryMs)) ? Math.max(0, Number(retryMs)) : DEFAULT_RENAME_RETRY_MS
  const text = serializeJson(data, 'writeJsonAtomic')
  const dir = path.dirname(target)

  // Same directory as the destination: `rename` across volumes is not atomic (and fails).
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(
    dir,
    `.${path.basename(target)}.${process.pid}.${Date.now().toString(36)}.${randomSuffix(3)}.tmp`,
  )

  let fd
  try {
    fd = fs.openSync(tmp, 'wx', mode)
    fs.writeFileSync(fd, text, 'utf8')
    if (fsync) fs.fsyncSync(fd)
  } catch (err) {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* already gone */ } }
    try { fs.unlinkSync(tmp) } catch { /* temp file never created */ }
    throw err
  }
  try { fs.closeSync(fd) } catch { /* close errors surface on the rename below */ }

  let lastError = null
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      fs.renameSync(tmp, target)
      return target
    } catch (err) {
      lastError = err
      const code = err && err.code ? String(err.code) : ''
      if (!RETRYABLE_RENAME_CODES.has(code) || attempt === attempts) break
      // Windows: the destination (or its directory) is held by AV / another process.
      sleepSync(retryDelay * attempt)
    }
  }

  try { fs.unlinkSync(tmp) } catch { /* best effort cleanup */ }
  if (lastError && typeof lastError === 'object') {
    lastError.tmpPath = tmp
    lastError.targetPath = target
    lastError.renameAttempts = attempts
  }
  throw lastError || new Error(`writeJsonAtomic(): rename failed for ${target}`)
}

/**
 * Move (or copy) a corrupt state file aside so the next run starts clean while the
 * damaged bytes stay available for post-mortem debugging.
 * @param {string} filePath
 * @returns {string|null} backup path, or null when even the backup failed
 */
function quarantineCorruptFile(filePath) {
  const stamp = Date.now()
  let candidate = `${filePath}.corrupt.${stamp}`
  for (let i = 1; i < 100 && fs.existsSync(candidate); i += 1) {
    candidate = `${filePath}.corrupt.${stamp}-${i}`
  }
  try {
    fs.renameSync(filePath, candidate)
    return candidate
  } catch {
    // Rename can fail across a mount boundary or on a read-only handle: copy instead and
    // leave the original in place (the caller still gets the fallback value).
    try {
      fs.copyFileSync(filePath, candidate)
      return candidate
    } catch {
      return null
    }
  }
}

/**
 * Read and parse a JSON state file without ever throwing.
 *
 * * missing file (`ENOENT`) -> silent `fallback` (that is the normal first-run case)
 * * unreadable / corrupt JSON -> file is quarantined as `<filePath>.corrupt.<ts>` and the
 *   failure is reported through `onError` (default: structured `console.error` line)
 * * empty file -> `fallback`, reported as `reason: 'empty'` (an interrupted legacy write,
 *   not data loss)
 *
 * @param {string} filePath
 * @param {object} [options]
 * @param {any} [options.fallback=null] value returned whenever no usable JSON was found
 * @param {(info: object) => void} [options.onError] structured error sink
 * @param {boolean} [options.quarantine=true] move corrupt files aside
 * @returns {any} parsed JSON, or `fallback`
 */
export function readJsonSafe(filePath, options = {}) {
  const { fallback = null, onError, quarantine = true } = options || {}
  const report = typeof onError === 'function' ? onError : defaultJsonStoreLogger
  const emit = (info) => {
    try {
      report(info)
    } catch {
      // A throwing handler must not turn a recoverable read into a crash.
      defaultJsonStoreLogger(info)
    }
  }

  let target
  try {
    target = resolveTargetPath(filePath, 'readJsonSafe')
  } catch (err) {
    emit({ event: 'json-store.read-error', filePath: String(filePath ?? ''), code: null, message: String(err && err.message || err), backupPath: null, reason: 'invalid-path' })
    return fallback
  }

  let raw
  try {
    raw = fs.readFileSync(target, 'utf8')
  } catch (err) {
    const code = err && err.code ? String(err.code) : null
    if (code === 'ENOENT' || code === 'ENOTDIR') return fallback
    emit({
      event: 'json-store.read-error',
      filePath: target,
      code,
      message: String(err && err.message || err),
      backupPath: null,
      reason: 'read-failed',
    })
    return fallback
  }

  if (!raw.trim()) {
    emit({
      event: 'json-store.read-error',
      filePath: target,
      code: null,
      message: 'state file is empty',
      backupPath: null,
      reason: 'empty',
    })
    return fallback
  }

  try {
    return JSON.parse(raw)
  } catch (err) {
    const backupPath = quarantine ? quarantineCorruptFile(target) : null
    emit({
      event: 'json-store.corrupt',
      filePath: target,
      code: err && err.code ? String(err.code) : 'EJSONPARSE',
      message: String(err && err.message || err),
      backupPath,
      reason: 'invalid-json',
    })
    return fallback
  }
}

/** Best-effort liveness probe used to reclaim locks left by a dead process. */
function isProcessAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  if (n === process.pid) return true
  try {
    process.kill(n, 0)
    return true
  } catch (err) {
    // EPERM: the process exists but belongs to another user / elevated context.
    return !!(err && err.code === 'EPERM')
  }
}

/** Parse a lock file body into `{ pid, ts, token }` (all fields optional). */
function parseLockBody(raw) {
  try {
    const parsed = JSON.parse(String(raw || ''))
    if (!parsed || typeof parsed !== 'object') return null
    return parsed
  } catch {
    return null
  }
}

/**
 * Try to reclaim a lock file that its owner abandoned.
 *
 * A lock is stale when its `ts` is older than `staleMs` (clock based, robust against PID
 * reuse) or when the recorded PID is provably dead (crash based, faster on restart).
 *
 * @param {string} lockPath
 * @param {number} staleMs
 * @returns {boolean} true when the lock file was removed and the caller should retry
 */
function reclaimStaleLock(lockPath, staleMs) {
  let raw
  try {
    raw = fs.readFileSync(lockPath, 'utf8')
  } catch (err) {
    // Vanished between the EEXIST and this read: retry immediately.
    return !!(err && err.code === 'ENOENT')
  }
  const info = parseLockBody(raw)
  let ts = Number(info && info.ts)
  if (!Number.isFinite(ts)) {
    // Truncated / hand-written lock file: fall back to its mtime so a crashed writer
    // cannot pin the lock forever just because its body is unparsable.
    try { ts = fs.statSync(lockPath).mtimeMs } catch { ts = NaN }
  }
  const owner = Number(info && info.pid)
  const age = Number.isFinite(ts) ? Date.now() - ts : null
  const expiredByTime = age !== null && staleMs > 0 && age > staleMs
  const ownerDead = Number.isInteger(owner) && owner > 0 && !isProcessAlive(owner)
  if (!expiredByTime && !ownerDead) return false
  try {
    fs.unlinkSync(lockPath)
    return true
  } catch {
    return false
  }
}

/**
 * Release a lock only when this call still owns it (a stale reclaim by another process
 * may have replaced the file in the meantime).
 * @param {string} lockPath
 * @param {string} ownedBody raw JSON exactly as written on acquisition
 */
function releaseLock(lockPath, ownedBody) {
  let current = null
  try {
    current = fs.readFileSync(lockPath, 'utf8')
  } catch (err) {
    // Already gone: another process reclaimed it as stale, nothing to release.
    if (!err || err.code === 'ENOENT') return false
    // Unreadable but present (permissions): still try the unlink below.
  }
  if (current !== null && current !== ownedBody) return false
  try {
    fs.unlinkSync(lockPath)
    return true
  } catch {
    return false
  }
}

/**
 * Run `fn` while holding a cross-process exclusive lock at `lockPath`.
 *
 * Acquisition uses `fs.openSync(lockPath, 'wx')`, which is atomic on every platform
 * (O_CREAT|O_EXCL). The lock file holds `{ pid, ts, token }` so another process can tell
 * a live holder from a crashed one; stale locks are reclaimed automatically.
 * The lock is always released - including when `fn` throws - and `fn` may be sync or async.
 *
 * @template T
 * @param {string} lockPath
 * @param {() => T|Promise<T>} fn critical section
 * @param {object} [options]
 * @param {number} [options.timeoutMs=5000] give up (throw `ELOCKTIMEOUT`) after this long
 * @param {number} [options.staleMs=30000] age after which an abandoned lock is reclaimed
 * @param {number} [options.retryMs=25] poll interval while the lock is held elsewhere
 * @returns {Promise<T>} whatever `fn` returns / resolves to
 * @throws {Error & { code: string, lockPath: string }} `ELOCKTIMEOUT` on deadline
 */
export async function withFileLock(lockPath, fn, options = {}) {
  if (typeof fn !== 'function') {
    throw new TypeError('withFileLock(): fn must be a function')
  }
  const target = resolveTargetPath(lockPath, 'withFileLock')
  const {
    timeoutMs = 5000,
    staleMs = 30000,
    retryMs = 25,
  } = options || {}
  const limit = Number.isFinite(Number(timeoutMs)) ? Math.max(0, Number(timeoutMs)) : 5000
  const stale = Number.isFinite(Number(staleMs)) ? Math.max(0, Number(staleMs)) : 30000
  const pollMs = Number.isFinite(Number(retryMs)) ? Math.max(1, Number(retryMs)) : 25

  fs.mkdirSync(path.dirname(target), { recursive: true })
  const ownedBody = JSON.stringify({
    pid: process.pid,
    ts: Date.now(),
    token: `${process.pid}-${Date.now().toString(36)}-${randomSuffix(4)}`,
  })
  const deadline = Date.now() + limit

  for (;;) {
    let fd
    let created = false
    try {
      fd = fs.openSync(target, 'wx', 0o600)
      created = true
      try {
        fs.writeFileSync(fd, ownedBody, 'utf8')
      } finally {
        try { fs.closeSync(fd) } catch { /* rename/read still works without it */ }
      }
      break
    } catch (err) {
      if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* not ours */ } }
      // We created the file but failed to stamp it: remove it, an unowned lock would
      // only block everyone until it goes stale.
      if (created) { try { fs.unlinkSync(target) } catch { /* already gone */ } }
      if (!err || err.code !== 'EEXIST') {
        // Missing parent, permission problem, read-only volume: not a contention case.
        throw err
      }
      // Someone holds the lock. Reclaim it when its owner is gone, otherwise poll.
      if (reclaimStaleLock(target, stale)) continue
      if (Date.now() >= deadline) {
        const timeoutErr = new Error(
          `withFileLock(): timed out after ${limit}ms waiting for lock ${target}`,
        )
        timeoutErr.code = LOCK_TIMEOUT_CODE
        timeoutErr.lockPath = target
        timeoutErr.timeoutMs = limit
        throw timeoutErr
      }
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())))
    }
  }

  try {
    return await fn()
  } finally {
    releaseLock(target, ownedBody)
  }
}

/**
 * Synchronous cross-process file lock — the blocking twin of `withFileLock()`.
 *
 * Some callers (the route model manager, MCP tools and provider store) expose a strictly
 * synchronous API and cannot `await` the async lock. Queueing their writes behind a promise
 * meant a read issued in the same tick still saw the *old* bytes, and a process that exited
 * before the microtask queue drained could lose the write entirely. This variant blocks the
 * calling thread instead: the critical section runs to completion before the function returns,
 * so the next read (even in the same tick) observes the fresh value and nothing is deferred.
 *
 * Acquisition still uses `fs.openSync(lockPath, 'wx')` (atomic O_CREAT|O_EXCL on every
 * platform); contention is handled with `Atomics.wait` on a shared 4-byte buffer so the
 * waiting thread sleeps instead of spinning. Stale locks (dead owner / expired timestamp) are
 * reclaimed through the same `reclaimStaleLock()` helper as the async variant, and the lock is
 * always released in `finally`, including when `fn` throws.
 *
 * @template T
 * @param {string} lockPath
 * @param {() => T} fn synchronous critical section
 * @param {object} [options]
 * @param {number} [options.timeoutMs=5000] give up (throw `ELOCKTIMEOUT`) after this long
 * @param {number} [options.staleMs=30000] age after which an abandoned lock is reclaimed
 * @param {number} [options.retryMs=15] sleep interval while the lock is held elsewhere
 * @returns {T} whatever `fn` returns
 * @throws {Error & { code: string, lockPath: string }} `ELOCKTIMEOUT` on deadline
 */
export function withFileLockSync(lockPath, fn, options = {}) {
  if (typeof fn !== 'function') {
    throw new TypeError('withFileLockSync(): fn must be a function')
  }
  const target = resolveTargetPath(lockPath, 'withFileLockSync')
  const {
    timeoutMs = 5000,
    staleMs = 30000,
    retryMs = 15,
  } = options || {}
  const limit = Number.isFinite(Number(timeoutMs)) ? Math.max(0, Number(timeoutMs)) : 5000
  const stale = Number.isFinite(Number(staleMs)) ? Math.max(0, Number(staleMs)) : 30000
  const pollMs = Number.isFinite(Number(retryMs)) ? Math.max(1, Number(retryMs)) : 15

  fs.mkdirSync(path.dirname(target), { recursive: true })
  const ownedBody = JSON.stringify({
    pid: process.pid,
    ts: Date.now(),
    token: `${process.pid}-${Date.now().toString(36)}-${randomSuffix(4)}`,
  })
  const deadline = Date.now() + limit

  for (;;) {
    let fd
    let created = false
    try {
      fd = fs.openSync(target, 'wx', 0o600)
      created = true
      try {
        fs.writeFileSync(fd, ownedBody, 'utf8')
      } finally {
        try { fs.closeSync(fd) } catch { /* rename/read still works without it */ }
      }
      break
    } catch (err) {
      if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* not ours */ } }
      if (created) { try { fs.unlinkSync(target) } catch { /* already gone */ } }
      if (!err || err.code !== 'EEXIST') {
        // Missing parent, permission problem, read-only volume: not a contention case.
        throw err
      }
      if (reclaimStaleLock(target, stale)) continue
      if (Date.now() >= deadline) {
        const timeoutErr = new Error(
          `withFileLockSync(): timed out after ${limit}ms waiting for lock ${target}`,
        )
        timeoutErr.code = LOCK_TIMEOUT_CODE
        timeoutErr.lockPath = target
        timeoutErr.timeoutMs = limit
        throw timeoutErr
      }
      // Block this thread until the next poll instead of busy-spinning.
      sleepSync(Math.min(pollMs, Math.max(1, deadline - Date.now())))
    }
  }

  try {
    return fn()
  } finally {
    releaseLock(target, ownedBody)
  }
}
