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
  if (explicit && /\.ps1$/i.test(explicit)) return { script: explicit, mode: 'powershell' }
  if (fs.existsSync(mjsPath)) return { script: mjsPath, mode: 'node' }
  if (explicit) return { script: explicit, mode: 'node' }
  return { script: ps1Path, mode: 'powershell' }
}

const WORKER_RUNNER = pickScriptRunner(process.env.NEON_DSH_WORKER, WORKER_MJS, WORKER_PS1)
const SYNC_RUNNER = pickScriptRunner(process.env.NEON_DSH_SYNC_SCRIPT, SYNC_MJS, SYNC_PS1)
const WORKER_SCRIPT = WORKER_RUNNER.script
const WORKER_MODE = WORKER_RUNNER.mode
const SYNC_SCRIPT = SYNC_RUNNER.script
const SYNC_MODE = SYNC_RUNNER.mode

const PROTOCOL_VERSION = '2025-06-18'
const PANEL_PATH = resolveEnvPath(process.env.NEON_DSH_PANEL_HTML, path.join(__dirname, 'resources', 'panel.html'))
const UI_RESOURCE_URI = 'ui://antigravity-connect-multimodel/panel.html'
const RESOURCE_MIME = 'text/html;profile=mcp-app'
const SERVER_INFO = { name: 'antigravity-connect-multimodel', version: '1.7.0' }
const STATE_FILE = path.join(DATA_DIR, 'panel-state.json')
const CHANNELS_FILE = path.join(ROUTES_DIR, 'channels.json')
const MAX_HISTORY = 30
const MAX_RECENT_JOBS = 10
const MAX_JOB_RESULTS = 50
const JOB_POLL_INTERVAL_MS = 800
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
      '规划用 Step-5（视觉多模态 + 复杂架构），执行用 deepseek-flash（x0.1 高性价比长程 Agent），审核用 GLM-5.4 max 严格复核。',
    badge: '推荐',
    mode: 'preset',
    roles: {
      planner: { route: 'workbuddy', model: 'step-5', thinkingEffort: 'high' },
      executor: { route: 'qwenwork', model: 'deepseek-flash', thinkingEffort: 'high' },
      reviewer: { route: 'workbuddy', model: 'glm-5.4', thinkingEffort: 'max' },
    },
  },
  {
    id: 'fast-frugal',
    name: '极速省积分',
    description:
      '全程走低倍率 Flash 档：规划与审核用 qwenwork/deepseek-flash，执行用 trae/deepseek-v4.1-flash（x0.06，350k）。',
    badge: '省积分',
    mode: 'preset',
    roles: {
      planner: { route: 'qwenwork', model: 'deepseek-flash', thinkingEffort: 'high' },
      executor: { route: 'trae', model: 'deepseek-v4.1-flash', thinkingEffort: 'high' },
      reviewer: { route: 'qwenwork', model: 'deepseek-flash', thinkingEffort: 'high' },
    },
  },
  {
    id: 'fullstack-ui',
    name: '全栈前端',
    description:
      '规划交给 MiniMax-M4 把握 UI 审美与多文件前端落地，执行用 deepseek-flash 写后端/终端，审核用 GLM-5.4 max 把关。',
    badge: '前端',
    mode: 'preset',
    roles: {
      planner: { route: 'workbuddy', model: 'minimax-m4', thinkingEffort: 'high' },
      executor: { route: 'qwenwork', model: 'deepseek-flash', thinkingEffort: 'high' },
      reviewer: { route: 'workbuddy', model: 'glm-5.4', thinkingEffort: 'max' },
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
  return ORCHESTRATION_PRESETS.find((p) => p.id === key) || null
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
        `未知编排预设 '${input.presetId}'（可用：${ORCHESTRATION_PRESETS.map((p) => p.id).join('、')}）`,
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
        const ids = ORCHESTRATION_PRESETS.filter((p) => p.mode !== 'auto').map((p) => p.id).join('、')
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

function readPanelState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
      return {
        prefs: parsed && typeof parsed.prefs === 'object' && parsed.prefs ? parsed.prefs : {},
        history: Array.isArray(parsed && parsed.history) ? parsed.history.slice(0, MAX_HISTORY) : [],
        orchestration: normalizeStoredOrchestration(parsed && parsed.orchestration),
      }
    }
  } catch {}
  return { prefs: {}, history: [], orchestration: defaultOrchestration() }
}

function writePanelState(state) {
  ensureDataDir()
  const safe = {
    prefs: state && typeof state.prefs === 'object' && state.prefs ? state.prefs : {},
    history: Array.isArray(state && state.history) ? state.history.slice(0, MAX_HISTORY) : [],
    orchestration: normalizeStoredOrchestration(state && state.orchestration),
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

function readCredentialFile() {
  const file = path.join(effectiveDshHome(), '.credentials.yaml')
  if (!fs.existsSync(file)) return null
  const yaml = loadYaml()
  if (!yaml) return null
  try { return yaml.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

async function withTimeout(fn, ms = 8000) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), ms)
  try { return await fn(ctl.signal) } finally { clearTimeout(timer) }
}

// Resolve with the promise value, or null once `ms` elapses (never rejects).
function withDeadline(promise, ms) {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(null)
    }, ms)
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value === undefined ? null : value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(null)
      },
    )
  })
}

/** Every DSH home a WorkBuddy vault / account file may live in, desktop home first. */
function workbuddyHomeList() {
  const homes = []
  for (const home of [DESKTOP_HOME, STANDALONE_DSH_HOME]) {
    if (typeof home === 'string' && home !== '' && !homes.includes(home)) homes.push(home)
  }
  return homes
}

/**
 * Canonical identity of one WorkBuddy account across every source that can describe it
 * (vault entry, pool account, `.workbuddy-accounts.json` row, desktop / CLI live row).
 *
 * The vault account id is the shared key when the row carries an identity (`uin` / `uid` /
 * `nickname`), because the same account is named differently by each store (pool
 * `wb_…` id, vault 24-hex id, desktop numeric id). A row without any identity falls back
 * to its own accountId.
 */
function workbuddyIdentityKey(account) {
  const src = account && typeof account === 'object' ? account : {}
  const hasIdentity = ['uin', 'uid', 'nickname'].some((key) => {
    const value = src[key]
    return (typeof value === 'string' && value.trim() !== '') || (typeof value === 'number' && Number.isFinite(value))
  })
  if (hasIdentity) return 'vault:' + workbuddyVaultAccountId(src)
  const id = src.accountId === undefined || src.accountId === null ? '' : String(src.accountId).trim()
  return id === '' ? 'vault:' + workbuddyVaultAccountId(src) : 'id:' + id
}

function workbuddyRegionKey(value) {
  return normalizeWorkbuddyRegion(value) || 'cn'
}

/** The pool's `accounts` may be a map or an array; normalise to a map keyed by account id. */
function workbuddyPoolAccountMap(pool) {
  const out = {}
  if (!pool || typeof pool !== 'object') return out
  if (Array.isArray(pool.accounts)) {
    for (const [index, row] of pool.accounts.entries()) {
      if (!row || typeof row !== 'object') continue
      out[String(row.accountId || row.uid || `index-${index}`)] = row
    }
    return out
  }
  if (pool.accounts && typeof pool.accounts === 'object') {
    for (const [id, row] of Object.entries(pool.accounts)) {
      if (row && typeof row === 'object') out[id] = row
    }
  }
  return out
}

/** Identity fields of an account, as the display rows carry them. */
function workbuddyIdentityFields(account) {
  const src = account && typeof account === 'object' ? account : {}
  const out = {}
  for (const key of ['uid', 'nickname', 'uin']) {
    if (typeof src[key] === 'string' && src[key] !== '') out[key] = src[key]
    else if (typeof src[key] === 'number' && Number.isFinite(src[key])) out[key] = String(src[key])
  }
  return out
}

/** Package rows from the pool cache, in the shape the panel already renders. */
function workbuddyCachedPackages(cached) {
  return (Array.isArray(cached.packages) ? cached.packages : []).map((p) => ({
    name: p.packageName, remain: p.remain, size: p.size, monthly: !!p.monthly,
    expiresAtMs: p.expiresAtMs || null, refreshAtMs: p.refreshAtMs || null,
  }))
}

/**
 * Remaining quota for the WorkBuddy pool, measured against the upstream billing meter.
 *
 * Sources, in precedence order:
 *   1. the shared credential vault (`<DSH home>/workbuddy-vault/<region>/*.json`) — the same
 *      store `dsh-connect-workbuddy` and `dsh` dispatch read, and the only one that holds the
 *      tokens a real-time query needs;
 *   2. the DSH desktop HTTP endpoint, then the connector CLI (`status --json`) — a running
 *      desktop answers without us re-querying the meter;
 *   3. the pool file's cached `credits` (`<DSH home>/.workbuddy-pool.cn.json`), which only
 *      describes the moment of the last sign-in.
 *
 * Accounts recorded by a native login but missing from the vault are written back into it
 * (`backfilled`) so the connector stops ignoring an account this server already knows.
 * Per-account query failures are reported, never fatal.
 */
async function quotaWorkbuddy() {
  // Effective-home resolution so app-only imported credentials are readable in standalone mode.
  const file = connectorCredentialFile('workbuddy')
  const poolExists = !!file && fs.existsSync(file)
  let j = {}
  if (poolExists) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) j = parsed
    } catch { j = {} }
  }
  const credits = j.credits && typeof j.credits === 'object' && !Array.isArray(j.credits) ? j.credits : {}
  const poolAccounts = workbuddyPoolAccountMap(j)

  // -- 1) cached credit rows from the pool file (pre-vault source, kept as the last resort) --
  const cachedRows = Object.entries(credits).map(([id, v]) => {
    const account = poolAccounts[id] || {}
    const cached = v && typeof v === 'object' && v.credits && typeof v.credits === 'object' ? v.credits : {}
    return {
      accountId: id,
      accountName: account.accountName || account.nickname || null,
      ...workbuddyIdentityFields(account),
      region: workbuddyRegionKey(account.region),
      total: typeof cached.total === 'number' ? cached.total : null,
      atMs: (v && v.atMs) || null,
      expiringSoon: cached.expiringSoon ?? null,
      nearestExpiryMs: cached.nearestExpiryMs ?? null,
      packages: workbuddyCachedPackages(cached),
      source: 'pool-cache',
      cached: true,
    }
  })

  // -- 2) the shared credential vault, read from every home (newer local write wins) --
  const vaultAccounts = []
  const vaultFiles = []
  const vaultErrors = []
  const vaultById = new Map()
  for (const dshHome of workbuddyHomeList()) {
    const read = readWorkbuddyVaultAccounts({ dshHome })
    for (const entry of read.accounts) {
      const previous = vaultById.get(entry.accountId)
      if (previous && (previous.refreshedAtMs || 0) >= (entry.refreshedAtMs || 0)) continue
      vaultById.set(entry.accountId, { ...entry, dshHome })
    }
    for (const error of read.errors || []) vaultErrors.push(error)
  }
  for (const entry of vaultById.values()) {
    vaultAccounts.push(entry)
    if (entry.vaultFile) vaultFiles.push(entry.vaultFile)
  }

  // -- 3) accounts a native login recorded in `.workbuddy-accounts.json` only --
  const accountsFile = workbuddyAccountsFile()
  const accountsDoc = readConnectorCredentialJson(accountsFile)
  const recordedAccounts = Array.isArray(accountsDoc && accountsDoc.accounts)
    ? accountsDoc.accounts.filter((row) => row && typeof row === 'object')
    : []
  const backfilled = []
  const vaultKeys = new Set(vaultAccounts.map((account) => workbuddyIdentityKey(account)))
  for (const row of recordedAccounts) {
    if (String(row.accessToken || '') === '') continue
    const key = workbuddyIdentityKey(row)
    if (vaultKeys.has(key)) continue
    // The vault is what the connector scans: an account known only to this file has to be
    // written there or the connector keeps reporting an empty pool.
    try {
      const written = writeWorkbuddyVaultEntry({
        dshHome: path.dirname(accountsFile),
        region: workbuddyRegionKey(row.region),
        account: row,
      })
      vaultAccounts.push({
        ...row,
        route: 'workbuddy',
        accountId: written.accountId,
        region: written.region,
        source: 'backfill',
        vaultFile: written.file,
      })
      vaultKeys.add(key)
      backfilled.push(written.file)
    } catch (error) {
      vaultErrors.push({ path: accountsFile, accountId: row.accountId || null, error: String((error && error.message) || error) })
    }
  }

  // -- 4) probe the meter for every account we hold a token for (one failure is not fatal) --
  const candidates = new Map()
  const addCandidate = (row) => {
    if (!row || typeof row !== 'object') return
    const accessToken = typeof row.accessToken === 'string' ? row.accessToken.trim() : ''
    if (accessToken === '') return
    const key = workbuddyIdentityKey(row)
    const existing = candidates.get(key)
    if (!existing) {
      candidates.set(key, {
        key,
        accountId: row.accountId === undefined || row.accountId === null ? null : String(row.accountId),
        accountName: row.accountName || row.nickname || row.uin || row.uid || null,
        ...workbuddyIdentityFields(row),
        region: workbuddyRegionKey(row.region),
        ...typeof row.domain === 'string' && row.domain !== '' ? { domain: row.domain } : {},
        accessToken,
      })
      return
    }
    // The vault copy is the refreshed one: its token, domain and region win, while a
    // human-facing accountId from the pool / account file is kept for display.
    if (row.source === 'vault' || row.source === 'backfill' || row.vaultFile) {
      existing.accessToken = accessToken
      existing.region = workbuddyRegionKey(row.region)
      if (existing.domain === undefined && typeof row.domain === 'string' && row.domain !== '') existing.domain = row.domain
    }
    if (!existing.accountId && row.accountId) existing.accountId = String(row.accountId)
    if (!existing.accountName && (row.accountName || row.nickname)) existing.accountName = row.accountName || row.nickname
    for (const [field, value] of Object.entries(workbuddyIdentityFields(row))) {
      if (existing[field] === undefined) existing[field] = value
    }
  }
  for (const row of Object.values(poolAccounts)) addCandidate(row)
  for (const row of recordedAccounts) addCandidate(row)
  for (const row of vaultAccounts) addCandidate(row)

  const probes = await Promise.all([...candidates.values()].map(async (candidate) => {
    const result = await withDeadline(
      fetchWorkbuddyAccountCredits({
        accountId: candidate.accountId,
        accessToken: candidate.accessToken,
        region: candidate.region,
        ...candidate.domain === undefined ? {} : { domain: candidate.domain },
      }),
      QUOTA_WORKBUDDY_ACCOUNT_TIMEOUT_MS,
    )
    return { candidate, result }
  }))
  const measuredRows = []
  // Accounts we hold a token for but could not measure: still real accounts, so they are
  // listed (with `total: null`) instead of vanishing from the pool count.
  const unmeasuredRows = []
  const fetchErrors = vaultErrors.slice()
  for (const { candidate, result } of probes) {
    const failure = !result ? '实时额度查询超时' : (result.ok !== true ? (result.error || '实时额度查询失败') : null)
    if (failure !== null) {
      fetchErrors.push({ accountId: candidate.accountId, accountName: candidate.accountName, error: failure })
      unmeasuredRows.push({
        accountId: candidate.accountId,
        accountName: candidate.accountName,
        ...workbuddyIdentityFields(candidate),
        region: candidate.region,
        total: null,
        packages: [],
        expiringSoon: null,
        nearestExpiryMs: null,
        atMs: null,
        measured: false,
        selected: false,
        source: 'vault',
        key: candidate.key,
        error: failure,
      })
      continue
    }
    measuredRows.push({
      accountId: candidate.accountId,
      accountName: candidate.accountName,
      ...workbuddyIdentityFields(candidate),
      region: result.region || candidate.region,
      total: result.total,
      packages: (Array.isArray(result.packages) ? result.packages : []).map((p) => ({
        name: p.packageName, remain: p.remain, size: p.size, monthly: !!p.monthly,
        expiresAtMs: p.expiresAtMs || null, refreshAtMs: p.refreshAtMs || null,
      })),
      expiringSoon: result.expiringSoon,
      nearestExpiryMs: result.nearestExpiryMs ?? null,
      atMs: result.atMs,
      measured: true,
      selected: false,
      source: 'vault',
      key: candidate.key,
    })
  }

  // -- 5) a running desktop (or its connector CLI) as a second opinion / fallback answer --
  let live = null
  let liveSource = 'local'
  try {
    live = await withTimeout(async (signal) => {
      const r = await fetch(WEB_BASE + '/plugins/dsh-connect-workbuddy/account-credits', { signal })
      if (!r.ok) return null
      const lj = await r.json()
      if (!Array.isArray(lj.accounts)) return null
      return lj.accounts.map((a) => ({ accountId: a.id, accountName: a.accountName, total: a.credits, selected: !!a.selected, nearestExpiryMs: a.nearestExpiryMs, expiringSoon: a.expiringSoon }))
    }, 2000)
    if (live && live.length) liveSource = 'desktop'
  } catch { live = null }

  // Desktop not running? Query upstream directly via dsh-connect-workbuddy CLI (no GUI needed).
  const wbBin = getWorkbuddyBin()
  if (!live && fs.existsSync(wbBin)) {
    try {
      const cliData = await new Promise((resolve) => {
        const child = spawn(process.execPath, [wbBin, 'status', '--json'], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, DSH_HOME: DESKTOP_HOME },
        })
        let out = ''
        const t = setTimeout(() => { killProcessTree(child); resolve(null) }, 8000)
        child.stdout.on('data', (d) => { out += d.toString('utf8') })
        child.on('error', () => { clearTimeout(t); resolve(null) })
        child.on('close', () => {
          clearTimeout(t)
          try { resolve(JSON.parse(out.trim())) } catch { resolve(null) }
        })
      })
      if (cliData && cliData.status === 'signed-in') {
        const reg = (cliData.regions && (cliData.regions.cn && cliData.regions.cn.status === 'signed-in' ? cliData.regions.cn : cliData.regions.global)) || cliData
        if (typeof reg.credits === 'number') {
          live = [{
            accountId: reg.accountId || cliData.accountId || null,
            accountName: reg.accountName || reg.nickname || cliData.accountName || null,
            total: reg.credits,
            selected: true,
            accessTokenExpires: reg.accessTokenExpires || cliData.accessTokenExpires || null,
          }]
          liveSource = 'cli'
        }
      }
    } catch {}
  }

  const liveRows = Array.isArray(live) ? live : []
  if (!poolExists && !measuredRows.length && !liveRows.length && !vaultAccounts.length) {
    return { ok: false, error: '未找到 WorkBuddy 池文件' }
  }

  // -- 6) merge by identity, realtime meter first, live desktop/CLI next, cache last --
  const merged = []
  const byKey = new Map()
  const byId = new Map()
  const byName = new Map()
  const findRow = (row) => {
    if (row.key && byKey.has(row.key)) return byKey.get(row.key)
    const id = row.accountId === undefined || row.accountId === null ? '' : String(row.accountId).trim()
    if (id !== '' && byId.has(id)) return byId.get(id)
    const name = row.accountName ? String(row.accountName) : ''
    if (name !== '' && byName.has(name)) return byName.get(name)
    return null
  }
  const putRow = (row) => {
    const existing = findRow(row)
    if (!existing) {
      const copy = { ...row }
      merged.push(copy)
      if (copy.key) byKey.set(copy.key, copy)
      const id = copy.accountId === undefined || copy.accountId === null ? '' : String(copy.accountId).trim()
      if (id !== '') byId.set(id, copy)
      if (copy.accountName) byName.set(String(copy.accountName), copy)
      return copy
    }
    // A later (weaker) layer may only fill gaps: a measured number is never overwritten.
    for (const field of ['accountId', 'accountName', 'uid', 'nickname', 'uin', 'region']) {
      const value = row[field]
      if ((existing[field] === null || existing[field] === undefined || existing[field] === '')
        && value !== null && value !== undefined && value !== '') existing[field] = value
    }
    if (row.selected) existing.selected = true
    if (!existing.measured && existing.cached && row.cached !== true) {
      existing.total = row.total
      existing.atMs = row.atMs ?? null
      existing.expiringSoon = row.expiringSoon ?? null
      existing.nearestExpiryMs = row.nearestExpiryMs ?? null
      existing.packages = row.packages || []
      existing.source = row.source
      existing.cached = false
    } else if (typeof existing.total !== 'number' && typeof row.total === 'number') {
      existing.total = row.total
      existing.atMs = row.atMs ?? existing.atMs ?? null
      existing.expiringSoon = row.expiringSoon ?? existing.expiringSoon ?? null
      existing.nearestExpiryMs = row.nearestExpiryMs ?? existing.nearestExpiryMs ?? null
      if (Array.isArray(row.packages) && row.packages.length) existing.packages = row.packages
    } else if ((!existing.packages || !existing.packages.length) && Array.isArray(row.packages) && row.packages.length) {
      existing.packages = row.packages
    }
    if (!existing.key && row.key) {
      existing.key = row.key
      byKey.set(row.key, existing)
    }
    return existing
  }
  for (const row of measuredRows) putRow(row)
  for (const row of liveRows) putRow({ ...row, source: liveSource })
  for (const row of unmeasuredRows) putRow(row)
  for (const row of cachedRows) putRow(row)

  // What counts towards accountCount / totalCredits: everything when the meter answered;
  // otherwise the live answer (a cached row that the live answer did not mention cannot be
  // proven to be another account, so it must not inflate the sum); else the cache itself.
  let counted = merged
  if (!measuredRows.length && liveRows.length) counted = merged.filter((row) => !row.cached)
  if (!counted.length) counted = merged
  const totalCredits = counted.reduce((sum, a) => sum + (typeof a.total === 'number' ? a.total : 0), 0)
  const source = measuredRows.length ? 'vault' : liveSource
  // Internal merge plumbing, not part of the tool contract.
  for (const row of merged) { delete row.key; delete row.cached }
  for (const row of measuredRows) { delete row.key; delete row.cached }

  const result = {
    ok: true,
    accountCount: counted.length,
    totalCredits,
    accounts: counted,
    allAccounts: merged,
    rotation: j.rotation || null,
    live: measuredRows.length ? counted : (liveRows.length ? counted : live),
    liveSource: source,
    credentialFile: file,
    measuredCount: measuredRows.length,
    measured: measuredRows,
    backfilled,
    vaultFiles,
    vaultAccountCount: vaultAccounts.length,
    errors: fetchErrors,
  }
  if (typeof totalCredits === 'number' && totalCredits > 0) clearRouteCooldown('workbuddy')
  return result
}

async function quotaTrae() {
  // Effective-home resolution so app-only imported credentials are readable in standalone mode.
  const file = connectorCredentialFile('trae')
  if (!fs.existsSync(file)) return { ok: false, error: '未找到 Trae 凭据' }
  const j = JSON.parse(fs.readFileSync(file, 'utf8'))
  // History may hold several rows for one account (one per token refresh): collapse them first,
  // otherwise every stale copy adds its quota to the total.
  const creds = dedupeTraeCredentials(traeCredentialList(j)).filter((c) => c && c.accessToken)
  if (!creds.length) return { ok: false, error: 'Trae 凭据为空' }

  const perAccount = await Promise.all(creds.map(async (c, idx) => {
    const host = (c.host || 'https://api.trae.cn').replace(/\/$/, '')
    const name = c.accountName || c.userId || `账号 ${idx + 1}`
    return await withTimeout(async (signal) => {
      const r = await fetch(host + '/trae/api/v2/pay/web_user_ent_usage', {
        method: 'POST',
        signal,
        headers: {
          Authorization: 'Cloud-IDE-JWT ' + c.accessToken,
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0',
          Origin: 'https://www.trae.cn',
          Referer: 'https://www.trae.cn/',
        },
        body: JSON.stringify({ require_usage: true }),
      })
      if (!r.ok) return { ok: false, accountName: name, error: 'HTTP ' + r.status }
      const d = await r.json()
      const categories = (d.credit_category_summaries || []).map((x) => ({
        remaining: x.remaining_credits, quota: x.quota_credits,
        earliestExpireMs: x.earliest_expire_time_ms, earliestExpiring: x.earliest_expiring_credits,
      }))
      return {
        ok: true,
        accountName: name,
        totalBalance: d.total_balance ?? null,
        totalQuota: d.total_quota ?? null,
        used: d.usage_summary ? d.usage_summary.consumed_amount : null,
        ratio: d.usage_summary ? d.usage_summary.consumption_ratio : null,
        earliestExpireMs: (categories[0] && categories[0].earliestExpireMs) || null,
        categories,
        packs: (d.user_entitlement_pack_list || []).slice(0, 8).map((x) => ({
          name: x.display_desc || x.pack_name || x.name || null,
          remain: x.remaining_credits ?? x.remain ?? null,
          total: x.total_credits ?? x.total ?? null,
          expireAtMs: x.expire_time ?? x.expire_at_ms ?? null,
        })),
      }
    }, 8000).catch((err) => ({ ok: false, accountName: name, error: String(err && err.message || err) }))
  }))

  const okList = perAccount.filter((a) => a.ok)
  if (!okList.length) {
    return { ok: false, accountCount: perAccount.length, accounts: perAccount, error: perAccount[0].error || 'Trae 查询失败' }
  }
  const totalBalance = okList.reduce((s, a) => s + (typeof a.totalBalance === 'number' ? a.totalBalance : 0), 0)
  const totalQuota = okList.reduce((s, a) => s + (typeof a.totalQuota === 'number' ? a.totalQuota : 0), 0)
  const used = okList.reduce((s, a) => s + (typeof a.used === 'number' ? a.used : 0), 0)
  const first = okList[0]
  const result = {
    ok: true,
    accountCount: perAccount.length,
    accountName: first.accountName,
    totalBalance,
    totalQuota,
    used,
    ratio: totalQuota > 0 ? used / totalQuota : first.ratio,
    categories: first.categories,
    packs: first.packs,
    accounts: perAccount,
  }
  if (typeof totalBalance === 'number' && totalBalance > 0) clearRouteCooldown('trae')
  return result
}

async function quotaApikey() {
  let key = process.env.DEEPSEEK_API_KEY
  if (!key) {
    const cred = readCredentialFile()
    key = cred && cred.refs && cred.refs.DEEPSEEK_API_KEY
  }
  if (!key) return { ok: false, error: '没有 DEEPSEEK_API_KEY' }
  return await withTimeout(async (signal) => {
    const r = await fetch('https://api.deepseek.com/user/balance', {
      headers: { Authorization: 'Bearer ' + key }, signal,
    })
    if (!r.ok) return { ok: false, error: 'HTTP ' + r.status }
    const d = await r.json()
    return { ok: true, isAvailable: !!d.is_available, balances: d.balance_infos || [] }
  }, 8000).catch((err) => ({ ok: false, error: String(err && err.message || err) }))
}

async function quotaAccount() {
  const cred = readCredentialFile()
  const token = cred && cred.records && cred.records['deepseek-account-platform/default']
    && cred.records['deepseek-account-platform/default'].payload
    && cred.records['deepseek-account-platform/default'].payload.token
  if (!token) return { ok: false, error: '没有官方账号登录令牌' }
  return await withTimeout(async (signal) => {
    const r = await fetch('https://platform.deepseek.com/api/v0/users/get_user_summary', {
      headers: { 'x-dsh-auth-token': token }, signal,
    })
    if (!r.ok) return { ok: false, error: 'HTTP ' + r.status }
    const d = await r.json()
    const biz = (d && d.data && d.data.biz_data) || {}
    return {
      ok: true,
      normalWallets: biz.normal_wallets || [],
      bonusWallets: biz.bonus_wallets || [],
      totalCosts: biz.total_costs || [],
    }
  }, 8000).catch((err) => ({ ok: false, error: String(err && err.message || err) }))
}

