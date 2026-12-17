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
const SERVER_INFO = { name: 'antigravity-connect-multimodel', version: '1.9.0' }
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
    } catch {}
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
    } catch {}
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
  } catch {}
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

function killProcessTree(child) {
  if (!child || !child.pid) return
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' })
      return
    } catch {}
  }
  try { child.kill() } catch {}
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
    try { JOB_STORE.persistJob(registered) } catch {}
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
        try { cancelJob(subId) } catch {}
      }
    }
  }
  return cancelJob(jobId)
}

// ---------- per-route health / cooldown breaker (src/routes/health-cooldown.mjs) ----------
// A channel that failed with a retryable upstream error (402 / 429 / 503) is parked for a short
// cooldown and skipped by automatic failover until it expires; a success clears it again.
const ROUTE_HEALTH = createRouteHealthTracker({ trackerId: SHARED_TRACKER_ID })

function ensureDataDir() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }) } catch {}
}

// ---------- orchestration (planner / executor / reviewer) ----------
// Three-stage model: the main model plans, a worker model executes, a reviewer audits.
// A role spec of `null` means "let the main model pick the channel/model for that stage".
const ORCHESTRATION_ROLE_NAMES = ['planner', 'executor', 'reviewer']
const ORCHESTRATION_ROLE_LABELS = {
  planner: '规划 planner',
  executor: '编码执行 executor',
  reviewer: '审核复核 reviewer',
}
const ORCHESTRATION_MODES = ['auto', 'preset', 'custom']

const ORCHESTRATION_PRESETS = [
  {
    id: 'auto',
    name: '大模型自主架构',
    description:
      '不固定绑定任何模型：主模型按任务类型、能力边界矩阵与实时额度，为规划/执行/审核三个阶段动态指派通道与模型。',
    badge: '智能',
    mode: 'auto',
    // 仅作参考分工；auto 模式不会把它们写进 roles。
    roles: { planner: null, executor: null, reviewer: null },
  },
  {
    id: 'flagship-balanced',
    name: '旗舰均衡',
    description:
      '规划用 Step-5（12.01 正式版，视觉多模态 + 复杂架构，Token 剪枝 -53%），执行用 deepseek-flash（12.14 V4.1-Flash 并行工具调用，x0.1 高性价比长程 Agent），审核用 GLM-5.4 max（11.23 Loop Transformer 循环推演）严格复核。三者同走 qwenwork 通道，规避未启用通道。',
    badge: '推荐',
    mode: 'preset',
    roles: {
      planner: { route: 'qwenwork', model: 'step-5', thinkingEffort: 'high' },
      executor: { route: 'qwenwork', model: 'deepseek-flash', thinkingEffort: 'high' },
      reviewer: { route: 'qwenwork', model: 'glm-5.4', thinkingEffort: 'max' },
    },
  },
  {
    id: 'fast-frugal',
    name: '极速省积分',
    description:
      '全程走低倍率 Flash 档：规划用 Ling-3.1-Flash（7:1 混合线性注意力，1M 上下文，x0.1），执行用 trae/deepseek-v4.1-flash（x0.06，350k），审核用 qwenwork/deepseek-flash（x0.1，1M）。',
    badge: '省积分',
    mode: 'preset',
    roles: {
      planner: { route: 'qwenwork', model: 'ling-3.1-flash', thinkingEffort: 'high' },
      executor: { route: 'trae', model: 'deepseek-v4.1-flash', thinkingEffort: 'high' },
      reviewer: { route: 'qwenwork', model: 'deepseek-flash', thinkingEffort: 'high' },
    },
  },
  {
    id: 'fullstack-ui',
    name: '全栈前端',
    description:
      '规划交给 MiniMax-M4（12.03 正式版，UI 审美 + 原生多模态，x0.35）把握多文件前端落地，执行用 qwenwork/deepseek-flash（x0.1，1M）写后端/终端，审核复核交给 MiniMax-M4 xhigh 把关（同源异构：与规划同模型、与执行异通道，界面与交互一致性由它终审）。',
    badge: '前端',
    mode: 'preset',
    roles: {
      planner: { route: 'workbuddy', model: 'minimax-m4', thinkingEffort: 'high' },
      executor: { route: 'qwenwork', model: 'deepseek-flash', thinkingEffort: 'high' },
      reviewer: { route: 'workbuddy', model: 'minimax-m4', thinkingEffort: 'xhigh' },
    },
  },
  {
    id: 'deep-repo',
    name: '整仓深水区',
    description:
      '规划用 Kimi K3.1 Pro（10.24 2.8–3T MoE + 1M 跨文件整仓理解，走 workbuddy x0.97 避开 x2.4），执行用 deepseek-flash（x0.1），审核用 GLM-5.4 max。',
    badge: '深水区',
    mode: 'preset',
    roles: {
      planner: { route: 'workbuddy', model: 'kimi-k3.1-pro', thinkingEffort: 'high' },
      executor: { route: 'qwenwork', model: 'deepseek-flash', thinkingEffort: 'high' },
      reviewer: { route: 'qwenwork', model: 'glm-5.4', thinkingEffort: 'max' },
    },
  },
  {
    id: 'zero-cost',
    name: '零积分免费',
    description:
      '三个阶段全部落在 0 积分通道：规划 qwenwork/flash，执行 workbuddy/hy4flash-free，审核 qwenwork/flash xhigh。适合补单测、小改与试错。',
    badge: '0 积分',
    mode: 'preset',
    roles: {
      planner: { route: 'qwenwork', model: 'flash', thinkingEffort: 'high' },
      executor: { route: 'workbuddy', model: 'hy4flash-free', thinkingEffort: 'high' },
      reviewer: { route: 'qwenwork', model: 'flash', thinkingEffort: 'xhigh' },
    },
  },
]

