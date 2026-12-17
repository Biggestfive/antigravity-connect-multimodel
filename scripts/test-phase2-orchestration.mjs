#!/usr/bin/env node
// Phase 2 orchestration tests (pure Node built-ins, zero external dependencies, no child processes).
//
// Three new pipeline capabilities are covered:
//
//   1. DAG 依赖图与条件分支 (`dependsOn` / `when`) — src/jobs/pipeline-runner.mjs
//      `normalizePipelineSpec` rejects an unknown stage id, a self-dependency and any multi-node
//      cycle; `runPipeline` switches to wave-based scheduling, so a diamond (A -> B,C concurrent -> D)
//      really does start B and C together and only then runs D. `when` decides whether a ready stage
//      executes: `on_success` skips on a failed predecessor, `on_failure` runs only on a failure,
//      `always` runs regardless, and a skipped predecessor propagates to non-`always` successors.
//   2. 黑板共享契约 (`contractFile`) — `applySharedContract` / `sharedContractNotice` /
//      `resolveContractPath` / `contractIsOutOfScope`, plus their wiring: the read-only notice lands
//      in `single` and every `parallel` branch prompt (pipeline level, overridden per stage), exactly
//      once even when the dispatcher re-applies it, with an extra out-of-scope warning when the
//      branch's `allowPaths` cannot cover the contract file.
//   3. Evaluator-Optimizer 异构评审闭环 (`reviewBy`) — src/worker/dispatcher.mjs
//      `runPipelineSingleStage` with a stubbed `runWorkerWithFallback`: round 1 REJECT -> automatic
//      rework in the SAME `sessionId` -> round 2 PASS => stage `ok:true` with
//      `review = { verdict:'PASS', rounds:2 }`; exhausting `maxRounds` with a REJECT fails the stage
//      while keeping `review.issues`; every degradation path (unparseable / failed / unconfigurable
//      judge, missing session, dryRun, failed executor) is asserted too.
//
// Run: node scripts/test-phase2-orchestration.mjs

import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  SHARED_CONTRACT_TITLE,
  renderStageTemplate,
  resolveContractPath,
  contractIsOutOfScope,
  sharedContractNotice,
  applySharedContract,
  normalizePipelineSpec,
  runPipeline,
} from '../src/jobs/pipeline-runner.mjs'
import { createWorkerDispatcher } from '../src/worker/dispatcher.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(__dirname, '..')

// ---------- tiny test harness ----------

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Number of non-overlapping occurrences of `needle` in `haystack`. */
function countOccurrences(haystack, needle) {
  const text = String(haystack === undefined || haystack === null ? '' : haystack)
  if (!needle) return 0
  let count = 0
  let at = text.indexOf(needle)
  while (at !== -1) {
    count += 1
    at = text.indexOf(needle, at + needle.length)
  }
  return count
}

/** Backslash-insensitive compare for paths built by `path.resolve` on either platform. */
function samePath(a, b) {
  return String(a).replace(/\\/g, '/') === String(b).replace(/\\/g, '/')
}

/**
 * Concurrency latch: `down()` marks an arrival, `waitOrTimeout()` releases as soon as the expected
 * number of stages arrived — and never hangs the suite when they did not arrive (the assertion on
 * `arrived` is what fails, not the test run).
 */
function makeLatch(expected) {
  let arrived = 0
  let release
  const promise = new Promise((resolve) => { release = resolve })
  return {
    down() {
      arrived += 1
      if (arrived >= expected && release) release()
    },
    get arrived() { return arrived },
    async waitOrTimeout(ms = 400) {
      await Promise.race([promise, sleep(ms)])
    },
  }
}

// ===========================================================================
// 1. normalizePipelineSpec — DAG / when / reviewBy / contractFile 校验
// ===========================================================================

section('normalizePipelineSpec：dependsOn / when / reviewBy / contractFile 校验')

await test('dependsOn 与 when 规范化：去空白、去重、大小写归一，省略时不造假字段', () => {
  const spec = normalizePipelineSpec({
    stages: [
      { id: 'a', task: 'a', dependsOn: [] },
      // 同一 id 的三种写法（两侧空白 / 原样 / 中间多余空白）都应归一到同一个 'a'。
      { id: 'b', task: 'b', dependsOn: [' a ', 'a', '  a  '], when: '  ALWAYS ' },
      { id: 'c', task: 'c', dependsOn: ['b'], when: 'On_Failure' },
      { id: 'd', task: 'd' },
    ],
  })
  assert.deepEqual(spec.stages[0].dependsOn, [], '显式空数组 = 首波立即开始')
  assert.deepEqual(spec.stages[1].dependsOn, ['a'], 'trim + 去重')
  assert.equal(spec.stages[1].when, 'always', 'when 去空白并转小写')
  assert.deepEqual(spec.stages[2].dependsOn, ['b'])
  assert.equal(spec.stages[2].when, 'on_failure', 'when 大小写不敏感')
  assert.equal(Object.prototype.hasOwnProperty.call(spec.stages[3], 'dependsOn'), false, '未声明 dependsOn 时不注入')
  assert.equal(Object.prototype.hasOwnProperty.call(spec.stages[3], 'when'), false, '未声明 when 时不注入')
})

await test('dependsOn 引用不存在的阶段 id 时报错', () => {
  assert.throws(
    () => normalizePipelineSpec({ stages: [{ id: 'a', task: 'a', dependsOn: ['ghost'] }] }),
    /引用了不存在的阶段：ghost/,
  )
  // 引用后面的阶段同样成环（省略 dependsOn = 依赖上一个阶段），必须点名环路径。
  assert.throws(
    () => normalizePipelineSpec({
      stages: [{ id: 'a', task: 'a', dependsOn: ['b'] }, { id: 'b', task: 'b' }],
    }),
    /cycle detected/,
  )
})

await test('dependsOn 自依赖报错', () => {
  assert.throws(
    () => normalizePipelineSpec({ stages: [{ id: 'solo', task: 'x', dependsOn: ['solo'] }] }),
    /阶段「solo」的 dependsOn 不能引用自身/,
  )
  // 自依赖写在别的字段里也一样拦不住：trim 后仍命中自身 id。
  assert.throws(
    () => normalizePipelineSpec({ stages: [{ id: 'solo', task: 'x', dependsOn: [' solo '] }] }),
    /不能引用自身/,
  )
})

await test('dependsOn 多节点环路（A -> B -> A / A -> B -> C -> A）报错并给出环路径', () => {
  assert.throws(
    () => normalizePipelineSpec({
      stages: [
        { id: 'a', task: 'a', dependsOn: ['b'] },
        { id: 'b', task: 'b', dependsOn: ['a'] },
      ],
    }),
    /pipeline 阶段依赖存在环（cycle detected）：a -> b -> a/,
  )
  assert.throws(
    () => normalizePipelineSpec({
      stages: [
        { id: 'a', task: 'a', dependsOn: ['c'] },
        { id: 'b', task: 'b', dependsOn: ['a'] },
        { id: 'c', task: 'c', dependsOn: ['b'] },
      ],
    }),
    /cycle detected/,
  )
  // 菱形 DAG（合法）不得被误判为环。
  assert.doesNotThrow(() => normalizePipelineSpec({
    stages: [
      { id: 'a', task: 'a', dependsOn: [] },
      { id: 'b', task: 'b', dependsOn: ['a'] },
      { id: 'c', task: 'c', dependsOn: ['a'] },
      { id: 'd', task: 'd', dependsOn: ['b', 'c'] },
    ],
  }))
})

await test('dependsOn / when 的非法类型给出清晰错误', () => {
  const cases = [
    [{ stages: [{ id: 'a', task: 'a', dependsOn: 'b' }] }, /dependsOn 必须是阶段 id 字符串数组/],
    [{ stages: [{ id: 'a', task: 'a', dependsOn: {} }] }, /dependsOn 必须是阶段 id 字符串数组/],
    [{ stages: [{ id: 'a', task: 'a', dependsOn: [42] }] }, /dependsOn 必须是非空字符串数组/],
    [{ stages: [{ id: 'a', task: 'a', dependsOn: ['  '] }] }, /dependsOn 必须是非空字符串数组/],
    [{ stages: [{ id: 'a', task: 'a', dependsOn: [null] }] }, /dependsOn 必须是非空字符串数组/],
    [{ stages: [{ id: 'a', task: 'a', when: 42 }] }, /when 必须是 'always' \| 'on_success' \| 'on_failure'/],
    [{ stages: [{ id: 'a', task: 'a', when: 'sometimes' }] }, /when 必须是 always \| on_success \| on_failure，实际：sometimes/],
  ]
  for (const [input, pattern] of cases) {
    assert.throws(() => normalizePipelineSpec(input), pattern, `应拒绝：${JSON.stringify(input)}`)
  }
})

await test('reviewBy 仅接受 kind=single，规范化 route/model/thinkingEffort 并把 maxRounds 钳到 1..3', () => {
  const spec = normalizePipelineSpec({
    stages: [
      {
        id: 'impl',
        task: '实现',
        reviewBy: { route: ' trae ', model: ' judge-model ', thinkingEffort: ' high ', maxRounds: 9 },
      },
      { id: 'p', kind: 'parallel', tasks: ['x'] },
    ],
  })
  assert.deepEqual(
    spec.stages[0].reviewBy,
    { route: 'trae', model: 'judge-model', thinkingEffort: 'high', maxRounds: 3 },
    'route/model/effort 去空白，maxRounds 超上限按 3 钳制',
  )
  assert.equal(Object.prototype.hasOwnProperty.call(spec.stages[1], 'reviewBy'), false, '未配置时不注入 reviewBy')

  const def = normalizePipelineSpec({ stages: [{ id: 'a', task: 'a', reviewBy: { route: 'trae', model: 'judge-model' } }] })
  assert.equal(def.stages[0].reviewBy.maxRounds, 1, 'maxRounds 默认 1')
  const blankEffort = normalizePipelineSpec({
    stages: [{ id: 'a', task: 'a', reviewBy: { route: 'trae', model: 'j', thinkingEffort: '   ' } }],
  })
  assert.equal(Object.prototype.hasOwnProperty.call(blankEffort.stages[0].reviewBy, 'thinkingEffort'), false, '空白 effort 不落字段')
  assert.equal(
    normalizePipelineSpec({ stages: [{ id: 'a', task: 'a', reviewBy: { route: 't', model: 'j', maxRounds: '2' } }] })
      .stages[0].reviewBy.maxRounds,
    2,
    '数字字符串 maxRounds 可用',
  )
  assert.equal(
    normalizePipelineSpec({ stages: [{ id: 'a', task: 'a', reviewBy: { route: 't', model: 'j', maxRounds: 2.7 } }] })
      .stages[0].reviewBy.maxRounds,
    2,
    '小数 maxRounds 截断',
  )
  assert.equal(
    normalizePipelineSpec({ stages: [{ id: 'a', task: 'a', reviewBy: { route: 't', model: 'j', maxRounds: 0 } }] })
      .stages[0].reviewBy.maxRounds,
    1,
    '0 轮按 1 轮下限处理',
  )
})

