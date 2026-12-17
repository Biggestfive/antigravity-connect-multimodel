// Parallel subagent scope guard.
//
// Solves three problems that show up when `deepseek_parallel` runs several
// subagents at the same time:
//
//   1. Pseudo conflicts on a shared workspace: every subagent reports the same
//      `git status` union, so a naive "file seen twice => conflict" check cries
//      wolf. `attributeParallelChanges` attributes each changed file to the
//      subagent whose `allowPaths` own it and only reports real conflicts.
//   2. No hard out-of-scope audit: `violations` lists files a subagent touched
//      that nobody declared.
//   3. Optional isolation: `createWorktreeForTask` / `syncAndCleanupWorktree`
//      run a subagent in a detached `git worktree` and copy back only the
//      in-scope files afterwards.
//
// Zero external dependencies: Node built-ins only.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const IS_WINDOWS = process.platform === 'win32'

/** Holder directory prefix for temporary worktrees: `<tmp>/acm-wt-<id>-<rand>/tree`. */
const WORKTREE_PREFIX = 'acm-wt-'
const GIT_TIMEOUT_MS = 120_000

// ---------- string / path primitives ----------

function asString(value) {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  return String(value)
}

/**
 * Normalize a repo-relative path: forward slashes, no leading `./`, trimmed.
 * Surrounding quotes (as emitted by `git status` for exotic names) are removed.
 * Leading `..` segments are intentionally preserved — callers that write to disk
 * must validate with `isSafeRelPath`.
 * @param {unknown} p
 * @returns {string}
 */
export function normalizeRelPath(p) {
  let s = asString(p).trim()
  if (!s) return ''
  if (s.length >= 2) {
    const first = s[0]
    const last = s[s.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) s = s.slice(1, -1).trim()
  }
  s = s.replace(/\\/g, '/')
  s = s.replace(/\/{2,}/g, '/')
  while (s.startsWith('./')) s = s.slice(2)
  s = s.replace(/\/\.\//g, '/')
  return s
}

/**
 * True when a normalized relative path is safe to resolve inside a root:
 * no absolute path, no drive letter, no `..` segment, no empty segment.
 * @param {unknown} p
 * @returns {boolean}
 */
export function isSafeRelPath(p) {
  const rel = normalizeRelPath(p)
  if (!rel) return false
  if (rel.startsWith('/')) return false
  if (rel.startsWith('~')) return false
  if (/^[a-zA-Z]:/.test(rel)) return false
  const segments = rel.split('/')
  if (!segments.length) return false
  return segments.every((seg) => seg !== '' && seg !== '.' && seg !== '..')
}

/** Case-fold a path for comparison (Windows filesystems are case-insensitive). */
function foldPath(s) {
  return IS_WINDOWS ? s.toLowerCase() : s
}

/** True when `file` lives strictly below directory entry `dir` (no false prefix hits). */
function isUnderDir(file, dir) {
  const f = foldPath(file)
  const d = foldPath(dir)
  return f.length > d.length && f.startsWith(d + '/')
}

function escapeRegExpChar(ch) {
  return ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
}

/**
 * Compile a simple glob to a RegExp.
 * `*` matches inside one path segment, `**` crosses segments (`**\/` = zero or
 * more directories), everything else is literal.
 */
function wildcardToRegExp(pattern) {
  let out = ''
  for (let i = 0; i < pattern.length;) {
    if (pattern.startsWith('**/', i)) {
      out += '(?:[^/]+/)*'
      i += 3
      continue
    }
    if (pattern.startsWith('**', i)) {
      out += '.*'
      i += 2
      continue
    }
    if (pattern[i] === '*') {
      out += '[^/]*'
      i += 1
      continue
    }
    out += escapeRegExpChar(pattern[i])
    i += 1
  }
  return new RegExp('^' + out + '$', IS_WINDOWS ? 'i' : '')
}

/**
 * Does `filePath` fall inside `allowPaths`?
 * Supported entries: exact file, directory prefix (`src/accounts/` or
 * `src/accounts`), and simple `*` globs (`src/*.mjs`, `src/**\/*.mjs`).
 * A pattern ending in `/*` or `/**` also covers everything below that directory.
 * An empty / non-array `allowPaths` means "no declared scope" => everything matches.
 * @param {unknown} filePath
 * @param {unknown} allowPaths
 * @returns {boolean}
 */
export function matchesAllowPaths(filePath, allowPaths) {
  if (!Array.isArray(allowPaths) || allowPaths.length === 0) return true
  const file = normalizeRelPath(filePath)
  if (!file) return false
  for (const raw of allowPaths) {
    const entry = normalizeRelPath(raw).replace(/\/+$/, '')
    if (!entry) continue
    if (entry.includes('*')) {
      const base = entry.replace(/\/\*\*?$/, '')
      if (base && base !== entry && isUnderDir(file, base)) return true
      if (wildcardToRegExp(entry).test(file)) return true
      continue
    }
    if (foldPath(entry) === foldPath(file)) return true
    if (isUnderDir(file, entry)) return true
  }
  return false
}

// ---------- git status line parsing ----------

/**
 * Decode a C-style quoted git path (`"caf\303\251.js"`) into UTF-8 text.
 * Octal escapes are decoded byte-wise, so non-ASCII names survive.
 * @param {string} s
 * @returns {string}
 */
function unquoteGitPath(s) {
  const t = s.trim()
  if (t.length < 2 || t[0] !== '"' || t[t.length - 1] !== '"') return t
  const inner = t.slice(1, -1)
  const bytes = []
  const simple = { n: 10, t: 9, r: 13, b: 8, f: 12, v: 11, a: 7, '"': 34, '\\': 92 }
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (ch !== '\\') {
      for (const byte of Buffer.from(ch, 'utf8')) bytes.push(byte)
      continue
    }
    const next = inner[i + 1]
    if (next === undefined) {
      bytes.push(92)
      break
    }
    if (/[0-7]/.test(next)) {
      const oct = inner.slice(i + 1, i + 4)
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(parseInt(oct, 8))
        i += 3
        continue
      }
    }
    if (Object.prototype.hasOwnProperty.call(simple, next)) {
      bytes.push(simple[next])
      i += 1
      continue
    }
    for (const byte of Buffer.from(next, 'utf8')) bytes.push(byte)
    i += 1
  }
  return Buffer.from(bytes).toString('utf8')
}