function defaultOrchestration() {
  return {
    mode: 'auto',
    presetId: 'auto',
    roles: { planner: null, executor: null, reviewer: null },
    updatedAt: null,
  }
}

function findOrchestrationPreset(id) {
  if (!id) return null
  const key = String(id).trim().toLowerCase()
  return listOrchestrationPresets().find((p) => p.id === key) || null
}

// Stored role spec -> canonical shape, or null when unbound / unusable.
function normalizeOrchestrationRole(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null
  const route = typeof spec.route === 'string' ? spec.route.trim().toLowerCase() : ''
  const model = typeof spec.model === 'string' ? spec.model.trim() : ''
  if (!route || !model) return null
  const out = { route, model }
  if (typeof spec.thinkingEffort === 'string' && spec.thinkingEffort.trim()) {
    out.thinkingEffort = spec.thinkingEffort.trim().toLowerCase()
  }
  if (spec.contextWindow !== undefined && spec.contextWindow !== null && spec.contextWindow !== '') {
    const cw = Number(spec.contextWindow)
    if (Number.isFinite(cw) && cw > 0) out.contextWindow = Math.round(cw)
  }
  return out
}

// ---------- user-defined orchestration presets ----------
//
// ORCHESTRATION_PRESETS stays the read-only built-in catalogue. Whatever the user saves lives in
// `readPanelState().customOrchestrationPresets` and comes in two flavours:
//   * an entry whose id matches a built-in preset  -> an override record (`overridesBuiltin: true`)
//   * an entry with a new id                       -> a brand-new preset of the user's own
// `listOrchestrationPresets()` merges both on top of the built-ins, so every reader (tools, panel,
// preset lookup) sees one single list.
const CUSTOM_PRESET_ID_PATTERN = /[^a-z0-9_-]+/g

// Any user-supplied id becomes a safe slug: lower-case `[a-z0-9-_]`, no leading/trailing dashes.
function slugifyPresetId(value) {
  if (value === undefined || value === null) return ''
  return String(value)
    .trim()
    .toLowerCase()
    .replace(CUSTOM_PRESET_ID_PATTERN, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48)
    .replace(/[-_]+$/g, '')
}

// One stored record -> canonical shape, or null when it cannot describe a preset at all.
function normalizeStoredPreset(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const id = slugifyPresetId(raw.id)
  // `auto` is the built-in "let the main model decide" mode: never overridable, never a custom id.
  if (!id || id === 'auto') return null
  const roles = {}
  let boundRoleCount = 0
  for (const role of ORCHESTRATION_ROLE_NAMES) {
    const spec = raw.roles && typeof raw.roles === 'object' && !Array.isArray(raw.roles) ? raw.roles[role] : null
    roles[role] = normalizeOrchestrationRole(spec)
    if (roles[role]) boundRoleCount += 1
  }
  // A preset without a single bound role is meaningless; drop it instead of showing a dead entry.
  if (!boundRoleCount) return null
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 60) : `自定义预设 ${id}`
  const description = typeof raw.description === 'string' && raw.description.trim()
    ? raw.description.trim().slice(0, 400)
    : '用户自定义编排预设。'
  const badge = typeof raw.badge === 'string' && raw.badge.trim() ? raw.badge.trim().slice(0, 12) : '自定义'
  const overridesBuiltin = raw.overridesBuiltin === true
  const out = { id, name, description, badge, mode: 'preset', roles, custom: true }
  if (overridesBuiltin) out.overridesBuiltin = true
  return out
}

function normalizeStoredCustomPresets(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    const preset = normalizeStoredPreset(item)
    if (!preset || seen.has(preset.id)) continue
    seen.add(preset.id)
    out.push(preset)
  }
  return out
}

// Read just the custom-preset records straight off disk. Kept separate from readPanelState() on
// purpose: readPanelState() normalises `orchestration` through findOrchestrationPreset(), which in
// turn lists presets - going through readPanelState() here would recurse forever.
function readStoredCustomPresets() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
      return normalizeStoredCustomPresets(parsed && parsed.customOrchestrationPresets)
    }
  } catch {}
  return []
}

// Full preset catalogue: built-ins in their declared order (overridden in place when the user saved
// a same-id record), then every user-created preset in save order.
function listOrchestrationPresets() {
  const stored = readStoredCustomPresets()
  const overrides = new Map()
  const additions = []
  for (const item of stored) {
    if (ORCHESTRATION_PRESETS.some((p) => p.id === item.id)) overrides.set(item.id, item)
    else additions.push(item)
  }
  const out = ORCHESTRATION_PRESETS.map((preset) => {
    if (preset.mode === 'auto') return { ...preset, roles: { ...preset.roles } }
    const override = overrides.get(preset.id)
    if (!override) return { ...preset, roles: { ...preset.roles } }
    return {
      ...preset,
      name: override.name || preset.name,
      description: override.description || preset.description,
      roles: { ...override.roles },
      // 仍然是「内置预设，只是被用户改过」：面板据此把按钮显示成「恢复默认」而不是「删除」。
      custom: false,
      overridesBuiltin: true,
    }
  })
  for (const item of additions) out.push({ ...item, roles: { ...item.roles } })
  return out
}