async function quotaDoubao() {
  try {
    const dbLibDir = getDoubaoLibDir()
    if (!fs.existsSync(dbLibDir)) return { ok: false, error: '未安装 dsh-connect-doubao' }
    const probeFile = path.join(dbLibDir, 'cli-probe.js')
    if (!fs.existsSync(probeFile)) return { ok: false, error: '未找到豆包 cli-probe.js' }
    const head = fs.readFileSync(probeFile, 'utf8').slice(0, 1200)
    const mImport = /import\s*\{([^}]+)\}\s*from\s*["']\.\/(doubao-quota-[^"']+\.js)["']/.exec(head)
    if (!mImport) return { ok: false, error: '无法解析豆包额度模块' }
    const map = {}
    for (const part of mImport[1].split(',')) {
      const m = /^\s*([A-Za-z0-9_$]+)\s+as\s+([A-Za-z0-9_$]+)\s*$/.exec(part)
      if (m) map[m[2]] = m[1]
    }
    const mod = await import(pathToFileURL(path.join(dbLibDir, mImport[2])).href)
    const loadCreds = mod[map.loadDoubaoCredentials]
    const fetchQ = mod[map.fetchQuota]
    if (typeof loadCreds !== 'function' || typeof fetchQ !== 'function') {
      return { ok: false, error: '豆包额度函数不可用' }
    }
    const creds = loadCreds()
    if (!creds || !creds.ok) return { ok: false, error: (creds && creds.reason) || '未登录豆包' }
    const q = await fetchQ(creds)
    const windows = Array.isArray(q && q.windows) ? q.windows.map((w) => ({
      type: w.type || null,
      label: w.label || null,
      usedPercent: w.usedPercent ?? null,
      remainingPercent: w.remainingPercent ?? null,
      usedAmount: w.usedAmount ?? null,
      totalAmount: w.totalAmount ?? null,
      resetsAt: w.resetsAt || null,
    })) : []
    return {
      ok: true,
      plan: (q && q.plan) || null,
      planActive: !!(q && q.planActive),
      exhausted: !!(q && q.exhausted),
      windows,
    }
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) }
  }
}

/** The gateway a QwenWork site talks to (the same constant the device flow uses). */
function qwenworkGateway(siteId) {
  const site = normalizeQwenworkSiteId(siteId)
  const entry = site === '' ? null : QWENWORK_SITES[site]
  return entry ? entry.gateway : null
}

// Every QwenWork account this machine knows about: the one `.credentials.yaml` currently holds per
// site, plus every account archived in `.qwenwork-pool.json`. On a duplicate the credentials
// payload wins (that token is the one a dispatch would actually use), while the pool supplies the
// cached plan / remaining of accounts that are not in the active slot.
function mergedQwenworkAccounts() {
  const home = effectiveDshHome()
  const pool = readQwenworkPool({ dshHome: home })
  const cred = readCredentialFile()
  const merged = new Map()
  for (const row of pool.accounts) {
    merged.set(qwenworkAccountKey(row.siteId, row.accountId), { ...row, ok: null, error: null, source: 'pool' })
  }
  const activeKeys = {}
  for (const site of ['cn', 'intl']) {
    const rec = cred && cred.records && typeof cred.records === 'object' ? cred.records[`llm-qwenwork/${site}`] : null
    const payload = rec && typeof rec === 'object' ? rec.payload : null
    const token = payload && typeof payload.token === 'string' ? payload.token.trim() : ''
    if (token === '') continue
    const accountId = qwenworkAccountIdOf(payload)
    if (accountId === '') continue
    const key = qwenworkAccountKey(site, accountId)
    activeKeys[site] = key
    const prior = merged.get(key) || {}
    merged.set(key, {
      ...prior,
      accountId,
      siteId: site,
      accountName: prior.accountName ?? null,
      plan: prior.plan ?? null,
      remaining: typeof prior.remaining === 'number' ? prior.remaining : null,
      expiresAt: (payload.expiresAt || payload.expires_at) || prior.expiresAt || null,
      payload,
      ok: null,
      error: null,
      source: 'credentials',
    })
  }
  return { home, pool, accounts: [...merged.values()], activeKeys }
}

// Shape the measured pool into one quota answer. `accounts` is the flat multi-account list the
// panels render; `sites` keeps the pre-pool per-site view (the account each slot holds) so old
// consumers keep working; `totalRemaining` sums every account, not just the active ones.
function qwenworkQuotaResult({ accounts, activeKeys, poolFile, error = null, totalError = null }) {
  const list = accounts.map((row) => ({
    accountId: row.accountId,
    accountName: row.accountName ?? null,
    siteId: row.siteId,
    plan: row.plan ?? null,
    remaining: typeof row.remaining === 'number' ? row.remaining : null,
    selected: activeKeys[row.siteId] === qwenworkAccountKey(row.siteId, row.accountId),
    expiresAt: row.expiresAt ?? null,
    source: row.source || null,
    ok: row.ok !== false,
    ...(row.ok === false && row.error ? { error: row.error } : {}),
  }))
  const totalRemaining = list.reduce((sum, row) => sum + (typeof row.remaining === 'number' ? row.remaining : 0), 0)
  const sites = ['cn', 'intl'].map((siteId) => {
    const siteRows = accounts.filter((row) => row.siteId === siteId)
    const endpoint = qwenworkGateway(siteId)
    if (!siteRows.length) {
      return {
        siteId,
        loggedIn: false,
        endpoint,
        tokenExpiresAt: null,
        accountId: null,
        accountName: null,
        plan: null,
        remaining: null,
        expiresAt: null,
        accountCount: 0,
      }
    }
    const active = siteRows.find((row) => activeKeys[siteId] === qwenworkAccountKey(siteId, row.accountId)) || siteRows[0]
    return {
      siteId,
      loggedIn: true,
      endpoint,
      tokenExpiresAt: active.expiresAt ?? null,
      accountId: active.accountId,
      accountName: active.accountName ?? null,
      plan: active.plan ?? null,
      remaining: typeof active.remaining === 'number' ? active.remaining : null,
      expiresAt: active.expiresAt ?? null,
      accountCount: siteRows.length,
      ok: active.ok !== false,
      ...(active.ok === false && active.error ? { error: active.error } : {}),
    }
  })

  const measured = accounts.filter((row) => row.ok === true)
  const first = measured[0] || accounts[0] || null
  const activeSite = first ? first.siteId : 'cn'
  const result = {
    ok: !totalError,
    siteCount: new Set(list.map((row) => row.siteId)).size,
    siteId: activeSite,
    accountId: first ? first.accountId : null,
    accountName: first ? first.accountName ?? null : null,
    plan: first ? first.plan ?? null : null,
    nextDueDate: first ? first.nextDueDate ?? null : null,
    remaining: totalRemaining,
    totalRemaining,
    wallets: first ? first.wallets ?? null : null,
    accountCount: list.length,
    accounts: list,
    sites,
    poolFile,
  }
  if (error) result.poolError = error
  if (totalError) result.error = totalError
  return result
}

async function quotaQwenwork() {
  try {
    const { home, pool, accounts, activeKeys } = mergedQwenworkAccounts()
    const poolFile = pool.poolFile
    if (!accounts.length) {
      return qwenworkQuotaResult({ accounts: [], activeKeys, poolFile, totalError: '未登录千问办公' })
    }
    const qwCore = getQwenworkCore()
    if (!fs.existsSync(qwCore)) {
      return qwenworkQuotaResult({ accounts, activeKeys, poolFile, totalError: '未安装 dsh-qwenwork-connect' })
    }
    const mod = await import(pathToFileURL(qwCore).href)
    if (typeof mod.fetchAccountOverview !== 'function') {
      return qwenworkQuotaResult({ accounts, activeKeys, poolFile, totalError: 'fetchAccountOverview 不可用' })
    }

    // Every pooled account is measured in parallel: the point of the pool is that a spent account
    // is VISIBLE next to a healthy one, so the dispatcher can pick (and rotate to) the right one.
    const measured = await Promise.all(accounts.map(async (row) => {
      const endpoint = qwenworkGateway(row.siteId)
      try {
        const ov = await withTimeout(
          (signal) => mod.fetchAccountOverview({ siteId: row.siteId, endpoint, token: row.payload.token, signal }),
          8000,
        )
        const quota = ov && ov.quota ? ov.quota : null
        return {
          ...row,
          ok: true,
          error: null,
          accountName: (ov && ov.user && (ov.user.name || ov.user.username)) || row.accountName || null,
          plan: (ov && ov.plan && ov.plan.name) || row.plan || null,
          nextDueDate: (ov && ov.plan && ov.plan.nextDueDate) || null,
          remaining: quota && typeof quota.remaining === 'number' ? quota.remaining : row.remaining,
          wallets: (ov && ov.wallets) || null,
        }
      } catch (err) {
        return { ...row, ok: false, error: String(err && err.message || err) }
      }
    }))

    // Write the fresh measurements back into the pool (rotation kept as-is; a site that never got a
    // rotation entry is bootstrapped to the account its credentials slot holds, never switched).
    try {
      const rotation = { ...pool.rotation }
      const rows = []
      for (const row of measured) {
        const next = qwenworkPoolAccountRow({
          siteId: row.siteId,
          payload: row.payload,
          accountName: row.accountName,
          remaining: typeof row.remaining === 'number' ? row.remaining : null,
          plan: row.plan,
          previous: pool.accounts.find((x) => x.siteId === row.siteId && x.accountId === row.accountId) || null,
        })
        if (next) rows.push(next)
      }
      for (const [site, key] of Object.entries(activeKeys)) {
        if (!rotation[site]) rotation[site] = key
      }
      writeQwenworkPool({ dshHome: home, pool: { rotation, accounts: rows } })
    } catch (err) {
      // A failed pool refresh must not hide the measurements: report it next to them.
      pool.writeError = String(err && err.message || err)
    }

    const failed = measured.filter((row) => row.ok !== true)
    const totalError = measured.some((row) => row.ok === true)
      ? null
      : (failed[0] && failed[0].error) || '千问办公查询失败'
    const result = qwenworkQuotaResult({ accounts: measured, activeKeys, poolFile, totalError })
    if (pool.writeError) result.poolError = pool.writeError
    if (result.ok && typeof result.totalRemaining === 'number' && result.totalRemaining > 0) {
      clearRouteCooldown('qwenwork')
    }
    return result
  } catch (err) {
    return { ok: false, error: String(err && err.message || err), accounts: [], totalRemaining: 0 }
  }
}

let QUOTA_CACHE = { at: 0, data: null }
async function getQuota(force) {
  if (!force && QUOTA_CACHE.data && Date.now() - QUOTA_CACHE.at < 15000) return QUOTA_CACHE.data
  const [workbuddy, qwenwork, trae, doubao, apikey, account] = await Promise.all([
    quotaWorkbuddy().catch((err) => ({ ok: false, error: String(err && err.message || err) })),
    quotaQwenwork(),
    quotaTrae(),
    quotaDoubao(),
    quotaApikey(),
    quotaAccount(),
  ])
  const data = { fetchedAt: new Date().toISOString(), workbuddy, qwenwork, trae, doubao, apikey, account }
  QUOTA_CACHE = { at: Date.now(), data }
  return data
}

function doubaoRemainingAmount(q) {
  return extractRouteQuotaNumber('doubao', q)
}

function apikeyCnyBalance(q) {
  return extractRouteQuotaNumber('apikey', q)
}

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

// ---------- channel accounts ----------

function maskSecret(value) {
  const s = String(value || '')
  if (!s) return null
  if (s.length <= 8) return s.slice(0, 2) + '****'
  return s.slice(0, 4) + '****' + s.slice(-4)
}

function scrubSecret(text, secret) {
  const s = String(text || '')
  const raw = String(secret || '')
  if (!raw) return s
  return s.split(raw).join('***')
}

function readEnvFileValue(file, name) {
  try {
    if (!fs.existsSync(file)) return null
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    for (const raw of text.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw)
      if (!m || m[1] !== name) continue
      let v = m[2].trim()
      if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1)
      if (v.trim()) return v.trim()
    }
  } catch {}
  return null
}

function upsertEnvFileVar(file, name, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const existed = fs.existsSync(file)
  const text = existed ? fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') : ''
  const lines = text.length ? text.split(/\r?\n/) : []
  let replaced = false
  const out = lines.map((raw) => {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(raw)
    if (m && m[1] === name) { replaced = true; return `${name}=${value}` }
    return raw
  })
  if (!replaced) {
    while (out.length && out[out.length - 1].trim() === '') out.pop()
    out.push(`${name}=${value}`)
  }
  const content = out.join('\n') + '\n'
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, file)
  return { file, replaced, created: !existed }
}

function detectApiKey() {
  const envFile = path.join(effectiveDshHome(), '.env')
  const homeEnvFile = path.join(os.homedir(), '.dsh', '.env')
  let key = process.env.DEEPSEEK_API_KEY ? String(process.env.DEEPSEEK_API_KEY).trim() : null
  let source = key ? 'env:DEEPSEEK_API_KEY' : null
  if (!key) { key = readEnvFileValue(envFile, 'DEEPSEEK_API_KEY'); if (key) source = envFile }
  if (!key && homeEnvFile !== envFile) { key = readEnvFileValue(homeEnvFile, 'DEEPSEEK_API_KEY'); if (key) source = homeEnvFile }
  if (!key) {
    const cred = readCredentialFile()
    const ref = cred && cred.refs && cred.refs.DEEPSEEK_API_KEY
    if (ref) { key = String(ref).trim(); source = 'credentials.yaml' }
  }
  return {
    configured: !!key,
    masked: maskSecret(key),
    source,
    envFiles: [...new Set([envFile, homeEnvFile])],
  }
}

function saveApiKey(apiKey) {
  const raw = String(apiKey || '').trim()
  if (!raw) throw new Error('apiKey is required (deepseek_accounts add_apikey / neon_dsh_state accountsAddApiKey)')
  if (/\s/.test(raw)) throw new Error('apiKey must not contain whitespace or line breaks')
  if (raw.length < 8) throw new Error('apiKey looks too short')
  // Standalone (no DSH desktop): write into the plugin-owned fallback home instead.
  const envFile = path.join(ensureEffectiveDshHome(), '.env')
  const homeEnvFile = path.join(os.homedir(), '.dsh', '.env')
  let target = envFile
  if (!readEnvFileValue(envFile, 'DEEPSEEK_API_KEY') && homeEnvFile !== envFile && readEnvFileValue(homeEnvFile, 'DEEPSEEK_API_KEY')) {
    target = homeEnvFile
  }
  const wrote = upsertEnvFileVar(target, 'DEEPSEEK_API_KEY', raw)
  QUOTA_CACHE = { at: 0, data: null }
  return { ok: true, path: target, replaced: wrote.replaced, created: wrote.created, masked: maskSecret(raw) }
}

function runNodeJsonCli(scriptPath, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    if (!scriptPath || !fs.existsSync(scriptPath)) {
      resolve({ ok: false, error: `CLI 不存在: ${scriptPath || '(empty)'}` })
      return
    }
    let out = ''
    let err = ''
    let child = null
    try {
      child = spawn(process.execPath, [scriptPath, ...args], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, DSH_HOME: ensureEffectiveDshHome() },
      })
    } catch (e) {
      resolve({ ok: false, error: String(e) })
      return
    }
    const timer = setTimeout(() => {
      killProcessTree(child)
      resolve({ ok: false, error: `CLI 超时（${timeoutMs}ms）`, stdout: out, stderr: err })
    }, timeoutMs)
    child.stdout.on('data', (d) => { out += d.toString('utf8') })
    child.stderr.on('data', (d) => { err += d.toString('utf8') })
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: String(e), stdout: out, stderr: err }) })
    child.on('close', (code) => {
      clearTimeout(timer)
      const trimmed = out.trim()
      let parsed = null
      const candidates = [trimmed, ...trimmed.split(/\r?\n/).reverse()]
      for (const c of candidates) {
        const t = String(c || '').trim()
        if (!t.startsWith('{') && !t.startsWith('[')) continue
        try { parsed = JSON.parse(t); break } catch {}
      }
      resolve({ ok: code === 0, exitCode: code, json: parsed, stdout: out, stderr: err })
    })
  })
}

async function qwenworkLogin({ siteId, pat } = {}) {
  const site = String(siteId || 'cn').trim().toLowerCase()
  if (site !== 'cn' && site !== 'intl') throw new Error(`siteId must be 'cn' or 'intl' (got '${siteId || ''}')`)
  const rawPat = String(pat || '').trim()
  if (!rawPat) throw new Error('pat is required (deepseek_accounts qwenwork_pat / neon_dsh_state accountsQwenworkPat)')
  const cli = path.join(resolveConnectorPkgDir('dsh-qwenwork-connect'), 'dist', 'cli', 'login.mjs')
  const command = `node "${cli}" login --site ${site} --pat <PAT> --json`
  if (!fs.existsSync(cli)) {
    return { ok: false, siteId: site, cliPath: cli, command, error: `未找到千问办公登录 CLI：${cli}（请先安装或升级 dsh-qwenwork-connect）` }
  }
  // QwenWork is pooled, and the CLI rewrites `.credentials.yaml` itself: archive the account
  // currently in this site's slot BEFORE the CLI runs, otherwise the previous account is gone by
  // the time the new payload could be persisted.
  const archivedBefore = archiveQwenworkActiveAccount(site)
  const res = await runNodeJsonCli(cli, ['login', '--site', site, '--pat', rawPat, '--json'], 60000)
  let parsedJson = null
  if (res.json) {
    try { parsedJson = JSON.parse(scrubSecret(JSON.stringify(res.json), rawPat)) } catch { parsedJson = null }
  }
  const ok = !!(res.ok && (!parsedJson || parsedJson.ok !== false))
  // Re-persist whatever the CLI wrote through the pool-aware save path: the new account becomes
  // the active pool member and the record keeps the `{ kind: 'grant', payload }` shape the DSH
  // credential store accepts (the CLI's own record shape is not ours to trust).
  let saved = null
  const pool = { archived: archivedBefore.archived, registered: null, error: archivedBefore.error }
  if (ok) {
    clearRouteCooldown('qwenwork')
    QUOTA_CACHE = { at: 0, data: null }
    try {
      const cred = readCredentialFile()
      const rec = cred && cred.records && typeof cred.records === 'object' ? cred.records[`llm-qwenwork/${site}`] : null
      const payload = rec && typeof rec === 'object' ? rec.payload : null
      if (payload && typeof payload.token === 'string' && payload.token.trim() !== '') {
        saved = saveQwenworkCredentialPayload(site, payload)
        pool.registered = saved.pool.registered
        pool.error = pool.error || saved.pool.error
      }
    } catch (err) {
      pool.error = pool.error || String(err && err.message || err)
    }
  }
  return {
    ok,
    siteId: site,
    cliPath: cli,
    command,
    exitCode: res.exitCode ?? null,
    result: parsedJson,
    credentialFile: saved ? saved.credentialFile : path.join(effectiveDshHome(), '.credentials.yaml'),
    recordKey: saved ? saved.recordKey : `llm-qwenwork/${site}`,
    pool,
    error: ok ? null : (res.error || (parsedJson && (parsedJson.error || parsedJson.message)) || '千问办公登录失败'),
    stdoutTail: scrubSecret(String(res.stdout || ''), rawPat).slice(-1500),
    stderrTail: scrubSecret(String(res.stderr || ''), rawPat).slice(-1500),
  }
}

async function launchLogin({ route } = {}) {
  const key = String(route || '').trim().toLowerCase()
  const supported = ['qwenwork', 'doubao', 'workbuddy', 'trae']
  if (!supported.includes(key)) {
    throw new Error(`route must be one of ${supported.join('/')} (got '${route || ''}')`)
  }
  if (key === 'qwenwork') {
    const cli = path.join(resolveConnectorPkgDir('dsh-qwenwork-connect'), 'dist', 'cli', 'login.mjs')
    const cred = readCredentialFile()
    const sites = ['cn', 'intl'].map((siteId) => {
      const rec = cred && cred.records ? cred.records[`llm-qwenwork/${siteId}`] : null
      const payload = rec && rec.payload
      return {
        siteId,
        loggedIn: !!(payload && payload.token),
        endpoint: (payload && (payload.endpoint || payload.baseUrl)) || null,
        tokenExpiresAt: (payload && (payload.expiresAt || payload.expires_at)) || null,
      }
    })
    return {
      ok: true,
      route: key,
      method: 'pat-cli',
      loggedIn: sites.some((s) => s.loggedIn),
      cliFound: fs.existsSync(cli),
      cliPath: cli,
      command: `node "${cli}" login --site <cn|intl> --pat <PAT> --json`,
      toolCommand: 'deepseek_accounts { action: "qwenwork_pat", siteId: "cn", pat: "<PAT>" }',
      sites,
      hint: '在千问办公控制台生成 Personal Access Token 后，用 deepseek_accounts action=qwenwork_pat 直接登录；成功后凭据写入 .credentials.yaml 的 llm-qwenwork/<site> 记录。',
    }
  }
  if (key === 'workbuddy') {
    // Read the credential path under the effective DSH home (standalone fallback included).
    const file = connectorCredentialFile('workbuddy')
    const bin = getWorkbuddyBin()
    const probe = fs.existsSync(bin)
      ? await runNodeJsonCli(bin, ['status', '--json'], 10000)
      : { ok: false, error: '未安装 dsh-connect-workbuddy' }
    const steps = [
      '在 DSH 桌面端打开插件 dsh-connect-workbuddy 的登录入口并完成浏览器 OAuth 授权。',
      `授权成功后凭据写入 ${file}，多账号共享同一池文件并自动轮换。`,
      '没有桌面端时可用 neon_dsh_state { action: "accountsSaveCredential", route: "workbuddy", credential: "<池 JSON 或 accessToken>" } 手工导入凭据。',
      '若已登录但额度不刷新，可执行 deepseek_quota { force: true } 重新拉取。',
    ]
    return {
      ok: true,
      route: key,
      method: 'desktop-oauth',
      credentialFile: file,
      credentialExists: fs.existsSync(file),
      manualImport: { tool: 'neon_dsh_state', action: 'accountsSaveCredential', route: key },
      cliPath: bin,
      cliProbe: {
        ok: !!probe.ok,
        status: (probe.json && (probe.json.status || probe.json.signedIn)) ?? null,
        accountName: (probe.json && (probe.json.accountName || probe.json.nickname)) || null,
        error: probe.ok ? null : (probe.error || (probe.json && probe.json.error) || null),
      },
      steps,
      hint: steps.join(' '),
    }
  }
  if (key === 'trae') {
    // Read the credential path under the effective DSH home (standalone fallback included).
    const file = connectorCredentialFile('trae')
    let accounts = []
    try {
      if (fs.existsSync(file)) {
        const j = JSON.parse(fs.readFileSync(file, 'utf8'))
        accounts = (Array.isArray(j.credentials) ? j.credentials : []).map((c, i) => ({
          accountName: c.accountName || c.userId || `账号 ${i + 1}`,
          host: c.host || null,
          hasToken: !!c.accessToken,
        }))
      }
    } catch {}
    const steps = [
      '在 DSH 桌面端打开插件 dsh-connect-trae 的登录入口，用浏览器完成 trae.cn 账号授权。',
      `授权结果写入 ${file} 的 credentials 数组，可追加多个账号令牌。`,
      '没有桌面端时可用 neon_dsh_state { action: "accountsSaveCredential", route: "trae", credential: "<.trae-auth.cn.json 或 JWT>" } 手工导入凭据。',
      'Trae 上游偶发 429 软限流，额度刷新失败时稍后重试即可。',
    ]
    return {
      ok: true,
      route: key,
      method: 'desktop-login',
      credentialFile: file,
      credentialExists: fs.existsSync(file),
      loggedIn: accounts.some((a) => a.hasToken),
      accounts,
      manualImport: { tool: 'neon_dsh_state', action: 'accountsSaveCredential', route: key },
      steps,
      hint: steps.join(' '),
    }
  }
  const libDir = getDoubaoLibDir()
  let session = null
  try {
    const q = await quotaDoubao()
    session = q && q.ok
      ? { loggedIn: true, plan: q.plan || null, planActive: !!q.planActive, exhausted: !!q.exhausted }
      : { loggedIn: false, error: (q && q.error) || '豆包会话不可用' }
  } catch (err) {
    session = { loggedIn: false, error: String(err && err.message || err) }
  }
  const steps = [
    '打开 DSH 桌面端，用内置浏览器登录 doubao.com（登录态由本机 DPAPI 保存，不需要手工填 cookie）。',
    '登录后在面板用 deepseek_quota { force: true } 验证豆包剩余额度是否可读。',
    '未安装连接器时先执行 deepseek_connectors { action: "update", packages: ["dsh-connect-doubao"] }。',
  ]
  return {
    ok: true,
    route: key,
    method: 'browser-session',
    connectorLibDir: libDir,
    connectorInstalled: fs.existsSync(libDir),
    browserSession: session,
    steps,
    hint: steps.join(' '),
  }
}

// ---------- app-only connector credential import ----------
// Connector logins (WorkBuddy pool / Trae auth) are normally performed by the DSH desktop
// OAuth flow. This fallback lets the app-only panel import an already-issued credential
// without the desktop: the file is written atomically into the effective DSH home
// (standalone fallback included), an existing copy is backed up first, and no token is
// ever echoed back — only counts / paths are returned.
const CONNECTOR_CREDENTIAL_FILES = { workbuddy: '.workbuddy-pool.cn.json', trae: '.trae-auth.cn.json' }

// Full WorkBuddy account records captured by the native browser OAuth login (and any manual
// import of a complete account object). Kept beside the pool file so the pool / quota
// lookups stay untouched, and so refreshToken / uid / nickname / expiresAtMs survive.
const WORKBUDDY_ACCOUNTS_FILE = '.workbuddy-accounts.json'
const WORKBUDDY_ACCOUNT_FIELDS = [
  'refreshToken', 'uid', 'nickname', 'uin', 'expiresAtMs', 'refreshExpiresAtMs',
  'domain', 'enterpriseId', 'region', 'source', 'createdAt',
]

// Resolve the credential file for a route: an existing copy in the desktop home wins,
// then the plugin-owned standalone home, else the default path under the effective home.
function connectorCredentialFile(route) {
  const name = CONNECTOR_CREDENTIAL_FILES[String(route || '').trim().toLowerCase()]
  if (!name) return null
  for (const home of [DESKTOP_HOME, STANDALONE_DSH_HOME]) {
    const candidate = path.join(home, name)
    try { if (fs.existsSync(candidate)) return candidate } catch {}
  }
  return path.join(effectiveDshHome(), name)
}