await test('reviewBy 非法配置报错（含用在 parallel / verify 阶段）', () => {
  const cases = [
    [{ stages: [{ id: 'p', kind: 'parallel', tasks: ['x'], reviewBy: { route: 't', model: 'j' } }] }, /reviewBy 仅支持 kind='single'/],
    [{ stages: [{ id: 'v', kind: 'verify', reviewBy: { route: 't', model: 'j' } }] }, /reviewBy 仅支持 kind='single'/],
    [{ stages: [{ id: 'a', task: 'a', reviewBy: [{ route: 't', model: 'j' }] }] }, /reviewBy 必须是对象/],
    [{ stages: [{ id: 'a', task: 'a', reviewBy: 'workbuddy'}] }, /reviewBy 必须是对象/],
    [{ stages: [{ id: 'a', task: 'a', reviewBy: { model: 'j' } }] }, /reviewBy\.route 必须是非空字符串/],
    [{ stages: [{ id: 'a', task: 'a', reviewBy: { route: '  ', model: 'j' } }] }, /reviewBy\.route 必须是非空字符串/],
    [{ stages: [{ id: 'a', task: 'a', reviewBy: { route: 't' } }] }, /reviewBy\.model 必须是非空字符串/],
    [{ stages: [{ id: 'a', task: 'a', reviewBy: { route: 't', model: '   ' } }] }, /reviewBy\.model 必须是非空字符串/],
    [{ stages: [{ id: 'a', task: 'a', reviewBy: { route: 't', model: 'j', thinkingEffort: 42 } }] }, /thinkingEffort 必须是字符串/],
    [{ stages: [{ id: 'a', task: 'a', reviewBy: { route: 't', model: 'j', maxRounds: 'many' } }] }, /maxRounds 必须是正整数/],
  ]
  for (const [input, pattern] of cases) {
    assert.throws(() => normalizePipelineSpec(input), pattern, `应拒绝：${JSON.stringify(input)}`)
  }
})

await test('contractFile：顶层与阶段级都去空白，非法值报错，缺省归一为 null 且不造假字段', () => {
  const spec = normalizePipelineSpec({
    contractFile: '  docs/api-contract.md  ',
    stages: [
      { id: 'a', task: 'a' },
      { id: 'b', task: 'b', contractFile: 'docs/stage-b.md' },
      { id: 'c', task: 'c', contractFile: null },
    ],
  })
  assert.equal(spec.contractFile, 'docs/api-contract.md', '顶层 contractFile 去空白')
  assert.equal(spec.stages[0].contractFile, undefined, '阶段未声明时不注入 contractFile')
  assert.equal(spec.stages[1].contractFile, 'docs/stage-b.md', '阶段级 contractFile 保留')
  assert.equal(Object.prototype.hasOwnProperty.call(spec.stages[2], 'contractFile'), false, 'null 被删键，回落到顶层')

  const bare = normalizePipelineSpec({ stages: [{ id: 'a', task: 'a' }] })
  assert.equal(bare.contractFile, null, '顶层缺省归一为 null')

  const cases = [
    [{ stages: [{ id: 'a', task: 'a' }], contractFile: '' }, /pipeline spec\.contractFile 必须是非空字符串/],
    [{ stages: [{ id: 'a', task: 'a' }], contractFile: '   ' }, /pipeline spec\.contractFile 必须是非空字符串/],
    [{ stages: [{ id: 'a', task: 'a' }], contractFile: ['docs/a.md'] }, /pipeline spec\.contractFile 必须是非空字符串/],
    [{ stages: [{ id: 'a', task: 'a' }], contractFile: 42 }, /pipeline spec\.contractFile 必须是非空字符串/],
    [{ stages: [{ id: 'a', task: 'a', contractFile: '' }] }, /stages\[0\]\.contractFile 必须是非空字符串/],
    [{ stages: [{ id: 'a', task: 'a', contractFile: {} }] }, /stages\[0\]\.contractFile 必须是非空字符串/],
  ]
  for (const [input, pattern] of cases) {
    assert.throws(() => normalizePipelineSpec(input), pattern, `应拒绝：${JSON.stringify(input)}`)
  }
})

// ===========================================================================
// 2. runPipeline — DAG 波次调度
// ===========================================================================

section('runPipeline：DAG 波次调度与上下文')

await test('菱形 DAG：A -> (B ∥ C) -> D，B/C 确实并发、D 等齐两个前驱才执行', async () => {
  const events = []
  const bcLatch = makeLatch(2)
  const spec = normalizePipelineSpec({
    name: 'diamond',
    defaultWorkDir: pluginRoot,
    stages: [
      { id: 'a', task: '拆解', dependsOn: [] },
      { id: 'b', task: '后端 {{stages.a.final}}', dependsOn: ['a'] },
      { id: 'c', task: '前端 {{stages.a.final}}', dependsOn: ['a'] },
      { id: 'd', task: '汇合 {{stages.b.final}}+{{stages.c.final}} prev={{prev.final}}', dependsOn: ['b', 'c'] },
    ],
  })
  const job = {}
  const result = await runPipeline({
    spec,
    job,
    runSingle: async (args) => {
      events.push(`start:${args.id}`)
      if (args.id === 'b' || args.id === 'c') {
        // 两个分支都在自己「结束」之前等到对方「开始」：只有真并发才可能达成。
        bcLatch.down()
        await bcLatch.waitOrTimeout()
        events.push(`latch:${args.id}=${bcLatch.arrived}`)
        await sleep(args.id === 'b' ? 10 : 30)
      } else {
        await sleep(5)
      }
      events.push(`end:${args.id}`)
      return { ok: true, final: `${args.id}-done`, changed: [`src/${args.id}.mjs`], toolCalls: 1, durationMs: 5 }
    },
  })

  assert.equal(bcLatch.arrived, 2, 'B 与 C 都进入了同一波次')
  assert.deepEqual(
    events.filter((e) => e.startsWith('latch:')),
    ['latch:b=2', 'latch:c=2'],
    'B/C 各自收尾时另一个已经在跑（波次并发，而非串行）',
  )
  const idx = (name) => events.indexOf(name)
  assert.ok(idx('start:a') < idx('start:b') && idx('start:a') < idx('start:c'), 'A 先于 B/C 开始')
  assert.ok(idx('end:b') < idx('start:d') && idx('end:c') < idx('start:d'), 'D 在 B、C 都完成之后才开始')
  assert.equal(events.filter((e) => e.startsWith('start:')).length, 4, '四个阶段各执行一次')

  assert.equal(result.ok, true, JSON.stringify(result.stages))
  assert.equal(result.dag, true, 'DAG 模式在 summary 上如实标注')
  assert.equal(result.stagesSkipped, 0, '全成功时没有跳过阶段')
  assert.equal(result.stagesCompleted, 4)
  assert.equal(result.failedStageId, null)
  assert.deepEqual(result.stages.map((s) => s.id), ['a', 'b', 'c', 'd'], '报告按 spec 顺序返回，与完成顺序无关')
  assert.deepEqual(job.stageResults.map((s) => s.id).slice(0, 1), ['a'], 'job.stageResults 保留实时完成顺序（A 最先）')
  assert.equal(job.stageResults[job.stageResults.length - 1].id, 'd', 'job.stageResults 最后一个仍是 D')

  assert.equal(result.stages[3].final, 'd-done')
  assert.ok(
    ['src/a.mjs', 'src/b.mjs', 'src/c.mjs', 'src/d.mjs'].every((f) => result.changed.includes(f))
    && result.changed.length === 4,
    `changed 汇总四个阶段的文件（去重）：${JSON.stringify(result.changed)}`,
  )
})

await test('DAG 模板上下文：prev 取 dependsOn 最后一个前驱，stages.<id> 可跨分支引用', async () => {
  const seen = {}
  await runPipeline({
    spec: {
      stages: [
        { id: 'a', task: 'A', dependsOn: [] },
        { id: 'b', task: 'B-of-{{prev.final}}', dependsOn: ['a'] },
        { id: 'c', task: 'C-of-{{prev.final}}', dependsOn: ['a'] },
        { id: 'd', task: 'D b={{stages.b.final}} c={{stages.c.final}} prev={{prev.final}}', dependsOn: ['b', 'c'] },
      ],
    },
    runSingle: async (args) => {
      seen[args.id] = args.task
      return { ok: true, final: `${args.id}!` }
    },
  })
  // 前驱 a 的 final 由 runSingle 返回 `${id}!`（小写 id），模板替换不做大小写改写。
  assert.equal(seen.b, 'B-of-a!', 'dependsOn 只有一个前驱时 prev 就是它（a 的 final）')
  assert.equal(seen.c, 'C-of-a!')
  assert.equal(
    seen.d,
    'D b=b! c=c! prev=c!',
    'prev = dependsOn 数组里最后一个前驱（c），且可按 id 引用任意分支结果',
  )
})

await test('dependsOn: [] 让多个根阶段同处首波；未声明 dependsOn 的阶段仍按书写顺序排波', async () => {
  const order = []
  const roots = makeLatch(2)
  const result = await runPipeline({
    spec: {
      stages: [
        { id: 'r1', task: 'r1', dependsOn: [] },
        { id: 'r2', task: 'r2', dependsOn: [] },
        { id: 'follower', task: 'follower' },
        { id: 'join', task: 'join', dependsOn: ['follower'] },
      ],
    },
    runSingle: async (args) => {
      order.push(`start:${args.id}`)
      if (args.id === 'r1' || args.id === 'r2') {
        roots.down()
        await roots.waitOrTimeout()
      }
      await sleep(5)
      order.push(`end:${args.id}`)
      return { ok: true, final: args.id }
    },
  })
  assert.deepEqual(
    order.filter((e) => e.startsWith('start:')),
    ['start:r1', 'start:r2', 'start:follower', 'start:join'],
    '两个 [] 根阶段同波并发，follower 隐式接在 r2 之后，join 再等 follower',
  )
  assert.equal(roots.arrived, 2)
  assert.equal(result.ok, true, JSON.stringify(result.stages))
  assert.equal(result.stagesSkipped, 0)
})

