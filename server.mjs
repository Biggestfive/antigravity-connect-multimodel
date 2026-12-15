#!/usr/bin/env node
// neon-dsh MCP server — exposes the DeepSeek Harness worker bridge over stdio MCP,
// plus an MCP Apps UI (ui://neon-dsh/panel.html) for choosing route/model in Antigravity.
// Tools:
//   deepseek_models       — list selectable routes/models (enabledModelIds, context window, efforts, multiplier)
//   deepseek_quota        — show remaining quota for WorkBuddy / Trae / official API key / official account
//   deepseek_sync_routes  — sync WorkBuddy/Trae route overlays from DSH desktop cordis.patch.yml
//   deepseek_code         — dispatch one coding task to dsh-worker.ps1 with chosen route/model/efforts/context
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

const __dirname = path.dirname(fileURLToPath(import.meta.url))
function resolveEnvPath(val, fallback) {
  if (!val || typeof val !== 'string') return fallback
  const trimmed = val.trim()
  if (!trimmed || /\$\{[^}]+\}/.test(trimmed)) return fallback
  return trimmed
}

const WORKER_SCRIPT = resolveEnvPath(process.env.NEON_DSH_WORKER, path.join(__dirname, 'scripts', 'dsh-worker.ps1'))
const SYNC_SCRIPT = resolveEnvPath(process.env.NEON_DSH_SYNC_SCRIPT, path.join(__dirname, 'scripts', 'sync-routes.ps1'))
const ROUTES_DIR = resolveEnvPath(process.env.NEON_DSH_ROUTES, path.join(__dirname, 'routes'))
const DATA_DIR = resolveEnvPath(process.env.NEON_DSH_DATA_DIR, path.join(os.homedir(), '.neon-dsh-data'))
const DESKTOP_HOME = resolveEnvPath(process.env.NEON_DSH_DESKTOP_HOME, path.join(os.homedir(), '.dsh'))
const DSH_ROOT = resolveEnvPath(process.env.NEON_DSH_ROOT, path.join(os.homedir(), 'deepseek-harness'))
const WEB_BASE = resolveEnvPath(process.env.NEON_DSH_WEB_URL, 'http://127.0.0.1:65031')
const POWER_SHELL = 'powershell.exe'

const PROTOCOL_VERSION = '2025-06-18'
const PANEL_PATH = resolveEnvPath(process.env.NEON_DSH_PANEL_HTML, path.join(__dirname, 'resources', 'panel.html'))
const UI_RESOURCE_URI = 'ui://antigravity-connect-multimodel/panel.html'
const RESOURCE_MIME = 'text/html;profile=mcp-app'
const SERVER_INFO = { name: 'antigravity-connect-multimodel', version: '1.5.0' }
const STATE_FILE = path.join(DATA_DIR, 'panel-state.json')
const CHANNELS_FILE = path.join(ROUTES_DIR, 'channels.json')
const MAX_HISTORY = 30
const CONNECTORS_DIR_ENV = resolveEnvPath(process.env.NEON_DSH_CONNECTORS_DIR, '')
const DESKTOP_PROFILE_DIR = path.join(DESKTOP_HOME, 'profiles', 'desktop')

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

function ensureDataDir() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }) } catch {}
}

function readPanelState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
      return {
        prefs: parsed && typeof parsed.prefs === 'object' && parsed.prefs ? parsed.prefs : {},
        history: Array.isArray(parsed && parsed.history) ? parsed.history.slice(0, MAX_HISTORY) : [],
      }
    }
  } catch {}
  return { prefs: {}, history: [] }
}

