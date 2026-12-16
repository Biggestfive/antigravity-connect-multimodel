#!/usr/bin/env node
// Standalone tests for src/jobs/pipeline-runner.mjs.
// Run: node scripts/test-pipeline.mjs

import assert from 'node:assert/strict'
import {
  renderStageTemplate,
  normalizePipelineSpec,
  runPipeline,
} from '../src/jobs/pipeline-runner.mjs'

let passed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (err) {
    failures.push({ name, err })
    console.log(`  ✗ ${name}\n    ${err && err.message}`)
  }
}

function section(title) {
  console.log(`\n== ${title} ==`)
}

section('renderStageTemplate：模板插值')

await test('替换 prev.* 与 stages.<id>.* 占位符，changed 用换行拼接', () => {
  const context = {
    prev: {
      final: '实现完成',
      changed: ['src/a.mjs', 'src/b.mjs'],
      ok: false,
      error: 'boom',
    },
    stages: {
      impl: {
        final: 'impl output',
        changed: ['src/a.mjs'],
        ok: true,
        error: '',
      },
    },
  }
  const out = renderStageTemplate(
    'A={{prev.final}}|B={{prev.changed}}|C={{prev.ok}}|D={{prev.error}}|'
    + 'E={{stages.impl.final}}|F={{stages.impl.changed}}|G={{stages.impl.ok}}|H={{stages.impl.error}}',
    context,
  )
  assert.equal(
    out,
    'A=实现完成|B=src/a.mjs\nsrc/b.mjs|C=false|D=boom|'
    + 'E=impl output|F=src/a.mjs|G=true|H=',
  )
})

await test('缺失字段替换为空字符串且不抛异常', () => {
  assert.equal(
    renderStageTemplate(
      '{{prev.final}}|{{stages.nope.final}}|{{stages.impl.changed}}|{{prev.ok}}',
      { stages: { impl: {} } },
    ),
    '|||',
  )
  assert.equal(renderStageTemplate('{{prev.final}}', null), '')
  assert.equal(renderStageTemplate('{{prev.final}}'), '')
  assert.equal(renderStageTemplate('{{prev.error}}|{{stages.impl.error}}', { prev: {} }), '|')
})

await test('支持带连字符/点的 stageId，且替换后内容不再被二次解析', () => {
  const context = {
    prev: { final: '{{prev.ok}}' },
    stages: { 'build-api.v2': { final: 'v2-done' } },
  }
  assert.equal(renderStageTemplate('{{prev.final}}', context), '{{prev.ok}}')
  assert.equal(renderStageTemplate('{{stages.build-api.v2.final}}', context), 'v2-done')
})

await test('非字符串输入原样返回', () => {
  const obj = { a: 1 }
  assert.strictEqual(renderStageTemplate(obj, {}), obj)
  assert.strictEqual(renderStageTemplate(123, {}), 123)
  assert.strictEqual(renderStageTemplate(undefined, {}), undefined)
  assert.strictEqual(renderStageTemplate(null, {}), null)
})

section('normalizePipelineSpec：规范化与校验')

await test('填充默认 id / name / kind / 布尔字段并保留业务字段', () => {
  const spec = normalizePipelineSpec({
    stages: [
      { task: '实现功能', allowPaths: ['src/jobs/'] },
      { id: 'review', kind: 'verify', name: '独立审核', task: '审核 {{prev.final}}' },
      { kind: 'parallel', continueOnFailure: true, tasks: ['修复 a', { task: '修复 b', allowPaths: ['docs/'] }] },
    ],
  })
  assert.equal(spec.name, 'pipeline')
  assert.equal(spec.defaultWorkDir, null)
  assert.equal(spec.stopOnFailure, true)
  assert.deepEqual(spec.stages.map((s) => s.id), ['stage-1', 'review', 'stage-3'])
  assert.deepEqual(spec.stages.map((s) => s.name), ['stage-1', '独立审核', 'stage-3'])
  assert.deepEqual(spec.stages.map((s) => s.kind), ['single', 'verify', 'parallel'])
  assert.deepEqual(spec.stages.map((s) => s.continueOnFailure), [false, false, true])
  assert.deepEqual(spec.stages[0].allowPaths, ['src/jobs/'])
  assert.equal(spec.stages[2].tasks[1].allowPaths[0], 'docs/')
})