await test('DAG 不再全局短路：失败分支只影响自己的后继，独立分支照跑', async () => {
  const ran = []
  const result = await runPipeline({
    spec: {
      stages: [
        { id: 'bad', task: 'bad', dependsOn: [] },
        { id: 'good', task: 'good', dependsOn: [] },
        { id: 'after-good', task: 'after-good', dependsOn: ['good'] },
        { id: 'after-bad', task: 'after-bad', dependsOn: ['bad'] },
      ],
    },
    runSingle: async (args) => {
      ran.push(args.id)
      return args.id === 'bad'
        ? { ok: false, error: 'boom' }
        : { ok: true, final: args.id }
    },
  })
  assert.deepEqual(ran, ['bad', 'good', 'after-good'], 'when=on_success 只让 bad 的后继被跳过')
  assert.equal(result.ok, false)
  assert.equal(result.failedStageId, 'bad', '首个失败阶段被点名')
  assert.equal(result.stagesSkipped, 1)
  assert.equal(result.stagesCompleted, 4)
  const skipped = result.stages.find((s) => s.id === 'after-bad')
  assert.equal(skipped.skipped, true)
  assert.equal(skipped.ok, false)
  assert.match(skipped.error, /^跳过：前驱阶段「bad」失败（when=on_success）$/, `跳过原因：${skipped.error}`)
  assert.equal(skipped.report, null, '跳过阶段没有 report')
  assert.equal(skipped.toolCalls, 0)
})

await test('DAG 模式下取消：波次开始前命中 isCancelled 即中止并标注 cancelled', async () => {
  const ran = []
  const result = await runPipeline({
    spec: {
      stages: [
        { id: 'a', task: 'a', dependsOn: [] },
        { id: 'b', task: 'b', dependsOn: ['a'] },
      ],
    },
    isCancelled: () => ran.length > 0,
    runSingle: async (args) => {
      ran.push(args.id)
      return { ok: true, final: args.id }
    },
  })
  assert.deepEqual(ran, ['a'], '下一波开始前就停止派发')
  assert.equal(result.cancelled, true)
  assert.equal(result.ok, false)
  assert.equal(result.stagesCompleted, 1)
})

await test('回归护栏：没有任何 dependsOn 时仍是线性短路语义，when 不参与判定', async () => {
  const ran = []
  const result = await runPipeline({
    spec: {
      stages: [
        { id: 'a', task: 'a' },
        { id: 'b', task: 'b', continueOnFailure: true },
        { id: 'c', task: 'c', when: 'on_failure' },
      ],
    },
    runSingle: async (args) => {
      ran.push(args.id)
      return args.id === 'b' ? { ok: false, error: 'soft' } : { ok: true, final: args.id }
    },
  })
  assert.deepEqual(ran, ['a', 'b', 'c'], '线性模式沿用 continueOnFailure 语义，when 不改变派发')
  assert.equal(Object.prototype.hasOwnProperty.call(result, 'dag'), false, '线性 summary 不新增 dag 键')
  assert.equal(Object.prototype.hasOwnProperty.call(result, 'stagesSkipped'), false, '线性 summary 不新增 stagesSkipped 键')
  assert.equal(result.ok, false)
  assert.equal(result.failedStageId, null, 'continueOnFailure 阶段不计为短路点（与 Phase 1 行为一致）')
})

// ===========================================================================
// 3. runPipeline — when 条件分支
// ===========================================================================

section('runPipeline：when = on_success / on_failure / always')

await test('on_failure：前驱失败时执行清理分支，全成功时跳过自己', async () => {
  // 失败路径：cleanup(when=on_failure) 执行，report(when=on_success) 跳过。
  const ranFail = []
  const failed = await runPipeline({
    spec: {
      stages: [
        { id: 'impl', task: 'impl', dependsOn: [] },
        { id: 'cleanup', task: 'cleanup', dependsOn: ['impl'], when: 'on_failure' },
        { id: 'ship', task: 'ship', dependsOn: ['impl'] },
      ],
    },
    runSingle: async (args) => {
      ranFail.push(args.id)
      return args.id === 'impl' ? { ok: false, error: 'verify failed' } : { ok: true, final: args.id }
    },
  })
  assert.deepEqual(ranFail, ['impl', 'cleanup'], 'on_failure 分支在失败后被执行')
  assert.equal(failed.stagesSkipped, 1, '只有 when=on_success 的 ship 被跳过')
  assert.equal(failed.ok, false)
  assert.equal(failed.failedStageId, 'impl')
  assert.match(failed.stages.find((s) => s.id === 'ship').error, /跳过：前驱阶段「impl」失败/)
  assert.equal(failed.stages.find((s) => s.id === 'cleanup').ok, true, '清理分支自身执行成功')

  // 成功路径：cleanup 反过来被跳过。
  const ranOk = []
  const passedRun = await runPipeline({
    spec: {
      stages: [
        { id: 'impl', task: 'impl', dependsOn: [] },
        { id: 'cleanup', task: 'cleanup', dependsOn: ['impl'], when: 'on_failure' },
        { id: 'ship', task: 'ship', dependsOn: ['impl'] },
      ],
    },
    runSingle: async (args) => {
      ranOk.push(args.id)
      return { ok: true, final: args.id }
    },
  })
  assert.deepEqual(ranOk, ['impl', 'ship'], '全成功时 on_failure 分支不得执行')
  assert.equal(passedRun.stagesSkipped, 1)
  assert.equal(passedRun.ok, true, '被跳过的 on_failure 分支不算失败')
  assert.equal(passedRun.failedStageId, null)
  const skippedCleanup = passedRun.stages.find((s) => s.id === 'cleanup')
  assert.equal(skippedCleanup.skipped, true)
  assert.match(skippedCleanup.error, /^跳过：前驱阶段全部成功（when=on_failure 只在失败后执行）$/)
})

await test('always：无论前驱成败都执行（且不受前驱跳过影响）', async () => {
  const ran = []
  const makeSpec = () => ({
    stages: [
      { id: 'impl', task: 'impl', dependsOn: [] },
      { id: 'notify', task: 'notify', dependsOn: ['impl'], when: 'always' },
    ],
  })
  const failRun = await runPipeline({
    spec: makeSpec(),
    runSingle: async (args) => {
      ran.push(`fail:${args.id}`)
      return args.id === 'impl' ? { ok: false, error: 'boom' } : { ok: true, final: args.id }
    },
  })
  assert.deepEqual(ran, ['fail:impl', 'fail:notify'], '前驱失败时 always 仍执行')
  assert.equal(failRun.stagesSkipped, 0)

  ran.length = 0
  const okRun = await runPipeline({
    spec: makeSpec(),
    runSingle: async (args) => {
      ran.push(`ok:${args.id}`)
      return { ok: true, final: args.id }
    },
  })
  assert.deepEqual(ran, ['ok:impl', 'ok:notify'], '前驱成功时 always 同样执行')
  assert.equal(okRun.ok, true)
})

await test('on_failure 在多前驱下「至少一个失败即执行」，always 还能接住被跳过的前驱', async () => {
  const ran = []
  const result = await runPipeline({
    spec: {
      stages: [
        { id: 'api', task: 'api', dependsOn: [] },
        { id: 'ui', task: 'ui', dependsOn: [] },
        { id: 'cleanup', task: 'cleanup', dependsOn: ['api', 'ui'], when: 'on_failure' },
        { id: 'audit', task: 'audit', dependsOn: ['cleanup'], when: 'always' },
      ],
    },
    runSingle: async (args) => {
      ran.push(args.id)
      // api 成功、ui 失败：cleanup 必须被触发（at least one failed）。
      return args.id === 'ui' ? { ok: false, error: 'ui broke' } : { ok: true, final: args.id }
    },
  })
  assert.ok(ran.includes('cleanup'), '多前驱中任一失败即触发 on_failure')
  assert.ok(ran.includes('audit'), 'always 接住 cleanup 之后继续跑')
  assert.equal(result.stages.find((s) => s.id === 'cleanup').ok, true)
  assert.equal(result.stagesSkipped, 0)
})

await test('前驱被跳过时非 always 后继一并跳过（跳过沿图传播）', async () => {
  const ran = []
  const result = await runPipeline({
    spec: {
      stages: [
        { id: 'root', task: 'root', dependsOn: [] },
        { id: 'mid', task: 'mid', dependsOn: ['root'] },
        { id: 'leaf', task: 'leaf', dependsOn: ['mid'] },
        { id: 'watcher', task: 'watcher', dependsOn: ['mid'], when: 'always' },
      ],
    },
    runSingle: async (args) => {
      ran.push(args.id)
      return args.id === 'root' ? { ok: false, error: 'root failed' } : { ok: true, final: args.id }
    },
  })
  assert.deepEqual(ran, ['root', 'watcher'], 'mid 被跳过后 leaf 也不得执行，只有 always 例外')
  assert.equal(result.stagesSkipped, 2, 'mid + leaf 两级都记为跳过')
  const leaf = result.stages.find((s) => s.id === 'leaf')
  assert.match(leaf.error, /^跳过：前驱阶段被跳过$/, `传播原因：${leaf.error}`)
  assert.equal(result.stages.find((s) => s.id === 'watcher').ok, true)
})

// ===========================================================================
// 4. 黑板共享契约 contractFile
// ===========================================================================

section('共享契约：applySharedContract / sharedContractNotice / contractIsOutOfScope')

await test('resolveContractPath：相对路径锚定 workDir，绝对路径与缺 workDir 原样返回', () => {
  assert.ok(
    samePath(resolveContractPath('docs/api.md', pluginRoot), path.resolve(pluginRoot, 'docs', 'api.md')),
    '相对路径按 workDir 解析为绝对路径',
  )
  assert.ok(
    samePath(resolveContractPath('  docs/api.md  ', `  ${pluginRoot}  `), path.resolve(pluginRoot, 'docs', 'api.md')),
    'contractFile 与 workDir 都先去空白',
  )
  assert.equal(resolveContractPath('/abs/api.md', pluginRoot), '/abs/api.md', '绝对路径不再拼接')
  assert.equal(resolveContractPath('C:/x/api.md', pluginRoot), 'C:/x/api.md', 'Windows 盘符绝对路径同样识别')
  assert.equal(resolveContractPath('docs/api.md', ''), 'docs/api.md', '无 workDir 时保留原值')
  assert.equal(resolveContractPath('docs/api.md', null), 'docs/api.md')
  assert.equal(resolveContractPath('', pluginRoot), '', '空 contractFile → 空路径')
  assert.equal(resolveContractPath(null, pluginRoot), '')
  assert.equal(resolveContractPath(undefined, pluginRoot), '')
  assert.equal(resolveContractPath('   ', pluginRoot), '')
})