// Whatever is on disk must never break the panel: an unusable record degrades to auto.
function normalizeStoredOrchestration(raw) {
  const base = defaultOrchestration()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  const mode = ORCHESTRATION_MODES.includes(String(raw.mode || '')) ? String(raw.mode) : 'auto'
  const roles = {}
  for (const role of ORCHESTRATION_ROLE_NAMES) {
    const spec = raw.roles && typeof raw.roles === 'object' && !Array.isArray(raw.roles) ? raw.roles[role] : null
    roles[role] = normalizeOrchestrationRole(spec)
  }
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : null
  if (mode === 'auto') {
    return { mode: 'auto', presetId: 'auto', roles: { planner: null, executor: null, reviewer: null }, updatedAt }
  }
  const preset = findOrchestrationPreset(raw.presetId)
  return { mode, presetId: mode === 'preset' && preset ? preset.id : null, roles, updatedAt }
}

// null/undefined = legal ("let the main model decide"); otherwise the route must exist and the
// model must already be enabled for it — the same "only enabled models can be dispatched" rule
// as validateWorkerInput(), so a saved role binding is always dispatchable.
function validateRoleSpec(roleName, spec) {
  const role = ORCHESTRATION_ROLE_NAMES.includes(roleName) ? roleName : String(roleName || 'role')
  const label = ORCHESTRATION_ROLE_LABELS[role] || role
  if (spec === null || spec === undefined) return null
  if (typeof spec !== 'object' || Array.isArray(spec)) {
    return `${label}：角色设定必须是 { route, model, thinkingEffort?, contextWindow? } 对象或 null`
  }
  const route = typeof spec.route === 'string' ? spec.route.trim().toLowerCase() : ''
  const model = typeof spec.model === 'string' ? spec.model.trim() : ''
  if (!route) return `${label}：缺少 route`
  if (!model) return `${label}：缺少 model`
  if (route === 'auto') return `${label}：route 不能是 'auto'；该阶段交给大模型自主选择时请传 null`
  let routes = []
  try { routes = listRoutes() } catch { routes = [] }
  const target = routes.find((r) => r && String(r.route || '').toLowerCase() === route)
  if (!target) return `${label}：通道 '${route}' 不存在或当前不可用`
  if (Array.isArray(target.models)) {
    // A metadata-degraded route cannot answer "was this model enabled?", so leave it to the worker.
    const canJudge = target.models.length > 0 || !target.metadataDegraded
    const known = target.models.some((m) => m && m.id === model)
    if (canJudge && !known) {
      return `${label}：模型 '${model}' 未在通道 '${route}' 中启用，请先在「账号与模型」中启用后再编排。`
    }
  }
  if (spec.thinkingEffort !== undefined && spec.thinkingEffort !== null && spec.thinkingEffort !== '') {
    if (typeof spec.thinkingEffort !== 'string') return `${label}：thinkingEffort 必须是字符串`
    const effort = spec.thinkingEffort.trim().toLowerCase()
    if (effort && !THINKING_EFFORT_ORDER.includes(effort)) {
      return `${label}：thinkingEffort '${spec.thinkingEffort}' 不受支持（可用：${THINKING_EFFORT_ORDER.join(' / ')}）`
    }
  }
  if (spec.contextWindow !== undefined && spec.contextWindow !== null && spec.contextWindow !== '') {
    const cw = Number(spec.contextWindow)
    if (!Number.isFinite(cw) || cw <= 0) return `${label}：contextWindow 必须是正整数（tokens）`
    if (target.supportsContextOverride === false) return `${label}：通道 '${route}' 不支持自定义上下文窗口`
  }
  return null
}

// Public read model for tools/panel: adds preset name & binding count on top of the stored record.
function getOrchestrationState() {
  let stored = null
  try { stored = readPanelState().orchestration } catch {}
  const orchestration = normalizeStoredOrchestration(stored)
  const preset = findOrchestrationPreset(orchestration.presetId)
  const boundRoleCount = ORCHESTRATION_ROLE_NAMES.filter((r) => !!orchestration.roles[r]).length
  return {
    mode: orchestration.mode,
    presetId: orchestration.presetId,
    presetName: preset ? preset.name : null,
    roles: orchestration.roles,
    boundRoleCount,
    autoByModel: orchestration.mode === 'auto',
    updatedAt: orchestration.updatedAt,
  }
}

