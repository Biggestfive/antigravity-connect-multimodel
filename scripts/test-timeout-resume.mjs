#!/usr/bin/env node
// Standalone tests for the worker timeout resume engine (src/worker/timeout-resume.mjs).
//
//   - clampAutoResumeRounds clamps into 0..2 with a 0 default
//   - shouldAutoResumeTimeout gates on hard timeout + progress + session + budget
//   - buildTimeoutResumePrompt lists changed files (capped at 20) and wrap-up steps
//   - runTimeoutAutoResume resumes, caps at 2 rounds and merges deduplicated reports
//   - an optional unified attemptBudget caps timeout-resume + auto-fix together
//
// Run: node scripts/test-timeout-resume.mjs      (exit 0 = pass)

import assert from 'node:assert/strict'
import {
  clampAutoResumeRounds,
  shouldAutoResumeTimeout,
  buildTimeoutResumePrompt,
  runTimeoutAutoResume,
  MAX_AUTO_RESUME_ROUNDS,
  RESUME_PROMPT_FILE_LIMIT,
} from '../src/worker/timeout-resume.mjs'
import { createAttemptBudget } from '../src/worker/concurrency-gate.mjs'

let passed = 0
const failed = []

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failed.push({ name, error })
    console.log(`  ✗ ${name}\n    ${error && error.message}`)
    if (process.env.VERBOSE) console.error(error)
  }
}

function section(title) {
  console.log(`\n== ${title} ==`)
}

/** A realistic hard-timeout report with substantial progress. */
function hardTimeoutReport(extra = {}) {
  return {
    ok: false,
    cancelled: false,
    killed: true,
    killReason: 'hard_timeout',
    killClass: 'timeout',
    sessionId: 'sess-1',
    changed: ['src/a.mjs', 'src/b.mjs'],
    toolCalls: 5,
    durationMs: 1000,
    ...extra,
  }
}

// ---------- 1. clamp ----------
section('clampAutoResumeRounds')

await test('默认 0，非法值回落 0', () => {
  assert.equal(clampAutoResumeRounds(undefined), 0)
  assert.equal(clampAutoResumeRounds(null), 0)
  assert.equal(clampAutoResumeRounds('abc'), 0)
  assert.equal(clampAutoResumeRounds(-3), 0)
  assert.equal(clampAutoResumeRounds(0), 0)
})

await test('钳制在 0..2，向下取整', () => {
  assert.equal(clampAutoResumeRounds(1), 1)
  assert.equal(clampAutoResumeRounds('2'), 2)
  assert.equal(clampAutoResumeRounds(2), MAX_AUTO_RESUME_ROUNDS)
  assert.equal(clampAutoResumeRounds(99), MAX_AUTO_RESUME_ROUNDS)
  assert.equal(clampAutoResumeRounds(1.9), 1)
})

// ---------- 2. shouldAutoResumeTimeout ----------
section('shouldAutoResumeTimeout 触发条件')

await test('硬超时 + 进展 + 有 session + 预算内 => true', () => {
  assert.equal(shouldAutoResumeTimeout({ report: hardTimeoutReport(), round: 0, maxRounds: 2 }), true)
  assert.equal(shouldAutoResumeTimeout({ report: hardTimeoutReport(), round: 1, maxRounds: 2 }), true)
  assert.equal(shouldAutoResumeTimeout({ report: hardTimeoutReport(), round: 0, maxRounds: 1 }), true)
})

await test('错误文本中的 timed out / hard_timeout 也算硬超时', () => {
  assert.equal(shouldAutoResumeTimeout({
    report: hardTimeoutReport({ killed: false, killReason: '', killClass: '', error: 'worker timed out after 600000ms' }),
    maxRounds: 2,
  }), true)
  assert.equal(shouldAutoResumeTimeout({
    report: hardTimeoutReport({ killed: false, killReason: '', killClass: '', error: 'hard_timeout reached' }),
    maxRounds: 2,
  }), true)
})

await test('进展可通过 partialWorkRecovered 或 toolCalls>=3 判定', () => {
  const base = { ok: false, sessionId: 's', killed: true, changed: [], toolCalls: 0 }
  assert.equal(shouldAutoResumeTimeout({ report: { ...base, partialWorkRecovered: true }, maxRounds: 2 }), true)
  assert.equal(shouldAutoResumeTimeout({ report: { ...base, toolCalls: 3 }, maxRounds: 2 }), true)
  assert.equal(shouldAutoResumeTimeout({ report: { ...base, toolCalls: 2 }, maxRounds: 2 }), false)
})