await test('contractIsOutOfScope：allowPaths 覆盖契约即安全，未覆盖才判定越界', () => {
  const contract = 'docs/api.md'
  assert.equal(contractIsOutOfScope(['src/'], contract, pluginRoot), true, '只允许改 src/ 时契约在范围外')
  assert.equal(contractIsOutOfScope(['docs/'], contract, pluginRoot), false, '目录前缀覆盖契约')
  assert.equal(contractIsOutOfScope(['docs/api.md'], contract, pluginRoot), false, '精确文件覆盖契约')
  assert.equal(contractIsOutOfScope(['docs\\api.md'], contract, pluginRoot), false, '反斜杠写法同样比对')
  assert.equal(contractIsOutOfScope(['src/', 'docs/'], contract, pluginRoot), false, '任一允许项覆盖即可')
  assert.equal(contractIsOutOfScope(undefined, contract, pluginRoot), false, '未声明 allowPaths 不做越界判定')
  assert.equal(contractIsOutOfScope([], contract, pluginRoot), false, '空数组按未声明处理')
  assert.equal(contractIsOutOfScope(['src/'], '', pluginRoot), false, '没有契约文件时无从判定')
  assert.equal(contractIsOutOfScope(['src/'], null, pluginRoot), false)
  assert.ok(
    contractIsOutOfScope([path.resolve(pluginRoot, 'src')], 'docs/api.md', pluginRoot),
    '绝对 allowPaths 也能正确比对出越界',
  )
})

await test('sharedContractNotice：标题/只读语义/绝对路径齐全，forbidEdit 追加越界警告', () => {
  const notice = sharedContractNotice('docs/api.md', { workDir: pluginRoot })
  assert.ok(notice.startsWith(SHARED_CONTRACT_TITLE), `以标记标题开头：${notice.split('\n')[0]}`)
  assert.ok(notice.includes('契约文件（只读）：'), '写明只读契约文件')
  assert.ok(
    samePath(notice.split('\n')[1].replace('契约文件（只读）：', ''), path.resolve(pluginRoot, 'docs', 'api.md')),
    '注入的是解析后的绝对路径',
  )
  assert.ok(notice.includes('唯一契约来源'), '要求先读并严格遵循')
  assert.ok(notice.includes('禁止修改、移动或删除'), '写明只读禁止改动')
  assert.equal(notice.includes('allowPaths 可写范围'), false, '默认不带越界警告')

  const strict = sharedContractNotice('docs/api.md', { workDir: pluginRoot, forbidEdit: true })
  assert.ok(strict.includes('allowPaths 可写范围') && strict.includes('越界'), 'forbidEdit 追加越界警告行')

  assert.equal(sharedContractNotice('', { workDir: pluginRoot }), '', '无契约文件时返回空串')
  assert.equal(sharedContractNotice(null), '')
  assert.equal(sharedContractNotice(undefined, {}), '')
  const relative = sharedContractNotice('docs/api.md')
  assert.ok(relative.startsWith(SHARED_CONTRACT_TITLE), '无 workDir 时仍生成提示')
  assert.ok(relative.includes('契约文件（只读）：docs/api.md'), '无 workDir 时按原样相对路径拼提示')
})

await test('applySharedContract：提示前置注入、幂等、空契约与非字符串任务原样返回', () => {
  const out = applySharedContract('实现后端接口', 'docs/api.md', { workDir: pluginRoot })
  assert.ok(out.startsWith(SHARED_CONTRACT_TITLE), '契约提示在 prompt 顶部')
  assert.ok(out.endsWith(`\n\n实现后端接口`), '原任务正文完整保留在提示之后')

  // 幂等：runPipeline 注入过一次，dispatcher 再注入不得叠加。
  const twice = applySharedContract(out, 'docs/api.md', { workDir: pluginRoot })
  assert.strictEqual(twice, out, '已带标记的 prompt 原样返回')
  assert.equal(countOccurrences(twice, SHARED_CONTRACT_TITLE), 1, '标记只出现一次')

  assert.strictEqual(applySharedContract('实现后端接口', null, { workDir: pluginRoot }), '实现后端接口', '无契约时不改写')
  assert.strictEqual(applySharedContract('实现后端接口', '', { workDir: pluginRoot }), '实现后端接口')
  assert.strictEqual(applySharedContract('   ', 'docs/api.md', { workDir: pluginRoot }), '   ', '空白任务原样返回（交给 taskFile）')
  assert.strictEqual(applySharedContract(undefined, 'docs/api.md', { workDir: pluginRoot }), undefined)
  assert.strictEqual(applySharedContract(null, 'docs/api.md', { workDir: pluginRoot }), null)
  assert.strictEqual(applySharedContract(42, 'docs/api.md', { workDir: pluginRoot }), 42, '非字符串任务不动')

  const strict = applySharedContract('改前端', 'docs/api.md', { workDir: pluginRoot, forbidEdit: true })
  assert.ok(strict.includes('越界') && strict.endsWith('\n\n改前端'), '越界警告随提示一起前置')
})

section('runPipeline：contractFile 注入 single / parallel 子任务')

await test('single 阶段回调收到生效 contractFile，注入发生在模板渲染之后且只有一块', async () => {
  const seen = []
  const result = await runPipeline({
    spec: normalizePipelineSpec({
      contractFile: 'docs/api-contract.md',
      defaultWorkDir: pluginRoot,
      stages: [
        { id: 'a', task: '实现 {{prev.final}}' },
        { id: 'b', task: '按契约实现后端', allowPaths: ['server/'] },
        { id: 'c', task: '按契约实现前端', contractFile: 'docs/fe.md', allowPaths: ['docs/'] },
      ],
    }),
    runSingle: async (args) => {
      seen.push({
        id: args.id,
        contractFile: args.contractFile,
        stageContractFile: args.stage.contractFile,
        task: args.task,
        workDir: args.workDir,
      })
      return { ok: true, final: args.id }
    },
  })
  assert.equal(result.ok, true)
  assert.equal(seen.length, 3)
  assert.deepEqual(
    seen.map((s) => s.contractFile),
    ['docs/api-contract.md', 'docs/api-contract.md', 'docs/fe.md'],
    '阶段级 contractFile 覆盖顶层，其余阶段继承顶层',
  )
  assert.deepEqual(
    seen.map((s) => s.stageContractFile),
    [undefined, undefined, 'docs/fe.md'],
    'stage 对象本身只在阶段声明时带 contractFile',
  )
  for (const entry of seen) {
    assert.ok(entry.task.startsWith(SHARED_CONTRACT_TITLE), `${entry.id} 的 prompt 顶部是契约提示`)
    assert.equal(countOccurrences(entry.task, SHARED_CONTRACT_TITLE), 1, `${entry.id} 的契约块只注入一次`)
    assert.equal(entry.workDir, pluginRoot, 'workDir 沿用 defaultWorkDir')
  }
  // 注入发生在模板渲染之后：提示块之后才是渲染完成的正文。
  assert.ok(seen[0].task.endsWith('\n\n实现 '), '无前驱时 {{prev.final}} 仍渲染为空串，正文留在提示块之后')
  assert.ok(seen[1].task.endsWith('\n\n按契约实现后端'), '正文原样拼接在契约块之后')
  assert.ok(seen[2].task.includes(path.resolve(pluginRoot, 'docs', 'fe.md')), '阶段级契约路径按 workDir 解析')
  assert.equal(seen[2].task.includes('api-contract.md'), false, '覆盖后不再提及顶层契约')
})

await test('single 阶段：契约提示前置、绝对路径、越界警告随 allowPaths 出现', async () => {
  const seen = []
  await runPipeline({
    spec: {
      contractFile: 'docs/api-contract.md',
      defaultWorkDir: pluginRoot,
      stages: [
        { id: 'out', task: '实现后端', allowPaths: ['server/'] },
        { id: 'inside', task: '修订契约文档', allowPaths: ['docs/'] },
        { id: 'free', task: '无边界阶段' },
      ],
    },
    runSingle: async (args) => {
      seen.push({ id: args.id, task: args.task, contractFile: args.contractFile })
      return { ok: true, final: args.id }
    },
  })
  const byId = Object.fromEntries(seen.map((s) => [s.id, s]))
  for (const id of ['out', 'inside', 'free']) {
    assert.ok(byId[id].task.startsWith(SHARED_CONTRACT_TITLE), `${id} 的 prompt 顶部带契约提示`)
    assert.equal(countOccurrences(byId[id].task, SHARED_CONTRACT_TITLE), 1, `${id} 的提示只注入一次`)
    assert.ok(
      byId[id].task.includes(path.resolve(pluginRoot, 'docs', 'api-contract.md').replace(/\\/g, '/'))
      || byId[id].task.includes(path.resolve(pluginRoot, 'docs', 'api-contract.md')),
      `${id} 的提示写明解析后的绝对契约路径`,
    )
    assert.ok(byId[id].task.split('\n\n').pop().length > 0, `${id} 契约块与原任务之间空一行`)
  }
  assert.ok(byId.out.task.includes('越界'), 'allowPaths=server/ 覆盖不到契约 → 带越界警告')
  assert.equal(byId.inside.task.includes('越界'), false, 'allowPaths=docs/ 覆盖契约 → 不警告')
  assert.equal(byId.free.task.includes('越界'), false, '未声明 allowPaths → 不做越界判定')
})

await test('阶段级 contractFile 覆盖顶层；null 回落到顶层；未配置时 contractFile 为 null 且不注入', async () => {
  const seen = []
  await runPipeline({
    spec: normalizePipelineSpec({
      contractFile: 'docs/global.md',
      defaultWorkDir: pluginRoot,
      stages: [
        { id: 'inherit', task: '继承顶层' },
        { id: 'override', task: '用阶段契约', contractFile: 'docs/stage.md' },
        { id: 'reset', task: '显式取消契约', contractFile: null },
      ],
    }),
    runSingle: async (args) => {
      seen.push({ id: args.id, contractFile: args.contractFile, task: args.task })
      return { ok: true, final: args.id }
    },
  })
  const byId = Object.fromEntries(seen.map((s) => [s.id, s]))
  assert.equal(byId.inherit.contractFile, 'docs/global.md')
  assert.ok(byId.inherit.task.includes('docs/global.md') || byId.inherit.task.includes(path.resolve(pluginRoot, 'docs', 'global.md')))
  assert.equal(byId.override.contractFile, 'docs/stage.md', '阶段级覆盖顶层')
  assert.ok(byId.override.task.includes('docs/stage.md') || byId.override.task.includes(path.resolve(pluginRoot, 'docs', 'stage.md')))
  assert.equal(byId.override.task.includes('docs/global.md'), false, '覆盖后不再提到顶层契约')
  assert.equal(byId.reset.contractFile, 'docs/global.md', 'contractFile:null 删键 → 回落顶层')
  assert.equal(byId.reset.task.includes('docs/global.md') || byId.reset.task.includes(path.resolve(pluginRoot, 'docs', 'global.md')), true)

  const none = []
  await runPipeline({
    spec: { stages: [{ id: 'plain', task: '裸任务文本' }] },
    runSingle: async (args) => {
      none.push({ contractFile: args.contractFile, task: args.task })
      return { ok: true }
    },
  })
  assert.equal(none[0].contractFile, null, '未配置 contractFile 时回调收到 null')
  assert.equal(none[0].task, '裸任务文本', 'prompt 未被改写')
  assert.equal(none[0].task.includes(SHARED_CONTRACT_TITLE), false)
})