/**
 * Extract a repo-relative path from a `git status --porcelain` line, a rename
 * line (`R  old -> new`, keeps the new path) or a plain relative path.
 * @param {unknown} entry
 * @returns {string}
 */
export function extractChangedPath(entry) {
  let s = asString(entry).trim()
  if (!s) return ''
  const statusMatch = /^[ MADRCU?!T]{1,2}\s+(.+)$/.exec(s)
  if (statusMatch) s = statusMatch[1].trim()
  const arrow = s.lastIndexOf(' -> ')
  if (arrow >= 0) s = s.slice(arrow + 4).trim()
  return normalizeRelPath(unquoteGitPath(s))
}

/** Split NUL-delimited git output, dropping the trailing empty record. */
function splitNul(text) {
  const parts = asString(text).split('\u0000')
  if (parts.length && parts[parts.length - 1] === '') parts.pop()
  return parts
}

/** Parse `git diff --name-status -z` output into `map<rel, 'modified'|'deleted'>`. */
function parseNameStatusZ(text, map) {
  const tokens = splitNul(text)
  let i = 0
  while (i < tokens.length) {
    const token = tokens[i]
    if (!/^[A-Z][0-9]*$/.test(token)) {
      i += 1
      continue
    }
    const kind = token[0]
    if (kind === 'R' || kind === 'C') {
      const from = tokens[i + 1]
      const to = tokens[i + 2]
      if (to) map.set(to, 'modified')
      if (kind === 'R' && from) map.set(from, 'deleted')
      i += 3
      continue
    }
    const p = tokens[i + 1]
    if (p) map.set(p, kind === 'D' ? 'deleted' : 'modified')
    i += 2
  }
}

/** Parse `git status --porcelain -z -uall` output into the same map. */
function parseStatusZ(text, map) {
  const tokens = splitNul(text)
  let i = 0
  while (i < tokens.length) {
    const record = tokens[i]
    if (record.length < 4) {
      i += 1
      continue
    }
    const xy = record.slice(0, 2)
    const p = record.slice(3)
    const renamed = xy.includes('R') || xy.includes('C')
    if (p) map.set(p, xy.includes('D') ? 'deleted' : 'modified')
    if (renamed) {
      const from = tokens[i + 1]
      if (from && xy.includes('R')) map.set(from, 'deleted')
      i += 2
      continue
    }
    i += 1
  }
}

// ---------- parallel change attribution ----------

/**
 * Attribute shared-workspace changes to subagents.
 *
 * In a shared workspace every subagent usually reports the same `git status`
 * union, so "file reported twice" is NOT a conflict. A file is attributed to the
 * single subagent whose `allowPaths` own it. Conflicts are only reported when a
 * file is reported by 2+ subagents AND either several subagents may edit it
 * (overlapping `allowPaths`) or nobody declared it (no owner at all).
 * Violations list files a subagent reported that it may not edit and that no
 * other subagent owns either.
 *
 * A subagent without `allowPaths` is treated as "no declared scope": it claims
 * no ownership and is never flagged for violations.
 *
 * @param {Array<{id?: string, changed?: string[]|string, allowPaths?: string[]}>} results
 * @param {Array<{id?: string, allowPaths?: string[]}>} tasks
 * @returns {{
 *   attributedByTask: Record<string, string[]>,
 *   conflicts: Array<{file: string, subagents: string[], allowedBy: string[], reason: string}>,
 *   violations: Array<{file: string, subagent: string, reason: string}>,
 * }}
 */