function writePanelState(state) {
  ensureDataDir()
  const safe = {
    prefs: state && typeof state.prefs === 'object' && state.prefs ? state.prefs : {},
    history: Array.isArray(state && state.history) ? state.history.slice(0, MAX_HISTORY) : [],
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
function parseRoute(file, route) {
  const text = fs.readFileSync(file, 'utf8')
  const yaml = loadYaml()
  if (yaml) {
    try {
      const doc = yaml.parse(text)
      const entries = Array.isArray(doc) ? doc : []
      const entry = entries.find((e) => e && typeof e.id === 'string' && e.id.startsWith('dsh-connect'))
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
          let contextOptions = []
          if (route === 'trae') {
            const set = []
            if (native) set.push(native)
            if (max !== null && max >= 500000 && (native === null || 500000 > native)) set.push(500000)
            if (max !== null) set.push(max)
            contextOptions = [...new Set(set)].sort((a, b) => a - b)
          } else if (native) {
            const set = [64000, 128000, 256000, 512000, 960000, 1000000].filter((c) => c < native)
            set.push(native)
            contextOptions = [...new Set(set)].sort((a, b) => a - b)
          }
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

function listRoutes() {
  const out = []
  if (!fs.existsSync(ROUTES_DIR)) return out
  const { byRoute } = loadChannelRegistry()
  for (const name of fs.readdirSync(ROUTES_DIR)) {
    if (!name.toLowerCase().endsWith('.yml')) continue
    const route = name.slice(0, -4).toLowerCase()
    const file = path.join(ROUTES_DIR, name)
    const meta = byRoute.get(route) || {}
    let models = []
    let regionName = null
    let metadataDegraded = false
    if (Array.isArray(meta.defaultModels) && meta.defaultModels.length) {
      const efforts = Array.isArray(meta.defaultEfforts) ? meta.defaultEfforts : []
      models = meta.defaultModels.map((item) => {
        if (typeof item === 'string') {
          return {
            id: item, name: item, multiplier: null, free: false, contextWindow: null, maxContextWindow: null,
            contextOptions: [], currentBudget: null, supportedEfforts: efforts, defaultEffort: null, currentEffort: null,
          }
        }
        const id = String(item.id || '')
        const mult = typeof item.multiplier === 'number' ? item.multiplier : null
        return {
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
        }
      }).filter((m) => m.id)
    } else {
      try {
        const parsed = parseRoute(file, route)
        models = parsed.models
        regionName = parsed.regionName
        metadataDegraded = !!parsed.metadataDegraded
      } catch { models = [] }
    }
    let note = meta.note || (meta.kind === 'official' ? '官方付费通道（非明确要求不默认使用）。' : `${meta.displayName || route} 通道。`)
    if (metadataDegraded) note += '（未找到 yaml 解析包，模型元数据已降级）'
    const supportsContextOverride = meta.supportsContextOverride !== undefined ? !!meta.supportsContextOverride : meta.kind === 'connector'
    const supportsModelManager = meta.supportsModelManager !== undefined ? !!meta.supportsModelManager : meta.kind === 'connector'
    out.push({
      route,
      displayName: meta.displayName || route,
      kind: meta.kind || 'custom',
      priority: typeof meta.priority === 'number' ? meta.priority : 50,
      autoEligible: meta.autoEligible !== undefined ? !!meta.autoEligible : meta.kind !== 'official',
      supportsContextOverride,
      supportsModelManager,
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
  const file = path.join(DESKTOP_HOME, '.credentials.yaml')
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

async function quotaWorkbuddy() {
  const file = path.join(DESKTOP_HOME, '.workbuddy-pool.cn.json')
  if (!fs.existsSync(file)) return { ok: false, error: '未找到 WorkBuddy 池文件' }
  const j = JSON.parse(fs.readFileSync(file, 'utf8'))
  const credits = j.credits || {}
  const accounts = Object.entries(credits).map(([id, v]) => ({
    accountId: id,
    total: v.credits && typeof v.credits.total === 'number' ? v.credits.total : null,
    atMs: v.atMs || null,
    expiringSoon: v.credits ? v.credits.expiringSoon : null,
    nearestExpiryMs: v.credits ? v.credits.nearestExpiryMs : null,
    packages: ((v.credits && v.credits.packages) || []).map((p) => ({
      name: p.packageName, remain: p.remain, size: p.size, monthly: !!p.monthly,
      expiresAtMs: p.expiresAtMs || null, refreshAtMs: p.refreshAtMs || null,
    })),
  }))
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
  const poolList = (live && live.length) ? live : accounts
  const totalCredits = poolList.reduce((sum, a) => sum + (typeof a.total === 'number' ? a.total : 0), 0)
  return { ok: true, accountCount: poolList.length, totalCredits, accounts, rotation: j.rotation || null, live, liveSource }
}

async function quotaTrae() {
  const file = path.join(DESKTOP_HOME, '.trae-auth.cn.json')
  if (!fs.existsSync(file)) return { ok: false, error: '未找到 Trae 凭据' }
  const j = JSON.parse(fs.readFileSync(file, 'utf8'))
  const creds = (Array.isArray(j.credentials) ? j.credentials : []).filter((c) => c && c.accessToken)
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
  return {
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

async function quotaQwenwork() {
  try {
    const qwCore = getQwenworkCore()
    if (!fs.existsSync(qwCore)) return { ok: false, error: '未安装 dsh-qwenwork-connect' }
    const cred = readCredentialFile()
    const candidates = [
      { siteId: 'cn', endpoint: 'https://gateway.qwenwork.cn', payload: cred && cred.records && cred.records['llm-qwenwork/cn'] && cred.records['llm-qwenwork/cn'].payload },
      { siteId: 'intl', endpoint: 'https://gateway.qwenwork.ai', payload: cred && cred.records && cred.records['llm-qwenwork/intl'] && cred.records['llm-qwenwork/intl'].payload },
    ].filter((x) => x.payload && x.payload.token)
    if (!candidates.length) return { ok: false, error: '未登录千问办公' }
    const mod = await import(pathToFileURL(qwCore).href)
    if (typeof mod.fetchAccountOverview !== 'function') return { ok: false, error: 'fetchAccountOverview 不可用' }

    const sites = await Promise.all(candidates.map(async ({ siteId, endpoint, payload }) => {
      try {
        const ov = await withTimeout(
          (signal) => mod.fetchAccountOverview({ siteId, endpoint, token: payload.token, signal }),
          8000,
        )
        return {
          ok: true,
          siteId,
          accountName: (ov && ov.user && (ov.user.name || ov.user.username)) || null,
          plan: (ov && ov.plan && ov.plan.name) || null,
          nextDueDate: (ov && ov.plan && ov.plan.nextDueDate) || null,
          remaining: ov && ov.quota ? ov.quota.remaining : null,
          wallets: (ov && ov.wallets) || null,
        }
      } catch (err) {
        return { ok: false, siteId, error: String(err && err.message || err) }
      }
    }))
    const okSites = sites.filter((s) => s.ok)
    if (!okSites.length) return { ok: false, sites, error: sites[0].error || '千问办公查询失败' }
    const first = okSites[0]
    const totalRemaining = okSites.reduce((s, x) => s + (typeof x.remaining === 'number' ? x.remaining : 0), 0)
    return {
      ok: true,
      siteCount: sites.length,
      siteId: first.siteId,
      accountName: first.accountName,
      plan: first.plan,
      nextDueDate: first.nextDueDate,
      remaining: totalRemaining,
      wallets: first.wallets,
      sites,
    }
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) }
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
  const seen = new Set()
  const pkgs = []
  for (const ch of list) {
    if (ch.kind !== 'connector' || !ch.pluginPackage) continue
    if (seen.has(ch.pluginPackage)) continue
    seen.add(ch.pluginPackage)
    pkgs.push({ route: ch.route, displayName: ch.displayName || ch.route, packageName: ch.pluginPackage })
  }
  const results = await Promise.all(pkgs.map(async (item) => {
    const dir = resolveConnectorPkgDir(item.packageName)
    let installed = false
    let currentVersion = null
    let location = 'missing'
    const pkgJson = path.join(dir, 'package.json')
    if (fs.existsSync(pkgJson)) {
      installed = true
      location = dir.startsWith(__dirname) ? 'plugin' : 'desktop'
      try { currentVersion = JSON.parse(fs.readFileSync(pkgJson, 'utf8')).version || null } catch {}
    }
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
    return { ...item, installed, location, currentVersion, latestVersion, hasUpdate, checkError }
  }))
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    updatesAvailable: results.filter((r) => r.hasUpdate).length,
    connectors: results,
  }
}

async function updateConnectors({ packages } = {}) {
  const status = await checkConnectors()
  let targets = Array.isArray(packages) && packages.length
    ? status.connectors.filter((c) => packages.includes(c.packageName) || packages.includes(c.route))
    : status.connectors.filter((c) => c.hasUpdate)

  if (!targets.length) {
    return { ok: true, updated: [], message: '所有连接器均已是最新版本', status }
  }

  const byDir = new Map()
  for (const t of targets) {
    const workDir = t.location === 'plugin' ? __dirname : DESKTOP_PROFILE_DIR
    if (!byDir.has(workDir)) byDir.set(workDir, [])
    byDir.get(workDir).push(t.packageName)
  }

  const logs = []
  for (const [workDir, pkgNames] of byDir.entries()) {
    const usePnpm = workDir === DESKTOP_PROFILE_DIR && fs.existsSync(path.join(workDir, 'pnpm-lock.yaml'))
    const specs = pkgNames.map((p) => `${p}@latest`)
    const cmdLine = usePnpm ? `pnpm add ${specs.join(' ')}` : `npm install --no-audit --no-fund ${specs.join(' ')}`
    const res = await new Promise((resolve) => {
      const child = spawn(POWER_SHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `Set-Location -LiteralPath '${workDir.replace(/'/g, "''")}'; ${cmdLine}`], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      const timer = setTimeout(() => { killProcessTree(child); resolve({ ok: false, error: 'update timed out (120s)' }) }, 120000)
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
      return { ok: false, error: `更新失败 (${cmdLine}): ${res.stderrTail || res.error || 'exit ' + res.exitCode}`, logs }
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
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SYNC_SCRIPT, '-DesktopHome', DESKTOP_HOME, '-RoutesDir', ROUTES_DIR]
    if (discover) args.push('-Discover')
    if (dryRun) args.push('-DryRun')
    const child = spawn(POWER_SHELL, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NEON_DSH_DESKTOP_HOME: DESKTOP_HOME, NEON_DSH_ROUTES: ROUTES_DIR },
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

function getRouteCatalog(route) {
  const { key, meta, pluginId } = resolveConnectorMeta(route)
  if (meta && meta.supportsModelManager === false) {
    throw new Error(`Model catalog management is not supported for route '${key}'`)
  }
  const yaml = loadYaml()
  if (!yaml) throw new Error('yaml package not found')
  const file = path.join(ROUTES_DIR, `${key}.yml`)
  if (!fs.existsSync(file)) throw new Error(`route file not found: ${file}`)
  const doc = yaml.parse(fs.readFileSync(file, 'utf8'))
  const entry = (Array.isArray(doc) ? doc : []).find((e) => e && (e.id === pluginId || (typeof e.id === 'string' && e.id.startsWith('dsh-connect'))))
  const regions = (entry && entry.config && entry.config.regions) || {}
  const regionName = regions.cn ? 'cn' : Object.keys(regions)[0]
  const region = regionName ? regions[regionName] : null
  if (!region) throw new Error(`region not found in ${key}.yml`)
  const enabledSet = new Set(Array.isArray(region.enabledModelIds) ? region.enabledModelIds : [])
  const catalogList = Array.isArray(region.lastCatalog) ? region.lastCatalog : []
  const seen = new Set()
  const models = catalogList.map((m) => {
    seen.add(m.id)
    const reasoning = m.reasoning || {}
    const supported = Array.isArray(reasoning.supportedEfforts)
      ? reasoning.supportedEfforts
      : Array.isArray(reasoning.supported) ? reasoning.supported : []
    const multiplier = typeof m.creditMultiplier === 'number' ? m.creditMultiplier : null
    return {
      id: m.id,
      name: m.name || m.id,
      enabled: enabledSet.has(m.id),
      multiplier,
      free: multiplier === 0,
      contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : null,
      maxContextWindow: typeof m.maxContextWindow === 'number' ? m.maxContextWindow : null,
      supportedEfforts: supported,
    }
  })
  // Include any enabled IDs not present in lastCatalog
  for (const id of enabledSet) {
    if (!seen.has(id)) {
      models.unshift({ id, name: id, enabled: true, multiplier: null, free: false, contextWindow: null, maxContextWindow: null, supportedEfforts: [] })
    }
  }
  return { ok: true, route, region: regionName, enabledModelIds: [...enabledSet], totalCatalog: models.length, models }
}

function setRouteEnabledModels(route, enabledModelIds) {
  const { key, meta, pluginId } = resolveConnectorMeta(route)
  if (meta && meta.supportsModelManager === false) {
    throw new Error(`Model catalog management is not supported for route '${key}'`)
  }
  if (!Array.isArray(enabledModelIds) || !enabledModelIds.length) {
    throw new Error('enabledModelIds must be a non-empty array of model IDs')
  }
  const cleanIds = [...new Set(enabledModelIds.map((x) => String(x || '').trim()).filter(Boolean))]
  if (!cleanIds.length) throw new Error('enabledModelIds cannot be empty')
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
  const entry = doc.contents && Array.isArray(doc.contents.items)
    ? doc.contents.items.find((it) => it && typeof it.get === 'function' && (it.get('id') === pluginId || String(it.get('id') || '').startsWith('dsh-connect')))
    : null
  if (!entry) throw new Error(`entry ${pluginId} not found in ${key}.yml`)
  const cfg = entry.get('config')
  const regions = cfg && cfg.get('regions', true)
  const region = (regions && regions.get && regions.get('cn')) || (regions && regions.items && regions.items[0] && regions.items[0].value)
  if (!region) throw new Error(`region not found in ${pluginId}`)
  region.set('enabledModelIds', doc.createNode(cleanIds))
  fs.writeFileSync(file, doc.toString(), 'utf8')
  return { ok: true, route: key, enabledModelIds: cleanIds, routes: listRoutes(), catalog: getRouteCatalog(key) }
}

// ---------- per-dispatch overlay (context window) ----------

function buildBudgetOverlay(route, model, contextWindow) {
  const { key, pluginId } = resolveConnectorMeta(route)
  const yaml = loadYaml()
  if (!yaml) throw new Error('yaml package not found (set NEON_DSH_YAML to its package.json)')
  const file = path.join(ROUTES_DIR, `${key}.yml`)
  if (!fs.existsSync(file)) throw new Error(`route file not found: ${file}`)
  const doc = yaml.parseDocument(fs.readFileSync(file, 'utf8'))
  let entry = null
  if (doc.contents && Array.isArray(doc.contents.items)) {
    entry = doc.contents.items.find((it) => it && typeof it.get === 'function' && (it.get('id') === pluginId || String(it.get('id') || '').startsWith('dsh-connect')))
  }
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

function runWorker({ task, taskFile, workDir, sessionId, route, model, thinkingEffort, contextWindow, dryRun, noContract, timeoutMs }) {
  return new Promise((resolve) => {
    const clampedTimeout = Math.min(7200000, Math.max(10000, Number(timeoutMs) || 600000))
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WORKER_SCRIPT, '-WorkDir', workDir]
    let tmpTaskFile = null
    let tmpOverlayFile = null
    if (taskFile) {
      args.push('-TaskFile', taskFile)
    } else if (task) {
      tmpTaskFile = path.join(os.tmpdir(), `neon-dsh-task-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.md`)
      fs.writeFileSync(tmpTaskFile, task, 'utf8')
      args.push('-TaskFile', tmpTaskFile)
    }
    const cleanup = () => {
      if (tmpTaskFile) { try { fs.unlinkSync(tmpTaskFile) } catch {} }
      if (tmpOverlayFile) { try { fs.unlinkSync(tmpOverlayFile) } catch {} }
    }
    if (sessionId) args.push('-SessionId', sessionId)
    if (route) args.push('-Route', route)
    if (model) args.push('-Model', model)
    if (thinkingEffort) args.push('-ThinkingEffort', thinkingEffort)
    if (noContract) args.push('-NoContract')
    if (dryRun) args.push('-DryRun')

    if (typeof contextWindow === 'number' && contextWindow > 0) {
      if (!model) {
        cleanup()
        resolve({ ok: false, error: 'contextWindow requires model' })
        return
      }
      const { meta } = resolveConnectorMeta(route)
      if (!route || route === 'auto' || (meta && meta.supportsContextOverride === false)) {
        cleanup()
        resolve({ ok: false, error: `contextWindow override is not supported for route '${route || 'auto'}'` })
        return
      }
      try {
        const text = buildBudgetOverlay(route, model, contextWindow)
        tmpOverlayFile = path.join(os.tmpdir(), `neon-dsh-overlay-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.yml`)
        fs.writeFileSync(tmpOverlayFile, text, 'utf8')
        args.push('-OverlayFile', tmpOverlayFile)
      } catch (err) {
        cleanup()
        resolve({ ok: false, error: String(err && err.message || err) })
        return
      }
    }

    const child = spawn(POWER_SHELL, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NEON_DSH_ROUTES: ROUTES_DIR,
        NEON_DSH_DATA_DIR: DATA_DIR,
        NEON_DSH_DESKTOP_HOME: DESKTOP_HOME,
        NEON_DSH_ROOT: DSH_ROOT,
      },
    })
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
      let parsed = null
      const trimmed = stdout.trim()
      if (trimmed) {
        try {
          parsed = JSON.parse(trimmed)
        } catch {
          const start = trimmed.lastIndexOf('\n{')
          const idx = start >= 0 ? start + 1 : trimmed.indexOf('{')
          if (idx >= 0) {
            try { parsed = JSON.parse(trimmed.slice(idx)) } catch { parsed = null }
          }
        }
      }
      if (parsed && typeof parsed === 'object') {
        resolve({ ...parsed, killed, exitCode: parsed.exitCode ?? code })
      } else {
        resolve({
          ok: false,
          exitCode: code,
          killed,
          error: killed ? 'worker timed out' : 'worker produced no JSON output',
          rawStdout: trimmed.slice(0, 2000),
          stderrTail: stderr.slice(-2000),
        })
      }
    })
  })
}

// ---------- parallel multi-route / multi-model subagents ----------

function extractGitPath(statusLine) {
  if (!statusLine || typeof statusLine !== 'string') return ''
  const s = statusLine.length >= 4 ? statusLine.slice(3).trim() : statusLine.trim()
  const arrow = s.lastIndexOf(' -> ')
  return (arrow >= 0 ? s.slice(arrow + 4).trim() : s).replace(/^"|"$/g, '')
}

async function runParallelTasks({ tasks, defaultWorkDir, maxConcurrency }) {
  const startedAt = Date.now()
  const limit = Math.max(1, Math.min(8, Number(maxConcurrency) || 4))
  const results = new Array(tasks.length)
  let nextIdx = 0

  async function workerLoop() {
    while (true) {
      const idx = nextIdx++
      if (idx >= tasks.length) break
      const t = tasks[idx] || {}
      const id = t.id || `subagent-${idx + 1}`
      const role = t.role || id
      const workDir = t.workDir || defaultWorkDir
      if (!workDir) {
        results[idx] = { id, role, ok: false, error: 'workDir is required (either per-task or defaultWorkDir)' }
        continue
      }
      if (!t.task && !t.taskFile) {
        results[idx] = { id, role, ok: false, error: 'task or taskFile is required' }
        continue
      }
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
      }
      try {
        const report = await runWorker(input)
        recordDispatchHistory(input, report)
        results[idx] = { id, role, ...report }
      } catch (err) {
        results[idx] = { id, role, ok: false, error: String(err && err.message || err) }
      }
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => workerLoop())
  await Promise.all(workers)

  // Detect cross-subagent file conflicts
  const fileOwners = new Map()
  for (const r of results) {
    if (!r || !Array.isArray(r.changed)) continue
    for (const line of r.changed) {
      const p = extractGitPath(line)
      if (!p) continue
      if (!fileOwners.has(p)) fileOwners.set(p, [])
      fileOwners.get(p).push(`${r.id}(${r.route || 'auto'}/${r.model || 'default'})`)
    }
  }
  const conflicts = []
  for (const [file, owners] of fileOwners.entries()) {
    if (owners.length > 1) conflicts.push({ file, subagents: owners })
  }
  const succeeded = results.filter((r) => r && r.ok).length
  return {
    ok: succeeded === results.length,
    total: results.length,
    succeeded,
    failed: results.length - succeeded,
    totalDurationMs: Date.now() - startedAt,
    conflicts,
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
      'Inspect the full candidate model catalog (lastCatalog) for any connector route in routes/channels.json, or update enabledModelIds directly in routes/<route>.yml without opening the DSH desktop GUI.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'set'], description: 'list: show all catalog models & enabled flags; set: update enabledModelIds.' },
        route: { type: 'string', description: 'Target connector route id (from routes/channels.json).' },
        enabledModelIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Required when action=set. Full list of model IDs to enable for this route.',
        },
      },
      required: ['action', 'route'],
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
    description: 'App-only tool to read/write panel preferences and dispatch history.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'savePrefs', 'clearHistory'] },
        prefs: { type: 'object' },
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
      structuredContent: { routes: listRoutes(), prefill: prefills, prefs: saved.prefs, history: saved.history },
      isError: false,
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
    return {
      content: [{ type: 'text', text: JSON.stringify(quota, null, 2) }],
      structuredContent: quota,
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
    const saved = readPanelState()
    return { content: [{ type: 'text', text: JSON.stringify(saved) }], structuredContent: saved, isError: false }
  }
  if (name === 'deepseek_code') {
    if (!args.workDir) {
      return { content: [{ type: 'text', text: 'workDir is required' }], isError: true }
    }
    if (!args.task && !args.taskFile) {
      return { content: [{ type: 'text', text: 'Provide task or taskFile' }], isError: true }
    }
    const input = {
      task: args.task,
      taskFile: args.taskFile,
      workDir: args.workDir,
      sessionId: args.sessionId,
      route: args.route,
      model: args.model,
      thinkingEffort: args.thinkingEffort,
      contextWindow: typeof args.contextWindow === 'number' ? args.contextWindow : undefined,
      dryRun: args.dryRun,
      noContract: args.noContract,
      timeoutMs: args.timeoutMs,
    }
    const report = await runWorker(input)
    recordDispatchHistory(input, report)
    return {
      content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
      structuredContent: report,
      isError: report && report.ok === false,
    }
  }
  if (name === 'deepseek_parallel') {
    if (!Array.isArray(args.tasks) || !args.tasks.length) {
      return { content: [{ type: 'text', text: 'tasks must be a non-empty array' }], isError: true }
    }
    const summary = await runParallelTasks({
      tasks: args.tasks,
      defaultWorkDir: args.defaultWorkDir,
      maxConcurrency: args.maxConcurrency,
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
        ? setRouteEnabledModels(args.route, args.enabledModelIds)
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