await test('静默空转 / 预算超限 / 取消 => false', () => {
  assert.equal(shouldAutoResumeTimeout({ report: hardTimeoutReport({ killReason: 'stall_timeout', killClass: 'stall_timeout' }), maxRounds: 2 }), false)
  assert.equal(shouldAutoResumeTimeout({ report: hardTimeoutReport({ killReason: 'max_tool_calls', killClass: 'budget_exceeded' }), maxRounds: 2 }), false)
  assert.equal(shouldAutoResumeTimeout({ report: hardTimeoutReport({ cancelled: true }), maxRounds: 2 }), false)
})

await test('ok=true / 无 sessionId / 无进展 / dryRun / 预算耗尽 => false', () => {
  assert.equal(shouldAutoResumeTimeout({ report: hardTimeoutReport({ ok: true }), maxRounds: 2 }), false)
  assert.equal(shouldAutoResumeTimeout({ report: hardTimeoutReport({ sessionId: '' }), maxRounds: 2 }), false)
  assert.equal(shouldAutoResumeTimeout({ report: hardTimeoutReport({ changed: [], toolCalls: 0 }), maxRounds: 2 }), false)
  assert.equal(shouldAutoResumeTimeout({ input: { dryRun: true }, report: hardTimeoutReport(), maxRounds: 2 }), false)
  assert.equal(shouldAutoResumeTimeout({ report: hardTimeoutReport(), round: 2, maxRounds: 2 }), false)
  assert.equal(shouldAutoResumeTimeout({ report: hardTimeoutReport(), maxRounds: 0 }), false)
  assert.equal(shouldAutoResumeTimeout({ maxRounds: 2 }), false)
})

// ---------- 3. buildTimeoutResumePrompt ----------
section('buildTimeoutResumePrompt')

await test('列出已修改文件并包含收尾指令', () => {
  const prompt = buildTimeoutResumePrompt({ report: hardTimeoutReport(), round: 1, maxRounds: 2 })
  assert.match(prompt, /第 1\/2 轮/)
  assert.match(prompt, /src\/a\.mjs/)
  assert.match(prompt, /src\/b\.mjs/)
  assert.match(prompt, /不要重复已完成的代码修改/)
  assert.match(prompt, /node --check/)
  assert.match(prompt, /中文简要汇报/)
})

await test('文件列表封顶 20，超出时说明', () => {
  const changed = Array.from({ length: 25 }, (_, i) => `src/f${i}.mjs`)
  const prompt = buildTimeoutResumePrompt({ report: hardTimeoutReport({ changed }), round: 2, maxRounds: 2 })
  assert.match(prompt, /仅列出前 20 个/)
  assert.ok(prompt.includes('src/f0.mjs'))
  assert.ok(prompt.includes('src/f19.mjs'))
  assert.ok(!prompt.includes('src/f20.mjs'))
  assert.equal(changed.slice(0, RESUME_PROMPT_FILE_LIMIT).length, 20)
})

await test('无文件列表时给出兜底提示', () => {
  const prompt = buildTimeoutResumePrompt({ report: hardTimeoutReport({ changed: [] }), round: 1, maxRounds: 1 })
  assert.match(prompt, /报告未给出明确文件列表/)
})

// ---------- 4. runTimeoutAutoResume ----------
section('runTimeoutAutoResume')

await test('不需要接力时原样返回，resumeWorker 不被调用', async () => {
  const initial = { sessionId: 's', ok: true }
  let calls = 0
  const result = await runTimeoutAutoResume({
    initialReport: initial,
    maxRounds: 2,
    resumeWorker: async () => { calls += 1 },
  })
  assert.equal(result.report, initial)
  assert.equal(result.resumeRounds, 0)
  assert.deepEqual(result.resumeHistory, [])
  assert.equal(calls, 0)
})