function readConnectorCredentialJson(file) {
  try {
    if (!fs.existsSync(file)) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch { return null }
}

// Atomic write (tmp + rename) with a timestamped backup of the previous file.
function writeConnectorCredentialJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  let backupFile = null
  if (fs.existsSync(file)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    backupFile = `${file}.bak-${stamp}`
    try { fs.copyFileSync(file, backupFile) } catch { backupFile = null }
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  try { fs.chmodSync(tmp, 0o600) } catch {}
  fs.renameSync(tmp, file)
  return backupFile
}

function looksLikeWorkbuddyPool(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if (Array.isArray(value.accounts)) return true
  return ['accounts', 'credits', 'rotation'].some((k) => k in value)
}

function workbuddyAccountCount(pool) {
  if (!pool || typeof pool !== 'object') return 0
  if (Array.isArray(pool.accounts)) return pool.accounts.filter((a) => a && typeof a === 'object').length
  if (pool.accounts && typeof pool.accounts === 'object') return Object.keys(pool.accounts).length
  if (pool.credits && typeof pool.credits === 'object') return Object.keys(pool.credits).length
  return 0
}

// Merge one { accessToken, accountId?, accountName? } entry into an existing pool without
// dropping unknown keys the WorkBuddy connector may rely on (credits, rotation, …).
function mergeWorkbuddyAccount(existing, entry) {
  const pool = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : { version: 1 }
  const stamp = new Date().toISOString()
  if (pool.accounts && typeof pool.accounts === 'object' && !Array.isArray(pool.accounts)) {
    const map = { ...pool.accounts }
    const matches = (v) => v && typeof v === 'object' && String(v.accessToken || '') === entry.accessToken
    const id = entry.accountId
      || Object.keys(map).find((k) => matches(map[k]))
      || `manual-${Date.now().toString(36)}`
    map[id] = { ...(map[id] && typeof map[id] === 'object' ? map[id] : {}), ...entry, accountId: id }
    pool.accounts = map
    pool.updatedAt = stamp
    return { pool, accountCount: Object.keys(map).length, accountId: id }
  }
  const list = Array.isArray(pool.accounts) ? pool.accounts.slice() : []
  const idx = entry.accountId
    ? list.findIndex((a) => a && a.accountId && String(a.accountId) === entry.accountId)
    : list.findIndex((a) => a && String(a.accessToken || '') === entry.accessToken)
  if (idx >= 0) list[idx] = { ...list[idx], ...entry }
  else list.push({ ...entry })
  pool.accounts = list
  pool.updatedAt = stamp
  return { pool, accountCount: list.length, accountId: entry.accountId || null }
}

// Resolve `.workbuddy-accounts.json` the same way the pool file is resolved: an existing
// copy in the desktop home wins, then the plugin-owned standalone home, else the default
// path under the effective home.
function workbuddyAccountsFile() {
  for (const home of [DESKTOP_HOME, STANDALONE_DSH_HOME]) {
    const candidate = path.join(home, WORKBUDDY_ACCOUNTS_FILE)
    try { if (fs.existsSync(candidate)) return candidate } catch {}
  }
  return path.join(effectiveDshHome(), WORKBUDDY_ACCOUNTS_FILE)
}

// Merge one COMPLETE WorkBuddy account record (accessToken / refreshToken / uid / nickname /
// expiresAtMs / …) into `.workbuddy-accounts.json`, keyed by accountId (uid as fallback) so
// re-logging in the same account updates it instead of duplicating it.
function mergeWorkbuddyAccountRecord(entry) {
  const file = workbuddyAccountsFile()
  const existing = readConnectorCredentialJson(file)
  const list = Array.isArray(existing && existing.accounts) ? existing.accounts.slice() : []
  const keyOf = (row) => (row && typeof row === 'object' ? String(row.accountId || row.uid || '') : '')
  const identity = String(entry.accountId || entry.uid || '')
  const idx = list.findIndex((row) => (identity !== '' && keyOf(row) === identity)
    || (entry.accessToken && row && String(row.accessToken || '') === entry.accessToken))
  if (idx >= 0) list[idx] = { ...(list[idx] && typeof list[idx] === 'object' ? list[idx] : {}), ...entry }
  else list.push({ ...entry })
  const payload = { version: 1, updatedAt: new Date().toISOString(), accounts: list }
  const backupFile = writeConnectorCredentialJson(file, payload)
  return { file, accountCount: list.length, backupFile }
}

function traeCredentialList(value) {
  if (!value || typeof value !== 'object') return []
  if (Array.isArray(value.credentials)) return value.credentials.filter((c) => c && typeof c === 'object')
  if (value.credentials && typeof value.credentials === 'object') return [value.credentials]
  return []
}

function normalizeTraeEntry(value, index) {
  const src = value && typeof value === 'object' ? { ...value } : {}
  const accessToken = String(src.accessToken || src.token || '').trim()
  if (!accessToken) throw new Error(`trae credentials[${index}] 缺少 accessToken`)
  if (!src.accountName && (src.userId || src.nickname)) src.accountName = String(src.userId || src.nickname)
  return { ...src, accessToken }
}

// Stable identity of a Trae credential row. The accessToken is NOT the identity: the Trae client
// hands out a fresh token on every re-login / refresh, so keying by token appended a second row
// for the same account (and its quota got counted twice). userId (scoped by edition) wins, then
// accountId, and only as a last resort the token itself.
function traeIdentityKey(entry) {
  const c = entry && typeof entry === 'object' ? entry : {}
  const userId = String(c.userId === undefined || c.userId === null ? '' : c.userId).trim()
  if (userId) {
    const edition = String(c.edition === undefined || c.edition === null || c.edition === '' ? 'cn' : c.edition)
      .trim()
      .toLowerCase()
    return `uid:${edition}:${userId}`
  }
  const accountId = String(c.accountId === undefined || c.accountId === null ? '' : c.accountId).trim()
  if (accountId) return `aid:${accountId}`
  return `tok:${String(c.accessToken || c.token || '').trim()}`
}

// Merge one credential row over another: the newer row wins, but it must not blank out a field
// the older row already knew (a refresh response is usually only a token).
function mergeTraeEntry(prev, next) {
  const merged = { ...(prev && typeof prev === 'object' ? prev : {}) }
  const source = next && typeof next === 'object' ? next : {}
  for (const [field, value] of Object.entries(source)) {
    const empty = value === undefined || value === null || value === ''
    const kept = merged[field] !== undefined && merged[field] !== null && merged[field] !== ''
    if (empty && kept) continue
    merged[field] = value
  }
  return merged
}

// Collapse a Trae credential list to one row per account identity. Rows without a token are
// dropped; when a key repeats, the row with the larger expiresAtMs wins (ties: the later row).
function dedupeTraeCredentials(list) {
  const out = []
  const slots = new Map()
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || typeof raw !== 'object') continue
    const entry = { ...raw }
    const token = String(entry.accessToken || entry.token || '').trim()
    if (!token) continue
    if (!entry.accessToken) entry.accessToken = token
    const key = traeIdentityKey(entry)
    const at = slots.get(key)
    if (at === undefined) {
      slots.set(key, out.length)
      out.push(entry)
      continue
    }
    const prev = out[at]
    const prevExp = typeof prev.expiresAtMs === 'number' ? prev.expiresAtMs : -Infinity
    const nextExp = typeof entry.expiresAtMs === 'number' ? entry.expiresAtMs : -Infinity
    const winner = nextExp >= prevExp ? entry : prev
    const loser = winner === entry ? prev : entry
    out[at] = mergeTraeEntry(loser, winner)
  }
  return out
}

// Merge entries into the file's `credentials` array, de-duplicating by account identity
// (traeIdentityKey) and by accessToken, so a re-login updates its row instead of appending one.
function mergeTraeCredential(existing, entries) {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {}
  // De-duplicate whatever the file already holds first: older builds appended one row per token
  // refresh, and merging on top of that would keep the stale duplicate alive.
  const list = dedupeTraeCredentials(traeCredentialList(base)).map((c) => ({ ...c }))
  for (const entry of entries) {
    const key = traeIdentityKey(entry)
    const token = String(entry.accessToken || '').trim()
    const idx = list.findIndex((c) => traeIdentityKey(c) === key
      || (token !== '' && String((c && c.accessToken) || '').trim() === token))
    if (idx >= 0) list[idx] = mergeTraeEntry(list[idx], entry)
    else list.push({ ...entry })
  }
  const deduped = dedupeTraeCredentials(list)
  base.credentials = deduped
  base.updatedAt = new Date().toISOString()
  return { file: base, accountCount: deduped.length }
}

