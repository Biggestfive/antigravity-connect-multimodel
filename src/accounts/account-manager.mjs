// Channel account manager - the backend of the `deepseek_accounts` MCP tool and of the
// app-only `neon_dsh_state` account actions.
//
// Five capabilities share one data source (whatever the connectors already keep on disk):
//
//   1. CREDENTIAL IMPORT. A WorkBuddy pool / full-record / vault merge and a Trae auth list are
//      written atomically (tmp + rename, timestamped backup) and never echo a token back; a
//      complete WorkBuddy record also keeps refreshToken / uid / nickname / expiresAtMs so a
//      re-login does not have to start over.
//   2. NATIVE SIGN-IN. WorkBuddy browser OAuth, the QwenWork PKCE device flow, the Trae
//      local-client sync and the QwenWork PAT hand-off to the connector CLI - all without the
//      DSH desktop.
//   3. ROTATION. Same-channel account rotation before a dispatch (a spent / expired account
//      would be picked again and fail identically) and after a 402 / 401 on the first attempt.
//   4. CHECK-IN. WorkBuddy / Trae / Doubao daily reward claiming plus the 6 h scheduler, which
//      honours the panel switch `prefs.autoCheckinEnabled` and NEON_DSH_AUTO_CHECKIN.
//   5. collectAccounts(). The cross-channel status rows the panel renders.
//
// Extracted verbatim from server.mjs (the 'channel accounts' .. 'automatic daily check-in'
// sections): behaviour, error messages and returned payloads are unchanged, and the extracted
// body keeps its original indentation. Server-scope helpers arrive through `deps` instead of
// being closed over:
//   DESKTOP_HOME, STANDALONE_DSH_HOME, effectiveDshHome, ensureEffectiveDshHome,
//   resolveConnectorPkgDir, getWorkbuddyBin, getDoubaoLibDir, describeRuntime,
//   killProcessTree, loadYaml, readPanelState, readCredentialFile,
//   workbuddyHomeList, workbuddyPoolAccountMap, workbuddyRegionKey,
//   quotaWorkbuddy, quotaTrae, quotaQwenwork, quotaDoubao, quotaApikey,
//   quotaCacheData, invalidateQuotaCache, doubaoRemainingAmount, apikeyCnyBalance,
//   saveQwenworkCredentialPayload
//
// `saveQwenworkCredentialPayload` stays in server.mjs on purpose: the accounts-auth probe
// (scripts/test-accounts-auth.mjs) extracts it from that file by signature and executes it in a
// sandbox, so it is injected here as a dependency. accountsOpenBrowser / ACCOUNTS_LOGIN_URLS
// never moved for the same reason.
//
// scheduleAutoCheckin() is called from the extracted body, i.e. while this module is evaluated -
// the same point in startup as the old inline call - so the first sweep keeps its 5 s delay and
// both timers stay unref'd.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  checkinDayBeijing,
  getCheckinStatus,
  normalizeQwenworkSiteId,
  normalizeTraeAccount,
  probeCheckinStatus,
  qwenworkAccountIdOf,
  qwenworkAccountKey,
  removeQwenworkAccount,
  removeTraeAccount,
  removeWorkbuddyAccount,
  qwenworkDevicePoll,
  qwenworkDeviceStart,
  readQwenworkPool,
  readWorkbuddyVaultAccounts,
  rotatePoolAccount,
  rotateQwenworkPoolAccount,
  runDoubaoCheckin,
  runTraeCheckin,
  runWorkbuddyCheckin,
  selectBestPoolAccount,
  traeSyncDesktop,
  upsertQwenworkPoolAccount,
  workbuddyOAuthPoll,
  workbuddyOAuthStart,
  writeWorkbuddyVaultEntry,
} from './connector-auth.mjs'
import {
  hardenFilePermissions,
  unprotectSecretFields,
} from './secret-store.mjs'
import { clearRouteCooldown } from '../routes/health-cooldown.mjs'
import { firstNumber } from '../quota/quota-service.mjs'

/**
 * Build the channel account surface used by deepseek_accounts / neon_dsh_state.
 *
 * @param {object} deps server-scope config, credential stores and helpers (listed above)
 */