await test('非法 spec 抛出清晰错误', () => {
  const cases = [
    [null, /必须是对象/],
    [{}, /stages 必须是非空数组/],
    [{ stages: [] }, /stages 必须是非空数组/],
    [{ stages: new Array(13).fill({ task: 'x' }) }, /最多 12/],
    [{ stages: [{ task: 'x', kind: 'bogus' }] }, /kind/],
    [{ stages: [{ task: 'x', id: 'dup' }, { task: 'y', id: 'dup' }] }, /重复/],
    [{ stages: [{ kind: 'single' }] }, /task 必须是非空字符串/],
    [{ stages: [{ kind: 'parallel', tasks: [] }] }, /tasks 必须是非空数组/],
    [{ stages: [{ kind: 'parallel', tasks: [{ name: 'x' }] }] }, /tasks\[0\]\.task/],
    [{ stages: [{ task: 'x', continueOnFailure: 'yes' }] }, /continueOnFailure 必须是布尔值/],
    [{ stages: [{ task: 'x' }], stopOnFailure: 'no' }, /stopOnFailure 必须是布尔值/],
  ]
  for (const [input, pattern] of cases) {
    assert.throws(() => normalizePipelineSpec(input), pattern)
  }
})

section('runPipeline：串联、并行、失败与取消')

await test('single -> verify -> single 串联并传递上下文与 job 状态', async () => {
  const calls = []
  const spec = normalizePipelineSpec({
    name: 'demo',
    defaultWorkDir: '/repo',
    stages: [
      { id: 'impl', task: '实现功能' },
      { id: 'check', kind: 'verify', task: '校验 {{prev.final}}' },
      { id: 'doc', task: '基于 {{stages.impl.final}} 与 {{prev.final}} 写文档' },
    ],
  })
  const job = {}
  const result = await runPipeline({
    spec,
    job,
    runSingle: async (args) => {
      calls.push({ id: args.id, task: args.task, workDir: args.workDir })
      if (args.id === 'impl') {
        return { ok: true, final: 'impl-done', changed: ['src/a.mjs'], toolCalls: 3, durationMs: 10 }
      }
      return { ok: true, final: 'doc-done', changed: ['README.md'], toolCalls: 2, durationMs: 5 }
    },
    runVerify: async (args) => {
      calls.push({ id: args.id, task: args.task, workDir: args.workDir })
      return {
        ok: true,
        final: `verified:${args.task}`,
        changed: ['test/a.mjs'],
        toolCalls: 4,
        durationMs: 7,
      }
    },
  })

  assert.equal(result.ok, true)
  assert.equal(result.cancelled, false)
  assert.equal(result.pipelineName, 'demo')
  assert.equal(result.stagesTotal, 3)
  assert.equal(result.stagesCompleted, 3)
  assert.equal(result.failedStageId, null)
  assert.equal(result.toolCalls, 9)
  assert.equal(result.durationMs, 22)
  assert.deepEqual(result.changed, ['src/a.mjs', 'test/a.mjs', 'README.md'])
  assert.deepEqual(calls, [
    { id: 'impl', task: '实现功能', workDir: '/repo' },
    { id: 'check', task: '校验 impl-done', workDir: '/repo' },
    { id: 'doc', task: '基于 impl-done 与 verified:校验 impl-done 写文档', workDir: '/repo' },
  ])
  assert.equal(job.stageIndex, 3)
  assert.equal(job.stageTotal, 3)
  assert.equal(job.currentStageId, 'doc')
  assert.equal(job.toolCalls, 9)
  assert.equal(job.stageResults.length, 3)
  assert.match(job.lastEvent, /流水线「demo」完成/)
})

