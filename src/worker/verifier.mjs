// Host-side verification and bounded automatic repair for worker jobs.
// This module deliberately depends only on Node built-ins so it can run in
// server.mjs, outside the worker's restricted sandbox.
//
// Security boundary (all of it enforced before a child process is spawned):
//
//   1. `cwd` containment — `cwd` is resolved against `workDir` and must stay
//      inside it (`workDir` itself included). A `../` escape is rejected with
//      `error: 'cwd_outside_workdir'` instead of running the command outside the
//      workspace.
//   2. Credential-free env — verify commands inherit `sanitizeVerifyEnv()`, which
//      strips `*_KEY|*_TOKEN|*_SECRET|*_COOKIE|*_PASSWORD|*_AUTH|*_CREDENTIAL|
//      *_PAT|API_KEY|ACCESS_TOKEN|AUTH_TOKEN` by default while always keeping the
//      base variables a process needs to start (PATH/PATHEXT/SystemRoot/...).
//      `preserveEnv` re-admits explicit keys.
//   3. No shell unless asked — `{ argv: [...] }` / `{ cmd: [...] }` runs with
//      `shell: false`, so no metacharacter or quoting surprises. A plain string
//      `cmd` keeps the historic `shell: true` behaviour; every result reports
//      `shellUsed` so the report shows which mode ran.

import { spawn } from 'node:child_process'
import path from 'node:path'

const DEFAULT_TIMEOUT_MS = 120_000
const KILL_ESCALATION_MS = 1_000

/** Result error code: the parsed `cwd` escaped `workDir`; nothing was executed. */
export const VERIFY_ERROR_CWD_OUTSIDE = 'cwd_outside_workdir'

/** Attempt-budget kind consumed by auto-fix (shared with timeout-resume). */
export const AUTO_FIX_ATTEMPT_KIND = 'auto_fix'

/**
 * Credential-shaped environment variable names. Anchored at the end on purpose:
 * `SOME_KEY`, `GITHUB_TOKEN`, `MY_SECRET`, `API_KEY`, `ACCESS_TOKEN` are
 * stripped, while `KEYBOARD` / `PATHS` are not.
 */
export const SENSITIVE_ENV_PATTERN = /(_KEY|_TOKEN|_SECRET|_COOKIE|_PASSWORD|_AUTH|_CREDENTIAL|_PAT|^API_KEY|^ACCESS_TOKEN|^AUTH_TOKEN)$/i

/**
 * Environment variables that are always kept: without most of them a child
 * process cannot even locate its own binary or its system DLLs (Windows).
 */
const BASE_VERIFY_ENV_KEYS = new Set([
  // Common / POSIX.
  'path', 'home', 'shell', 'lang', 'language', 'lc_all', 'lc_ctype', 'tz', 'term', 'pwd',
  'user', 'logname', 'tmpdir',
  // Windows: mandatory for process creation + temp dirs.
  'pathext', 'systemroot', 'systemdrive', 'windir', 'comspec', 'temp', 'tmp', 'userprofile',
  'homedrive', 'homepath', 'username', 'userdomain', 'appdata', 'localappdata', 'programdata',
  'allusersprofile', 'public', 'programfiles', 'programfiles(x86)', 'programw6432',
  'commonprogramfiles', 'number_of_processors', 'processor_architecture', 'processor_identifier',
  'processor_level', 'processor_revision',
  // Node runtime knobs a verify command may legitimately need.
  'node_env', 'node_path',
])

function positiveInteger(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return Math.min(2147483647, Math.max(1, Math.floor(number)))
}

function outputLimit(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return 4000
  return Math.floor(number)
}

function appendTail(current, chunk, limit) {
  if (limit === 0) return ''
  const text = current + chunk
  return text.length > limit ? text.slice(-limit) : text
}

/**
 * `true` when `child` is `parent` or lives below it (lexical check on resolved
 * paths, so `../` can never pass; `path.relative` is case-insensitive on Windows).
 *
 * @param {string} parent resolved absolute directory
 * @param {string} child resolved absolute path
 * @returns {boolean}
 */