// Persist a new orchestration record. `presetId` applies that preset's roles, `mode: 'auto'`
// clears every binding, explicit planner/executor/reviewer entries (null allowed) override.
function updateOrchestrationState(patch) {
  const input = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
  const warnings = []
  const current = getOrchestrationState()
  let mode = current.mode
  let presetId = current.presetId
  let roles = { ...current.roles }
  let appliedPreset = null

  const wantsMode = input.mode !== undefined && input.mode !== null && input.mode !== ''
  let requestedMode = null
  if (wantsMode) {
    requestedMode = String(input.mode).trim().toLowerCase()
    if (!ORCHESTRATION_MODES.includes(requestedMode)) {
      throw new Error(`未知编排模式 '${input.mode}'（可用：${ORCHESTRATION_MODES.join(' / ')}）`)
    }
  }

  if (input.presetId !== undefined && input.presetId !== null && input.presetId !== '') {
    const preset = findOrchestrationPreset(input.presetId)
    if (!preset) {
      throw new Error(
        `未知编排预设 '${input.presetId}'（可用：${listOrchestrationPresets().map((p) => p.id).join('、')}）`,
      )
    }
    appliedPreset = preset
    mode = preset.mode === 'auto' ? 'auto' : 'preset'
    presetId = preset.mode === 'auto' ? 'auto' : preset.id
    roles = {}
    for (const role of ORCHESTRATION_ROLE_NAMES) {
      roles[role] = normalizeOrchestrationRole(preset.roles ? preset.roles[role] : null)
      // A preset may reference a model the user has meanwhile disabled: keep the preset but warn,
      // so the panel can show "先启用该模型" instead of failing the whole switch.
      const err = validateRoleSpec(role, roles[role])
      if (err) warnings.push(`${err}（预设 ${preset.id} 已保存；派单前请先启用该模型或换用其它预设）`)
    }
  }

  if (requestedMode === 'auto') {
    mode = 'auto'
    presetId = 'auto'
    roles = { planner: null, executor: null, reviewer: null }
  } else if (requestedMode === 'preset') {
    if (!appliedPreset) {
      const preset = findOrchestrationPreset(presetId)
      if (!preset || preset.mode === 'auto') {
        const ids = listOrchestrationPresets().filter((p) => p.mode !== 'auto').map((p) => p.id).join('、')
        throw new Error(`preset 模式需要指定 presetId（可用：${ids}）`)
      }
      appliedPreset = preset
      presetId = preset.id
      roles = {}
      for (const role of ORCHESTRATION_ROLE_NAMES) {
        roles[role] = normalizeOrchestrationRole(preset.roles ? preset.roles[role] : null)
        const err = validateRoleSpec(role, roles[role])
        if (err) warnings.push(`${err}（预设 ${preset.id} 已保存；派单前请先启用该模型或换用其它预设）`)
      }
    }
    mode = 'preset'
  } else if (requestedMode === 'custom') {
    mode = 'custom'
    presetId = null
  }

  // Explicit role bindings: accept them from `roles: {...}` and/or top-level planner/executor/reviewer.
  const rolePatch = {}
  if (input.roles && typeof input.roles === 'object' && !Array.isArray(input.roles)) {
    for (const role of ORCHESTRATION_ROLE_NAMES) {
      if (Object.prototype.hasOwnProperty.call(input.roles, role)) rolePatch[role] = input.roles[role]
    }
  }
  for (const role of ORCHESTRATION_ROLE_NAMES) {
    if (Object.prototype.hasOwnProperty.call(input, role)) rolePatch[role] = input[role]
  }
  const patchedRoles = Object.keys(rolePatch)
  if (patchedRoles.length) {
    const errors = []
    const nextRoles = { ...roles }
    for (const role of patchedRoles) {
      const err = validateRoleSpec(role, rolePatch[role])
      if (err) errors.push(err)
      else nextRoles[role] = normalizeOrchestrationRole(rolePatch[role])
    }
    if (errors.length) throw new Error(errors.join('；'))
    const anyBound = ORCHESTRATION_ROLE_NAMES.some((r) => !!nextRoles[r])
    if (mode === 'auto' && anyBound) {
      if (requestedMode === 'auto') {
        throw new Error('mode=auto 与固定角色设定冲突：auto 由大模型自主编排，请改用 mode=custom 或省略 mode')
      }
      mode = 'custom'
      presetId = null
    } else if (mode !== 'auto' && appliedPreset && requestedMode !== 'preset') {
      // 预设被手工改过就不再等于预设本身，按自定义绑定记账，免得面板把差异显示成预设。
      mode = 'custom'
      presetId = null
    }
    roles = nextRoles
  }

  const allUnbound = ORCHESTRATION_ROLE_NAMES.every((r) => !roles[r])
  if (allUnbound && mode !== 'auto') {
    mode = 'auto'
    presetId = 'auto'
    roles = { planner: null, executor: null, reviewer: null }
  }
  if (mode === 'preset' && !findOrchestrationPreset(presetId)) {
    mode = allUnbound ? 'auto' : 'custom'
    presetId = mode === 'auto' ? 'auto' : null
  }

  const saved = {
    mode,
    presetId: mode === 'auto' ? 'auto' : (mode === 'preset' ? presetId : null),
    roles: {
      planner: roles.planner || null,
      executor: roles.executor || null,
      reviewer: roles.reviewer || null,
    },
    updatedAt: new Date().toISOString(),
  }
  const state = readPanelState()
  state.orchestration = saved
  writePanelState(state)
  return { ok: true, orchestration: getOrchestrationState(), warnings }
}

