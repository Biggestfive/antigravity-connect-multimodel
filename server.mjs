#!/usr/bin/env node
// neon-dsh MCP server — exposes the DeepSeek Harness worker bridge over stdio MCP,
// plus an MCP Apps UI (ui://neon-dsh/panel.html) for choosing route/model in Antigravity.
// Tools:
//   deepseek_models       — list selectable routes/models (enabledModelIds, context window, efforts, multiplier)
//   deepseek_quota        — show remaining quota for WorkBuddy / Trae / official API key / official account
//   deepseek_sync_routes  — sync WorkBuddy/Trae route overlays from DSH desktop cordis.patch.yml
//   deepseek_code         — dispatch one coding task to dsh-worker.ps1 with chosen route/model/efforts/context
//   deepseek_manage_models— list/set enabled models for any connector route (yml enabledModelIds or channels.json defaultModels)
//   deepseek_accounts     — cross-channel account status, official API key setup, QwenWork PAT login, login guidance
//   multimodel_jobs       — live progress monitor & cancel for running worker jobs
//   multimodel_orchestration — planner/executor/reviewer role bindings + built-in presets (auto by default)
//   neon_dsh_panel        — opens the interactive panel (MCP Apps; side panel + full page)
//   neon_dsh_state        — app-only tool to persist panel prefs & recent dispatch history in PLUGIN_DATA
// Protocol: JSON-RPC 2.0, newline-delimited (MCP stdio), protocolVersion 2025-06-18.

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import readline from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

// Extracted subsystems (zero-dependency, individually testable modules under src/).
import { createJobStore } from './src/jobs/job-store.mjs'
import {
  SHARED_TRACKER_ID,
  createRouteHealthTracker,
  shouldSkipRoute,
  selectHealthyCandidate,
  clearRouteCooldown,
} from './src/routes/health-cooldown.mjs'
import {
  firstNumber,
  quotaDeltaOf,
  extractRouteQuotaNumber,
  buildUsageStats,
  createQuotaSampler,
  createQuotaSnapshotService,
} from './src/quota/quota-service.mjs'
import {
  attributeParallelChanges,
  createWorktreeForTask,
  syncAndCleanupWorktree,
} from './src/parallel/scope-guard.mjs'
import {
  normalizeCustomApi,
  trimTrailingSlash,
  inferCustomModelCapabilities,
  parseScannedModelsPayload,
  scanCustomProviderModels,
} from './src/custom-api/scanner.mjs'
// Native connector sign-in without the DSH desktop: WorkBuddy browser OAuth,
// Trae local-client credential decryption, and opening login pages.
import {
  QWENWORK_SITES,
  checkinDayBeijing,
  fetchWorkbuddyAccountCredits,
  getCheckinStatus,
  normalizeQwenworkSiteId,
  normalizeTraeAccount,
  normalizeWorkbuddyRegion,
  openExternalUrl,
  qwenworkAccountIdOf,
  qwenworkAccountKey,
  qwenworkPoolAccountRow,
  qwenworkDevicePoll,
  qwenworkDeviceStart,
  readQwenworkPool,
  readWorkbuddyVaultAccounts,
  rotatePoolAccount,
  rotateQwenworkPoolAccount,
  runDoubaoCheckin,
  runTraeCheckin,
  runWorkbuddyCheckin,
  selectBestQwenworkAccount,
  selectBestPoolAccount,
  traeSyncDesktop,
  upsertQwenworkPoolAccount,
  writeQwenworkPool,
  workbuddyOAuthPoll,
  workbuddyOAuthStart,
  workbuddyVaultAccountId,
  writeWorkbuddyVaultEntry,
} from './src/accounts/connector-auth.mjs'
import { createTools } from './src/mcp/tools-schema.mjs'
// Two self-contained subsystems, extracted to keep this file focused on the MCP surface:
// quota providers (src/quota/providers.mjs) and the route model manager
// (src/routes/model-manager.mjs). Both are factories fed with the server-scope state below.
import { createQuotaProviders } from './src/quota/providers.mjs'
import { createRouteModelManager } from './src/routes/model-manager.mjs'
// 直连连接器刷新模型目录（src/routes/connector-catalog-refresh.mjs）与路由文件写原语
// （src/routes/route-store.mjs）：tool-router 的 refreshRouteModels 通过 refreshConnectorModels
// 回调优先向连接器自身拉取最新模型目录，失败时才回退到本地同步 / channels.json 重载。
import { refreshConnectorCatalog } from './src/routes/connector-catalog-refresh.mjs'
import { withRoutesLockSync, writeTextAtomic } from './src/routes/route-store.mjs'
// The three remaining heavy subsystems, each a factory fed with the server-scope state below:
//   src/accounts/account-manager.mjs  - connector accounts, native sign-in, rotation, check-in
//   src/routes/connector-updater.mjs  - connector version check / update + sync routes
//   src/custom-api/provider-store.mjs - third-party custom-api provider store
import { createAccountManager } from './src/accounts/account-manager.mjs'
import { createConnectorUpdater } from './src/routes/connector-updater.mjs'
import { createCustomProviderStore } from './src/custom-api/provider-store.mjs'
// Worker-run hardening + orchestration modules, all zero-dependency and individually tested:
//   src/worker/watchdog.mjs     - soft deadline, silent-stall breaker, tool-call budget
//   src/worker/verifier.mjs     - host-side verification with bounded auto-repair
//   src/jobs/pipeline-runner.mjs - multi-stage pipeline engine (single / parallel / verify)
//   src/ui/panel-loader.mjs     - assembles resources/panel/ into the self-contained panel HTML
import { createWorkerWatchdog, classifyWatchdogKill } from './src/worker/watchdog.mjs'
import { runHostVerification, runVerifyAndAutoFix } from './src/worker/verifier.mjs'
import { normalizePipelineSpec, runPipeline } from './src/jobs/pipeline-runner.mjs'
import { loadPanelHtml } from './src/ui/panel-loader.mjs'
import { createWorkerDispatcher } from './src/worker/dispatcher.mjs'
import { createToolRouter } from './src/mcp/tool-router.mjs'
import { getGlobalConcurrencyGate, createAttemptBudget } from './src/worker/concurrency-gate.mjs'
import { runWorkerInProcess, shouldUseInProcessWorker } from './src/worker/inprocess-runner.mjs'
// Zero-dependency domain modules extracted from this file to keep the MCP surface focused:
//   src/worker/failover-classifier.mjs  - failover / account-exhaustion report classification
//   src/orchestration/preset-manager.mjs - planner/executor/reviewer state + preset catalogue
import { classifyFailoverError, classifyAccountExhaustion } from './src/worker/failover-classifier.mjs'
import { createOrchestrationManager } from './src/orchestration/preset-manager.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
function resolveEnvPath(val, fallback) {
  if (!val || typeof val !== 'string') return fallback
  const trimmed = val.trim()
  if (!trimmed || /\$\{[^}]+\}/.test(trimmed)) return fallback
  return trimmed
}

const ROUTES_DIR = resolveEnvPath(process.env.NEON_DSH_ROUTES, path.join(__dirname, 'routes'))
const DATA_DIR = resolveEnvPath(process.env.NEON_DSH_DATA_DIR, path.join(os.homedir(), '.neon-dsh-data'))
const DESKTOP_HOME = resolveEnvPath(process.env.NEON_DSH_DESKTOP_HOME, path.join(os.homedir(), '.dsh'))
const DSH_ROOT = resolveEnvPath(process.env.NEON_DSH_ROOT, path.join(os.homedir(), 'deepseek-harness'))
const WEB_BASE = resolveEnvPath(process.env.NEON_DSH_WEB_URL, 'http://127.0.0.1:65031')
const POWER_SHELL = 'powershell.exe'

// Bundled cross-platform runners: plain node, so they work on Windows/macOS/Linux without PowerShell.
const WORKER_MJS = path.join(__dirname, 'scripts', 'dsh-worker.mjs')
const SYNC_MJS = path.join(__dirname, 'scripts', 'sync-routes.mjs')
const WORKER_PS1 = path.join(__dirname, 'scripts', 'dsh-worker.ps1')
const SYNC_PS1 = path.join(__dirname, 'scripts', 'sync-routes.ps1')

// NEON_DSH_WORKER / NEON_DSH_SYNC_SCRIPT stay supported: an explicit `.ps1` keeps using
// POWER_SHELL, otherwise the bundled .mjs runner wins and runs on process.execPath (standalone mode).
function pickScriptRunner(envValue, mjsPath, ps1Path) {
  const explicit = resolveEnvPath(envValue, '')
  if (explicit) {
    return { script: explicit, mode: /\.ps1$/i.test(explicit) ? 'powershell' : 'node' }
  }
  if (fs.existsSync(mjsPath)) return { script: mjsPath, mode: 'node' }
  return { script: ps1Path, mode: 'powershell' }
}

const WORKER_RUNNER = pickScriptRunner(process.env.NEON_DSH_WORKER, WORKER_MJS, WORKER_PS1)
const SYNC_RUNNER = pickScriptRunner(process.env.NEON_DSH_SYNC_SCRIPT, SYNC_MJS, SYNC_PS1)
const WORKER_SCRIPT = WORKER_RUNNER.script
const WORKER_MODE = WORKER_RUNNER.mode
const SYNC_SCRIPT = SYNC_RUNNER.script
const SYNC_MODE = SYNC_RUNNER.mode

const PROTOCOL_VERSION = '2025-06-18'
const BASE_DIR = __dirname
const PANEL_DIR = path.join(BASE_DIR, 'resources', 'panel')
const PANEL_PATH = resolveEnvPath(process.env.NEON_DSH_PANEL_HTML, path.join(BASE_DIR, 'resources', 'panel.html'))
const UI_RESOURCE_URI = 'ui://antigravity-connect-multimodel/panel.html'
const RESOURCE_MIME = 'text/html;profile=mcp-app'
const SERVER_INFO = { name: 'antigravity-connect-multimodel', version: '1.10.0' }
const STATE_FILE = path.join(DATA_DIR, 'panel-state.json')
const CHANNELS_FILE = path.join(ROUTES_DIR, 'channels.json')
const MAX_HISTORY = 30
const MAX_RECENT_JOBS = 10
const MAX_JOB_RESULTS = 50
const JOB_POLL_INTERVAL_MS = 800
// ---------- worker watchdog / verification defaults ----------
// A worker that logged NO tool call and produced no progress for this long is dead, not slow:
// killing it fast (`reason: 'stall_timeout'`) spends a fraction of the hard timeout and frees the
// dispatch for the automatic failover. 0 disables the breaker.
const WATCHDOG_DEFAULT_STALL_TIMEOUT_MS = 60_000
// Warning lead time before the hard deadline (clamped by the watchdog to timeout/3).
const WATCHDOG_DEFAULT_SOFT_DEADLINE_MS = 30_000
// Total extra budget granted, 15s at a time, to a run that is still producing output.
const WATCHDOG_DEFAULT_GRACE_EXTENSION_MS = 60_000
// Tool-call budget for one task; 0 = unlimited.
const WATCHDOG_DEFAULT_MAX_TOOL_CALLS = 0
// Window between the SIGINT that asks a killed worker to flush its recovered report and the hard
// process-tree kill.
const WATCHDOG_KILL_GRACE_MS = 3_000
// Host-side verification: per-command deadline and the hard cap on auto-repair rounds.
const VERIFY_DEFAULT_TIMEOUT_MS = 120_000
const VERIFY_MAX_AUTO_FIX_ROUNDS = 3
const QUOTA_SAMPLE_TIMEOUT_MS = 4000
// Per-account deadline for a real-time WorkBuddy meter query. One slow account must not
// hold the whole quota panel (the panel caches for 15s and probes with a 4s budget).
const QUOTA_WORKBUDDY_ACCOUNT_TIMEOUT_MS = 6000
const CONNECTORS_DIR_ENV = resolveEnvPath(process.env.NEON_DSH_CONNECTORS_DIR, '')
const DESKTOP_PROFILE_DIR = path.join(DESKTOP_HOME, 'profiles', 'desktop')

// ---------- third-party (custom-api) provider constants ----------
// The four wire protocols @deepseek-ai/dsh-llm-pi-ai/provider accepts in a route's `api:` field.
const CUSTOM_API_KIND = 'custom-api'
const CUSTOM_API_PRIORITY = 40
// Canonical protocol ids; the alias table (openai / anthropic / gemini / …) and the
// normalizeCustomApi() resolver live in src/custom-api/scanner.mjs.
const CUSTOM_API_PROTOCOLS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']
// Built-in route names a custom provider must never shadow.
const RESERVED_ROUTE_NAMES = new Set(['workbuddy', 'qwenwork', 'trae', 'doubao', 'apikey', 'account', 'auto'])
// pi-ai thinking levels, in escalation order (only `off` may leave an empty value).
const THINKING_EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