export function attributeParallelChanges(results, tasks) {
  const resultList = Array.isArray(results) ? results : []
  const taskList = Array.isArray(tasks) ? tasks : []

  const orderedIds = []
  const scopesById = new Map()
  const noteTask = (id, allowPaths) => {
    if (scopesById.has(id)) return
    const scope = Array.isArray(allowPaths)
      ? allowPaths.map((v) => asString(v).trim()).filter(Boolean)
      : []
    scopesById.set(id, scope)
    orderedIds.push(id)
  }

  for (let i = 0; i < taskList.length; i++) {
    const t = taskList[i] || {}
    noteTask(asString(t.id).trim() || `subagent-${i + 1}`, t.allowPaths)
  }
  for (let i = 0; i < resultList.length; i++) {
    const r = resultList[i] || {}
    noteTask(asString(r.id).trim() || `subagent-${i + 1}`, r.allowPaths)
  }

  const reportersByFile = new Map()
  for (let i = 0; i < resultList.length; i++) {
    const r = resultList[i] || {}
    const id = asString(r.id).trim() || `subagent-${i + 1}`
    const changed = Array.isArray(r.changed)
      ? r.changed
      : (r.changed === undefined || r.changed === null ? [] : [r.changed])
    for (const entry of changed) {
      const file = extractChangedPath(entry)
      if (!file) continue
      if (!reportersByFile.has(file)) reportersByFile.set(file, new Set())
      reportersByFile.get(file).add(id)
    }
  }

  const scopedIds = orderedIds.filter((id) => (scopesById.get(id) || []).length > 0)
  const attributedByTask = {}
  for (const id of orderedIds) attributedByTask[id] = []

  const conflicts = []
  const violations = []

  for (const [file, reporterSet] of reportersByFile) {
    const reporters = [...reporterSet].sort()
    const allowedBy = scopedIds.filter((id) => matchesAllowPaths(file, scopesById.get(id))).sort()

    if (allowedBy.length === 1) {
      // Sole owner: this is exactly the pseudo-conflict case the shared
      // workspace produces — attribute it, do not report a conflict.
      attributedByTask[allowedBy[0]].push(file)
      continue
    }

    if (allowedBy.length > 1) {
      if (reporters.length > 1) {
        conflicts.push({ file, subagents: reporters, allowedBy, reason: 'overlapping-allowPaths' })
      } else {
        attributedByTask[reporters[0]].push(file)
      }
      continue
    }

    // Nobody declared this file.
    if (reporters.length > 1) {
      conflicts.push({ file, subagents: reporters, allowedBy: [], reason: 'no-allowPaths-owner' })
    }
    for (const id of reporters) {
      const scope = scopesById.get(id) || []
      if (scope.length === 0) continue
      if (matchesAllowPaths(file, scope)) continue
      violations.push({ file, subagent: id, reason: 'out-of-scope' })
    }
  }

  for (const id of orderedIds) {
    attributedByTask[id] = [...new Set(attributedByTask[id])].sort()
  }
  conflicts.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
  violations.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.subagent < b.subagent ? -1 : 1))

  return { attributedByTask, conflicts, violations }
}

// ---------- git plumbing ----------

/**
 * Run git with stdout/stderr redirected to temporary FILES instead of pipes.
 * Pipes are unusable in restricted sandboxes (spawn fails with EPERM), so file
 * descriptors keep this module working there.
 */
function runGit(cwd, args, { timeout = GIT_TIMEOUT_MS, env } = {}) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-git-io-'))
  const outPath = path.join(outDir, 'stdout.bin')
  const errPath = path.join(outDir, 'stderr.bin')
  let outFd = null
  let errFd = null
  try {
    outFd = fs.openSync(outPath, 'w')
    errFd = fs.openSync(errPath, 'w')
    const res = spawnSync('git', args, {
      cwd,
      windowsHide: true,
      timeout,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: 'echo',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_PAGER: 'cat',
        ...env,
      },
      stdio: ['ignore', outFd, errFd],
    })
    const stdout = fs.readFileSync(outPath)
    const stderr = fs.readFileSync(errPath, 'utf8')
    if (res.error) {
      const err = new Error(`git ${args.join(' ')} 执行失败（failed to run git）：${res.error.message}`)
      err.code = res.error.code === 'ENOENT' ? 'GIT_NOT_FOUND' : 'GIT_SPAWN_FAILED'
      err.stderr = stderr
      throw err
    }
    return { status: res.status, stdout, text: stdout.toString('utf8'), stderr }
  } finally {
    if (outFd !== null) {
      try { fs.closeSync(outFd) } catch (err) { noteCleanupFailure('close stdout fd', err) }
    }
    if (errFd !== null) {
      try { fs.closeSync(errFd) } catch (err) { noteCleanupFailure('close stderr fd', err) }
    }
    try { fs.rmSync(outDir, { recursive: true, force: true }) } catch (err) { noteCleanupFailure('remove git io temp dir', err) }
  }
}

// Best-effort cleanup helpers. A failure here must never break the primary
// worktree/git operation, but it is recorded on `lastCleanupError` so callers
// and tests can inspect why a cleanup did not complete instead of losing the
// reason in an empty catch block.
let lastCleanupError = null
function noteCleanupFailure(what, err) {
  lastCleanupError = { what, code: (err && err.code) || 'CLEANUP_FAILED', message: asString(err && err.message || err) }
}
/** @returns {{what: string, code: string, message: string}|null} last best-effort cleanup failure */
export function getLastCleanupError() {
  return lastCleanupError
}