// App-only fallback for connector login: import a WorkBuddy pool / Trae auth credential
// that was issued elsewhere (another machine, the desktop GUI, or a manual token grab).
function saveConnectorCredential({ route, credential } = {}) {
  const key = String(route || '').trim().toLowerCase()
  const fileName = CONNECTOR_CREDENTIAL_FILES[key]
  if (!fileName) throw new Error(`route must be 'workbuddy' or 'trae' (got '${route || ''}')`)
  const raw = typeof credential === 'string'
    ? credential.trim()
    : (credential && typeof credential === 'object' ? JSON.stringify(credential) : '')
  if (!raw) throw new Error(`credential is required for accountsSaveCredential (route=${key})`)

  const target = connectorCredentialFile(key) || path.join(ensureEffectiveDshHome(), fileName)
  const existing = readConnectorCredentialJson(target)
  let payload = null
  let accountCount = 0
  // Set only for a WorkBuddy account object: the supplementary full-record file.
  let accountsFile = null
  let accountsFileCount = null
  // Set only for a WorkBuddy account object: the shared connector vault entry.
  let vault = null
  let vaultError = null

  if (key === 'workbuddy') {
    let parsed = null
    if (raw.startsWith('{')) {
      try { parsed = JSON.parse(raw) } catch (err) {
        throw new Error(`workbuddy credential 不是合法 JSON：${String(err && err.message || err)}`)
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('workbuddy credential 必须是 JSON 对象：完整池 JSON 或 { accessToken, accountId?, accountName? }')
    }
    if (looksLikeWorkbuddyPool(parsed)) {
      // Full pool JSON — written verbatim (the previous file is backed up first).
      payload = { ...parsed }
      accountCount = workbuddyAccountCount(payload)
      if (!accountCount) throw new Error('workbuddy 池 JSON 中没有可识别的账号（accounts / credits）')
    } else {
      const token = String(parsed.accessToken || parsed.token || '').trim()
      if (!token) throw new Error('workbuddy credential 缺少 accessToken')
      const entry = { accessToken: token }
      if (parsed.accountId || parsed.id || parsed.uid) {
        entry.accountId = String(parsed.accountId || parsed.id || parsed.uid)
      }
      if (parsed.accountName || parsed.nickname) entry.accountName = String(parsed.accountName || parsed.nickname)
      if (parsed.host) entry.host = String(parsed.host)
      if (parsed.accessTokenExpires) entry.accessTokenExpires = parsed.accessTokenExpires
      // A native OAuth login (or a full account hand-off) carries more than a token: keep
      // every field so a refresh / re-login does not have to start over, and so the panel
      // can show which account it is without re-decoding the JWT.
      for (const field of WORKBUDDY_ACCOUNT_FIELDS) {
        const value = parsed[field]
        if (value === undefined || value === null || value === '') continue
        if (entry[field] === undefined) entry[field] = value
      }
      if (!entry.accessTokenExpires && typeof entry.expiresAtMs === 'number') {
        entry.accessTokenExpires = entry.expiresAtMs
      }
      const merged = mergeWorkbuddyAccount(existing, entry)
      payload = merged.pool
      accountCount = merged.accountCount
      // Supplementary full-record file (.workbuddy-accounts.json), independent of the pool.
      const mirror = mergeWorkbuddyAccountRecord(entry)
      accountsFile = mirror.file
      accountsFileCount = mirror.accountCount
      // The shared credential vault (`<DSH home>/workbuddy-vault/<region>/<accountId>.json`).
      // `dsh-connect-workbuddy` scans THAT directory for the account pool and `dsh` dispatch
      // selects from it, so a login that only updated the pool would still look signed out to
      // both. Written next to the pool file we just wrote, so both stores always agree.
      try {
        vault = writeWorkbuddyVaultEntry({
          dshHome: path.dirname(target),
          region: workbuddyRegionKey(entry.region),
          account: entry,
        })
      } catch (err) {
        vaultError = String((err && err.message) || err)
      }
    }
  } else {
    let parsed = null
    if (raw.startsWith('{') || raw.startsWith('[')) {
      try { parsed = JSON.parse(raw) } catch (err) {
        throw new Error(`trae credential 不是合法 JSON：${String(err && err.message || err)}`)
      }
    }
    let entries
    if (Array.isArray(parsed)) {
      entries = parsed
    } else if (parsed && typeof parsed === 'object') {
      const list = traeCredentialList(parsed)
      entries = list.length ? list : [parsed]
    } else if (parsed !== null) {
      throw new Error('trae credential JSON 必须是对象（.trae-auth.cn.json 或 { accessToken, accountName?, host? }）或数组')
    } else {
      if (/\s/.test(raw)) {
        throw new Error('trae credential 需要合法 JSON（.trae-auth.cn.json 或 { accessToken, accountName?, host? }）或单个 JWT token 字符串')
      }
      entries = [{ accessToken: raw }]
    }
    const normalized = entries.map((entry, i) => normalizeTraeEntry(entry, i))
    const merged = mergeTraeCredential(existing, normalized)
    payload = merged.file
    accountCount = merged.accountCount
  }

  const backupFile = writeConnectorCredentialJson(target, payload)
  clearRouteCooldown(key)
  QUOTA_CACHE = { at: 0, data: null }
  return {
    ok: true,
    route: key,
    credentialFile: target,
    accountCount,
    backupFile,
    ...accountsFile === null ? {} : { accountsFile, accountsFileCount },
    ...vault === null ? {} : {
      vaultFile: vault.file,
      vaultAccountId: vault.accountId,
      vaultRegion: vault.region,
    },
    ...vaultError === null ? {} : { vaultError },
    updatedAt: payload.updatedAt || null,
  }
}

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

function requireConnectorRoute(route, allowed, fallback) {
  const key = String(route || fallback).trim().toLowerCase()
  if (key !== allowed) {
    throw new Error(`route 必须是 '${allowed}'（收到 '${route || ''}'）`)
  }
  return key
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

// Archive the account currently occupying one site's `.credentials.yaml` slot into the pool,
// WITHOUT touching the credential file. Used by the PAT login, whose CLI rewrites the file
// itself before this server sees the new payload. Never throws.
function archiveQwenworkActiveAccount(siteId) {
  const site = normalizeQwenworkSiteId(siteId)
  if (site === '') return { archived: null, error: `siteId 必须是 'cn' 或 'intl'（收到 '${siteId}'）` }
  try {
    const cred = readCredentialFile()
    const rec = cred && cred.records && typeof cred.records === 'object' ? cred.records[`llm-qwenwork/${site}`] : null
    const payload = rec && typeof rec === 'object' ? rec.payload : null
    if (!payload || typeof payload.token !== 'string' || payload.token.trim() === '') {
      return { archived: null, error: null }
    }
    const archived = upsertQwenworkPoolAccount({
      dshHome: ensureEffectiveDshHome(),
      siteId: site,
      payload,
      makeActive: false,
    })
    return { archived: { accountId: archived.accountId, accountKey: archived.accountKey }, error: null }
  } catch (err) {
    return { archived: null, error: String(err && err.message || err) }
  }
}

// Connector browser sign-in step 1: obtain a sign-in URL (and optionally open it), keeping a
// session in-process that a poll completes.
//   - workbuddy: browser OAuth (the upstream hands back a `state`), 10 min window;
//   - qwenwork: native PKCE device flow (no upstream call here), 5 min window.
async function accountsOAuthStart({ route, region, siteId, openBrowser } = {}) {
  const key = String(route || 'workbuddy').trim().toLowerCase()
  if (key === 'qwenwork') {
    const res = qwenworkDeviceStart({
      siteId: siteId || region || 'cn',
      openBrowser: openBrowser !== false,
    })
    const out = { action: 'accountsOAuthStart', route: key, ...res }
    if (res.ok) {
      out.next = { tool: 'neon_dsh_state', action: 'accountsOAuthPoll', loginId: res.loginId }
      out.hint = '在浏览器里完成千问办公一键登录后，用 accountsOAuthPoll 轮询结果；登录成功会立刻写入 .credentials.yaml 的 llm-qwenwork/<site> 记录。'
    }
    return out
  }
  const workbuddyKey = requireConnectorRoute(route, 'workbuddy', 'workbuddy')
  const res = await workbuddyOAuthStart({
    region: region || 'cn',
    openBrowser: openBrowser !== false,
  })
  const out = { action: 'accountsOAuthStart', route: workbuddyKey, ...res }
  if (res.ok) {
    out.next = { tool: 'neon_dsh_state', action: 'accountsOAuthPoll', loginId: res.loginId }
    out.hint = '在浏览器里完成登录后，用 accountsOAuthPoll 轮询结果；登录成功会立刻写入 WorkBuddy 凭据文件。'
  }
  return out
}

// Connector browser sign-in step 2: poll once.
//   - workbuddy: a completed login is persisted through the same code path as a manual
//     import, so the pool / account files and QUOTA_CACHE agree;
//   - qwenwork: a `qwo_` session (or an explicit route) polls the device token endpoint and
//     writes the credential record into .credentials.yaml.
async function accountsOAuthPoll({ route, loginId, region, siteId } = {}) {
  const id = String(loginId || '').trim()
  const key = String(route || '').trim().toLowerCase()
  if (key === 'qwenwork' || id.startsWith('qwo_')) {
    if (!id) {
      return { action: 'accountsOAuthPoll', route: 'qwenwork', ok: false, done: true, error: 'loginId is required（先调用 accountsOAuthStart 拿到 loginId）' }
    }
    let saved = null
    const res = await qwenworkDevicePoll({
      loginId: id,
      onCredential: (credentialSite, payload) => {
        saved = saveQwenworkCredentialPayload(credentialSite, payload)
        clearRouteCooldown('qwenwork')
        // The quota panel read .credentials.yaml earlier: drop its 15s cache so the new
        // account shows up on the very next read.
        QUOTA_CACHE = { at: 0, data: null }
      },
    })
    const out = { action: 'accountsOAuthPoll', route: 'qwenwork', ...res }
    if (saved) {
      out.credentialFile = saved.credentialFile
      out.recordKey = saved.recordKey
      if (saved.backupFile) out.backupFile = saved.backupFile
    }
    return out
  }
  const workbuddyKey = requireConnectorRoute(route, 'workbuddy', 'workbuddy')
  if (!id) {
    return { action: 'accountsOAuthPoll', route: workbuddyKey, ok: false, done: true, error: 'loginId is required（先调用 accountsOAuthStart 拿到 loginId）' }
  }
  let saved = null
  const res = await workbuddyOAuthPoll({
    loginId: id,
    region,
    onAccount: (account) => {
      saved = saveConnectorCredential({ route: 'workbuddy', credential: JSON.stringify(account) })
      clearRouteCooldown('workbuddy')
      QUOTA_CACHE = { at: 0, data: null }
    },
  })
  const out = { action: 'accountsOAuthPoll', route: workbuddyKey, ...res }
  if (saved) {
    out.credentialFile = saved.credentialFile
    out.accountCount = saved.accountCount
    if (saved.accountsFile) out.accountsFile = saved.accountsFile
    if (saved.accountsFileCount !== undefined) out.accountsFileCount = saved.accountsFileCount
    if (saved.vaultFile) out.vaultFile = saved.vaultFile
    if (saved.vaultError) out.vaultError = saved.vaultError
  }
  return out
}

// Trae local-client sync: decrypt <app>/User/globalStorage/storage.json for every installed
// edition and import whatever accounts the client is signed in to.
async function accountsSyncDesktop({ route } = {}) {
  const key = requireConnectorRoute(route, 'trae', 'trae')
  let lastSaved = null
  const res = await traeSyncDesktop({
    onImport: (account) => {
      const entry = {
        accessToken: account.accessToken,
        accountName: account.accountName,
        userId: account.userId,
        host: account.host,
        edition: account.edition,
        source: account.source || 'desktop',
        accountId: account.accountId,
        expiresAtMs: account.expiresAtMs,
      }
      if (account.refreshToken) entry.refreshToken = account.refreshToken
      if (account.refreshExpiresAtMs !== undefined) entry.refreshExpiresAtMs = account.refreshExpiresAtMs
      if (account.userRegion) entry.userRegion = account.userRegion
      if (account.tenantId) entry.tenantId = account.tenantId
      const saved = saveConnectorCredential({ route: 'trae', credential: JSON.stringify({ credentials: [entry] }) })
      clearRouteCooldown('trae')
      QUOTA_CACHE = { at: 0, data: null }
      lastSaved = saved
      return { credentialFile: saved.credentialFile, accountCount: saved.accountCount }
    },
  })
  const out = {
    action: 'accountsSyncDesktop',
    route: key,
    ...res,
    credentialFile: lastSaved ? lastSaved.credentialFile : null,
    accountCount: lastSaved ? lastSaved.accountCount : null,
  }
  if (!res.importedCount) {
    out.hint = '未在本机 Trae 客户端中找到登录态：先打开 Trae 桌面端完成登录，或用 accountsSaveCredential 手工导入 JWT。'
  }
  return out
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

// ---------- same-channel account rotation (+ daily check-in) ----------
//
// Two capabilities that share one data source — what the connectors already keep on disk:
//
//   1. ROTATION. A WorkBuddy pool (`<DSH home>/.workbuddy-pool.cn.json`) or a Trae credential
//      file (`<DSH home>/.trae-auth.cn.json`) may hold several accounts while a dispatch is
//      served by exactly one: the account its `rotation` record names. "Switch account" is
//      therefore a rewrite of that record — no re-login, no token exchange. It runs before a
//      dispatch (a spent / expired account would be picked again and fail identically) and
//      again after a 402 / 401 on the first attempt.
//
//   2. CHECK-IN. WorkBuddy, Trae and Doubao each grant a small daily reward which their own
//      desktop plugin claims on a timer. Without the desktop there is no timer, so this
//      server claims on the plugins' behalf (see connector-auth) and honours the panel's
//      `prefs.autoCheckinEnabled` switch.
const CHECKIN_ROUTES = ['workbuddy', 'trae', 'doubao']
/** Wait for the MCP handshake / first panel poll before touching the network on startup. */
const CHECKIN_START_DELAY_MS = 5000
/** Cross-day sweep interval: long enough to be invisible, short enough to catch midnight. */
const CHECKIN_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000

/** Env kill switch, so a test run never claims a real reward. */
function autoCheckinDisabled() {
  const raw = String(process.env.NEON_DSH_AUTO_CHECKIN || '').trim().toLowerCase()
  return raw === '0' || raw === 'false' || raw === 'off' || raw === 'no'
}

/** Sanitise a `routes` argument: unknown / duplicate names are dropped, empty means all. */
function checkinRouteList(value) {
  if (!Array.isArray(value) || !value.length) return CHECKIN_ROUTES.slice()
  const out = []
  for (const raw of value) {
    const key = String(raw || '').trim().toLowerCase()
    if (CHECKIN_ROUTES.includes(key) && !out.includes(key)) out.push(key)
  }
  return out.length ? out : CHECKIN_ROUTES.slice()
}

/**
 * The DSH home the check-in applies to.
 *
 * The workbuddy vault is the only per-account store that can live in EITHER home (desktop or
 * the plugin-owned standalone fallback), so the home actually holding accounts wins; the
 * effective home is both the tie-breaker and the fallback when nothing is signed in yet.
 */
function checkinHome() {
  const fallback = effectiveDshHome()
  let best = fallback
  let bestCount = -1
  for (const home of workbuddyHomeList()) {
    let count = 0
    try {
      count = fs.readdirSync(path.join(home, 'workbuddy-vault', 'cn'))
        .filter((name) => /^[0-9a-f]{24}\.json$/.test(name)).length
    } catch {}
    if (count > bestCount) {
      bestCount = count
      best = home
    }
  }
  return best
}

/**
 * Run the daily check-in for the requested channels.
 *
 * Channels run SEQUENTIALLY: each performs at most a couple of upstream calls, and a slow or
 * hanging channel must not delay the ones behind a shared deadline. A channel that throws is
 * reported as a failed row instead of failing the whole sweep.
 *
 * @param {{ routes?: string[], force?: boolean }} [options]
 * @returns {Promise<{ ok: boolean, day: string, claimed: number, already: number,
 *   failed: number, routes: object[], checkinStatus: object, checkedAtMs: number }>}
 */
async function runAllCheckins({ routes, force = false } = {}) {
  const wanted = checkinRouteList(routes)
  const dshHome = checkinHome()
  const results = []
  let claimed = 0
  let already = 0
  let failed = 0

  for (const route of wanted) {
    const startedAtMs = Date.now()
    let res
    try {
      if (route === 'workbuddy') res = await runWorkbuddyCheckin({ dshHome, force: !!force })
      else if (route === 'trae') res = await runTraeCheckin({ dshHome, force: !!force })
      else res = await runDoubaoCheckin({ dshHome, doubaoLibDir: getDoubaoLibDir(), force: !!force })
    } catch (err) {
      res = {
        ok: false,
        route,
        day: checkinDayBeijing(),
        claimed: 0,
        already: 0,
        failed: 1,
        rows: [],
        error: String((err && err.message) || err),
      }
    }
    claimed += Number(res.claimed) || 0
    already += Number(res.already) || 0
    failed += Number(res.failed) || 0
    results.push({ ...res, durationMs: Date.now() - startedAtMs })
  }

  // A granted reward moves the account's balance: any cached quota is now a lie.
  if (claimed > 0) QUOTA_CACHE = { at: 0, data: null }
  const status = getCheckinStatus({ dshHome })
  return {
    ok: failed === 0,
    day: status.day,
    claimed,
    already,
    failed,
    routes: results,
    checkinStatus: status.routes,
    checkedAtMs: status.checkedAtMs,
  }
}

/** A candidate a dispatch may serve: it carries a token and has not expired. */
function poolRowUsable(row, nowMs = Date.now()) {
  if (!row || typeof row !== 'object') return false
  if (typeof row.accessToken !== 'string' || row.accessToken.trim() === '') return false
  const expiresAtMs = typeof row.expiresAtMs === 'number' ? row.expiresAtMs : 0
  return !(expiresAtMs > 0 && expiresAtMs <= nowMs)
}

/** Measured credit totals by account id, from the last quota sweep (may be empty). */
function measuredWorkbuddyTotals() {
  const totals = new Map()
  const cached = QUOTA_CACHE.data && QUOTA_CACHE.data.workbuddy
  const rows = cached && Array.isArray(cached.allAccounts) ? cached.allAccounts : []
  for (const row of rows) {
    if (!row || typeof row.accountId !== 'string' || row.accountId === '') continue
    if (typeof row.total === 'number') totals.set(row.accountId, row.total)
  }
  return totals
}

/**
 * Every WorkBuddy account this machine can serve, with its token and last known credit.
 *
 * Three stores can describe the same account (pool file, full-record file, vault), so rows are
 * de-duplicated by account id AND by token: two ids for one token is the same account, and
 * "rotate to the other id" would be a rotation in name only.
 */
function workbuddyPoolCandidates() {
  const poolFile = connectorCredentialFile('workbuddy')
  const pool = readConnectorCredentialJson(poolFile) || {}
  const credits = pool.credits && typeof pool.credits === 'object' && !Array.isArray(pool.credits) ? pool.credits : {}
  const measured = measuredWorkbuddyTotals()
  const rows = []
  const seenIds = new Set()
  const seenTokens = new Set()

  const add = (row, idHint) => {
    if (!row || typeof row !== 'object') return
    const accountId = String(row.accountId || idHint || '').trim()
    if (accountId === '' || seenIds.has(accountId)) return
    const accessToken = String(row.accessToken || row.token || '').trim()
    if (accessToken !== '' && seenTokens.has(accessToken)) return
    const cachedCredit = credits[accountId] && typeof credits[accountId] === 'object' ? credits[accountId].credits : null
    const cachedTotal = cachedCredit && typeof cachedCredit.total === 'number' ? cachedCredit.total : null
    seenIds.add(accountId)
    if (accessToken !== '') seenTokens.add(accessToken)
    rows.push({
      accountId,
      accountName: row.accountName || row.nickname || row.uin || null,
      accessToken,
      expiresAtMs: firstNumber(row.expiresAtMs, row.accessTokenExpires) ?? 0,
      total: measured.has(accountId) ? measured.get(accountId) : cachedTotal,
    })
  }

  for (const [id, row] of Object.entries(workbuddyPoolAccountMap(pool))) add(row, id)

  // A pool row may only carry an id; `.workbuddy-accounts.json` is where its token lives.
  const records = readConnectorCredentialJson(workbuddyAccountsFile())
  const recordRows = Array.isArray(records && records.accounts) ? records.accounts : []
  const recordById = new Map()
  for (const row of recordRows) {
    const id = String((row && (row.accountId || row.uid)) || '').trim()
    if (id !== '') recordById.set(id, row)
  }
  for (const row of rows) {
    if (row.accessToken !== '') continue
    const match = recordById.get(row.accountId)
    if (!match) continue
    row.accessToken = String(match.accessToken || '').trim()
    if (!row.expiresAtMs) row.expiresAtMs = firstNumber(match.expiresAtMs) ?? 0
    if (row.accessToken !== '') seenTokens.add(row.accessToken)
  }
  for (const row of recordRows) add(row, String((row && (row.accountId || row.uid)) || ''))

  // The vault holds the freshest token of an account that was signed in natively.
  for (const home of workbuddyHomeList()) {
    const read = readWorkbuddyVaultAccounts({ dshHome: home })
    for (const entry of read.accounts) add(entry, entry.accountId)
  }
  return { poolFile, rows }
}

/** Every Trae account in the credential file, with its token and expiry. */
function traePoolCandidates() {
  const poolFile = connectorCredentialFile('trae')
  const document = readConnectorCredentialJson(poolFile) || {}
  const rows = []
  const seenIds = new Set()
  const seenTokens = new Set()
  for (const entry of dedupeTraeCredentials(traeCredentialList(document))) {
    const edition = entry && typeof entry.edition === 'string' && entry.edition !== '' ? entry.edition : 'cn'
    const account = normalizeTraeAccount(entry, { edition })
    if (!account || seenIds.has(account.accountId)) continue
    if (account.accessToken !== '' && seenTokens.has(account.accessToken)) continue
    seenIds.add(account.accountId)
    if (account.accessToken !== '') seenTokens.add(account.accessToken)
    rows.push({
      accountId: account.accountId,
      accountName: account.accountName || `Trae ${rows.length + 1}`,
      accessToken: account.accessToken,
      expiresAtMs: typeof account.expiresAtMs === 'number' ? account.expiresAtMs : 0,
      // No credit figure is cached for Trae (its usage endpoint needs a live call).
      total: firstNumber(entry && entry.total, entry && entry.totalBalance),
    })
  }
  return { poolFile, rows }
}

function poolCandidatesOf(route) {
  const key = String(route || '').trim().toLowerCase()
  if (key === 'workbuddy') return workbuddyPoolCandidates()
  if (key === 'trae') return traePoolCandidates()
  return { poolFile: null, rows: [] }
}

/** The account id a pool file's `rotation` record currently names ('' when it has none). */
function readRotationAccountId(poolFile) {
  const document = readConnectorCredentialJson(poolFile)
  const rotation = document && document.rotation && typeof document.rotation === 'object' ? document.rotation : null
  if (!rotation) return ''
  return String(rotation.accountId || '').trim()
}

/**
 * Make sure the pool's rotation names a USABLE account before a dispatch reads it.
 *
 * A rotated-away, expired or spent account is replaced; a healthy one is left alone (this runs
 * on every attempt, so it must be a no-op in the common case). The "best account" selection
 * decides whether a replacement even exists — with nothing usable there is nothing to switch
 * to, and the dispatch is left to report the real upstream failure.
 */
function ensureHealthyPoolRotation(route) {
  const { poolFile, rows } = poolCandidatesOf(route)
  if (!poolFile || !rows.length) return { ok: true, rotated: false, reason: 'no-pool' }
  const current = readRotationAccountId(poolFile)
  if (current === '') return { ok: true, rotated: false, reason: 'no-rotation' }
  const currentRow = rows.find((row) => row.accountId === current) || null
  const currentHealthy = !!currentRow
    && poolRowUsable(currentRow)
    && !(typeof currentRow.total === 'number' && currentRow.total <= 0)
  if (currentHealthy) return { ok: true, rotated: false, accountId: current }

  const best = selectBestPoolAccount({ poolFile, accounts: rows })
  if (!best.ok) return { ok: false, rotated: false, reason: 'no-usable-account', currentAccountId: current }
  const rotated = rotatePoolAccount({ poolFile, excludeAccountIds: [current], accounts: rows })
  if (!rotated.switched) {
    return { ok: false, rotated: false, reason: rotated.reason || 'no-other-account', currentAccountId: current }
  }
  return { ok: true, rotated: true, accountId: rotated.accountId, previousAccountId: current }
}

/**
 * Rotate one channel to its next account after a 402 / 401.
 *
 * The account that just failed (and every account already tried in this job) is excluded, so a
 * retry lands somewhere new. Returns null when there is nowhere to go — the caller then falls
 * back to the ordinary cross-channel path.
 */
function rotateSameRouteAccount(route, triedAccountIds) {
  const { poolFile, rows } = poolCandidatesOf(route)
  if (!poolFile || !rows.length) return null
  const tried = triedAccountIds instanceof Set ? triedAccountIds : new Set()
  const current = readRotationAccountId(poolFile)
  if (current !== '') tried.add(current)
  // An account already known to be out of credit is not a retry target: rotating onto it would
  // reproduce the same 402 and burn the single same-channel attempt for nothing.
  for (const row of rows) {
    if (typeof row.total === 'number' && row.total <= 0) tried.add(row.accountId)
  }
  const rotated = rotatePoolAccount({ poolFile, excludeAccountIds: [...tried], accounts: rows })
  if (!rotated.switched) return null
  tried.add(rotated.accountId)
  // The cached quota belongs to the account we just left.
  QUOTA_CACHE = { at: 0, data: null }
  return rotated
}

// ---------- QwenWork multi-account pool (dispatch side) ----------
//
// `.credentials.yaml` holds ONE QwenWork account per site; the pool keeps every account that has
// signed in. A dispatch therefore has the same three pool-aware duties as WorkBuddy / Trae:
//   1. BEFORE a dispatch, replace an expired / spent active account with a usable one;
//   2. after a 402 / 401, retry on a DIFFERENT account of the same channel;
//   3. let the user switch accounts by hand (qwenworkSwitchAccount / qwenwork_switch).

// The account each site's `.credentials.yaml` slot currently holds.
function activeQwenworkAccounts() {
  const cred = readCredentialFile()
  const out = []
  for (const siteId of ['cn', 'intl']) {
    const rec = cred && cred.records && typeof cred.records === 'object' ? cred.records[`llm-qwenwork/${siteId}`] : null
    const payload = rec && typeof rec === 'object' ? rec.payload : null
    if (!payload || typeof payload.token !== 'string' || payload.token.trim() === '') continue
    const accountId = qwenworkAccountIdOf(payload)
    if (accountId === '') continue
    out.push({ siteId, accountId, accountKey: qwenworkAccountKey(siteId, accountId), payload })
  }
  return out
}

/** Whether one active account is past its token expiry (its payload or its pool row says so). */
function qwenworkAccountExpired(account, row = null) {
  const payload = account && account.payload ? account.payload : {}
  const expiresAt = payload.expiresAt || payload.expires_at || (row && row.expiresAt) || null
  const ms = expiresAt === null ? NaN : Date.parse(expiresAt)
  return Number.isFinite(ms) && ms <= Date.now()
}

/**
 * Point each site's credentials slot at a usable account BEFORE the worker reads it.
 *
 * An expired or demonstrably spent account (remaining <= 0 in the pool) is replaced by the best
 * other account of that site; a healthy slot is left untouched, so the common dispatch pays only
 * two small file reads. When nothing else is usable the slot is left alone and the worker reports
 * the real upstream failure.
 */
async function ensureHealthyQwenworkRotation() {
  const home = effectiveDshHome()
  const pool = readQwenworkPool({ dshHome: home })
  const attempts = []
  for (const account of activeQwenworkAccounts()) {
    const row = pool.accounts.find((x) => x.siteId === account.siteId && x.accountId === account.accountId) || null
    const expired = qwenworkAccountExpired(account, row)
    const spent = !!row && typeof row.remaining === 'number' && row.remaining <= 0
    if (!expired && !spent) continue
    const rotated = await rotateQwenworkPoolAccount({
      dshHome: home,
      siteId: account.siteId,
      excludeAccountIds: [account.accountId],
      onActivate: (site, payload) => saveQwenworkCredentialPayload(site, payload),
    })
    attempts.push({ fromAccountId: account.accountId, reason: expired ? 'expired' : 'quota-exhausted', ...rotated })
    if (rotated.switched) {
      QUOTA_CACHE = { at: 0, data: null }
      return { ok: true, switched: true, attempts }
    }
  }
  return { ok: true, switched: false, attempts }
}

/**
 * Rotate one QwenWork site to its next account after a 402 / 401.
 *
 * The account that just failed and every account already tried in this job are excluded, so the
 * retry lands somewhere new. Returns null when there is nowhere to go: the caller then falls back
 * to the ordinary cross-channel path.
 */
async function rotateSameRouteQwenworkAccount(triedAccountIds) {
  const home = effectiveDshHome()
  const pool = readQwenworkPool({ dshHome: home })
  const tried = triedAccountIds instanceof Set ? triedAccountIds : new Set()
  for (const account of activeQwenworkAccounts()) {
    tried.add(account.accountId)
    // An account already known to be out of credit is not a retry target.
    for (const row of pool.accounts) {
      if (row.siteId === account.siteId && typeof row.remaining === 'number' && row.remaining <= 0) {
        tried.add(row.accountId)
      }
    }
    const rotated = await rotateQwenworkPoolAccount({
      dshHome: home,
      siteId: account.siteId,
      excludeAccountIds: [...tried],
      onActivate: (site, payload) => saveQwenworkCredentialPayload(site, payload),
    })
    if (!rotated.switched) continue
    tried.add(rotated.accountId)
    // The cached quota belongs to the account we just left.
    QUOTA_CACHE = { at: 0, data: null }
    return rotated
  }
  return null
}

/**
 * Manually make one pooled account the active account of its site.
 *
 * Writes that account's payload into `.credentials.yaml` (as the `{ kind, payload }` record the
 * credential store accepts), moves `rotation[siteId]` onto it, archives the account it replaces,
 * and drops the quota cache so the next read reflects the switch.
 */
async function switchQwenworkAccount({ siteId, accountId } = {}) {
  const site = normalizeQwenworkSiteId(siteId)
  if (site === '') throw new Error(`siteId 必须是 'cn' 或 'intl'（收到 '${siteId}'）`)
  const wanted = String(accountId || '').trim()
  if (wanted === '') {
    throw new Error('accountId is required（先用 deepseek_accounts { action: "list" } 查看千问办公账号池）')
  }
  const pool = readQwenworkPool({ dshHome: ensureEffectiveDshHome() })
  const siteAccounts = pool.accounts.filter((row) => row.siteId === site)
  const target = siteAccounts.find((row) => row.accountId === wanted || qwenworkAccountKey(site, row.accountId) === wanted) || null
  if (!target) {
    return {
      ok: false,
      action: 'qwenworkSwitchAccount',
      siteId: site,
      accountId: wanted,
      poolFile: pool.poolFile,
      availableAccounts: siteAccounts.map((row) => ({
        accountId: row.accountId,
        accountName: row.accountName ?? null,
        remaining: typeof row.remaining === 'number' ? row.remaining : null,
      })),
      error: `千问办公账号池里没有 ${site}:${wanted}`,
    }
  }
  const previous = activeQwenworkAccounts().find((account) => account.siteId === site) || null
  const saved = saveQwenworkCredentialPayload(site, target.payload)
  QUOTA_CACHE = { at: 0, data: null }
  return {
    ok: true,
    action: 'qwenworkSwitchAccount',
    siteId: site,
    accountId: target.accountId,
    accountKey: qwenworkAccountKey(site, target.accountId),
    accountName: target.accountName ?? null,
    plan: target.plan ?? null,
    remaining: typeof target.remaining === 'number' ? target.remaining : null,
    previousAccountId: previous ? previous.accountId : null,
    credentialFile: saved.credentialFile,
    recordKey: saved.recordKey,
    poolFile: pool.poolFile,
    pool: saved.pool,
  }
}

// ---------- automatic daily check-in ----------

let AUTO_CHECKIN_RUNNING = false

/**
 * One scheduler tick: claim whatever is still outstanding today.
 *
 * Only channels that are not `done` are addressed, so the 6-hour heartbeat never re-claims (and
 * never re-asks the upstream about) a finished day. Everything is wrapped: a background sweep
 * must never be able to crash the server or reject an unhandled promise.
 */
async function autoCheckinTick() {
  if (AUTO_CHECKIN_RUNNING || autoCheckinDisabled()) return null
  let prefs = {}
  try {
    prefs = readPanelState().prefs || {}
  } catch {}
  if (prefs.autoCheckinEnabled === false) return null
  let status
  try {
    status = getCheckinStatus({ dshHome: checkinHome() })
  } catch {
    return null
  }
  const pending = checkinRouteList(status.pendingRoutes)
  if (!pending.length) return null
  AUTO_CHECKIN_RUNNING = true
  try {
    return await runAllCheckins({ routes: pending })
  } catch {
    return null
  } finally {
    AUTO_CHECKIN_RUNNING = false
  }
}

// The first attempt waits for the MCP handshake / first panel poll, and both timers are
// unref'd: a background nicety must never keep the process alive.
function scheduleAutoCheckin() {
  if (autoCheckinDisabled()) return
  try {
    const firstAttempt = setTimeout(() => { autoCheckinTick().catch(() => {}) }, CHECKIN_START_DELAY_MS)
    if (typeof firstAttempt.unref === 'function') firstAttempt.unref()
    const heartbeat = setInterval(() => { autoCheckinTick().catch(() => {}) }, CHECKIN_SWEEP_INTERVAL_MS)
    if (typeof heartbeat.unref === 'function') heartbeat.unref()
  } catch {}
}

scheduleAutoCheckin()

async function collectAccounts() {
  const out = { ok: true, fetchedAt: new Date().toISOString(), accounts: {} }

  const workbuddyPromise = (async () => {
    const file = connectorCredentialFile('workbuddy')
    const info = {
      route: 'workbuddy', displayName: 'WorkBuddy', credentialFile: file,
      exists: fs.existsSync(file), loggedIn: false, totalCredits: null, quotaSource: null, accounts: [],
    }
    if (!info.exists) { info.error = '未找到 WorkBuddy 池文件'; return info }
    try {
      const q = await quotaWorkbuddy()
      if (!q || !q.ok) { info.error = (q && q.error) || 'WorkBuddy 额度查询失败'; return info }
      info.loggedIn = true
      info.totalCredits = typeof q.totalCredits === 'number' ? q.totalCredits : null
      info.quotaSource = q.liveSource || 'local'
      const list = (Array.isArray(q.live) && q.live.length) ? q.live : (Array.isArray(q.accounts) ? q.accounts : [])
      info.accounts = list.map((a) => ({
        accountId: a.accountId || null,
        accountName: a.accountName || null,
        total: typeof a.total === 'number' ? a.total : null,
        selected: !!a.selected,
        expiringSoon: a.expiringSoon ?? null,
        nearestExpiryMs: a.nearestExpiryMs ?? null,
      }))
    } catch (err) { info.error = String(err && err.message || err) }
    return info
  })()

  const qwenworkPromise = (async () => {
    const file = path.join(effectiveDshHome(), '.credentials.yaml')
    const info = {
      route: 'qwenwork', displayName: '千问办公 (QwenWork)', credentialFile: file,
      poolFile: path.join(effectiveDshHome(), '.qwenwork-pool.json'),
      exists: fs.existsSync(file), loggedIn: false, sites: [], accounts: [], totalRemaining: 0,
    }
    try {
      // The pool is the source of truth for "which accounts exist"; quotaQwenwork() merges it with
      // `.credentials.yaml` and measures every account, so the panel sees the whole pool instead of
      // only the two slots the credential file can hold.
      const q = await quotaQwenwork()
      info.accounts = (q && Array.isArray(q.accounts) ? q.accounts : []).map((a) => ({
        accountId: a.accountId,
        accountName: a.accountName ?? null,
        siteId: a.siteId,
        plan: a.plan ?? null,
        remaining: typeof a.remaining === 'number' ? a.remaining : null,
        selected: !!a.selected,
        expiresAt: a.expiresAt ?? null,
        ok: a.ok !== false,
      }))
      info.sites = (q && Array.isArray(q.sites) && q.sites.length)
        ? q.sites
        : ['cn', 'intl'].map((siteId) => ({
          siteId, loggedIn: false, endpoint: null, tokenExpiresAt: null,
          accountName: null, plan: null, remaining: null, expiresAt: null, accountCount: 0,
        }))
      info.totalRemaining = typeof (q && q.totalRemaining) === 'number' ? q.totalRemaining : 0
      info.loggedIn = info.accounts.length > 0 || info.sites.some((s) => s.loggedIn)
      if (info.loggedIn) {
        if (q && q.ok) {
          const active = info.accounts.find((a) => a.selected) || info.accounts[0] || null
          info.accountId = active ? active.accountId : null
          info.accountName = active ? active.accountName : null
          info.plan = active ? active.plan : null
          info.remaining = typeof (q.totalRemaining) === 'number' ? q.totalRemaining : null
        } else if (q && q.error) { info.error = q.error }
      }
    } catch (err) { info.error = String(err && err.message || err) }
    return info
  })()

  const traePromise = (async () => {
    const file = connectorCredentialFile('trae')
    const info = {
      route: 'trae', displayName: 'Trae', credentialFile: file,
      exists: fs.existsSync(file), loggedIn: false, accounts: [],
    }
    if (!info.exists) { info.error = '未找到 Trae 凭据'; return info }
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'))
      // Same collapse as quotaTrae(): a duplicated history must not show the account twice.
      const creds = dedupeTraeCredentials(traeCredentialList(j))
      info.accounts = creds.map((c, i) => ({
        accountName: c.accountName || c.userId || `账号 ${i + 1}`,
        userId: c.userId || null,
        host: c.host || null,
        hasToken: !!c.accessToken,
      }))
      info.loggedIn = info.accounts.some((a) => a.hasToken)
      if (info.loggedIn) {
        const q = await quotaTrae()
        if (q && q.ok) {
          info.totalBalance = typeof q.totalBalance === 'number' ? q.totalBalance : null
          info.totalQuota = typeof q.totalQuota === 'number' ? q.totalQuota : null
          info.used = typeof q.used === 'number' ? q.used : null
          for (const a of Array.isArray(q.accounts) ? q.accounts : []) {
            const slot = info.accounts.find((x) => x.accountName === a.accountName)
            if (slot) { slot.ok = !!a.ok; slot.totalBalance = a.totalBalance ?? null }
          }
        } else if (q && q.error) { info.error = q.error }
      }
    } catch (err) { info.error = String(err && err.message || err) }
    return info
  })()

  const doubaoPromise = (async () => {
    const libDir = getDoubaoLibDir()
    const info = {
      route: 'doubao', displayName: '豆包 (Doubao)', connectorLibDir: libDir,
      connectorInstalled: fs.existsSync(libDir), loggedIn: false, browserSession: false,
    }
    try {
      const q = await quotaDoubao()
      if (q && q.ok) {
        info.loggedIn = true
        info.browserSession = true
        info.plan = q.plan || null
        info.planActive = !!q.planActive
        info.exhausted = !!q.exhausted
        info.windows = Array.isArray(q.windows) ? q.windows : []
        info.remaining = doubaoRemainingAmount(q)
      } else { info.error = (q && q.error) || '豆包会话不可用' }
    } catch (err) { info.error = String(err && err.message || err) }
    return info
  })()

  const apikeyPromise = (async () => {
    const info = { route: 'apikey', displayName: 'DeepSeek API Key', ...detectApiKey() }
    try {
      if (info.configured) {
        const q = await quotaApikey()
        if (q && q.ok) { info.isAvailable = !!q.isAvailable; info.balanceCny = apikeyCnyBalance(q) }
        else if (q && q.error) { info.error = q.error }
      }
    } catch (err) { info.error = String(err && err.message || err) }
    return info
  })()

  const [workbuddyAccount, qwenworkAccount, traeAccount, doubaoAccount, apikeyAccount] = await Promise.all([
    workbuddyPromise, qwenworkPromise, traePromise, doubaoPromise, apikeyPromise,
  ])
  out.accounts.workbuddy = workbuddyAccount
  out.accounts.qwenwork = qwenworkAccount
  out.accounts.trae = traeAccount
  out.accounts.doubao = doubaoAccount
  out.accounts.apikey = apikeyAccount

  out.accounts.account = (() => {
    const cred = readCredentialFile()
    const token = cred && cred.records && cred.records['deepseek-account-platform/default']
      && cred.records['deepseek-account-platform/default'].payload
      && cred.records['deepseek-account-platform/default'].payload.token
    return {
      route: 'account',
      displayName: 'DeepSeek 账号',
      loggedIn: !!token,
      credentialFile: path.join(effectiveDshHome(), '.credentials.yaml'),
      hint: '官方账号登录态由 DSH 桌面端维护，本工具只读取本地凭据令牌是否存在。',
    }
  })()

  // Lets the panel UI tell "standalone" from "DSH desktop" mode.
  out.runtime = describeRuntime()

  return out
}

// ---------- connector version check & update ----------

function compareSemver(a, b) {
  if (!a || !b) return 0
  const pa = String(a).replace(/^v/, '').split('-')[0].split('.').map((x) => parseInt(x, 10) || 0)
  const pb = String(b).replace(/^v/, '').split('-')[0].split('.').map((x) => parseInt(x, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const da = pa[i] || 0
    const db = pb[i] || 0
    if (da !== db) return da < db ? -1 : 1
  }
  return a === b ? 0 : (String(a).includes('-') && !String(b).includes('-') ? -1 : 0)
}

async function checkConnectors() {
  const { list } = loadChannelRegistry()
  const desktopPresent = fs.existsSync(DESKTOP_PROFILE_DIR)
  const seen = new Set()
  const pkgs = []
  for (const ch of list) {
    if (ch.kind !== 'connector' || !ch.pluginPackage) continue
    if (seen.has(ch.pluginPackage)) continue
    seen.add(ch.pluginPackage)
    pkgs.push({ route: ch.route, displayName: ch.displayName || ch.route, packageName: ch.pluginPackage })
  }
  // A missing package — or a machine without the DSH desktop profile at all — still resolves
  // package name + npm latest, so the panel can offer a one-click install instead of erroring.
  const results = await Promise.all(pkgs.map(async (item) => {
    const dir = resolveConnectorPkgDir(item.packageName)
    let installed = false
    let currentVersion = null
    let location = 'missing'
    const pkgJson = path.join(dir, 'package.json')
    try {
      if (fs.existsSync(pkgJson)) {
        installed = true
        location = dir.startsWith(__dirname) ? 'plugin' : 'desktop'
        try { currentVersion = JSON.parse(fs.readFileSync(pkgJson, 'utf8')).version || null } catch {}
      }
    } catch {}
    let latestVersion = null
    let checkError = null
    try {
      const reg = await withTimeout(async (signal) => {
        const r = await fetch(`https://registry.npmjs.org/${encodeURIComponent(item.packageName)}/latest`, {
          headers: { Accept: 'application/json' },
          signal,
        })
        if (!r.ok) throw new Error('HTTP ' + r.status)
        return await r.json()
      }, 6000)
      latestVersion = (reg && reg.version) || null
    } catch (err) {
      checkError = String(err && err.message || err)
    }
    const hasUpdate = !!(installed && currentVersion && latestVersion && compareSemver(currentVersion, latestVersion) < 0)
    return {
      ...item,
      installed,
      location,
      needsInstall: !installed,
      currentVersion,
      latestVersion,
      hasUpdate,
      checkError,
      pkgDir: dir,
      installTarget: resolveInstallWorkDir({ location }),
    }
  }))
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    updatesAvailable: results.filter((r) => r.hasUpdate).length,
    missing: results.filter((r) => r.needsInstall).length,
    desktopPresent,
    standalone: !desktopPresent,
    runtime: describeRuntime(),
    connectors: results,
  }
}

// Where a connector should be installed. Standalone machines (no DSH desktop profile) install
// into the plugin's own node_modules; otherwise the desktop profile is used when it is a real
// npm project, and the plugin dir remains the last resort.
function resolveInstallWorkDir(target) {
  const location = (target && target.location) || 'missing'
  if (location === 'plugin') return __dirname
  if (location === 'desktop') return DESKTOP_PROFILE_DIR
  if (fs.existsSync(DESKTOP_PROFILE_DIR) && fs.existsSync(path.join(DESKTOP_PROFILE_DIR, 'package.json'))) {
    return DESKTOP_PROFILE_DIR
  }
  return __dirname
}

async function updateConnectors({ packages } = {}) {
  const status = await checkConnectors()
  let targets = Array.isArray(packages) && packages.length
    ? status.connectors.filter((c) => packages.includes(c.packageName) || packages.includes(c.route))
    : status.connectors.filter((c) => c.hasUpdate)

  if (!targets.length) {
    const missing = status.connectors.filter((c) => c.needsInstall).map((c) => c.packageName)
    return {
      ok: true,
      updated: [],
      message: missing.length
        ? `已安装的连接器均为最新版本；尚未安装：${missing.join(', ')}（传 packages 可一键安装）`
        : '所有连接器均已是最新版本',
      status,
    }
  }

  const byDir = new Map()
  for (const t of targets) {
    const workDir = resolveInstallWorkDir(t)
    if (!byDir.has(workDir)) byDir.set(workDir, [])
    byDir.get(workDir).push({ packageName: t.packageName, latestVersion: t.latestVersion || null })
  }

  const logs = []
  for (const [workDir, items] of byDir.entries()) {
    const usePnpm = workDir === DESKTOP_PROFILE_DIR && fs.existsSync(path.join(workDir, 'pnpm-lock.yaml'))
    // 有精确最新版本时直接钉版本号，绕开 pnpm minimumReleaseAge 对 @latest 的静默拦截
    const specs = items.map((item) => item.latestVersion ? `${item.packageName}@${item.latestVersion}` : `${item.packageName}@latest`)
    const pkgMgr = usePnpm ? 'pnpm' : 'npm'
    const pkgArgs = usePnpm
      ? ['add', '--reporter=append-only', ...specs]
      : ['install', '--no-audit', '--no-fund', ...specs]
    const cmdLine = `${pkgMgr} ${pkgArgs.join(' ')}`
    const timeoutMs = usePnpm ? 180000 : 120000
    const res = await new Promise((resolve) => {
      // Run npm/pnpm directly inside the target dir — no powershell.exe wrapper — so this works
      // on Windows/macOS/Linux. `shell` is only needed on Windows to resolve the npm.cmd shim.
      let child = null
      try {
        child = spawn(pkgMgr, pkgArgs, {
          cwd: workDir,
          windowsHide: true,
          shell: process.platform === 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env },
        })
      } catch (e) {
        resolve({ ok: false, error: String(e), command: cmdLine, workDir })
        return
      }
      let out = ''
      let err = ''
      const timer = setTimeout(() => { killProcessTree(child); resolve({ ok: false, error: `update timed out (${Math.round(timeoutMs / 1000)}s)` }) }, timeoutMs)
      child.stdout.on('data', (d) => { out += d.toString('utf8') })
      child.stderr.on('data', (d) => { err += d.toString('utf8') })
      child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: String(e) }) })
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ ok: code === 0, exitCode: code, command: cmdLine, workDir, stdoutTail: out.slice(-1000), stderrTail: err.slice(-1000) })
      })
    })
    logs.push(res)
    if (!res.ok) {
      const detail = res.stderrTail || res.error || 'exit ' + res.exitCode
      const lockedHint = /EBUSY|EPERM|ELIFECYCLE|locked|os error 32|另一个程序正在使用此文件|being used by another process/i.test(`${res.stderrTail || ''}\n${res.stdoutTail || ''}`)
        ? '（可能被正在运行的 DSH 桌面端占用文件，请先关闭 DSH 桌面端后重试）'
        : ''
      return { ok: false, error: `更新失败 (${cmdLine}): ${detail}${lockedHint}`, logs }
    }
  }

  const sync = await runSyncRoutes({ dryRun: false, discover: true })
  const nextStatus = await checkConnectors()
  return {
    ok: true,
    updated: targets.map((t) => t.packageName),
    logs,
    syncOk: !!(sync && sync.ok),
    routes: listRoutes(),
    status: nextStatus,
  }
}