export function isPathInside(parent, child) {
  if (typeof parent !== 'string' || typeof child !== 'string') return false
  const relative = path.relative(parent, child)
  if (relative === '') return true
  if (path.isAbsolute(relative)) return false
  return relative !== '..' && !relative.startsWith(`..${path.sep}`)
}

function normalizePreserveList(preserveEnv) {
  const keys = new Set()
  if (!preserveEnv) return keys
  let list
  if (Array.isArray(preserveEnv)) list = preserveEnv
  else if (typeof preserveEnv === 'string') list = [preserveEnv]
  else if (typeof preserveEnv === 'object') list = Object.keys(preserveEnv).filter((key) => preserveEnv[key])
  else list = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed) keys.add(trimmed.toLowerCase())
  }
  return keys
}

/**
 * Build the environment handed to a verify command.
 *
 * Default policy: keep every variable of `baseEnv` that does not look like a
 * credential, always keep {@link BASE_VERIFY_ENV_KEYS}, and always keep the keys
 * named in `preserveEnv` (an explicit re-admission wins over the strip filter).
 * Pass `options.allowlistOnly` to keep nothing but the base keys plus
 * `preserveEnv`.
 *
 * @param {Record<string, unknown>} [baseEnv=process.env] source environment
 * @param {string|string[]|Record<string, unknown>} [preserveEnv] extra keys to pass through
 * @param {{allowlistOnly?: boolean}} [options]
 * @returns {Record<string, string>} a fresh env object (never mutates the input)
 */
export function sanitizeVerifyEnv(baseEnv, preserveEnv, options = {}) {
  const source = baseEnv && typeof baseEnv === 'object' && !Array.isArray(baseEnv)
    ? baseEnv
    : (process.env || {})
  const opts = options && typeof options === 'object' ? options : {}
  const allowlistOnly = opts.allowlistOnly === true
  const preserved = normalizePreserveList(preserveEnv)
  const result = {}

  for (const key of Object.keys(source)) {
    if (!key) continue
    const lower = key.toLowerCase()
    const isPreserved = preserved.has(lower)
    const isBase = BASE_VERIFY_ENV_KEYS.has(lower)
    if (allowlistOnly && !isBase && !isPreserved) continue
    if (!isPreserved && SENSITIVE_ENV_PATTERN.test(key)) continue
    const value = source[key]
    if (value === undefined || value === null) continue
    result[key] = typeof value === 'string' ? value : String(value)
  }

  return result
}

/** Coerce `{argv}` / `{cmd: [...]}` into `string[]`, or `null` when unusable. */
function normalizeArgv(item) {
  const raw = Array.isArray(item.argv) ? item.argv : (Array.isArray(item.cmd) ? item.cmd : null)
  if (!raw || raw.length === 0) return null
  const first = raw[0] === undefined || raw[0] === null ? '' : String(raw[0]).trim()
  if (!first) return null
  const argv = [first]
  for (let index = 1; index < raw.length; index += 1) {
    const value = raw[index]
    argv.push(value === undefined || value === null ? '' : String(value))
  }
  return argv
}