await test('满足条件时接力一次并合并报告', async () => {
  const initial = hardTimeoutReport({ note: 'initial' })
  const callbacks = []
  const requests = []
  const result = await runTimeoutAutoResume({
    input: {},
    initialReport: initial,
    maxRounds: 1,
    onResume: (info) => callbacks.push(info),
    resumeWorker: async (request) => {
      requests.push(request)
      return { ok: true, toolCalls: 2, durationMs: 500, changed: ['src/c.mjs'], note: 'resumed' }
    },
  })

  assert.equal(requests.length, 1)
  assert.equal(requests[0].sessionId, 'sess-1')
  assert.match(requests[0].task, /第 1\/1 轮/)
  assert.deepEqual(callbacks, [{ round: 1, maxRounds: 1, sessionId: 'sess-1' }])
  assert.equal(result.resumeRounds, 1)
  assert.equal(result.resumeHistory.length, 1)
  assert.equal(result.resumeHistory[0].round, 1)
  assert.equal(result.resumeHistory[0].ok, true)
  assert.equal(result.resumeHistory[0].durationMs, 500)
  assert.equal(result.resumeHistory[0].toolCalls, 2)
  assert.equal(result.resumeHistory[0].error, null)
  assert.equal(result.report.ok, true)
  assert.equal(result.report.note, 'resumed')
  assert.equal(result.report.toolCalls, 7) // 5 + 2
  assert.equal(result.report.durationMs, 1500) // 1000 + 500
  assert.deepEqual(result.report.changed, ['src/a.mjs', 'src/b.mjs', 'src/c.mjs'])
})

await test('最多接力 2 轮（钳制 99 => 2）', async () => {
  const requests = []
  const result = await runTimeoutAutoResume({
    initialReport: hardTimeoutReport(),
    maxRounds: 99,
    resumeWorker: async (request) => {
      requests.push(request)
      // Keep returning a report that still looks resumable, so only the round cap stops us.
      return hardTimeoutReport({ ok: false, sessionId: 'sess-1', toolCalls: 1, durationMs: 10 })
    },
  })
  assert.equal(requests.length, MAX_AUTO_RESUME_ROUNDS)
  assert.match(requests[0].task, /第 1\/2 轮/)
  assert.match(requests[1].task, /第 2\/2 轮/)
  assert.equal(result.resumeRounds, 2)
  assert.deepEqual(result.resumeHistory.map((h) => h.round), [1, 2])
})

await test('changed 去重（字符串与 {path} 视为同一文件）', async () => {
  const result = await runTimeoutAutoResume({
    initialReport: hardTimeoutReport({ changed: ['src/a.mjs', 'src/b.mjs'] }),
    maxRounds: 1,
    resumeWorker: async () => ({ ok: true, changed: ['src/a.mjs', { path: 'src/b.mjs' }, 'src/d.mjs'] }),
  })
  assert.deepEqual(result.report.changed, ['src/a.mjs', 'src/b.mjs', 'src/d.mjs'])
})

await test('resumeWorker 抛错时记录一次失败并立即停止', async () => {
  const callbacks = []
  let calls = 0
  const result = await runTimeoutAutoResume({
    initialReport: hardTimeoutReport(),
    maxRounds: 2,
    onResume: (info) => callbacks.push(info),
    resumeWorker: async () => {
      calls += 1
      throw new Error('boom')
    },
  })
  assert.equal(calls, 1)
  assert.equal(callbacks.length, 1)
  assert.equal(result.resumeRounds, 1)
  assert.equal(result.resumeHistory[0].ok, false)
  assert.equal(result.resumeHistory[0].error, 'boom')
})

await test('onResume 回调抛错不影响接力', async () => {
  let calls = 0
  const result = await runTimeoutAutoResume({
    initialReport: hardTimeoutReport(),
    maxRounds: 1,
    onResume: () => { throw new Error('observer failure') },
    resumeWorker: async () => { calls += 1; return { ok: true } },
  })
  assert.equal(calls, 1)
  assert.equal(result.resumeRounds, 1)
})

await test('dryRun 时不触发接力', async () => {
  let calls = 0
  const result = await runTimeoutAutoResume({
    input: { dryRun: true },
    initialReport: hardTimeoutReport(),
    maxRounds: 2,
    resumeWorker: async () => { calls += 1 },
  })
  assert.equal(calls, 0)
  assert.equal(result.resumeRounds, 0)
})

// ---------- 5. 统一尝试总预算（attemptBudget） ----------
section('attemptBudget 统一总预算')