await test('parallel 阶段：字符串与对象子任务都注入契约，逐条按各自 allowPaths/workDir 判越界', async () => {
  let received = null
  await runPipeline({
    spec: normalizePipelineSpec({
      // 顶层契约存在，但该 parallel 阶段用自己的契约文件覆盖。
      contractFile: 'docs/global.md',
      defaultWorkDir: pluginRoot,
      stages: [
        {
          id: 'batch',
          kind: 'parallel',
          contractFile: 'docs/batch.md',
          allowPaths: ['shared/'],
          tasks: [
            '实现 A 分支 {{prev.final}}',
            { id: 'b', task: '实现 B 分支', allowPaths: ['docs/'] },
            { id: 'c', task: '实现 C 分支', allowPaths: ['other/'], workDir: path.resolve(pluginRoot, 'sub') },
          ],
        },
      ],
    }),
    runSingle: async () => ({ ok: true, final: 'prev!' }),
    runParallel: async (args) => {
      received = args
      return { ok: true, changed: [], toolCalls: 1, durationMs: 1 }
    },
  })
  assert.equal(received.contractFile, 'docs/batch.md', '阶段级 contractFile 透传给回调')
  assert.equal(typeof received.tasks[0], 'string', '字符串子任务仍是字符串，只是被加了前缀')
  assert.ok(received.tasks[0].startsWith(SHARED_CONTRACT_TITLE), '字符串子任务注入契约提示')
  assert.ok(received.tasks[0].endsWith('\n\n实现 A 分支 '), '模板渲染与注入同时生效（无前驱时渲染为空串）')
  assert.ok(received.tasks[0].includes('越界'), 'stage.allowPaths=shared/ 覆盖不到 docs/batch.md → 警告')

  assert.equal(typeof received.tasks[1], 'object', '对象子任务保留对象形状')
  assert.equal(received.tasks[1].id, 'b', '业务字段未被破坏')
  assert.ok(received.tasks[1].task.startsWith(SHARED_CONTRACT_TITLE), '对象子任务注入契约提示')
  assert.ok(received.tasks[1].task.endsWith('\n\n实现 B 分支'))
  assert.equal(received.tasks[1].task.includes('越界'), false, 'entry.allowPaths=docs/ 覆盖契约 → 不警告')
  assert.equal(received.tasks[1].task.includes('docs/global.md'), false, '顶层契约已被阶段级替换')

  assert.ok(received.tasks[2].task.startsWith(SHARED_CONTRACT_TITLE))
  assert.ok(received.tasks[2].task.includes('越界'), '子任务自己的 allowPaths 覆盖不到 → 警告')
  assert.ok(
    received.tasks[2].task.includes(path.resolve(pluginRoot, 'sub', 'docs', 'batch.md')),
    '越界判定按 entry.workDir 锚定契约路径',
  )
})

await test('parallel 阶段在无契约配置时原样透传子任务', async () => {
  let received = null
  await runPipeline({
    spec: normalizePipelineSpec({
      stages: [{ id: 'p', kind: 'parallel', tasks: ['裸字符串任务', { id: 'b', task: '对象任务' }] }],
    }),
    runParallel: async (args) => {
      received = args
      return { ok: true, changed: [], toolCalls: 0, durationMs: 0 }
    },
  })
  assert.equal(received.contractFile, null)
  assert.deepEqual(received.tasks, ['裸字符串任务', { id: 'b', task: '对象任务' }], '无契约时 tasks 逐字段不变')
})

// ===========================================================================
// 5. dispatcher：reviewBy 异构评审闭环
// ===========================================================================

section('dispatcher：reviewBy Evaluator-Optimizer 闭环')

const EXEC_ROUTE = 'workbuddy'
const EXEC_MODEL = 'exec-model'
const JUDGE_ROUTE = 'trae'
const JUDGE_MODEL = 'judge-model'

const DEFAULT_EXEC_REPORT = () => ({
  ok: true,
  final: '实现完成，已跑过 npm test',
  changed: ['src/a.mjs'],
  toolCalls: 5,
  durationMs: 20,
  sessionId: 'sess-exec-1',
  route: EXEC_ROUTE,
  model: EXEC_MODEL,
})
const DEFAULT_REWORK_REPORT = () => ({
  ok: true,
  final: '按评审意见补齐空值校验并通过验证',
  changed: ['src/a.mjs', 'src/null-check.mjs'],
  toolCalls: 3,
  durationMs: 12,
  sessionId: 'sess-exec-1',
  route: EXEC_ROUTE,
  model: EXEC_MODEL,
})

/** reviews 项：{verdict,issues} → JSON 文本；字符串 → 原样 final；Error → 抛错；{raw} → 直接返回该报告。 */
function reviewReply(entry) {
  if (entry instanceof Error) throw entry
  if (typeof entry === 'string') return { ok: true, final: entry, changed: [], toolCalls: 1, durationMs: 4, route: JUDGE_ROUTE, model: JUDGE_MODEL }
  if (entry && typeof entry === 'object' && entry.raw) return entry.raw
  return { ok: true, final: JSON.stringify(entry), changed: [], toolCalls: 1, durationMs: 4, route: JUDGE_ROUTE, model: JUDGE_MODEL }
}

/**
 * Dispatcher with a fully stubbed worker layer: every dispatch is recorded so a test can read the
 * exact prompt / route / sessionId that would have reached a real model.
 */
function makeReviewDispatcher({
  reviews = [],
  execReport = DEFAULT_EXEC_REPORT(),
  reworkReport = DEFAULT_REWORK_REPORT(),
  validateWorkerInput: validateOverride,
} = {}) {
  const calls = []
  let reviewCount = 0
  let jobSeq = 0
  const dispatcher = createWorkerDispatcher({
    listRoutes: () => ([
      { route: EXEC_ROUTE, models: [{ id: EXEC_MODEL }] },
      { route: JUDGE_ROUTE, models: [{ id: JUDGE_MODEL }] },
    ]),
    resolveConnectorMeta: (route) => ({ key: String(route || 'auto'), pluginId: 'llm-x', meta: {} }),
    newJobId: () => `phase2-job-${jobSeq += 1}`,
    recordDispatchHistory: () => {},
    attributeParallelChanges: () => ({ conflicts: [], violations: [] }),
    quotaDeltaOf: () => null,
    VERIFY_MAX_AUTO_FIX_ROUNDS: 3,
    VERIFY_DEFAULT_TIMEOUT_MS: 120000,
    ...(validateOverride ? { validateWorkerInputOverride: validateOverride } : {}),
    runWorkerWithFallback: async (input, meta) => {
      const isJudge = input.route === JUDGE_ROUTE && input.model === JUDGE_MODEL
      // 返工由 buildReworkTask 的标题块标识，不能按「第几个非评审派单」推断：一个 pipeline 里
      // 可能有多个 single 阶段，那样第二个阶段的执行者会被误记成 rework。
      const isRework = !isJudge && typeof input.task === 'string' && input.task.includes('[评审返工 / Review Rework')
      const kind = isJudge ? 'review' : (isRework ? 'rework' : 'exec')
      const index = isJudge ? reviewCount++ : -1
      calls.push({
        kind,
        index,
        jobId: meta && meta.jobId,
        role: input.role,
        route: input.route,
        model: input.model,
        workDir: input.workDir,
        task: input.task,
        sessionId: input.sessionId,
        noContract: input.noContract,
        dryRun: input.dryRun,
        verifyCmd: input.verifyCmd,
        thinkingEffort: input.thinkingEffort,
      })
      if (isJudge) {
        if (index >= reviews.length) throw new Error(`测试未准备第 ${index + 1} 轮评审结论`)
        return reviewReply(reviews[index])
      }
      return { ...(kind === 'exec' ? execReport : reworkReport) }
    },
  })
  return { dispatcher, calls }
}

const execCalls = (calls) => calls.filter((c) => c.kind === 'exec')
const reviewCalls = (calls) => calls.filter((c) => c.kind === 'review')
const reworkCalls = (calls) => calls.filter((c) => c.kind === 'rework')

await test('REJECT → 同一 sessionId 自动返工 → 第 2 轮 PASS：阶段 ok、review.rounds=2', async () => {
  const { dispatcher, calls } = makeReviewDispatcher({
    reviews: [
      { verdict: 'REJECT', issues: ['missing null check'] },
      { verdict: 'PASS', issues: [] },
    ],
  })
  const job = { jobId: 'job-impl', subJobIds: [], lastEvent: '' }
  const report = await dispatcher.runPipelineSingleStage({
    stage: {
      id: 'impl',
      name: 'impl',
      kind: 'single',
      route: EXEC_ROUTE,
      model: EXEC_MODEL,
      verifyCmd: 'npm test',
      reviewBy: { route: JUDGE_ROUTE, model: JUDGE_MODEL, thinkingEffort: 'high', maxRounds: 2 },
    },
    task: '修复 src/a.mjs 的空指针',
    workDir: pluginRoot,
    job,
  })

  assert.equal(report.ok, true, `评审闭环最终放行：${report.error}`)
  assert.deepEqual(report.review, { verdict: 'PASS', rounds: 2, issues: [] }, '阶段结论带 PASS 与 2 轮计数')
  assert.deepEqual(calls.map((c) => c.kind), ['exec', 'review', 'rework', 'review'], '执行 → 评审 → 返工 → 复审')

  const judge = reviewCalls(calls)[0]
  assert.equal(judge.role, 'impl 评审员', '评审者 role 明确标识')
  assert.notEqual(judge.route, execCalls(calls)[0].route, '评审通道与执行通道异构')
  assert.notEqual(judge.model, execCalls(calls)[0].model, '评审模型与执行模型异构')
  assert.equal(judge.thinkingEffort, 'high', 'reviewBy.thinkingEffort 落到评审派单')
  assert.equal(judge.noContract, true, '评审者只读：不带 worker 契约')
  assert.equal(judge.verifyCmd, undefined, '评审者不挂验证命令')
  assert.match(judge.task, /\[异构评审 \/ Evaluator-Optimizer · impl · 第 1\/2 轮\]/, '评审 brief 标明轮次')
  assert.match(judge.task, /角色：独立评审者（只读复核）/, '评审 brief 声明只读角色')
  assert.ok(judge.task.includes('修复 src/a.mjs 的空指针'), '评审 brief 带上原始任务目标')
  assert.ok(judge.task.includes('- src/a.mjs'), '评审 brief 列出执行者报告的改动文件')
  assert.ok(judge.task.includes('实现完成，已跑过 npm test'), '评审 brief 带上执行者结论')
  assert.ok(
    judge.task.includes('{"verdict":"PASS"|"REJECT","issues":["具体问题1","具体问题2"]}'),
    '评审 brief 规定严格 JSON 协议',
  )

  const rework = reworkCalls(calls)[0]
  assert.equal(rework.sessionId, 'sess-exec-1', '返工复用执行者同一个 sessionId')
  assert.equal(rework.route, EXEC_ROUTE, '返工回到执行者通道')
  assert.equal(rework.model, EXEC_MODEL, '返工仍是执行者模型')
  assert.match(rework.task, /\[评审返工 \/ Review Rework · 第 2\/2 轮\]/, '返工 brief 标明轮次')
  assert.ok(rework.task.includes('missing null check'), '评审问题清单原样喂回执行者')
  assert.ok(rework.task.includes('1. missing null check'), '问题按编号列出')
  assert.ok(rework.task.includes('只修改与上述问题相关的代码'), '返工要求限定改动范围')
  assert.ok(rework.task.includes('## 原始任务目标（供对照）'), '返工 brief 复述原任务')

  assert.deepEqual(report.changed, ['src/a.mjs', 'src/null-check.mjs'], '返工新增文件并入 changed 并集')
  assert.deepEqual(job.subJobIds.length, 4, '执行 + 两轮评审 + 一次返工都登记为 subJob')
  assert.match(job.lastEvent, /异构评审 2\/2 轮/, `最后一条阶段事件：${job.lastEvent}`)
})