await test('parallel 阶段渲染每个子任务并汇总去重结果', async () => {
  const spec = normalizePipelineSpec({
    stages: [
      { id: 'impl', task: 'impl' },
      {
        id: 'batch',
        kind: 'parallel',
        tasks: ['修复 {{stages.impl.final}}', { task: '检查 {{prev.final}}', allowPaths: ['docs/'] }],
      },
    ],
  })
  let received = null
  const result = await runPipeline({
    spec,
    runSingle: async () => ({ ok: true, final: 'impl-done', changed: ['src/a.mjs'], toolCalls: 1, durationMs: 1 }),
    runParallel: async (args) => {
      received = args.tasks
      return {
        ok: true,
        changed: ['src/a.mjs', 'test/b.mjs'],
        toolCalls: 5,
        durationMs: 9,
        results: [{ ok: true }, { ok: true }],
      }
    },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(received, [
    '修复 impl-done',
    { task: '检查 impl-done', allowPaths: ['docs/'] },
  ])
  assert.deepEqual(result.changed, ['src/a.mjs', 'test/b.mjs'])
  assert.equal(result.toolCalls, 6)
  assert.equal(result.durationMs, 10)
})

await test('失败阶段短路：跳过后续并记录 failedStageId', async () => {
  const executed = []
  const result = await runPipeline({
    spec: normalizePipelineSpec({
      stages: [
        { id: 'a', task: 'a' },
        { id: 'b', task: 'b' },
        { id: 'c', task: '{{stages.b.final}}' },
      ],
    }),
    runSingle: async (args) => {
      executed.push(args.id)
      if (args.id === 'b') return { ok: false, error: 'test failed', toolCalls: 2, durationMs: 3 }
      return { ok: true, final: 'ok', toolCalls: 1, durationMs: 1 }
    },
  })
  assert.deepEqual(executed, ['a', 'b'])
  assert.equal(result.ok, false)
  assert.equal(result.cancelled, false)
  assert.equal(result.failedStageId, 'b')
  assert.equal(result.stagesCompleted, 2)
  assert.equal(result.stages[1].error, 'test failed')
})

await test('continueOnFailure 与 stopOnFailure:false 均继续执行', async () => {
  const executed = []
  const result = await runPipeline({
    spec: normalizePipelineSpec({
      stages: [
        { id: 'a', task: 'a' },
        { id: 'b', task: 'b', continueOnFailure: true },
        { id: 'c', task: 'c' },
      ],
    }),
    runSingle: async (args) => {
      executed.push(args.id)
      if (args.id === 'b') return { ok: false, error: 'non-fatal' }
      return { ok: true, final: args.id }
    },
  })
  assert.deepEqual(executed, ['a', 'b', 'c'])
  assert.equal(result.ok, false)
  assert.equal(result.failedStageId, null)
  assert.equal(result.stagesCompleted, 3)
  assert.equal(result.stages[1].ok, false)

  executed.length = 0
  const result2 = await runPipeline({
    spec: normalizePipelineSpec({
      stopOnFailure: false,
      stages: [
        { id: 'a', task: 'a' },
        { id: 'b', task: 'b' },
        { id: 'c', task: 'c' },
      ],
    }),
    runSingle: async (args) => {
      executed.push(args.id)
      return { ok: args.id !== 'b', error: args.id === 'b' ? 'non-fatal' : '' }
    },
  })
  assert.deepEqual(executed, ['a', 'b', 'c'])
  assert.equal(result2.failedStageId, null)
  assert.equal(result2.ok, false)
})

await test('中途取消：下一阶段前检查 isCancelled 并中止', async () => {
  const executed = []
  let cancel = false
  const job = {}
  const spec = normalizePipelineSpec({
    stages: [
      { id: 'a', task: 'a' },
      { id: 'b', task: 'b' },
      { id: 'c', task: 'c' },
    ],
  })
  const result = await runPipeline({
    spec,
    job,
    isCancelled: () => cancel,
    runSingle: async (args) => {
      executed.push(args.id)
      cancel = true
      return { ok: true, final: args.id, toolCalls: 1, durationMs: 2 }
    },
  })
  assert.deepEqual(executed, ['a'])
  assert.equal(result.cancelled, true)
  assert.equal(result.ok, false)
  assert.equal(result.stagesCompleted, 1)
  assert.equal(result.failedStageId, null)
  assert.match(job.lastEvent, /已取消/)

  let called = false
  const upfront = await runPipeline({
    spec,
    isCancelled: () => true,
    runSingle: async () => { called = true; return { ok: true } },
  })
  assert.equal(upfront.cancelled, true)
  assert.equal(upfront.stagesCompleted, 0)
  assert.equal(called, false)
})

await test('runner 抛异常或缺回调时转为失败阶段结果', async () => {
  const spec = normalizePipelineSpec({ stages: [{ id: 'a', task: 'a' }] })
  const thrown = await runPipeline({
    spec,
    runSingle: async () => { throw new Error('boom') },
  })
  assert.equal(thrown.ok, false)
  assert.equal(thrown.stages[0].ok, false)
  assert.equal(thrown.stages[0].error, 'boom')

  const missing = await runPipeline({ spec })
  assert.equal(missing.ok, false)
  assert.match(missing.stages[0].error, /未提供 runSingle 回调/)
})

console.log('')
if (failures.length) {
  console.error(`✗ ${failures.length} 项失败，${passed} 项通过（${failures.length} failed, ${passed} passed）`)
  for (const f of failures) {
    console.error(`  - ${f.name}`)
    console.error(`    ${f.err && (f.err.stack || f.err.message)}`)
  }
  process.exitCode = 1
} else {
  console.log(`✓ 全部通过：${passed} 项（all ${passed} checks passed）`)
}