// ---------- sync routes ----------

function runSyncRoutes({ dryRun, discover = true } = {}) {
  return new Promise((resolve) => {
    if (!fs.existsSync(SYNC_SCRIPT)) {
      resolve({ ok: false, error: `sync script not found: ${SYNC_SCRIPT}` })
      return
    }
    // SYNC_MODE === 'node' uses the bundled cross-platform sync-routes.mjs runner on process.execPath;
    // an explicit NEON_DSH_SYNC_SCRIPT=*.ps1 keeps the PowerShell path.
    const usesNode = SYNC_MODE === 'node'
    const args = usesNode
      ? [SYNC_SCRIPT, '--desktop-home', DESKTOP_HOME, '--routes-dir', ROUTES_DIR]
      : ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SYNC_SCRIPT, '-DesktopHome', DESKTOP_HOME, '-RoutesDir', ROUTES_DIR]
    if (usesNode) {
      if (discover) args.push('--discover')
      if (dryRun) args.push('--dry-run')
    } else {
      if (discover) args.push('-Discover')
      if (dryRun) args.push('-DryRun')
    }
    const child = spawn(usesNode ? process.execPath : POWER_SHELL, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NEON_DSH_DESKTOP_HOME: DESKTOP_HOME,
        NEON_DSH_ROUTES: ROUTES_DIR,
        NEON_DSH_DSH_HOME: EFFECTIVE_DSH_HOME,
        NEON_DSH_SYNC_DISCOVER: discover ? '1' : '0',
        NEON_DSH_SYNC_DRY_RUN: dryRun ? '1' : '0',
      },
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { killProcessTree(child) }, 30000)
    child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ ok: false, error: String(err) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const trimmed = stdout.trim()
      let parsed = null
      if (trimmed) {
        try { parsed = JSON.parse(trimmed) } catch {
          const idx = trimmed.indexOf('{')
          if (idx >= 0) { try { parsed = JSON.parse(trimmed.slice(idx)) } catch {} }
        }
      }
      if (parsed && typeof parsed === 'object') {
        resolve({ ...parsed, exitCode: code, updatedRoutes: listRoutes() })
      } else {
        resolve({ ok: false, exitCode: code, error: stderr.trim() || trimmed || 'sync-routes failed' })
      }
    })
  })
}

// ---------- manage route enabled models (without desktop GUI) ----------

function resolveConnectorMeta(route) {
  const { byRoute } = loadChannelRegistry()
  const key = String(route || '').trim().toLowerCase()
  const meta = byRoute.get(key)
  return { key, meta, pluginId: (meta && meta.pluginId) || `dsh-connect-${key}` }
}

function readChannelsDocRaw() {
  if (!fs.existsSync(CHANNELS_FILE)) return { version: 1, channels: [] }
  const raw = fs.readFileSync(CHANNELS_FILE, 'utf8').replace(/^\uFEFF/, '')
  return JSON.parse(raw)
}

function backupRoutesFile(file, baseName) {
  try {
    const backupDir = path.join(ROUTES_DIR, '.backups')
    fs.mkdirSync(backupDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    const target = path.join(backupDir, `${baseName}.${stamp}.bak`)
    fs.copyFileSync(file, target)
    const baks = fs.readdirSync(backupDir)
      .filter((f) => f.startsWith(`${baseName}.`) && f.endsWith('.bak'))
      .sort()
      .reverse()
    for (const old of baks.slice(10)) { try { fs.unlinkSync(path.join(backupDir, old)) } catch {} }
    return target
  } catch { return null }
}

function writeChannelsFileAtomic(doc) {
  const text = JSON.stringify(doc, null, 2) + '\n'
  const tmp = `${CHANNELS_FILE}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, CHANNELS_FILE)
  return text
}

function getDefaultModelsCatalog(key, meta) {
  const disabled = disabledModelSet(meta)
  const customApi = !!meta && meta.kind === CUSTOM_API_KIND
  const models = defaultModelEntries(meta).map((m) => {
    // custom-api: the effective window may come from modelSettings, so the selectable
    // context tiers are recomputed from it instead of the scanned default.
    const effectiveWindow = typeof m.currentBudget === 'number' ? m.currentBudget : m.contextWindow
    return {
      ...m,
      ...(customApi ? { contextOptions: computeContextOptions('custom', effectiveWindow, m.maxContextWindow) } : {}),
      enabled: !disabled.has(m.id),
    }
  })
  return {
    ok: true,
    route: key,
    source: 'channels.json',
    manager: 'defaultModels',
    ...(customApi ? { kind: CUSTOM_API_KIND, api: normalizeCustomApi(meta.api), baseURL: meta.baseURL || null } : {}),
    region: null,
    enabledModelIds: models.filter((m) => m.enabled).map((m) => m.id),
    disabledModelIds: models.filter((m) => !m.enabled).map((m) => m.id),
    modelSettings: normalizeStoredModelSettings(meta && meta.modelSettings),
    totalCatalog: models.length,
    models,
  }
}

// Merge incoming per-model overrides into a channels.json channel's `modelSettings` map.
// Returns the effective map that was applied (or null when nothing was supplied).
function mergeChannelModelSettings(channel, incoming, known) {
  if (!incoming) return null
  const current = normalizeStoredModelSettings(channel.modelSettings)
  const applied = {}
  for (const [id, entry] of Object.entries(incoming)) {
    if (known && known.size && !known.has(id)) continue
    const merged = { ...(current[id] || {}) }
    if (Object.prototype.hasOwnProperty.call(entry, 'contextWindow')) {
      if (typeof entry.contextWindow === 'number') merged.contextWindow = entry.contextWindow
      else delete merged.contextWindow
    }
    if (Object.prototype.hasOwnProperty.call(entry, 'thinkingEffort')) {
      if (entry.thinkingEffort) merged.thinkingEffort = entry.thinkingEffort
      else delete merged.thinkingEffort
    }
    if (Object.keys(merged).length) current[id] = merged
    else delete current[id]
    applied[id] = { ...merged }
  }
  if (Object.keys(current).length) channel.modelSettings = current
  else delete channel.modelSettings
  return applied
}

// qwenwork keeps a single generation.contextWindowTier in its route yml (per-dispatch budget
// overlay target). Mirror the chosen model's context window there so the saved setting survives.
function syncQwenworkGenerationTier(route, channel) {
  try {
    const settings = normalizeStoredModelSettings(channel && channel.modelSettings)
    let target = typeof (channel && channel.defaultModel) === 'string' && settings[channel.defaultModel]
      ? settings[channel.defaultModel]
      : null
    if (!target) {
      const withBudget = Object.values(settings).filter((s) => typeof s.contextWindow === 'number')
      if (withBudget.length === 1) target = withBudget[0]
    }
    if (!target || typeof target.contextWindow !== 'number') return false
    const yaml = loadYaml()
    if (!yaml) return false
    const file = path.join(ROUTES_DIR, `${route}.yml`)
    if (!fs.existsSync(file)) return false
    const doc = yaml.parseDocument(fs.readFileSync(file, 'utf8'))
    const pluginId = (channel && channel.pluginId) || `dsh-connect-${route}`
    const entry = findRouteEntryAst(doc, pluginId)
    if (!entry) return false
    entry.setIn(['config', 'generation', 'contextWindowTier'], target.contextWindow)
    fs.writeFileSync(file, doc.toString(), 'utf8')
    return true
  } catch {
    return false
  }
}

// channels.json defaultModels channels: enable/disable is persisted as `disabledModels`, per-model
// context/effort overrides as `modelSettings` ({ [modelId]: { contextWindow?, thinkingEffort? } }).
function setDefaultModelsEnabled(route, enabledModelIds, modelSettings) {
  const { key, meta } = resolveConnectorMeta(route)
  if (!isDefaultModelsChannel(meta)) {
    throw new Error(`route '${key}' has no defaultModels in channels.json`)
  }
  const requested = normalizeEnabledModelIds(enabledModelIds)
  const incoming = normalizeIncomingModelSettings(modelSettings)
  if (!requested.length && !incoming) {
    throw new Error('enabledModelIds must be a non-empty array of model IDs')
  }
  const entries = defaultModelEntries(meta)
  const known = new Set(entries.map((m) => m.id))
  const cleanIds = requested.filter((id) => known.has(id))
  const ignoredModelIds = requested.filter((id) => !known.has(id))
  if (requested.length && !cleanIds.length) {
    throw new Error(`enabledModelIds does not match any known model of route '${key}' (known: ${[...known].join(', ')})`)
  }

  if (!fs.existsSync(CHANNELS_FILE)) throw new Error(`channels.json not found: ${CHANNELS_FILE}`)
  const doc = readChannelsDocRaw()
  const list = doc && Array.isArray(doc.channels) ? doc.channels : null
  if (!list) throw new Error('channels.json has no channels array')
  const channel = list.find((c) => c && String(c.route || '').trim().toLowerCase() === key)
  if (!channel) throw new Error(`route '${key}' not registered in channels.json`)

  const keep = new Set(cleanIds)
  const disabledModels = entries.filter((m) => !keep.has(m.id)).map((m) => m.id)
  // No enabledModelIds supplied => keep the currently persisted enabled/disabled split untouched.
  const nextDisabled = cleanIds.length
    ? disabledModels
    : (Array.isArray(channel.disabledModels) ? channel.disabledModels.map((x) => String(x || '').trim()).filter(Boolean) : [])

  const appliedSettings = mergeChannelModelSettings(channel, incoming, known)
  if (cleanIds.length || Array.isArray(channel.disabledModels)) channel.disabledModels = nextDisabled
  if (incoming && key === 'qwenwork') syncQwenworkGenerationTier(key, channel)
  if (String(channel.kind || '') === CUSTOM_API_KIND) sanitizeCustomModelSettings(channel)
  if (String(channel.kind || '') === CUSTOM_API_KIND && entries.length && nextDisabled.length >= entries.length) {
    throw new Error('至少要启用 1 个模型，否则该通道无法派单')
  }
  const backup = backupRoutesFile(CHANNELS_FILE, 'channels.json')
  writeChannelsFileAtomic(doc)

  // custom-api: routes/<route>.yml is generated from channels.json, so any enabled-model /
  // modelSettings change has to be mirrored into the pi-ai provider block right away —
  // otherwise DSH keeps offering a model the user just disabled.
  const routeFile = String(channel.kind || '') === CUSTOM_API_KIND ? writeCustomRouteFile(channel) : null

  const next = resolveConnectorMeta(key)
  return {
    ok: true,
    route: key,
    source: 'channels.json',
    manager: 'defaultModels',
    enabledModelIds: entries.filter((m) => !nextDisabled.includes(m.id)).map((m) => m.id),
    disabledModelIds: nextDisabled,
    ignoredModelIds,
    ...(appliedSettings ? { modelSettings: appliedSettings } : {}),
    backup,
    ...(routeFile ? { routeFile } : {}),
    routes: listRoutes(),
    catalog: getDefaultModelsCatalog(key, next.meta),
  }
}

function getRouteCatalog(route) {
  const { key, meta, pluginId } = resolveConnectorMeta(route)
  if (meta && !supportsModelManagerFor(meta)) {
    throw new Error(`Model catalog management is not supported for route '${key}'`)
  }
  if (isDefaultModelsChannel(meta)) return getDefaultModelsCatalog(key, meta)
  const yaml = loadYaml()
  if (!yaml) throw new Error('yaml package not found')
  const file = path.join(ROUTES_DIR, `${key}.yml`)
  if (!fs.existsSync(file)) throw new Error(`route file not found: ${file}`)
  const doc = yaml.parse(fs.readFileSync(file, 'utf8'))
  const entry = findRouteEntryPlain(doc, pluginId)
  const regions = (entry && entry.config && entry.config.regions) || {}
  const regionName = regions.cn ? 'cn' : Object.keys(regions)[0]
  const region = regionName ? regions[regionName] : null
  if (!region) throw new Error(`region not found in ${key}.yml`)
  const enabledSet = new Set(Array.isArray(region.enabledModelIds) ? region.enabledModelIds : [])
  const catalogList = Array.isArray(region.lastCatalog) ? region.lastCatalog : []
  const budgets = region.contextBudgets && typeof region.contextBudgets === 'object' ? region.contextBudgets : {}
  const efforts = (region.thinkingEfforts && typeof region.thinkingEfforts === 'object' ? region.thinkingEfforts : null)
    || (region.defaultThinkingEfforts && typeof region.defaultThinkingEfforts === 'object' ? region.defaultThinkingEfforts : {})
  const seen = new Set()
  const models = catalogList.map((m) => {
    seen.add(m.id)
    const reasoning = m.reasoning || {}
    const supported = Array.isArray(reasoning.supportedEfforts)
      ? reasoning.supportedEfforts
      : Array.isArray(reasoning.supported) ? reasoning.supported : []
    const multiplier = typeof m.creditMultiplier === 'number' ? m.creditMultiplier : null
    const native = typeof m.contextWindow === 'number' ? m.contextWindow : null
    const max = typeof m.maxContextWindow === 'number' ? m.maxContextWindow : null
    return {
      id: m.id,
      name: m.name || m.id,
      enabled: enabledSet.has(m.id),
      multiplier,
      free: multiplier === 0,
      contextWindow: native,
      maxContextWindow: max,
      contextOptions: computeContextOptions(key, native, max),
      currentBudget: typeof budgets[m.id] === 'number' ? budgets[m.id] : null,
      supportedEfforts: supported,
      defaultEffort: reasoning.defaultEffort || null,
      currentEffort: typeof efforts[m.id] === 'string' ? efforts[m.id] : null,
    }
  })
  // Include any enabled IDs not present in lastCatalog
  for (const id of enabledSet) {
    if (!seen.has(id)) {
      models.unshift({
        id,
        name: id,
        enabled: true,
        multiplier: null,
        free: false,
        contextWindow: null,
        maxContextWindow: null,
        contextOptions: [],
        currentBudget: typeof budgets[id] === 'number' ? budgets[id] : null,
        supportedEfforts: [],
        defaultEffort: null,
        currentEffort: typeof efforts[id] === 'string' ? efforts[id] : null,
      })
    }
  }
  return {
    ok: true,
    route,
    region: regionName,
    manager: 'enabledModelIds',
    enabledModelIds: [...enabledSet],
    totalCatalog: models.length,
    models,
  }
}

function normalizeEnabledModelIds(raw) {
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.map((x) => String(x || '').trim()).filter(Boolean))]
}

// Write per-model context/effort overrides into a route yml's region node.
// `contextWindow: null` / `thinkingEffort: ''` remove the corresponding key.
function applyYmlModelSettings(doc, region, settings) {
  if (!settings) return null
  const ensureMap = (parent, key) => {
    const existing = parent.get(key, true)
    if (existing && typeof existing.set === 'function') return existing
    const node = doc.createNode({})
    node.flow = false
    parent.set(key, node)
    return node
  }
  const applied = {}
  for (const [id, entry] of Object.entries(settings)) {
    const effective = {}
    if (Object.prototype.hasOwnProperty.call(entry, 'contextWindow')) {
      if (typeof entry.contextWindow === 'number') {
        ensureMap(region, 'contextBudgets').set(id, doc.createNode(entry.contextWindow))
        effective.contextWindow = entry.contextWindow
      } else {
        const node = region.get('contextBudgets', true)
        if (node && typeof node.delete === 'function') node.delete(id)
        effective.contextWindow = null
      }
    }
    if (Object.prototype.hasOwnProperty.call(entry, 'thinkingEffort')) {
      if (entry.thinkingEffort) {
        ensureMap(region, 'thinkingEfforts').set(id, doc.createNode(entry.thinkingEffort))
        effective.thinkingEffort = entry.thinkingEffort
      } else {
        for (const k of ['thinkingEfforts', 'defaultThinkingEfforts']) {
          const node = region.get(k, true)
          if (node && typeof node.delete === 'function') node.delete(id)
        }
        effective.thinkingEffort = null
      }
    }
    applied[id] = effective
  }
  return applied
}

// Persist the enabled-model list and (optionally) per-model settings
// (`{ [modelId]: { contextWindow?, thinkingEffort? } }`). Passing only modelSettings is allowed:
// the enabled list is then left untouched.
function setRouteEnabledModels(route, enabledModelIds, modelSettings) {
  const { key, meta, pluginId } = resolveConnectorMeta(route)
  if (meta && !supportsModelManagerFor(meta)) {
    throw new Error(`Model catalog management is not supported for route '${key}'`)
  }
  const settings = normalizeIncomingModelSettings(modelSettings)
  if (isDefaultModelsChannel(meta)) return setDefaultModelsEnabled(key, enabledModelIds, modelSettings)
  const requested = normalizeEnabledModelIds(enabledModelIds)
  if (!requested.length && !settings) {
    throw new Error('enabledModelIds must be a non-empty array of model IDs')
  }
  const yaml = loadYaml()
  if (!yaml) throw new Error('yaml package not found')
  const file = path.join(ROUTES_DIR, `${key}.yml`)
  if (!fs.existsSync(file)) throw new Error(`route file not found: ${file}`)

  // Backup before writing (keep last 10)
  const backupDir = path.join(ROUTES_DIR, '.backups')
  fs.mkdirSync(backupDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  fs.copyFileSync(file, path.join(backupDir, `${key}.yml.${stamp}.bak`))
  try {
    const baks = fs.readdirSync(backupDir)
      .filter((f) => f.startsWith(`${key}.yml.`) && f.endsWith('.bak'))
      .sort()
      .reverse()
    for (const old of baks.slice(10)) { try { fs.unlinkSync(path.join(backupDir, old)) } catch {} }
  } catch {}

  const doc = yaml.parseDocument(fs.readFileSync(file, 'utf8'))
  const entry = findRouteEntryAst(doc, pluginId)
  if (!entry) throw new Error(`entry ${pluginId} not found in ${key}.yml`)
  const cfg = entry.get('config')
  const regions = cfg && cfg.get('regions', true)
  const region = (regions && regions.get && regions.get('cn')) || (regions && regions.items && regions.items[0] && regions.items[0].value)
  if (!region) throw new Error(`region not found in ${pluginId}`)
  let cleanIds = requested
  if (cleanIds.length) {
    region.set('enabledModelIds', doc.createNode(cleanIds))
  } else {
    const current = region.get('enabledModelIds')
    cleanIds = current && Array.isArray(current.items) ? current.items.map((n) => n && n.value).filter(Boolean) : []
  }
  const appliedSettings = applyYmlModelSettings(doc, region, settings)
  fs.writeFileSync(file, doc.toString(), 'utf8')
  return {
    ok: true,
    route: key,
    manager: 'enabledModelIds',
    enabledModelIds: cleanIds,
    ...(appliedSettings ? { modelSettings: appliedSettings } : {}),
    routes: listRoutes(),
    catalog: getRouteCatalog(key),
  }
}

// ---------- third-party (custom-api) providers ----------
//
// A `custom-api` channel is one third-party endpoint exposed through DSH's bundled
// `@deepseek-ai/dsh-llm-pi-ai/provider`. Everything the desktop normally keeps in its GUI
// lives here: channels.json holds the channel + the full scanned model list + which models
// the user enabled + per-model context/effort overrides, and routes/<route>.yml is always
// regenerated from that record (never hand-edited). The API key never enters either file —
// only the env-var name does, and the value lives in <DSH_HOME>/.env.
// Protocol normalization / URL trimming come from src/custom-api/scanner.mjs (imported above);
// only the http(s) validation of a *saved* baseURL stays local to this file.

function isValidHttpUrl(value) {
  try {
    const parsed = new URL(String(value || '').trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch { return false }
}

// Plain model ids / route names stay bare; anything carrying `/`, `:`, spaces or other
// YAML-significant characters becomes a JSON-quoted scalar (valid YAML double-quoted form).
function yamlScalar(value) {
  const text = String(value === undefined || value === null ? '' : value)
  if (!text) return "''"
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(text) ? text : JSON.stringify(text)
}

function normalizeCustomThinkingEffort(value) {
  const raw = String(value === undefined || value === null ? '' : value).trim().toLowerCase()
  if (!raw) return ''
  return THINKING_EFFORT_ORDER.includes(raw) ? raw : ''
}

// One stored/scanned model record. Every field the UI needs is materialised here so both
// listRoutes() and the model manager read the same shape without re-scanning the upstream.
// Capability inference (context window / thinking levels / max tokens) lives in
// src/custom-api/scanner.mjs so the panel scanner and the stored record cannot drift apart.
function buildCustomModel(item) {
  const source = item && typeof item === 'object' ? item : {}
  const id = String(source.id || '').trim()
  if (!id) return null
  const inferred = inferCustomModelCapabilities(id, source)
  const contextWindow = inferred.contextWindow
  return {
    id,
    name: String(source.name || source.displayName || source.display_name || id).trim() || id,
    contextWindow,
    contextOptions: computeContextOptions('custom', contextWindow, null),
    supportedEfforts: inferred.supportedEfforts,
    ...(inferred.defaultEffort ? { defaultEffort: inferred.defaultEffort } : {}),
    ...(inferred.maxTokens ? { maxTokens: inferred.maxTokens } : {}),
  }
}

function normalizeCustomModelEntry(item) {
  if (!item) return null
  if (typeof item === 'string') {
    const id = item.trim()
    return id ? buildCustomModel({ id }) : null
  }
  if (typeof item !== 'object' || Array.isArray(item)) return null
  return buildCustomModel({ ...item, id: String(item.id || item.model || item.name || '').trim() })
}

function normalizeCustomModelList(raw) {
  if (!Array.isArray(raw)) return null
  const out = []
  const seen = new Set()
  for (const item of raw) {
    const model = normalizeCustomModelEntry(item)
    if (!model || seen.has(model.id)) continue
    seen.add(model.id)
    out.push(model)
  }
  return out
}

function customApiKeyEnvName(route) {
  return `ACM_CUSTOM_${String(route || '').toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`
}

// The stored key never leaves this helper except as a mask/boolean.
function readCustomApiKey(channel) {
  const envName = String((channel && channel.apiKeyEnv) || '').trim()
  if (!envName) return { name: '', value: null, source: null }
  const fromProcess = typeof process.env[envName] === 'string' ? String(process.env[envName]).trim() : ''
  if (fromProcess) return { name: envName, value: fromProcess, source: 'env' }
  const envFile = path.join(effectiveDshHome(), '.env')
  const fromFile = readEnvFileValue(envFile, envName)
  if (fromFile) return { name: envName, value: fromFile, source: envFile }
  return { name: envName, value: null, source: null }
}

function customProviderPublicView(channel) {
  const record = channel && typeof channel === 'object' ? channel : {}
  const route = String(record.route || '').trim().toLowerCase()
  const key = readCustomApiKey(record)
  const models = normalizeCustomModelList(record.defaultModels) || []
  const disabled = [...disabledModelSet(record)]
  const enabledModelIds = models.filter((m) => !disabled.includes(m.id)).map((m) => m.id)
  return {
    route,
    displayName: record.displayName || route,
    kind: CUSTOM_API_KIND,
    api: normalizeCustomApi(record.api),
    baseURL: record.baseURL || null,
    apiKeyEnv: key.name || null,
    apiKeyMasked: maskSecret(key.value),
    hasApiKey: !!key.value,
    enabledModelIds,
    disabledModels: disabled,
    enabledCount: enabledModelIds.length,
    totalCount: models.length,
    models,
    modelSettings: normalizeStoredModelSettings(record.modelSettings),
    priority: typeof record.priority === 'number' ? record.priority : CUSTOM_API_PRIORITY,
    autoEligible: record.autoEligible !== false,
  }
}

function listCustomProviders() {
  const { list } = loadChannelRegistry()
  return list
    .filter((ch) => String(ch.kind || '') === CUSTOM_API_KIND)
    .map((ch) => customProviderPublicView(ch))
}

// Endpoint discovery (protocol-specific /models URLs), auth headers and payload parsing all
// live in src/custom-api/scanner.mjs. This wrapper only resolves the saved channel
// (route -> api / baseURL / apiKeyEnv) and re-shapes the scan into the plugin's record format.
async function scanCustomProvider({ route, api, baseURL, apiKey, timeoutMs } = {}) {
  const { byRoute } = loadChannelRegistry()
  const key = route ? String(route).trim().toLowerCase() : ''
  const existing = key ? byRoute.get(key) : null
  if (existing && String(existing.kind || '') !== CUSTOM_API_KIND) {
    throw new Error(`route '${key}' 不是自定义 API 通道（kind=${existing.kind || 'unknown'}），无法扫描`)
  }
  const protocol = normalizeCustomApi(api || (existing && existing.api) || CUSTOM_API_PROTOCOLS[0])
  const target = trimTrailingSlash(baseURL || (existing && existing.baseURL) || '')
  if (!target) throw new Error('扫描需要 baseURL（例如 https://host/v1）')
  if (!isValidHttpUrl(target)) throw new Error(`baseURL 不是有效的 http(s) 地址：${target}`)
  const storedKey = readCustomApiKey(existing || { apiKeyEnv: customApiKeyEnvName(key) })
  const keyValue = String(apiKey || storedKey.value || '').trim()
  if (!keyValue) throw new Error('扫描需要 API Key：请填写 apiKey，或先保存该通道的密钥')
  const scanned = await scanCustomProviderModels({
    api: protocol,
    baseURL: target,
    apiKey: keyValue,
    computeContextOptions,
    timeoutMs,
  })
  return {
    ok: true,
    route: key || null,
    api: scanned.api,
    baseURL: target,
    scannedUrl: scanned.endpoint,
    count: scanned.count,
    models: normalizeCustomModelList(scanned.models) || [],
    apiKeyEnv: storedKey.name || null,
    apiKeyMasked: maskSecret(keyValue),
    hasApiKey: true,
    warnings: [],
  }
}

function validateCustomProviderRoute(raw) {
  const key = String(raw || '').trim().toLowerCase()
  if (!key) throw new Error('route is required')
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(key)) {
    throw new Error(`route 只能由小写字母、数字、下划线和连字符组成，且须以字母或数字开头：'${raw}'`)
  }
  if (RESERVED_ROUTE_NAMES.has(key)) throw new Error(`route '${key}' 是内置通道保留名，请换一个名称`)
  return key
}

// Keep channels.json discipline: only known ids, only valid thinking levels. `modelSettings`
// is always materialised ({} when no overrides) so the record shape stays uniform.
function sanitizeCustomModelSettings(channel) {
  const settings = normalizeStoredModelSettings(channel && channel.modelSettings)
  const out = {}
  for (const [rawId, entry] of Object.entries(settings)) {
    const next = {}
    if (typeof entry.contextWindow === 'number' && entry.contextWindow > 0) next.contextWindow = Math.round(entry.contextWindow)
    const effort = normalizeCustomThinkingEffort(entry.thinkingEffort)
    if (effort) next.thinkingEffort = effort
    if (Object.keys(next).length) out[rawId] = next
  }
  channel.modelSettings = out
  return out
}

// The pi-ai provider block: only enabled models, each with its configured context window and
// the thinking levels the selector should offer. `reasoning` is a provider-level field in
// dsh-llm-pi-ai (model entries accept only id/name/contextWindow/maxTokens/input/
// reasoningEfforts/compat), so a per-model effort becomes the route default only when every
// configured model agrees on it.
function renderCustomRouteYml(channel) {
  const record = channel && typeof channel === 'object' ? channel : {}
  const route = String(record.route || '').trim().toLowerCase()
  const api = normalizeCustomApi(record.api)
  const displayName = String(record.displayName || route)
  const disabled = disabledModelSet(record)
  const settings = normalizeStoredModelSettings(record.modelSettings)
  const models = (normalizeCustomModelList(record.defaultModels) || []).filter((m) => !disabled.has(m.id))
  const lines = []
  lines.push(`# Route: ${displayName} (custom-api · ${api})`)
  lines.push('# 本文件由 antigravity-connect-multimodel 自动生成：模型启用状态、上下文窗口、思考强度都请在')
  lines.push('# 插件的「账号与模型」里修改，手工编辑会在下次保存/同步时被覆盖。')
  lines.push('# 说明：模型级可选思考等级见 reasoningEfforts；DSH 只在 provider 级提供默认等级 reasoning，')
  lines.push('#       逐模型的默认思考强度保存在 channels.json 的 modelSettings[modelId].thinkingEffort。')
  lines.push('- id: llm-pi-ai')
  lines.push('  config:')
  lines.push('    providers:')
  lines.push(`      ${yamlScalar(route)}:`)
  lines.push(`        displayName: ${yamlScalar(displayName)}`)
  lines.push(`        api: ${yamlScalar(api)}`)
  lines.push(`        baseURL: ${yamlScalar(trimTrailingSlash(record.baseURL))}`)
  lines.push(`        apiKeyEnv: ${yamlScalar(record.apiKeyEnv || customApiKeyEnvName(route))}`)
  const routeDefaultEffort = (() => {
    const votes = new Set()
    for (const model of models) {
      const effort = settings[model.id] && normalizeCustomThinkingEffort(settings[model.id].thinkingEffort)
      if (effort) votes.add(effort)
    }
    return votes.size === 1 ? [...votes][0] : ''
  })()
  if (routeDefaultEffort) lines.push(`        reasoning: ${yamlScalar(routeDefaultEffort)}`)
  if (models.length) {
    lines.push('        models:')
    for (const model of models) {
      const override = settings[model.id] || {}
      const contextWindow = typeof override.contextWindow === 'number' && override.contextWindow > 0
        ? Math.round(override.contextWindow)
        : model.contextWindow
      lines.push(`          - id: ${yamlScalar(model.id)}`)
      lines.push(`            name: ${yamlScalar(model.name || model.id)}`)
      if (contextWindow) lines.push(`            contextWindow: ${contextWindow}`)
      if (model.maxTokens) lines.push(`            maxTokens: ${Math.round(model.maxTokens)}`)
      const efforts = Array.isArray(model.supportedEfforts) ? model.supportedEfforts : []
      if (!efforts.length) {
        lines.push('            reasoningEfforts: false')
        continue
      }
      lines.push('            reasoningEfforts:')
      // `off` always appears with an empty value (no thinking field is sent); the quoted key
      // keeps YAML 1.1 parsers from reading it as a boolean. Every other level is its wire name.
      lines.push("              'off':")
      for (const level of THINKING_EFFORT_ORDER) {
        if (level === 'off' || !efforts.includes(level)) continue
        lines.push(`              ${level}: ${level}`)
      }
    }
  }
  lines.push('- id: agent-default-model')
  lines.push('  config:')
  lines.push(`    provider: ${yamlScalar(route)}`)
  if (models.length) lines.push(`    model: ${yamlScalar(models[0].id)}`)
  return lines.join('\n') + '\n'
}

function writeCustomRouteFile(channel) {
  const route = String((channel && channel.route) || '').trim().toLowerCase()
  if (!route) throw new Error('custom provider route is required')
  fs.mkdirSync(ROUTES_DIR, { recursive: true })
  const file = path.join(ROUTES_DIR, `${route}.yml`)
  if (fs.existsSync(file)) backupRoutesFile(file, `${route}.yml`)
  fs.writeFileSync(file, renderCustomRouteYml(channel), 'utf8')
  return file
}

// `- id: llm-pi-ai` block of a generated route yml (custom-api routes only).
function findPiAiEntryAst(doc) {
  const contents = doc && doc.contents
  if (!contents || !Array.isArray(contents.items)) return null
  for (const item of contents.items) {
    if (!item || typeof item.get !== 'function') continue
    if (String(item.get('id') || '') === 'llm-pi-ai') return item
  }
  return null
}

function saveCustomProvider(rawArgs) {
  const input = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
  const routeKey = validateCustomProviderRoute(input.route)
  const doc = readChannelsDocRaw()
  if (!Array.isArray(doc.channels)) doc.channels = []
  const list = doc.channels
  const existingIndex = list.findIndex((c) => c && String(c.route || '').trim().toLowerCase() === routeKey)
  const existing = existingIndex >= 0 ? list[existingIndex] : null
  if (existing && String(existing.kind || '') !== CUSTOM_API_KIND) {
    throw new Error(`route '${routeKey}' 已被内置通道占用（kind=${existing.kind || 'unknown'}），请换一个名称`)
  }

  const api = normalizeCustomApi(input.api || (existing && existing.api) || CUSTOM_API_PROTOCOLS[0])
  const baseURL = trimTrailingSlash(input.baseURL || (existing && existing.baseURL) || '')
  if (!baseURL) throw new Error('baseURL is required')
  if (!isValidHttpUrl(baseURL)) throw new Error(`baseURL 不是有效的 http(s) 地址：${baseURL}`)
  const displayName = String(input.displayName || (existing && existing.displayName) || routeKey).trim() || routeKey

  // API key -> env var name only; an empty apiKey on an existing channel keeps the stored one.
  const apiKeyEnv = String((existing && existing.apiKeyEnv) || customApiKeyEnvName(routeKey)).trim()
  const rawKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
  if (rawKey && /\s/.test(rawKey)) throw new Error('apiKey 不能包含空白字符或换行')
  let wroteKey = null
  if (rawKey) {
    const envFile = path.join(ensureEffectiveDshHome(), '.env')
    const wrote = upsertEnvFileVar(envFile, apiKeyEnv, rawKey)
    wroteKey = { file: envFile, replaced: wrote.replaced, created: wrote.created, masked: maskSecret(rawKey) }
  } else if (!readCustomApiKey({ apiKeyEnv }).value) {
    throw new Error(`新建自定义通道 '${routeKey}' 必须提供 apiKey（保存后会写入 <DSH_HOME>/.env 的 ${apiKeyEnv}）`)
  }

  const customConfig = input.customConfig && typeof input.customConfig === 'object' && !Array.isArray(input.customConfig)
    ? input.customConfig
    : {}
  const incomingModels = normalizeCustomModelList(input.models !== undefined ? input.models : customConfig.models)
  const previousModels = normalizeCustomModelList(existing && existing.defaultModels) || []
  const models = incomingModels && incomingModels.length ? incomingModels : previousModels
  if (!models.length) throw new Error('models 至少要包含一个模型（先执行 customProviderScan，或手工传 models）')
  const known = new Set(models.map((m) => m.id))

  // Enabled/disabled split. Priority: the explicit enabledModelIds list (what the panel sends
  // from its checkboxes) > an explicit customConfig.disabledModels > per-model flags plus the
  // previously disabled survivors.
  const prevDisabled = new Set(
    (Array.isArray(existing && existing.disabledModels) ? existing.disabledModels : [])
      .map((x) => String(x || '').trim()).filter(Boolean),
  )
  const explicitDisabled = Array.isArray(customConfig.disabledModels)
    ? new Set(customConfig.disabledModels.map((x) => String(x || '').trim()).filter(Boolean))
    : null
  const flagSource = Array.isArray(input.models)
    ? input.models
    : (Array.isArray(customConfig.models) ? customConfig.models : [])
  const flaggedDisabled = new Set(
    flagSource
      .filter((m) => m && typeof m === 'object' && (m.enabled === false || m.disabled === true))
      .map((m) => String(m.id || m.model || '').trim()).filter(Boolean),
  )
  const requestedEnabled = normalizeEnabledModelIds(
    input.enabledModelIds !== undefined ? input.enabledModelIds : customConfig.enabledModelIds,
  )
  let disabledModels
  if (requestedEnabled.length) {
    const keep = new Set(requestedEnabled.filter((id) => known.has(id)))
    if (!keep.size) {
      throw new Error(`enabledModelIds 与已知模型不匹配（已知：${[...known].join(', ')}）`)
    }
    disabledModels = models.filter((m) => !keep.has(m.id)).map((m) => m.id)
  } else if (explicitDisabled) {
    disabledModels = models.filter((m) => explicitDisabled.has(m.id)).map((m) => m.id)
  } else {
    disabledModels = models
      .filter((m) => flaggedDisabled.has(m.id) || prevDisabled.has(m.id))
      .map((m) => m.id)
  }
  if (disabledModels.length >= models.length) {
    throw new Error('至少要启用 1 个模型，否则该通道无法派单')
  }

  const channel = {
    route: routeKey,
    displayName,
    provider: routeKey,
    kind: CUSTOM_API_KIND,
    api,
    baseURL,
    apiKeyEnv,
    priority: CUSTOM_API_PRIORITY,
    autoEligible: true,
    supportsContextOverride: true,
    supportsModelManager: true,
    defaultModels: models,
    disabledModels,
    note: `${displayName} 第三方 API 通道（${api}，${baseURL}）。`,
  }

  // Per-model overrides: stored values survive for every model this save does not mention (a
  // partial payload must not wipe unrelated models), and the incoming map wins field by field.
  // An explicit null in the incoming map clears that override.
  const settingsIncoming = normalizeIncomingModelSettings(
    customConfig.modelSettings !== undefined ? customConfig.modelSettings : input.modelSettings,
  )
  const carriedSettings = {}
  for (const [id, entry] of Object.entries(normalizeStoredModelSettings(existing && existing.modelSettings))) {
    if (!known.has(id)) continue
    if (settingsIncoming && Object.prototype.hasOwnProperty.call(settingsIncoming, id)) continue
    carriedSettings[id] = entry
  }
  if (Object.keys(carriedSettings).length) channel.modelSettings = carriedSettings
  if (settingsIncoming) mergeChannelModelSettings(channel, settingsIncoming, known)
  sanitizeCustomModelSettings(channel)

  if (existingIndex >= 0) list[existingIndex] = channel
  else list.push(channel)
  const backup = fs.existsSync(CHANNELS_FILE) ? backupRoutesFile(CHANNELS_FILE, 'channels.json') : null
  writeChannelsFileAtomic(doc)
  const routeFile = writeCustomRouteFile(channel)
  return {
    ok: true,
    created: existingIndex < 0,
    route: routeKey,
    channel: customProviderPublicView(channel),
    apiKey: wroteKey,
    routeFile,
    backup,
    routes: listRoutes(),
    catalog: getDefaultModelsCatalog(routeKey, channel),
  }
}

// Only a `custom-api` channel may be deleted, and deleting it removes both the channels.json
// record and the generated route yml (the stored env var is left intact on purpose).
function deleteCustomProvider({ route } = {}) {
  const key = String(route || '').trim().toLowerCase()
  if (!key) throw new Error('route is required')
  const doc = readChannelsDocRaw()
  const list = Array.isArray(doc.channels) ? doc.channels : []
  const index = list.findIndex((c) => c && String(c.route || '').trim().toLowerCase() === key)
  if (index < 0) throw new Error(`自定义通道 '${key}' 不存在`)
  const channel = list[index]
  if (String(channel.kind || '') !== CUSTOM_API_KIND) {
    throw new Error(`通道 '${key}' 不是自定义 API 通道（kind=${channel.kind || 'unknown'}），拒绝删除`)
  }
  list.splice(index, 1)
  const backup = backupRoutesFile(CHANNELS_FILE, 'channels.json')
  writeChannelsFileAtomic(doc)
  const routeFile = path.join(ROUTES_DIR, `${key}.yml`)
  let removedRouteFile = null
  if (fs.existsSync(routeFile)) {
    backupRoutesFile(routeFile, `${key}.yml`)
    try {
      fs.unlinkSync(routeFile)
      removedRouteFile = routeFile
    } catch {}
  }
  return {
    ok: true,
    route: key,
    removedRouteFile,
    keptEnvVar: channel.apiKeyEnv || null,
    backup,
    routes: listRoutes(),
  }
}

// ---------- per-dispatch overlay (context window) ----------

function buildBudgetOverlay(route, model, contextWindow) {
  const { key, pluginId, meta } = resolveConnectorMeta(route)
  const yaml = loadYaml()
  if (!yaml) throw new Error('yaml package not found (set NEON_DSH_YAML to its package.json)')
  const file = path.join(ROUTES_DIR, `${key}.yml`)
  if (!fs.existsSync(file)) throw new Error(`route file not found: ${file}`)
  const doc = yaml.parseDocument(fs.readFileSync(file, 'utf8'))
  // custom-api: the per-request window lives on the pi-ai provider's model entry.
  if (meta && String(meta.kind || '') === CUSTOM_API_KIND) {
    const piEntry = findPiAiEntryAst(doc)
    if (!piEntry) throw new Error(`entry llm-pi-ai not found in ${key}.yml`)
    const modelsNode = piEntry.getIn(['config', 'providers', key, 'models'])
    const items = modelsNode && Array.isArray(modelsNode.items) ? modelsNode.items : []
    const target = items.find((item) => item && typeof item.get === 'function' && String(item.get('id') || '') === String(model))
    if (!target) throw new Error(`model '${model}' 未在通道 '${key}' 中启用（routes/${key}.yml 里没有该模型）`)
    target.set('contextWindow', doc.createNode(contextWindow))
    return doc.toString()
  }
  const entry = findRouteEntryAst(doc, pluginId)
  if (!entry) throw new Error(`entry ${pluginId} not found in ${key}.yml`)
  if (pluginId === 'llm-qwenwork') {
    entry.setIn(['config', 'generation', 'contextWindowTier'], contextWindow)
    return doc.toString()
  }
  const cfg = entry.get('config')
  let regions = cfg.get('regions', true)
  let region = regions && regions.get && regions.get('cn')
  if (!region) {
    const keys = regions && regions.items ? regions.items.map((p) => p.key && p.key.value) : []
    for (const k of keys) {
      const r = regions.get(k, true)
      const ids = r && r.get && r.get('enabledModelIds')
      if (ids && ids.items && ids.items.some((v) => v && v.value === model)) { region = r; break }
    }
  }
  if (!region) throw new Error(`region not found in ${pluginId} config`)
  region.setIn(['contextBudgets', model], contextWindow)
  return doc.toString()
}

// ---------- input normalization & failover helpers ----------

function toFiniteNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v.trim())
    return Number.isFinite(n) ? n : null
  }
  return null
}

