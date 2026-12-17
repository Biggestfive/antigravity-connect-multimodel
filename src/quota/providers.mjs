// Quota query subsystem - WorkBuddy pool + credential vault, Trae, the official API key, the
// official account platform, Doubao and QwenWork PAT accounts.
//
// This is the `// ---------- quota ----------` block of server.mjs moved out verbatim: every
// implementation, error path and return shape is unchanged, so all consumers (deepseek_quota,
// the panel, route failover and per-dispatch quota sampling) keep behaving exactly as before.
// server.mjs now only wires the factory up:
//
//   const { quotaWorkbuddy, getQuota, invalidateQuotaCache } = createQuotaProviders({ ... })
//
// Server-scope helpers are injected through `deps` instead of being closed over:
//   DESKTOP_HOME / STANDALONE_DSH_HOME / WEB_BASE  paths and the desktop HTTP endpoint
//   QUOTA_WORKBUDDY_ACCOUNT_TIMEOUT_MS            per-account meter deadline (default 6000 ms)
//   connectorCredentialFile, readConnectorCredentialJson, workbuddyAccountsFile,
//   effectiveDshHome, loadYaml, getWorkbuddyBin, getDoubaoLibDir, getQwenworkCore,
//   killProcessTree, dedupeTraeCredentials, traeCredentialList
//
// The only mutable state kept here is the 15 s quota memo (QUOTA_CACHE); every writer that used
// to poke QUOTA_CACHE from server.mjs now calls invalidateQuotaCache() instead.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  QWENWORK_SITES,
  fetchWorkbuddyAccountCredits,
  normalizeQwenworkSiteId,
  normalizeWorkbuddyRegion,
  workbuddyVaultAccountId,
  qwenworkAccountIdOf,
  qwenworkAccountKey,
  qwenworkPoolAccountRow,
  readQwenworkPool,
  readWorkbuddyVaultAccounts,
  writeQwenworkPool,
  writeWorkbuddyVaultEntry,
} from '../accounts/connector-auth.mjs'
import { clearRouteCooldown } from '../routes/health-cooldown.mjs'
import { extractRouteQuotaNumber } from './quota-service.mjs'

/** How long a quota sweep stays memoized before the next caller re-probes upstream. */
const QUOTA_CACHE_TTL_MS = 15000

/**
 * Build the quota provider surface. `deps` carries the server-scope state this block used to
 * close over; nothing here reads the environment on its own.
 */
export function createQuotaProviders(deps = {}) {
  const requiredDeps = [
    'DESKTOP_HOME',
    'STANDALONE_DSH_HOME',
    'WEB_BASE',
    'connectorCredentialFile',
    'readConnectorCredentialJson',
    'workbuddyAccountsFile',
    'effectiveDshHome',
    'loadYaml',
    'getWorkbuddyBin',
    'getDoubaoLibDir',
    'getQwenworkCore',
    'killProcessTree',
    'dedupeTraeCredentials',
    'traeCredentialList',
  ]
  const missing = requiredDeps.filter((key) => deps[key] === undefined)
  if (missing.length) {
    throw new TypeError(`createQuotaProviders() is missing dependency: ${missing.join(', ')}`)
  }
  const {
    DESKTOP_HOME,
    STANDALONE_DSH_HOME,
    WEB_BASE,
    QUOTA_WORKBUDDY_ACCOUNT_TIMEOUT_MS = 6000,
    connectorCredentialFile,
    readConnectorCredentialJson,
    workbuddyAccountsFile,
    effectiveDshHome,
    loadYaml,
    getWorkbuddyBin,
    getDoubaoLibDir,
    getQwenworkCore,
    killProcessTree,
    dedupeTraeCredentials,
    traeCredentialList,
  } = deps

  // Memoized sweep result shared by every consumer (panel, tool calls, quota sampling).
  let QUOTA_CACHE = { at: 0, data: null }

  /** Drop the memo so the next getQuota() re-probes upstream (login, claim, rotation, ...). */
  function invalidateQuotaCache() {
    QUOTA_CACHE = { at: 0, data: null }
  }

  // Read-only view of the memo: server.mjs derives per-account credit totals from the last sweep,
  // which is a read of already-fetched data and must never trigger a new probe.
  function quotaCacheData() {
    return QUOTA_CACHE.data
  }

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
      } catch (err) {
        // The connector CLI is only a fallback data source; a spawn/parse failure
        // is non-fatal. Record it alongside the other quota probe errors so the
        // panel can explain why no live CLI answer was available.
        fetchErrors.push({ source: 'workbuddy-cli', error: String((err && err.message) || err) })
      }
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

  async function getQuota(force) {
    if (!force && QUOTA_CACHE.data && Date.now() - QUOTA_CACHE.at < QUOTA_CACHE_TTL_MS) return QUOTA_CACHE.data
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

  return {
    readCredentialFile,
    withTimeout,
    withDeadline,
    workbuddyHomeList,
    workbuddyIdentityKey,
    workbuddyRegionKey,
    workbuddyPoolAccountMap,
    workbuddyIdentityFields,
    workbuddyCachedPackages,
    quotaWorkbuddy,
    quotaTrae,
    quotaApikey,
    quotaAccount,
    quotaDoubao,
    qwenworkGateway,
    mergedQwenworkAccounts,
    qwenworkQuotaResult,
    quotaQwenwork,
    getQuota,
    doubaoRemainingAmount,
    apikeyCnyBalance,
    invalidateQuotaCache,
    quotaCacheData,
  }
}
