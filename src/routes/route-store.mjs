// Route configuration persistence primitives: locking + atomic writes + YAML AST edits.
//
// Shared by the route model manager and scripts/sync-routes.mjs so channels.json and
// routes/*.yml are never left half-written when two writers (panel tool + sync script) race.
// All primitives build on src/state/json-store.mjs, which already provides the cross-process
// file lock and the temp-file + rename atomic write used for JSON state.

import fs from 'node:fs'
import path from 'node:path'
import {
  withFileLock,
  withFileLockSync,
  writeJsonAtomic,
  readJsonSafe,
} from '../state/json-store.mjs'

import { parseDocument } from 'yaml'

/** Lock file created inside the routes directory while a writer holds the lock. */
const ROUTES_LOCK_NAME = '.routes.lock'

/** Error codes meaning "destination momentarily held" (mirrors json-store.mjs). */
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EAGAIN'])

/** Blocking sleep for the retry loop without allocating a buffer per call. */
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))
function sleepSync(ms) {
  const waitMs = Math.max(1, Math.floor(Number(ms) || 0))
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, waitMs)
  } catch {
    const until = Date.now() + waitMs
    while (Date.now() < until) { /* bounded busy wait */ }
  }
}

/**
 * Run `fn` while holding the cross-process routes lock at `<routesDir>/.routes.lock`.
 * Returns whatever `fn` returns/resolves to; the lock is always released, including on throw.
 * @param {string} routesDir
 * @param {() => any|Promise<any>} fn
 * @param {object} [options] forwarded to withFileLock
 */
export function withRoutesLock(routesDir, fn, options = {}) {
  const lockPath = path.join(path.resolve(String(routesDir || '.')), ROUTES_LOCK_NAME)
  return withFileLock(lockPath, fn, options)
}

/**
 * Synchronous twin of `withRoutesLock()` for callers that cannot await (the route model
 * manager, MCP tools, provider store). Runs `fn` to completion while holding
 * `<routesDir>/.routes.lock`, so a read issued in the same tick as the write observes the
 * fresh bytes and no write is deferred to a microtask that might never run before exit.
 * The lock is always released, including when `fn` throws.
 *
 * @param {string} routesDir
 * @param {() => any} fn synchronous critical section
 * @param {object} [options] forwarded to withFileLockSync
 * @returns {any} whatever `fn` returns
 */
export function withRoutesLockSync(routesDir, fn, options = {}) {
  const lockPath = path.join(path.resolve(String(routesDir || '.')), ROUTES_LOCK_NAME)
  return withFileLockSync(lockPath, fn, options)
}

/**
 * Atomically write arbitrary text (YAML, not JSON) via temp file + fsync + rename, with the
 * same Windows EPERM/EBUSY retry policy as writeJsonAtomic. Readers see either the old
 * complete file or the new complete file, never a partial one.
 *
 * @param {string} filePath destination (parent directories are created)
 * @param {string} text content to write
 * @param {object} [options]
 * @param {number} [options.renameAttempts=3] total rename attempts
 * @param {number} [options.retryMs=20] base delay between retries (linear backoff)
 * @param {number} [options.mode=0o600] temp-file mode (ignored on Windows)
 * @param {boolean} [options.fsync=true] fsync the temp file before rename
 * @returns {string} absolute path written
 */
export function writeTextAtomic(filePath, text, options = {}) {
  const raw = String(filePath ?? '').trim()
  if (!raw) throw new TypeError('writeTextAtomic(): filePath is required')
  if (typeof text !== 'string') {
    throw new TypeError('writeTextAtomic(): text must be a string')
  }
  const {
    renameAttempts = 3,
    retryMs = 20,
    mode = 0o600,
    fsync = true,
  } = options || {}
  const attempts = Math.max(1, Math.floor(Number(renameAttempts) || 3))
  const retryDelay = Number.isFinite(Number(retryMs)) ? Math.max(0, Number(retryMs)) : 20
  const target = path.resolve(raw)
  const dir = path.dirname(target)
  fs.mkdirSync(dir, { recursive: true })

  const tmp = path.join(
    dir,
    `.${path.basename(target)}.${process.pid}.${Date.now().toString(36)}.tmp`,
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
      sleepSync(retryDelay * attempt)
    }
  }
  try { fs.unlinkSync(tmp) } catch { /* best effort cleanup */ }
  throw lastError || new Error(`writeTextAtomic(): rename failed for ${target}`)
}

/**
 * Edit a YAML file using the `yaml` AST so comments, key order and quoting are preserved.
 * The mutator receives the Document (use getIn/setIn/createNode); returning `false` aborts
 * without writing. Writes only when the rendered result actually differs from the original.
 *
 * @param {string} filePath YAML file to edit
 * @param {(doc: import('yaml').Document) => boolean|void} mutator
 * @returns {{ changed: boolean, text: string }} changed=false means no write occurred
 */
export function updateYamlDocument(filePath, mutator) {
  if (typeof mutator !== 'function') {
    throw new TypeError('updateYamlDocument(): mutator must be a function')
  }
  const raw = String(filePath ?? '').trim()
  if (!raw) throw new TypeError('updateYamlDocument(): filePath is required')
  const target = path.resolve(raw)
  const original = fs.readFileSync(target, 'utf8')
  const doc = parseDocument(original)
  if (mutator(doc) === false) return { changed: false, text: original }
  const next = doc.toString()
  if (next === original) return { changed: false, text: original }
  writeTextAtomic(target, next)
  return { changed: true, text: next }
}

/** Read channels.json without throwing (corrupt files are quarantined by readJsonSafe). */
export function readChannelsRegistry(channelsFile) {
  return readJsonSafe(channelsFile, { fallback: { version: 1, channels: [] } })
}

/** Atomically write a channels.json document. */
export function writeChannelsRegistry(channelsFile, data, options = {}) {
  return writeJsonAtomic(channelsFile, data, options)
}
