#!/usr/bin/env node
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  firstNumber,
  quotaDeltaOf,
  extractRouteQuotaNumber,
  buildUsageStats,
  createQuotaSampler,
} from '../src/quota/quota-service.mjs'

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

test('createQuotaSampler tolerates provider failures', async () => {
  const sample = createQuotaSampler({ providers: {
    workbuddy: () => { throw new Error('offline') },
    qwenwork: async () => { throw new Error('offline') },
    trae: async () => ({ ok: true, totalBalance: 'bad' }),
  } })
  assert.equal(await sample('workbuddy'), null)
  assert.equal(await sample('qwenwork'), null)
  assert.equal(await sample('trae'), null)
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
})

test('createQuotaSampler lets a fast provider override a short timeout', async () => {
  const sample = createQuotaSampler({ providers: {
    trae: async () => ({ ok: true, totalBalance: 10 }),
  } })
  assert.equal(await sample('trae', 100), 10)
})