// Standalone fallback home. Without the DSH desktop there is no ~/.dsh, so credential and
// .env writes (qwenwork_pat / add_apikey / headless logins) land in a plugin-owned home
// instead of failing with ENOENT.
const STANDALONE_DSH_HOME = path.join(DATA_DIR, 'dsh-home')
const EFFECTIVE_DSH_HOME = fs.existsSync(DESKTOP_HOME) ? DESKTOP_HOME : STANDALONE_DSH_HOME
let EFFECTIVE_DSH_HOME_READY = EFFECTIVE_DSH_HOME === DESKTOP_HOME

// Value for read paths; `create` also materialises the standalone fallback on demand.
function effectiveDshHome({ create = false } = {}) {
  const home = fs.existsSync(DESKTOP_HOME) ? DESKTOP_HOME : STANDALONE_DSH_HOME
  if (create && !EFFECTIVE_DSH_HOME_READY) {
    try {
      fs.mkdirSync(home, { recursive: true })
      EFFECTIVE_DSH_HOME_READY = true
    } catch (err) { warnPath('effectiveDshHome.mkdir', err) }
  }
  return home
}

function ensureEffectiveDshHome() {
  return effectiveDshHome({ create: true })
}

// Locate a usable `dsh` CLI entry point: env override -> DSH source checkout -> bundled dependency.
function resolveDshBin() {
  const candidates = [
    ['env', resolveEnvPath(process.env.NEON_DSH_BIN, '')],
    ['dsh-root', path.join(DSH_ROOT, 'apps', 'cli', 'lib', 'bin.js')],
    ['bundled', path.join(__dirname, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')],
  ]
  for (const [source, binPath] of candidates) {
    if (!binPath) continue
    try {
      if (fs.existsSync(binPath)) return { found: true, binPath, source }
    } catch (err) { warnPath('resolveDshBin.exists', err) }
  }
  return { found: false, binPath: null, source: null }
}

// Runtime mode hint shared by deepseek_accounts / multimodel_panel so the UI can tell
// "standalone" (no DSH desktop) apart from "DSH desktop协同" mode.
function describeRuntime() {
  const bin = resolveDshBin()
  return {
    standalone: !fs.existsSync(path.join(DSH_ROOT, 'apps', 'cli', 'lib', 'bin.js')),
    dshCliFound: bin.found,
    dshCliSource: bin.source,
    desktopInstalled: fs.existsSync(DESKTOP_PROFILE_DIR),
    platform: process.platform,
    dshHome: EFFECTIVE_DSH_HOME,
    workerMode: WORKER_MODE,
    syncMode: SYNC_MODE,
  }
}

function resolveConnectorPkgDir(pkgName) {
  const candidates = [
    CONNECTORS_DIR_ENV ? path.join(CONNECTORS_DIR_ENV, pkgName) : null,
    path.join(__dirname, 'node_modules', pkgName),
    path.join(DESKTOP_PROFILE_DIR, 'node_modules', pkgName),
  ].filter(Boolean)
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir
  }
  return candidates[candidates.length - 1]
}

function getWorkbuddyBin() { return path.join(resolveConnectorPkgDir('dsh-connect-workbuddy'), 'lib', 'bin.js') }
function getDoubaoLibDir() { return path.join(resolveConnectorPkgDir('dsh-connect-doubao'), 'lib') }
function getQwenworkCore() { return path.join(resolveConnectorPkgDir('dsh-qwenwork-connect'), 'dist', 'core', 'index.js') }

function loadChannelRegistry() {
  const byRoute = new Map()
  let list = []
  try {
    if (fs.existsSync(CHANNELS_FILE)) {
      const doc = JSON.parse(fs.readFileSync(CHANNELS_FILE, 'utf8'))
      if (Array.isArray(doc && doc.channels)) list = doc.channels
    }
  } catch (err) { warnPath('loadChannelRegistry', err) }
  for (const ch of list) {
    if (ch && typeof ch.route === 'string' && ch.route.trim()) {
      const key = ch.route.trim().toLowerCase()
      byRoute.set(key, { ...ch, route: key })
    }
  }
  return { list: [...byRoute.values()], byRoute }
}

// ---------- helpers ----------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

function ok(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function fail(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, data } })
}

// Structured, non-fatal warning sink for degraded config / route / quota / credential paths.
// Writes to stderr ONLY — stdout is the MCP JSON-RPC channel, so it must never carry log noise.
// Persistence / credential failures used to vanish behind a bare no-op catch; they are now visible.
function warnPath(context, err) {
  try {
    const info = {
      event: 'path-warning',
      context,
      message: String((err && err.message) || err || ''),
      at: new Date().toISOString(),
    }
    console.error('[server] ' + JSON.stringify(info))
  } catch { /* stderr unavailable during shutdown */ }
}

function killProcessTree(child) {
  if (!child || !child.pid) return
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' })
      return
    } catch (err) { warnPath('killProcessTree.taskkill', err) }
  }
  try { child.kill() } catch (err) { warnPath('killProcessTree.kill', err) }
}

// ---------- live job tracking (delegated to src/jobs/job-store.mjs) ----------
// The store owns the active / recent / result / waiter maps plus <DATA_DIR>/jobs persistence,
// so a restarted server can still answer multimodel_jobs status/result for earlier dispatches.
const JOB_STORE = createJobStore({
  dataDir: DATA_DIR,
  maxRecentJobs: MAX_RECENT_JOBS,
  maxJobResults: MAX_JOB_RESULTS,
})
JOB_STORE.restoreFromDisk()

// Read-only views kept for the few call sites that inspect live state directly.
const ACTIVE_JOBS = JOB_STORE.activeJobs
const RECENT_JOBS = JOB_STORE.recentJobs
const JOB_RESULTS = JOB_STORE.jobResults
const JOB_WAITERS = JOB_STORE.jobWaiters

const {
  newJobId,
  summarizeTask,
  publicJob,
  storeJobResult,
  notifyJobWaiters,
  waitForJob,
  finishJob,
  syncJobBadgesFromReport,
  readJobStatusFile,
  jobsSnapshot,
  getJobPublicById,
  persistJob,
  cancelJob: cancelStoredJob,
} = JOB_STORE

// Persist on registration so a crash mid-dispatch still leaves a resolvable jobId behind;
// finishJob() writes the finished snapshot + final report on its own.
function registerJob(job) {
  const registered = JOB_STORE.registerJob(job)
  if (registered && registered.jobId) {
    try { JOB_STORE.persistJob(registered) } catch (err) { warnPath('registerJob.persist', err) }
  }
  return registered
}

// Cancellation delegates to the store; the server killer stays the default so a cancelled job
// still takes the whole worker process tree down.
function cancelJob(jobId, killer) {
  return cancelStoredJob(jobId, typeof killer === 'function' ? killer : killProcessTree)
}

// A pipeline job owns no child process: the worker it is waiting on lives in a `single`/`parallel`
// sub-job. Cancelling the pipeline therefore has to cancel the sub-jobs first, or the in-flight
// stage would keep running (and keep burning quota) after the user asked it to stop.
function cancelJobDeep(jobId) {
  const job = ACTIVE_JOBS.get(String(jobId || '').trim())
  if (job && job.kind === 'pipeline' && Array.isArray(job.subJobIds)) {
    for (const subId of job.subJobIds) {
      const sub = ACTIVE_JOBS.get(subId)
      if (sub && sub.status === 'running') {
        try { cancelJob(subId) } catch (err) { warnPath('cancelJobDeep.subJob', err) }
      }
    }
  }
  return cancelJob(jobId)
}

// ---------- per-route health / cooldown breaker (src/routes/health-cooldown.mjs) ----------
// A channel that failed with a retryable upstream error (402 / 429 / 503) is parked for a short
// cooldown and skipped by automatic failover until it expires; a success clears it again.
const ROUTE_HEALTH = createRouteHealthTracker({
  trackerId: SHARED_TRACKER_ID,
  persistPath: path.join(DATA_DIR, 'route-health.json'),
})

function ensureDataDir() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }) } catch (err) { warnPath('ensureDataDir', err) }
}

// ---------- orchestration (planner / executor / reviewer) ----------
// The whole orchestration domain (built-in presets, user overrides, live role bindings and preset
// persistence) now lives in src/orchestration/preset-manager.mjs. The factory is fed the small set of
// server-scope helpers below; everything else about this subsystem is unchanged for its callers
// (src/mcp/tool-router.mjs and src/mcp/tools-schema.mjs receive the same functions and constants).
const {
  ORCHESTRATION_PRESETS,
  ORCHESTRATION_ROLE_NAMES,
  getOrchestrationState,
  updateOrchestrationState,
  listOrchestrationPresets,
  saveOrchestrationPreset,
  deleteOrchestrationPreset,
  defaultOrchestration,
  normalizeStoredOrchestration,
  normalizeStoredCustomPresets,
} = createOrchestrationManager({
  fs,
  path,
  crypto,
  STATE_FILE,
  MAX_HISTORY,
  THINKING_EFFORT_ORDER,
  listRoutes: () => listRoutes(),
  readPanelState: () => readPanelState(),
  writePanelState: (state) => writePanelState(state),
  warnPath,
})

function readPanelState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
      return {
        prefs: parsed && typeof parsed.prefs === 'object' && parsed.prefs ? parsed.prefs : {},
        history: Array.isArray(parsed && parsed.history) ? parsed.history.slice(0, MAX_HISTORY) : [],
        orchestration: normalizeStoredOrchestration(parsed && parsed.orchestration),
        customOrchestrationPresets: normalizeStoredCustomPresets(parsed && parsed.customOrchestrationPresets),
      }
    }
  } catch (err) { warnPath('readPanelState', err) }
  return { prefs: {}, history: [], orchestration: defaultOrchestration(), customOrchestrationPresets: [] }
}