// Normalize a fallback list (array / JSON string / single route string / object) into
// [{ route, model?, thinkingEffort?, contextWindow? }, ...].
function normalizeFallbackInput(raw) {
  const out = []
  const pushEntry = (entry, where) => {
    if (entry === undefined || entry === null) return
    if (typeof entry === 'string') {
      const s = entry.trim()
      if (!s) return
      if (s.startsWith('{') || s.startsWith('[')) {
        let parsed
        try { parsed = JSON.parse(s) } catch (err) { throw new Error(`${where} 不是有效的 JSON：${err.message}`) }
        if (Array.isArray(parsed)) parsed.forEach((x, i) => pushEntry(x, `${where}[${i}]`))
        else pushEntry(parsed, where)
        return
      }
      out.push({ route: s })
      return
    }
    if (Array.isArray(entry)) {
      entry.forEach((x, i) => pushEntry(x, `${where}[${i}]`))
      return
    }
    if (typeof entry === 'object') {
      const route = typeof entry.route === 'string' ? entry.route.trim() : ''
      if (!route) return
      const item = { route }
      if (typeof entry.model === 'string' && entry.model.trim()) item.model = entry.model.trim()
      else if (entry.model !== undefined && entry.model !== null) {
        const m = String(entry.model).trim()
        if (m) item.model = m
      }
      if (typeof entry.thinkingEffort === 'string' && entry.thinkingEffort.trim()) item.thinkingEffort = entry.thinkingEffort.trim()
      const cw = toFiniteNumber(entry.contextWindow)
      if (cw !== null) item.contextWindow = cw
      out.push(item)
    }
  }
  if (raw === undefined || raw === null || raw === '') return out
  if (typeof raw === 'string') {
    const s = raw.trim()
    if (!s) return out
    if (s.startsWith('[') || s.startsWith('{')) {
      let parsed
      try { parsed = JSON.parse(s) } catch (err) { throw new Error(`fallback 不是有效的 JSON：${err.message}`) }
      pushEntry(parsed, 'fallback')
    } else {
      pushEntry(s, 'fallback')
    }
    return out
  }
  pushEntry(raw, 'fallback')
  return out
}

// Lenient parser/validator for deepseek_parallel tasks: tolerates JSON-string tasks,
// JSON-string allowPaths, numeric strings, and per-task fallback strings.
function normalizeParallelTasks(rawTasks, defaultWorkDir) {
  let list = rawTasks
  if (typeof list === 'string') {
    const s = list.trim()
    if (!s) return { ok: false, error: 'tasks must be a non-empty array / tasks 必须是非空数组', errors: ['tasks must be a non-empty array'], tasks: [] }
    try { list = JSON.parse(s) } catch (err) {
      const msg = `tasks 不是有效的 JSON 数组（tasks is not a valid JSON array）：${err.message}`
      return { ok: false, error: msg, errors: [msg], tasks: [] }
    }
  }
  if (!Array.isArray(list) || !list.length) {
    const msg = 'tasks must be a non-empty array / tasks 必须是非空数组'
    return { ok: false, error: msg, errors: [msg], tasks: [] }
  }
  const defDir = typeof defaultWorkDir === 'string' ? defaultWorkDir.trim() : ''
  const errors = []
  const tasks = []
  for (let i = 0; i < list.length; i++) {
    const where = `tasks[${i}]`
    let t = list[i]
    if (typeof t === 'string') {
      const s = t.trim()
      try { t = JSON.parse(s) } catch (err) {
        errors.push(`${where} 不是有效的 JSON 对象（${where} is not a valid JSON object）：${err.message}`)
        continue
      }
    }
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      errors.push(`${where} 必须是对象（${where} must be an object）`)
      continue
    }
    const id = (typeof t.id === 'string' && t.id.trim()) ? t.id.trim() : `subagent-${i + 1}`
    const role = (typeof t.role === 'string' && t.role.trim()) ? t.role.trim() : id
    const workDir = (typeof t.workDir === 'string' && t.workDir.trim()) ? t.workDir.trim() : defDir
    const task = typeof t.task === 'string' ? t.task : (t.task !== undefined && t.task !== null ? String(t.task) : undefined)
    const taskFile = (typeof t.taskFile === 'string' && t.taskFile.trim()) ? t.taskFile.trim() : undefined
    if (!workDir) errors.push(`${where}.workDir 缺失：请提供 ${where}.workDir 或 defaultWorkDir（${where}.workDir is required）`)
    if (!task && !taskFile) errors.push(`${where}.task 缺失：请提供 ${where}.task 或 ${where}.taskFile（${where}.task is required）`)

    let allowPaths
    const rawAllow = t.allowPaths
    if (rawAllow !== undefined && rawAllow !== null) {
      let val = rawAllow
      if (typeof val === 'string') {
        const s = val.trim()
        if (s.startsWith('[')) {
          try { val = JSON.parse(s) } catch { val = [s] }
        } else if (s) {
          val = [s]
        } else {
          val = []
        }
      }
      if (Array.isArray(val)) allowPaths = val.map((x) => String(x || '').trim()).filter(Boolean)
    }

    let fallback
    if (t.fallback !== undefined && t.fallback !== null) {
      try { fallback = normalizeFallbackInput(t.fallback) } catch (err) {
        errors.push(`${where}.fallback 解析失败（${where}.fallback is invalid）：${err.message}`)
        fallback = undefined
      }
    }
    const contextWindow = toFiniteNumber(t.contextWindow)
    const timeoutMs = toFiniteNumber(t.timeoutMs)
    tasks.push({
      id,
      role,
      workDir,
      task,
      taskFile,
      allowPaths,
      route: typeof t.route === 'string' ? (t.route.trim() || undefined) : undefined,
      model: typeof t.model === 'string' ? (t.model.trim() || undefined) : undefined,
      thinkingEffort: typeof t.thinkingEffort === 'string' ? (t.thinkingEffort.trim() || undefined) : undefined,
      contextWindow: contextWindow !== null ? contextWindow : undefined,
      sessionId: t.sessionId,
      dryRun: t.dryRun,
      noContract: t.noContract,
      timeoutMs: timeoutMs !== null ? timeoutMs : undefined,
      fallback,
      autoFallback: t.autoFallback,
    })
  }
  if (errors.length) return { ok: false, error: errors.join('；'), errors, tasks }
  return { ok: true, tasks }
}

function validateWorkerInput(input) {
  const inp = input || {}
  if (!inp.workDir) return 'workDir is required'
  if (!inp.task && !inp.taskFile) return 'Provide task or taskFile'
  if (typeof inp.contextWindow === 'number' && inp.contextWindow > 0) {
    if (!inp.model) return 'contextWindow requires model'
    const route = inp.route
    const { meta } = resolveConnectorMeta(route)
    if (!route || route === 'auto' || (meta && meta.supportsContextOverride === false)) {
      return `contextWindow override is not supported for route '${route || 'auto'}'`
    }
  }
  // 强校验：显式派单的模型必须确实在该通道里「已启用」。listRoutes() 已经把
  // disabledModels 过滤掉，所以这里命中不到就等于用户没在「账号与模型」里勾选它。
  if (inp.route && inp.route !== 'auto' && inp.model) {
    const routeKey = String(inp.route).trim().toLowerCase()
    let routes = []
    try { routes = listRoutes() } catch { routes = [] }
    const target = routes.find((r) => r && String(r.route || '').toLowerCase() === routeKey)
    if (target && Array.isArray(target.models)) {
      // A route whose yml was never synced with a model list (metadataDegraded) cannot answer
      // "was this model enabled?", so it is left to the worker; a populated list that lacks the
      // model means the user did not enable it.
      const canJudge = target.models.length > 0 || !target.metadataDegraded
      const known = target.models.some((m) => m && m.id === inp.model)
      if (canJudge && !known) {
        return `模型 '${inp.model}' 未在通道 '${inp.route}' 中启用，请先在「账号与模型」中启用后再派单。`
      }
    }
  }
  return null
}

const MODEL_EQUIVALENCE_GROUPS = [
  ['deepseek-v4.1-flash', 'deepseek-flash'],
  ['deepseek-v4-pro'],
  ['minimax-m4'],
  ['kimi-k3.1-pro'],
  ['glm-5.4'],
  ['qwen4-max'],
  ['hy4flash-free', 'flash'],
]

/** Every string an attempt's failure may hide in, joined; '' when it carries none. */
function failureTextOf(report) {
  if (!report || typeof report !== 'object') return ''
  const parts = []
  const push = (v) => {
    if (v === undefined || v === null) return
    if (typeof v === 'string') { parts.push(v); return }
    if (typeof v === 'number' || typeof v === 'boolean') { parts.push(String(v)); return }
    if (Array.isArray(v)) { for (const x of v) push(x); return }
    if (typeof v === 'object') { try { parts.push(JSON.stringify(v)) } catch {} }
  }
  push(report.error)
  push(report.errors)
  push(report.final)
  push(report.stderrTail)
  return parts.join('\n')
}