// Save a preset. A built-in id (never `auto`) is stored as an override record - the constant stays
// untouched - while a fresh id creates a preset of the user's own. Roles left out fall back to
// "whatever this preset already had" (override) / "the current bindings" (new preset), so the panel
// can save the live orchestration with one click. `apply !== false` also switches the current
// orchestration onto the saved preset.
function saveOrchestrationPreset(input) {
  const args = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const requestedRaw = args.presetId === undefined || args.presetId === null ? '' : String(args.presetId).trim()
  const requestedId = slugifyPresetId(requestedRaw)
  if (requestedId === 'auto') {
    throw new Error("'auto'（大模型自主架构）是内置模式，不能保存成预设；请换一个预设 id")
  }
  const stored = readStoredCustomPresets()
  const builtin = requestedId
    ? ORCHESTRATION_PRESETS.find((p) => p.id === requestedId && p.mode !== 'auto') || null
    : null
  const previous = requestedId ? stored.find((p) => p.id === requestedId) || null : null

  // No id at all = a brand-new preset. `custom-<timestamp>` can neither shadow a built-in nor an
  // existing user preset, and stays inside the safe-slug alphabet.
  let presetId = requestedId
  if (!presetId) {
    let stamp = Date.now()
    while (
      stored.some((p) => p.id === `custom-${stamp}`)
      || ORCHESTRATION_PRESETS.some((p) => p.id === `custom-${stamp}`)
    ) {
      stamp += 1
    }
    presetId = `custom-${stamp}`
  }

  const requestedName = typeof args.name === 'string' ? args.name.trim() : ''
  const name = (requestedName || (builtin ? builtin.name : (previous ? previous.name : ''))).slice(0, 60)
  if (!name) throw new Error('新建编排预设需要名称：请传 presetName（或 name）')

  const requestedDesc = typeof args.description === 'string' ? args.description.trim() : ''
  const description = (
    requestedDesc
    || (builtin ? builtin.description : (previous ? previous.description : ''))
    || `用户自定义编排预设（${presetId}）。`
  ).slice(0, 400)
  const requestedBadge = typeof args.badge === 'string' ? args.badge.trim() : ''
  const badge = (
    requestedBadge
    || (builtin ? builtin.badge : (previous ? previous.badge : '自定义'))
    || '自定义'
  ).slice(0, 12)

  const providedRoles = args.roles && typeof args.roles === 'object' && !Array.isArray(args.roles) ? args.roles : null
  // 新预设且没给角色时，把当前正在用的绑定存成预设（「把当前编排保存为预设」）。
  const currentRoles = getOrchestrationState().roles || {}
  const saveWarnings = []
  const roles = {}
  let boundRoleCount = 0
  for (const role of ORCHESTRATION_ROLE_NAMES) {
    let fallback = null
    if (previous && previous.roles) fallback = previous.roles[role]
    else if (builtin && builtin.roles) fallback = builtin.roles[role]
    else fallback = currentRoles[role] || null
    const supplied = providedRoles && Object.prototype.hasOwnProperty.call(providedRoles, role)
      ? providedRoles[role]
      : fallback
    // An unusable binding is a warning, not a rejection: the preset is still worth saving (the panel
    // shows "先启用该模型"), exactly like switching to a preset whose model got disabled meanwhile.
    const err = validateRoleSpec(role, supplied)
    if (err) saveWarnings.push(`${err}（预设 ${presetId} 仍已保存；派单前请先启用该模型或改用其它预设）`)
    roles[role] = normalizeOrchestrationRole(supplied)
    if (roles[role]) boundRoleCount += 1
  }
  if (!boundRoleCount) {
    throw new Error(`预设「${name}」至少要绑定一个角色（planner / executor / reviewer）`)
  }

  const record = normalizeStoredPreset({
    id: presetId,
    name,
    description,
    badge,
    mode: 'preset',
    roles,
    custom: true,
    overridesBuiltin: !!builtin,
  })
  if (!record) throw new Error(`无法保存预设「${name}」：角色绑定全部不可用`)

  const state = readPanelState()
  const records = Array.isArray(state.customOrchestrationPresets) ? state.customOrchestrationPresets.slice() : []
  const at = records.findIndex((p) => p.id === presetId)
  if (at >= 0) records[at] = record
  else records.push(record)
  state.customOrchestrationPresets = records
  writePanelState(state)

  const apply = args.apply !== false
  const warnings = []
  let orchestration = getOrchestrationState()
  if (apply) {
    const applied = updateOrchestrationState({ mode: 'preset', presetId })
    orchestration = applied.orchestration || orchestration
    if (Array.isArray(applied.warnings)) warnings.push(...applied.warnings)
  } else {
    warnings.push(...saveWarnings)
  }
  return {
    ok: true,
    presetId,
    preset: record,
    applied: apply,
    overridesBuiltin: !!builtin,
    orchestration,
    warnings,
  }
}