export function createAccountManager(deps = {}) {
  const requiredDeps = [
    'DESKTOP_HOME',
    'STANDALONE_DSH_HOME',
    'effectiveDshHome',
    'ensureEffectiveDshHome',
    'resolveConnectorPkgDir',
    'getWorkbuddyBin',
    'getDoubaoLibDir',
    'describeRuntime',
    'killProcessTree',
    'loadYaml',
    'readPanelState',
    'readCredentialFile',
    'workbuddyHomeList',
    'workbuddyPoolAccountMap',
    'workbuddyRegionKey',
    'quotaWorkbuddy',
    'quotaTrae',
    'quotaQwenwork',
    'quotaDoubao',
    'quotaApikey',
    'quotaCacheData',
    'invalidateQuotaCache',
    'doubaoRemainingAmount',
    'apikeyCnyBalance',
    'saveQwenworkCredentialPayload',
  ]
  const missing = requiredDeps.filter((key) => deps[key] === undefined)
  if (missing.length) {
    throw new TypeError(`createAccountManager() is missing dependency: ${missing.join(', ')}`)
  }
  const {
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
    routesDir,
  } = deps

  // ---------- channel accounts ----------

  /** Single-line error string for structured warnings (never a token). */
  function messageOf(error) {
    return String((error && error.message) || error || 'unknown error')
  }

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
    } catch (error) {
      // A missing file is expected (first run); any other read failure must be visible.
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null
      console.warn(`[account-manager] 读取 ${file} 失败: ${String(error && error.message || error)}`)
    }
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
    hardenFilePermissions(tmp)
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
    invalidateQuotaCache()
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
          try {
            parsed = JSON.parse(t)
            break
          } catch (error) {
            // A non-JSON stdout line is normal (progress logs); a partial JSON line is not a
            // credential, so skip it with a structured warning instead of swallowing it bare.
            if (error && error instanceof SyntaxError && /^\{|\[/.test(t)) {
              console.warn(`[account-manager] 忽略无法解析的 CLI 输出行: ${messageOf(error)}`)
            }
          }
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
      invalidateQuotaCache()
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
      } catch (error) {
        // A missing credential file means "not signed in"; a corrupt one is warned about.
        if (!(error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))) {
          console.warn(`[account-manager] 解析 ${file} 失败: ${String(error && error.message || error)}`)
        }
      }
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
      try {
        if (fs.existsSync(candidate)) return candidate
      } catch (error) {
        if (!(error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))) {
          console.warn(`[account-manager] 检查 ${candidate} 失败: ${String(error && error.message || error)}`)
        }
      }
    }
    return path.join(effectiveDshHome(), name)
  }

  function readConnectorCredentialJson(file) {
    try {
      if (!fs.existsSync(file)) return null
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      // Transparently recover DPAPI-protected token fields. Historical plaintext rows pass
      // through unchanged, so a pool written by an older build stays readable.
      return unprotectSecretFields(parsed)
    } catch (error) {
      if (!(error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))) {
        console.warn(`[account-manager] 读取凭据文件 ${file} 失败: ${String(error && error.message || error)}`)
      }
      return null
    }
  }

  // Atomic write (tmp + rename) with a timestamped backup of the previous file.
  function writeConnectorCredentialJson(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    let backupFile = null
    if (fs.existsSync(file)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      backupFile = `${file}.bak-${stamp}`
      try {
        fs.copyFileSync(file, backupFile)
      } catch (error) {
        console.warn(`[account-manager] 备份 ${file} 失败: ${String(error && error.message || error)}`)
        backupFile = null
      }
    }
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    // Shared connector store (.workbuddy-pool.cn.json / .trae-auth.cn.json /
    // .workbuddy-accounts.json). The external dsh-connect-* connectors read these files directly
    // and cannot decrypt a dpapi:v1: envelope, so keep tokens in the upstream plaintext format.
    // Privacy is enforced by the owner-only ACL below, not by encrypting the field values.
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    hardenFilePermissions(tmp)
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
      try {
        if (fs.existsSync(candidate)) return candidate
      } catch (error) {
        if (!(error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))) {
          console.warn(`[account-manager] 检查 ${candidate} 失败: ${String(error && error.message || error)}`)
        }
      }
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
    invalidateQuotaCache()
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

  function requireConnectorRoute(route, allowed, fallback) {
    const key = String(route || fallback).trim().toLowerCase()
    if (key !== allowed) {
      throw new Error(`route 必须是 '${allowed}'（收到 '${route || ''}'）`)
    }
    return key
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
  //     import, so the pool / account files and the quota cache (invalidateQuotaCache) agree;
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
          invalidateQuotaCache()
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
        invalidateQuotaCache()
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
        invalidateQuotaCache()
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
      } catch (error) {
        // A missing vault directory simply means this home has no WorkBuddy accounts.
        if (!(error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))) {
          console.warn(`[account-manager] 读取 ${home} 的 vault 失败: ${String(error && error.message || error)}`)
        }
      }
      if (count > bestCount) {
        bestCount = count
        best = home
      }
    }
    return best
  }

  /**
   * One channel's per-account detail, with the fields the panel always reads present.
   *
   * The three claim functions (and Doubao's local-state answer) report slightly different shapes:
   * WorkBuddy / Trae return numeric counters and `rows`, Doubao answers `already: true` /
   * `status` with no rows at all. Normalising here keeps `runAllCheckins` a stable contract —
   * every `routes[i]` carries `route, ok, claimed, already, failed, durationMs, rows` plus
   * `lastError` / `error`, and every row carries `accountId, accountName, status, credit,
   * rewardAmount, error` — instead of leaking that difference to the panel.
   */
  function checkinRouteResult(route, res, durationMs) {
    const source = res && typeof res === 'object' && !Array.isArray(res) ? res : {}
    const rows = []
    for (const raw of Array.isArray(source.rows) ? source.rows : []) {
      if (!raw || typeof raw !== 'object') continue
      rows.push({
        ...raw,
        accountId: raw.accountId === undefined || raw.accountId === null || raw.accountId === '' ? null : String(raw.accountId),
        accountName: raw.accountName === undefined || raw.accountName === null || raw.accountName === '' ? null : String(raw.accountName),
        status: typeof raw.status === 'string' && raw.status !== '' ? raw.status : 'unknown',
        credit: typeof raw.credit === 'number' && Number.isFinite(raw.credit) ? raw.credit : null,
        rewardAmount: typeof raw.rewardAmount === 'number' && Number.isFinite(raw.rewardAmount)
          ? raw.rewardAmount
          : (typeof raw.credit === 'number' && Number.isFinite(raw.credit) ? raw.credit : null),
        error: typeof raw.error === 'string' && raw.error !== '' ? raw.error : null,
      })
    }
    // Doubao has a single browser session instead of an account list: synthesise its row so the
    // panel renders one line of detail instead of an empty table.
    if (!rows.length && route === 'doubao') {
      const status = typeof source.status === 'string' && source.status !== ''
        ? source.status
        : (source.done === true ? 'already' : 'pending')
      rows.push({
        accountId: null,
        accountName: '豆包（浏览器会话）',
        status,
        checkedIn: source.done === true,
        credit: null,
        rewardAmount: typeof source.rewardAmount === 'number' && Number.isFinite(source.rewardAmount) ? source.rewardAmount : null,
        error: typeof source.error === 'string' && source.error !== '' ? source.error : null,
      })
    }
    // Doubao reports `already: true` (a boolean) and only sometimes a numeric `failed`.
    const already = typeof source.already === 'boolean'
      ? (source.already ? 1 : 0)
      : (Number(source.already) || 0)
    const claimed = typeof source.claimed === 'boolean'
      ? (source.claimed ? 1 : 0)
      : (Number(source.claimed) || 0)
    const failed = typeof source.failed === 'boolean'
      ? (source.failed ? 1 : 0)
      : (Number(source.failed) || 0)
    const lastError = typeof source.lastError === 'string' && source.lastError !== ''
      ? source.lastError
      : (typeof source.error === 'string' && source.error !== '' ? source.error : null)
    return {
      ...source,
      route,
      ok: source.ok === true,
      claimed,
      already,
      failed,
      rows,
      durationMs,
      lastError,
      error: typeof source.error === 'string' && source.error !== '' ? source.error : null,
    }
  }

  /**
   * Run the daily check-in for the requested channels.
   *
   * Channels run SEQUENTIALLY: each performs at most a couple of upstream calls, and a slow or
   * hanging channel must not delay the ones behind a shared deadline. A channel that throws is
   * reported as a failed row instead of failing the whole sweep.
   *
   * @param {{ routes?: string[], force?: boolean, probe?: boolean }} [options]
   * @returns {Promise<{ ok: boolean, day: string, claimed: number, already: number,
   *   failed: number, routes: object[], checkinStatus: object, checkedAtMs: number }>}
   */
  async function runAllCheckins({ routes, force = false, probe = false } = {}) {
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
      results.push(checkinRouteResult(route, res, Date.now() - startedAtMs))
    }

    // A granted reward moves the account's balance: any cached quota is now a lie.
    if (claimed > 0) invalidateQuotaCache()
    // `probe: true` re-measures the day from the upstream status endpoints AFTER the sweep, so the
    // returned `checkinStatus` carries the per-account detail instead of a bare disk summary.
    let status
    try {
      status = probe === true
        ? await probeCheckinStatus({ dshHome, routes: wanted, doubaoLibDir: getDoubaoLibDir() })
        : getCheckinStatus({ dshHome })
    } catch {
      status = getCheckinStatus({ dshHome })
    }
    return {
      ok: failed === 0,
      day: status.day,
      claimed,
      already,
      failed,
      routes: results,
      checkinStatus: status.routes,
      checkedAtMs: status.checkedAtMs,
      ...status.probed === true ? { probed: true, probeRoutes: status.probeRoutes } : {},
    }
  }

  /**
   * Today's check-in report for the panel / MCP tools.
   *
   * `probe: false` (the default) keeps the original, network-free answer: whatever the connectors'
   * progress files say. `probe: true` asks each channel's own status endpoint (never its claim
   * endpoint), mirrors the confirmed accounts into those same files, and returns the merged
   * summary with `probed: true` plus per-account `rows` under `probeRoutes`.
   *
   * @param {{ routes?: string[], probe?: boolean }} [options]
   * @returns {Promise<object>}
   */
  async function getCheckinStatusReport({ routes, probe = false } = {}) {
    const dshHome = checkinHome()
    if (probe !== true) return getCheckinStatus({ dshHome })
    try {
      return await probeCheckinStatus({ dshHome, routes, doubaoLibDir: getDoubaoLibDir() })
    } catch (err) {
      // A probe failure must still answer: degrade to the (always available) disk summary.
      return {
        ...getCheckinStatus({ dshHome }),
        probed: true,
        probeRoutes: {},
        error: String((err && err.message) || err),
      }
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
    const quotaCache = quotaCacheData()
    const cached = quotaCache && quotaCache.workbuddy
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
    invalidateQuotaCache()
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
        invalidateQuotaCache()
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
      invalidateQuotaCache()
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
    invalidateQuotaCache()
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

  /** Structured, non-fatal warning for the background scheduler (never leaks a token). */
  function warnScheduler(code, message, error) {
    console.warn(`[account-manager] ${JSON.stringify({
      level: 'warn',
      code,
      message,
      ...(error === null || error === undefined ? {} : { error: messageOf(error) }),
      at: new Date().toISOString(),
    })}`)
  }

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
    } catch (error) {
      warnScheduler('CHECKIN_PANEL_STATE_UNREADABLE', '读取面板状态失败，自动签到按启用态继续', error)
    }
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
    } catch (error) {
      warnScheduler('CHECKIN_SCHEDULE_FAILED', '注册自动签到定时器失败', error)
    }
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

  /**
   * Remove ONE account from a multi-account channel.
   *
   * Dispatches to the low-level removers in connector-auth (which write the pool / credential
   * files atomically with hardened permissions and advance a rotation that pointed at the removed
   * account). A successful removal invalidates the quota cache so the next panel/quota read cannot
   * keep showing the removed account's cached balance.
   *
   * @param {{ route?: string, accountId?: string, userId?: string, siteId?: string }} [options]
   * @returns {Promise<{ ok: boolean, action: string, route: string|null,
   *   removed?: boolean, accountId?: string|null, userId?: string|null, siteId?: string|null,
   *   remainingCount?: number, rotatedTo?: string|null, error?: string }>}
   */
  async function removeAccount({ route, accountId, userId, siteId } = {}) {
    const key = String(route || '').trim().toLowerCase()
    const supported = ['workbuddy', 'trae', 'qwenwork']
    if (!supported.includes(key)) {
      return {
        ok: false,
        action: 'removeAccount',
        route: key || null,
        error: `route must be one of ${supported.join('/')}（收到 '${route || ''}'）`,
      }
    }
    const id = String(accountId || '').trim()
    const uid = String(userId || '').trim()
    const site = String(siteId || '').trim()
    try {
      let result
      if (key === 'workbuddy') {
        if (!id) return { ok: false, action: 'removeAccount', route: key, error: 'accountId is required（先用 deepseek_accounts action=list 查看 WorkBuddy 账号）' }
        result = removeWorkbuddyAccount({ dshHome: ensureEffectiveDshHome(), accountId: id })
      } else if (key === 'trae') {
        if (!uid && !id) return { ok: false, action: 'removeAccount', route: key, error: 'userId 或 accountId 至少提供一个（先用 deepseek_accounts action=list 查看 Trae 账号）' }
        result = removeTraeAccount({ dshHome: ensureEffectiveDshHome(), routesDir, userId: uid, accountId: id })
      } else {
        if (!id) return { ok: false, action: 'removeAccount', route: key, error: 'accountId is required（先用 deepseek_accounts action=list 查看千问办公账号）' }
        result = await removeQwenworkAccount({ dshHome: ensureEffectiveDshHome(), siteId: site, accountId: id })
      }
      const out = { action: 'removeAccount', route: key, ...result }
      if (result.ok) {
        clearRouteCooldown(key)
        invalidateQuotaCache()
      }
      return out
    } catch (err) {
      return { ok: false, action: 'removeAccount', route: key, error: String((err && err.message) || err) }
    }
  }

  // Everything server.mjs (and the app-only neon_dsh_state actions) reference, plus the helpers
  // the quota providers and the custom-provider store close over.
  return {
    maskSecret,
    scrubSecret,
    readEnvFileValue,
    upsertEnvFileVar,
    detectApiKey,
    saveApiKey,
    runNodeJsonCli,
    qwenworkLogin,
    launchLogin,
    CONNECTOR_CREDENTIAL_FILES,
    WORKBUDDY_ACCOUNTS_FILE,
    WORKBUDDY_ACCOUNT_FIELDS,
    connectorCredentialFile,
    readConnectorCredentialJson,
    writeConnectorCredentialJson,
    looksLikeWorkbuddyPool,
    workbuddyAccountCount,
    mergeWorkbuddyAccount,
    workbuddyAccountsFile,
    mergeWorkbuddyAccountRecord,
    traeCredentialList,
    normalizeTraeEntry,
    traeIdentityKey,
    mergeTraeEntry,
    dedupeTraeCredentials,
    mergeTraeCredential,
    saveConnectorCredential,
    requireConnectorRoute,
    archiveQwenworkActiveAccount,
    accountsOAuthStart,
    accountsOAuthPoll,
    accountsSyncDesktop,
    CHECKIN_ROUTES,
    CHECKIN_START_DELAY_MS,
    CHECKIN_SWEEP_INTERVAL_MS,
    autoCheckinDisabled,
    checkinRouteList,
    checkinHome,
    getCheckinStatusReport,
    runAllCheckins,
    poolRowUsable,
    measuredWorkbuddyTotals,
    workbuddyPoolCandidates,
    traePoolCandidates,
    poolCandidatesOf,
    readRotationAccountId,
    ensureHealthyPoolRotation,
    rotateSameRouteAccount,
    activeQwenworkAccounts,
    qwenworkAccountExpired,
    ensureHealthyQwenworkRotation,
    rotateSameRouteQwenworkAccount,
    switchQwenworkAccount,
    AUTO_CHECKIN_RUNNING,
    autoCheckinTick,
    scheduleAutoCheckin,
    collectAccounts,
    removeAccount,
  }
}