await test('评审者第二轮的 brief 反映返工后的报告，且轮次标注 2/2', async () => {
  const { dispatcher, calls } = makeReviewDispatcher({
    reviews: [
      { verdict: 'REJECT', issues: ['missing null check'] },
      { verdict: 'PASS', issues: [] },
    ],
  })
  await dispatcher.runPipelineSingleStage({
    stage: {
      id: 'impl',
      name: 'impl',
      kind: 'single',
      route: EXEC_ROUTE,
      model: EXEC_MODEL,
      reviewBy: { route: JUDGE_ROUTE, model: JUDGE_MODEL, maxRounds: 2 },
    },
    task: '修 bug',
    workDir: pluginRoot,
    job: { jobId: 'job-2', subJobIds: [] },
  })
  const second = reviewCalls(calls)[1]
  assert.match(second.task, /第 2\/2 轮/, '复审 brief 标明第 2 轮')
  assert.ok(second.task.includes('- src/null-check.mjs'), '复审 brief 看到返工后新增的文件')
  assert.ok(second.task.includes('按评审意见补齐空值校验并通过验证'), '复审 brief 使用最新执行者结论')
})

await test('达到 maxRounds 仍 REJECT：阶段失败并保留 review.issues 与警告', async () => {
  const { dispatcher, calls } = makeReviewDispatcher({
    reviews: [
      { verdict: 'REJECT', issues: ['missing null check'] },
      { verdict: 'REJECT', issues: ['race in flush()', 'no regression test'] },
    ],
  })
  const job = { jobId: 'job-exhaust', subJobIds: [], lastEvent: '' }
  const report = await dispatcher.runPipelineSingleStage({
    stage: {
      id: 'impl',
      name: 'impl',
      kind: 'single',
      route: EXEC_ROUTE,
      model: EXEC_MODEL,
      reviewBy: { route: JUDGE_ROUTE, model: JUDGE_MODEL, maxRounds: 2 },
    },
    task: '修 bug',
    workDir: pluginRoot,
    job,
  })

  assert.equal(report.ok, false, '轮次耗尽仍 REJECT → 阶段失败')
  assert.deepEqual(report.review, { verdict: 'REJECT', rounds: 2, issues: ['race in flush()', 'no regression test'] }, '保留最后一轮的问题清单')
  assert.match(report.error, /独立评审未通过（REJECT，2\/2 轮）/, `失败摘要标明评审：${report.error}`)
  assert.ok(report.error.includes('race in flush()；no regression test'), '问题清单进入 error')
  assert.ok(Array.isArray(report.warnings) && report.warnings.some((w) => /评审 2 轮后仍未通过/.test(w)), `留痕轮次耗尽：${JSON.stringify(report.warnings)}`)
  assert.deepEqual(calls.map((c) => c.kind), ['exec', 'review', 'rework', 'review'], '两轮评审各一次，返工只在中间发生一次')
  assert.match(job.lastEvent, /异构评审 2\/2 轮/, `最后事件：${job.lastEvent}`)
})

await test('maxRounds 默认 1：REJECT 直接失败，不再返工', async () => {
  const { dispatcher, calls } = makeReviewDispatcher({
    reviews: [{ verdict: 'REJECT', issues: ['越界改了 tests/'] }],
  })
  const report = await dispatcher.runPipelineSingleStage({
    stage: {
      id: 'impl',
      name: 'impl',
      kind: 'single',
      route: EXEC_ROUTE,
      model: EXEC_MODEL,
      reviewBy: { route: JUDGE_ROUTE, model: JUDGE_MODEL },
    },
    task: '修 bug',
    workDir: pluginRoot,
    job: { jobId: 'job-default', subJobIds: [] },
  })
  assert.equal(report.ok, false)
  assert.deepEqual(report.review, { verdict: 'REJECT', rounds: 1, issues: ['越界改了 tests/'] })
  assert.deepEqual(calls.map((c) => c.kind), ['exec', 'review'], '1 轮预算下不做返工')
  assert.ok(report.warnings.some((w) => /评审 1 轮后仍未通过/.test(w)), `默认轮次也留痕：${JSON.stringify(report.warnings)}`)
})

await test('REJECT 但没有 sessionId：降级为不返工，阶段仍按 REJECT 失败并留痕', async () => {
  const { dispatcher, calls } = makeReviewDispatcher({
    execReport: { ok: true, final: 'done', changed: ['src/a.mjs'], toolCalls: 2, durationMs: 5 },
    reviews: [{ verdict: 'REJECT', issues: ['missing null check'] }],
  })
  const report = await dispatcher.runPipelineSingleStage({
    stage: {
      id: 'impl',
      name: 'impl',
      kind: 'single',
      route: EXEC_ROUTE,
      model: EXEC_MODEL,
      reviewBy: { route: JUDGE_ROUTE, model: JUDGE_MODEL, maxRounds: 3 },
    },
    task: '修 bug',
    workDir: pluginRoot,
    job: { jobId: 'job-nosession', subJobIds: [] },
  })
  assert.equal(report.ok, false)
  assert.equal(report.review.verdict, 'REJECT')
  assert.equal(report.review.rounds, 1)
  assert.deepEqual(report.review.issues, ['missing null check'])
  assert.deepEqual(calls.map((c) => c.kind), ['exec', 'review'], '没有可续跑的 session 时不派返工')
  assert.ok(report.warnings.some((w) => /没有 sessionId/.test(w) && /no session to resume/.test(w)), `留痕原因：${JSON.stringify(report.warnings)}`)
})

await test('返工自身失败：立即停止闭环，阶段带着 REJECT 痕迹失败', async () => {
  const { dispatcher, calls } = makeReviewDispatcher({
    reworkReport: { ok: false, error: '返工后 verify 仍失败：npm test exit 1', changed: [], toolCalls: 1, durationMs: 8 },
    reviews: [{ verdict: 'REJECT', issues: ['missing null check'] }],
  })
  const report = await dispatcher.runPipelineSingleStage({
    stage: {
      id: 'impl',
      name: 'impl',
      kind: 'single',
      route: EXEC_ROUTE,
      model: EXEC_MODEL,
      reviewBy: { route: JUDGE_ROUTE, model: JUDGE_MODEL, maxRounds: 3 },
    },
    task: '修 bug',
    workDir: pluginRoot,
    job: { jobId: 'job-rework-fail', subJobIds: [] },
  })
  assert.deepEqual(calls.map((c) => c.kind), ['exec', 'review', 'rework'], '返工失败后不再派第 2 轮评审')
  assert.equal(report.ok, false)
  assert.equal(report.review.verdict, 'REJECT')
  assert.equal(report.review.rounds, 1, '只跑到第 1 轮')
  assert.deepEqual(report.review.issues, ['missing null check'], '问题清单保留')
  assert.ok(report.warnings.some((w) => /评审返工执行失败/.test(w) && /npm test exit 1/.test(w)), `留痕返工失败：${JSON.stringify(report.warnings)}`)
})

await test('评审输出无法解析：降级放行并在 warnings 留痕（flaky judge 不得把绿灯判成红灯）', async () => {
  const { dispatcher, calls } = makeReviewDispatcher({ reviews: ['整体看起来不错，建议再补点测试。'] })
  const report = await dispatcher.runPipelineSingleStage({
    stage: {
      id: 'impl',
      name: 'impl',
      kind: 'single',
      route: EXEC_ROUTE,
      model: EXEC_MODEL,
      reviewBy: { route: JUDGE_ROUTE, model: JUDGE_MODEL, maxRounds: 3 },
    },
    task: '修 bug',
    workDir: pluginRoot,
    job: { jobId: 'job-unparseable', subJobIds: [] },
  })
  assert.equal(report.ok, true, '解析失败不否决执行者')
  assert.equal(report.review.verdict, 'PASS', '降级结论为 PASS')
  assert.equal(report.review.rounds, 1)
  assert.deepEqual(report.review.issues, [])
  assert.deepEqual(calls.map((c) => c.kind), ['exec', 'review'], '降级后不再返工、也不再复审')
  assert.ok(
    report.warnings.some((w) => /无法解析为/.test(w) && /已降级放行/.test(w)),
    `留痕解析失败：${JSON.stringify(report.warnings)}`,
  )
})

await test('评审者执行失败（抛异常 / ok:false）都降级放行并留痕', async () => {
  const thrown = makeReviewDispatcher({ reviews: [new Error('judge route down')] })
  const r1 = await thrown.dispatcher.runPipelineSingleStage({
    stage: {
      id: 'impl', name: 'impl', kind: 'single', route: EXEC_ROUTE, model: EXEC_MODEL,
      reviewBy: { route: JUDGE_ROUTE, model: JUDGE_MODEL },
    },
    task: '修 bug',
    workDir: pluginRoot,
    job: { jobId: 'job-throw' },
  })
  assert.equal(r1.ok, true, '评审者抛异常时阶段仍通过')
  assert.equal(r1.review.verdict, 'PASS')
  assert.ok(r1.warnings.some((w) => /评审者执行失败，已降级放行：judge route down/.test(w)), `留痕抛错：${JSON.stringify(r1.warnings)}`)
  assert.deepEqual(thrown.calls.map((c) => c.kind), ['exec', 'review'])

  const failing = makeReviewDispatcher({ reviews: [{ raw: { ok: false, error: 'judge 超时被杀' } }] })
  const r2 = await failing.dispatcher.runPipelineSingleStage({
    stage: {
      id: 'impl', name: 'impl', kind: 'single', route: EXEC_ROUTE, model: EXEC_MODEL,
      reviewBy: { route: JUDGE_ROUTE, model: JUDGE_MODEL },
    },
    task: '修 bug',
    workDir: pluginRoot,
    job: { jobId: 'job-judge-fail' },
  })
  assert.equal(r2.ok, true, '评审者自身失败也不否决执行者')
  assert.equal(r2.review.rounds, 1)
  assert.ok(r2.warnings.some((w) => /评审者执行失败，已降级放行：judge 超时被杀/.test(w)), `留痕失败：${JSON.stringify(r2.warnings)}`)
})

