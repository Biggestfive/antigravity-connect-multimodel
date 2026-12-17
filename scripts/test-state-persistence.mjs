#!/usr/bin/env node
// State persistence + cross-process locking regression suite.
//
// Covers:
//   1. src/state/json-store.mjs   - atomic write, Windows EPERM retry, non-silent corrupt
//                                   read + quarantine, file-lock mutex / stale reclaim
//   2. src/routes/health-cooldown.mjs - opt-in cooldown persistence across a restart,
//                                   expired / malformed state rejection, clearAll / flush
//
// Everything runs against a temp directory made with fs.mkdtempSync; no real DSH home, no
// network, no long sleeps (the lock tests use short timeouts on purpose).

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import {
  readJsonSafe,
  withFileLock,
  writeJsonAtomic,
  LOCK_TIMEOUT_CODE,
} from '../src/state/json-store.mjs'
import { createRouteHealthTracker } from '../src/routes/health-cooldown.mjs'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-state-persist-'))
after(() => { fs.rmSync(tmpRoot, { recursive: true, force: true }) })

let tmpSeq = 0
/** Fresh temp directory per test. */
function tmpDir(label) {
  tmpSeq += 1
  const dir = path.join(tmpRoot, `${label}-${tmpSeq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

/** Files left in a directory (used to prove temp files are always cleaned up). */
function listDir(dir) {
  return fs.readdirSync(dir).filter(Boolean)
}

// ---------------------------------------------------------------------------
// 1. writeJsonAtomic
// ---------------------------------------------------------------------------

test('writeJsonAtomic creates parent directories and leaves no temp files behind', () => {
  const dir = tmpDir('atomic-create')
  const target = path.join(dir, 'deep', 'nested', 'state.json')
  const written = writeJsonAtomic(target, { a: 1, zh: '中文状态', nested: { ok: true } })

  assert.equal(written, path.resolve(target), 'returns the absolute path it wrote')
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { a: 1, zh: '中文状态', nested: { ok: true } })
  assert.deepEqual(listDir(path.dirname(target)), ['state.json'], 'the temp file was renamed, not left behind')
})

test('writeJsonAtomic replaces an existing file atomically', () => {
  const dir = tmpDir('atomic-replace')
  const target = path.join(dir, 'state.json')
  writeJsonAtomic(target, { version: 1, items: [1, 2, 3] })
  writeJsonAtomic(target, { version: 2, items: [] })

  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { version: 2, items: [] })
  assert.deepEqual(listDir(dir), ['state.json'])
})

test('writeJsonAtomic retries the rename on Windows EPERM/EBUSY and then succeeds', () => {
  const dir = tmpDir('atomic-retry')
  const target = path.join(dir, 'state.json')
  const realRename = fs.renameSync
  let attempts = 0
  // Antivirus / the indexer holding the destination is the classic Windows EPERM case.
  fs.renameSync = (...args) => {
    attempts += 1
    if (attempts <= 2) {
      const err = new Error('EPERM: operation not permitted, rename')
      err.code = 'EPERM'
      throw err
    }
    return realRename(...args)
  }
  try {
    writeJsonAtomic(target, { retried: true }, { retryMs: 1 })
  } finally {
    fs.renameSync = realRename
  }
  assert.equal(attempts, 3, 'the rename was attempted three times (1 try + 2 retries)')
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { retried: true })
  assert.deepEqual(listDir(dir), ['state.json'])
})

test('writeJsonAtomic gives up after three attempts, cleans the temp file and throws', () => {
  const dir = tmpDir('atomic-fail')
  const target = path.join(dir, 'state.json')
  const realRename = fs.renameSync
  let attempts = 0
  fs.renameSync = () => {
    attempts += 1
    const err = new Error('EBUSY: resource busy or locked, rename')
    err.code = 'EBUSY'
    throw err
  }
  let thrown = null
  try {
    writeJsonAtomic(target, { never: true }, { retryMs: 1 })
  } catch (err) {
    thrown = err
  } finally {
    fs.renameSync = realRename
  }
  assert.ok(thrown, 'the failure is surfaced, not swallowed')
  assert.equal(thrown.code, 'EBUSY')
  assert.equal(thrown.renameAttempts, 3)
  assert.equal(thrown.targetPath, path.resolve(target))
  assert.equal(attempts, 3)
  assert.equal(fs.existsSync(target), false, 'no partial destination file was left behind')
  assert.deepEqual(listDir(dir), [], 'the temp file was removed')
})

test('writeJsonAtomic rejects a non-serializable payload instead of writing junk', () => {
  const dir = tmpDir('atomic-undefined')
  const target = path.join(dir, 'state.json')
  assert.throws(() => writeJsonAtomic(target, undefined), /not JSON-serializable/)
  assert.equal(fs.existsSync(target), false)
})

// ---------------------------------------------------------------------------
// 2. readJsonSafe
// ---------------------------------------------------------------------------

test('readJsonSafe returns the fallback silently when the file does not exist', () => {
  const dir = tmpDir('read-missing')
  const errors = []
  const missing = path.join(dir, 'nope.json')
  assert.equal(readJsonSafe(missing, { fallback: null, onError: (i) => errors.push(i) }), null)
  assert.deepEqual(readJsonSafe(missing, { fallback: { seed: true } }), { seed: true })
  assert.deepEqual(errors, [], 'a first run is not an error')
})

test('readJsonSafe parses valid JSON and accepts a missing options bag', () => {
  const dir = tmpDir('read-valid')
  const target = path.join(dir, 'state.json')
  writeJsonAtomic(target, { entries: [{ key: 'a' }], zh: '恢复' })
  assert.deepEqual(readJsonSafe(target), { entries: [{ key: 'a' }], zh: '恢复' })
})

test('readJsonSafe quarantines corrupt JSON, reports it and returns the fallback', () => {
  const dir = tmpDir('read-corrupt')
  const target = path.join(dir, 'state.json')
  const damaged = '{ "entries": [ {"untilMs": }'
  fs.writeFileSync(target, damaged, 'utf8')

  const errors = []
  const fallback = { entries: [] }
  const result = readJsonSafe(target, { fallback, onError: (info) => errors.push(info) })

  assert.deepEqual(result, fallback, 'the caller gets its fallback, not a throw')
  assert.equal(errors.length, 1)
  assert.equal(errors[0].event, 'json-store.corrupt')
  assert.equal(errors[0].reason, 'invalid-json')
  assert.equal(errors[0].filePath, path.resolve(target))

  const backups = listDir(dir).filter((name) => name.includes('.corrupt.'))
  assert.equal(backups.length, 1, 'exactly one quarantine copy was written')
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), damaged, 'the damaged bytes are preserved')
  assert.equal(fs.existsSync(target), false, 'the corrupt file no longer occupies the state path')
  // A second read is now the ordinary "no state yet" case.
  const second = []
  assert.deepEqual(readJsonSafe(target, { fallback, onError: (i) => second.push(i) }), fallback)
  assert.deepEqual(second, [])
})

test('readJsonSafe treats an empty file as "no state", not as corruption', () => {
  const dir = tmpDir('read-empty')
  const target = path.join(dir, 'state.json')
  fs.writeFileSync(target, '   \n', 'utf8')
  const errors = []
  assert.equal(readJsonSafe(target, { fallback: 'FB', onError: (i) => errors.push(i) }), 'FB')
  assert.equal(errors.length, 1)
  assert.equal(errors[0].reason, 'empty')
  assert.deepEqual(listDir(dir), ['state.json'], 'nothing to quarantine for an empty file')
})

test('readJsonSafe reports unreadable paths (EISDIR) instead of pretending they are missing', () => {
  const dir = tmpDir('read-eisdir')
  const errors = []
  assert.equal(readJsonSafe(dir, { fallback: 'FB', onError: (i) => errors.push(i) }), 'FB')
  assert.equal(errors.length, 1)
  assert.equal(errors[0].reason, 'read-failed')
  assert.ok(errors[0].code, 'the underlying errno is reported')
})

test('readJsonSafe falls back to a structured console.error when no handler is given', () => {
  const dir = tmpDir('read-default-handler')
  const target = path.join(dir, 'state.json')
  fs.writeFileSync(target, 'garbage', 'utf8')
  const lines = []
  const original = console.error
  console.error = (...args) => { lines.push(args.join(' ')) }
  try {
    assert.equal(readJsonSafe(target), null)
  } finally {
    console.error = original
  }
  assert.equal(lines.length, 1, 'silence was the bug being fixed: exactly one report')
  assert.match(lines[0], /^\[json-store\] \{/)
  const info = JSON.parse(lines[0].replace('[json-store] ', ''))
  assert.equal(info.event, 'json-store.corrupt')
  assert.match(String(info.backupPath), /\.corrupt\./)
})

// ---------------------------------------------------------------------------
// 3. withFileLock
// ---------------------------------------------------------------------------

test('withFileLock excludes a second contender until the holder releases', async () => {
  const dir = tmpDir('lock-mutex')
  const lockPath = path.join(dir, 'health.lock')
  let entered = false

  const value = await withFileLock(lockPath, async () => {
    entered = true
    const body = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    assert.equal(body.pid, process.pid, 'the holder is recorded by pid')
    assert.equal(typeof body.ts, 'number', 'the acquisition time is recorded for stale detection')
    assert.equal(typeof body.token, 'string')

    await assert.rejects(
      () => withFileLock(lockPath, () => { throw new Error('must never run') }, { timeoutMs: 150, retryMs: 10 }),
      (err) => {
        assert.equal(err.code, LOCK_TIMEOUT_CODE)
        assert.equal(err.lockPath, lockPath)
        return true
      },
      'a concurrent acquisition must time out, never enter the critical section',
    )
    return 'critical-result'
  }, { timeoutMs: 2000 })

  assert.equal(value, 'critical-result', 'the critical section result is passed through')
  assert.equal(entered, true)
  assert.equal(fs.existsSync(lockPath), false, 'the lock is released after the happy path')

  // ...and immediately acquirable again.
  assert.equal(await withFileLock(lockPath, () => 'again', { timeoutMs: 500 }), 'again')
  assert.equal(fs.existsSync(lockPath), false)
})

test('withFileLock releases the lock when the critical section throws', async () => {
  const dir = tmpDir('lock-throw')
  const lockPath = path.join(dir, 'health.lock')
  await assert.rejects(
    () => withFileLock(lockPath, () => { throw new Error('boom') }, { timeoutMs: 500 }),
    /boom/,
  )
  assert.equal(fs.existsSync(lockPath), false, 'a throwing critical section must not leak the lock')
  assert.equal(await withFileLock(lockPath, () => 'ok', { timeoutMs: 500 }), 'ok')
})

test('withFileLock reclaims a stale lock by age and by dead pid', async () => {
  const dir = tmpDir('lock-stale')

  // (a) old timestamp + dead pid: classic "the process was killed mid-write".
  const agedLock = path.join(dir, 'aged.lock')
  fs.writeFileSync(agedLock, JSON.stringify({ pid: 999_999, ts: Date.now() - 60_000, token: 'old' }), 'utf8')
  const startedAt = Date.now()
  assert.equal(
    await withFileLock(agedLock, () => 'reclaimed', { timeoutMs: 500, staleMs: 1_000, retryMs: 10 }),
    'reclaimed',
  )
  assert.ok(Date.now() - startedAt < 450, 'the stale lock is reclaimed at once, not waited out')
  assert.equal(fs.existsSync(agedLock), false)

  // (b) fresh timestamp but the owner process is gone.
  const deadOwnerLock = path.join(dir, 'dead-owner.lock')
  fs.writeFileSync(deadOwnerLock, JSON.stringify({ pid: 999_999, ts: Date.now(), token: 'dead' }), 'utf8')
  assert.equal(
    await withFileLock(deadOwnerLock, () => 'reclaimed-again', { timeoutMs: 500, staleMs: 60_000 }),
    'reclaimed-again',
  )
  assert.equal(fs.existsSync(deadOwnerLock), false)

  // (c) unparsable body (truncated write): reclaimed by mtime once it looks abandoned.
  const garbageLock = path.join(dir, 'garbage.lock')
  fs.writeFileSync(garbageLock, '{ truncated', 'utf8')
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(garbageLock, old, old)
  assert.equal(
    await withFileLock(garbageLock, () => 'reclaimed-garbage', { timeoutMs: 500, staleMs: 1_000 }),
    'reclaimed-garbage',
  )
  assert.equal(fs.existsSync(garbageLock), false)
})

test('withFileLock serializes real concurrent work (no interleaving)', async () => {
  const dir = tmpDir('lock-serialize')
  const lockPath = path.join(dir, 'counter.lock')
  const stateFile = path.join(dir, 'counter.json')
  writeJsonAtomic(stateFile, { value: 0 })

  const increment = async () => withFileLock(lockPath, async () => {
    const current = readJsonSafe(stateFile, { fallback: { value: 0 } })
    await sleep(5) // widen the read-modify-write window
    writeJsonAtomic(stateFile, { value: current.value + 1 })
  }, { timeoutMs: 5000, retryMs: 5 })

  await Promise.all(Array.from({ length: 6 }, () => increment()))
  assert.equal(readJsonSafe(stateFile).value, 6, 'every increment was applied exactly once')
  assert.equal(fs.existsSync(lockPath), false)
})

// ---------------------------------------------------------------------------
// 4. health-cooldown persistence
// ---------------------------------------------------------------------------

test('route health stays pure memory when no persistPath is given', () => {
  const tracker = createRouteHealthTracker()
  assert.equal(tracker.persistPath, null)
  assert.equal(tracker.restoredEntryCount, 0)
  assert.equal(tracker.flush(), false, 'flush is a no-op without a state file')
  const entry = tracker.markFailure('memory-only', 'credit_402')
  assert.equal(entry.cooling, true)
  assert.equal(tracker.shouldSkipRoute('memory-only').skip, true)
  assert.equal(tracker.lastPersistError(), null)
})

test('cooldowns survive a tracker restart (route + model level)', () => {
  const dir = tmpDir('health-restart')
  const file = path.join(dir, 'route-health.json')

  const first = createRouteHealthTracker({ persistPath: file })
  assert.equal(first.restoredEntryCount, 0)
  first.markFailure({ route: 'workbuddy', model: 'deepseek-v4.1-flash' }, 'credit_402', 'HTTP 402')

  const payload = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(payload.version, 1)
  assert.equal(typeof payload.savedAt, 'string')
  const keys = payload.entries.map((e) => e.key).sort()
  assert.deepEqual(keys, ['workbuddy', 'workbuddy/deepseek-v4.1-flash'])
  const channelEntry = payload.entries.find((e) => e.key === 'workbuddy')
  assert.equal(channelEntry.reason, 'credit_402')
  assert.equal(channelEntry.failures, 1)
  assert.equal(channelEntry.lastDetail, 'HTTP 402')
  assert.ok(channelEntry.untilMs > Date.now(), 'the absolute expiry is persisted, not a remaining ms')

  // Simulate a restart: brand new tracker, same state file.
  const second = createRouteHealthTracker({ persistPath: file })
  assert.equal(second.restoredEntryCount, 2)
  const skip = second.shouldSkipRoute('workbuddy', 'deepseek-v4.1-flash')
  assert.equal(skip.skip, true, 'the 402 park survived the restart')
  assert.equal(skip.reason, 'credit_402')
  assert.ok(Math.abs(skip.retryAfterMs - 300_000) < 5_000, 'the remaining window is close to the original 5 min')
  const snapshot = second.snapshot()
  assert.equal(snapshot.find((s) => s.key === 'workbuddy').level, 'route')
  assert.equal(snapshot.find((s) => s.key === 'workbuddy/deepseek-v4.1-flash').level, 'model')
})

test('restoring a state file ignores expired, malformed and foreign entries', () => {
  const dir = tmpDir('health-sanitize')
  const file = path.join(dir, 'route-health.json')
  const now = Date.now()
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    entries: [
      { key: 'good-route', route: 'good-route', model: '', untilMs: now + 60_000, reason: 'rate_429', cooldownMs: 90_000, failures: 3 },
      // Expired: the park elapsed while the process was down.
      { key: 'expired-route', route: 'expired-route', untilMs: now - 1_000, reason: 'credit_402', cooldownMs: 300_000 },
      // NaN / non-numeric expiry would otherwise poison the map forever.
      { key: 'bad-until', route: 'bad-until', untilMs: 'soon' },
      // key does not match route/model: refuse rather than alias two channels together.
      { key: 'evil-key', route: 'good-route-2', untilMs: now + 60_000 },
      { route: '', untilMs: now + 60_000 },
      null,
      'nonsense',
    ],
  }), 'utf8')

  const tracker = createRouteHealthTracker({ persistPath: file })
  assert.equal(tracker.restoredEntryCount, 1)
  assert.equal(tracker.shouldSkipRoute('good-route').skip, true)
  assert.equal(tracker.shouldSkipRoute('good-route').reason, 'rate_429')
  assert.equal(tracker.snapshot()[0].failures, 3)
  assert.equal(tracker.shouldSkipRoute('expired-route').skip, false)
  assert.equal(tracker.shouldSkipRoute('bad-until').skip, false)
  assert.equal(tracker.shouldSkipRoute('good-route-2').skip, false)
})

test('expired cooldowns are pruned from the persisted file on the next write', async () => {
  const dir = tmpDir('health-prune')
  const file = path.join(dir, 'route-health.json')
  const tracker = createRouteHealthTracker({
    persistPath: file,
    cooldownMsByReason: { rate_429: 40 },
  })
  tracker.markFailure('short-park', 'rate_429')
  assert.equal(tracker.shouldSkipRoute('short-park').skip, true)

  await sleep(120)
  // A later failure of another channel must persist only what is still cooling.
  tracker.markFailure('long-park', 'credit_402')
  const keys = JSON.parse(fs.readFileSync(file, 'utf8')).entries.map((e) => e.key)
  assert.deepEqual(keys, ['long-park'], 'expired entries are dropped when the file is rewritten')
  assert.equal(createRouteHealthTracker({ persistPath: file }).restoredEntryCount, 1)
})

test('clearRouteCooldown / markSuccess / clearAll persist the release', () => {
  const dir = tmpDir('health-clear')
  const file = path.join(dir, 'route-health.json')

  const tracker = createRouteHealthTracker({ persistPath: file })
  tracker.markFailure('quota-wb', 'credit_402')
  tracker.markFailure('legacy-wb', 'credit_402')
  tracker.markFailure('all-wb', 'rate_429')

  assert.equal(tracker.clearRouteCooldown('quota-wb'), true)
  assert.deepEqual(
    JSON.parse(fs.readFileSync(file, 'utf8')).entries.map((e) => e.key).sort(),
    ['all-wb', 'legacy-wb'],
    'the released channel is gone from disk too',
  )

  assert.equal(tracker.markSuccess('legacy-wb'), true)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).entries.map((e) => e.key), ['all-wb'])

  const removed = tracker.clearAll()
  assert.equal(removed, 1)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).entries, [], 'clearAll persists an empty set')
  assert.equal(tracker.flush(), true, 'flush reports a successful write')
  assert.equal(createRouteHealthTracker({ persistPath: file }).restoredEntryCount, 0)
})

test('flush() writes the current park list on demand', () => {
  const dir = tmpDir('health-flush')
  const file = path.join(dir, 'route-health.json')
  // The state file does not exist until something is written.
  const tracker = createRouteHealthTracker({ persistPath: file })
  assert.equal(fs.existsSync(file), false)
  tracker.markFailure('flush-wb', 'service_503')
  fs.rmSync(file)
  assert.equal(tracker.flush(), true)
  const entries = JSON.parse(fs.readFileSync(file, 'utf8')).entries
  assert.equal(entries.length, 1)
  assert.equal(entries[0].reason, 'service_503')
})

test('a corrupt cooldown file is quarantined, reported and starts empty', () => {
  const dir = tmpDir('health-corrupt')
  const file = path.join(dir, 'route-health.json')
  fs.writeFileSync(file, 'not json at all', 'utf8')
  const errors = []
  const tracker = createRouteHealthTracker({
    persistPath: file,
    onPersistError: (info) => errors.push(info),
  })
  assert.equal(tracker.restoredEntryCount, 0)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].phase, 'restore')
  assert.equal(errors[0].reason, 'invalid-json')
  assert.equal(errors[0].persistPath, path.resolve(file))
  assert.equal(fs.readdirSync(dir).filter((n) => n.includes('.corrupt.')).length, 1)

  // The tracker keeps working and rebuilds a clean state file.
  tracker.markFailure('after-corrupt', 'credit_402')
  assert.equal(tracker.shouldSkipRoute('after-corrupt').skip, true)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries.length, 1)
})

test('an unwritable persistPath degrades to memory without breaking dispatch', () => {
  const dir = tmpDir('health-unwritable')
  const blocker = path.join(dir, 'blocker')
  fs.writeFileSync(blocker, 'not a directory', 'utf8')
  const errors = []
  const tracker = createRouteHealthTracker({
    persistPath: path.join(blocker, 'state', 'route-health.json'),
    onPersistError: (info) => errors.push(info),
  })
  const entry = tracker.markFailure('unwritable-wb', 'credit_402')
  assert.equal(entry.cooling, true, 'the cooldown still applies in memory')
  assert.equal(tracker.shouldSkipRoute('unwritable-wb').skip, true)
  assert.ok(errors.length >= 1)
  assert.equal(errors[0].phase, 'write')
  assert.equal(tracker.flush(), false)
  assert.equal(tracker.lastPersistError().phase, 'write')
})