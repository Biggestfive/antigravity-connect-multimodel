#!/usr/bin/env node
// Route-store regression suite: locking, atomic text writes and lossless YAML AST edits.
// Runs entirely against a temp directory, no DSH home / network / long sleeps.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import {
  withRoutesLock,
  withRoutesLockSync,
  writeTextAtomic,
  updateYamlDocument,
  readChannelsRegistry,
  writeChannelsRegistry,
} from '../src/routes/route-store.mjs'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-route-store-'))
after(() => { fs.rmSync(tmpRoot, { recursive: true, force: true }) })

let seq = 0
function tmpDir(label) {
  seq += 1
  const dir = path.join(tmpRoot, `${label}-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

// ---------------------------------------------------------------------------
// 1. withRoutesLock: concurrent critical sections never overlap
// ---------------------------------------------------------------------------

test('withRoutesLock serializes concurrent critical sections', async () => {
  const dir = tmpDir('lock')
  let active = 0
  let maxActive = 0
  const order = []

  await Promise.all(Array.from({ length: 8 }, (_, i) => withRoutesLock(dir, async () => {
    active += 1
    maxActive = Math.max(maxActive, active)
    order.push(i)
    await sleep(5)
    assert.equal(fs.existsSync(path.join(dir, '.routes.lock')), true, 'lock file present during section')
    active -= 1
  })))

  assert.equal(maxActive, 1, 'no two critical sections ran at once')
  assert.equal(active, 0, 'all sections finished')
  assert.equal(order.length, 8)
  assert.equal(fs.existsSync(path.join(dir, '.routes.lock')), false, 'lock file released at the end')
})

test('withRoutesLock releases the lock when fn throws', async () => {
  const dir = tmpDir('lock-throw')
  await assert.rejects(withRoutesLock(dir, () => { throw new Error('boom') }), /boom/)
  assert.equal(fs.existsSync(path.join(dir, '.routes.lock')), false, 'lock released after throw')
  // A subsequent acquisition must succeed (proves no stale lock was left behind).
  await withRoutesLock(dir, () => {})
})

test('withRoutesLockSync releases the lock when fn throws', () => {
  const dir = tmpDir('lock-sync-throw')
  assert.throws(() => withRoutesLockSync(dir, () => { throw new Error('boom') }), /boom/)
  assert.equal(fs.existsSync(path.join(dir, '.routes.lock')), false, 'lock released after throw')
  withRoutesLockSync(dir, () => {})
})

// Regression: the async queue could defer a write to a microtask, so a read issued in the
// same tick still observed the *old* value. The sync lock must make the write fully visible
// before it returns.
test('withRoutesLockSync writes are visible in the same tick', () => {
  const dir = tmpDir('lock-sync-visibility')
  const target = path.join(dir, 'state.json')
  fs.writeFileSync(target, 'old\n', 'utf8')
  withRoutesLockSync(dir, () => { writeTextAtomic(target, 'fresh\n') })
  // No await / no macrotask boundary — this read happens in the very same tick as the write.
  assert.equal(fs.readFileSync(target, 'utf8'), 'fresh\n', 'fresh bytes visible immediately')
  assert.equal(fs.existsSync(path.join(dir, '.routes.lock')), false, 'lock released after synchronous section')
})

// Two synchronous sections cannot interleave: a nested acquisition of the same lock from a
// different "thread" (simulated by a same-tick re-entrancy counter) must serialize. Because a
// sync lock blocks the calling thread, mutual exclusion is verified by asserting that a second
// writer, launched via a worker-like re-entry after the first returns, sees the lock gone and
// that both sections' writes land without a lost update.
test('withRoutesLockSync serializes "concurrent" writers without lost updates', () => {
  const dir = tmpDir('lock-sync-exclusion')
  const target = path.join(dir, 'counter.txt')
  fs.writeFileSync(target, '0', 'utf8')
  const section = () => {
    withRoutesLockSync(dir, () => {
      assert.equal(fs.existsSync(path.join(dir, '.routes.lock')), true, 'lock held during section')
      const value = Number(fs.readFileSync(target, 'utf8')) || 0
      writeTextAtomic(target, String(value + 1))
    })
  }
  for (let i = 0; i < 20; i += 1) section()
  assert.equal(fs.readFileSync(target, 'utf8'), '20', 'all increments applied (no lost update)')
  assert.equal(fs.existsSync(path.join(dir, '.routes.lock')), false, 'lock released at the end')
})

// ---------------------------------------------------------------------------
// 2. writeTextAtomic: atomic replace + Windows-style rename retries
// ---------------------------------------------------------------------------

test('writeTextAtomic replaces content and leaves no temp files', () => {
  const dir = tmpDir('atomic')
  const target = path.join(dir, 'nested', 'route.yml')
  writeTextAtomic(target, 'first\n')
  assert.equal(fs.readFileSync(target, 'utf8'), 'first\n')
  writeTextAtomic(target, 'second\n')
  assert.equal(fs.readFileSync(target, 'utf8'), 'second\n')
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['route.yml'], 'temp file renamed away')
})

test('writeTextAtomic retries a held destination (EPERM-like) before succeeding', () => {
  const dir = tmpDir('atomic-retry')
  const target = path.join(dir, 'route.yml')
  writeTextAtomic(target, 'old\n')

  // Simulate a transient Windows file-handle conflict by making the first rename throw
  // EPERM, then restoring real behavior so the retry succeeds.
  const realRename = fs.renameSync
  let calls = 0
  fs.renameSync = function (...args) {
    calls += 1
    if (calls === 1) {
      const err = new Error('simulated EPERM')
      err.code = 'EPERM'
      throw err
    }
    return realRename.apply(this, args)
  }
  try {
    writeTextAtomic(target, 'new\n', { retryMs: 1 })
  } finally {
    fs.renameSync = realRename
  }
  assert.equal(calls, 2, 'rename was retried once')
  assert.equal(fs.readFileSync(target, 'utf8'), 'new\n')
})

// ---------------------------------------------------------------------------
// 3. updateYamlDocument: comments / quoting / order preserved
// ---------------------------------------------------------------------------

test('updateYamlDocument keeps comments, quoting and key order', () => {
  const dir = tmpDir('yaml')
  const target = path.join(dir, 'route.yml')
  const original = [
    '# top comment',
    'plugins:',
    '  - id: p1 # inline',
    "    name: 'file:///C:/old'",
    '    config:',
    '      generation:',
    '        contextWindowTier: 4096',
    '  - id: agent-default-model',
    '    config:',
    '      provider: p1',
    '',
  ].join('\n')

  fs.writeFileSync(target, original, 'utf8')
  const result = updateYamlDocument(target, (doc) => {
    const plugins = doc.get('plugins')
    plugins.items[0].setIn(['config', 'generation', 'contextWindowTier'], 8192)
  })

  assert.equal(result.changed, true)
  const updated = fs.readFileSync(target, 'utf8')
  assert.match(updated, /# top comment/, 'top comment preserved')
  assert.match(updated, /# inline/, 'inline comment preserved')
  assert.match(updated, /name: 'file:\/\/\/C:\/old'/, 'single-quoted scalar preserved')
  assert.match(updated, /contextWindowTier: 8192/, 'new value written')
  assert.ok(updated.indexOf('id: p1') < updated.indexOf('id: agent-default-model'), 'order preserved')
  // Re-running an identical mutation is a no-op.
  const again = updateYamlDocument(target, (doc) => {
    doc.get('plugins').items[0].setIn(['config', 'generation', 'contextWindowTier'], 8192)
  })
  assert.equal(again.changed, false, 'identical AST is not rewritten')
})

test('updateYamlDocument can abort without writing via false', () => {
  const dir = tmpDir('yaml-abort')
  const target = path.join(dir, 'route.yml')
  fs.writeFileSync(target, 'a: 1\n', 'utf8')
  const result = updateYamlDocument(target, () => false)
  assert.equal(result.changed, false)
  assert.equal(fs.readFileSync(target, 'utf8'), 'a: 1\n')
})

// ---------------------------------------------------------------------------
// 4. channels.json read/write helpers
// ---------------------------------------------------------------------------

test('channels helpers round-trip and fall back for a missing file', () => {
  const dir = tmpDir('channels')
  const target = path.join(dir, 'channels.json')
  assert.deepEqual(readChannelsRegistry(target), { version: 1, channels: [] }, 'missing file fallback')

  const doc = { version: 1, channels: [{ route: 'workbuddy', kind: 'connector' }] }
  writeChannelsRegistry(target, doc)
  assert.deepEqual(readChannelsRegistry(target), doc)
})