/** Human-readable display string for a parameterized command (report/prompt only). */
function formatArgv(argv) {
  return argv
    .map((part) => (/[\s"']/.test(part) ? JSON.stringify(part) : part))
    .join(' ')
}

/**
 * Accept a command string, an array of strings, or an array of command objects.
 * Empty/blank commands are ignored. Defaults are filled in by the runner.
 *
 * Parameterized form: `{ argv: ['node', '-e', '...'] }` (or `{ cmd: [...] }`)
 * keeps the argument vector intact and is executed with `shell: false`.
 *
 * @param {string|Array<string|{cmd?: string|string[], argv?: string[], timeoutMs?: number, cwd?: string, continueOnError?: boolean}>} verifyCmd
 * @returns {Array<{cmd: string, timeoutMs: number|undefined, cwd: string|undefined, continueOnError: boolean, argv?: string[]}>}
 */
export function normalizeVerifyCommands(verifyCmd) {
  const entries = Array.isArray(verifyCmd) ? verifyCmd : [verifyCmd]
  const commands = []

  for (const entry of entries) {
    const item = typeof entry === 'string' ? { cmd: entry } : entry
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue

    const argv = normalizeArgv(item)
    const literal = typeof item.cmd === 'string' ? item.cmd.trim() : ''
    if (!argv && !literal) continue

    const rawTimeout = Number(item.timeoutMs)
    const command = {
      cmd: literal || formatArgv(argv),
      timeoutMs: Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.floor(rawTimeout)
        : undefined,
      cwd: typeof item.cwd === 'string' && item.cwd.trim() ? item.cwd : undefined,
      continueOnError: item.continueOnError === true,
    }
    // Only parameterized commands carry `argv`, so the historical normalized
    // shape of a plain string command is untouched.
    if (argv) command.argv = argv
    commands.push(command)
  }

  return commands
}

/**
 * Kill a child process without ever throwing: the process may already be gone.
 *
 * @param {import('node:child_process').ChildProcess} child
 * @param {NodeJS.Signals} signal
 */
function killQuietly(child, signal) {
  if (!child || typeof child.kill !== 'function') return
  try {
    child.kill(signal)
  } catch {
    // 进程已退出或句柄已释放：这是终止容错路径，忽略即可。
  }
}

/**
 * Signal the child's process group. Returns `false` when the group no longer
 * exists so the caller can fall back to a single-process kill.
 */
function signalProcessGroup(pid, signal) {
  try {
    process.kill(-pid, signal)
    return true
  } catch {
    // 进程组已消失（子进程先行退出，或平台无进程组语义）：交给调用方回退。
    return false
  }
}

function terminateProcessTree(child) {
  if (!child || !child.pid) return null

  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.on('error', () => killQuietly(child, 'SIGKILL'))
      return null
    } catch {
      // 连 taskkill 都起不来（沙箱拒绝 spawn）：退回直接终止子进程。
      killQuietly(child, 'SIGKILL')
      return null
    }
  }

  // POSIX: the child is spawned in its own process group (PGID === child.pid),
  // so signal the whole group to kill the shell and any grandchildren that
  // would otherwise keep stdout/stderr pipes open.
  if (!signalProcessGroup(child.pid, 'SIGTERM')) killQuietly(child, 'SIGTERM')
  // A command may ignore SIGTERM. Escalate without keeping the event loop alive
  // indefinitely if the shell never emits close/error.
  const escalation = setTimeout(() => {
    if (!signalProcessGroup(child.pid, 'SIGKILL')) killQuietly(child, 'SIGKILL')
  }, KILL_ESCALATION_MS)
  escalation.unref?.()
  return escalation
}

function runOne(command, workDir, defaultTimeoutMs, env, maxOutputChars) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const limit = outputLimit(maxOutputChars)
    const timeoutMs = positiveInteger(command.timeoutMs, defaultTimeoutMs)
    const argv = Array.isArray(command.argv) && command.argv.length > 0 ? command.argv : null
    const shellUsed = argv === null
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let timeout = null
    let escalation = null

    const finish = (exitCode, error) => {
      if (settled) return
      settled = true
      if (timeout) clearTimeout(timeout)
      if (escalation) clearTimeout(escalation)
      if (error) {
        stderr = appendTail(stderr, `${stderr ? '\n' : ''}${error.message || String(error)}`, limit)
      }
      resolve({
        cmd: command.cmd,
        ok: !timedOut && !error && exitCode === 0,
        exitCode: typeof exitCode === 'number' ? exitCode : null,
        timedOut,
        durationMs: Math.max(0, Date.now() - startedAt),
        stdoutTail: stdout,
        stderrTail: stderr,
        shellUsed,
      })
    }

    // --- security boundary 1: cwd must stay inside workDir ----------------
    let baseDir
    let cwd
    try {
      baseDir = path.resolve(workDir || process.cwd())
      cwd = command.cwd ? path.resolve(baseDir, command.cwd) : baseDir
    } catch (error) {
      finish(null, error)
      return
    }
    if (!isPathInside(baseDir, cwd)) {
      settled = true
      resolve({
        cmd: command.cmd,
        ok: false,
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        stdoutTail: '',
        stderrTail: `拒绝执行：cwd（${cwd}）不在 workDir（${baseDir}）内，疑似路径穿越（cwd escapes workDir）`,
        shellUsed,
        cwd,
        error: VERIFY_ERROR_CWD_OUTSIDE,
      })
      return
    }

    let child
    try {
      child = argv
        ? spawn(argv[0], argv.slice(1), {
          cwd,
          shell: false,
          windowsHide: true,
          detached: process.platform !== 'win32',
          env,
        })
        : spawn(command.cmd, {
          cwd,
          shell: true,
          windowsHide: true,
          detached: process.platform !== 'win32',
          env,
        })
    } catch (error) {
      finish(null, error)
      return
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      stdout = appendTail(stdout, chunk, limit)
    })
    child.stderr?.on('data', (chunk) => {
      stderr = appendTail(stderr, chunk, limit)
    })
    child.on('error', (error) => finish(null, error))
    child.on('close', (code) => finish(code))

    timeout = setTimeout(() => {
      timedOut = true
      escalation = terminateProcessTree(child)
    }, timeoutMs)
  })
}