function classifyFailoverError(report) {
  const text = failureTextOf(report)
  if (!text) return null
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

function buildFallbackCandidates(input) {
  const inp = input || {}
  const hasExplicit = inp.fallback !== undefined && inp.fallback !== null && !(typeof inp.fallback === 'string' && inp.fallback.trim() === '')
  if (hasExplicit) {
    let list = []
    try { list = normalizeFallbackInput(inp.fallback) } catch { list = [] }
    return list.filter((c) => c && c.route).map((c) => ({
      route: c.route,
      model: c.model || null,
      thinkingEffort: c.thinkingEffort || inp.thinkingEffort || null,
      contextWindow: typeof c.contextWindow === 'number'
        ? c.contextWindow
        : (typeof inp.contextWindow === 'number' ? inp.contextWindow : null),
    }))
  }
  if (inp.autoFallback === false) return []
  const currentRoute = String(inp.route || '').trim().toLowerCase()
  const currentModel = inp.model ? String(inp.model).trim() : ''
  const findEquivalent = (models, wanted) => {
    if (!wanted) return null
    const w = String(wanted).trim().toLowerCase()
    const exact = models.find((m) => String(m && m.id || '').toLowerCase() === w)
    if (exact) return exact
    const group = MODEL_EQUIVALENCE_GROUPS.find((g) => g.some((x) => x.toLowerCase() === w))
    if (!group) return null
    const set = new Set(group.map((x) => x.toLowerCase()))
    return models.find((m) => set.has(String(m && m.id || '').toLowerCase())) || null
  }
  const candidates = []
  let routes = []
  try { routes = listRoutes() } catch { routes = [] }
  for (const r of routes) {
    if (!r) continue
    if (r.kind === 'official') continue
    if (r.autoEligible === false) continue
    const routeKey = String(r.route || '').toLowerCase()
    if (!routeKey) continue
    if (routeKey === 'apikey' || routeKey === 'account') continue
    if (routeKey === currentRoute) continue
    const models = Array.isArray(r.models) ? r.models : []
    let matched = null
    if (currentModel) {
      matched = findEquivalent(models, currentModel)
      if (!matched) continue
    } else {
      matched = models[0] || null
      if (!matched) continue
    }
    candidates.push({
      route: r.route,
      model: matched ? matched.id : null,
      thinkingEffort: inp.thinkingEffort || null,
      contextWindow: typeof inp.contextWindow === 'number' ? inp.contextWindow : null,
    })
  }
  // Automatic failover prefers channels that are not cooling down after a 402/429/503.
  // When every candidate is parked the full list is returned so a dispatch still has a fallback.
  const ready = candidates.filter((c) => !shouldSkipRoute(c.route).skip)
  return ready.length ? ready : candidates
}

// Reorder fallback candidates so routes currently in a health cooldown are passed over:
// healthy candidates come first, and every skipped candidate is returned for auditing.
function orderCandidatesByHealth(candidates) {
  const remaining = candidates.map((candidate, index) => ({ candidate, index }))
  const ordered = []
  const skipped = []
  const seenSkipped = new Set()
  while (remaining.length) {
    const pick = selectHealthyCandidate(remaining.map((entry) => entry.candidate))
    if (!pick.candidate) {
      ordered.push(...remaining.map((entry) => entry.candidate))
      break
    }
    for (const s of pick.skippedCandidates || []) {
      const entry = remaining[s.index]
      if (!entry || seenSkipped.has(entry.index)) continue
      seenSkipped.add(entry.index)
      skipped.push({
        index: entry.index,
        route: s.route,
        model: s.model || null,
        reason: s.reason || null,
        retryAfterMs: s.retryAfterMs ?? null,
        untilMs: s.untilMs ?? null,
        key: s.key || null,
      })
    }
    const chosen = remaining[pick.index]
    if (pick.skipped) {
      // Every remaining candidate is cooling down: keep the earliest-expiring one first so a
      // dispatch never deadlocks, then preserve the original order of the others.
      ordered.push(chosen.candidate)
      for (const entry of remaining) {
        if (entry !== chosen) ordered.push(entry.candidate)
      }
      break
    }
    ordered.push(chosen.candidate)
    remaining.splice(pick.index, 1)
  }
  return { ordered, skipped }
}

function failoverEligible(input, report) {
  if (!report || typeof report !== 'object') return false
  if (input && input.dryRun) return false
  if (report.ok !== false) return false
  if (report.cancelled) return false
  if ((report.toolCalls || 0) !== 0) return false
  if (Array.isArray(report.changed) && report.changed.length > 0) return false
  return true
}

function reportFinalStatus(report) {
  if (!report || typeof report !== 'object') return 'failed'
  if (report.cancelled) return 'cancelled'
  if (report.killed) return 'timeout'
  if (report.ok === false || report.error) return 'failed'
  return 'done'
}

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
        if (cand.thinkingEffort) retryInput.thinkingEffort = cand.thinkingEffort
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
  const finalReport = { ...report }
  if (didFallback) {
    finalReport.fallbackUsed = true
    finalReport.attempts = attempts
  }
  if (skippedCooldown.length) finalReport.skippedCooldown = skippedCooldown
  finalReport.jobId = jobId
  if (!finalReport.route) finalReport.route = currentInput.route || 'auto'
  if (!finalReport.model && currentInput.model) finalReport.model = currentInput.model
  storeJobResult(jobId, finalReport)
  const liveJob = ACTIVE_JOBS.get(jobId)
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

// ---------- worker stdout -> report ----------
// The worker prints one compact JSON report as its LAST stdout line, but PowerShell (and the DSH
// CLI it wraps) may prepend banner/progress noise, and old builds printed pretty-printed JSON.
// A naive "lastIndexOf('\n{')" then sliced from the middle of a multi-line object and threw away
// a perfectly good run (`ok`, `changed`, `sessionId`, `toolCalls` all lost). Parse defensively:
//   1) the whole stdout as one JSON document (clean single-line report),
//   2) otherwise every line that begins with '{', scanning bottom-up (the report is the LAST
//      document in stdout); the suffix is parsed so a multi-line report is recovered too,
//   3) otherwise the first '{' anywhere (JSON glued behind a same-line prefix).
function parseWorkerJsonOutput(stdout) {
  const text = typeof stdout === 'string' ? stdout : String(stdout == null ? '' : stdout)
  const trimmed = text.trim()
  if (!trimmed) return null
  const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : null)

  // 1) clean stdout: the report is the entire output
  try {
    const whole = asObject(JSON.parse(trimmed))
    if (whole) return whole
  } catch {}

  // 2) bottom-up over '{' line starts: the rightmost document that parses wins, so trailing
  //    garbage/partial lines are skipped and a pretty-printed report still beats older noise.
  const normalized = trimmed.indexOf('\r\n') >= 0 ? trimmed.replace(/\r\n/g, '\n') : trimmed
  const starts = []
  let lineStart = 0
  for (const line of normalized.split('\n')) {
    const lead = line.length - line.replace(/^[ \t]+/, '').length
    if (line[lead] === '{') starts.push(lineStart + lead)
    lineStart += line.length + 1
  }
  // Cap the attempts so a pathological amount of brace-noise cannot turn this into O(n^2).
  let attempts = 0
  for (let i = starts.length - 1; i >= 0 && attempts < 32; i--) {
    attempts++
    const slice = normalized.slice(starts[i])
    const newlineAt = slice.indexOf('\n')
    // (a) a complete single-line report, even when later lines hold junk
    try {
      const parsed = asObject(JSON.parse(newlineAt >= 0 ? slice.slice(0, newlineAt) : slice))
      if (parsed) return parsed
    } catch {}
    // (b) the rest of stdout, for a pretty-printed report from an older worker build
    try {
      const parsed = asObject(JSON.parse(slice))
      if (parsed) return parsed
    } catch {}
  }

  // 3) last resort: JSON glued behind a same-line prefix ("... { \"ok\": true }")
  const firstBrace = normalized.indexOf('{')
  if (firstBrace >= 0) {
    try {
      const parsed = asObject(JSON.parse(normalized.slice(firstBrace)))
      if (parsed) return parsed
    } catch {}
  }
  return null
}

async function runWorker(input, opts = {}) {
  const options = (opts && typeof opts === 'object') ? opts : {}
  const attemptStartedMs = Date.now()
  const {
    task, taskFile, workDir, sessionId, route, model, thinkingEffort, contextWindow,
    dryRun, noContract, timeoutMs,
  } = input || {}
  // Same-channel account failover, step 1: point the pool's rotation at a usable account
  // BEFORE the worker reads it. A pool whose current account expired or ran dry would
  // otherwise be selected again and fail exactly like the previous attempt. A healthy (or
  // absent) rotation is left untouched, so this is a no-op in the common case.
  if (!dryRun && (route === 'workbuddy' || route === 'trae')) {
    try {
      const rotation = ensureHealthyPoolRotation(route)
      if (rotation && rotation.rotated) QUOTA_CACHE = { at: 0, data: null }
    } catch {}
  }
  // QwenWork keeps its active account in `.credentials.yaml` and its rotation in the pool file, so
  // the same "never dispatch on a spent / expired account" check has to go through the async pool
  // rotation (it has to rewrite the credential record).
  if (!dryRun && route === 'qwenwork') {
    try {
      const rotation = await ensureHealthyQwenworkRotation()
      if (rotation && rotation.switched) QUOTA_CACHE = { at: 0, data: null }
    } catch {}
  }
  const clampedTimeout = Math.min(7200000, Math.max(10000, Number(timeoutMs) || 600000))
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
  if (thinkingEffort) pushValueArg('ThinkingEffort', thinkingEffort)
  if (noContract) pushSwitchArg('NoContract')
  if (dryRun) pushSwitchArg('DryRun')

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
    try {
      const text = buildBudgetOverlay(route, model, contextWindow)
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
    if (!options.keepActiveOnRetry) finishJob(jobId, 'failed', spawnErrReport)
    return spawnErrReport
  }
  job.child = child
  job.lastEvent = 'worker 已启动'

  let pollTimer = null
  if (job.statusFile) {
    pollTimer = setInterval(() => { readJobStatusFile(job) }, JOB_POLL_INTERVAL_MS)
    if (pollTimer && typeof pollTimer.unref === 'function') pollTimer.unref()
  }

  const outcome = await new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let killed = false
    const timer = setTimeout(() => {
      killed = true
      killProcessTree(child)
    }, clampedTimeout)

    child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
    child.on('error', (err) => {
      clearTimeout(timer)
      cleanup()
      resolve({ ok: false, error: String(err), stderr })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      cleanup()
      if (stderr) process.stderr.write(stderr)
      const trimmed = stdout.trim()
      const parsed = parseWorkerJsonOutput(stdout)
      if (parsed) {
        resolve({ ...parsed, killed, exitCode: parsed.exitCode ?? code })
      } else {
        resolve({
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
  return report
}

// ---------- parallel multi-route / multi-model subagents ----------

async function runParallelTasks({ tasks, defaultWorkDir, maxConcurrency, batchJob, isolate }) {
  const startedAt = Date.now()
  const limit = Math.max(1, Math.min(8, Number(maxConcurrency) || 4))
  const worktreeIsolation = isolate === 'worktree'
  const results = new Array(tasks.length)
  let nextIdx = 0

  const bumpProgress = (id, ok) => {
    if (!batchJob) return
    if (!batchJob.progress || typeof batchJob.progress !== 'object') {
      batchJob.progress = { total: tasks.length, completed: 0, succeeded: 0, failed: 0 }
    }
    const p = batchJob.progress
    p.total = tasks.length
    p.completed = (Number(p.completed) || 0) + 1
    if (ok) p.succeeded = (Number(p.succeeded) || 0) + 1
    else p.failed = (Number(p.failed) || 0) + 1
    batchJob.lastEvent = `子任务 ${id} ${ok ? '完成' : '失败'} (${p.completed}/${p.total})`
  }

  async function workerLoop() {
    while (true) {
      if (batchJob && batchJob.cancelled) break
      const idx = nextIdx++
      if (idx >= tasks.length) break
      if (batchJob && batchJob.cancelled) break
      const t = tasks[idx] || {}
      const id = t.id || `subagent-${idx + 1}`
      const role = t.role || id
      const taskWorkDir = t.workDir || defaultWorkDir
      if (!taskWorkDir) {
        results[idx] = { id, role, ok: false, error: 'workDir is required (either per-task or defaultWorkDir)' }
        bumpProgress(id, false)
        continue
      }
      if (!t.task && !t.taskFile) {
        results[idx] = { id, role, ok: false, error: 'task or taskFile is required' }
        bumpProgress(id, false)
        continue
      }
      let worktreeInfo = null
      let taskResult = null
      try {
        if (worktreeIsolation && !t.dryRun) {
          worktreeInfo = createWorktreeForTask({ repoDir: taskWorkDir, taskId: id })
        }
        const workDir = worktreeInfo ? worktreeInfo.worktreeDir : taskWorkDir
        let taskText = t.task
        if (taskText && Array.isArray(t.allowPaths) && t.allowPaths.length) {
          const scopeNote = `[并发子代理边界 / Parallel Subagent Scope]\n角色：${role} (${id})\n你仅允许修改以下文件/目录，绝对不要触碰其他并发子代理负责的文件：\n- ${t.allowPaths.join('\n- ')}\n`
          taskText = `${scopeNote}\n${taskText}`
        }
        const input = {
          role,
          task: taskText,
          taskFile: t.taskFile,
          workDir,
          sessionId: t.sessionId,
          route: t.route,
          model: t.model,
          thinkingEffort: t.thinkingEffort,
          contextWindow: typeof t.contextWindow === 'number' ? t.contextWindow : undefined,
          dryRun: t.dryRun,
          noContract: t.noContract,
          timeoutMs: t.timeoutMs,
          fallback: (t.fallback !== undefined && t.fallback !== null) ? t.fallback : undefined,
          autoFallback: t.autoFallback,
        }
        const subJobId = newJobId()
        if (batchJob) {
          if (!Array.isArray(batchJob.subJobIds)) batchJob.subJobIds = []
          batchJob.subJobIds.push(subJobId)
          batchJob.lastEvent = `启动子任务 ${id} (${t.route || 'auto'}/${t.model || 'default'})`
        }
        const report = await runWorkerWithFallback(input, { jobId: subJobId, kind: 'single' })
        recordDispatchHistory(input, report)
        taskResult = { id, role, ...report }
        if (t.allowPaths !== undefined) taskResult.allowPaths = t.allowPaths
        results[idx] = taskResult
        bumpProgress(id, !!(report && report.ok))
      } catch (err) {
        taskResult = { id, role, ok: false, error: String(err && err.message || err) }
        results[idx] = taskResult
        bumpProgress(id, false)
      } finally {
        if (worktreeInfo) {
          let synced = null
          try {
            synced = syncAndCleanupWorktree({
              repoDir: taskWorkDir,
              worktreeDir: worktreeInfo.worktreeDir,
              allowPaths: t.allowPaths,
              baseCommit: worktreeInfo.baseCommit,
            })
          } catch (err) {
            synced = {
              syncedFiles: [],
              skippedOutOfScope: [],
              errors: [String(err && err.message || err)],
              cleaned: false,
            }
          }
          if (taskResult && typeof taskResult === 'object') {
            taskResult.syncedFiles = Array.isArray(synced.syncedFiles) ? synced.syncedFiles : []
            taskResult.skippedOutOfScope = Array.isArray(synced.skippedOutOfScope) ? synced.skippedOutOfScope : []
            taskResult.worktree = {
              worktreeDir: worktreeInfo.worktreeDir,
              baseCommit: worktreeInfo.baseCommit,
              syncedFiles: taskResult.syncedFiles,
              copiedFiles: Array.isArray(synced.copiedFiles) ? synced.copiedFiles : [],
              deletedFiles: Array.isArray(synced.deletedFiles) ? synced.deletedFiles : [],
              skippedOutOfScope: taskResult.skippedOutOfScope,
              blockedPaths: Array.isArray(synced.blockedPaths) ? synced.blockedPaths : [],
              errors: Array.isArray(synced.errors) ? synced.errors : [],
              cleaned: !!synced.cleaned,
            }
            results[idx] = taskResult
          }
        }
      }
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => workerLoop())
  await Promise.all(workers)

  for (let i = 0; i < tasks.length; i++) {
    if (!results[i]) {
      const t = tasks[i] || {}
      const id = t.id || `subagent-${i + 1}`
      results[i] = { id, role: t.role || id, ok: false, cancelled: true, error: 'batch cancelled before start' }
    }
  }

  // Attribute shared-workspace changes by allowPaths instead of treating any file reported
  // twice as a conflict: eliminates pseudo conflicts and surfaces out-of-scope violations.
  const attribution = attributeParallelChanges(results, tasks)
  const conflicts = attribution.conflicts
  const violations = attribution.violations
  const succeeded = results.filter((r) => r && r.ok).length
  if (batchJob) {
    batchJob.lastEvent = batchJob.cancelled
      ? `批次已取消：已完成 ${succeeded}/${results.length}`
      : `批次完成：成功 ${succeeded}/${results.length}`
  }

  // Aggregate measured quota consumption (per-route window: first sample before → last sample after).
  const perRoute = new Map()
  for (const r of results) {
    if (!r || typeof r !== 'object') continue
    const routeKey = String(r.route || 'auto')
    if (!perRoute.has(routeKey)) perRoute.set(routeKey, { route: routeKey, before: null, after: null, delta: null })
    const slot = perRoute.get(routeKey)
    if (typeof r.quotaBefore === 'number' && slot.before === null) slot.before = r.quotaBefore
    if (typeof r.quotaAfter === 'number') slot.after = r.quotaAfter
  }
  const quotaByRoute = [...perRoute.values()].map((s) => ({
    ...s,
    delta: quotaDeltaOf(s.before, s.after),
  }))
  const sumOrNull = (values) => (values.length ? Number(values.reduce((a, b) => a + b, 0).toFixed(4)) : null)
  const quotaBefore = sumOrNull(quotaByRoute.filter((r) => typeof r.before === 'number').map((r) => r.before))
  const quotaAfter = sumOrNull(quotaByRoute.filter((r) => typeof r.after === 'number').map((r) => r.after))
  const quotaDelta = sumOrNull(quotaByRoute.filter((r) => typeof r.delta === 'number').map((r) => r.delta))

  return {
    ok: succeeded === results.length,
    total: results.length,
    succeeded,
    failed: results.length - succeeded,
    totalDurationMs: Date.now() - startedAt,
    quotaBefore,
    quotaAfter,
    quotaDelta,
    quotaByRoute,
    conflicts,
    violations,
    results,
  }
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

const TOOLS = [
  {
    name: 'multimodel_panel',
    description:
      'Open the Antigravity Connect MultiModel panel: an interactive UI for picking a route and model (with multi-account quota, context window and thinking effort), managing models, checking connector updates, viewing recent dispatch history, and dispatching coding tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        workDir: { type: 'string', description: 'Optional prefilled project directory.' },
        task: { type: 'string', description: 'Optional prefilled task brief.' },
        route: { type: 'string', description: 'Optional prefilled route.' },
        model: { type: 'string', description: 'Optional prefilled model id.' },
        thinkingEffort: { type: 'string', description: 'Optional prefilled thinking effort.' },
        contextWindow: { type: 'integer', description: 'Optional prefilled context window (tokens).' },
      },
      additionalProperties: true,
    },
    _meta: UI_META,
  },
  {
    name: 'multimodel_orchestration',
    description:
      '读取或设定【规划架构 planner / 编码执行 executor / 审核复核 reviewer】三个阶段的默认模型、思考强度与上下文窗口，或切换内置预设（flagship-balanced / fast-frugal / fullstack-ui / zero-cost），或设为 auto 交由大模型自主编排。设定会持久化到插件数据；deepseek_code / deepseek_parallel 不会自动套用，需由主模型按这里的设定显式传 route/model。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['get', 'set', 'apply_preset', 'reset_auto'],
          description: 'get：读取当前编排；set：写入角色绑定或模式；apply_preset：套用 presetId 预设；reset_auto：清空固定绑定交给大模型自主编排。',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'preset', 'custom'],
          description: 'auto = 大模型自主编排（清空固定绑定）；preset = 使用 presetId 预设；custom = 使用显式角色绑定。',
        },
        presetId: {
          type: 'string',
          description: `内置预设 id：${ORCHESTRATION_PRESETS.map((p) => p.id).join(' / ')}。`,
        },
        planner: orchestrationRoleSchema('规划架构 planner'),
        executor: orchestrationRoleSchema('编码执行 executor'),
        reviewer: orchestrationRoleSchema('审核复核 reviewer'),
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'deepseek_models',
    description:
      'List selectable DeepSeek Harness worker routes and their enabled models with metadata: credit multiplier, context window and allowed context budgets, thinking effort options, default effort. Use this before deepseek_code when you need to choose a model.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'deepseek_quota',
    description:
      'Show remaining quota: WorkBuddy credits (local pool + live endpoint), Trae credits (upstream usage API), DeepSeek official API key balance, and signed-in DeepSeek account balance. Results cached briefly; pass force=true to refresh.',
    inputSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean', description: 'Bypass the 15s cache and fetch fresh numbers.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'deepseek_sync_routes',
    description:
      'Sync all connector configs listed in routes/channels.json from DSH desktop cordis.patch.yml into local routes/*.yml. With discover=true (default), also auto-discovers newly installed dsh-connect-* desktop plugins and registers them in channels.json.',
    inputSchema: {
      type: 'object',
      properties: {
        discover: { type: 'boolean', description: 'Auto-discover new dsh-connect-* plugins in desktop cordis.patch.yml (default true).' },
        dryRun: { type: 'boolean', description: 'Preview sync/discovery without writing files.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'deepseek_code',
    description:
      'Dispatch a coding task to the DeepSeek Harness worker (dsh-worker.ps1) and return its JSON report (sessionId, final, changed files, durationMs, errors). Prefer non-official routes (e.g. workbuddy/trae or other registered connector channels); avoid apikey/account official balance unless explicitly requested by the user.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Full task brief in markdown (or use taskFile).' },
        taskFile: { type: 'string', description: 'Path to a task file; overrides `task`.' },
        workDir: { type: 'string', description: 'Absolute path of the project directory to work in.' },
        sessionId: { type: 'string', description: 'Existing session id for follow-up / rework.' },
        route: {
          type: 'string',
          description: 'Channel route id from routes/channels.json (or "auto", default). Call deepseek_models to see available routes.',
        },
        model: { type: 'string', description: 'Model id to use, e.g. hy4flash-free (WorkBuddy, free).' },
        thinkingEffort: { type: 'string', description: 'Thinking effort for the selected model (e.g. low/medium/high/xhigh/max).' },
        contextWindow: { type: 'integer', description: 'Context window override in tokens for workbuddy/trae models.' },
        dryRun: { type: 'boolean', description: 'Only validate inputs/config, do not call a model.' },
        noContract: { type: 'boolean', description: 'Do not prepend the worker contract.' },
        timeoutMs: { type: 'integer', description: 'Worker timeout in ms (default 600000, max 7200000).' },
        async: { type: 'boolean', description: 'Start asynchronously and return a jobId immediately; fetch the result later with multimodel_jobs (action=wait/result/status).' },
        fallback: {
          type: 'array',
          description: 'Ordered fallback channels used for auto-failover on 402/429/5xx errors before any tool call.',
          items: {
            type: 'object',
            properties: {
              route: { type: 'string', description: 'Fallback channel route id.' },
              model: { type: 'string', description: 'Fallback model id.' },
              thinkingEffort: { type: 'string', description: 'Thinking effort for the fallback model.' },
              contextWindow: { type: 'integer', description: 'Context window override for the fallback channel.' },
            },
            required: ['route'],
            additionalProperties: true,
          },
        },
        autoFallback: { type: 'boolean', description: 'Automatically switch to another non-official channel with an equivalent model on 402/429/5xx before any tool call (default true).' },
      },
      required: ['workDir'],
      additionalProperties: false,
    },
  },
  {
    name: 'deepseek_parallel',
    description:
      'Dispatch multiple coding/research tasks concurrently across different routes and models (prefer workbuddy and trae; avoid apikey/account official balance unless explicitly requested). Returns an aggregated report with per-subagent results and cross-subagent file conflict detection.',
    inputSchema: {
      type: 'object',
      properties: {
        defaultWorkDir: { type: 'string', description: 'Default absolute project directory applied to tasks that omit workDir.' },
        maxConcurrency: { type: 'integer', description: 'Max concurrent subagents (1-8, default 4).' },
        async: { type: 'boolean', description: 'Start the parallel batch asynchronously and return a batch jobId immediately; fetch the result with multimodel_jobs (action=wait/result/status).' },
        isolate: {
          type: 'string',
          enum: ['shared', 'worktree'],
          description: 'Workspace isolation mode for parallel subagents: shared (default, smart allowPaths attribution) or worktree (isolated git worktree per subagent).',
        },
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          description: 'List of subagent tasks to execute in parallel.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Short identifier, e.g. backend, frontend, tests.' },
              role: { type: 'string', description: 'Role label shown in reports/history, e.g. 后端专家 / 前端专家.' },
              workDir: { type: 'string', description: 'Project directory (falls back to defaultWorkDir).' },
              task: { type: 'string', description: 'Task brief for this subagent.' },
              taskFile: { type: 'string', description: 'Path to task file; overrides task.' },
              allowPaths: {
                type: 'array',
                items: { type: 'string' },
                description: 'Exclusive writable file/dir paths for this subagent to prevent parallel edit conflicts.',
              },
              route: { type: 'string', description: 'Channel route id from routes/channels.json (or "auto").' },
              model: { type: 'string', description: 'Model id for this subagent.' },
              thinkingEffort: { type: 'string' },
              contextWindow: { type: 'integer' },
              sessionId: { type: 'string' },
              dryRun: { type: 'boolean' },
              noContract: { type: 'boolean' },
              timeoutMs: { type: 'integer' },
              fallback: {
                type: 'array',
                description: 'Ordered fallback channels for this subagent on 402/429/5xx errors before any tool call.',
                items: {
                  type: 'object',
                  properties: {
                    route: { type: 'string' },
                    model: { type: 'string' },
                    thinkingEffort: { type: 'string' },
                    contextWindow: { type: 'integer' },
                  },
                  required: ['route'],
                  additionalProperties: true,
                },
              },
              autoFallback: { type: 'boolean', description: 'Automatically switch to another non-official channel with an equivalent model on 402/429/5xx (default true).' },
            },
            additionalProperties: false,
          },
        },
      },
      required: ['tasks'],
      additionalProperties: false,
    },
  },
  {
    name: 'deepseek_manage_models',
    description:
      'Inspect the full candidate model catalog for any connector route in routes/channels.json, or change which models are selectable without opening the DSH desktop GUI. Routes backed by routes/<route>.yml (WorkBuddy, Trae) update enabledModelIds (plus per-model contextBudgets / thinkingEfforts); routes backed by channels.json defaultModels (QwenWork, Doubao, …) update disabledModels and per-model modelSettings in routes/channels.json (atomic write, backup kept).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'set'], description: 'list: show all catalog models & enabled flags; set: update enabledModelIds.' },
        route: { type: 'string', description: 'Target connector route id (from routes/channels.json).' },
        enabledModelIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Required when action=set. Full list of model IDs to keep enabled for this route.',
        },
        modelSettings: { type: 'object', description: 'Optional per-model { contextWindow, thinkingEffort } overrides.' },
      },
      required: ['action', 'route'],
      additionalProperties: false,
    },
  },
  {
    name: 'deepseek_accounts',
    description:
      'Show account status for every channel (WorkBuddy pool accounts, QwenWork cn/intl signed-in accounts, Trae credential accounts, Doubao browser session, official DeepSeek API key), or configure logins: add_apikey writes DEEPSEEK_API_KEY to the .env file, qwenwork_pat signs in to QwenWork with a Personal Access Token via the connector CLI, launch_login returns the login method/command/credential path for a route. Native sign-in without the DSH desktop: oauth_start / oauth_poll run the WorkBuddy browser OAuth (start opens the sign-in page and returns loginId, poll persists the account once the user confirms), sync_desktop decrypts and imports the local Trae client login state, open_browser opens a connector login page in the default browser. Daily check-in: checkin_status reports today`s WorkBuddy / Trae / Doubao progress (Beijing day), checkin_run claims the daily rewards for the requested channels — both are idempotent per day, so an already claimed day is reported instead of claimed twice.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add_apikey', 'qwenwork_pat', 'qwenwork_switch', 'launch_login', 'oauth_start', 'oauth_poll', 'sync_desktop', 'open_browser', 'checkin_status', 'checkin_run'], description: 'list: account status for all channels (QwenWork lists every pooled account); add_apikey: store official API key; qwenwork_pat: PAT login; qwenwork_switch: make one pooled QwenWork account (siteId + accountId) the active one; launch_login: login instructions/status for one route; oauth_start: start a browser sign-in (WorkBuddy browser OAuth, or the QwenWork native device flow when route=qwenwork); oauth_poll: poll it; sync_desktop: import the local Trae client login; open_browser: open a login page; checkin_status: today`s WorkBuddy/Trae/Doubao check-in progress; checkin_run: claim today`s daily rewards now.' },
        apiKey: { type: 'string', description: 'DeepSeek API key (action=add_apikey). Never echoed back in full.' },
        siteId: { type: 'string', enum: ['cn', 'intl'], description: 'QwenWork site for action=qwenwork_pat / open_browser / oauth_start with route=qwenwork (default cn).' },
        pat: { type: 'string', description: 'QwenWork Personal Access Token (action=qwenwork_pat). Never echoed back in full.' },
        accountId: { type: 'string', description: 'action=qwenwork_switch: which pooled QwenWork account of `siteId` to activate (the id deepseek_accounts list reports).' },
        route: { type: 'string', enum: ['qwenwork', 'doubao', 'workbuddy', 'trae'], description: 'Target route for action=launch_login / oauth_start (workbuddy or qwenwork) / oauth_poll (workbuddy or qwenwork) / sync_desktop (trae) / open_browser.' },
        region: { type: 'string', enum: ['cn', 'global', 'intl'], description: 'Sign-in region for action=oauth_start / oauth_poll: WorkBuddy cn / global, or the QwenWork site (cn / intl; global means intl). Default cn.' },
        loginId: { type: 'string', description: 'action=oauth_poll: the loginId returned by action=oauth_start.' },
        openBrowser: { type: 'boolean', description: 'action=oauth_start: open the sign-in page in the default browser (default true).' },
        url: { type: 'string', description: 'action=open_browser: explicit http(s) URL; omit to open the default login page of `route`.' },
        routes: {
          type: 'array',
          items: { type: 'string' },
          description: 'action=checkin_run: channels to check in (workbuddy / trae / doubao). Omit to run every installed channel.',
        },
        force: { type: 'boolean', description: 'action=checkin_run: re-check accounts already done today (default false).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'multimodel_jobs',
    description:
      'Live monitor and result fetcher for DeepSeek Harness worker jobs started by deepseek_code / deepseek_parallel: list returns running jobs plus the last 10 finished jobs; status shows one job; result returns the final report if finished; wait waits up to waitMs (default 120000, max 150000) for completion and is safe under the 180s MCP timeout; cancel kills the worker process tree and marks the job cancelled (recursively for parallel batches).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'status', 'result', 'wait', 'cancel'], description: 'list: active + recently finished jobs; status: current state of one job; result: fetch final report (or running status); wait: block up to waitMs for completion; cancel: abort one running job by jobId.' },
        jobId: { type: 'string', description: 'Job id returned by deepseek_code / deepseek_parallel / multimodel_jobs list (required for status/result/wait/cancel).' },
        waitMs: { type: 'integer', description: 'Max wait time in ms for action=wait (default 120000, clamped 1000..150000).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'deepseek_connectors',
    description:
      'Check installed versions of connector plugins (WorkBuddy, QwenWork, Trae, Doubao, etc.) against npm latest, or update outdated connectors to latest and re-sync routes.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['check', 'update'], description: 'check: compare local vs npm latest; update: install latest versions and re-sync routes.' },
        packages: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional package or route names to update (when action=update). Omit to update all outdated connectors.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'neon_dsh_state',
    description:
      'App-only tool to read/write panel preferences and dispatch history. Also acts as the app-visible fallback for model-catalog management (manageModelsList / manageModelsSet) when the host has not enabled the regular deepseek_manage_models tool, and for connector checks/updates and route sync (connectorsCheck / connectorsUpdate / syncRoutes) when the host has not enabled deepseek_connectors / deepseek_sync_routes. Third-party OpenAI/Anthropic/Gemini-compatible endpoints are managed here too: customProviderList / customProviderScan (auto-discover models from /models) / customProviderSave (persist channel + enabled models + context/effort, regenerate routes/<route>.yml) / customProviderDelete. The planner/executor/reviewer orchestration record is read/written here as well (getOrchestration / saveOrchestration) so the app-only panel can manage presets. Account/credential login has an app-only fallback here too: accountsList / accountsAddApiKey / accountsQwenworkPat / accountsLaunchLogin / accountsSaveCredential (manual import of a WorkBuddy pool or Trae auth credential), plus native sign-in that needs no DSH desktop: accountsOAuthStart / accountsOAuthPoll (browser sign-in: WorkBuddy OAuth, or the QwenWork native PKCE device flow when route=qwenwork — start returns a sign-in URL and opens the browser, poll completes it and persists the account/credential), accountsSyncDesktop (decrypt and import the local Trae client`s login state), accountsOpenBrowser (open a connector login page in the default browser). Daily check-in lives here as well: checkinStatus reads today`s WorkBuddy / Trae / Doubao progress from disk (no network) and checkinRun claims the daily rewards for `routes` (default: every installed channel; `force` re-checks accounts already recorded done). API keys are stored in <DSH_HOME>/.env and only ever returned masked.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'get', 'savePrefs', 'clearHistory', 'manageModelsList', 'manageModelsSet',
            'connectorsCheck', 'connectorsUpdate', 'syncRoutes',
            'customProviderList', 'customProviderScan', 'customProviderSave', 'customProviderDelete',
            'getOrchestration', 'saveOrchestration',
            'accountsList', 'accountsAddApiKey', 'accountsQwenworkPat', 'accountsLaunchLogin', 'accountsSaveCredential',
            'qwenworkSwitchAccount',
            'accountsOAuthStart', 'accountsOAuthPoll', 'accountsSyncDesktop', 'accountsOpenBrowser',
            'checkinStatus', 'checkinRun',
          ],
        },
        prefs: { type: 'object' },
        orchestration: {
          type: 'object',
          description: 'Used by saveOrchestration: { mode?, presetId?, roles?: { planner?, executor?, reviewer? } } — 侧边栏面板读写规划/执行/审核三角色编排。',
          properties: {
            mode: { type: 'string', enum: ['auto', 'preset', 'custom'] },
            presetId: { type: 'string' },
            roles: { type: 'object' },
          },
          additionalProperties: true,
        },
        route: {
          type: 'string',
          description: 'Target route id (used by manageModelsList / manageModelsSet, by accountsLaunchLogin / accountsSaveCredential, and by the customProvider* actions: lowercase [a-z0-9][a-z0-9_-]*, never a built-in route name).',
        },
        enabledModelIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Required when action=manageModelsSet. Full list of model IDs to keep enabled for this route.',
        },
        modelSettings: { type: 'object', description: 'Optional per-model { contextWindow, thinkingEffort } overrides.' },
        displayName: { type: 'string', description: 'customProviderSave: channel display name (defaults to the route id).' },
        api: {
          type: 'string',
          enum: [...CUSTOM_API_PROTOCOLS, 'openai', 'anthropic', 'gemini'],
          description: 'customProviderSave / customProviderScan: wire protocol of the third-party endpoint.',
        },
        baseURL: { type: 'string', description: 'customProviderSave / customProviderScan: endpoint base URL (e.g. https://host/v1).' },
        apiKey: {
          type: 'string',
          description: 'customProviderSave: third-party API key. Stored only in <DSH_HOME>/.env under apiKeyEnv; never echoed back (only apiKeyMasked). accountsAddApiKey: the DeepSeek API key to persist in <DSH_HOME>/.env, also only returned masked.',
        },
        models: {
          type: 'array',
          description: 'customProviderSave: full model list for the channel (usually the customProviderScan result). Entries may carry enabled:false to leave a model disabled.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              contextWindow: { type: 'integer' },
              maxTokens: { type: 'integer' },
              supportedEfforts: { type: 'array', items: { type: 'string' } },
              enabled: { type: 'boolean' },
            },
            required: ['id'],
            additionalProperties: true,
          },
        },
        customConfig: {
          type: 'object',
          description: 'customProviderSave: extra channel config — { modelSettings, disabledModels, models }.',
        },
        packages: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional package or route names to update (used by connectorsUpdate). Omit to update all outdated connectors.',
        },
        discover: { type: 'boolean', description: 'Used by syncRoutes: discover new connector routes while syncing (default true).' },
        dryRun: { type: 'boolean', description: 'Used by syncRoutes: report what would change without writing (default false).' },
        siteId: { type: 'string', enum: ['cn', 'intl'], description: 'Used by accountsQwenworkPat (which QwenWork site to log in), accountsOAuthStart with route=qwenwork (which site the device flow authorises), and accountsOpenBrowser (which site login page to open: cn -> www.qwenwork.cn, intl -> www.qwenwork.ai). Default cn.' },
        pat: { type: 'string', description: 'accountsQwenworkPat: QwenWork Personal Access Token. Written by the connector CLI into <DSH_HOME>/.credentials.yaml; never echoed back.' },
        accountId: {
          type: 'string',
          description: 'qwenworkSwitchAccount: which pooled QwenWork account of `siteId` to make active (the accountId deepseek_accounts / accountsList reports). The credential record, the pool rotation and the quota cache are all updated.',
        },
        credential: {
          type: 'string',
          description: 'Optional JSON or token string for accountsSaveCredential.',
        },
        region: {
          type: 'string',
          enum: ['cn', 'global', 'intl'],
          description: 'accountsOAuthStart / accountsOAuthPoll: which WorkBuddy region the browser sign-in is issued for (default cn) — or, with route=qwenwork, which QwenWork site (cn / intl; global also means intl). A WorkBuddy token issued at one region/domain is refused by the other.',
        },
        loginId: {
          type: 'string',
          description: 'accountsOAuthPoll: the loginId returned by accountsOAuthStart.',
        },
        openBrowser: {
          type: 'boolean',
          description: 'accountsOAuthStart (and deepseek_accounts oauth_start): open the sign-in page in the default browser (default true). Pass false to hand the URL to the user instead.',
        },
        url: {
          type: 'string',
          description: 'accountsOpenBrowser: explicit http(s) URL to open. Omit to open the default login page of `route` (doubao / qwenwork / workbuddy / trae).',
        },
        routes: {
          type: 'array',
          items: { type: 'string' },
          description: 'checkinRun: channels to check in (workbuddy / trae / doubao). Omit to run every channel that is installed.',
        },
        force: {
          type: 'boolean',
          description: 'checkinRun: re-check accounts already recorded done today (default false — an already claimed day is not claimed again).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
]