function writePanelState(state) {
  ensureDataDir()
  const safe = {
    prefs: state && typeof state.prefs === 'object' && state.prefs ? state.prefs : {},
    history: Array.isArray(state && state.history) ? state.history.slice(0, MAX_HISTORY) : [],
    orchestration: normalizeStoredOrchestration(state && state.orchestration),
    customOrchestrationPresets: normalizeStoredCustomPresets(state && state.customOrchestrationPresets),
  }
  const tmp = STATE_FILE + `.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  fs.writeFileSync(tmp, JSON.stringify(safe, null, 2), 'utf8')
  fs.renameSync(tmp, STATE_FILE)
  return safe
}

function recordDispatchHistory(input, report) {
  if (!report || input.dryRun) return
  try {
    const state = readPanelState()
    const summary = String(input.task || input.taskFile || '').replace(/\s+/g, ' ').trim().slice(0, 120)
    const entry = {
      at: new Date().toISOString(),
      ok: !!report.ok,
      role: input.role || null,
      route: report.route || input.route || 'auto',
      model: report.model || input.model || null,
      thinkingEffort: report.thinkingEffort || input.thinkingEffort || null,
      contextWindow: typeof input.contextWindow === 'number' ? input.contextWindow : null,
      workDir: input.workDir,
      sessionId: report.sessionId || input.sessionId || null,
      durationMs: typeof report.durationMs === 'number' ? report.durationMs : null,
      changedCount: Array.isArray(report.changed) ? report.changed.length : 0,
      taskSummary: summary,
      jobId: report.jobId || null,
      quotaBefore: typeof report.quotaBefore === 'number' ? report.quotaBefore : null,
      quotaAfter: typeof report.quotaAfter === 'number' ? report.quotaAfter : null,
      quotaDelta: typeof report.quotaDelta === 'number' ? report.quotaDelta : null,
      error: report.ok ? null : (report.error || (Array.isArray(report.errors) && report.errors[0]) || null),
      // v1.9 徽章：让「近期记录」也能渲染护栏 / 自检 / 接力状态。
      killReason: report.killReason || undefined,
      stallDetected: report.stallDetected || undefined,
      budgetExceeded: report.budgetExceeded || undefined,
      partialWorkRecovered: report.partialWorkRecovered || undefined,
      verification: report.verification
        ? { ok: !!report.verification.ok, passed: report.verification.passed, failed: report.verification.failed }
        : undefined,
      fixRounds: typeof report.fixRounds === 'number' ? report.fixRounds : undefined,
      resumeRounds: typeof report.resumeRounds === 'number' ? report.resumeRounds : undefined,
    }
    state.history = [entry, ...state.history].slice(0, MAX_HISTORY)
    writePanelState(state)
  } catch (err) { warnPath('recordDispatchHistory', err) }
}

// Prefer the plugin's own node_modules/yaml (standalone), falling back to DSH repo if absent.
let YAML_CACHE = null
function loadYaml() {
  if (YAML_CACHE !== null) return YAML_CACHE || null
  const candidates = [
    process.env.NEON_DSH_YAML,
    path.join(__dirname, 'package.json'),
    path.join(DSH_ROOT, 'apps', 'desktop', '.desktop-build', 'development', 'project', 'package.json'),
    path.join(DSH_ROOT, 'package.json'),
    path.join(DSH_ROOT, 'apps', 'desktop', 'package.json'),
  ].filter(Boolean)
  for (const c of candidates) {
    try {
      const req = createRequire(c)
      YAML_CACHE = req('yaml')
      return YAML_CACHE
    } catch (err) { warnPath('loadYaml', err) }
  }
  YAML_CACHE = false
  return null
}

// Extract route model metadata from a route yml (YAML parse; line-scan fallback).
function routeEntryMatchesId(id, pluginId) {
  return typeof id === 'string' && (id === pluginId || id.startsWith('dsh-connect'))
}

// Plain-object YAML docs may wrap route entries as `- insert: [...]` (cordis patch format).
function findRouteEntryPlain(doc, pluginId) {
  const items = Array.isArray(doc) ? doc : []
  const scan = (list) => {
    if (!Array.isArray(list)) return null
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      if (routeEntryMatchesId(item.id, pluginId)) return item
      if (Array.isArray(item.insert)) {
        for (const inner of item.insert) {
          if (inner && typeof inner === 'object' && routeEntryMatchesId(inner.id, pluginId)) return inner
        }
      } else if (item.insert && typeof item.insert === 'object' && routeEntryMatchesId(item.insert.id, pluginId)) {
        return item.insert
      }
    }
    return null
  }
  return scan(items)
}

// AST-node version of findRouteEntryPlain for yaml.parseDocument() results.
function findRouteEntryAst(doc, pluginId) {
  const contents = doc && doc.contents
  if (!contents || !Array.isArray(contents.items)) return null
  const matchId = (node) => node && typeof node.get === 'function' && routeEntryMatchesId(node.get('id'), pluginId)
  for (const it of contents.items) {
    if (!it || typeof it.get !== 'function') continue
    if (matchId(it)) return it
    let insert = null
    try { insert = it.get('insert', true) } catch { insert = null }
    if (insert && Array.isArray(insert.items)) {
      for (const inner of insert.items) {
        if (matchId(inner)) return inner
      }
    }
  }
  return null
}

// Selectable context-window tiers for one model. Shared by parseRoute (dispatch listing) and
// getRouteCatalog (model management UI) so both surfaces always offer the same options.
function computeContextOptions(route, native, max) {
  const win = typeof native === 'number' ? native : null
  const cap = typeof max === 'number' ? max : null
  if (route === 'trae') {
    const set = []
    if (win) set.push(win)
    if (cap !== null && cap >= 500000 && (win === null || 500000 > win)) set.push(500000)
    if (cap !== null) set.push(cap)
    return [...new Set(set)].sort((a, b) => a - b)
  }
  if (!win) return []
  const set = [64000, 128000, 256000, 512000, 960000, 1000000].filter((c) => c < win)
  set.push(win)
  return [...new Set(set)].sort((a, b) => a - b)
}

function parseRoute(file, route) {
  const text = fs.readFileSync(file, 'utf8')
  const yaml = loadYaml()
  if (yaml) {
    try {
      const doc = yaml.parse(text)
      let pluginId = `dsh-connect-${route}`
      try { pluginId = resolveConnectorMeta(route).pluginId || pluginId } catch (err) { warnPath('parseRoute.connectorMeta', err) }
      const entry = findRouteEntryPlain(doc, pluginId)
      const regions = (entry && entry.config && entry.config.regions) || {}
      let regionName = null
      let region = null
      for (const rn of ['cn', 'global', 'ai']) {
        const r = regions[rn]
        if (r && Array.isArray(r.enabledModelIds) && r.enabledModelIds.length) { regionName = rn; region = r; break }
      }
      if (!region) {
        for (const rn of Object.keys(regions)) {
          const r = regions[rn]
          if (r && Array.isArray(r.enabledModelIds)) { regionName = rn; region = r; break }
        }
      }
      if (region) {
        const catalog = new Map((region.lastCatalog || []).map((m) => [m.id, m]))
        const budgets = region.contextBudgets || {}
        const efforts = region.thinkingEfforts || region.defaultThinkingEfforts || {}
        const models = region.enabledModelIds.map((id) => {
          const m = catalog.get(id) || {}
          const native = typeof m.contextWindow === 'number' ? m.contextWindow : null
          const max = typeof m.maxContextWindow === 'number' ? m.maxContextWindow : null
          const contextOptions = computeContextOptions(route, native, max)
          const reasoning = m.reasoning || {}
          const supported = Array.isArray(reasoning.supportedEfforts)
            ? reasoning.supportedEfforts
            : Array.isArray(reasoning.supported) ? reasoning.supported : []
          const multiplier = typeof m.creditMultiplier === 'number' ? m.creditMultiplier : null
          return {
            id,
            name: m.name || id,
            multiplier,
            free: multiplier === 0,
            contextWindow: native,
            maxContextWindow: max,
            contextOptions,
            currentBudget: typeof budgets[id] === 'number' ? budgets[id] : null,
            supportedEfforts: supported,
            defaultEffort: reasoning.defaultEffort || null,
            currentEffort: typeof efforts[id] === 'string' ? efforts[id] : null,
            maxTokens: typeof m.maxTokens === 'number' ? m.maxTokens : null,
            discount: m.activityDiscount && m.activityDiscount.current ? m.activityDiscount.current.rate : null,
          }
        })
        return { regionName, models, metadataDegraded: false }
      }
    } catch (err) { warnPath('parseRoute.yaml', err) }
  }
  // fallback: line scan for enabledModelIds only
  const lines = text.split(/\r?\n/)
  const models = []
  let inList = false
  let baseIndent = 0
  for (const raw of lines) {
    const line = raw.replace(/\t/g, '  ')
    if (/^\s*enabledModelIds:\s*\[\s*\]\s*$/.test(line)) { inList = false; continue }
    const m2 = /^(\s*)enabledModelIds:\s*$/.exec(line)
    if (m2) { inList = true; baseIndent = m2[1].length + 2; continue }
    if (!inList) continue
    if (!line.trim()) continue
    const item = /^(\s*)-\s+(.+?)\s*$/.exec(line)
    if (item && item[1].length >= baseIndent) {
      const id = item[2].replace(/^['"]|['"]$/g, '')
      models.push({ id, name: id, multiplier: null, free: false, contextWindow: null, maxContextWindow: null, contextOptions: [], currentBudget: null, supportedEfforts: [], defaultEffort: null, currentEffort: null })
      continue
    }
    inList = false
  }
  return { regionName: null, models, metadataDegraded: true }
}

// Channel-level model registry helpers. Routes may declare their models in routes/<route>.yml
// (enabledModelIds; WorkBuddy/Trae) or in routes/channels.json `defaultModels` (QwenWork/Doubao/…).
function isDefaultModelsChannel(meta) {
  return !!(meta && Array.isArray(meta.defaultModels) && meta.defaultModels.length)
}

function disabledModelSet(meta) {
  const raw = Array.isArray(meta && meta.disabledModels) ? meta.disabledModels : []
  return new Set(raw.map((x) => String(x || '').trim()).filter(Boolean))
}

// Normalize a persisted `modelSettings` map ({ [modelId]: { contextWindow?, thinkingEffort? } }).
// Values that mean "unset" (null / '' / NaN) are dropped so callers get only effective overrides.
function normalizeStoredModelSettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [rawId, rawEntry] of Object.entries(raw)) {
    const id = String(rawId || '').trim()
    if (!id || !rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
    const entry = {}
    const cw = toFiniteNumber(rawEntry.contextWindow !== undefined ? rawEntry.contextWindow : rawEntry.contextBudget)
    if (cw !== null && cw > 0) entry.contextWindow = Math.round(cw)
    const eff = rawEntry.thinkingEffort
    if (typeof eff === 'string' && eff.trim()) entry.thinkingEffort = eff.trim()
    if (Object.keys(entry).length) out[id] = entry
  }
  return out
}

// Incoming `modelSettings` (from a manage-models `set`) keeps explicit clears: `null`/`''` means
// "remove this override", so they survive normalization as null and are applied as deletions.
function normalizeIncomingModelSettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out = {}
  for (const [rawId, rawEntry] of Object.entries(raw)) {
    const id = String(rawId || '').trim()
    if (!id) continue
    if (rawEntry === null || rawEntry === undefined) continue
    if (typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
    const entry = {}
    if (Object.prototype.hasOwnProperty.call(rawEntry, 'contextWindow') || Object.prototype.hasOwnProperty.call(rawEntry, 'contextBudget')) {
      const cw = toFiniteNumber(rawEntry.contextWindow !== undefined ? rawEntry.contextWindow : rawEntry.contextBudget)
      entry.contextWindow = cw !== null && cw > 0 ? Math.round(cw) : null
    }
    if (Object.prototype.hasOwnProperty.call(rawEntry, 'thinkingEffort')) {
      const eff = rawEntry.thinkingEffort
      entry.thinkingEffort = typeof eff === 'string' ? eff.trim() : (eff === null || eff === undefined ? '' : String(eff).trim())
    }
    if (Object.keys(entry).length) out[id] = entry
  }
  return Object.keys(out).length ? out : null
}

function applyStoredModelSettings(model, settings) {
  const entry = settings && model && settings[model.id]
  if (!entry) return model
  if (typeof entry.contextWindow === 'number') model.currentBudget = entry.contextWindow
  if (typeof entry.thinkingEffort === 'string' && entry.thinkingEffort) model.currentEffort = entry.thinkingEffort
  return model
}

function defaultModelEntries(meta) {
  const efforts = Array.isArray(meta && meta.defaultEfforts) ? meta.defaultEfforts : []
  const list = Array.isArray(meta && meta.defaultModels) ? meta.defaultModels : []
  const settings = normalizeStoredModelSettings(meta && meta.modelSettings)
  return list.map((item) => {
    if (typeof item === 'string') {
      return applyStoredModelSettings({
        id: item, name: item, multiplier: null, free: false, contextWindow: null, maxContextWindow: null,
        contextOptions: [], currentBudget: null, supportedEfforts: efforts, defaultEffort: null, currentEffort: null,
      }, settings)
    }
    if (!item || typeof item !== 'object') return null
    const id = String(item.id || '')
    const mult = typeof item.multiplier === 'number' ? item.multiplier : null
    return applyStoredModelSettings({
      id,
      name: item.name || id,
      multiplier: mult,
      free: item.free !== undefined ? !!item.free : mult === 0,
      contextWindow: typeof item.contextWindow === 'number' ? item.contextWindow : null,
      maxContextWindow: typeof item.maxContextWindow === 'number' ? item.maxContextWindow : null,
      contextOptions: Array.isArray(item.contextOptions) ? item.contextOptions : [],
      currentBudget: typeof item.currentBudget === 'number' ? item.currentBudget : null,
      supportedEfforts: Array.isArray(item.supportedEfforts) ? item.supportedEfforts : efforts,
      defaultEffort: item.defaultEffort || null,
      currentEffort: item.currentEffort || null,
    }, settings)
  }).filter((m) => m && m.id)
}

// A connector channel that declares defaultModels is manageable through channels.json
// (disabledModels), even when the legacy flag still says supportsModelManager: false.
function supportsModelManagerFor(meta) {
  if (!meta) return true
  if (isDefaultModelsChannel(meta)) return meta.kind === 'connector' || meta.kind === CUSTOM_API_KIND
  if (meta.supportsModelManager !== undefined) return !!meta.supportsModelManager
  return meta.kind === 'connector'
}

function listRoutes() {
  const out = []
  if (!fs.existsSync(ROUTES_DIR)) return out
  const { byRoute } = loadChannelRegistry()
  for (const name of fs.readdirSync(ROUTES_DIR)) {
    if (!name.toLowerCase().endsWith('.yml')) continue
    const route = name.slice(0, -4).toLowerCase()
    const file = path.join(ROUTES_DIR, name)
    const meta = byRoute.get(route) || {}
    const disabled = disabledModelSet(meta)
    let models = []
    let regionName = null
    let metadataDegraded = false
    if (isDefaultModelsChannel(meta)) {
      models = defaultModelEntries(meta).filter((m) => !disabled.has(m.id))
    } else {
      try {
        const parsed = parseRoute(file, route)
        models = parsed.models.filter((m) => !disabled.has(m.id))
        regionName = parsed.regionName
        metadataDegraded = !!parsed.metadataDegraded
      } catch { models = [] }
    }
    let note = meta.note || (meta.kind === 'official' ? '官方付费通道（非明确要求不默认使用）。' : `${meta.displayName || route} 通道。`)
    if (metadataDegraded) note += '（未找到 yaml 解析包，模型元数据已降级）'
    const supportsContextOverride = meta.supportsContextOverride !== undefined
      ? !!meta.supportsContextOverride
      : (meta.kind === 'connector' || meta.kind === CUSTOM_API_KIND)
    const supportsModelManager = supportsModelManagerFor(meta)
    out.push({
      route,
      displayName: meta.displayName || route,
      kind: meta.kind || 'custom',
      priority: typeof meta.priority === 'number' ? meta.priority : 50,
      autoEligible: meta.autoEligible !== undefined ? !!meta.autoEligible : meta.kind !== 'official',
      supportsContextOverride,
      supportsModelManager,
      modelManagerMode: isDefaultModelsChannel(meta) ? 'defaultModels' : 'enabledModelIds',
      disabledModels: [...disabled],
      region: regionName,
      models,
      selectable: true,
      metadataDegraded,
      note,
    })
  }
  out.sort((a, b) => (a.priority - b.priority) || a.route.localeCompare(b.route))
  return out
}

// ---------- quota ----------
//
// The providers themselves (WorkBuddy / Trae / official API key / official account / Doubao /
// QwenWork) live in src/quota/providers.mjs. The 15 s QUOTA_CACHE memo is module state there
// now, so every site that used to reset it calls invalidateQuotaCache() instead.
const {
  readCredentialFile,
  withTimeout,
  workbuddyHomeList,
  workbuddyRegionKey,
  workbuddyPoolAccountMap,
  quotaWorkbuddy,
  quotaTrae,
  quotaApikey,
  quotaDoubao,
  quotaQwenwork,
  getQuota,
  doubaoRemainingAmount,
  apikeyCnyBalance,
  invalidateQuotaCache,
  quotaCacheData,
} = createQuotaProviders({
  DESKTOP_HOME,
  STANDALONE_DSH_HOME,
  WEB_BASE,
  QUOTA_WORKBUDDY_ACCOUNT_TIMEOUT_MS,
  // Five credential-store helpers now live in the account manager, which is instantiated further
  // down (it reads these quota providers in turn, so both directions are run-time only): they are
  // forwarded through deferred closures so the module-initialisation order stays unchanged.
  connectorCredentialFile: (...args) => ACCOUNT_MANAGER.connectorCredentialFile(...args),
  readConnectorCredentialJson: (...args) => ACCOUNT_MANAGER.readConnectorCredentialJson(...args),
  workbuddyAccountsFile: (...args) => ACCOUNT_MANAGER.workbuddyAccountsFile(...args),
  effectiveDshHome,
  loadYaml,
  getWorkbuddyBin,
  getDoubaoLibDir,
  getQwenworkCore,
  killProcessTree,
  dedupeTraeCredentials: (...args) => ACCOUNT_MANAGER.dedupeTraeCredentials(...args),
  traeCredentialList: (...args) => ACCOUNT_MANAGER.traeCredentialList(...args),
})

// Quick single-number quota probe used to measure per-dispatch consumption.
// Returns null (silently) when the channel is unavailable or slower than `timeoutMs`.
const sampleRouteQuotaNumber = createQuotaSampler({
  timeoutMs: QUOTA_SAMPLE_TIMEOUT_MS,
  providers: {
    workbuddy: () => quotaWorkbuddy(),
    qwenwork: () => quotaQwenwork(),
    trae: () => quotaTrae(),
    doubao: () => quotaDoubao(),
    apikey: () => quotaApikey(),
  },
})

// Disk-backed + single-flight quota snapshot. The in-memory memo inside providers.mjs dies with
// the process, so every restart used to re-run the whole 5-6 endpoint sweep immediately. The
// snapshot service persists a fresh snapshot under DATA_DIR, serves it straight from disk within
// its TTL across restarts, and de-duplicates concurrent stale-cache callers with single-flight.
// `force: true` (explicit panel refresh / post-login refresh) still starts a fresh sweep, and also
// invalidates the provider's own memo so the sweep really hits upstream.
const QUOTA_SNAPSHOT = createQuotaSnapshotService({
  probe: async ({ force }) => getQuota(!!force),
  cachePath: path.join(DATA_DIR, 'quota-cache.json'),
  onError: (info) => {
    try { console.error(`[quota-cache] ${JSON.stringify(info)}`) } catch { /* shutting down */ }
  },
})
function getQuotaCached(force) {
  return QUOTA_SNAPSHOT.get(!!force)
}
function invalidateQuotaSnapshot() {
  invalidateQuotaCache()
  QUOTA_SNAPSHOT.invalidate({ disk: true })
}

// ---------- channel accounts (src/accounts/account-manager.mjs) ----------
//
// Credential import, native OAuth / PAT sign-in, same-channel rotation, the QwenWork multi
// account pool, the daily check-in scheduler and collectAccounts() live in the account manager.
// It is instantiated here - where the inline block used to sit - so the check-in scheduler keeps
// its startup timing. The quota readers it needs are already in scope; the five credential-store
// helpers the quota providers close over come back out of this instance (see the deferred
// forwards next to createQuotaProviders).
const ACCOUNT_MANAGER = createAccountManager({
  DESKTOP_HOME,
  STANDALONE_DSH_HOME,
  effectiveDshHome,
  ensureEffectiveDshHome,
  resolveConnectorPkgDir,
  getWorkbuddyBin,
  getDoubaoLibDir,
  describeRuntime,
  killProcessTree,
  loadYaml,
  readPanelState,
  readCredentialFile,
  workbuddyHomeList,
  workbuddyPoolAccountMap,
  workbuddyRegionKey,
  quotaWorkbuddy,
  quotaTrae,
  quotaQwenwork,
  quotaDoubao,
  quotaApikey,
  quotaCacheData,
  invalidateQuotaCache,
  doubaoRemainingAmount,
  apikeyCnyBalance,
  saveQwenworkCredentialPayload,
  routesDir: ROUTES_DIR,
})
const {
  maskSecret,
  readEnvFileValue,
  upsertEnvFileVar,
  detectApiKey,
  saveApiKey,
  qwenworkLogin,
  launchLogin,
  saveConnectorCredential,
  accountsOAuthStart,
  accountsOAuthPoll,
  accountsSyncDesktop,
  checkinHome,
  getCheckinStatusReport,
  runAllCheckins,
  ensureHealthyPoolRotation,
  rotateSameRouteAccount,
  ensureHealthyQwenworkRotation,
  rotateSameRouteQwenworkAccount,
  switchQwenworkAccount,
  collectAccounts,
  removeAccount,
} = ACCOUNT_MANAGER

// ---------- native connector sign-in helpers kept inline ----------
//
// scripts/test-accounts-auth.mjs reads ACCOUNTS_LOGIN_URLS, accountsOpenBrowser and
// saveQwenworkCredentialPayload back out of THIS file by signature and executes them in a
// sandbox, to prove what the panel / CLI contract really does. Moving them into src/ would break
// that probe, so they stay here and the account manager receives saveQwenworkCredentialPayload
// as a dependency.

// ---------- native connector sign-in (no DSH desktop required) ----------
// Default browser login page per connector route, used by accountsOpenBrowser when the
// caller does not pass an explicit url.
const ACCOUNTS_LOGIN_URLS = {
  doubao: 'https://www.doubao.com/',
  // QwenWork is an office/B-end product: the C-end https://qianwen.aliyun.com/ page is the
  // wrong surface entirely, so cn resolves to its own domain. The intl site is a separate
  // deployment with a separate login domain; accountsOpenBrowser picks it from `siteId`.
  qwenwork: 'https://www.qwenwork.cn/',
  workbuddy: 'https://www.codebuddy.cn/',
  trae: 'https://www.trae.cn/',
}

// Persist one QwenWork credential into <DSH_HOME>/.credentials.yaml.
//
// The record key (`llm-qwenwork/<site>`) and the `{ kind: 'grant', payload }` shape are the ones
// this server (quotaQwenwork / launchLogin / the qwenwork route) and the DSH credential store
// already read, so a login completed here is indistinguishable from one the connector CLI
// performed. The record carries EXACTLY those two keys: `@deepseek-ai/dsh-credentials-local`
// refuses any other kind (`unknown kind`) and any extra field (`unknown field "updatedAt"`).
//
// QwenWork is pooled: the account already sitting in this site's slot is archived into
// <DSH_HOME>/.qwenwork-pool.json (makeActive:false) BEFORE the slot is overwritten, and the
// account just signed in is registered there as the active one — so signing into a second
// account no longer destroys the first. Atomic write (tmp + rename) with a timestamped backup of
// the previous file, and every unrelated record / refs entry is preserved.
function saveQwenworkCredentialPayload(siteId, payload) {
  const site = normalizeQwenworkSiteId(siteId)
  if (site === '') throw new Error(`siteId 必须是 'cn' 或 'intl'（收到 '${siteId}'）`)
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('saveQwenworkCredentialPayload: payload 必须是对象')
  }
  const token = typeof payload.token === 'string' ? payload.token.trim() : ''
  if (!token) throw new Error('saveQwenworkCredentialPayload: payload 缺少 token')
  const yaml = loadYaml()
  if (!yaml || typeof yaml.stringify !== 'function') {
    throw new Error('无法加载 yaml 模块，不能写入 .credentials.yaml')
  }

  const home = ensureEffectiveDshHome()
  const file = path.join(home, '.credentials.yaml')
  const existing = readCredentialFile()
  const document = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {}
  const records = document.records && typeof document.records === 'object' && !Array.isArray(document.records)
    ? document.records
    : {}
  const recordKey = `llm-qwenwork/${site}`
  const updatedAt = new Date().toISOString()

  // Pool step 1: archive whatever account occupies this site's slot right now, BEFORE the record
  // is overwritten. A failure here must never block the login itself (the token in hand is what
  // the user asked for), so it is reported instead of thrown.
  const pool = { archived: null, registered: null, error: null }
  const outgoing = records[recordKey] && typeof records[recordKey] === 'object' ? records[recordKey].payload : null
  const outgoingToken = outgoing && typeof outgoing.token === 'string' ? outgoing.token.trim() : ''
  if (outgoingToken !== '') {
    try {
      const archived = upsertQwenworkPoolAccount({ dshHome: home, siteId: site, payload: outgoing, makeActive: false })
      pool.archived = { accountId: archived.accountId, accountKey: archived.accountKey }
    } catch (err) {
      pool.error = String(err && err.message || err)
    }
  }

  // Schema 3 + the site id are part of the payload the credential store expects; a payload that
  // predates them (an older connector CLI write) is upgraded instead of stored stale.
  const version = Number.isFinite(payload.schemaVersion) ? payload.schemaVersion : 0
  const storedPayload = {
    ...payload,
    schemaVersion: version >= 3 ? version : 3,
    siteId: site,
  }
  records[recordKey] = { kind: 'grant', payload: storedPayload }
  document.records = records

  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  let backupFile = null
  if (fs.existsSync(file)) {
    const stamp = updatedAt.replace(/[:.]/g, '-')
    backupFile = `${file}.bak-${stamp}`
    try { fs.copyFileSync(file, backupFile) } catch (err) { warnPath('qwenworkCredential.backup', err); backupFile = null }
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, yaml.stringify(document), { encoding: 'utf8', mode: 0o600 })
  try { fs.chmodSync(tmp, 0o600) } catch (err) { warnPath('qwenworkCredential.chmod', err) }
  fs.renameSync(tmp, file)

  // Pool step 2: the account that just signed in becomes the active pool member of its site.
  try {
    const registered = upsertQwenworkPoolAccount({ dshHome: home, siteId: site, payload: storedPayload, makeActive: true })
    pool.registered = {
      accountId: registered.accountId,
      accountKey: registered.accountKey,
      created: registered.created,
      accountCount: registered.accountCount,
    }
  } catch (err) {
    pool.error = pool.error || String(err && err.message || err)
  }
  return {
    ok: true,
    siteId: site,
    credentialFile: file,
    recordKey,
    backupFile,
    updatedAt,
    schemaVersion: storedPayload.schemaVersion,
    pool,
  }
}

// Open a login page in the default browser. `url` wins; otherwise the route's own page.
// QwenWork runs two independent sites (cn / intl) on different domains, so an omitted url for
// that route follows `siteId` (the panel passes the site selected in its dropdown; cn default).
function accountsOpenBrowser({ route, url, siteId } = {}) {
  const key = String(route || '').trim().toLowerCase()
  const explicit = typeof url === 'string' ? url.trim() : ''
  const site = String(siteId || '').trim().toLowerCase()
  const routeDefault = key === 'qwenwork' && site === 'intl'
    ? 'https://www.qwenwork.ai/'
    : ACCOUNTS_LOGIN_URLS[key]
  const target = explicit || routeDefault
  if (!target) {
    throw new Error(`accountsOpenBrowser 需要 url，或 route 为 ${Object.keys(ACCOUNTS_LOGIN_URLS).join(' / ')} 之一`)
  }
  const opened = openExternalUrl(target)
  const out = {
    action: 'accountsOpenBrowser',
    ok: !!opened.ok,
    // Same field accountsOAuthStart reports, so the panel can tell whether a browser
    // really got launched instead of assuming the backend call was enough.
    browserOpened: !!opened.ok,
    route: key || null,
    url: opened.url,
    launcher: opened.launcher,
    loginUrl: routeDefault || null,
  }
  if (!opened.ok) {
    out.browserError = opened.error || null
    out.error = opened.error || '无法打开浏览器'
  }
  return out
}

// ---------- connector version check & update (src/routes/connector-updater.mjs) ----------
//
// deepseek_connectors / deepseek_sync_routes: the npm version check, the npm / pnpm install and
// the scripts/sync-routes.{mjs,ps1} runner all live in the connector updater.
const CONNECTOR_UPDATER = createConnectorUpdater({
  DESKTOP_HOME,
  DESKTOP_PROFILE_DIR,
  EFFECTIVE_DSH_HOME,
  POWER_SHELL,
  ROUTES_DIR,
  SYNC_SCRIPT,
  SYNC_MODE,
  __dirname,
  describeRuntime,
  killProcessTree,
  listRoutes,
  loadChannelRegistry,
  resolveConnectorPkgDir,
  withTimeout,
})
const {
  checkConnectors,
  updateConnectors,
  runSyncRoutes,
} = CONNECTOR_UPDATER

// ---------- third-party providers + route model manager ----------
//
// Two subsystems that write the same two files, created together so each can hand the other the
// helpers it needs:
//   * src/custom-api/provider-store.mjs - third-party "custom-api" channels: the channels.json
//     record, the regenerated routes/<route>.yml, the scanned model list and the per-model
//     context / effort overrides;
//   * src/routes/model-manager.mjs      - the catalog behind deepseek_manage_models for both
//     channel families (channels.json defaultModels and route yml enabledModelIds).
// The store needs six channel-file writers from the model manager, and the model manager needs
// the store's sanitizeCustomModelSettings / writeCustomRouteFile pair back. Both directions are
// used at request time only, so the store (created first) takes them as deferred forwards.
const CUSTOM_PROVIDER_STORE = createCustomProviderStore({
  CHANNELS_FILE,
  ROUTES_DIR,
  CUSTOM_API_KIND,
  CUSTOM_API_PRIORITY,
  CUSTOM_API_PROTOCOLS,
  RESERVED_ROUTE_NAMES,
  THINKING_EFFORT_ORDER,
  maskSecret,
  readEnvFileValue,
  upsertEnvFileVar,
  effectiveDshHome,
  ensureEffectiveDshHome,
  computeContextOptions,
  disabledModelSet,
  listRoutes,
  loadChannelRegistry,
  normalizeStoredModelSettings,
  normalizeIncomingModelSettings,
  readChannelsDocRaw: (...args) => ROUTE_MODEL_MANAGER.readChannelsDocRaw(...args),
  backupRoutesFile: (...args) => ROUTE_MODEL_MANAGER.backupRoutesFile(...args),
  writeChannelsFileAtomic: (...args) => ROUTE_MODEL_MANAGER.writeChannelsFileAtomic(...args),
  getDefaultModelsCatalog: (...args) => ROUTE_MODEL_MANAGER.getDefaultModelsCatalog(...args),
  mergeChannelModelSettings: (...args) => ROUTE_MODEL_MANAGER.mergeChannelModelSettings(...args),
  normalizeEnabledModelIds: (...args) => ROUTE_MODEL_MANAGER.normalizeEnabledModelIds(...args),
})
const {
  listCustomProviders,
  scanCustomProvider,
  saveCustomProvider,
  deleteCustomProvider,
  sanitizeCustomModelSettings,
  writeCustomRouteFile,
  findPiAiEntryAst,
} = CUSTOM_PROVIDER_STORE

// The catalog read/write logic, with the two custom-api helpers above injected as deps.
const ROUTE_MODEL_MANAGER = createRouteModelManager({
  ROUTES_DIR,
  CHANNELS_FILE,
  CUSTOM_API_KIND,
  loadChannelRegistry,
  loadYaml,
  listRoutes,
  computeContextOptions,
  findRouteEntryPlain,
  findRouteEntryAst,
  isDefaultModelsChannel,
  disabledModelSet,
  defaultModelEntries,
  supportsModelManagerFor,
  normalizeStoredModelSettings,
  normalizeIncomingModelSettings,
  sanitizeCustomModelSettings,
  writeCustomRouteFile,
})
const {
  resolveConnectorMeta,
  getRouteCatalog,
  setRouteEnabledModels,
} = ROUTE_MODEL_MANAGER

// `classifyFailoverError` / `classifyAccountExhaustion` now live in
// src/worker/failover-classifier.mjs (zero-dependency, individually testable). They are bound here
// to the dispatcher's shared `failureTextOf` digest so every existing `classify*(report)` call site
// in runWorkerWithFallback keeps its original single-argument signature and behaviour.
const classifyFailoverErrorOf = (report) => classifyFailoverError(report, failureTextOf)
const classifyAccountExhaustionOf = (report) => classifyAccountExhaustion(report, failureTextOf)

// ---------- dispatch engine (src/worker/dispatcher.mjs) ----------
//
// Overlay / normalization / validation / failover-candidate / worker-output / parallel / pipeline
// helpers all live in src/worker/dispatcher.mjs now. Server-scope state is injected below instead of
// being closed over inside the module.
//
// `runWorker` and `runWorkerWithFallback` deliberately STAY in this file: they are the worker process
// adapter (spawn, watchdog, SIGINT + 3 s grace, process-tree kill, host verification) and
// scripts/test-v19.mjs §1 asserts that wiring here. The failover classifiers are imported from the
// extract module above and called through the local `classify*Of` wrappers. The dispatcher gets
// `runWorkerWithFallback` back through deps so every stage still dispatches through it.
const {
  clampContextWindowForRoute,
  clampThinkingEffortForRoute,
  buildBudgetOverlay,
  normalizeFallbackInput,
  normalizeParallelTasks,
  validateWorkerInput,
  watchdogOptionsOf,
  hasVerifyCommand,
  toFiniteNumber,
  toNonNegativeInt,
  failureTextOf,
  buildFallbackCandidates,
  orderCandidatesByHealth,
  failoverEligible,
  reportFinalStatus,
  maybeResumeTimeout,
  clampAutoResumeRounds,
  parseWorkerJsonOutput,
  runParallelTasks,
  runPipelineSingleStage,
  runPipelineParallelStage,
  runPipelineVerifyStage,
} = createWorkerDispatcher({
  ROUTES_DIR,
  CUSTOM_API_KIND,
  WATCHDOG_DEFAULT_STALL_TIMEOUT_MS,
  WATCHDOG_DEFAULT_SOFT_DEADLINE_MS,
  WATCHDOG_DEFAULT_GRACE_EXTENSION_MS,
  WATCHDOG_DEFAULT_MAX_TOOL_CALLS,
  VERIFY_DEFAULT_TIMEOUT_MS,
  VERIFY_MAX_AUTO_FIX_ROUNDS,
  resolveConnectorMeta,
  loadYaml,
  findPiAiEntryAst,
  findRouteEntryAst,
  listRoutes,
  shouldSkipRoute,
  selectHealthyCandidate,
  newJobId,
  recordDispatchHistory,
  runWorkerWithFallback,
  runHostVerification,
  createWorktreeForTask,
  syncAndCleanupWorktree,
  attributeParallelChanges,
  // Race mode (Best-of-N) hands the losing sub-jobs to the server's deep cancellation, so a lost
  // branch stops immediately instead of burning quota next to the winner.
  cancelJobDeep,
  quotaDeltaOf,
})

async function runWorkerWithFallback(input, opts = {}) {
  const options = (opts && typeof opts === 'object') ? opts : {}
  const jobId = options.jobId || newJobId()
  const baseInput = { ...(input || {}) }
  // One total attempt budget per dispatch: timeout-resume (up to 2) and verify auto-fix
  // (up to 3) used to be independent caps, so a single job could burn 2 + 3 = 5 extra
  // worker runs. Both loops now draw from this shared budget (default 4). A caller may
  // inject its own budget (e.g. a pipeline stage sharing one budget across stages).
  const attemptBudget = options.attemptBudget || createAttemptBudget({ maxTotalAttempts: 4 })
  const preJob = ACTIVE_JOBS.get(jobId)
  if (preJob && (preJob.cancelled || preJob.status === 'cancelled')) {
    const cancelledReport = {
      ok: false,
      cancelled: true,
      error: 'job cancelled',
      jobId,
      route: baseInput.route || 'auto',
      model: baseInput.model || null,
      toolCalls: 0,
      changed: [],
    }
    storeJobResult(jobId, cancelledReport)
    if (ACTIVE_JOBS.has(jobId)) finishJob(jobId, 'cancelled', cancelledReport)
    return cancelledReport
  }
  const candidates = buildFallbackCandidates(baseInput)
  let skippedCooldown = []
  if (!baseInput.dryRun && candidates.length) {
    const ordered = orderCandidatesByHealth(candidates)
    candidates.splice(0, candidates.length, ...ordered.ordered)
    skippedCooldown = ordered.skipped
  }
  const attempts = []
  let didFallback = false
  let currentInput = { ...baseInput }
  // Clamp warnings produced while switching candidate channels (a fallback route may support a
  // different effort ladder than the primary one); merged into the final report's warnings.
  const fallbackWarnings = []
  let report = await runWorker(currentInput, {
    jobId,
    reuseJob: !!options.reuseJob,
    keepActiveOnRetry: true,
    kind: options.kind || 'single',
  })
  const recordAttempt = (rep, inp) => {
    const ok = !!rep && rep.ok !== false
    const cls = ok ? null : classifyFailoverErrorOf(rep)
    const errorText = ok ? null : ((rep && (rep.error || (Array.isArray(rep.errors) && rep.errors[0]))) || null)
    const usedRoute = (rep && rep.route) || (inp && inp.route) || 'auto'
    // Route health: a success clears the channel's cooldown; a retryable upstream failure with
    // zero tool calls parks it so automatic failover stops preferring it for a while.
    if (ok) {
      ROUTE_HEALTH.markSuccess(usedRoute)
    } else if (
      cls
      && !(inp && inp.dryRun)
      && rep && rep.ok === false
      && !rep.cancelled
      && (rep.toolCalls || 0) === 0
    ) {
      ROUTE_HEALTH.markFailure(usedRoute, cls, errorText ? String(errorText) : null)
    }
    attempts.push({
      route: usedRoute,
      model: (rep && rep.model) || (inp && inp.model) || null,
      ok,
      reason: ok ? null : (cls || 'error'),
      error: errorText ? String(errorText) : null,
      durationMs: typeof (rep && rep.durationMs) === 'number' ? rep.durationMs : null,
    })
    return cls
  }
  let failReason = recordAttempt(report, currentInput)
  // Same-channel account failover, step 2: an attempt that died of 402 / 401 / quota before any
  // tool call may simply have used an account that ran dry or was revoked. Drain the channel's
  // account pool — rotate to the next account of the SAME channel and retry there — before the
  // request is handed to a different channel (which costs the model and the session affinity).
  // Only when no other account is usable does the ordinary cross-channel failover below run.
  // QwenWork is pooled the same way as WorkBuddy / Trae (its active account lives in
  // `.credentials.yaml`, its pool in `.qwenwork-pool.json`).
  if (failoverEligible(baseInput, report) && classifyAccountExhaustionOf(report)) {
    const routeKey = String(currentInput.route || '').trim().toLowerCase()
    const pooledRoute = routeKey === 'workbuddy' || routeKey === 'trae' || routeKey === 'qwenwork'
    if (pooledRoute) {
      const accountReason = classifyAccountExhaustionOf(report)
      // Bounded by the pool size in practice; the cap only guarantees the loop cannot spin.
      const maxAccountRetries = 8
      const tried = new Set()
      for (let round = 0; round < maxAccountRetries; round += 1) {
        if (!failoverEligible(baseInput, report) || !classifyAccountExhaustionOf(report)) break
        const liveJob = ACTIVE_JOBS.get(jobId)
        if (liveJob && (liveJob.cancelled || liveJob.status === 'cancelled')) break
        let rotated = null
        try {
          rotated = routeKey === 'qwenwork'
            ? await rotateSameRouteQwenworkAccount(tried)
            : rotateSameRouteAccount(routeKey, tried)
        } catch (err) { warnPath('rotateSameRouteAccount', err) }
        if (!rotated) {
          // Nothing else to rotate to on this channel: let the cross-channel path handle it.
          failReason = classifyAccountExhaustionOf(report) || accountReason || failReason
          break
        }
        const retryInput = { ...currentInput }
        delete retryInput.sessionId
        if (liveJob) {
          liveJob.fallbackUsed = true
          liveJob.lastEvent = `同通道账号轮换(${accountReason}) → ${rotated.accountName || rotated.accountId}`
        }
        didFallback = true
        currentInput = retryInput
        report = await runWorker(currentInput, {
          jobId,
          reuseJob: true,
          keepActiveOnRetry: true,
          kind: options.kind || 'single',
        })
        const nextReason = recordAttempt(report, currentInput)
        failReason = failoverEligible(baseInput, report)
          ? (nextReason || classifyAccountExhaustionOf(report))
          : null
      }
    }
  }
  if (candidates.length && failoverEligible(baseInput, report) && failReason) {
    for (const cand of candidates) {
      const liveJob = ACTIVE_JOBS.get(jobId)
      if (liveJob && (liveJob.cancelled || liveJob.status === 'cancelled')) break
      const retryInput = { ...baseInput }
      delete retryInput.sessionId
      retryInput.route = cand.route
      if (cand.model) {
        retryInput.model = cand.model
        // Never carry the primary channel's effort onto a candidate that does not declare it
        // (e.g. fallback to trae/mimo-v2.6-flash): clamp against the candidate's own metadata,
        // and drop the flag entirely when that model has no thinking-effort axis at all.
        const effort = clampThinkingEffortForRoute(cand.route, cand.model, cand.thinkingEffort || baseInput.thinkingEffort)
        if (effort.clamped && effort.warning) fallbackWarnings.push(effort.warning)
        if (effort.thinkingEffort) retryInput.thinkingEffort = effort.thinkingEffort
        else delete retryInput.thinkingEffort
      } else {
        delete retryInput.model
        delete retryInput.thinkingEffort
        delete retryInput.contextWindow
      }
      const candMeta = resolveConnectorMeta(cand.route).meta
      const noCtx = !!(candMeta && candMeta.supportsContextOverride === false)
      const nextCtx = typeof cand.contextWindow === 'number' ? cand.contextWindow : baseInput.contextWindow
      if (noCtx || nextCtx === undefined || nextCtx === null) delete retryInput.contextWindow
      else retryInput.contextWindow = nextCtx
      if (liveJob) {
        liveJob.route = cand.route
        liveJob.model = cand.model || null
        liveJob.fallbackUsed = true
        liveJob.lastEvent = `故障切换(${failReason}) → ${cand.route}/${cand.model || 'default'}`
      }
      didFallback = true
      currentInput = retryInput
      report = await runWorker(currentInput, {
        jobId,
        reuseJob: true,
        keepActiveOnRetry: true,
        kind: options.kind || 'single',
      })
      const nextCls = recordAttempt(report, currentInput)
      if (!failoverEligible(baseInput, report)) break
      const nextReason = nextCls || classifyFailoverErrorOf(report)
      if (!nextReason) break
      failReason = nextReason
    }
  }

  // Hard timeout with substantial progress: hand the SAME session one more bounded chance to
  // finish the wrap-up before we give up. The resume engine gates on hard_timeout +
  // progress + sessionId + budget, so soft stalls and tool-budget overruns are never retried.
  // This runs BEFORE host verification so a successfully resumed report still gets verified.
  const resumed = await maybeResumeTimeout({
    input: baseInput,
    report,
    runWorker,
    jobId,
    kind: options.kind || 'single',
    getLiveJob: () => ACTIVE_JOBS.get(jobId),
    attemptBudget,
  })
  const resumeRounds = resumed.resumeRounds
  const resumeHistory = resumed.resumeHistory
  const resumeMaxRounds = resumed.maxRounds || resumeRounds
  report = resumed.report
  if (resumeRounds > 0) {
    const liveForResume = ACTIVE_JOBS.get(jobId)
    if (liveForResume) {
      liveForResume.lastEvent = `硬超时自动接力收尾 (${resumeRounds}/${resumeMaxRounds})`
    }
  }
  const finalReport = { ...report }
  if (resumeRounds > 0) {
    finalReport.resumeRounds = resumeRounds
    finalReport.resumeHistory = resumeHistory
  }
  if (didFallback) {
    finalReport.fallbackUsed = true
    finalReport.attempts = attempts
  }
  if (skippedCooldown.length) finalReport.skippedCooldown = skippedCooldown
  finalReport.jobId = jobId
  if (!finalReport.route) finalReport.route = currentInput.route || 'auto'
  if (!finalReport.model && currentInput.model) finalReport.model = currentInput.model
  if (fallbackWarnings.length) {
    const existingWarnings = Array.isArray(finalReport.warnings) ? finalReport.warnings : []
    finalReport.warnings = [...existingWarnings, ...fallbackWarnings]
  }

  // ---------- host-side verification (+ bounded auto-repair) ----------
  // The worker runs inside a restricted sandbox where `spawn` is refused (EPERM), so a test
  // command has to run HERE, in the host process. Only a run that actually succeeded is verified
  // (there is nothing to check after a failure), and never in dryRun (nothing was built).
  if (!baseInput.dryRun && finalReport.ok !== false && hasVerifyCommand(baseInput.verifyCmd)) {
    const verifyTimeoutMs = toNonNegativeInt(baseInput.verifyTimeoutMs, VERIFY_DEFAULT_TIMEOUT_MS) || VERIFY_DEFAULT_TIMEOUT_MS
    const autoFixRounds = Math.min(
      VERIFY_MAX_AUTO_FIX_ROUNDS,
      toNonNegativeInt(baseInput.autoFixRounds, 0) || 0,
    )
    const liveForVerify = ACTIVE_JOBS.get(jobId)
    if (liveForVerify) liveForVerify.lastEvent = '宿主侧验证中（host verification）'
    let verified = null
    try {
      verified = await runVerifyAndAutoFix({
        workDir: baseInput.workDir,
        verifyCmd: baseInput.verifyCmd,
        verifyTimeoutMs,
        autoFixRounds,
        initialReport: finalReport,
        attemptBudget,
        // Auto-repair resumes the SAME worker session, so the fix prompt only has to describe what
        // broke — the agent already holds the context of what it just wrote.
        resumeWorker: async ({ sessionId, task }) => {
          const fixInput = { ...baseInput, task, sessionId }
          delete fixInput.taskFile
          const liveForFix = ACTIVE_JOBS.get(jobId)
          if (liveForFix) liveForFix.lastEvent = '验证未通过，自动返工中（auto-fix round）'
          return runWorker(fixInput, {
            jobId,
            reuseJob: true,
            keepActiveOnRetry: true,
            kind: options.kind || 'single',
          })
        },
      })
    } catch (err) {
      verified = {
        report: finalReport,
        verification: { ok: false, error: String(err && err.message || err), commands: [] },
        fixRounds: 0,
      }
    }
    if (verified && verified.report && typeof verified.report === 'object') {
      Object.assign(finalReport, verified.report)
    }
    finalReport.verification = verified ? verified.verification : null
    finalReport.fixRounds = verified ? verified.fixRounds : 0
    if (verified && verified.verification && verified.verification.ok === false) {
      finalReport.ok = false
      finalReport.error = finalReport.error || 'host verification failed'
    }
    // The merge above may carry the resumed worker's own jobId/route; this dispatch keeps both.
    finalReport.jobId = jobId
    if (!finalReport.route) finalReport.route = currentInput.route || 'auto'
    // Auto-fix resumes are a different mechanism; keep the timeout-resume bookkeeping intact.
    if (resumeRounds > 0) {
      finalReport.resumeRounds = resumeRounds
      finalReport.resumeHistory = resumeHistory
    }
  }

  storeJobResult(jobId, finalReport)
  const liveJob = ACTIVE_JOBS.get(jobId)
  if (liveJob) syncJobBadgesFromReport(liveJob, finalReport)
  if (liveJob) finishJob(jobId, reportFinalStatus(finalReport), finalReport)
  if (finalReport.ok !== false) ROUTE_HEALTH.markSuccess(finalReport.route || currentInput.route)
  // finishJob() already persists the finished snapshot; this covers the job that was never
  // registered (dryRun) or was closed by an earlier attempt, so the final report still lands
  // on disk for Job 持久化恢复.
  try {
    persistJob(liveJob || {
      jobId,
      kind: options.kind || 'single',
      role: baseInput.role || null,
      route: finalReport.route || null,
      model: finalReport.model || null,
      workDir: baseInput.workDir || null,
      taskSummary: summarizeTask(baseInput),
      startedAtMs: Date.now(),
      startedAt: new Date().toISOString(),
      finishedAtMs: Date.now(),
      finishedAt: new Date().toISOString(),
      status: reportFinalStatus(finalReport),
      toolCalls: typeof finalReport.toolCalls === 'number' ? finalReport.toolCalls : 0,
      lastEvent: '',
      sessionId: finalReport.sessionId || null,
    }, finalReport)
  } catch (err) { warnPath('runWorkerWithFallback.persistJob', err) }
  return finalReport
}

async function runWorker(input, opts = {}) {
  const options = (opts && typeof opts === 'object') ? opts : {}
  const attemptStartedMs = Date.now()
  const {
    task, taskFile, workDir, sessionId, route, model, thinkingEffort, contextWindow,
    dryRun, noContract, timeoutMs,
    stallTimeoutMs, softDeadlineMs, graceExtensionMs, maxToolCalls,
  } = input || {}
  // Context-window clamp warnings are collected here and merged into whatever report this
  // dispatch ends up returning (success, cancellation or spawn failure), never blocking the run.
  const contextWindowWarnings = []
  // The requested thinking effort may exceed what the target model declares (`medium` on a
  // low|high|max model, or an effort inherited from a fallback candidate). Clamp it locally —
  // the worker would otherwise reject the flag and kill the run with zero tool calls.
  const effortClamp = clampThinkingEffortForRoute(route, model, thinkingEffort)
  const effectiveEffort = effortClamp.thinkingEffort
  if (effortClamp.clamped && effortClamp.warning) contextWindowWarnings.push(effortClamp.warning)
  // Same-channel account failover, step 1: point the pool's rotation at a usable account
  // BEFORE the worker reads it. A pool whose current account expired or ran dry would
  // otherwise be selected again and fail exactly like the previous attempt. A healthy (or
  // absent) rotation is left untouched, so this is a no-op in the common case.
  if (!dryRun && (route === 'workbuddy' || route === 'trae')) {
    try {
      const rotation = ensureHealthyPoolRotation(route)
      if (rotation && rotation.rotated) invalidateQuotaSnapshot()
    } catch (err) { warnPath('ensureHealthyPoolRotation', err) }
  }
  // QwenWork keeps its active account in `.credentials.yaml` and its rotation in the pool file, so
  // the same "never dispatch on a spent / expired account" check has to go through the async pool
  // rotation (it has to rewrite the credential record).
  if (!dryRun && route === 'qwenwork') {
    try {
      const rotation = await ensureHealthyQwenworkRotation()
      if (rotation && rotation.switched) invalidateQuotaSnapshot()
    } catch (err) { warnPath('ensureHealthyQwenworkRotation', err) }
  }
  const clampedTimeout = Math.min(7200000, Math.max(10000, Number(timeoutMs) || 600000))
  const wd = watchdogOptionsOf(input)
  // `dryRun` never reaches a model, so neither the host watchdog nor the worker's stall breaker is
  // armed: a hard timeout there could only fight the worker's own dry-run validation.
  const watchdogEnabled = !dryRun
  // WORKER_MODE === 'node' runs the bundled cross-platform dsh-worker.mjs on process.execPath,
  // which needs no PowerShell (Windows/macOS/Linux). An explicit NEON_DSH_WORKER=*.ps1 keeps
  // the original PowerShell invocation so existing DSH desktop setups are unaffected.
  const nodeWorker = WORKER_MODE === 'node'
  const args = nodeWorker
    ? [WORKER_SCRIPT]
    : ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WORKER_SCRIPT]
  // PowerShell params stay PascalCase while the .mjs runner takes kebab-case, so both share
  // one helper instead of duplicating every flag.
  const toKebab = (name) => name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
  const pushValueArg = (name, value) => {
    if (value === undefined || value === null || value === '') return
    args.push(nodeWorker ? '--' + toKebab(name) : '-' + name, String(value))
  }
  const pushSwitchArg = (name) => {
    args.push(nodeWorker ? '--' + toKebab(name) : '-' + name)
  }
  pushValueArg('WorkDir', workDir)
  let tmpTaskFile = null
  let tmpOverlayFile = null
  let tmpStatusFile = null
  if (taskFile) {
    pushValueArg('TaskFile', taskFile)
  } else if (task) {
    tmpTaskFile = path.join(os.tmpdir(), `neon-dsh-task-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.md`)
    fs.writeFileSync(tmpTaskFile, task, 'utf8')
    pushValueArg('TaskFile', tmpTaskFile)
  }
  const cleanup = () => {
    if (tmpTaskFile) { try { fs.unlinkSync(tmpTaskFile) } catch (err) { warnPath('cleanup.tmpTaskFile', err) } }
    if (tmpOverlayFile) { try { fs.unlinkSync(tmpOverlayFile) } catch (err) { warnPath('cleanup.tmpOverlayFile', err) } }
  }
  if (sessionId) pushValueArg('SessionId', sessionId)
  if (route) pushValueArg('Route', route)
  if (model) pushValueArg('Model', model)
  if (effectiveEffort) pushValueArg('ThinkingEffort', effectiveEffort)
  if (noContract) pushSwitchArg('NoContract')
  if (dryRun) pushSwitchArg('DryRun')
  // The watchdog flags only exist on the bundled .mjs runner; dsh-worker.ps1 has no equivalents and
  // would reject them as unknown parameters, so they are sent only in node mode.
  if (nodeWorker) {
    pushValueArg('TimeoutMs', clampedTimeout)
    if (!dryRun) {
      // 0 is a legal, deliberate "disabled" value for the stall breaker and the tool-call budget.
      pushValueArg('StallTimeoutMs', wd.stallTimeoutMs)
      pushValueArg('SoftDeadlineMs', wd.softDeadlineMs)
      pushValueArg('GraceExtensionMs', wd.graceExtensionMs)
      pushValueArg('MaxToolCalls', wd.maxToolCalls)
    }
  }

  if (typeof contextWindow === 'number' && contextWindow > 0) {
    if (!model) {
      cleanup()
      return { ok: false, error: 'contextWindow requires model' }
    }
    const { meta } = resolveConnectorMeta(route)
    if (!route || route === 'auto' || (meta && meta.supportsContextOverride === false)) {
      cleanup()
      return { ok: false, error: `contextWindow override is not supported for route '${route || 'auto'}'` }
    }
    // A window above the channel's physical ceiling is a guaranteed upstream 400, so clamp it
    // locally and keep the dispatch alive with a warning instead of failing the whole run.
    const clampedCtx = clampContextWindowForRoute(route, contextWindow)
    const effectiveContextWindow = clampedCtx.contextWindow
    if (clampedCtx.clamped && clampedCtx.warning) contextWindowWarnings.push(clampedCtx.warning)
    try {
      const text = buildBudgetOverlay(route, model, effectiveContextWindow)
      tmpOverlayFile = path.join(os.tmpdir(), `neon-dsh-overlay-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.yml`)
      fs.writeFileSync(tmpOverlayFile, text, 'utf8')
      pushValueArg('OverlayFile', tmpOverlayFile)
    } catch (err) {
      cleanup()
      return { ok: false, error: String(err && err.message || err) }
    }
  }

  // ---------- live job registration ----------
  const wantsQuota = !dryRun
  let jobId = options.jobId || null
  let job = null
  if (jobId && (options.reuseJob || ACTIVE_JOBS.has(jobId))) {
    job = ACTIVE_JOBS.get(jobId) || null
  }
  if (!job) {
    jobId = jobId || newJobId()
    job = ACTIVE_JOBS.get(jobId) || null
  }
  if (job) {
    if (job.cancelled || job.status === 'cancelled') {
      cleanup()
      const cancelledReport = {
        ok: false,
        cancelled: true,
        error: 'job cancelled',
        jobId,
        route: route || 'auto',
        model: model || null,
        toolCalls: 0,
        changed: [],
        durationMs: 0,
      }
      if (!options.keepActiveOnRetry) finishJob(jobId, 'cancelled', cancelledReport)
      return cancelledReport
    }
    if (job.statusFile) { try { fs.unlinkSync(job.statusFile) } catch (err) { warnPath('runWorker.statusFileCleanup', err) } }
    if (!job.startedAtMs) job.startedAtMs = Date.now()
    if (!job.startedAt) job.startedAt = new Date(job.startedAtMs).toISOString()
    job.kind = job.kind || options.kind || 'single'
    job.role = (input && input.role) || job.role || null
    job.route = route || 'auto'
    job.model = model || null
    job.workDir = workDir || job.workDir || null
    job.taskSummary = summarizeTask(input)
    job.status = 'running'
    job.toolCalls = 0
    job.lastEvent = '启动 worker...'
    job.sessionId = null
    job.child = null
    job.statusFile = null
  } else {
    job = registerJob({
      jobId,
      kind: options.kind || 'single',
      role: (input && input.role) || null,
      route: route || 'auto',
      model: model || null,
      workDir: workDir || null,
      taskSummary: summarizeTask(input),
      startedAtMs: Date.now(),
      startedAt: new Date().toISOString(),
      status: 'running',
      toolCalls: 0,
      lastEvent: '启动 worker...',
      sessionId: null,
      child: null,
      statusFile: null,
    })
  }
  if (!dryRun) {
    try {
      tmpStatusFile = path.join(os.tmpdir(), `neon-dsh-status-${jobId}.json`)
      job.statusFile = tmpStatusFile
      pushValueArg('StatusFile', tmpStatusFile)
    } catch (err) {
      warnPath('runWorker.statusFile', err)
      tmpStatusFile = null
      job.statusFile = null
    }
  }

  // ---------- quota before (best effort, never blocks long) ----------
  const quotaBefore = wantsQuota ? await sampleRouteQuotaNumber(route) : null
  if (job.cancelled || job.status === 'cancelled') {
    cleanup()
    const cancelledReport = {
      ok: false,
      cancelled: true,
      error: 'job cancelled',
      jobId,
      route: route || 'auto',
      model: model || null,
      toolCalls: 0,
      changed: [],
      durationMs: Math.max(0, Date.now() - attemptStartedMs),
      quotaBefore,
      quotaAfter: null,
      quotaDelta: null,
    }
    if (contextWindowWarnings.length) cancelledReport.warnings = [...contextWindowWarnings]
    if (!options.keepActiveOnRetry) finishJob(jobId, 'cancelled', cancelledReport)
    return cancelledReport
  }

  let pollTimer = null
  // The real child-process execution lives in this inner function so it can be run under the
  // process-wide concurrency gate. Non-dryRun dispatches are gated, so a burst of parallel
  // tools/call dispatches cannot fork more than `NEON_DSH_MAX_CONCURRENCY` workers at once.
  async function spawnAndWait() {
  const dshBin = resolveDshBin()
  // Fast two-hop path (MCP server -> dsh CLI): run dsh-worker in-process instead of spawning a
  // middle `node scripts/dsh-worker.mjs` process. Set NEON_DSH_SPAWN_WORKER=1 to force legacy mode.
  if (nodeWorker && !process.env.NEON_DSH_WORKER && shouldUseInProcessWorker()) {
    const abortCtrl = new AbortController()
    job.child = { kill: () => abortCtrl.abort('cancelled') }
    job.lastEvent = 'worker 已启动 (in-process)'
    try {
      return await runWorkerInProcess(
        {
          workDir,
          task: tmpTaskFile ? undefined : task,
          taskFile: tmpTaskFile || taskFile,
          sessionId,
          route,
          model,
          thinkingEffort: effectiveEffort,
          contextWindow,
          overlayFile: tmpOverlayFile,
          noContract,
          dryRun,
          timeoutMs: clampedTimeout,
          softDeadlineMs: wd.softDeadlineMs,
          graceExtensionMs: wd.graceExtensionMs,
          stallTimeoutMs: wd.stallTimeoutMs,
          maxToolCalls: wd.maxToolCalls,
        },
        {
          routesDir: ROUTES_DIR,
          dataDir: DATA_DIR,
          desktopHome: DESKTOP_HOME,
          dshHome: EFFECTIVE_DSH_HOME,
          dshRoot: DSH_ROOT,
          dshBin: dshBin.found ? dshBin.binPath : undefined,
          statusFile: tmpStatusFile,
          signal: abortCtrl.signal,
          onProgress: (p) => {
            if (!p || typeof p !== 'object') return
            if (typeof p.toolCalls === 'number') job.toolCalls = p.toolCalls
            if (typeof p.lastEvent === 'string' && p.lastEvent) job.lastEvent = p.lastEvent
            if (typeof p.sessionId === 'string' && p.sessionId) job.sessionId = p.sessionId
          },
        },
      )
    } catch (err) {
      return {
        ok: false,
        error: String(err && err.message || err),
        cancelled: abortCtrl.signal.aborted,
        toolCalls: job.toolCalls || 0,
      }
    } finally {
      job.child = null
      cleanup()
    }
  }
  let child = null
  try {
    child = spawn(nodeWorker ? process.execPath : POWER_SHELL, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NEON_DSH_ROUTES: ROUTES_DIR,
        NEON_DSH_DATA_DIR: DATA_DIR,
        NEON_DSH_DESKTOP_HOME: DESKTOP_HOME,
        NEON_DSH_DSH_HOME: EFFECTIVE_DSH_HOME,
        NEON_DSH_ROOT: DSH_ROOT,
        ...(dshBin.found ? { NEON_DSH_BIN: dshBin.binPath } : {}),
      },
    })
  } catch (err) {
    cleanup()
    const spawnErrReport = {
      ok: false,
      error: String(err && err.message || err),
      jobId,
      route: route || 'auto',
      model: model || null,
      cancelled: false,
      toolCalls: 0,
      durationMs: Math.max(0, Date.now() - attemptStartedMs),
      quotaBefore,
      quotaAfter: null,
      quotaDelta: null,
    }
    if (contextWindowWarnings.length) spawnErrReport.warnings = [...contextWindowWarnings]
    if (!options.keepActiveOnRetry) finishJob(jobId, 'failed', spawnErrReport)
    return spawnErrReport
  }
  job.child = child
  job.lastEvent = 'worker 已启动'

  // ---------- watchdog (src/worker/watchdog.mjs) ----------
  // The worker reports its own progress through the status file, but a run that never emits
  // anything at all cannot report itself dead. The host-side watchdog covers exactly that plus the
  // two budget failures: 0 tool calls with no progress (`stall_timeout`), a tool loop that runs
  // past `maxToolCalls` (`budget_exceeded`), and the blind hard-timeout guillotine (grace).
  // `requestWorkerKill` is assigned inside the run promise, where the kill escalation lives.
  let requestWorkerKill = null
  const watchdog = watchdogEnabled
    ? createWorkerWatchdog({
        timeoutMs: clampedTimeout,
        softDeadlineMs: wd.softDeadlineMs,
        graceExtensionMs: wd.graceExtensionMs,
        stallTimeoutMs: wd.stallTimeoutMs,
        maxToolCalls: wd.maxToolCalls,
        onSoftDeadline: (info) => {
          job.lastEvent = `接近硬超时，剩余约 ${info.remainingMs}ms${info.active ? '（仍在输出，已自动宽限）' : ''}`
        },
        onKill: (info) => {
          job.lastEvent = `watchdog 中止 worker：${info.reason}`
          if (typeof requestWorkerKill === 'function') requestWorkerKill(info.reason)
        },
      })
    : null

  pollTimer = null
  if (job.statusFile) {
    pollTimer = setInterval(() => {
      readJobStatusFile(job)
      // Feed the watchdog the worker's own counters: a growing tool-call total or a new phase label
      // is real progress, so an agent that keeps calling tools is never mistaken for a dead run.
      if (watchdog) {
        watchdog.recordActivity({ toolCalls: job.toolCalls || 0, lastEvent: job.lastEvent || '' })
        watchdog.check()
      }
    }, JOB_POLL_INTERVAL_MS)
    if (pollTimer && typeof pollTimer.unref === 'function') pollTimer.unref()
  }

  const childOutcome = await new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let killed = false
    let killReason = ''
    let escalateTimer = null
    let settled = false

    // Ask a killed worker to flush its recovered report before the process tree is torn down:
    // dsh-worker.mjs turns SIGINT into an `interrupted` report carrying the partial work
    // (`partialWorkRecovered`), which beats a bare "produced no JSON output" failure every time.
    requestWorkerKill = (reason) => {
      if (killed) return
      killed = true
      killReason = String(reason || 'hard_timeout')
      if (!nodeWorker) {
        // PowerShell worker: no graceful report on the way out, kill the tree directly.
        killProcessTree(child)
        return
      }
      try { child.kill('SIGINT') } catch (err) { warnPath('requestWorkerKill.SIGINT', err) }
      escalateTimer = setTimeout(() => { killProcessTree(child) }, WATCHDOG_KILL_GRACE_MS)
      if (escalateTimer && typeof escalateTimer.unref === 'function') escalateTimer.unref()
    }

    // Last-resort backstop: without a watchdog (dryRun) it is the plain hard timeout; with one it
    // sits behind the watchdog's own deadline + the maximum grace it can ever grant.
    const backstop = setTimeout(
      () => requestWorkerKill('hard_timeout'),
      watchdogEnabled ? clampedTimeout + wd.graceExtensionMs + 10_000 : clampedTimeout,
    )
    if (backstop && typeof backstop.unref === 'function') backstop.unref()

    if (watchdog) watchdog.start()

    // Attach the kill/park bookkeeping to whatever report this run produces.
    const finish = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(backstop)
      if (escalateTimer) clearTimeout(escalateTimer)
      const snapshot = watchdog ? watchdog.stop() : null
      cleanup()
      const reason = killReason || (snapshot && snapshot.killReason) || ''
      const killClass = classifyWatchdogKill(reason)
      resolve({
        ...payload,
        killed: !!(killed || (snapshot && snapshot.killed)),
        killReason: reason || null,
        killClass: killClass || null,
        stallDetected: killClass === 'stall_timeout',
        budgetExceeded: killClass === 'budget_exceeded',
        ...(snapshot === null ? {} : {
          watchdog: {
            timeoutMs: snapshot.timeoutMs,
            softDeadlineMs: snapshot.softDeadlineMs,
            graceExtensionMs: snapshot.graceExtensionMs,
            stallTimeoutMs: snapshot.stallTimeoutMs,
            maxToolCalls: snapshot.maxToolCalls,
            toolCalls: snapshot.toolCalls,
            elapsedMs: snapshot.elapsedMs,
            graceUsedMs: snapshot.graceUsedMs,
            killReason: snapshot.killReason,
          },
        }),
      })
    }

    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8')
      if (watchdog) watchdog.recordActivity({ bytes: d.length })
    })
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8')
      if (watchdog) watchdog.recordActivity({ bytes: d.length })
    })
    child.on('error', (err) => {
      finish({ ok: false, error: String(err), stderr })
    })
    child.on('close', (code) => {
      if (stderr) process.stderr.write(stderr)
      const trimmed = stdout.trim()
      const parsed = parseWorkerJsonOutput(stdout)
      if (parsed) {
        finish({ ...parsed, killed, exitCode: parsed.exitCode ?? code })
      } else {
        finish({
          ok: false,
          exitCode: code,
          killed,
          error: killed ? 'worker timed out' : 'worker produced no JSON output',
          // The live job tracker still knows what the worker did before stdout got mangled:
          // keep it so a finished run is never reported as "0 tool calls / no session".
          sessionId: job.sessionId || null,
          toolCalls: job.toolCalls || 0,
          rawStdout: trimmed.slice(0, 2000),
          stderrTail: stderr.slice(-2000),
        })
      }
    })
  })
    return childOutcome
  } // end spawnAndWait

  const outcome = !dryRun
    ? await getGlobalConcurrencyGate().run(() => spawnAndWait())
    : await spawnAndWait()

  if (pollTimer) clearInterval(pollTimer)
  if (job.statusFile) readJobStatusFile(job)

  let finalStatus = 'done'
  if (job.status === 'cancelled') finalStatus = 'cancelled'
  else if (outcome && outcome.killed) finalStatus = 'timeout'
  else if (!outcome || outcome.ok === false || outcome.error) finalStatus = 'failed'
  if (!options.keepActiveOnRetry) finishJob(jobId, finalStatus)

  // ---------- quota after ----------
  const quotaAfter = wantsQuota ? await sampleRouteQuotaNumber((outcome && outcome.route) || route) : null
  const quotaDelta = quotaDeltaOf(quotaBefore, quotaAfter)

  const report = { ...outcome }
  report.jobId = jobId
  if (!report.route) report.route = route || 'auto'
  if (!report.model && model) report.model = model
  report.toolCalls = typeof report.toolCalls === 'number' ? report.toolCalls : (job.toolCalls || 0)
  report.cancelled = finalStatus === 'cancelled' || report.cancelled === true
  if (typeof report.durationMs !== 'number') report.durationMs = Math.max(0, Date.now() - attemptStartedMs)
  report.quotaBefore = quotaBefore
  report.quotaAfter = quotaAfter
  report.quotaDelta = quotaDelta
  if (contextWindowWarnings.length) {
    const existingWarnings = Array.isArray(report.warnings) ? report.warnings : []
    report.warnings = [...existingWarnings, ...contextWindowWarnings]
  }
  // An interrupted / killed worker can return ok:false with an empty error (e.g. the SIGINT
  // path hands back a partial report without one). Fill in a human-readable reason so a failed
  // record persisted to jobs/*.json never lands with a blank error field.
  if (report.ok === false && !report.error && (report.interrupted === true || report.killed === true || report.killReason)) {
    const reason = report.killReason || 'worker timed out'
    report.error = report.partialWorkRecovered
      ? `${reason} (partial work recovered)`
      : reason
  }
  return report
}

// ---------- tools ----------

const UI_META = {
  ui: { resourceUri: UI_RESOURCE_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'MultiModel', hideFloatingComposer: true },
      { type: 'global', title: 'MultiModel' },
    ],
  },
}

const APP_ONLY_META = {
  ui: { visibility: ['app'] },
}

// Shared JSON schema for one orchestration stage (planner / executor / reviewer).
// `null` is the legal "let the main model decide" value, so the schema accepts an object or null.
function orchestrationRoleSchema(label) {
  return {
    description: `${label} 阶段默认使用的通道与模型；传 null 表示该阶段交由大模型自动选择。`,
    anyOf: [
      {
        type: 'object',
        properties: {
          route: { type: 'string', description: '通道 route id，必须是已启用且存在的通道。' },
          model: { type: 'string', description: '模型 id，必须在「账号与模型」中已启用。' },
          thinkingEffort: { type: 'string', description: '思考强度：minimal / low / medium / high / xhigh / max。' },
          contextWindow: { type: 'integer', description: '上下文窗口（tokens），仅对支持覆盖的通道生效。' },
        },
        required: ['route', 'model'],
        additionalProperties: false,
      },
      { type: 'null' },
    ],
  }
}

const TOOLS = createTools({
  UI_META,
  ORCHESTRATION_PRESETS,
  orchestrationRoleSchema,
  CUSTOM_API_PROTOCOLS,
  APP_ONLY_META,
})

// ---------- MCP tool dispatch (src/mcp/tool-router.mjs) ----------
// Every tool branch now lives in src/mcp/tool-router.mjs. The four tools that used to bypass the
// router through a `callHostTool` backdoor - multimodel_pipeline, deepseek_manage_models,
// deepseek_accounts and the neon_dsh_state / accountsOpenBrowser fallback - are routed there too;
// the concrete dependencies (pipeline engine + stage executors + job persistence, account helpers)
// are injected below instead of a catch-all dispatcher.
const { callTool } = createToolRouter({
  newJobId,
  registerJob,
  finishJob,
  storeJobResult,
  cancelJobDeep,
  summarizeTask,
  recordDispatchHistory,
  jobsSnapshot,
  getJobPublicById,
  waitForJob,
  ACTIVE_JOBS,
  JOB_RESULTS,
  // Pipeline engine + stage executors + persistence (previously reached via callHostTool).
  normalizePipelineSpec,
  runPipeline,
  persistJob,
  runPipelineSingleStage,
  runPipelineParallelStage,
  runPipelineVerifyStage,
  warnPath,
  ROUTE_HEALTH,
  listRoutes,
  readPanelState,
  writePanelState,
  describeRuntime,
  getOrchestrationState,
  updateOrchestrationState,
  listOrchestrationPresets,
  saveOrchestrationPreset,
  deleteOrchestrationPreset,
  ORCHESTRATION_PRESETS,
  ORCHESTRATION_ROLE_NAMES,
  buildUsageStats,
  getQuota: getQuotaCached,
  getRouteCatalog,
  setRouteEnabledModels,
  checkConnectors,
  updateConnectors,
  runSyncRoutes,
  // 直连连接器拉取最新模型目录（可选依赖：旧宿主未接线时 tool-router 会安全跳过）。
  refreshConnectorModels: (route) => refreshConnectorCatalog(route, {
    dshHome: effectiveDshHome(),
    routesDir: ROUTES_DIR,
    channelsFile: CHANNELS_FILE,
    yaml: loadYaml(),
    routeFile: path.join(ROUTES_DIR, `${String(route || '').trim().toLowerCase()}.yml`),
    pluginRoot: __dirname,
    findRouteEntryAst,
    withRoutesLockSync,
    writeTextAtomic,
    // 这三个通道文件读写助手由 model-manager 工厂持有（同 CUSTOM_PROVIDER_STORE 的转发写法），
    // server.mjs 顶层没有同名标识符，这里按请求时转发。
    backupRoutesFile: (...args) => ROUTE_MODEL_MANAGER.backupRoutesFile(...args),
    readChannelsDocRaw: (...args) => ROUTE_MODEL_MANAGER.readChannelsDocRaw(...args),
    writeChannelsFileAtomic: (...args) => ROUTE_MODEL_MANAGER.writeChannelsFileAtomic(...args),
  }),
  listCustomProviders,
  scanCustomProvider,
  saveCustomProvider,
  deleteCustomProvider,
  collectAccounts,
  saveApiKey,
  qwenworkLogin,
  switchQwenworkAccount,
  removeAccount,
  launchLogin,
  saveConnectorCredential,
  accountsOAuthStart,
  accountsOAuthPoll,
  accountsSyncDesktop,
  accountsOpenBrowser,
  checkinHome,
  getCheckinStatus,
  getCheckinStatusReport,
  runAllCheckins,
  toFiniteNumber,
  normalizeFallbackInput,
  normalizeParallelTasks,
  validateWorkerInput,
  runWorkerWithFallback,
  runParallelTasks,
})


// ---------- resources (MCP Apps) ----------

function listResources() {
  return {
    resources: [
      {
        uri: UI_RESOURCE_URI,
        name: 'multimodel_panel',
        description: 'Antigravity Connect MultiModel route/model picker, quota display and dispatch panel',
        mimeType: RESOURCE_MIME,
      },
    ],
  }
}

function readResource(uri) {
  if (uri !== UI_RESOURCE_URI) {
    throw new Error(`Unknown resource: ${uri}`)
  }
  // The panel is assembled at runtime from `resources/panel/` (shell.html + styles.css + js/*.js)
  // by src/ui/panel-loader.mjs, which falls back to the monolithic `resources/panel.html` when the
  // modular directory is incomplete. Re-assembling on every read keeps the panel editable without
  // a restart; the loader only touches a handful of small files.
  const text = loadPanelHtml({
    baseDir: BASE_DIR,
    panelDir: PANEL_DIR,
    fallbackHtmlPath: PANEL_PATH,
  })
  return {
    contents: [
      {
        uri: UI_RESOURCE_URI,
        mimeType: RESOURCE_MIME,
        text,
        _meta: { ui: { prefersBorder: true } },
      },
    ],
  }
}

// ---------- JSON-RPC loop ----------

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try { msg = JSON.parse(trimmed) } catch { return }

  const { id, method, params } = msg

  if (method === 'initialize') {
    ok(id, {
      protocolVersion: (params && params.protocolVersion) || PROTOCOL_VERSION,
      capabilities: {
        tools: {},
        resources: {},
        extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [RESOURCE_MIME] } },
      },
      serverInfo: SERVER_INFO,
    })
    return
  }
  if (method && method.startsWith('notifications/')) return
  if (method === 'ping') { ok(id, {}); return }
  if (method === 'logging/setLevel') { ok(id, {}); return }
  if (method === 'prompts/list') { ok(id, { prompts: [] }); return }
  if (method === 'tools/list') {
    ok(id, { tools: TOOLS })
    return
  }
  if (method === 'resources/list') {
    ok(id, listResources())
    return
  }
  if (method === 'resources/templates/list') {
    ok(id, { resourceTemplates: [] })
    return
  }
  if (method === 'resources/read') {
    try {
      ok(id, readResource(params && params.uri))
    } catch (err) {
      fail(id, -32602, String(err && err.message || err))
    }
    return
  }
  if (method === 'tools/call') {
    try {
      const result = await callTool(params && params.name, (params && params.arguments) || {})
      ok(id, result)
    } catch (err) {
      ok(id, { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true })
    }
    return
  }
  if (id !== undefined && method) {
    fail(id, -32601, `Method not found: ${method}`)
  }
})

// Do not force-exit on stdin close: a long-running tool call may still be
// pending (e.g. the worker takes minutes). The event loop drains naturally
// once the child process and stdout finish.
rl.on('close', () => {})

// Test hook: scripts/test-v17.mjs imports this module (stdin closed, so the JSON-RPC loop
// exits immediately) to exercise the worker-output parser against real noise fixtures and the
// per-channel context-window clamp; scripts/test-v19.mjs does the same for the thinking-effort
// clamp.
export { parseWorkerJsonOutput, clampContextWindowForRoute, clampThinkingEffortForRoute }