/**
 * Run verification commands sequentially in the host process. Execution stops
 * at the first failure unless that command explicitly allows continuation.
 *
 * @param {object} [options]
 * @param {string} [options.workDir] workspace root; also the containment root for `cwd`
 * @param {unknown} [options.verifyCmd] string / array / `{cmd|argv}[]`
 * @param {number} [options.timeoutMs] default per-command timeout
 * @param {Record<string, unknown>} [options.env] base env (default `process.env`)
 * @param {string|string[]|Record<string, unknown>} [options.preserveEnv] sensitive keys to pass through anyway
 * @param {boolean} [options.sanitizeEnv=true] set `false` to hand `env` over verbatim
 * @param {number} [options.maxOutputChars=4000] stdout/stderr tail limit per command
 */
export async function runHostVerification({
  workDir,
  verifyCmd,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  env,
  preserveEnv,
  sanitizeEnv = true,
  maxOutputChars = 4000,
} = {}) {
  const commands = normalizeVerifyCommands(verifyCmd)
  const defaultTimeoutMs = positiveInteger(timeoutMs, DEFAULT_TIMEOUT_MS)
  const baseEnv = env && typeof env === 'object' && !Array.isArray(env) ? env : (process.env || {})
  const effectiveEnv = sanitizeEnv === false ? baseEnv : sanitizeVerifyEnv(baseEnv, preserveEnv)
  const results = []
  let passed = 0
  let failed = 0
  let totalDurationMs = 0
  /** First non-execution refusal (e.g. cwd escape), surfaced on the summary. */
  let refusal = null

  for (const command of commands) {
    const result = await runOne(command, workDir, defaultTimeoutMs, effectiveEnv, maxOutputChars)
    results.push(result)
    totalDurationMs += result.durationMs
    if (result.ok) {
      passed += 1
    } else {
      failed += 1
      if (result.error && !refusal) refusal = result.error
    }

    if (!result.ok && !command.continueOnError) break
  }

  const summary = {
    ok: failed === 0,
    totalDurationMs,
    passed,
    failed,
    commands: results,
  }
  if (refusal) summary.error = refusal
  return summary
}

/** Build a focused Chinese repair prompt from the latest failed verification. */
export function buildAutoFixPrompt(verification, round, maxRounds) {
  const failed = Array.isArray(verification?.commands)
    ? verification.commands.filter((command) => !command.ok)
    : []
  const lines = [
    `第 ${round}/${maxRounds} 轮自动返工：宿主侧验证未通过。`,
    '请只修复导致以下测试或验证失败的问题，不要进行无关重构或修改。',
    '',
  ]

  if (failed.length === 0) {
    lines.push('验证失败，但没有可用的失败命令详情。请检查当前改动并重新运行相关验证。')
    return lines.join('\n')
  }

  failed.forEach((command, index) => {
    lines.push(`失败命令 ${index + 1}：${command.cmd}`)
    lines.push(`退出码：${command.exitCode ?? '未知'}${command.timedOut ? '（执行超时）' : ''}`)
    lines.push('stdoutTail：')
    lines.push(command.stdoutTail || '（无）')
    lines.push('stderrTail：')
    lines.push(command.stderrTail || '（无）')
    lines.push('')
  })

  return lines.join('\n').trimEnd()
}