await test('不传 attemptBudget 时行为与原版一致', async () => {
  const requests = []
  const result = await runTimeoutAutoResume({
    initialReport: hardTimeoutReport(),
    maxRounds: 2,
    resumeWorker: async (request) => {
      requests.push(request)
      return hardTimeoutReport({ ok: false, sessionId: 'sess-1', toolCalls: 1, durationMs: 10 })
    },
  })
  assert.equal(requests.length, MAX_AUTO_RESUME_ROUNDS)
  assert.equal(result.resumeRounds, MAX_AUTO_RESUME_ROUNDS)
  assert.equal(result.budgetExhausted, false)
})

await test('预算不足时提前停止并标记 budgetExhausted', async () => {
  const budget = createAttemptBudget({ maxTotalAttempts: 1 })
  let calls = 0
  const result = await runTimeoutAutoResume({
    initialReport: hardTimeoutReport(),
    maxRounds: 2,
    attemptBudget: budget,
    resumeWorker: async () => {
      calls += 1
      // 仍然看起来可接力，只有总预算能拦住第二轮
      return hardTimeoutReport({ ok: false, sessionId: 'sess-1', toolCalls: 1, durationMs: 10 })
    },
  })
  assert.equal(calls, 1)
  assert.equal(result.resumeRounds, 1)
  assert.equal(result.budgetExhausted, true)
  assert.deepEqual(budget.snapshot(), {
    used: 1,
    remaining: 0,
    maxTotalAttempts: 1,
    exhausted: true,
    breakdown: { timeout_resume: 1 },
  })
})

await test('与 auto-fix 共享同一份总预算（不再 2+3 独立叠加）', async () => {
  const budget = createAttemptBudget({ maxTotalAttempts: 3 })
  // 模拟 verifier 的 auto-fix 已经用掉 1 次
  assert.equal(budget.consume('auto_fix').allowed, true)

  let calls = 0
  const result = await runTimeoutAutoResume({
    initialReport: hardTimeoutReport(),
    maxRounds: 2,
    attemptBudget: budget,
    resumeWorker: async () => {
      calls += 1
      return hardTimeoutReport({ ok: false, sessionId: 'sess-1', toolCalls: 1, durationMs: 10 })
    },
  })
  assert.equal(calls, 2)
  assert.equal(result.resumeRounds, 2)
  assert.equal(result.budgetExhausted, false)
  assert.deepEqual(budget.snapshot().breakdown, { auto_fix: 1, timeout_resume: 2 })
  assert.equal(budget.snapshot().remaining, 0)
})

await test('预算已耗尽时不消耗也不接力', async () => {
  const budget = createAttemptBudget({ maxTotalAttempts: 1 })
  budget.consume('auto_fix')
  const requests = []
  const result = await runTimeoutAutoResume({
    initialReport: hardTimeoutReport(),
    maxRounds: 2,
    attemptBudget: budget,
    resumeWorker: async (request) => { requests.push(request) },
  })
  assert.equal(requests.length, 0)
  assert.equal(result.resumeRounds, 0)
  assert.equal(result.budgetExhausted, true)
  // 被拒绝的尝试不会写入 breakdown
  assert.deepEqual(budget.snapshot().breakdown, { auto_fix: 1 })
  assert.equal(budget.snapshot().used, 1)
})

await test('不需要接力时不消耗预算', async () => {
  const budget = createAttemptBudget({ maxTotalAttempts: 4 })
  let calls = 0
  const result = await runTimeoutAutoResume({
    initialReport: { ok: true, sessionId: 's' },
    maxRounds: 2,
    attemptBudget: budget,
    resumeWorker: async () => { calls += 1 },
  })
  assert.equal(calls, 0)
  assert.equal(result.resumeRounds, 0)
  assert.equal(result.budgetExhausted, false)
  assert.equal(budget.snapshot().used, 0)
})

await test('attemptBudget 传入非法对象时按“未提供”处理', async () => {
  let calls = 0
  const result = await runTimeoutAutoResume({
    initialReport: hardTimeoutReport(),
    maxRounds: 1,
    attemptBudget: { noConsume: true },
    resumeWorker: async () => { calls += 1; return { ok: true } },
  })
  assert.equal(calls, 1)
  assert.equal(result.resumeRounds, 1)
  assert.equal(result.budgetExhausted, false)
})

// ---------- summary ----------
console.log('')
if (failed.length) {
  console.error(`✗ ${failed.length} 项失败，${passed} 项通过（${failed.length} failed, ${passed} passed）`)
  for (const f of failed) console.error(`  - ${f.name}`)
  process.exitCode = 1
} else {
  console.log(`✓ 全部通过：${passed} 项（all ${passed} checks passed）`)
}