function gitOrThrow(cwd, args, what) {
  const res = runGit(cwd, args)
  if (res.status !== 0) {
    const detail = (res.stderr || res.text || '').trim() || `exit ${res.status}`
    const err = new Error(`${what} 失败（${what} failed）：${detail}`)
    err.code = 'GIT_COMMAND_FAILED'
    err.stderr = res.stderr
    err.stdout = res.text
    throw err
  }
  return res
}

function makeArgError(message) {
  const err = new Error(message)
  err.code = 'INVALID_ARGS'
  return err
}

function resolveExistingDir(dir, label) {
  const raw = asString(dir).trim()
  if (!raw) throw makeArgError(`${label} 缺失（${label} is required）`)
  const abs = path.resolve(raw)
  let stat = null
  // The directory may be missing or unreadable; both are reported as an
  // INVALID_ARGS below with the resolved path attached.
  try { stat = fs.statSync(abs) } catch (err) { noteCleanupFailure(`stat ${label}`, err) }
  if (!stat) throw makeArgError(`${label} 不存在或不可访问（${label} is not accessible）：${abs}`)
  if (!stat.isDirectory()) throw makeArgError(`${label} 不是目录（${label} is not a directory）：${abs}`)
  return abs
}

function samePath(a, b) {
  const na = path.resolve(asString(a))
  const nb = path.resolve(asString(b))
  return IS_WINDOWS ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

function isAncestorPath(ancestor, child) {
  const rel = path.relative(path.resolve(asString(ancestor)), path.resolve(asString(child)))
  if (!rel) return false
  if (path.isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith('..' + path.sep)
}

function sanitizeTaskId(taskId) {
  const id = asString(taskId).trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return (id || 'task').slice(0, 32)
}

function listWorktreePaths(repoDir) {
  const res = runGit(repoDir, ['worktree', 'list', '--porcelain'])
  if (res.status !== 0) return []
  const paths = []
  for (const line of res.text.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      const p = line.slice('worktree '.length).trim()
      if (p) paths.push(p)
    }
  }
  return paths
}

function isRegisteredWorktree(repoDir, worktreeDir) {
  return listWorktreePaths(repoDir).some((p) => samePath(p, worktreeDir))
}

/** Only directories this module created under the OS temp dir may be deleted outright. */
function isManagedWorktreePath(worktreeDir) {
  const tmpRoot = path.resolve(os.tmpdir())
  const abs = path.resolve(asString(worktreeDir))
  const rel = path.relative(tmpRoot, abs)
  if (!rel || path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) return false
  const first = rel.split(path.sep)[0]
  return first.startsWith(WORKTREE_PREFIX)
}

function readWorktreeMarker(worktreeDir) {
  if (!isManagedWorktreePath(worktreeDir)) return null
  try {
    const raw = fs.readFileSync(path.join(path.dirname(worktreeDir), 'base.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** Resolve `rel` inside `root`, returning null when it escapes lexically. */
function resolveInsideRoot(root, rel) {
  const rootAbs = path.resolve(root)
  const abs = path.resolve(rootAbs, rel)
  const relToRoot = path.relative(rootAbs, abs)
  if (!relToRoot) return null
  if (path.isAbsolute(relToRoot)) return null
  if (relToRoot === '..' || relToRoot.startsWith('..' + path.sep)) return null
  return abs
}

/** Symlink-aware containment check: the nearest existing ancestor must really live inside root. */
function realParentInside(root, absTarget) {
  try {
    let dir = path.dirname(absTarget)
    for (let guard = 0; guard < 256; guard++) {
      if (fs.existsSync(dir)) break
      const parent = path.dirname(dir)
      if (parent === dir) return false
      dir = parent
    }
    const realRoot = fs.realpathSync(path.resolve(root))
    const realDir = fs.realpathSync(dir)
    const rel = path.relative(realRoot, realDir)
    if (!rel) return true
    if (path.isAbsolute(rel)) return false
    return rel !== '..' && !rel.startsWith('..' + path.sep)
  } catch {
    return false
  }
}

function safeLstat(target) {
  try { return fs.lstatSync(target) } catch { return null }
}

function isGitInternalPath(rel) {
  const first = rel.split('/')[0]
  return foldPath(first) === '.git'
}

// ---------- worktree isolation ----------

/**
 * Create a detached throwaway worktree for one subagent.
 *
 * `<tmp>/acm-wt-<taskId>-<random>/tree` is registered via
 * `git worktree add --detach <dir> HEAD`. A `base.json` marker next to the tree
 * records the base commit so `syncAndCleanupWorktree` can diff against it even
 * when the subagent committed inside the worktree.
 *
 * @param {{repoDir?: string, taskId?: string}} options
 * @returns {{ok: true, taskId: string, repoDir: string, worktreeDir: string, baseCommit: string, createdAt: string}}
 */
export function createWorktreeForTask({ repoDir, taskId } = {}) {
  const repo = resolveExistingDir(repoDir, 'repoDir')
  const inside = runGit(repo, ['rev-parse', '--is-inside-work-tree'])
  if (inside.status !== 0) {
    throw makeArgError(`repoDir 不是 git 仓库（repoDir is not a git repository）：${repo}`)
  }
  if (inside.text.trim() !== 'true') {
    throw makeArgError(`repoDir 不是工作区仓库，疑似 bare 仓库（repoDir is not a work tree）：${repo}`)
  }

  const head = gitOrThrow(repo, ['rev-parse', '--verify', 'HEAD'], '解析 HEAD').text.trim()
  if (!/^[0-9a-fA-F]{7,40}$/.test(head)) {
    throw makeArgError(`仓库还没有可用提交（repository has no commit to branch from）：${repo}`)
  }

  const id = sanitizeTaskId(taskId)
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), `${WORKTREE_PREFIX}${id}-`))
  const worktreeDir = path.join(holder, 'tree')

  try {
    gitOrThrow(repo, ['worktree', 'add', '--detach', worktreeDir, 'HEAD'], '创建 git worktree')
  } catch (err) {
    // Roll back the holder directory if git refused to register the worktree.
    try { fs.rmSync(holder, { recursive: true, force: true }) } catch (cleanupErr) { noteCleanupFailure('rollback worktree holder', cleanupErr) }
    // A half-registered worktree would show up in `git worktree list` forever.
    runGit(repo, ['worktree', 'prune'])
    throw err
  }

  const createdAt = new Date().toISOString()
  try {
    fs.writeFileSync(
      path.join(holder, 'base.json'),
      JSON.stringify({ taskId: id, repoDir: repo, worktreeDir, baseCommit: head, createdAt }, null, 2),
      'utf8',
    )
  } catch {
    // Marker is an optimization only; explicit baseCommit still works without it.
  }

  return { ok: true, taskId: id, repoDir: repo, worktreeDir, baseCommit: head, createdAt }
}

/** Resolve the commit the worktree was created from (explicit → marker → none). */
function resolveBaseCommit({ worktreeDir, baseCommit }) {
  const candidates = []
  const given = asString(baseCommit).trim()
  if (given) candidates.push(given)
  const marker = readWorktreeMarker(worktreeDir)
  if (marker && marker.baseCommit) candidates.push(asString(marker.baseCommit).trim())

  for (const cand of candidates) {
    if (!/^[0-9a-fA-F]{7,40}$/.test(cand)) continue
    if (runGit(worktreeDir, ['cat-file', '-e', `${cand}^{commit}`]).status === 0) return cand
  }
  return ''
}

/**
 * Collect every path changed inside the worktree.
 * Diffing against the creation commit catches commits a subagent made; the
 * status/untracked passes are the fallback when no base commit is known.
 * @returns {Array<{path: string, status: string, deleted: boolean}>}
 */
function collectWorktreeChanges({ worktreeDir, baseCommit }) {
  const changes = new Map()
  const base = resolveBaseCommit({ worktreeDir, baseCommit })

  if (base) {
    const diff = runGit(worktreeDir, [
      'diff', '--name-status', '-z', '--no-renames', '--no-color', '--no-ext-diff', base,
    ])
    if (diff.status === 0) parseNameStatusZ(diff.text, changes)
  }

  const status = runGit(worktreeDir, ['status', '--porcelain', '-z', '-uall'])
  if (status.status === 0) parseStatusZ(status.text, changes)

  const untracked = runGit(worktreeDir, ['ls-files', '--others', '--exclude-standard', '-z'])
  if (untracked.status === 0) {
    for (const p of splitNul(untracked.text)) {
      if (p) changes.set(p, 'modified')
    }
  }

  return [...changes.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([p, statusKind]) => ({ path: p, status: statusKind, deleted: statusKind === 'deleted' }))
}

/**
 * Compare a working-tree file with its base blob using git's clean filters, so
 * core.autocrlf does not make an unchanged checkout look like a concurrent edit.
 */
function worktreeFileMatchesBase(repoDir, dest, rel, baseCommit) {
  const base = runGit(repoDir, ['rev-parse', '--verify', `${baseCommit}:${rel}`])
  if (base.status !== 0) return false
  const current = runGit(repoDir, ['hash-object', '--path', rel, dest])
  if (current.status !== 0) {
    const err = new Error(`无法比较主仓库文件（failed to hash ${rel}）：${(current.stderr || '').trim()}`)
    err.code = 'GIT_COMMAND_FAILED'
    throw err
  }
  return current.text.trim() === base.text.trim()
}

/**
 * Three-way merge one changed path without ever staging changes in the real
 * repository. A private index copy lets `git apply --3way --cached` use the
 * repository's current index as its merge base while leaving both the user's
 * staging area and working file untouched until the merge is known to succeed.
 * On failure the caller reports the conflict instead of copying over concurrent
 * work; on success the merged blob is materialized from the private index.
 * @returns {{merged: boolean, reason?: string}}
 */
function mergeConcurrentWorktreeChange({ repoDir, worktreeDir, dest, rel, baseCommit, deleted, result }) {
  const baseFile = runGit(repoDir, ['rev-parse', '--verify', `${baseCommit}:${rel}`])
  if (baseFile.status !== 0) {
    return { merged: false, reason: `baseCommit 中不存在该文件（missing from baseCommit）：${(baseFile.stderr || '').trim()}` }
  }

  const ioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-git-merge-'))
  const patchPath = path.join(ioDir, 'change.patch')
  const privateIndex = path.join(ioDir, 'index')
  const original = safeLstat(dest)
  let originalBytes = null
  try {
    // A symlink/directory is rejected by the caller; keep a complete snapshot
    // as a final safeguard in case materializing a successful merge fails.
    originalBytes = fs.readFileSync(dest)
    const diff = runGit(worktreeDir, [
      'diff', '--binary', '--full-index', '--no-ext-diff', '--no-color',
      '--no-renames', baseCommit, '--', rel,
    ])
    if (diff.status !== 0 || diff.stdout.length === 0) {
      return {
        merged: false,
        reason: `生成 diff 补丁失败（failed to build patch）：${(diff.stderr || diff.text || `exit ${diff.status}`).trim()}`,
      }
    }
    fs.writeFileSync(patchPath, diff.stdout)

    const indexPath = runGit(repoDir, ['rev-parse', '--git-path', 'index'])
    if (indexPath.status !== 0) {
      return { merged: false, reason: `无法定位仓库索引（failed to locate index）：${(indexPath.stderr || '').trim()}` }
    }
    fs.copyFileSync(path.resolve(repoDir, indexPath.text.trim()), privateIndex)

    // --cached normally checks only the index, which still contains the base
    // version. Put the current working-tree blob into the private index first
    // so the three-way merge also sees edits made concurrently in the main repo.
    const current = runGit(repoDir, ['hash-object', '-w', '--path', rel, dest])
    if (current.status !== 0) {
      return { merged: false, reason: `记录主仓库当前内容失败（failed to record current blob）：${(current.stderr || '').trim()}` }
    }
    const mode = original.mode & 0o111 ? '100755' : '100644'
    const indexed = runGit(repoDir, ['update-index', '--add', '--cacheinfo', `${mode},${current.text.trim()},${rel}`], {
      env: { GIT_INDEX_FILE: privateIndex },
    })
    if (indexed.status !== 0) {
      return { merged: false, reason: `更新临时索引失败（failed to update private index）：${(indexed.stderr || '').trim()}` }
    }
    const applied = runGit(repoDir, ['apply', '--3way', '--cached', '--whitespace=nowarn', patchPath], {
      env: { GIT_INDEX_FILE: privateIndex },
    })
    if (applied.status === 0) {
      if (deleted) {
        fs.unlinkSync(dest)
        return { merged: true }
      }
      const merged = runGit(repoDir, ['show', `:${rel}`], {
        env: { GIT_INDEX_FILE: privateIndex },
      })
      if (merged.status !== 0) {
        return {
          merged: false,
          reason: `读取合并结果失败（failed to read merged blob）：${(merged.stderr || '').trim()}`,
        }
      }
      fs.writeFileSync(dest, merged.stdout)
      return { merged: true }
    }

    // Restore both content and executable bits; the real index was never touched.
    fs.writeFileSync(dest, originalBytes)
    if (!IS_WINDOWS) {
      // Executable-bit restore is best effort (e.g. read-only filesystems).
      try { fs.chmodSync(dest, original.mode & 0o777) } catch (err) { noteCleanupFailure('restore original mode', err) }
    }
    return {
      merged: false,
      reason: `git apply --3way 合并失败（three-way apply failed）：${(applied.stderr || applied.text || `exit ${applied.status}`).trim()}`,
    }
  } catch (err) {
    if (originalBytes !== null) {
      try {
        fs.writeFileSync(dest, originalBytes)
        if (!IS_WINDOWS) fs.chmodSync(dest, original.mode & 0o777)
      } catch (err) {
        noteCleanupFailure('restore dest after failed merge', err)
        result.errors.push(`${rel}：恢复原文件失败（failed to restore original file）：${asString(err && err.message || err)}`)
      }
    }
    result.errors.push(`${rel}：三方合并失败（three-way merge failed）：${asString(err && err.message || err)}`)
    return { merged: false, reason: asString(err && err.message || err) }
  } finally {
    try { fs.rmSync(ioDir, { recursive: true, force: true }) } catch (err) { noteCleanupFailure('remove merge io temp dir', err) }
  }
}

/** Copy/delete the in-scope changed files from the worktree into the real repo. */
function applyWorktreeChanges({ repoDir, worktreeDir, allowPaths, changes, baseCommit, result }) {
  const repoRoot = path.resolve(repoDir)
  const wtRoot = path.resolve(worktreeDir)
  const applied = new Set()

  for (const change of changes) {
    const rel = normalizeRelPath(change.path)
    if (!rel) continue
    if (!isSafeRelPath(rel)) {
      result.blockedPaths.push({ path: rel, reason: 'unsafe-path' })
      continue
    }
    if (isGitInternalPath(rel)) {
      result.blockedPaths.push({ path: rel, reason: 'git-internal' })
      continue
    }
    if (!matchesAllowPaths(rel, allowPaths)) {
      result.skippedOutOfScope.push(rel)
      continue
    }

    const src = resolveInsideRoot(wtRoot, rel)
    const dest = resolveInsideRoot(repoRoot, rel)
    if (!src || !dest) {
      result.blockedPaths.push({ path: rel, reason: 'path-escape' })
      continue
    }
    if (!realParentInside(wtRoot, src) || !realParentInside(repoRoot, dest)) {
      result.blockedPaths.push({ path: rel, reason: 'symlink-escape' })
      continue
    }

    let destStat = null
    try {
      destStat = safeLstat(dest)
      if (destStat && (destStat.isSymbolicLink() || destStat.isDirectory())) {
        result.blockedPaths.push({ path: rel, reason: destStat.isDirectory() ? 'dest-is-directory' : 'dest-symlink' })
        continue
      }

      // The main repo changed this path while the isolated task was running.
      // Merge instead of copying; a conflict must leave the main repo untouched.
      if (baseCommit && destStat) {
        let matchesBase = false
        try {
          matchesBase = worktreeFileMatchesBase(repoDir, dest, rel, baseCommit)
        } catch (err) {
          result.errors.push(`${rel}：${asString(err && err.message || err)}`)
          continue
        }
        if (!matchesBase) {
          const merge = mergeConcurrentWorktreeChange({
            repoDir, worktreeDir, dest, rel, baseCommit,
            deleted: change.deleted, result,
          })
          if (merge.merged) {
            result.mergedFiles.push(rel)
            applied.add(rel)
          } else {
            result.mergeConflicts.push({ file: rel, reason: merge.reason })
          }
          continue
        }
      }

      if (change.deleted) {
        if (!destStat) continue
        fs.unlinkSync(dest)
        result.deletedFiles.push(rel)
        applied.add(rel)
        continue
      }

      const srcStat = safeLstat(src)
      if (!srcStat) {
        result.errors.push(`${rel}：worktree 中不存在，已跳过（missing in worktree）`)
        continue
      }
      if (srcStat.isDirectory()) {
        result.blockedPaths.push({ path: rel, reason: 'source-is-directory' })
        continue
      }
      if (srcStat.isSymbolicLink()) {
        result.blockedPaths.push({ path: rel, reason: 'symlink' })
        continue
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.copyFileSync(src, dest)
      if (!IS_WINDOWS) {
        // Mode propagation is best effort; file content was already copied.
        try { fs.chmodSync(dest, srcStat.mode & 0o777) } catch (err) { noteCleanupFailure('apply source mode', err) }
      }
      result.copiedFiles.push(rel)
      applied.add(rel)
    } catch (err) {
      result.errors.push(`${rel}：${asString(err && err.message || err)}`)
    }
  }

  result.syncedFiles = [...applied].sort()
  result.copiedFiles = [...new Set(result.copiedFiles)].sort()
  result.deletedFiles = [...new Set(result.deletedFiles)].sort()
  result.skippedOutOfScope = [...new Set(result.skippedOutOfScope)].sort()
  result.mergedFiles = [...new Set(result.mergedFiles)].sort()
  result.mergeConflicts.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
}

/**
 * Remove the worktree (and its holder dir) as safely as possible.
 * `git worktree remove --force` is always preferred; a raw recursive delete only
 * happens for directories this module created under the OS temp dir, and never
 * when the target IS the repo or contains it.
 * @returns {boolean} true when nothing is left behind
 */
function cleanupWorktree(repoDir, worktreeDir, { branchName, headSha, result }) {
  const wtRoot = path.resolve(worktreeDir)
  const repoRoot = path.resolve(repoDir)

  if (samePath(wtRoot, repoRoot) || isAncestorPath(wtRoot, repoRoot)) {
    result.errors.push('拒绝清理：worktreeDir 是仓库根或其祖先目录（refusing to clean the repository root）')
    return false
  }

  const managed = isManagedWorktreePath(wtRoot)
  if (isRegisteredWorktree(repoRoot, wtRoot)) {
    let removed = runGit(repoRoot, ['worktree', 'remove', '--force', wtRoot])
    if (removed.status !== 0 && fs.existsSync(wtRoot)) {
      removed = runGit(repoRoot, ['worktree', 'remove', '--force', '--force', wtRoot])
    }
    if (removed.status !== 0) {
      const detail = (removed.stderr || removed.text || '').trim()
      if (detail) result.errors.push(`worktree remove：${detail}`)
    }
  }

  // Leftovers of a managed temp dir (or a managed dir that was never registered).
  if (fs.existsSync(wtRoot) && managed) {
    try { fs.rmSync(wtRoot, { recursive: true, force: true }) } catch (err) {
      result.errors.push(`清理 worktree 目录失败（failed to remove worktree dir）：${asString(err && err.message || err)}`)
    }
  }

  runGit(repoRoot, ['worktree', 'prune'])

  const holder = path.dirname(wtRoot)
  if (managed && path.basename(holder).startsWith(WORKTREE_PREFIX)) {
    // The holder is a managed temp dir; a failed rm leaves only an inert directory.
    try { fs.rmSync(holder, { recursive: true, force: true }) } catch (err) { noteCleanupFailure('remove worktree holder', err) }
  }

  // Optional branch cleanup. We create detached worktrees, so normally there is
  // nothing to delete; when a caller does pass a throwaway branch we only remove
  // it after proving it is unreferenced elsewhere and points at the synced commit.
  cleanupTaskBranch(repoRoot, branchName, headSha, result)

  return !fs.existsSync(wtRoot) && !isRegisteredWorktree(repoRoot, wtRoot)
}

/** Branch names that must never be auto-deleted, even when their tip matches. */
const PROTECTED_BRANCHES = new Set(['main', 'master', 'trunk', 'dev', 'develop', 'release'])

function isBranchCheckedOut(repoDir, branch) {
  const res = runGit(repoDir, ['worktree', 'list', '--porcelain'])
  // Unknown state => treat as in use (safe default).
  if (res.status !== 0) return true
  const wanted = `branch refs/heads/${branch}`
  return res.text.split(/\r?\n/).some((line) => line.trim() === wanted)
}

function cleanupTaskBranch(repoDir, branchName, headSha, result) {
  const branch = asString(branchName).trim()
  if (!branch || branch.startsWith('-')) return
  if (!/^[0-9a-fA-F]{7,40}$/.test(asString(headSha))) return
  if (PROTECTED_BRANCHES.has(branch.toLowerCase())) return

  const tip = runGit(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
  // Only when the branch still points exactly at the commit we synced from.
  if (tip.status !== 0 || tip.text.trim() !== headSha) return

  const current = runGit(repoDir, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (current.status === 0 && current.text.trim() === branch) return
  if (isBranchCheckedOut(repoDir, branch)) return

  result.branchDeleted = runGit(repoDir, ['branch', '-D', branch]).status === 0
}

/**
 * Sync in-scope worktree changes back into the real repo, then destroy the
 * worktree. `syncedFiles` holds every relative path that was actually applied
 * (copies and deletions); out-of-scope paths are only listed, never written.
 *
 * Copies are byte-level: no line-ending or smudge/clean filter is re-applied.
 * That is correct as long as the repo working tree and the worktree checkout
 * share the same git config (they do — a worktree uses the repo's config), so
 * keep `core.autocrlf` and friends consistent if you compare content yourself.
 *
 * `skipSync: true` throws the worktree away WITHOUT copying anything back. It
 * exists for Best-of-N race mode: only the winning branch may write to the real
 * workspace, so every losing branch is cleaned with `skipSync` and can never
 * pollute the main checkout. All file lists stay empty in that case.
 *
 * @param {object} options
 * @param {string} options.repoDir
 * @param {string} options.worktreeDir
 * @param {string[]} [options.allowPaths] empty/absent = no restriction
 * @param {string} [options.branchName] optional branch to clean up
 * @param {string} [options.baseCommit] creation commit; read from the marker when omitted
 * @param {boolean} [options.skipSync] skip collect+apply (discard changes), cleanup only
 * @returns {{
 *   repoDir: string, worktreeDir: string,
 *   syncedFiles: string[], copiedFiles: string[], deletedFiles: string[],
 *   mergedFiles: string[], mergeConflicts: Array<{file: string, reason: string}>,
 *   skippedOutOfScope: string[],
 *   blockedPaths: Array<{path: string, reason: string}>,
 *   errors: string[], branchDeleted: boolean, cleaned: boolean,
 * }}
 */
export function syncAndCleanupWorktree({ repoDir, worktreeDir, allowPaths, branchName, baseCommit, skipSync = false } = {}) {
  const repo = resolveExistingDir(repoDir, 'repoDir')
  const wt = resolveExistingDir(worktreeDir, 'worktreeDir')

  if (samePath(repo, wt)) {
    throw makeArgError(`worktreeDir 不能等于 repoDir（worktreeDir must differ from repoDir）：${repo}`)
  }
  if (isAncestorPath(wt, repo)) {
    throw makeArgError(`worktreeDir 不能是 repoDir 的祖先目录（worktreeDir must not contain repoDir）：${wt}`)
  }

  const result = {
    repoDir: repo,
    worktreeDir: wt,
    syncedFiles: [],
    copiedFiles: [],
    deletedFiles: [],
    mergedFiles: [],
    mergeConflicts: [],
    skippedOutOfScope: [],
    blockedPaths: [],
    errors: [],
    branchDeleted: false,
    cleaned: false,
  }

  let headSha = ''
  try {
    const headRes = runGit(wt, ['rev-parse', '--verify', 'HEAD'])
    if (headRes.status === 0) headSha = headRes.text.trim()

    // Discard mode (race loser): never read or touch the main workspace.
    if (!skipSync) {
      const changes = collectWorktreeChanges({ worktreeDir: wt, baseCommit })
      const resolvedBaseCommit = resolveBaseCommit({ worktreeDir: wt, baseCommit })
      applyWorktreeChanges({
        repoDir: repo, worktreeDir: wt, allowPaths, changes,
        baseCommit: resolvedBaseCommit, result,
      })
    }
  } catch (err) {
    result.errors.push(asString(err && err.message || err))
  } finally {
    try {
      // In discard mode the worktree tip holds work nobody asked to keep, so the optional
      // throwaway-branch cleanup is disabled too (an empty `headSha` makes it a no-op).
      result.cleaned = cleanupWorktree(repo, wt, { branchName, headSha: skipSync ? '' : headSha, result })
    } catch (err) {
      result.errors.push(asString(err && err.message || err))
      result.cleaned = false
    }
  }

  return result
}