/** Ask the shared attempt budget for one auto-fix attempt (no-op without a budget). */
function consumeAutoFixAttempt(attemptBudget) {
  if (!attemptBudget || typeof attemptBudget.consume !== 'function') {
    return { tracked: false, allowed: true, lease: null }
  }
  const lease = attemptBudget.consume(AUTO_FIX_ATTEMPT_KIND)
  return { tracked: true, allowed: Boolean(lease && lease.allowed === true), lease }
}

/**
 * Verify a worker result and optionally resume the same worker session for a
 * bounded number of repair rounds. The latest worker report is returned.
 *
 * @param {object} [options]
 * @param {string} [options.workDir]
 * @param {unknown} [options.verifyCmd]
 * @param {number} [options.verifyTimeoutMs]
 * @param {number} [options.autoFixRounds] clamped to 0..3
 * @param {object} [options.initialReport]
 * @param {(request: {sessionId: string, task: string}) => Promise<object|undefined>} [options.resumeWorker]
 * @param {Record<string, unknown>} [options.env]
 * @param {string|string[]|Record<string, unknown>} [options.preserveEnv]
 * @param {boolean} [options.sanitizeEnv=true]
 * @param {number} [options.maxOutputChars]
 * @param {{consume: (kind?: string) => {allowed?: boolean}}|null} [options.attemptBudget]
 *   shared budget with timeout-resume; when it runs dry the loop stops and
 *   `budgetExhausted` is `true`
 */
export async function runVerifyAndAutoFix({
  workDir,
  verifyCmd,
  verifyTimeoutMs = DEFAULT_TIMEOUT_MS,
  autoFixRounds = 0,
  initialReport,
  resumeWorker,
  env,
  preserveEnv,
  sanitizeEnv = true,
  maxOutputChars = 4000,
  attemptBudget = null,
} = {}) {
  const verify = () => runHostVerification({
    workDir,
    verifyCmd,
    timeoutMs: verifyTimeoutMs,
    env,
    preserveEnv,
    sanitizeEnv,
    maxOutputChars,
  })

  let report = initialReport
  let verification = await verify()
  const fixHistory = []

  if (verification.ok) {
    return { report, verification, fixRounds: 0, fixHistory, budgetExhausted: false }
  }

  const requestedRounds = Number(autoFixRounds)
  const maxRounds = Number.isNaN(requestedRounds)
    ? 0
    : Math.min(3, Math.max(0, Math.floor(requestedRounds)))
  const sessionId = initialReport?.sessionId
  if (maxRounds === 0 || !sessionId || typeof resumeWorker !== 'function') {
    return { report, verification, fixRounds: 0, fixHistory, budgetExhausted: false }
  }

  let fixRounds = 0
  let budgetExhausted = false
  for (let round = 1; round <= maxRounds && !verification.ok; round += 1) {
    // The shared budget covers timeout-resume + auto-fix together, so a job can
    // never spend 2 hand-offs *and* 3 repair rounds in one dispatch.
    const attempt = consumeAutoFixAttempt(attemptBudget)
    if (!attempt.allowed) {
      budgetExhausted = true
      break
    }

    const task = buildAutoFixPrompt(verification, round, maxRounds)
    const resumedReport = await resumeWorker({ sessionId, task })
    fixRounds = round
    verification = await verify()
    fixHistory.push({ round, task, report: resumedReport, verification })
    if (resumedReport && typeof resumedReport === 'object') {
      report = { ...report, ...resumedReport }
    }
  }

  return { report, verification, fixRounds, fixHistory, budgetExhausted }
}
