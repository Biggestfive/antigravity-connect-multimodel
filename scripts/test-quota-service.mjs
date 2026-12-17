#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import {
  firstNumber,
  quotaDeltaOf,
  extractRouteQuotaNumber,
  buildUsageStats,
  createQuotaSampler,
  createQuotaSnapshotService,
  DEFAULT_QUOTA_SNAPSHOT_TTL_MS,
} from '../src/quota/quota-service.mjs'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-quota-service-'))
after(() => { fs.rmSync(tmpRoot, { recursive: true, force: true }) })
let tmpSeq = 0
/** Fresh temp directory per test (no cross-test state leaks). */
function tmpDir(label) {
  tmpSeq += 1
  const dir = path.join(tmpRoot, `${label}-${tmpSeq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

test('firstNumber accepts finite numbers and numeric strings only', () => {
  assert.equal(firstNumber(undefined, null, 'bad', ' 12.5 ', '30'), 12.5)
  assert.equal(firstNumber(''), 0)
  assert.equal(firstNumber(0, 10), 0)
  assert.equal(firstNumber(Infinity, NaN, 'bad', {}), null)
  assert.equal(firstNumber(), null)
})

test('quotaDeltaOf measures consumption and rounds to four decimals', () => {
  assert.equal(quotaDeltaOf(100, 87.123456), 12.8765)
  assert.equal(quotaDeltaOf(10, 10), 0)
  assert.equal(quotaDeltaOf(null, 5), null)
  assert.equal(quotaDeltaOf(10, Infinity), null)
})

test('quotaDeltaOf blocks pool growth unless explicitly allowed', () => {
  assert.equal(quotaDeltaOf(100, 150), 0)
  assert.equal(quotaDeltaOf(100, 150.123456), 0)
  assert.equal(quotaDeltaOf(100, 150.123456, { allowNegative: true }), -50.1235)
  assert.equal(quotaDeltaOf('100', '125', { allowNegative: true }), -25)
})

test('extractRouteQuotaNumber reads all five channels', () => {
  assert.equal(extractRouteQuotaNumber(' WorkBuddy ', { ok: true, totalCredits: '200.5' }), 200.5)
  assert.equal(extractRouteQuotaNumber('qwenwork', { ok: true, totalRemaining: 300, remaining: 20 }), 300)
  assert.equal(extractRouteQuotaNumber('trae', { ok: true, totalBalance: 400 }), 400)
  assert.equal(extractRouteQuotaNumber('doubao', { ok: true, remaining: 500.25 }), 500.25)
  assert.equal(extractRouteQuotaNumber('apikey', {
    ok: true,
    balances: [{ currency: 'USD', total_balance: 1 }, { currency: 'CNY', total_balance: 600 }],
  }), 600)
})

test('extractRouteQuotaNumber rejects unavailable responses and unknown routes', () => {
  for (const route of ['workbuddy', 'qwenwork', 'trae', 'doubao', 'apikey', 'other']) {
    assert.equal(extractRouteQuotaNumber(route, null), null)
    assert.equal(extractRouteQuotaNumber(route, { ok: false, totalCredits: 10 }), null)
  }
  assert.equal(extractRouteQuotaNumber('auto', { ok: true, totalCredits: 10 }), null)
  assert.equal(extractRouteQuotaNumber('workbuddy', { ok: true, totalCredits: Infinity }), null)
  assert.equal(extractRouteQuotaNumber('apikey', { ok: true, balances: [] }), null)
})

test('QwenWork falls back from pool total to active-account remaining', () => {
  assert.equal(extractRouteQuotaNumber('qwenwork', { ok: true, remaining: 25 }), 25)
  assert.equal(extractRouteQuotaNumber('qwenwork', { ok: true, totalRemaining: 'bad', remaining: '7.5' }), 7.5)
  assert.equal(extractRouteQuotaNumber('qwenwork', { ok: true, totalRemaining: 0, remaining: 7 }), 0)
})

test('Doubao sums remaining amounts across all windows', () => {
  const result = extractRouteQuotaNumber('doubao', {
    ok: true,
    windows: [
      { totalAmount: 100, usedAmount: 30 },
      { totalAmount: '50', usedPercent: '20' },
      null,
      { totalAmount: 20 },
    ],
  })
  assert.equal(result, 110)
})

test('Doubao window balances are clamped and rounded', () => {
  assert.equal(extractRouteQuotaNumber('doubao', {
    ok: true,
    windows: [
      { remaining: -10 },
      { totalAmount: 10, usedAmount: 20 },
      { totalAmount: 1, usedPercent: 33.3333 },
    ],
  }), 0.6667)
  assert.equal(extractRouteQuotaNumber('doubao', { ok: true, windows: [{ totalAmount: 10 }] }), null)
})

test('API key balance supports aliases and a non-CNY fallback', () => {
  const balance = (item) => extractRouteQuotaNumber('apikey', { ok: true, balances: [item] })
  assert.equal(balance({ currency: 'CNY', totalBalance: 12 }), 12)
  assert.equal(balance({ currency: 'CNY', topped_up_balance: '8.5' }), 8.5)
  assert.equal(balance({ currency: 'USD', granted_balance: 3 }), 3)
})

const nowMs = new Date(2026, 4, 20, 12, 0, 0).getTime()
const at = (dayOffset, hour = 10) => new Date(2026, 4, 20 + dayOffset, hour).toISOString()

test('buildUsageStats preserves per-route output and adds today, model and success metrics', () => {
  const history = [
    { at: at(0, 11), route: 'qwenwork', model: 'm1', ok: true, durationMs: 100, quotaDelta: 2.123456 },
    { at: at(0, 9), route: 'qwenwork', model: 'm1', ok: false, durationMs: 201, quotaDelta: 1 },
    { at: at(-1), route: 'qwenwork', model: 'm2', ok: true, durationMs: 300, quotaDelta: 4 },
    { at: at(-2), route: 'trae', ok: true, durationMs: 50, quotaDelta: 5 },
    { at: at(0), route: 'trae', model: 'm2', ok: false, durationMs: Number.NaN, quotaDelta: Number.NaN },
    null,
  ]
  const stats = buildUsageStats(history, nowMs)
  assert.deepEqual(stats.qwenwork, {
    route: 'qwenwork',
    runs: 3,
    succeeded: 2,
    totalDurationMs: 601,
    totalQuotaSpent: 7.1235,
    todayRuns: 2,
    todayQuotaSpent: 3.1235,
    lastRunAt: at(0, 11),
    byModel: {
      m1: { runs: 2, succeeded: 1, totalDurationMs: 301, totalQuotaSpent: 3.1235 },
      m2: { runs: 1, succeeded: 1, totalDurationMs: 300, totalQuotaSpent: 4 },
    },
    avgDurationMs: 200,
    successRate: 66.6667,
  })
  assert.equal(stats.trae.runs, 2)
  assert.equal(stats.trae.todayRuns, 1)
  assert.equal(stats.trae.todayQuotaSpent, 0)
  assert.equal(stats.trae.successRate, 50)
  assert.equal(stats.trae.byModel.unknown.runs, 1)
})

test('buildUsageStats handles defaults, invalid dates and non-finite durations', () => {
  const stats = buildUsageStats([
    { route: 'auto', ok: false, at: 'not-a-date', durationMs: Infinity, quotaDelta: null },
    'bad-entry',
  ], nowMs)
  assert.equal(stats.auto.runs, 1)
  assert.equal(stats.auto.succeeded, 0)
  assert.equal(stats.auto.totalDurationMs, 0)
  assert.equal(stats.auto.totalQuotaSpent, 0)
  assert.equal(stats.auto.todayRuns, 0)
  assert.equal(stats.auto.lastRunAt, 'not-a-date')
  assert.equal(stats.auto.successRate, 0)
  assert.deepEqual(buildUsageStats(null, nowMs), {})
  assert.deepEqual(buildUsageStats(undefined), {})
})

test('createQuotaSampler samples providers and normalizes route names', async () => {
  const calls = []
  const sample = createQuotaSampler({
    timeoutMs: 100,
    providers: {
      workbuddy: async (route) => {
        calls.push(route)
        return { ok: true, totalCredits: 123.456789 }
      },
    },
  })
  assert.equal(await sample(' WorkBuddy '), 123.4568)
  assert.deepEqual(calls, ['workbuddy'])
  assert.equal(await sample('auto'), null)
  assert.equal(await sample('missing'), null)
})

test('createQuotaSampler tolerates provider failures but no longer swallows them', async () => {
  const reported = []
  const sample = createQuotaSampler({ onError: (info) => reported.push(info), providers: {
    workbuddy: () => { throw new Error('offline') },
    qwenwork: async () => { throw new Error('offline') },
    trae: async () => ({ ok: true, totalBalance: 'bad' }),
  } })
  assert.equal(await sample('workbuddy'), null)
  assert.equal(await sample('qwenwork'), null)
  assert.equal(await sample('trae'), null)
  // An unusable upstream balance is not an exception, so it is not reported as one.
  assert.equal(sample.errorCount, 2)
  assert.deepEqual(reported.map((info) => info.route), ['workbuddy', 'qwenwork'])
  assert.equal(reported[0].event, 'quota-sample.error')
  assert.equal(reported[0].message, 'offline')
  assert.equal(sample.lastError.event, 'quota-sample.error')
})

test('createQuotaSampler enforces configured and per-call timeouts', async () => {
  let calls = 0
  const sample = createQuotaSampler({
    timeoutMs: 10,
    providers: { workbuddy: () => { calls += 1; return new Promise(() => {}) } },
  })
  assert.equal(await sample('workbuddy'), null)
  assert.equal(await sample('workbuddy', 5), null)
  assert.equal(await sample('workbuddy', 0), null)
  assert.equal(calls, 3)
  // Timeouts stay quiet on purpose, but they are still counted for diagnosis.
  assert.equal(sample.timeoutCount, 3)
  assert.equal(sample.errorCount, 0)
  assert.equal(sample.lastError.event, 'quota-sample.timeout')
})

test('createQuotaSampler lets a fast provider override a short timeout', async () => {
  const sample = createQuotaSampler({ providers: {
    trae: async () => ({ ok: true, totalBalance: 10 }),
  } })
  assert.equal(await sample('trae', 100), 10)
})

// ---------------------------------------------------------------------------
// createQuotaSnapshotService: single-flight de-duplication + disk cache
// ---------------------------------------------------------------------------

/** Minimal deferred so a test can hold a probe open and observe concurrent callers. */
function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

test('snapshot service exposes the default TTL used by the quota memo', () => {
  assert.equal(DEFAULT_QUOTA_SNAPSHOT_TTL_MS, 15000)
  assert.throws(() => createQuotaSnapshotService({}), /requires a probe function/)
})

test('single-flight: concurrent non-forced sweeps share one in-flight promise', async () => {
  const gate = deferred()
  let calls = 0
  const service = createQuotaSnapshotService({
    probe: async () => {
      calls += 1
      await gate.promise
      return { fetchedAt: 'snap-1', workbuddy: { ok: true } }
    },
  })

  // Ten dispatches notice a cold cache at the same instant.
  const pending = [service.get(), service.get({ force: false }), service.get(), service.get()]
  assert.equal(service.isProbing(), true)
  assert.equal(service.stats().deduped, 3)
  gate.resolve()

  const results = await Promise.all(pending)
  assert.equal(calls, 1, 'the upstream sweep ran exactly once')
  for (const result of results) {
    assert.equal(result, results[0], 'every caller receives the very same snapshot object')
  }
  assert.equal(results[0].fetchedAt, 'snap-1')
  assert.equal(service.isProbing(), false)
  const stats = service.stats()
  assert.equal(stats.probes, 1)
  assert.equal(stats.deduped, 3)
  assert.equal(stats.errors, 0)
})

test('single-flight: a fresh cache answers without probing at all', async () => {
  let calls = 0
  let clock = 1_000
  const service = createQuotaSnapshotService({
    probe: async () => ({ n: ++calls }),
    ttlMs: 100,
    now: () => clock,
  })
  assert.deepEqual(await service.get(), { n: 1 })
  clock = 1_050
  assert.deepEqual(await service.get(), { n: 1 }, 'inside the TTL the memo answers')
  // Concurrent readers of a warm cache never even allocate an in-flight probe.
  const warm = await Promise.all([service.get(), service.get(), service.get()])
  assert.deepEqual(warm.map((r) => r.n), [1, 1, 1])
  assert.equal(calls, 1)
  assert.equal(service.stats().hits, 4)
  assert.equal(service.stats().probes, 1)
  // TTL elapsed -> exactly one new sweep, shared by everyone who arrives with it.
  clock = 1_200
  assert.deepEqual(await service.get(), { n: 2 })
  assert.equal(calls, 2)
})

test('force bypasses the cache and does not join an in-flight sweep', async () => {
  let calls = 0
  const service = createQuotaSnapshotService({
    probe: async () => ({ call: ++calls }),
    ttlMs: 60_000,
    now: () => 5_000,
  })
  const normal = service.get()
  const forced = service.get({ force: true })
  const [a, b] = await Promise.all([normal, forced])
  assert.equal(calls, 2, 'a forced refresh starts its own sweep')
  assert.equal(a.call, 1)
  assert.equal(b.call, 2)
  assert.equal(service.stats().deduped, 0)
  // After the forced sweep the warm cache is reused again.
  assert.equal((await service.get()).call, 2)
  assert.equal(calls, 2)
})

test('disk cache: a fresh snapshot survives a restart and is reused without probing', async () => {
  const cachePath = path.join(tmpDir('restore'), 'nested', 'quota-snapshot.json')
  let clock = 10_000
  let calls = 0
  const first = createQuotaSnapshotService({
    cachePath,
    ttlMs: 60_000,
    now: () => clock,
    probe: async () => ({ total: ++calls, fetchedAt: 'first-run' }),
  })
  assert.deepEqual(await first.get(), { total: 1, fetchedAt: 'first-run' })
  assert.equal(fs.existsSync(cachePath), true, 'the snapshot is written atomically to disk')
  const onDisk = JSON.parse(fs.readFileSync(cachePath, 'utf8'))
  assert.equal(onDisk.version, 1)
  assert.equal(onDisk.cachedAt, 10_000)
  assert.equal(onDisk.cachedAtIso, new Date(10_000).toISOString())
  assert.equal(onDisk.data.total, 1)
  assert.equal(first.stats().cacheWrites, 1)

  // New process, same cache file, inside the TTL: no upstream traffic at all.
  clock = 40_000
  let restartCalls = 0
  const second = createQuotaSnapshotService({
    cachePath,
    ttlMs: 60_000,
    now: () => clock,
    probe: async () => ({ total: ++restartCalls, fetchedAt: 'second-run' }),
  })
  assert.equal(second.restoredFromDisk(), true)
  assert.equal(second.isFresh(), true)
  assert.deepEqual(second.getCached().data, { total: 1, fetchedAt: 'first-run' })
  assert.deepEqual(await second.get(), { total: 1, fetchedAt: 'first-run' })
  assert.equal(restartCalls, 0, 'a restart inside the TTL does not re-hit the upstream')
})

test('disk cache: an expired snapshot is refreshed on the next read', async () => {
  const cachePath = path.join(tmpDir('expired'), 'quota-snapshot.json')
  let clock = 1_000
  let calls = 0
  const make = () => createQuotaSnapshotService({
    cachePath,
    ttlMs: 5_000,
    now: () => clock,
    probe: async () => ({ generation: ++calls }),
  })
  assert.deepEqual(await make().get(), { generation: 1 })

  clock = 1_000 + 5_000 // exactly the TTL: no longer fresh
  const restarted = make()
  assert.equal(restarted.restoredFromDisk(), true, 'the expired snapshot is still loaded as last-good')
  assert.equal(restarted.isFresh(), false)
  assert.deepEqual(await restarted.get(), { generation: 2 })
  assert.equal(restarted.stats().probes, 1)
  assert.equal(JSON.parse(fs.readFileSync(cachePath, 'utf8')).data.generation, 2)
})

test('disk cache: a corrupt snapshot is quarantined and reported, then re-probed', async () => {
  const dir = tmpDir('corrupt')
  const cachePath = path.join(dir, 'quota-snapshot.json')
  fs.writeFileSync(cachePath, '{ this is not json', 'utf8')
  const reported = []
  const service = createQuotaSnapshotService({
    cachePath,
    ttlMs: 60_000,
    now: () => 2_000,
    onError: (info) => reported.push(info),
    probe: async () => ({ recovered: true }),
  })
  assert.equal(service.restoredFromDisk(), false)
  assert.deepEqual(await service.get(), { recovered: true })
  assert.equal(reported.length, 1)
  assert.equal(reported[0].phase, 'restore')
  assert.equal(reported[0].reason, 'invalid-json')
  assert.equal(service.lastError().phase, 'restore')
  const backups = fs.readdirSync(dir).filter((name) => name.includes('.corrupt.'))
  assert.equal(backups.length, 1, 'the damaged cache file is kept aside for post-mortem')
})

test('disk cache: an unwritable cache path degrades to memory only', async () => {
  const dir = tmpDir('unwritable')
  const blocker = path.join(dir, 'blocker')
  fs.writeFileSync(blocker, 'not a directory', 'utf8')
  const reported = []
  let calls = 0
  const service = createQuotaSnapshotService({
    cachePath: path.join(blocker, 'state', 'quota-snapshot.json'),
    ttlMs: 60_000,
    now: () => 3_000,
    onError: (info) => reported.push(info),
    probe: async () => ({ n: ++calls }),
  })
  assert.deepEqual(await service.get(), { n: 1 }, 'a broken cache file must not break the sweep')
  assert.equal(reported.length, 1)
  assert.equal(reported[0].phase, 'persist')
  assert.equal(service.stats().cacheWrites, 0)
  assert.deepEqual(await service.get(), { n: 1 }, 'the in-memory memo still works')
  assert.equal(calls, 1)
})

test('a failing sweep falls back to the last good snapshot and reports it', async () => {
  let clock = 1_000
  let fail = false
  const reported = []
  const service = createQuotaSnapshotService({
    ttlMs: 100,
    now: () => clock,
    onError: (info) => reported.push(info),
    probe: async () => {
      if (fail) throw new Error('upstream 503')
      return { ok: true }
    },
  })
  assert.deepEqual(await service.get(), { ok: true })
  clock = 2_000
  fail = true
  assert.deepEqual(await service.get(), { ok: true }, 'stale-but-usable beats no quota view')
  assert.equal(reported.length, 1)
  assert.equal(reported[0].phase, 'probe')
  assert.equal(reported[0].message, 'upstream 503')
  assert.equal(service.stats().errors, 1)
  // A sweep that resolves nothing is treated as a failure too.
  const empty = createQuotaSnapshotService({ onError: (info) => reported.push(info), probe: async () => null })
  assert.equal(await empty.get(), null)
  assert.equal(reported[1].reason, 'empty')
})

test('invalidate drops the in-memory snapshot and optionally the cache file', async () => {
  const cachePath = path.join(tmpDir('invalidate'), 'quota-snapshot.json')
  let calls = 0
  const service = createQuotaSnapshotService({
    cachePath,
    ttlMs: 60_000,
    now: () => 7_000,
    probe: async () => ({ n: ++calls }),
  })
  await service.get()
  assert.equal(fs.existsSync(cachePath), true)
  assert.equal(service.invalidate({ disk: true }), true)
  assert.equal(service.getCached(), null)
  assert.equal(fs.existsSync(cachePath), false)
  assert.deepEqual(await service.get(), { n: 2 }, 'the next read sweeps again')
})