await test('执行者本身失败时不派评审者，也不产出 review 字段', async () => {
  const { dispatcher, calls } = makeReviewDispatcher({
    execReport: { ok: false, error: 'verify 未通过：npm test exit 1', changed: [], toolCalls: 4, durationMs: 15 },
    reviews: [{ verdict: 'PASS', issues: [] }],
  })
  const report = await dispatcher.runPipelineSingleStage({
    stage: {
      id: 'impl', name: 'impl', kind: 'single', route: EXEC_ROUTE, model: EXEC_MODEL,
      reviewBy: { route: JUDGE_ROUTE, model: JUDGE_MODEL, maxRounds: 2 },
    },
    task: '修 bug',
    workDir: pluginRoot,
    job: { jobId: 'job-exec-fail' },
  })
  assert.deepEqual(calls.map((c) => c.kind), ['exec'], '没有可审的成果就不派评审')
  assert.equal(report.ok, false)
  assert.equal(report.error, 'verify 未通过：npm test exit 1', '保留执行者自己的失败原因')
  assert.equal(Object.prototype.hasOwnProperty.call(report, 'review'), false, '闭环没跑过 → 不带 review 字段')
})

await test('dryRun 阶段跳过评审：不为空工作区白烧评审额度', async () => {
  const { dispatcher, calls } = makeReviewDispatcher({
    execReport: { ok: true, final: 'dry-run ok', changed: [], toolCalls: 0, durationMs: 1, sessionId: 'sess-dry' },
    reviews: [{ verdict: 'REJECT', issues: ['should not run'] }],
  })
  const report = await dispatcher.runPipelineSingleStage({
    stage: {
      id: 'impl', name: 'impl', kind: 'single', route: EXEC_ROUTE, model: EXEC_MODEL, dryRun: true,
      reviewBy: { route: JUDGE_ROUTE, model: JUDGE_MODEL },
    },
    task: '修 bug',
    workDir: pluginRoot,
    job: { jobId: 'job-dry' },
  })
  assert.deepEqual(calls.map((c) => c.kind), ['exec'], 'dryRun 不派评审者')
  assert.equal(calls[0].dryRun, true, 'dryRun 标记随派单落到 worker 输入')
  assert.equal(report.ok, true)
  assert.equal(Object.prototype.hasOwnProperty.call(report, 'review'), false, 'dryRun 结论不带 review')
})

await test('未配置 reviewBy 的阶段照常单发，不带 review 字段', async () => {
  const { dispatcher, calls } = makeReviewDispatcher({ reviews: [] })
  const report = await dispatcher.runPipelineSingleStage({
    stage: { id: 'impl', name: 'impl', kind: 'single', route: EXEC_ROUTE, model: EXEC_MODEL },
    task: '修 bug',
    workDir: pluginRoot,
    job: { jobId: 'job-plain', subJobIds: [] },
  })
  assert.deepEqual(calls.map((c) => c.kind), ['exec'], '只派执行者一次')
  assert.equal(report.ok, true)
  assert.equal(Object.prototype.hasOwnProperty.call(report, 'review'), false)
  assert.deepEqual(report.changed, ['src/a.mjs'], '报告原样透传')
})

await test('contractFile 同时注入评审 brief 与返工 brief，并写明只读', async () => {
  const { dispatcher, calls } = makeReviewDispatcher({
    reviews: [{ verdict: 'REJECT', issues: ['missing null check'] }, { verdict: 'PASS', issues: [] }],
  })
  const report = await dispatcher.runPipelineSingleStage({
    stage: {
      id: 'impl', name: 'impl', kind: 'single', route: EXEC_ROUTE, model: EXEC_MODEL,
      reviewBy: { route: JUDGE_ROUTE, model: JUDGE_MODEL, maxRounds: 2 },
    },
    task: '修复空指针',
    workDir: pluginRoot,
    contractFile: 'docs/api-contract.md',
    job: { jobId: 'job-contract-review' },
  })
  assert.equal(report.ok, true)
  const exec = execCalls(calls)[0]
  assert.ok(exec.task.startsWith(SHARED_CONTRACT_TITLE), '执行者 prompt 带只读契约提示')
  const judge = reviewCalls(calls)[0]
  assert.ok(judge.task.includes('只读共享契约（必须遵守，禁止修改）：docs/api-contract.md'), `评审 brief 复述只读契约：${judge.task.slice(0, 200)}`)
  const rework = reworkCalls(calls)[0]
  assert.ok(rework.task.includes('只读共享契约（禁止修改）：docs/api-contract.md'), '返工 brief 复述只读契约')
  // 返工 brief 本身不重新注入契约块，只在「原始任务目标（供对照）」里原样引用执行者收到的 prompt，
  // 因此整块只读提示恰好出现一次，不会被叠加成两块。
  assert.equal(countOccurrences(rework.task, SHARED_CONTRACT_TITLE), 1, '返工 brief 只经原始任务引用保留一块契约提示')
  assert.equal(
    countOccurrences(rework.task, '只读共享契约（禁止修改）：docs/api-contract.md'),
    1,
    '返工 brief 里契约声明只出现一次',
  )
})

await test('契约路径绝对化后再进评审 brief：workDir 相对写法被解析', async () => {
  const { dispatcher, calls } = makeReviewDispatcher({ reviews: [{ verdict: 'PASS', issues: [] }] })
  await dispatcher.runPipelineSingleStage({
    stage: {
      id: 'impl', name: 'impl', kind: 'single', route: EXEC_ROUTE, model: EXEC_MODEL,
      reviewBy: { route: JUDGE_ROUTE, model: JUDGE_MODEL },
    },
    task: '修 bug',
    workDir: pluginRoot,
    // 传原始相对路径（runPipeline 会传已解析的生效值，这里核对 dispatcher 的透传行为）。
    contractFile: 'docs/api.md',
    job: { jobId: 'job-abs' },
  })
  const exec = execCalls(calls)[0]
  const absolute = path.resolve(pluginRoot, 'docs', 'api.md')
  assert.ok(exec.task.includes(absolute), `执行者 prompt 使用绝对路径：${absolute}`)
  assert.ok(reviewCalls(calls)[0].task.includes('docs/api.md'), '评审 brief 引用契约路径')
})

section('dispatcher：评审裁决解析与规格归一')

await test('reviewVerdictFromText 容忍 JSON 代码块、散文包裹、pretty-print 与大小写', () => {
  const { dispatcher } = makeReviewDispatcher({})
  const parse = dispatcher.reviewVerdictFromText

  assert.deepEqual(parse('{"verdict":"PASS","issues":[]}'), { verdict: 'PASS', issues: [] })
  assert.deepEqual(
    parse('我核对过了。\n```json\n{"verdict":"REJECT","issues":["缺少空值校验","没有补测试"]}\n```\n以上。'),
    { verdict: 'REJECT', issues: ['缺少空值校验', '没有补测试'] },
    '```json 代码块可解析',
  )
  assert.deepEqual(
    parse('前置说明\n{\n  "verdict": "reject",\n  "issues": [ " bad error handling " ]\n}\n后置说明'),
    { verdict: 'REJECT', issues: ['bad error handling'] },
    'pretty-print + 小写 verdict + issues 去空白',
  )
  assert.deepEqual(parse('结论如下：{"verdict":"PASS","issues":[]} 谢谢'), { verdict: 'PASS', issues: [] }, '散文里的 JSON 也能抠出来')
  assert.deepEqual(
    parse('{"verdict":"REJECT","issues":[{"file":"a.mjs"}]}').issues,
    ['{"file":"a.mjs"}'],
    '非字符串 issue 序列化为 JSON',
  )
  assert.deepEqual(parse('{"verdict":"PASS"}').issues, [], '缺 issues 视为空数组')
  assert.equal(parse('看起来还不错，没有 JSON'), null, '解析不出裁决时返回 null（交给降级放行）')
  assert.equal(parse(''), null)
  assert.equal(parse(null), null)
  assert.equal(parse('{"verdict":"MAYBE","issues":[]}'), null, 'verdict 不在白名单内 → null')
  assert.equal(parse('{"verdict":123}'), null)
  assert.equal(parse('[1,2,3]'), null)
})

await test('normalizeReviewSpec：缺 route/model 直接不启用闭环，maxRounds 钳到 1..3', () => {
  const { dispatcher } = makeReviewDispatcher({})
  const norm = dispatcher.normalizeReviewSpec
  assert.equal(norm(undefined), null)
  assert.equal(norm(null), null)
  assert.equal(norm(['x']), null)
  assert.equal(norm({ route: 'trae' }), null, '缺 model 不启用')
  assert.equal(norm({ model: 'judge' }), null, '缺 route 不启用')
  assert.equal(norm({ route: '  ', model: '  ' }), null, '全空白不启用')
  assert.deepEqual(norm({ route: ' trae ', model: ' judge ' }), { route: 'trae', model: 'judge', maxRounds: 1 })
  assert.equal(norm({ route: 't', model: 'j', maxRounds: 99 }).maxRounds, 3, '上限 3 钳制')
  assert.equal(norm({ route: 't', model: 'j', maxRounds: 0 }).maxRounds, 1, '下限 1 钳制')
  assert.equal(norm({ route: 't', model: 'j', maxRounds: -5 }).maxRounds, 1)
  assert.equal(norm({ route: 't', model: 'j', maxRounds: 'abc' }).maxRounds, 1, '非数字回落默认 1')
  assert.equal(Object.prototype.hasOwnProperty.call(norm({ route: 't', model: 'j' }), 'thinkingEffort'), false, '无 effort 时不造字段')
  assert.equal(norm({ route: 't', model: 'j', thinkingEffort: ' max ' }).thinkingEffort, 'max')
  assert.equal(Object.prototype.hasOwnProperty.call(norm({ route: 't', model: 'j', thinkingEffort: '  ' }), 'thinkingEffort'), false)
})

