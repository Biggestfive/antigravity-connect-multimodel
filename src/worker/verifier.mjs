// Host-side verification and bounded automatic repair for worker jobs.
// This module deliberately depends only on Node built-ins so it can run in
// server.mjs, outside the worker's restricted sandbox.

import { spawn } from 'node:child_process'
import path from 'node:path'

const DEFAULT_TIMEOUT_MS = 120_000
const KILL_ESCALATION_MS = 1_000

function positiveInteger(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return Math.min(2147483647, Math.max(1, Math.floor(number)))
}

/**
 * Accept a command string, an array of strings, or an array of command objects.
 * Empty/blank commands are ignored. Defaults are filled in by the runner.
 *
 * @param {string|Array<string|{cmd: string, timeoutMs?: number, cwd?: string, continueOnError?: boolean}>} verifyCmd
 * @returns {Array<{cmd: string, timeoutMs: number|undefined, cwd: string|undefined, continueOnError: boolean}>}
 */
export function normalizeVerifyCommands(verifyCmd) {
  const entries = Array.isArray(verifyCmd) ? verifyCmd : [verifyCmd]
  const commands = []

  for (const entry of entries) {
    const item = typeof entry === 'string' ? { cmd: entry } : entry
    if (!item || typeof item.cmd !== 'string') continue
    const cmd = item.cmd.trim()
    if (!cmd) continue

    const rawTimeout = Number(item.timeoutMs)
    commands.push({
      cmd,
      timeoutMs: Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.floor(rawTimeout)
        : undefined,
      cwd: typeof item.cwd === 'string' && item.cwd.trim() ? item.cwd : undefined,
      continueOnError: item.continueOnError === true,
    })
  }

  return commands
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

function terminateProcessTree(child) {
  if (!child || !child.pid) return

  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.on('error', () => {
        try { child.kill('SIGKILL') } catch {}
      })
      return
    } catch {}
  }

  // POSIX: the child is spawned in its own process group (PGID === child.pid),
  // so signal the whole group to kill the shell and any grandchildren that
  // would otherwise keep stdout/stderr pipes open.
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    try { child.kill('SIGTERM') } catch {}
  }
  // A command may ignore SIGTERM. Escalate without keeping the event loop alive
  // indefinitely if the shell never emits close/error.
  const escalation = setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      try { child.kill('SIGKILL') } catch {}
    }
  }, KILL_ESCALATION_MS)
  escalation.unref?.()
  return escalation
}

function runOne(command, workDir, defaultTimeoutMs, env, maxOutputChars) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const limit = outputLimit(maxOutputChars)
    const timeoutMs = positiveInteger(command.timeoutMs, defaultTimeoutMs)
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
      })
    }

    let child
    try {
      const baseDir = workDir || process.cwd()
      const cwd = command.cwd ? path.resolve(baseDir, command.cwd) : baseDir
      child = spawn(command.cmd, {
        cwd,
        shell: true,
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: env ?? process.env,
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
 */
export async function runHostVerification({
  workDir,
  verifyCmd,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  env,
  maxOutputChars = 4000,
} = {}) {
  const commands = normalizeVerifyCommands(verifyCmd)
  const defaultTimeoutMs = positiveInteger(timeoutMs, DEFAULT_TIMEOUT_MS)
  const results = []
  let passed = 0
  let failed = 0
  let totalDurationMs = 0

  for (const command of commands) {
    const result = await runOne(command, workDir, defaultTimeoutMs, env, maxOutputChars)
    results.push(result)
    totalDurationMs += result.durationMs
    if (result.ok) passed += 1
    else failed += 1

    if (!result.ok && !command.continueOnError) break
  }

  return {
    ok: failed === 0,
    totalDurationMs,
    passed,
    failed,
    commands: results,
  }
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

/**
 * Verify a worker result and optionally resume the same worker session for a
 * bounded number of repair rounds. The latest worker report is returned.
 */
export async function runVerifyAndAutoFix({
  workDir,
  verifyCmd,
  verifyTimeoutMs = DEFAULT_TIMEOUT_MS,
  autoFixRounds = 0,
  initialReport,
  resumeWorker,
  env,
} = {}) {
  let report = initialReport
  let verification = await runHostVerification({
    workDir,
    verifyCmd,
    timeoutMs: verifyTimeoutMs,
    env,
  })
  const fixHistory = []

  if (verification.ok) {
    return { report, verification, fixRounds: 0, fixHistory }
  }

  const requestedRounds = Number(autoFixRounds)
  const maxRounds = Number.isNaN(requestedRounds)
    ? 0
    : Math.min(3, Math.max(0, Math.floor(requestedRounds)))
  const sessionId = initialReport?.sessionId
  if (maxRounds === 0 || !sessionId || typeof resumeWorker !== 'function') {
    return { report, verification, fixRounds: 0, fixHistory }
  }

  let fixRounds = 0
  for (let round = 1; round <= maxRounds && !verification.ok; round += 1) {
    const task = buildAutoFixPrompt(verification, round, maxRounds)
    const resumedReport = await resumeWorker({ sessionId, task })
    fixRounds = round
    verification = await runHostVerification({
      workDir,
      verifyCmd,
      timeoutMs: verifyTimeoutMs,
      env,
    })
    fixHistory.push({ round, task, report: resumedReport, verification })
    if (resumedReport && typeof resumedReport === 'object') {
      report = { ...report, ...resumedReport }
    }
  }

  return { report, verification, fixRounds, fixHistory }
}