// Drop a saved preset record. For a built-in id that means "restore the shipped default"; for a
// user-created preset it means "delete". If the preset was the active one, the live orchestration is
// moved back onto the built-in default (restore) or onto `custom` keeping today's roles (delete),
// so nobody's stage bindings vanish because a preset record was removed.
function deleteOrchestrationPreset(presetId) {
  const requested = presetId === undefined || presetId === null ? '' : String(presetId).trim()
  const id = slugifyPresetId(requested)
  if (!id) throw new Error('delete_preset 需要 presetId')
  if (id === 'auto') {
    throw new Error("'auto'（大模型自主架构）是内置模式，不能删除；如需清空固定绑定请用 action=reset_auto")
  }
  const builtin = ORCHESTRATION_PRESETS.find((p) => p.id === id && p.mode !== 'auto') || null
  const state = readPanelState()
  const before = Array.isArray(state.customOrchestrationPresets) ? state.customOrchestrationPresets.slice() : []
  const after = before.filter((p) => p.id !== id)
  const removed = after.length !== before.length
  if (!removed && !builtin) {
    throw new Error(`未知编排预设 '${presetId}'（可用：${listOrchestrationPresets().map((p) => p.id).join('、')}）`)
  }
  // Read the active record BEFORE the write: once the record is gone, normalizeStoredOrchestration()
  // can no longer resolve `presetId`, which would hide the fact that the deleted preset was in use.
  const activeBefore = getOrchestrationState()
  if (removed) {
    state.customOrchestrationPresets = after
    writePanelState(state)
  }
  const wasActive = activeBefore.mode === 'preset' && activeBefore.presetId === id
  const warnings = []
  if (wasActive) {
    const next = builtin
      ? updateOrchestrationState({ mode: 'preset', presetId: id })
      : updateOrchestrationState({ mode: 'custom' })
    if (Array.isArray(next.warnings)) warnings.push(...next.warnings)
  }
  return {
    ok: true,
    presetId: id,
    // removed: 磁盘上的用户记录被删掉了（内置预设没被覆写时为 false）
    removed,
    // restored: 内置预设且确实撤掉了覆写 -> 等于「恢复默认」
    restored: !!(removed && builtin),
    // applied: 当前编排原本正用着这个预设，已随之切走 / 同步回默认
    applied: wasActive,
    orchestration: getOrchestrationState(),
    warnings,
  }
}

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
  } catch {}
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
  } catch {}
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
    } catch {}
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
      try { pluginId = resolveConnectorMeta(route).pluginId || pluginId } catch {}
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
    } catch {}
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
    try { fs.copyFileSync(file, backupFile) } catch { backupFile = null }
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, yaml.stringify(document), { encoding: 'utf8', mode: 0o600 })
  try { fs.chmodSync(tmp, 0o600) } catch {}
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

function classifyFailoverError(report) {
  // A watchdog kill says nothing about the model's quality — the run was dead or over budget — so
  // it must fail over exactly like an upstream 402/429/503 (the route is parked in ROUTE_HEALTH).
  if (report && typeof report === 'object') {
    if (report.killReason === 'stall_timeout' || report.killClass === 'stall_timeout') return 'stall_timeout'
  }
  const text = failureTextOf(report)
  if (!text) return null
  // The worker reports its own stall kill in `reason` / `error`, which only survives here as text.
  if (/stall_timeout/i.test(text)) return 'stall_timeout'
  if (/(?:^|[^\d])402(?:[^\d]|$)|hard_credit|insufficient_credit|insufficient credit|quota_exceeded|insufficient_quota|余额不足|积分不足/i.test(text)) return 'credit_402'
  if (/(?:^|[^\d])429(?:[^\d]|$)|soft_rate|rate_limit|rate limit|too many requests|throttl/i.test(text)) return 'rate_limit_429'
  if (/(?:^|[^\d])503(?:[^\d]|$)|(?:^|[^\d])502(?:[^\d]|$)|service unavailable|overloaded/i.test(text)) return 'service_503'
  return null
}

/**
 * Whether a first attempt failed because of the ACCOUNT rather than the channel or the model.
 *
 * Those failures are worth retrying on another account of the SAME channel: a spent pool
 * member (`402` / "credit exhausted") and a revoked / expired credential (`401`) say nothing
 * about the channel's other accounts, and switching channel would give up the model and the
 * session affinity for a problem one rotation fixes.
 */
function classifyAccountExhaustion(report) {
  if (!report || typeof report !== 'object') return null
  const channelClass = classifyFailoverError(report)
  if (channelClass === 'credit_402') return channelClass
  const text = failureTextOf(report)
  if (!text) return null
  if (/(?:^|[^\d])401(?:[^\d]|$)|unauthorized|invalid[_-]?token|token[ _-]?(?:expired|invalid|revoked)|access[ _-]?token[^\n]{0,24}(?:expired|invalid)|登录(?:状态)?(?:已)?(?:失效|过期)/i.test(text)) return 'auth_401'
  if (/credit|quota|insufficient|余额|积分/i.test(text)) return 'credit_insufficient'
  return null
}

