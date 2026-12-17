// Lightweight in-memory + on-disk job store for worker dispatch jobs.
// Zero external dependencies: only Node built-ins are used.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

// Best-effort failures (process kill, persistence, cleanup, observer callbacks)
// must never break job execution, but they should not disappear silently. Keep a
// bounded, inspectable trail so a caller can explain why a file was not pruned
// or why a status-file removal failed.
const BEST_EFFORT_ERROR_LIMIT = 50
const bestEffortErrors = []
function noteBestEffortError(scope, err) {
  bestEffortErrors.push({
    scope,
    code: (err && err.code) || 'BEST_EFFORT_FAILED',
    message: String((err && err.message) || err),
    at: new Date().toISOString(),
  })
  if (bestEffortErrors.length > BEST_EFFORT_ERROR_LIMIT) bestEffortErrors.shift()
}
/** @returns {Array<{scope: string, code: string, message: string, at: string}>} recent best-effort failures */
export function getBestEffortErrors() {
  return bestEffortErrors.slice()
}

/**
 * Generate a compact, collision-resistant job id.
 * @returns {string}
 */
export function newJobId() {
  return `job-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
}

/**
 * Build a short human-readable summary of a worker task input.
 * @param {object} [input]
 * @returns {string}
 */
export function summarizeTask(input) {
  const raw = String((input && (input.task || input.taskFile)) || '').replace(/\s+/g, ' ').trim()
  return raw.length > 160 ? raw.slice(0, 160) + '…' : raw
}

/** Best-effort process tree kill used when no external killer is supplied. */
function defaultKillProcessTree(child) {
  if (!child || !child.pid) return
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' })
      return
    } catch (err) {
      // taskkill may be unavailable / denied; fall through to child.kill().
      noteBestEffortError('taskkill', err)
    }
  }
  try { child.kill() } catch (err) { noteBestEffortError('child.kill', err) }
}

/** Check whether a PID is still alive. */
function isPidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (err) {
    // EPERM means the process exists but belongs to another user / elevated context.
    return !!(err && err.code === 'EPERM')
  }
}

/**
 * Create a job store with in-memory tracking and delayed on-disk persistence.
 * @param {object} options
 * @param {string} options.dataDir Base data directory; job files live in `<dataDir>/jobs`.
 * @param {number} [options.maxRecentJobs=10]
 * @param {number} [options.maxJobResults=50]
 * @param {number} [options.maxPersistedFiles=50]
 */
export function createJobStore({
  dataDir,
  maxRecentJobs = 10,
  maxJobResults = 50,
  maxPersistedFiles = 50,
} = {}) {
  const ACTIVE_JOBS = new Map()
  const RECENT_JOBS = []
  const JOB_RESULTS = new Map()
  const JOB_WAITERS = new Map()

  const limitRecent = Math.max(1, Math.floor(Number(maxRecentJobs) || 10))
  const limitResults = Math.max(1, Math.floor(Number(maxJobResults) || 50))
  const limitPersisted = Math.max(0, Math.floor(
    Number.isFinite(Number(maxPersistedFiles)) ? Number(maxPersistedFiles) : 50,
  ))

  const jobsDir = dataDir ? path.join(String(dataDir), 'jobs') : null
  let jobsDirReady = false

  function ensureJobsDir() {
    if (!jobsDir) return false
    if (jobsDirReady) return true
    try {
      fs.mkdirSync(jobsDir, { recursive: true })
      jobsDirReady = true
      return true
    } catch {
      return false
    }
  }

  function jobFileName(jobId) {
    const safe = String(jobId || '').trim().replace(/[^A-Za-z0-9._-]/g, '_')
    return safe ? `${safe}.json` : ''
  }

  /**
   * Public (UI-safe) snapshot of a job record.
   * @param {object} job
   * @returns {object|null}
   */
  function publicJob(job) {
    if (!job) return null
    const startedMs = typeof job.startedAtMs === 'number'
      ? job.startedAtMs
      : (Date.parse(job.startedAt) || Date.now())
    let endMs = Date.now()
    if (typeof job.finishedAtMs === 'number') endMs = job.finishedAtMs
    else if (job.finishedAt && !Number.isNaN(Date.parse(job.finishedAt))) endMs = Date.parse(job.finishedAt)
    const kind = job.kind || 'single'
    const out = {
      jobId: job.jobId,
      kind,
      role: job.role || null,
      route: job.route || null,
      model: job.model || null,
      workDir: job.workDir || null,
      taskSummary: job.taskSummary || '',
      startedAt: job.startedAt || (typeof job.startedAtMs === 'number' ? new Date(job.startedAtMs).toISOString() : null),
      finishedAt: job.finishedAt || null,
      durationMs: Math.max(0, endMs - startedMs),
      status: job.status || 'running',
      toolCalls: typeof job.toolCalls === 'number' ? job.toolCalls : 0,
      lastEvent: job.lastEvent || '',
      sessionId: job.sessionId || null,
      hasResult: JOB_RESULTS.has(job.jobId) || job.hasResult === true,
      fallbackUsed: !!job.fallbackUsed,
    }
    // v1.9 badge fields are only surfaced when present, so older jobs / runs that never set them
    // look exactly as they did before. The panel's badgesHtml() reads these straight from the job.
    for (const key of [
      'stageIndex', 'stageTotal', 'currentStageId', 'currentStageName',
      'killReason', 'killClass', 'stallDetected', 'budgetExceeded',
      'partialWorkRecovered', 'watchdog', 'verification', 'fixRounds',
      'resumeRounds',
    ]) {
      if (job[key] !== undefined && job[key] !== null) out[key] = job[key]
    }
    if (kind === 'parallel') {
      out.progress = job.progress || null
      out.subJobIds = Array.isArray(job.subJobIds) ? [...job.subJobIds] : undefined
    }
    return out
  }

  /**
   * Copy v1.9 badge fields from a final worker report onto the live job, so both the in-flight
   * snapshot (multimodel_jobs status) and the finished snapshot (recentDone) can render badges.
   * Only fields actually present on the report are copied; existing job values stay untouched.
   */
  function syncJobBadgesFromReport(job, report) {
    if (!job || !report || typeof report !== 'object') return job
    for (const key of [
      'killReason', 'killClass', 'stallDetected', 'budgetExceeded',
      'partialWorkRecovered', 'watchdog', 'verification', 'fixRounds',
      'resumeRounds',
    ]) {
      if (report[key] !== undefined && report[key] !== null) job[key] = report[key]
    }
    return job
  }

  function registerJob(job) {
    if (!job || !job.jobId) return job
    ACTIVE_JOBS.set(job.jobId, job)
    return job
  }

  function storeJobResult(jobId, report) {
    const key = String(jobId || '').trim()
    if (!key) return
    if (JOB_RESULTS.has(key)) {
      JOB_RESULTS.set(key, report)
      return
    }
    JOB_RESULTS.set(key, report)
    while (JOB_RESULTS.size > limitResults) {
      const oldest = JOB_RESULTS.keys().next().value
      if (oldest === undefined) break
      JOB_RESULTS.delete(oldest)
    }
  }

  function notifyJobWaiters(jobId, payload) {
    const key = String(jobId || '').trim()
    if (!key) return
    const set = JOB_WAITERS.get(key)
    if (!set || !set.size) return
    JOB_WAITERS.delete(key)
    const body = payload && typeof payload === 'object'
      ? payload
      : { done: true, jobId: key, report: JOB_RESULTS.has(key) ? JOB_RESULTS.get(key) : null }
    for (const fn of [...set]) {
      // A misbehaving waiter must not prevent the other waiters from settling.
      try { fn(body) } catch (err) { noteBestEffortError('jobWaiter', err) }
    }
  }

  function waitForJob(jobId, waitMs) {
    const key = String(jobId || '').trim()
    const ms = Math.max(0, Number(waitMs) || 0)
    return new Promise((resolve) => {
      if (!key || !ACTIVE_JOBS.has(key)) {
        resolve({ done: true, jobId: key, report: JOB_RESULTS.has(key) ? JOB_RESULTS.get(key) : null })
        return
      }
      let settled = false
      let timer = null
      const set = JOB_WAITERS.get(key) || new Set()
      JOB_WAITERS.set(key, set)
      const settle = (payload) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        set.delete(settle)
        if (set.size === 0 && JOB_WAITERS.get(key) === set) JOB_WAITERS.delete(key)
        resolve(payload && typeof payload === 'object' ? payload : { done: true, jobId: key })
      }
      set.add(settle)
      timer = setTimeout(() => settle({ done: false, timedOut: true, jobId: key }), ms)
      if (timer && typeof timer.unref === 'function') timer.unref()
    })
  }

  /**
   * Persist a job (and optional final report) atomically to `<dataDir>/jobs/<jobId>.json`.
   * Best effort: filesystem failures never break job execution.
   * @param {object} job
   * @param {object|null} [report]
   * @returns {boolean} true when written
   */
  function persistJob(job, report) {
    if (!job || !job.jobId) return false
    if (!ensureJobsDir()) return false
    const fileName = jobFileName(job.jobId)
    if (!fileName) return false
    const target = path.join(jobsDir, fileName)
    const tmp = path.join(
      jobsDir,
      `.${fileName}.tmp-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
    )
    const payload = {
      job: publicJob(job),
      report: report === undefined ? null : report,
      pid: (job.child && job.child.pid) || null,
      savedAt: new Date().toISOString(),
    }
    try {
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
      fs.renameSync(tmp, target)
    } catch {
      // The temp file may already be gone; keep the original write error as the outcome.
      try { fs.unlinkSync(tmp) } catch (err) { noteBestEffortError('unlinkJobTemp', err) }
      return false
    }
    prunePersistedFiles()
    return true
  }

  function prunePersistedFiles() {
    if (!jobsDir) return
    let entries = []
    try {
      entries = fs.readdirSync(jobsDir).filter((name) => name.endsWith('.json') && !name.startsWith('.'))
    } catch { return }
    if (entries.length <= limitPersisted) return
    const withTime = []
    for (const name of entries) {
      try {
        const st = fs.statSync(path.join(jobsDir, name))
        withTime.push({ name, mtimeMs: st.mtimeMs })
      } catch (err) {
        // A file that vanished mid-prune cannot be dated; skip it.
        noteBestEffortError('statPersistedJob', err)
      }
    }
    withTime.sort((a, b) => a.mtimeMs - b.mtimeMs)
    const excess = withTime.length - limitPersisted
    for (let i = 0; i < excess; i++) {
      try { fs.unlinkSync(path.join(jobsDir, withTime[i].name)) } catch (err) { noteBestEffortError('prunePersistedFile', err) }
    }
  }

  function finishJob(jobId, status, report) {
    const job = ACTIVE_JOBS.get(jobId)
    if (!job) {
      const hasReport = report !== undefined && report !== null
      if (hasReport) storeJobResult(jobId, report)
      notifyJobWaiters(jobId, {
        done: true,
        jobId,
        report: hasReport ? report : (JOB_RESULTS.has(jobId) ? JOB_RESULTS.get(jobId) : null),
      })
      return null
    }
    ACTIVE_JOBS.delete(jobId)
    if (report !== undefined && report !== null) syncJobBadgesFromReport(job, report)
    if (job.status !== 'cancelled') job.status = status || 'done'
    job.finishedAtMs = Date.now()
    job.finishedAt = new Date(job.finishedAtMs).toISOString()
    if (job.status === 'running') job.status = status || 'done'
    const finalReport = report !== undefined && report !== null
      ? report
      : (JOB_RESULTS.has(jobId) ? JOB_RESULTS.get(jobId) : null)
    if (report !== undefined && report !== null) storeJobResult(jobId, report)
    const snapshot = publicJob(job)
    RECENT_JOBS.unshift(snapshot)
    if (RECENT_JOBS.length > limitRecent) RECENT_JOBS.length = limitRecent
    if (job.statusFile) {
      // The live status file is a cache; failing to remove it does not change the job result.
      try { fs.unlinkSync(job.statusFile) } catch (err) { noteBestEffortError('unlinkStatusFile', err) }
    }
    // Best-effort persistence of the finished snapshot alongside its report.
    persistJob(job, finalReport)
    notifyJobWaiters(jobId, {
      done: true,
      jobId,
      report: finalReport,
      job: snapshot,
    })
    return snapshot
  }

  function readJobStatusFile(job) {
    if (!job || !job.statusFile) return false
    let parsed = null
    try {
      const raw = fs.readFileSync(job.statusFile, 'utf8').replace(/^\uFEFF/, '')
      parsed = JSON.parse(raw)
    } catch { return false }
    if (!parsed || typeof parsed !== 'object') return false
    if (typeof parsed.toolCalls === 'number') job.toolCalls = parsed.toolCalls
    if (typeof parsed.lastEvent === 'string' && parsed.lastEvent) job.lastEvent = parsed.lastEvent
    if (typeof parsed.sessionId === 'string' && parsed.sessionId) job.sessionId = parsed.sessionId
    return true
  }

  function jobsSnapshot() {
    return {
      active: [...ACTIVE_JOBS.values()].map(publicJob),
      recentDone: RECENT_JOBS.map((j) => ({ ...j })),
    }
  }

  function getJobPublicById(jobId) {
    const key = String(jobId || '').trim()
    if (!key) return null
    const active = ACTIVE_JOBS.get(key)
    if (active) return { job: publicJob(active), done: false }
    const recent = RECENT_JOBS.find((j) => j && j.jobId === key)
    if (recent) {
      return { job: { ...recent, hasResult: JOB_RESULTS.has(key) || !!recent.hasResult }, done: true }
    }
    if (JOB_RESULTS.has(key)) {
      const report = JOB_RESULTS.get(key)
      return {
        job: {
          jobId: key,
          kind: 'single',
          role: null,
          route: (report && report.route) || null,
          model: (report && report.model) || null,
          workDir: null,
          taskSummary: '',
          startedAt: null,
          finishedAt: null,
          durationMs: typeof (report && report.durationMs) === 'number' ? report.durationMs : null,
          status: (report && report.ok === false) ? 'failed' : 'done',
          toolCalls: (report && report.toolCalls) || 0,
          lastEvent: '',
          sessionId: (report && report.sessionId) || null,
          hasResult: true,
          fallbackUsed: !!(report && report.fallbackUsed),
        },
        done: true,
      }
    }
    return null
  }

  /**
   * Cancel an active job, killing its process tree (or parallel sub-jobs).
   * @param {string} jobId
   * @param {(child: any) => void} [killProcessTree]
   */
  function cancelJob(jobId, killProcessTree) {
    const killer = typeof killProcessTree === 'function' ? killProcessTree : defaultKillProcessTree
    const key = String(jobId || '').trim()
    if (!key) return { ok: false, error: 'jobId is required for action=cancel' }
    const job = ACTIVE_JOBS.get(key)
    if (!job) {
      const done = RECENT_JOBS.find((j) => j && j.jobId === key)
      if (done) return { ok: false, error: `job already finished (status: ${done.status})`, job: { ...done } }
      return { ok: false, error: `job not found: ${key}` }
    }
    if (job.status !== 'running') {
      return { ok: false, error: `job is not running (status: ${job.status})`, job: publicJob(job) }
    }
    if (job.kind === 'parallel') {
      job.cancelled = true
      job.status = 'cancelled'
      job.lastEvent = '已请求中止并行批次'
      if (Array.isArray(job.subJobIds)) {
        for (const subId of job.subJobIds) {
          const sub = ACTIVE_JOBS.get(subId)
          if (sub && sub.status === 'running') {
            try { cancelJob(subId, killProcessTree) } catch (err) { noteBestEffortError('cancelSubJob', err) }
          }
        }
      }
      return { ok: true, jobId: key, status: 'cancelled', job: publicJob(job) }
    }
    job.cancelled = true
    job.status = 'cancelled'
    job.lastEvent = '已请求中止任务'
    try { killer(job.child) } catch (err) { noteBestEffortError('killProcessTree', err) }
    return { ok: true, jobId: key, status: 'cancelled', job: publicJob(job) }
  }

  /**
   * Restore persisted jobs from disk, newest first by `savedAt`.
   * - Finished jobs (or jobs with a report) return to recentJobs / jobResults.
   * - Jobs still marked `running` are probed by PID: dead => `interrupted` (written back),
   *   alive => kept as a readable `detached` record.
   */
  function restoreFromDisk() {
    if (!jobsDir || !fs.existsSync(jobsDir)) return { restored: 0 }
    let files = []
    try {
      files = fs.readdirSync(jobsDir).filter((name) => name.endsWith('.json') && !name.startsWith('.'))
    } catch {
      return { restored: 0 }
    }
    const records = []
    for (const name of files) {
      try {
        const raw = fs.readFileSync(path.join(jobsDir, name), 'utf8').replace(/^\uFEFF/, '')
        const doc = JSON.parse(raw)
        if (!doc || typeof doc !== 'object' || !doc.job || typeof doc.job !== 'object') continue
        if (!doc.job.jobId) continue
        const savedMs = Date.parse(doc.savedAt)
        records.push({
          job: { ...doc.job },
          report: doc.report === undefined ? null : doc.report,
          pid: doc.pid || null,
          savedAt: doc.savedAt || null,
          savedMs: Number.isNaN(savedMs) ? 0 : savedMs,
        })
      } catch (err) {
        // One corrupt/legacy job file must not abort restoring the remaining jobs.
        noteBestEffortError('restoreJobFile', err)
      }
    }
    records.sort((a, b) => b.savedMs - a.savedMs)

    // Collect jobResults oldest-first so Map insertion/FIFO eviction keeps newest results.
    const resultEntries = []
    let restored = 0
    for (const record of records) {
      const job = record.job
      const status = job.status || 'running'
      const hasReport = record.report !== null && record.report !== undefined
      if (!hasReport && status === 'running') {
        if (isPidAlive(record.pid)) {
          job.status = 'detached'
          job.lastEvent = '后台进程仍在运行（服务已重启）'
          restoreRecent(job, false)
          restored++
        } else {
          job.status = 'interrupted'
          job.lastEvent = '服务重启前任务已退出'
          job.finishedAtMs = Date.now()
          job.finishedAt = new Date(job.finishedAtMs).toISOString()
          restoreRecent(job, false)
          persistJob(job, null)
          restored++
        }
        continue
      }
      // Finished job (or one carrying a report).
      if (hasReport) resultEntries.unshift({ jobId: job.jobId, report: record.report })
      restoreRecent(job, hasReport)
      restored++
    }
    for (const entry of resultEntries) storeJobResult(entry.jobId, entry.report)
    return { restored }
  }

  function restoreRecent(job, hasReport) {
    const snapshot = {
      ...job,
      status: job.status || 'done',
      hasResult: !!hasReport || !!job.hasResult,
    }
    if (RECENT_JOBS.some((j) => j && j.jobId === snapshot.jobId)) return
    RECENT_JOBS.push(snapshot)
    if (RECENT_JOBS.length > limitRecent) RECENT_JOBS.length = limitRecent
  }

  // Restore once at initialization (before waiters/clients read state).
  restoreFromDisk()

  return {
    // internal maps exposed read-only for diagnostics / integration
    activeJobs: ACTIVE_JOBS,
    recentJobs: RECENT_JOBS,
    jobResults: JOB_RESULTS,
    jobWaiters: JOB_WAITERS,
    // public API (aligned with server.mjs)
    newJobId,
    summarizeTask,
    publicJob,
    registerJob,
    storeJobResult,
    notifyJobWaiters,
    waitForJob,
    finishJob,
    syncJobBadgesFromReport,
    readJobStatusFile,
    jobsSnapshot,
    getJobPublicById,
    cancelJob,
    persistJob,
    restoreFromDisk,
  }
}
