#!/usr/bin/env node
// Tests for the parallel subagent scope guard (src/parallel/scope-guard.mjs).
//
//   - normalizeRelPath / matchesAllowPaths / isSafeRelPath
//   - attributeParallelChanges: pseudo-conflict elimination, real conflicts,
//     out-of-scope violations
//   - createWorktreeForTask + syncAndCleanupWorktree against a real temporary
//     git repository: only allowPaths files are written back, out-of-scope edits
//     are rejected, the worktree is fully removed.
//
// Run: node scripts/test-parallel-guard.mjs

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  normalizeRelPath,
  isSafeRelPath,
  matchesAllowPaths,
  extractChangedPath,
  attributeParallelChanges,
  createWorktreeForTask,
  syncAndCleanupWorktree,
} from '../src/parallel/scope-guard.mjs'

// ---------- tiny test harness ----------

let passed = 0
const failures = []

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

function eq(actual, expected, msg) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(`${msg}\n    期望(expected): ${e}\n    实际(actual):   ${a}`)
}

function test(name, fn) {
  try {
    fn()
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

// ---------- git helper (file-descriptor capture; pipes are blocked in sandboxes) ----------

function git(cwd, args) {
  const ioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-test-git-'))
  const outPath = path.join(ioDir, 'out.bin')
  const errPath = path.join(ioDir, 'err.bin')
  let outFd = null
  let errFd = null
  try {
    outFd = fs.openSync(outPath, 'w')
    errFd = fs.openSync(errPath, 'w')
    const res = spawnSync('git', args, {
      cwd,
      windowsHide: true,
      timeout: 120_000,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_PAGER: 'cat',
      },
      stdio: ['ignore', outFd, errFd],
    })
    if (res.error) throw new Error(`git ${args.join(' ')}: ${res.error.message}`)
    return {
      status: res.status,
      stdout: fs.readFileSync(outPath, 'utf8'),
      stderr: fs.readFileSync(errPath, 'utf8'),
    }
  } finally {
    if (outFd !== null) { try { fs.closeSync(outFd) } catch {} }
    if (errFd !== null) { try { fs.closeSync(errFd) } catch {} }
    try { fs.rmSync(ioDir, { recursive: true, force: true }) } catch {}
  }
}

function gitOk(cwd, args) {
  const res = git(cwd, args)
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败：${(res.stderr || res.stdout || '').trim()}`)
  }
  return res.stdout
}

function hasGit() {
  try {
    return git(process.cwd(), ['--version']).status === 0
  } catch {
    return false
  }
}

const GIT = hasGit()

function commitAll(dir, message) {
  gitOk(dir, ['add', '-A'])
  gitOk(dir, [
    '-c', 'user.email=guard@test.local',
    '-c', 'user.name=Scope Guard',
    'commit', '-m', message, '--no-gpg-sign',
  ])
}

// ---------- 1. normalizeRelPath ----------

section('normalizeRelPath')

test('反斜杠转正斜杠并去掉前导 ./', () => {
  eq(normalizeRelPath('.\\src\\accounts\\user.mjs'), 'src/accounts/user.mjs', 'windows separators')
  eq(normalizeRelPath('./src/./a.mjs'), 'src/a.mjs', 'repeated ./')
  eq(normalizeRelPath('  ./src/a.mjs  '), 'src/a.mjs', 'trim')
})

test('保留 .. 与绝对路径语义（由 isSafeRelPath 负责拒绝）', () => {
  eq(normalizeRelPath('../outside/a.js'), '../outside/a.js', 'leading .. preserved')
  eq(normalizeRelPath('/abs/a.js'), '/abs/a.js', 'absolute preserved')
})

test('去重连续斜杠并保留引号内的中文名', () => {
  eq(normalizeRelPath('src//deep///a.mjs'), 'src/deep/a.mjs', 'collapse slashes')
  eq(normalizeRelPath('"src/中文.js"'), 'src/中文.js', 'strip quotes')
  eq(normalizeRelPath(''), '', 'empty')
})

// ---------- 2. matchesAllowPaths ----------

section('matchesAllowPaths')

test('精确文件命中', () => {
  assert(matchesAllowPaths('server.mjs', ['server.mjs']) === true, 'exact file')
  assert(matchesAllowPaths('src/a.mjs', ['server.mjs']) === false, 'other file rejected')
})

test('目录前缀（带或不带尾斜杠）命中其下所有文件', () => {
  assert(matchesAllowPaths('src/accounts/user.mjs', ['src/accounts/']) === true, 'trailing slash prefix')
  assert(matchesAllowPaths('src/accounts/deep/user.mjs', ['src/accounts']) === true, 'bare dir prefix, nested')
  assert(matchesAllowPaths('src/accounts-old/user.mjs', ['src/accounts']) === false, 'prefix boundary respected')
  assert(matchesAllowPaths('src/accountsX', ['src/accounts']) === false, 'sibling name rejected')
})

test('`*` 单段通配与 `**` 跨段通配', () => {
  assert(matchesAllowPaths('src/a.mjs', ['src/*.mjs']) === true, 'single segment star')
  assert(matchesAllowPaths('src/deep/a.mjs', ['src/*.mjs']) === false, 'star does not cross segments')
  assert(matchesAllowPaths('src/deep/a.mjs', ['src/**/*.mjs']) === true, 'globstar crosses segments')
  assert(matchesAllowPaths('src/a.mjs', ['src/**/*.mjs']) === true, 'globstar matches zero dirs')
  assert(matchesAllowPaths('scripts/test-parallel-guard.mjs', ['scripts/test-*.mjs']) === true, 'filename star')
})

test('以 /* 结尾的通配同时覆盖整棵子树', () => {
  assert(matchesAllowPaths('src/deep/a.mjs', ['src/*']) === true, 'trailing /* covers subtree')
  assert(matchesAllowPaths('other/a.mjs', ['src/*']) === false, 'trailing /* boundary')
})

test('allowPaths 为空或非数组时视为不限制', () => {
  assert(matchesAllowPaths('src/a.mjs', []) === true, 'empty array')
  assert(matchesAllowPaths('src/a.mjs', undefined) === true, 'undefined')
  assert(matchesAllowPaths('src/a.mjs', 'src/a.mjs') === true, 'non-array')
  assert(matchesAllowPaths('', ['src/']) === false, 'empty path rejected')
})

// ---------- 3. isSafeRelPath ----------

section('isSafeRelPath')

test('拒绝路径穿越、绝对路径与盘符', () => {
  assert(isSafeRelPath('src/accounts/user.mjs') === true, 'normal path allowed')
  assert(isSafeRelPath('../outside.js') === false, 'leading ..')
  assert(isSafeRelPath('a/../../b.js') === false, 'embedded ..')
  assert(isSafeRelPath('..\\outside.js') === false, 'windows ..')
  assert(isSafeRelPath('/etc/passwd') === false, 'posix absolute')
  assert(isSafeRelPath('C:/Windows/x.txt') === false, 'drive letter')
  assert(isSafeRelPath('') === false, 'empty')
})

test('拒绝 .git 内部路径（由同步层单独拦截）', () => {
  // isSafeRelPath 只做通用校验；.git 由 applyWorktreeChanges 的 isGitInternalPath 拦截。
  assert(isSafeRelPath('.git/config') === true, 'generic guard allows it, sync layer blocks it')
})

// ---------- 4. extractChangedPath ----------

section('extractChangedPath')

test('解析 git status 行、重命名行与裸相对路径', () => {
  eq(extractChangedPath(' M src/accounts/user.mjs'), 'src/accounts/user.mjs', 'modified')
  eq(extractChangedPath('?? new-file.mjs'), 'new-file.mjs', 'untracked')
  eq(extractChangedPath('D  docs/old.md'), 'docs/old.md', 'deleted')
  eq(extractChangedPath('R  src/old.js -> src/accounts/new.js'), 'src/accounts/new.js', 'rename keeps new path')
  eq(extractChangedPath('src/accounts/user.mjs'), 'src/accounts/user.mjs', 'bare path')
  eq(extractChangedPath(''), '', 'empty')
})

test('还原 git 的八进制转义中文名', () => {
  // git 在 core.quotepath=true 下会输出 "src/\344\270\255.js"（中 = E4 B8 AD）
  eq(extractChangedPath('?? "src/\\344\\270\\255.js"'), 'src/中.js', 'octal escaped utf8')
})

// ---------- 5. attributeParallelChanges ----------

section('attributeParallelChanges')

test('共享工作区伪冲突被消除：按唯一 allowPaths 归属', () => {
  const tasks = [
    { id: 'be', allowPaths: ['src/accounts/'] },
    { id: 'fe', allowPaths: ['src/panel/'] },
    { id: 'docs', allowPaths: ['docs/*.md'] },
    { id: 'free' },
  ]
  // 共享工作区里每个子任务都看到同一份 git status 快照。
  const union = [
    ' M src/accounts/user.mjs',
    '?? src/panel/view.js',
    '?? docs/guide.md',
  ]
  const results = [
    { id: 'be', changed: union },
    { id: 'fe', changed: union },
  ]
  const out = attributeParallelChanges(results, tasks)
  eq(out.conflicts, [], '伪冲突不应计入 conflicts')
  eq(out.violations, [], '不越界就不应有 violations')
  eq(out.attributedByTask.be, ['src/accounts/user.mjs'], 'be 归属')
  eq(out.attributedByTask.fe, ['src/panel/view.js'], 'fe 归属')
  eq(out.attributedByTask.docs, ['docs/guide.md'], '未上报但唯一 owner 的文件仍归属 docs')
  eq(out.attributedByTask.free, [], '无边界任务不认领任何文件')
})

test('真冲突：同一个文件被多个子任务的 allowPaths 重叠覆盖', () => {
  const tasks = [
    { id: 'a', allowPaths: ['shared/**'] },
    { id: 'b', allowPaths: ['shared/util.mjs'] },
  ]
  const results = [
    { id: 'a', changed: [' M shared/util.mjs'] },
    { id: 'b', changed: [' M shared/util.mjs'] },
  ]
  const out = attributeParallelChanges(results, tasks)
  eq(out.conflicts.length, 1, '应识别 1 个真冲突')
  eq(out.conflicts[0].file, 'shared/util.mjs', '冲突文件')
  eq(out.conflicts[0].subagents, ['a', 'b'], '冲突上报者')
  eq(out.conflicts[0].allowedBy, ['a', 'b'], '重叠的 allowPaths 持有者')
  eq(out.conflicts[0].reason, 'overlapping-allowPaths', '冲突原因')
  eq(out.attributedByTask.a, [], '歧义文件不归属')
  eq(out.attributedByTask.b, [], '歧义文件不归属')
})

test('allowPaths 重叠但只有一方上报：不误报冲突，归属上报方', () => {
  const tasks = [
    { id: 'a', allowPaths: ['shared/**'] },
    { id: 'b', allowPaths: ['shared/util.mjs'] },
  ]
  const out = attributeParallelChanges([{ id: 'a', changed: [' M shared/util.mjs'] }], tasks)
  eq(out.conflicts, [], '只有一个上报者时不算冲突')
  eq(out.attributedByTask.a, ['shared/util.mjs'], '归属唯一上报方')
  eq(out.attributedByTask.b, [], '未上报方不认领')
})

test('越界：文件不属于任何 allowPaths 时计入 violations', () => {
  const tasks = [{ id: 'a', allowPaths: ['src/'] }]
  const results = [{ id: 'a', changed: [' M secret.txt', ' M src/ok.mjs'] }]
  const out = attributeParallelChanges(results, tasks)
  eq(out.conflicts, [], '单任务上报不算冲突')
  eq(out.violations, [{ file: 'secret.txt', subagent: 'a', reason: 'out-of-scope' }], '识别越界文件')
  eq(out.attributedByTask.a, ['src/ok.mjs'], '范围内文件正常归属')
})

test('无人认领且被多人上报：同时计入 conflicts 与各自 violations', () => {
  const tasks = [
    { id: 'a', allowPaths: ['src/'] },
    { id: 'b', allowPaths: ['docs/'] },
  ]
  const results = [
    { id: 'a', changed: ['?? logs/run.log'] },
    { id: 'b', changed: ['?? logs/run.log'] },
  ]
  const out = attributeParallelChanges(results, tasks)
  eq(out.conflicts.length, 1, '无人认领的重复上报仍是冲突')
  eq(out.conflicts[0].allowedBy, [], '无 owner')
  eq(out.conflicts[0].reason, 'no-allowPaths-owner', '原因')
  eq(out.violations.map((v) => v.subagent), ['a', 'b'], '两个上报者都越界')
})

test('文件属于他人 allowPaths 时不算上报者越界（只归属，不误报）', () => {
  const tasks = [
    { id: 'be', allowPaths: ['src/accounts/'] },
    { id: 'fe', allowPaths: ['src/panel/'] },
  ]
  const results = [{ id: 'fe', changed: [' M src/accounts/user.mjs'] }]
  const out = attributeParallelChanges(results, tasks)
  eq(out.attributedByTask.be, ['src/accounts/user.mjs'], '归属给唯一 owner')
  eq(out.violations, [], '属于他人边界，不计越界')
  eq(out.conflicts, [], '单上报不算冲突')
})

test('无边界任务不受越界约束，也不参与归属', () => {
  const results = [{ id: 'free', changed: [' M anything.txt'] }]
  const out = attributeParallelChanges(results, [{ id: 'free' }])
  eq(out.violations, [], '未声明 allowPaths 视为不限制')
  eq(out.conflicts, [], '无冲突')
  eq(out.attributedByTask.free, [], '无边界任务不认领')
})

test('非法输入降级为空结果', () => {
  const out = attributeParallelChanges(null, null)
  eq(out, { attributedByTask: {}, conflicts: [], violations: [] }, '空输入')
})

test('结果自带 allowPaths 时也能归属（tasks 缺失场景）', () => {
  const results = [{ id: 'x', changed: [' M lib/a.js'], allowPaths: ['lib/'] }]
  const out = attributeParallelChanges(results, [])
  eq(out.attributedByTask.x, ['lib/a.js'], '使用 result.allowPaths')
  eq(out.violations, [], '在范围内')
})

// ---------- 6. worktree end-to-end ----------

section('worktree 隔离端到端')

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-guard-test-'))
let repo = ''

function setupRepo() {
  repo = path.join(tmpRoot, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  gitOk(repo, ['init'])
  // 固定换行符策略：worktree 的检出结果必须与仓库工作区逐字节可比。
  gitOk(repo, ['config', 'core.autocrlf', 'false'])
  fs.mkdirSync(path.join(repo, 'src', 'accounts'), { recursive: true })
  fs.mkdirSync(path.join(repo, 'src', 'panel'), { recursive: true })
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'accounts', 'user.mjs'), 'export const user = 1\n')
  fs.writeFileSync(path.join(repo, 'src', 'accounts', 'rename-me.mjs'), 'export const old = 1\n')
  fs.writeFileSync(path.join(repo, 'src', 'panel', 'view.js'), 'export const view = 1\n')
  fs.writeFileSync(path.join(repo, 'docs', 'guide.md'), '# guide\n')
  fs.writeFileSync(path.join(repo, 'README.md'), '# readme\n')
  commitAll(repo, 'init')
}

function worktreeMetaLeftovers() {
  const dir = path.join(repo, '.git', 'worktrees')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter(Boolean)
}

try {
  if (!GIT) {
    console.log('  ! 未找到 git，跳过 worktree 端到端测试')
  } else {
    setupRepo()

    test('createWorktreeForTask 拒绝非 git 目录', () => {
      const plain = path.join(tmpRoot, 'plain')
      fs.mkdirSync(plain, { recursive: true })
      let err = null
      try { createWorktreeForTask({ repoDir: plain, taskId: 'x' }) } catch (e) { err = e }
      assert(err && err.code === 'INVALID_ARGS', `应抛 INVALID_ARGS，实际 ${err && err.code}`)
    })

    test('syncAndCleanupWorktree 拒绝把仓库根当作 worktree', () => {
      const before = fs.readFileSync(path.join(repo, 'README.md'), 'utf8')
      let err = null
      try {
        syncAndCleanupWorktree({ repoDir: repo, worktreeDir: repo, allowPaths: [] })
      } catch (e) { err = e }
      assert(err && err.code === 'INVALID_ARGS', `应抛 INVALID_ARGS，实际 ${err && err.code}`)
      eq(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), before, '仓库文件未被破坏')
    })

    // 仓库里存在未提交的 WIP：worktree 从 HEAD 建，同步回去时不能把它覆盖掉。
    fs.writeFileSync(path.join(repo, 'docs', 'guide.md'), '# local wip\n')

    test('只回写 allowPaths 内文件，越界文件被拒绝，删除也同步', () => {
      const info = createWorktreeForTask({ repoDir: repo, taskId: 'be' })
      assert(info.ok === true, 'ok')
      assert(info.baseCommit && info.baseCommit.length >= 7, '返回 baseCommit')
      assert(fs.existsSync(path.join(info.worktreeDir, 'README.md')), 'worktree 已检出 README')

      const wt = info.worktreeDir
      // 范围内：修改 + 新增到嵌套新目录。
      fs.writeFileSync(path.join(wt, 'src', 'accounts', 'user.mjs'), 'export const user = 2\n')
      fs.mkdirSync(path.join(wt, 'src', 'accounts', 'deep'), { recursive: true })
      fs.writeFileSync(path.join(wt, 'src', 'accounts', 'deep', 'new.mjs'), 'export const deep = 1\n')
      // 范围内：删除。
      fs.unlinkSync(path.join(wt, 'README.md'))
      // 范围外：改动必须被拒绝。
      fs.writeFileSync(path.join(wt, 'docs', 'guide.md'), '# hacked\n')
      // 范围外：新增必须被拒绝。
      fs.writeFileSync(path.join(wt, 'src', 'panel', 'evil.js'), 'steal()\n')

      const res = syncAndCleanupWorktree({
        repoDir: repo,
        worktreeDir: wt,
        allowPaths: ['src/accounts', 'README.md'],
        baseCommit: info.baseCommit,
      })

      eq(res.errors, [], '同步过程无错误')
      eq(res.syncedFiles, ['README.md', 'src/accounts/deep/new.mjs', 'src/accounts/user.mjs'], '同步清单')
      eq(res.deletedFiles, ['README.md'], '删除同步')
      eq(res.skippedOutOfScope, ['docs/guide.md', 'src/panel/evil.js'], '越界文件被跳过')
      eq(res.blockedPaths, [], '没有触发路径安全拦截')

      eq(fs.readFileSync(path.join(repo, 'src', 'accounts', 'user.mjs'), 'utf8'), 'export const user = 2\n', '范围内修改已回写')
      eq(fs.readFileSync(path.join(repo, 'src', 'accounts', 'deep', 'new.mjs'), 'utf8'), 'export const deep = 1\n', '新增文件已回写')
      assert(!fs.existsSync(path.join(repo, 'README.md')), '范围内删除已回写')
      eq(fs.readFileSync(path.join(repo, 'docs', 'guide.md'), 'utf8'), '# local wip\n', '越界改动未覆盖仓库 WIP')
      assert(!fs.existsSync(path.join(repo, 'src', 'panel', 'evil.js')), '越界新增未写入仓库')
      assert(gitOk(repo, ['status', '--porcelain']).includes('D README.md'), 'git 已识别删除')
      // This WIP only existed to prove out-of-scope isolation; remove it before
      // later unrestricted-sync tests so it is not a real concurrent edit.
      fs.writeFileSync(path.join(repo, 'docs', 'guide.md'), '# guide\n')

      eq(res.cleaned, true, 'worktree 已清理')
      assert(!fs.existsSync(wt), 'worktree 目录已移除')
      assert(!fs.existsSync(path.dirname(wt)), '临时 holder 目录已移除')
      assert(!gitOk(repo, ['worktree', 'list', '--porcelain']).includes('acm-wt-'), 'git 不再登记该 worktree')
      eq(worktreeMetaLeftovers(), [], 'worktree 元数据无残留')
    })

    test('子任务在 worktree 内提交：按 baseCommit 同步已提交改动', () => {
      const info = createWorktreeForTask({ repoDir: repo, taskId: 'fe' })
      const wt = info.worktreeDir
      fs.writeFileSync(path.join(wt, 'src', 'panel', 'view.js'), 'export const view = 2\n')
      commitAll(wt, 'subagent commit inside worktree')

      const res = syncAndCleanupWorktree({
        repoDir: repo,
        worktreeDir: wt,
        allowPaths: ['src/panel/'],
        baseCommit: info.baseCommit,
      })
      eq(res.errors, [], '无错误')
      eq(res.syncedFiles, ['src/panel/view.js'], '已提交改动被同步')
      eq(fs.readFileSync(path.join(repo, 'src', 'panel', 'view.js'), 'utf8'), 'export const view = 2\n', '内容已回写')
      eq(res.cleaned, true, '清理完成')
      eq(worktreeMetaLeftovers(), [], '无元数据残留')
    })

    test('并发修改同一文件不同行：三方自动合并并保留双方改动', () => {
      const rel = 'src/panel/concurrent-lines.mjs'
      fs.writeFileSync(path.join(repo, rel), 'top = 1\nmiddle = 2\nbottom = 3\n')
      commitAll(repo, 'add concurrent line merge fixture')
      const info = createWorktreeForTask({ repoDir: repo, taskId: 'merge-lines' })
      const wt = info.worktreeDir
      fs.writeFileSync(path.join(repo, rel), 'top = 10\nmiddle = 2\nbottom = 3\n')
      fs.writeFileSync(path.join(wt, rel), 'top = 1\nmiddle = 2\nbottom = 30\n')

      const res = syncAndCleanupWorktree({
        repoDir: repo,
        worktreeDir: wt,
        allowPaths: ['src/panel/'],
        baseCommit: info.baseCommit,
      })

      eq(res.errors, [], '自动合并没有执行错误')
      eq(res.mergedFiles, [rel], '该文件通过三方合并回写')
      eq(res.syncedFiles, [rel], '合并成功计入 syncedFiles')
      eq(res.copiedFiles, [], '并发合并不应走裸拷贝')
      eq(res.mergeConflicts, [], `不同行修改不构成冲突：${JSON.stringify(res.mergeConflicts)}`)
      eq(fs.readFileSync(path.join(repo, rel), 'utf8'), 'top = 10\nmiddle = 2\nbottom = 30\n', '主仓与子任务改动均保留')
      eq(gitOk(repo, ['ls-files', '--unmerged', '--', rel]), '', '真实索引没有冲突阶段')
      eq(res.cleaned, true, 'worktree 已清理')
      assert(!fs.existsSync(wt), 'worktree 目录已移除')
    })

    test('并发修改同一行：上报冲突且不覆盖主仓，worktree 仍清理', () => {
      const rel = 'src/panel/concurrent-conflict.mjs'
      fs.writeFileSync(path.join(repo, rel), 'const shared = "base"\n')
      commitAll(repo, 'add concurrent conflict fixture')
      const info = createWorktreeForTask({ repoDir: repo, taskId: 'merge-conflict' })
      const wt = info.worktreeDir
      const mainContent = 'const shared = "main"\n'
      fs.writeFileSync(path.join(repo, rel), mainContent)
      fs.writeFileSync(path.join(wt, rel), 'const shared = "subagent"\n')

      const res = syncAndCleanupWorktree({
        repoDir: repo,
        worktreeDir: wt,
        allowPaths: ['src/panel/'],
        baseCommit: info.baseCommit,
      })

      eq(res.errors, [], '冲突被结构化上报而非执行异常')
      eq(res.mergedFiles, [], '冲突文件没有合并成功')
      eq(res.syncedFiles, [], '冲突文件没有同步')
      eq(res.copiedFiles, [], '冲突文件没有裸拷贝')
      eq(res.mergeConflicts.length, 1, '准确上报一个冲突')
      eq(res.mergeConflicts[0].file, rel, '冲突文件路径准确')
      assert(typeof res.mergeConflicts[0].reason === 'string' && res.mergeConflicts[0].reason.length > 0, '冲突包含原因')
      eq(fs.readFileSync(path.join(repo, rel), 'utf8'), mainContent, '主仓库文件保持原状')
      eq(gitOk(repo, ['ls-files', '--unmerged', '--', rel]), '', '失败合并不污染真实索引')
      eq(gitOk(repo, ['status', '--porcelain', '--', rel]), ` M ${rel}\n`, '主仓仍只有原本的未提交修改')
      eq(res.cleaned, true, '冲突后 worktree 仍完整清理')
      assert(!fs.existsSync(wt), 'worktree 目录已移除')
      eq(worktreeMetaLeftovers(), [], 'worktree 元数据无残留')
    })

    test('未显式传 baseCommit 时通过 holder 标记自动发现', () => {
      const info = createWorktreeForTask({ repoDir: repo, taskId: 'fe-marker' })
      const wt = info.worktreeDir
      fs.writeFileSync(path.join(wt, 'src', 'panel', 'extra.js'), 'export const extra = 1\n')
      commitAll(wt, 'add extra')

      const res = syncAndCleanupWorktree({ repoDir: repo, worktreeDir: wt, allowPaths: ['src/panel'] })
      eq(res.errors, [], '无错误')
      eq(res.syncedFiles, ['src/panel/extra.js'], '标记文件提供 baseCommit')
      eq(fs.readFileSync(path.join(repo, 'src', 'panel', 'extra.js'), 'utf8'), 'export const extra = 1\n', '内容已回写')
      eq(res.cleaned, true, '清理完成')
    })

    test('allowPaths 为空表示不限制：全部改动回写', () => {
      const info = createWorktreeForTask({ repoDir: repo, taskId: 'all' })
      const wt = info.worktreeDir
      fs.writeFileSync(path.join(wt, 'docs', 'guide.md'), '# guide from subagent\n')
      const res = syncAndCleanupWorktree({ repoDir: repo, worktreeDir: wt, allowPaths: [] })
      eq(res.skippedOutOfScope, [], '无跳过')
      eq(res.syncedFiles, ['docs/guide.md'], '全部回写')
      eq(fs.readFileSync(path.join(repo, 'docs', 'guide.md'), 'utf8'), '# guide from subagent\n', '内容已更新')
      eq(res.cleaned, true, '清理完成')
    })

    test('重命名与中文/空格文件名都能正确同步', () => {
      const info = createWorktreeForTask({ repoDir: repo, taskId: 'rename' })
      const wt = info.worktreeDir
      fs.renameSync(
        path.join(wt, 'src', 'accounts', 'rename-me.mjs'),
        path.join(wt, 'src', 'accounts', 'renamed.mjs'),
      )
      fs.writeFileSync(path.join(wt, 'src', 'accounts', '中文 文件.mjs'), 'export const cjk = 1\n')

      const res = syncAndCleanupWorktree({ repoDir: repo, worktreeDir: wt, allowPaths: ['src/accounts'] })
      eq(res.errors, [], '无错误')
      eq(res.deletedFiles, ['src/accounts/rename-me.mjs'], '旧路径按删除处理')
      eq(
        res.copiedFiles,
        ['src/accounts/renamed.mjs', 'src/accounts/中文 文件.mjs'],
        '新路径与中文/空格名都能识别',
      )
      assert(!fs.existsSync(path.join(repo, 'src', 'accounts', 'rename-me.mjs')), '仓库旧文件已删除')
      eq(fs.readFileSync(path.join(repo, 'src', 'accounts', 'renamed.mjs'), 'utf8'), 'export const old = 1\n', '重命名内容保留')
      eq(fs.readFileSync(path.join(repo, 'src', 'accounts', '中文 文件.mjs'), 'utf8'), 'export const cjk = 1\n', '中文/空格名回写')
      eq(res.cleaned, true, '清理完成')
    })

    test('branchName：指向同步提交的临时分支会被清理', () => {
      const info = createWorktreeForTask({ repoDir: repo, taskId: 'br' })
      gitOk(repo, ['branch', 'dsh/task-br', info.baseCommit])
      const res = syncAndCleanupWorktree({
        repoDir: repo,
        worktreeDir: info.worktreeDir,
        allowPaths: [],
        branchName: 'dsh/task-br',
      })
      eq(res.branchDeleted, true, '临时分支已删除')
      assert(git(repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/dsh/task-br']).status !== 0, '分支确实不存在')
      eq(res.cleaned, true, '清理完成')
    })

    test('branchName：受保护名称（release）绝不删除', () => {
      const info = createWorktreeForTask({ repoDir: repo, taskId: 'br-protected' })
      gitOk(repo, ['branch', 'release', info.baseCommit])
      const res = syncAndCleanupWorktree({
        repoDir: repo,
        worktreeDir: info.worktreeDir,
        allowPaths: [],
        branchName: 'release',
      })
      eq(res.branchDeleted, false, '受保护分支未被删除')
      eq(git(repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/release']).status, 0, 'release 仍存在')
      gitOk(repo, ['branch', '-D', 'release'])
    })

    test('branchName：tip 与同步提交不一致时保留分支', () => {
      const oldHead = gitOk(repo, ['rev-parse', 'HEAD']).trim()
      gitOk(repo, ['branch', 'dsh/keep', oldHead])
      fs.writeFileSync(path.join(repo, 'src', 'accounts', 'note.mjs'), 'export const note = 1\n')
      commitAll(repo, 'advance head so dsh/keep tip differs')

      const info = createWorktreeForTask({ repoDir: repo, taskId: 'br-keep' })
      const res = syncAndCleanupWorktree({
        repoDir: repo,
        worktreeDir: info.worktreeDir,
        allowPaths: [],
        branchName: 'dsh/keep',
      })
      eq(res.branchDeleted, false, 'tip 不一致时保留')
      eq(git(repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/dsh/keep']).status, 0, 'dsh/keep 仍存在')
      gitOk(repo, ['branch', '-D', 'dsh/keep'])
    })

    test('清理后 worktree 列表为空，仓库自身仍可用', () => {
      eq(worktreeMetaLeftovers(), [], '.git/worktrees 为空')
      assert(!gitOk(repo, ['worktree', 'list', '--porcelain']).includes('acm-wt-'), '无残留登记')
      assert(fs.existsSync(path.join(repo, 'src', 'accounts', 'user.mjs')), '仓库文件完好')
    })
  }
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
}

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