// ---------- dispatch engine (src/worker/dispatcher.mjs) ----------
//
// Overlay / normalization / validation / failover-candidate / worker-output / parallel / pipeline
// helpers all live in src/worker/dispatcher.mjs now. Server-scope state is injected below instead of
// being closed over inside the module.
//
// `runWorker`, `runWorkerWithFallback` and the failover classifiers deliberately STAY in this file:
// they are the worker process adapter (spawn, watchdog, SIGINT + 3 s grace, process-tree kill, host
// verification) and scripts/test-v19.mjs §1 asserts exactly that wiring here. The dispatcher gets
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
    const cls = ok ? null : classifyFailoverError(rep)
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
  if (failoverEligible(baseInput, report) && classifyAccountExhaustion(report)) {
    const routeKey = String(currentInput.route || '').trim().toLowerCase()
    const pooledRoute = routeKey === 'workbuddy' || routeKey === 'trae' || routeKey === 'qwenwork'
    if (pooledRoute) {
      const accountReason = classifyAccountExhaustion(report)
      // Bounded by the pool size in practice; the cap only guarantees the loop cannot spin.
      const maxAccountRetries = 8
      const tried = new Set()
      for (let round = 0; round < maxAccountRetries; round += 1) {
        if (!failoverEligible(baseInput, report) || !classifyAccountExhaustion(report)) break
        const liveJob = ACTIVE_JOBS.get(jobId)
        if (liveJob && (liveJob.cancelled || liveJob.status === 'cancelled')) break
        let rotated = null
        try {
          rotated = routeKey === 'qwenwork'
            ? await rotateSameRouteQwenworkAccount(tried)
            : rotateSameRouteAccount(routeKey, tried)
        } catch {}
        if (!rotated) {
          // Nothing else to rotate to on this channel: let the cross-channel path handle it.
          failReason = classifyAccountExhaustion(report) || accountReason || failReason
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
          ? (nextReason || classifyAccountExhaustion(report))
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
      const nextReason = nextCls || classifyFailoverError(report)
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
  } catch {}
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
      if (rotation && rotation.rotated) invalidateQuotaCache()
    } catch {}
  }
  // QwenWork keeps its active account in `.credentials.yaml` and its rotation in the pool file, so
  // the same "never dispatch on a spent / expired account" check has to go through the async pool
  // rotation (it has to rewrite the credential record).
  if (!dryRun && route === 'qwenwork') {
    try {
      const rotation = await ensureHealthyQwenworkRotation()
      if (rotation && rotation.switched) invalidateQuotaCache()
    } catch {}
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
    if (tmpTaskFile) { try { fs.unlinkSync(tmpTaskFile) } catch {} }
    if (tmpOverlayFile) { try { fs.unlinkSync(tmpOverlayFile) } catch {} }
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
    if (job.statusFile) { try { fs.unlinkSync(job.statusFile) } catch {} }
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
    } catch {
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

  const dshBin = resolveDshBin()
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

  let pollTimer = null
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

  const outcome = await new Promise((resolve) => {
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
      try { child.kill('SIGINT') } catch {}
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

// ---------- pipeline tool handler ----------
//
// multimodel_pipeline is the one tool whose handler stays next to the live job store: it registers a
// `kind: 'pipeline'` job, drives src/jobs/pipeline-runner.mjs with the three stage executors and
// persists the final report. scripts/test-v19.mjs §1 asserts this block in server.mjs, so it lives
// here and src/mcp/tool-router.mjs delegates to `callHostTool` (which returns null for any other
// tool name).
//
// `deepseek_manage_models` is kept immediately after it because §1 delimits the pipeline block with
// that branch's `if (name === ...)` line - moving it into tool-router.mjs would silently disable the
// assertion that the pipeline wiring is still present.
//
// `deepseek_accounts` is the third host-owned tool: scripts/test-accounts-auth.mjs §4 asserts that
// BOTH action dispatchers (this one and the app-only `neon_dsh_state`) forward `siteId` into
// `accountsOpenBrowser(...)`, and it counts those two call sites in this file. Routing it from
// tool-router.mjs would leave only one, so it stays here and tool-router delegates to it too.
async function callHostTool(name, args) {
  if (name === 'multimodel_pipeline') {
    let spec = null
    try {
      spec = normalizePipelineSpec(args)
    } catch (err) {
      return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
    }
    const jobId = newJobId()
    // A pipeline is a live job of its own kind: it has no child process (its stages spawn worker
    // sub-jobs, tracked in `subJobIds`), and its progress is reported through `lastEvent` /
    // `stageIndex` / `stageResults` so multimodel_jobs can follow it like any other job.
    const job = registerJob({
      jobId,
      kind: 'pipeline',
      role: null,
      route: 'pipeline',
      model: null,
      workDir: spec.defaultWorkDir || null,
      taskSummary: `流水线「${spec.name}」 (${spec.stages.length} 个阶段)`,
      startedAtMs: Date.now(),
      startedAt: new Date().toISOString(),
      status: 'running',
      toolCalls: 0,
      lastEvent: '流水线已提交',
      sessionId: null,
      child: null,
      statusFile: null,
      pipelineName: spec.name,
      stageIndex: 0,
      stageTotal: spec.stages.length,
      stageResults: [],
      subJobIds: [],
    })
    const runPipelineJob = async () => {
      try {
        const summary = await runPipeline({
          spec,
          job,
          isCancelled: () => {
            const live = ACTIVE_JOBS.get(jobId)
            return !!(live && (live.cancelled || live.status === 'cancelled'))
          },
          runSingle: (stageArgs) => runPipelineSingleStage({ ...stageArgs, job }),
          runParallel: (stageArgs) => runPipelineParallelStage({ ...stageArgs, job }),
          runVerify: (stageArgs) => runPipelineVerifyStage(stageArgs),
        })
        const report = { ...summary, jobId, kind: 'pipeline', route: 'pipeline' }
        // Surface WHICH stage failed at the top level: the caller should not have to walk the stage
        // graph to find out why the whole pipeline came back ok:false.
        if (summary.ok !== true && !report.error) {
          const failedStage = (Array.isArray(summary.stages) ? summary.stages : [])
            .find((stage) => stage && stage.ok === false)
          if (failedStage) {
            report.error = `流水线阶段「${failedStage.name || failedStage.id}」失败：${failedStage.error || 'unknown error'}`
          } else {
            report.error = summary.cancelled ? 'pipeline cancelled' : 'pipeline failed'
          }
        }
        storeJobResult(jobId, report)
        finishJob(jobId, summary.cancelled ? 'cancelled' : (summary.ok ? 'done' : 'failed'), report)
        // finishJob() persists the finished snapshot already; persist again so the report carries
        // the completed stage graph even when the job had been closed by an earlier attempt.
        try { persistJob(job, report) } catch {}
        return report
      } catch (err) {
        const errorReport = {
          ok: false,
          cancelled: false,
          jobId,
          kind: 'pipeline',
          route: 'pipeline',
          pipelineName: spec.name,
          stagesTotal: spec.stages.length,
          stagesCompleted: 0,
          failedStageId: null,
          durationMs: 0,
          toolCalls: 0,
          changed: [],
          stages: [],
          error: String(err && err.message || err),
        }
        try { storeJobResult(jobId, errorReport) } catch {}
        try { finishJob(jobId, 'failed', errorReport) } catch {}
        try { persistJob(job, errorReport) } catch {}
        return errorReport
      }
    }
    if (args.async === true) {
      runPipelineJob().catch(() => {})
      const res = {
        ok: true,
        async: true,
        jobId,
        kind: 'pipeline',
        name: spec.name,
        stagesTotal: spec.stages.length,
        status: 'running',
        hint: `流水线已在后台异步启动（jobId=${jobId}，共 ${spec.stages.length} 个阶段）。请使用 multimodel_jobs action=wait（分段等待，默认 120s，最大 150s）或 action=status/result 获取阶段进度与最终汇总。`,
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        structuredContent: res,
        isError: false,
      }
    }
    const report = await runPipelineJob()
    return {
      content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
      structuredContent: report,
      isError: report.ok === false,
    }
  }
  if (name === 'deepseek_manage_models') {
    try {
      const res = args.action === 'set'
        ? setRouteEnabledModels(args.route, args.enabledModelIds, args.modelSettings)
        : getRouteCatalog(args.route)
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        structuredContent: res,
        isError: false,
      }
    } catch (err) {
      return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
    }
  }
  if (name === 'deepseek_accounts') {
    const action = String(args.action || 'list')
    try {
      if (action === 'add_apikey') {
        const res = { action, ...saveApiKey(args.apiKey) }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
      }
      if (action === 'qwenwork_pat') {
        const res = { action, ...(await qwenworkLogin({ siteId: args.siteId, pat: args.pat })) }
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: !res.ok,
        }
      }
      // Manual QwenWork account switch (same helper the app-only action uses).
      if (action === 'qwenwork_switch') {
        const res = await switchQwenworkAccount({ siteId: args.siteId, accountId: args.accountId })
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: !res.ok,
        }
      }
      if (action === 'launch_login') {
        const res = { action, ...(await launchLogin({ route: args.route })) }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
      }
      // Native sign-in (no DSH desktop), mirroring the neon_dsh_state app-only actions.
      if (action === 'oauth_start') {
        const res = await accountsOAuthStart({ route: args.route, region: args.region, siteId: args.siteId, openBrowser: args.openBrowser })
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
      }
      if (action === 'oauth_poll') {
        const res = await accountsOAuthPoll({ route: args.route, loginId: args.loginId, region: args.region })
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
      }
      if (action === 'sync_desktop') {
        const res = await accountsSyncDesktop({ route: args.route })
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
      }
      if (action === 'open_browser') {
        const res = accountsOpenBrowser({ route: args.route, url: args.url, siteId: args.siteId })
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
      }
      if (action === 'checkin_status') {
        const probe = !!args.probe
        const report = await getCheckinStatusReport({ routes: args.routes, probe })
        const res = { ok: true, action: 'checkinStatus', dshHome: checkinHome(), ...report }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: probe ? res.ok === false : false }
      }
      if (action === 'checkin_run') {
        const res = { action: 'checkinRun', ...(await runAllCheckins({ routes: args.routes, force: !!args.force, probe: !!args.probe })) }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
      }
      if (action === 'list') {
        const res = await collectAccounts()
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
      }
      return { content: [{ type: 'text', text: `unknown action: ${action}` }], isError: true }
    } catch (err) {
      return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
    }
  }
  // One app-only action is answered here as well: `neon_dsh_state` / `accountsOpenBrowser` is the
  // panel's fallback for the same launch the deepseek_accounts branch above performs, and
  // scripts/test-accounts-auth.mjs §4 asserts that BOTH `accountsOpenBrowser(...)` forwarders live in
  // this file. tool-router.mjs hands that single action back to us and answers every other action.
  if (name === 'neon_dsh_state' && String(args.action || '').trim() === 'accountsOpenBrowser') {
    try {
      const res = accountsOpenBrowser({ route: args.route, url: args.url, siteId: args.siteId })
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
    } catch (err) {
      return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
    }
  }
  return null
}

// ---------- MCP tool dispatch (src/mcp/tool-router.mjs) ----------
const { callTool } = createToolRouter({
  callHostTool,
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
  getQuota,
  getRouteCatalog,
  setRouteEnabledModels,
  checkConnectors,
  updateConnectors,
  runSyncRoutes,
  listCustomProviders,
  scanCustomProvider,
  saveCustomProvider,
  deleteCustomProvider,
  collectAccounts,
  saveApiKey,
  qwenworkLogin,
  switchQwenworkAccount,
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