// ===========================================================================
// 6. 端到端：runPipeline + dispatcher 三层接线
// ===========================================================================

section('端到端：runPipeline 经 dispatcher 跑完 DAG + 契约 + 评审')

await test('菱形 DAG 走真实 dispatcher：B/C 并发、D 带评审返工、契约只注入一次', async () => {
  const absoluteContract = path.resolve(pluginRoot, 'docs', 'api-contract.md')
  const { dispatcher, calls } = makeReviewDispatcher({
    reviews: [
      { verdict: 'REJECT', issues: ['missing null check'] },
      { verdict: 'PASS', issues: [] },
    ],
  })
  const job = { jobId: 'job-e2e', subJobIds: [], lastEvent: '', toolCalls: 0 }
  const waveLatch = makeLatch(2)
  const starts = []

  const spec = normalizePipelineSpec({
    name: 'phase2-e2e',
    defaultWorkDir: pluginRoot,
    contractFile: 'docs/api-contract.md',
    stages: [
      { id: 'plan', task: '拆解需求', dependsOn: [], route: EXEC_ROUTE, model: EXEC_MODEL },
      { id: 'api', task: '实现后端 {{stages.plan.final}}', dependsOn: ['plan'], route: EXEC_ROUTE, model: EXEC_MODEL, allowPaths: ['server/'] },
      { id: 'ui', task: '实现前端 {{stages.plan.final}}', dependsOn: ['plan'], route: EXEC_ROUTE, model: EXEC_MODEL },
      {
        id: 'ship',
        task: '按契约收尾 {{prev.final}}',
        dependsOn: ['api', 'ui'],
        route: EXEC_ROUTE,
        model: EXEC_MODEL,
        reviewBy: { route: JUDGE_ROUTE, model: JUDGE_MODEL, maxRounds: 2 },
      },
      { id: 'cleanup', kind: 'verify', verifyCmd: 'npm test', dependsOn: ['ship'], when: 'on_failure' },
    ],
  })

  const result = await runPipeline({
    spec,
    job,
    runSingle: (args) => dispatcher.runPipelineSingleStage({ ...args, job }),
    runVerify: async (args) => {
      starts.push(`verify:${args.id}`)
      return { ok: true, final: 'verified' }
    },
  })

  assert.equal(result.ok, true, JSON.stringify(result.stages.map((s) => [s.id, s.ok, s.error])))
  assert.equal(result.dag, true)
  assert.equal(result.stagesSkipped, 1, '全成功 → when=on_failure 的 cleanup 被跳过')
  assert.deepEqual(result.stages.map((s) => s.id), ['plan', 'api', 'ui', 'ship', 'cleanup'])
  assert.equal(starts.length, 0, 'cleanup 被跳过时不触发 runVerify')

  // ---- 契约注入：两层各注入一次，最终每个 prompt 只有一块只读提示 ----
  const execPrompts = execCalls(calls).concat(reworkCalls(calls)).map((c) => c.task)
  assert.ok(execPrompts.length >= 2, `执行者/返工 prompt 至少两条：${execPrompts.length}`)
  for (const prompt of execPrompts) {
    assert.equal(countOccurrences(prompt, SHARED_CONTRACT_TITLE), 1, '只读契约块不叠加')
    assert.ok(prompt.includes(absoluteContract), `prompt 里是解析后的绝对契约路径：${absoluteContract}`)
  }
  const shipExec = execCalls(calls).find((c) => c.route === EXEC_ROUTE && c.task.includes('收尾'))
  assert.ok(shipExec && shipExec.task.includes('越界') === false, 'ship 阶段未声明 allowPaths → 不做越界判定')
  const apiExec = execCalls(calls).find((c) => c.task.includes('实现后端'))
  assert.ok(apiExec.task.includes('越界'), 'api 阶段 allowPaths=server/ 覆盖不到契约 → 带越界警告')
  const uiExec = execCalls(calls).find((c) => c.task.includes('实现前端'))
  assert.equal(uiExec.task.includes('越界'), false, 'ui 阶段无 allowPaths → 不警告')
  const shipExecCall = execCalls(calls).find((c) => c.task.includes('收尾'))
  assert.equal(shipExecCall.task.includes('越界'), false, 'ship 阶段无 allowPaths → 不警告')

  // ---- 评审闭环 ----
  const shipStage = result.stages.find((s) => s.id === 'ship')
  assert.deepEqual(shipStage.review, { verdict: 'PASS', rounds: 2, issues: [] }, '阶段级直接可读 review（不必下钻 report）')
  assert.equal(shipStage.ok, true)
  assert.deepEqual(shipStage.changed, ['src/a.mjs', 'src/null-check.mjs'], '返工新增文件进了阶段 changed')
  assert.deepEqual(calls.map((c) => c.kind), ['exec', 'exec', 'exec', 'exec', 'review', 'rework', 'review'], '四个执行 + 两轮评审 + 一次返工')
  assert.ok(reviewCalls(calls).every((c) => c.task.includes('只读共享契约（必须遵守，禁止修改）：docs/api-contract.md')), '评审 brief 复述只读契约')

  // ---- 汇总数字 ----
  assert.deepEqual(
    result.changed,
    ['src/a.mjs', 'src/null-check.mjs', 'src/plan.mjs', 'src/api.mjs', 'src/ui.mjs'].filter((f) => result.changed.includes(f)),
    'changed 汇总去重（顺序由完成顺序决定）',
  )
  assert.equal(typeof result.wallDurationMs, 'number', 'summary 带墙钟耗时')
  assert.ok(result.wallDurationMs >= 0)
  assert.match(job.lastEvent, /流水线「phase2-e2e」完成/, `流水线事件：${job.lastEvent}`)
})

await test('端到端并行阶段：runPipelineParallelStage 给每个分支注入契约并只注入一次', async () => {
  const { dispatcher, calls } = makeReviewDispatcher({})
  const job = { jobId: 'job-parallel-contract', subJobIds: [] }
  const result = await runPipeline({
    spec: normalizePipelineSpec({
      name: 'branch-contract',
      defaultWorkDir: pluginRoot,
      contractFile: 'docs/api.md',
      stages: [
        {
          id: 'batch',
          kind: 'parallel',
          allowPaths: ['src/'],
          maxConcurrency: 2,
          tasks: [
            '分支 A 按契约实现',
            { id: 'b', task: '分支 B 按契约实现', allowPaths: ['docs/'] },
          ],
        },
      ],
    }),
    job,
    runParallel: (args) => dispatcher.runPipelineParallelStage({ ...args, job }),
  })

  assert.equal(result.ok, true, JSON.stringify(result.stages[0]))
  assert.equal(calls.length, 2, '两个分支各派一次 worker')
  for (const call of calls) {
    assert.equal(countOccurrences(call.task, SHARED_CONTRACT_TITLE), 1, `${call.role}：契约块只注入一次（两层都注入也不叠加）`)
    assert.ok(call.task.includes(path.resolve(pluginRoot, 'docs', 'api.md')), `${call.role}：注入绝对契约路径`)
  }
  const branchA = calls.find((c) => c.role === 'batch-1')
  const branchB = calls.find((c) => c.role === 'b')
  assert.ok(branchA && branchA.task.includes('越界'), '分支 A 继承 stage.allowPaths=src/ → 越界警告')
  assert.ok(branchB && branchB.task.includes('越界') === false, '分支 B 自带 allowPaths=docs/ → 无越界警告')
  // 并发边界说明只在分支自己带 allowPaths 时由 runParallelTasks 前置；字符串分支不会把
  // stage.allowPaths 转成 batch 任务的 allowPaths，所以那里只有契约提示、没有边界说明。
  assert.ok(
    branchB.task.includes('[并发子代理边界 / Parallel Subagent Scope]'),
    '对象分支自带 allowPaths → 并发边界说明与契约提示共存',
  )
  assert.equal(
    branchA.task.includes('[并发子代理边界 / Parallel Subagent Scope]'),
    false,
    '字符串分支未携带 allowPaths → 不前置并发边界说明',
  )
  assert.equal(result.stages[0].report.ok, true)
})

await test('端到端：DAG 中某分支失败，when=on_failure 的 verify 分支经 dispatcher 执行', async () => {
  const { dispatcher, calls } = makeReviewDispatcher({
    execReport: { ok: false, error: '后端 verify 失败', changed: [], toolCalls: 2, durationMs: 5 },
  })
  const job = { jobId: 'job-onfailure-e2e', subJobIds: [], lastEvent: '' }
  const verifyRuns = []
  const result = await runPipeline({
    spec: normalizePipelineSpec({
      name: 'rollback',
      defaultWorkDir: pluginRoot,
      stages: [
        { id: 'api', task: '实现后端', dependsOn: [], route: EXEC_ROUTE, model: EXEC_MODEL },
        { id: 'rollback', kind: 'verify', verifyCmd: 'node scripts/rollback.mjs', dependsOn: ['api'], when: 'on_failure' },
        { id: 'report', task: '写结论', dependsOn: ['rollback'] },
      ],
    }),
    job,
    runSingle: (args) => dispatcher.runPipelineSingleStage({ ...args, job }),
    runVerify: async (args) => {
      verifyRuns.push({ id: args.id, verifyCmd: args.verifyCmd })
      return { ok: true, final: 'rolled back', toolCalls: 0, durationMs: 1 }
    },
  })

  // api 与 report 都是 single 阶段，各自派一次执行者；rollback 是宿主侧 verify，不派 worker。
  // execReport 一律失败，所以两个阶段都没有可审的成果，闭环一次都不启动。
  assert.deepEqual(calls.map((c) => c.kind), ['exec', 'exec'], 'api 与 report 各派一次执行者')
  assert.equal(reviewCalls(calls).length, 0, '失败的执行者不派评审者')
  assert.equal(reworkCalls(calls).length, 0, '没有 REJECT 就不产生返工派单')
  assert.deepEqual(verifyRuns, [{ id: 'rollback', verifyCmd: 'node scripts/rollback.mjs' }], 'on_failure 分支拿到 verifyCmd 并执行')
  assert.equal(result.stages.find((s) => s.id === 'api').ok, false)
  assert.equal(result.stages.find((s) => s.id === 'rollback').ok, true, '回滚阶段自身执行成功')
  const reportStage = result.stages.find((s) => s.id === 'report')
  assert.notEqual(reportStage.skipped, true, 'report 的「前驱」rollback 成功，所以照常执行（未被跳过）')
  assert.equal(reportStage.ok, false, '执行者 stub 一律失败，report 阶段自身也因此失败')
  assert.equal(result.ok, false, '整体仍因 api 失败而失败')
  assert.equal(result.failedStageId, 'api')
  assert.equal(result.stagesSkipped, 0)
})

// ---------- summary ----------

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