async function callTool(name, args) {
  if (name === 'multimodel_panel' || name === 'neon_dsh_panel') {
    const prefills = {}
    for (const k of ['workDir', 'task', 'route', 'model', 'thinkingEffort', 'contextWindow']) {
      if (typeof args[k] === 'string' && args[k]) prefills[k] = args[k]
      else if (typeof args[k] === 'number') prefills[k] = args[k]
    }
    const saved = readPanelState()
    return {
      content: [{
        type: 'text',
        text: 'Antigravity Connect MultiModel 面板已打开：可查看多账号实时额度、免桌面端管理模型、调整上下文/思考强度、检查连接器更新、查看派单历史并派发编码任务。',
      }],
      structuredContent: {
        routes: listRoutes(),
        prefill: prefills,
        prefs: saved.prefs,
        history: saved.history,
        jobs: jobsSnapshot(),
        runtime: describeRuntime(),
        orchestration: getOrchestrationState(),
        orchestrationPresets: ORCHESTRATION_PRESETS,
      },
      isError: false,
    }
  }
  if (name === 'multimodel_orchestration') {
    const action = String(args.action || 'get').trim().toLowerCase()
    try {
      if (action === 'get') {
        const res = {
          ok: true,
          action,
          orchestration: getOrchestrationState(),
          orchestrationPresets: ORCHESTRATION_PRESETS,
        }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
      }
      let patch = null
      if (action === 'reset_auto') {
        // Hand every stage back to the main model; any role bindings sent alongside are ignored.
        patch = { mode: 'auto' }
      } else if (action === 'apply_preset') {
        if (!args.presetId) {
          return { content: [{ type: 'text', text: 'apply_preset 需要 presetId' }], isError: true }
        }
        patch = { presetId: args.presetId }
        if (args.mode !== undefined && args.mode !== null && args.mode !== '') patch.mode = args.mode
      } else if (action === 'set') {
        patch = {}
        if (args.mode !== undefined && args.mode !== null && args.mode !== '') patch.mode = args.mode
        if (args.presetId !== undefined && args.presetId !== null && args.presetId !== '') patch.presetId = args.presetId
        const roles = {}
        for (const role of ORCHESTRATION_ROLE_NAMES) {
          if (args[role] !== undefined) roles[role] = args[role]
        }
        if (Object.keys(roles).length) patch.roles = roles
        if (!Object.keys(patch).length) {
          return {
            content: [{ type: 'text', text: 'set 需要 mode / presetId / 至少一个 planner|executor|reviewer 角色设定' }],
            isError: true,
          }
        }
      } else {
        return {
          content: [{ type: 'text', text: `未知 action '${args.action}'（可用：get / set / apply_preset / reset_auto）` }],
          isError: true,
        }
      }
      const res = { action, ...updateOrchestrationState(patch) }
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
    } catch (err) {
      return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
    }
  }
  if (name === 'deepseek_models') {
    const routes = listRoutes()
    return {
      content: [{ type: 'text', text: JSON.stringify({ routes }, null, 2) }],
      structuredContent: { routes },
      isError: false,
    }
  }
  if (name === 'deepseek_quota') {
    const quota = await getQuota(!!args.force)
    // Backward compatible: every existing quota field is untouched, channel cooldowns ride along.
    const res = { ...quota, routeCooldowns: ROUTE_HEALTH.snapshot() }
    // Per-channel usage stats ride along so the panel can reconcile the quota it just read against
    // local dispatch history in one round-trip. A broken/unreadable state file returns null stats
    // instead of failing the quota probe.
    try {
      res.usageStats = buildUsageStats(readPanelState().history)
    } catch {
      res.usageStats = null
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      structuredContent: res,
      isError: false,
    }
  }
  if (name === 'deepseek_sync_routes') {
    const result = await runSyncRoutes({ dryRun: !!args.dryRun, discover: args.discover !== false })
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
      isError: !result.ok,
    }
  }
  if (name === 'neon_dsh_state') {
    const action = args.action || 'get'
    if (action === 'savePrefs') {
      const current = readPanelState()
      const next = writePanelState({ ...current, prefs: { ...current.prefs, ...(args.prefs || {}) } })
      return { content: [{ type: 'text', text: JSON.stringify(next) }], structuredContent: next, isError: false }
    }
    if (action === 'clearHistory') {
      const current = readPanelState()
      const next = writePanelState({ ...current, history: [] })
      return { content: [{ type: 'text', text: JSON.stringify(next) }], structuredContent: next, isError: false }
    }
    if (action === 'manageModelsList') {
      try {
        const res = getRouteCatalog(args.route)
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: false,
        }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (action === 'manageModelsSet') {
      try {
        const res = setRouteEnabledModels(args.route, args.enabledModelIds, args.modelSettings)
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: false,
        }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    // Connector / route-sync fallbacks: the host may not expose deepseek_connectors
    // or deepseek_sync_routes to the app, so the panel routes them through here.
    if (action === 'connectorsCheck') {
      try {
        const res = await checkConnectors()
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: !res.ok,
        }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (action === 'connectorsUpdate') {
      try {
        const res = await updateConnectors({ packages: args.packages })
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: !res.ok,
        }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (action === 'syncRoutes') {
      try {
        const result = await runSyncRoutes({ dryRun: !!args.dryRun, discover: args.discover !== false })
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
          isError: !result.ok,
        }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (action === 'customProviderList') {
      const providers = listCustomProviders()
      const res = { ok: true, action, count: providers.length, providers, routes: listRoutes() }
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
    }
    if (action === 'customProviderScan') {
      try {
        const res = { action, ...(await scanCustomProvider({
          route: args.route,
          api: args.api,
          baseURL: args.baseURL,
          apiKey: args.apiKey,
        })) }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (action === 'customProviderSave') {
      try {
        const res = { action, ...saveCustomProvider(args) }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (action === 'customProviderDelete') {
      try {
        const res = { action, ...deleteCustomProvider({ route: args.route }) }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    // Orchestration record for the planner/executor/reviewer stages (app-only panel path).
    if (action === 'getOrchestration') {
      const res = {
        ok: true,
        action,
        orchestration: getOrchestrationState(),
        orchestrationPresets: ORCHESTRATION_PRESETS,
      }
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
    }
    if (action === 'saveOrchestration') {
      try {
        const raw = args.orchestration && typeof args.orchestration === 'object' && !Array.isArray(args.orchestration)
          ? args.orchestration
          : {}
        const res = { action, ...updateOrchestrationState(raw) }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    // Account / connector credential app-only fallbacks: the host may not expose
    // deepseek_accounts to the panel, so login + manual credential import land here.
    if (action === 'accountsList') {
      try {
        const res = await collectAccounts()
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: !res.ok,
        }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (action === 'accountsAddApiKey') {
      try {
        const res = { action, ...saveApiKey(args.apiKey) }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (action === 'accountsQwenworkPat') {
      try {
        const res = { action, ...(await qwenworkLogin({ siteId: args.siteId, pat: args.pat })) }
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: !res.ok,
        }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    // Manual QwenWork account switch: the pool keeps every signed-in account, one of them is the
    // active slot in `.credentials.yaml`. Switching rewrites that record (kind grant), moves the
    // pool rotation and clears the quota cache, so the next dispatch uses the chosen account.
    if (action === 'qwenworkSwitchAccount') {
      try {
        const res = await switchQwenworkAccount({ siteId: args.siteId, accountId: args.accountId })
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: !res.ok,
        }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (action === 'accountsLaunchLogin') {
      try {
        const res = { action, ...(await launchLogin({ route: args.route })) }
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: !res.ok,
        }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (action === 'accountsSaveCredential') {
      try {
        const res = { action, ...saveConnectorCredential({ route: args.route, credential: args.credential }) }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    // Native sign-in without the DSH desktop: WorkBuddy browser OAuth (start + poll), Trae
    // local-client credential sync, and opening a connector login page.
    if (action === 'accountsOAuthStart') {
      try {
        const res = await accountsOAuthStart({
          route: args.route,
          region: args.region,
          siteId: args.siteId,
          openBrowser: args.openBrowser,
        })
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (action === 'accountsOAuthPoll') {
      try {
        const res = await accountsOAuthPoll({ route: args.route, loginId: args.loginId, region: args.region })
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (action === 'accountsSyncDesktop') {
      try {
        const res = await accountsSyncDesktop({ route: args.route })
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (action === 'accountsOpenBrowser') {
      try {
        const res = accountsOpenBrowser({ route: args.route, url: args.url, siteId: args.siteId })
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    // Daily check-in: read today's progress (disk only) or claim it now.
    if (action === 'checkinStatus') {
      try {
        const res = { ok: true, action, dshHome: checkinHome(), ...getCheckinStatus({ dshHome: checkinHome() }) }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (action === 'checkinRun') {
      try {
        const res = { action, ...(await runAllCheckins({ routes: args.routes, force: !!args.force })) }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    const saved = readPanelState()
    const withUsage = {
      ...saved,
      usageStats: buildUsageStats(saved.history),
      orchestration: getOrchestrationState(),
      orchestrationPresets: ORCHESTRATION_PRESETS,
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(withUsage) }],
      structuredContent: withUsage,
      isError: false,
    }
  }
  if (name === 'deepseek_code') {
    const contextWindow = toFiniteNumber(args.contextWindow)
    let fallback
    if (args.fallback !== undefined && args.fallback !== null) {
      try { fallback = normalizeFallbackInput(args.fallback) } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    const input = {
      task: args.task,
      taskFile: args.taskFile,
      workDir: args.workDir,
      sessionId: args.sessionId,
      route: args.route,
      model: args.model,
      thinkingEffort: args.thinkingEffort,
      contextWindow: contextWindow !== null ? contextWindow : undefined,
      dryRun: args.dryRun,
      noContract: args.noContract,
      timeoutMs: args.timeoutMs,
      fallback,
      autoFallback: args.autoFallback,
    }
    const validationError = validateWorkerInput(input)
    if (validationError) {
      return { content: [{ type: 'text', text: validationError }], isError: true }
    }
    if (args.async === true) {
      const jobId = newJobId()
      registerJob({
        jobId,
        kind: 'single',
        role: input.role || null,
        route: input.route || 'auto',
        model: input.model || null,
        workDir: input.workDir || null,
        taskSummary: summarizeTask(input),
        startedAtMs: Date.now(),
        startedAt: new Date().toISOString(),
        status: 'running',
        toolCalls: 0,
        lastEvent: '异步任务已提交',
        sessionId: null,
        child: null,
        statusFile: null,
      })
      ;(async () => {
        try {
          const report = await runWorkerWithFallback(input, { jobId, kind: 'single' })
          recordDispatchHistory(input, report)
          storeJobResult(jobId, report)
        } catch (err) {
          const errorReport = {
            ok: false,
            error: String(err && err.message || err),
            jobId,
            route: input.route || 'auto',
            model: input.model || null,
            cancelled: false,
          }
          try { recordDispatchHistory(input, errorReport) } catch {}
          try { storeJobResult(jobId, errorReport) } catch {}
          if (ACTIVE_JOBS.has(jobId)) {
            try { finishJob(jobId, 'failed', errorReport) } catch {}
          }
        }
      })()
      const res = {
        ok: true,
        async: true,
        jobId,
        status: 'running',
        route: input.route || 'auto',
        model: input.model || null,
        workDir: input.workDir,
        hint: `任务已在后台异步启动（jobId=${jobId}）。请使用 multimodel_jobs action=wait（分段等待，默认 120s，最大 150s）或 action=result/status 获取最终报告，避免单次调用触及 180s 超时。`,
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        structuredContent: res,
        isError: false,
      }
    }
    const report = await runWorkerWithFallback(input, { kind: 'single' })
    recordDispatchHistory(input, report)
    return {
      content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
      structuredContent: report,
      isError: report && report.ok === false,
    }
  }
  if (name === 'deepseek_parallel') {
    const normalized = normalizeParallelTasks(args.tasks, args.defaultWorkDir)
    if (!normalized.ok) {
      return { content: [{ type: 'text', text: normalized.error || 'tasks must be a non-empty array' }], isError: true }
    }
    const tasks = normalized.tasks
    // Same "only an enabled model may be dispatched" gate as deepseek_code, per subagent.
    const taskErrors = []
    tasks.forEach((task, i) => {
      const err = validateWorkerInput(task)
      if (err) taskErrors.push(`tasks[${i}]${task && task.id ? `(${task.id})` : ''}: ${err}`)
    })
    if (taskErrors.length) {
      return { content: [{ type: 'text', text: taskErrors.join('；') }], isError: true }
    }
    const maxConcurrency = toFiniteNumber(args.maxConcurrency)
    if (args.async === true) {
      const batchJobId = newJobId()
      const batchJob = registerJob({
        jobId: batchJobId,
        kind: 'parallel',
        role: null,
        route: 'parallel',
        model: null,
        workDir: args.defaultWorkDir || null,
        taskSummary: `并行批次 (${tasks.length} 个子任务)`,
        startedAtMs: Date.now(),
        startedAt: new Date().toISOString(),
        status: 'running',
        toolCalls: 0,
        lastEvent: '并行批次已提交',
        sessionId: null,
        child: null,
        statusFile: null,
        progress: { total: tasks.length, completed: 0, succeeded: 0, failed: 0 },
        subJobIds: [],
      })
      ;(async () => {
        try {
          const summary = await runParallelTasks({
            tasks,
            defaultWorkDir: args.defaultWorkDir,
            maxConcurrency: maxConcurrency !== null ? maxConcurrency : undefined,
            batchJob,
            isolate: args.isolate,
          })
          finishJob(batchJobId, summary.ok ? 'done' : 'failed', summary)
        } catch (err) {
          const errSummary = {
            ok: false,
            error: String(err && err.message || err),
            total: tasks.length,
            succeeded: 0,
            failed: tasks.length,
            results: [],
          }
          finishJob(batchJobId, 'failed', errSummary)
        }
      })()
      const res = {
        ok: true,
        async: true,
        jobId: batchJobId,
        kind: 'parallel',
        total: tasks.length,
        status: 'running',
        hint: `并行批次已在后台异步启动（jobId=${batchJobId}，共 ${tasks.length} 个子任务）。请使用 multimodel_jobs action=wait（分段等待，默认 120s，最大 150s）或 action=result/status 获取聚合结果与各子任务进度。`,
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        structuredContent: res,
        isError: false,
      }
    }
    const summary = await runParallelTasks({
      tasks,
      defaultWorkDir: args.defaultWorkDir,
      maxConcurrency: maxConcurrency !== null ? maxConcurrency : undefined,
      isolate: args.isolate,
    })
    return {
      content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
      structuredContent: summary,
      isError: !summary.ok,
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
        const res = { ok: true, action: 'checkinStatus', dshHome: checkinHome(), ...getCheckinStatus({ dshHome: checkinHome() }) }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
      }
      if (action === 'checkin_run') {
        const res = { action: 'checkinRun', ...(await runAllCheckins({ routes: args.routes, force: !!args.force })) }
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
  if (name === 'multimodel_jobs') {
    const action = String(args.action || 'list')
    try {
      if (action === 'cancel') {
        const res = { action, ...cancelJob(args.jobId), ...jobsSnapshot() }
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: !res.ok,
        }
      }
      if (action === 'list') {
        const snapshot = { ...jobsSnapshot(), routeCooldowns: ROUTE_HEALTH.snapshot() }
        return { content: [{ type: 'text', text: JSON.stringify(snapshot, null, 2) }], structuredContent: snapshot, isError: false }
      }
      if (action === 'status' || action === 'result' || action === 'wait') {
        const jobId = String(args.jobId || '').trim()
        if (!jobId) {
          return { content: [{ type: 'text', text: `jobId is required for action=${action}` }], isError: true }
        }
        const state = getJobPublicById(jobId)
        if (!state) {
          return { content: [{ type: 'text', text: `job not found: ${jobId}` }], isError: true }
        }
        const reportOf = () => (JOB_RESULTS.has(jobId) ? JOB_RESULTS.get(jobId) : null)
        if (action === 'status') {
          const report = reportOf()
          const res = { ok: true, jobId, done: !!state.done, job: state.job }
          if (state.done && report) res.report = report
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
        }
        if (action === 'wait' && !state.done) {
          const rawWait = toFiniteNumber(args.waitMs)
          const waitMs = Math.min(150000, Math.max(1000, rawWait !== null ? Math.round(rawWait) : 120000))
          const waited = await waitForJob(jobId, waitMs)
          if (waited && waited.done) {
            const nextState = getJobPublicById(jobId) || state
            const doneReport = (waited.report !== undefined && waited.report !== null) ? waited.report : reportOf()
            const status = (nextState.job && nextState.job.status) || 'done'
            if (!doneReport) {
              const res = { ok: false, done: true, jobId, status, job: nextState.job || state.job || null, report: null, error: 'result not available for this job' }
              return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: true }
            }
            const res = { ok: doneReport.ok !== false, done: true, jobId, status, job: nextState.job || state.job || null, report: doneReport }
            return {
              content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
              structuredContent: res,
              isError: doneReport.ok === false,
            }
          }
          const stillState = getJobPublicById(jobId)
          const res = {
            ok: true,
            done: false,
            timedOutWaiting: true,
            jobId,
            status: 'running',
            job: (stillState && stillState.job) || state.job || null,
            hint: `任务仍在运行（本次已等待 ${waitMs}ms）。可再次调用 multimodel_jobs action=wait 分段等待，或用 action=status 查看进度，或 action=result 获取当前状态。`,
          }
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
        }
        if (state.done) {
          const report = reportOf()
          const status = (state.job && state.job.status) || 'done'
          if (!report) {
            const res = { ok: false, done: true, jobId, status, job: state.job || null, report: null, error: 'result not available for this job' }
            return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: true }
          }
          const res = { ok: report.ok !== false, done: true, jobId, status, job: state.job || null, report }
          return {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
            isError: report.ok === false,
          }
        }
        const res = {
          ok: true,
          done: false,
          jobId,
          status: 'running',
          job: state.job,
          hint: '任务仍在运行，可使用 action=wait（分段等待）或 action=status 查询进度。',
        }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
      }
      return { content: [{ type: 'text', text: `unknown action: ${action}` }], isError: true }
    } catch (err) {
      return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
    }
  }
  if (name === 'deepseek_connectors') {
    try {
      const res = args.action === 'update'
        ? await updateConnectors({ packages: args.packages })
        : await checkConnectors()
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        structuredContent: res,
        isError: !res.ok,
      }
    } catch (err) {
      return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
    }
  }
  return { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true }
}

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
  const text = fs.readFileSync(PANEL_PATH, 'utf8')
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
// exits immediately) to exercise the worker-output parser against real noise fixtures.
export { parseWorkerJsonOutput }
