// Native connector sign-in helpers that work WITHOUT the DSH desktop app:
//   - WorkBuddy browser OAuth  (state -> user authorises in the browser -> token -> account profile)
//   - Trae local-client credential sync (AES-128-CBC decrypt of the app's storage.json)
//   - opening an OAuth / login page in the user's default browser
//
// Protocol constants, endpoint shapes and the Trae storage format are ported from the
// upstream connectors (dsh-connect-workbuddy `src/oauth.ts`, dsh-connect-trae
// `src/decrypt.ts` + `src/paths.ts`) so the standalone MCP server can offer the same
// flows. Zero dependencies: only node builtins plus the global fetch().

import { spawn } from 'node:child_process'
import { createDecipheriv, createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** CN billing base; matches the upstream `CN_BILLING_BASE`. */
export const CN_BILLING_BASE = 'https://www.codebuddy.cn'
/** Default international base (the desktop gateway); matches `GLOBAL_BILLING_BASE`. */
export const GLOBAL_BILLING_BASE = 'https://www.workbuddy.ai'
/** Upstream plugin API prefix shared by both regions. */
export const WORKBUDDY_API_PREFIX = '/v2/plugin'
/** A browser sign-in must be completed within this window (upstream: 600s). */
export const OAUTH_SESSION_TTL_MS = 600000
/** Key Trae keeps its auth blob under inside `<app>/User/globalStorage/storage.json`. */
export const TRAE_AUTH_STORAGE_KEY = 'iCubeAuthInfo://icube.cloudide'

/** In-process login sessions. Deliberately not persisted: a restart cancels a login. */
const OAUTH_SESSIONS = new Map()

const FETCH_TIMEOUT_MS = 30000
const DEFAULT_REGION = 'cn'

// ---------- small helpers ----------

function messageOf(error) {
  return String((error && error.message) || error || 'unknown error')
}

/** trim + strip trailing slashes; no scheme is ever invented. */
function normalizeBase(base) {
  return String(base || '').trim().replace(/\/+$/, '')
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function objectOrUndefined(value) {
  return isPlainObject(value) ? value : undefined
}

export function normalizeWorkbuddyRegion(region) {
  const value = String(region || '').trim().toLowerCase()
  if (!value) return DEFAULT_REGION
  if (value === 'cn' || value === 'china') return 'cn'
  if (value === 'global' || value === 'intl' || value === 'international') return 'global'
  return ''
}

/** The billing base a WorkBuddy login for `region` starts from. */
export function workbuddyBillingBase(region, explicitBase) {
  const normalized = normalizeWorkbuddyRegion(region)
  if (normalized === 'cn') return CN_BILLING_BASE
  const pinned = normalizeBase(explicitBase)
  return pinned || GLOBAL_BILLING_BASE
}

/** First non-empty string among `keys`, else ''. Numbers are stringified. */
function firstString(source, keys) {
  if (!isPlainObject(source)) return ''
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

/** First non-empty string among `keys`, else undefined. */
function optionalString(source, keys) {
  const value = firstString(source, keys)
  return value === '' ? undefined : value
}

/** The envelope's `data` object; a non-object `data` becomes an empty object. */
function envelopeData(document) {
  const data = isPlainObject(document) ? document.data : undefined
  return isPlainObject(data) ? data : {}
}

/** Parse a JSON body; undefined for non-JSON (the caller decides severity). */
async function readJson(response) {
  try {
    const text = await response.text()
    const parsed = JSON.parse(text)
    if (isPlainObject(parsed)) return parsed
  } catch {}
  return undefined
}

function timeoutSignal(ms = FETCH_TIMEOUT_MS) {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(ms)
    }
  } catch {}
  return undefined
}

function resolveFetch(fetchImpl) {
  if (typeof fetchImpl === 'function') return fetchImpl
  if (typeof fetch === 'function') return fetch
  return null
}

/**
 * Absolute-or-relative timestamp into epoch ms.
 * Numbers below 1e12 are treated as epoch seconds (the upstream wire sends seconds).
 */
export function timeToMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? Math.round(value) : Math.round(value * 1000)
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value)
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric > 1e12 ? Math.round(numeric) : Math.round(numeric * 1000)
    }
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/** Absolute expiry (`expiresAt`) or relative lifetime (`expiresIn`, seconds). */
function expiryMs(source, absoluteKeys, relativeKeys) {
  for (const key of absoluteKeys) {
    const value = timeToMs(isPlainObject(source) ? source[key] : undefined)
    if (value !== undefined) return value
  }
  for (const key of relativeKeys) {
    const seconds = Number(isPlainObject(source) ? source[key] : NaN)
    if (Number.isFinite(seconds) && seconds > 0) return Date.now() + Math.round(seconds * 1000)
  }
  return undefined
}

/** Masked preview of a secret; the raw token is never returned by a tool call. */
export function maskSecret(secret) {
  const value = typeof secret === 'string' ? secret : String(secret || '')
  if (!value) return ''
  if (value.length <= 12) return `${value.slice(0, 2)}***`
  return `${value.slice(0, 6)}***${value.slice(-4)}`
}

// ---------- opening a URL in the default browser ----------

/**
 * Wrap `value` as a PowerShell single-quoted literal.
 *
 * The content is what has to be escaped, not the shell: PowerShell ends the string at `'`,
 * so every embedded quote is doubled. Without this a URL that happens to contain an
 * apostrophe would break out of the literal (and could inject a pipeline).
 */
function powershellLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * The launchers to try for one platform, in preference order.
 *
 * Windows MUST NOT go through `cmd /c start`: `cmd.exe` re-parses its command line, so the
 * `&` separators of an OAuth callback URL (`.../login?state=abc&platform=workbuddy`) split
 * it into two commands and the browser opens a truncated URL (or nothing at all).
 *
 * `powershell.exe Start-Process` is tried FIRST because it reaches ShellExecuteEx directly
 * and is the most reliable path on Windows 10/11: `rundll32 url.dll,FileProtocolHandler`
 * can exit immediately without opening anything when the default-browser association is
 * unusual or the session is a restricted/remote desktop — a silent no-op the caller cannot
 * detect, unlike a missing binary. rundll32 is kept as the second candidate (it needs no
 * PowerShell runtime) and `explorer.exe <url>` as the last resort, since explorer may hand
 * the URL to the shell even when both of the others are unavailable.
 */
function launcherPlan(href, platform) {
  if (platform === 'win32') {
    return [
      {
        // ShellExecuteEx through PowerShell. The URL is embedded as a PowerShell *literal*
        // because `-Command` receives the remaining argv joined into one line and re-parses
        // it — passing the URL as a bare token makes PowerShell reject the `&`
        // ("The ampersand (&) character is not allowed") instead of opening the page.
        command: 'powershell.exe',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-Command',
          `Start-Process -FilePath ${powershellLiteral(href)}`,
        ],
      },
      // ShellExecute directly: no cmd.exe, no quoting rules, `&` stays literal.
      { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', href] },
      // Last resort: explorer hands the URL to the registered protocol handler.
      { command: 'explorer.exe', args: [href] },
    ]
  }
  if (platform === 'darwin') return [{ command: 'open', args: [href] }]
  return [{ command: 'xdg-open', args: [href] }]
}

/**
 * Open `url` in the user's default browser, detached and without blocking.
 *
 * Only `http:` / `https:` may be opened: the URL usually comes from an MCP tool
 * argument, so anything else (`file:`, `javascript:`, a bare shell fragment) is
 * rejected before a process is spawned. A failure to spawn every launcher is reported as
 * `{ ok: false }` rather than thrown so the caller can still hand the user the
 * URL to open manually. A launcher that fails synchronously (missing binary,
 * EINVAL) falls through to the next candidate.
 *
 * The child is spawned with `windowsHide` deliberately left unset: on some Windows builds
 * it also hides the GUI window the helper process spawns, i.e. the browser never becomes
 * visible and the sign-in looks like it silently did nothing.
 *
 * @param {string} url
 * @param {{ spawnImpl?: Function, platform?: NodeJS.Platform }} [options]
 * @returns {{ ok: boolean, url: string, launcher: string|null, error?: string }}
 */
export function openExternalUrl(url, { spawnImpl, platform = process.platform } = {}) {
  const raw = String(url || '').trim()
  if (!raw) throw new Error('url is required')
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`不是合法的 URL: ${raw}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`只允许打开 http/https 链接（收到 ${parsed.protocol}）`)
  }

  const href = parsed.href
  const plan = launcherPlan(href, platform)
  const run = typeof spawnImpl === 'function' ? spawnImpl : spawn

  let launcher = null
  let lastError
  for (const candidate of plan) {
    launcher = candidate.command
    try {
      const child = run(candidate.command, candidate.args, { detached: true, stdio: 'ignore' })
      // `unref` keeps the parent free to exit while the launcher keeps running, and the
      // `error` listener stops a missing launcher from crashing the server with ENOENT.
      if (child && typeof child.unref === 'function') child.unref()
      if (child && typeof child.on === 'function') child.on('error', () => {})
      return { ok: true, url: href, launcher: candidate.command }
    } catch (error) {
      lastError = error
    }
  }

  return {
    ok: false,
    url: href,
    launcher,
    error: messageOf(lastError || 'no browser launcher available for this platform'),
  }
}

// ---------- WorkBuddy browser OAuth ----------

/** Drop expired sessions so a long-lived server does not grow the map. */
function pruneSessions() {
  const now = Date.now()
  for (const [loginId, session] of OAUTH_SESSIONS) {
    if (session.expiresAtMs + OAUTH_SESSION_TTL_MS < now) OAUTH_SESSIONS.delete(loginId)
  }
}

/**
 * Decode an access token's unsigned JWT payload to recover identity when the profile
 * endpoint answers empty. This is NOT authentication — the token was already accepted
 * by the token endpoint and every byte here is attacker-controlled; claims are only
 * ever used as display metadata and as a stable account-id seed.
 */
export function jwtIdentityOf(token) {
  const empty = { sub: '', nickname: '', uin: '', preferredUsername: '', expiresAtMs: undefined }
  if (typeof token !== 'string') return empty
  const parts = token.split('.')
  if (parts.length < 2) return empty
  let payload
  try {
    const decoded = Buffer.from(parts[1] || '', 'base64url').toString('utf8')
    payload = JSON.parse(decoded)
  } catch {
    return empty
  }
  if (!isPlainObject(payload)) return empty
  return {
    sub: firstString(payload, ['sub', 'Sub']),
    nickname: firstString(payload, ['nickname', 'NickName']),
    uin: firstString(payload, ['uin', 'Uin']),
    preferredUsername: firstString(payload, ['preferred_username', 'preferredUsername', 'PreferredUsername']),
    expiresAtMs: timeToMs(payload.exp),
  }
}

function hasIdentity(profile) {
  return firstString(profile, ['uid', 'Uid', 'userId', 'UserID']) !== ''
}

/** Stable local account id, derived from the identity the upstream returned. */
function workbuddyAccountId(uid, region) {
  return 'wb_' + createHash('sha256').update(`${region}\0${uid}`).digest('hex').slice(0, 24)
}

/**
 * Fetch the account profile and assemble the full credential record.
 *
 * The upstream's `/login/account` endpoint answers `code 12151` ("not choose login
 * account") with an empty `data` envelope for every credential, so `/account` is tried
 * first on the same host, the legacy endpoint is kept as a fallback, and the JWT
 * claims are the last resort for the uid.
 */
async function collectAccount({ base, region }, accessToken, tokenData, doFetch) {
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }
  const domain = firstString(tokenData, ['domain', 'Domain'])
  if (domain !== '') headers['X-Domain'] = domain

  let profile = {}
  for (const profilePath of [`${WORKBUDDY_API_PREFIX}/account`, `${WORKBUDDY_API_PREFIX}/login/account`]) {
    try {
      const response = await doFetch(`${base}${profilePath}`, {
        method: 'GET',
        headers,
        signal: timeoutSignal(),
      })
      const document = await readJson(response)
      if (document === undefined) continue
      const candidate = envelopeData(document)
      if (!hasIdentity(candidate)) continue
      profile = candidate
      break
    } catch {}
  }

  const jwt = jwtIdentityOf(accessToken)
  const uid = firstString(profile, ['uid', 'Uid', 'userId', 'UserID']) || jwt.sub
  if (uid === '') {
    throw new Error('无法识别这个账号：上游没有返回账号资料，登录令牌里也没有可用的身份信息。请稍后重新登录；如果一直这样，说明这种登录方式不再提供身份信息。')
  }
  const nickname = optionalString(profile, ['nickname', 'NickName', 'ScreenName'])
    ?? optionalString(jwt, ['nickname'])
    ?? optionalString(jwt, ['preferredUsername'])
  const uin = optionalString(profile, ['uin', 'Uin']) ?? optionalString(jwt, ['uin'])
  const enterpriseId = optionalString(profile, ['enterpriseId', 'EnterpriseId'])
  const expiresAtMs = expiryMs(tokenData, ['expiresAt', 'expires_at'], ['expiresIn', 'expires_in']) ?? 0
  const refreshExpiresAtMs = expiryMs(tokenData, ['refreshExpiresAt', 'refresh_expires_at'], ['refreshExpiresIn', 'refresh_expires_in'])
  const accountId = workbuddyAccountId(uid, region)
  const resolvedDomain = domain || optionalString(profile, ['domain', 'Domain'])
  const accountFields = resolvedDomain === undefined ? {} : { domain: resolvedDomain }

  return {
    route: 'workbuddy',
    accountId,
    accountName: nickname || uin || uid,
    uid,
    ...nickname === undefined ? {} : { nickname },
    ...uin === undefined ? {} : { uin },
    ...enterpriseId === undefined ? {} : { enterpriseId },
    accessToken,
    refreshToken: firstString(tokenData, ['refreshToken', 'refresh_token', 'RefreshToken']),
    expiresAtMs,
    ...refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs },
    ...accountFields,
    region,
    source: 'oauth',
    createdAt: new Date().toISOString(),
  }
}

/** Masked, token-free view of an account record (safe to return from a tool call). */
export function publicWorkbuddyAccount(account) {
  if (!isPlainObject(account)) return null
  return {
    route: 'workbuddy',
    accountId: account.accountId || null,
    accountName: account.accountName || null,
    uid: account.uid || null,
    nickname: account.nickname || null,
    uin: account.uin || null,
    enterpriseId: account.enterpriseId || null,
    region: account.region || null,
    domain: account.domain || null,
    expiresAtMs: typeof account.expiresAtMs === 'number' ? account.expiresAtMs : null,
    refreshExpiresAtMs: typeof account.refreshExpiresAtMs === 'number' ? account.refreshExpiresAtMs : null,
    hasAccessToken: typeof account.accessToken === 'string' && account.accessToken !== '',
    hasRefreshToken: typeof account.refreshToken === 'string' && account.refreshToken !== '',
    accessTokenMasked: maskSecret(account.accessToken),
  }
}

/**
 * Start one WorkBuddy browser sign-in.
 *
 * Asks the upstream for a `state`, returns the URL the user must open, and optionally
 * opens it. The session is bound to the region (and base) it was issued for, because a
 * token issued at one brand domain is refused by the other.
 *
 * Never throws for an upstream refusal: the reason becomes `{ ok: false, error }` so a
 * panel can render it inline.
 *
 * @param {{ region?: 'cn'|'global', openBrowser?: boolean, fetchImpl?: Function, base?: string }} [options]
 * @returns {Promise<object>}
 */
export async function workbuddyOAuthStart({ region = DEFAULT_REGION, openBrowser = true, fetchImpl, base } = {}) {
  const normalizedRegion = normalizeWorkbuddyRegion(region)
  if (normalizedRegion === '') {
    return { ok: false, error: `region 必须是 'cn' 或 'global'（收到 '${region}'）` }
  }
  const doFetch = resolveFetch(fetchImpl)
  if (!doFetch) return { ok: false, error: 'this Node runtime has no global fetch(); pass fetchImpl' }

  const billingBase = workbuddyBillingBase(normalizedRegion, base)
  let response
  try {
    response = await doFetch(`${billingBase}${WORKBUDDY_API_PREFIX}/auth/state?platform=workbuddy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: '{}',
      signal: timeoutSignal(),
    })
  } catch (error) {
    return { ok: false, region: normalizedRegion, error: `无法连接 ${billingBase} 发起登录（${messageOf(error)}）` }
  }

  const document = await readJson(response)
  if (document === undefined) {
    return { ok: false, region: normalizedRegion, error: `登录服务返回了非 JSON 响应（http ${response.status}）` }
  }
  const data = envelopeData(document)
  const state = firstString(data, ['state', 'State'])
  if (state === '') {
    return { ok: false, region: normalizedRegion, error: `登录服务没有下发 state（http ${response.status}）` }
  }
  const verificationUri = firstString(data, ['authUrl', 'auth_url', 'url', 'Url'])
    || `${billingBase}/login?state=${encodeURIComponent(state)}`

  pruneSessions()
  const loginId = `wbo_${randomUUID().replace(/-/g, '')}`
  OAUTH_SESSIONS.set(loginId, {
    loginId,
    region: normalizedRegion,
    base: billingBase,
    state,
    expiresAtMs: Date.now() + OAUTH_SESSION_TTL_MS,
    done: false,
    error: null,
    account: null,
  })

  let browserOpened = false
  let browserError
  if (openBrowser !== false) {
    try {
      const opened = openExternalUrl(verificationUri)
      browserOpened = !!opened.ok
      if (!opened.ok) browserError = opened.error
    } catch (error) {
      browserError = messageOf(error)
    }
  }

  return {
    ok: true,
    loginId,
    verificationUri,
    region: normalizedRegion,
    browserOpened,
    ...browserError === undefined ? {} : { browserError },
    expiresIn: OAUTH_SESSION_TTL_MS / 1000,
  }
}

function terminalOf(session) {
  if (session.account !== null && session.account !== undefined) {
    return { ok: true, done: true, account: publicWorkbuddyAccount(session.account) }
  }
  return { ok: false, done: true, error: session.error || 'the sign-in ended without a result' }
}

/**
 * Poll once for a browser sign-in's outcome.
 *
 * `{ ok: true, done: false }` means "still waiting for the user"; a completed login calls
 * `onAccount(account)` with the FULL credential record (tokens included, so the caller can
 * persist it) and returns only the masked account. Terminal failures answer
 * `{ ok: false, done: true, error }`.
 *
 * @param {{ loginId?: string, region?: string, fetchImpl?: Function, onAccount?: Function }} [options]
 * @returns {Promise<object>}
 */
export async function workbuddyOAuthPoll({ loginId, region, fetchImpl, onAccount } = {}) {
  const id = String(loginId || '').trim()
  if (!id) return { ok: false, done: true, error: 'loginId is required (accountsOAuthStart first)' }
  const session = OAUTH_SESSIONS.get(id)
  if (!session) return { ok: false, done: true, error: '登录会话不存在或已结束，请重新发起登录' }

  if (region !== undefined && region !== null && String(region).trim() !== '') {
    const wanted = normalizeWorkbuddyRegion(region)
    if (wanted !== '' && wanted !== session.region) {
      return { ok: false, done: true, error: '登录会话属于另一个区域的标签页，请在该区域重新发起登录' }
    }
  }
  if (session.done) return terminalOf(session)
  if (Date.now() > session.expiresAtMs) {
    session.done = true
    session.error = '登录已超时，请重新发起'
    OAUTH_SESSIONS.delete(id)
    return { ok: false, done: true, error: session.error }
  }

  const doFetch = resolveFetch(fetchImpl)
  if (!doFetch) return { ok: false, done: false, error: 'this Node runtime has no global fetch(); pass fetchImpl' }

  let response
  try {
    response = await doFetch(`${session.base}${WORKBUDDY_API_PREFIX}/auth/token?state=${encodeURIComponent(session.state)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: timeoutSignal(),
    })
  } catch {
    // A transient network failure is not a terminal state: let the client poll again.
    return { ok: true, done: false }
  }

  const document = await readJson(response)
  if (document === undefined) return { ok: true, done: false }
  const code = typeof document.code === 'number' ? document.code : -1
  if (code !== 0 && code !== 200) return { ok: true, done: false }

  const data = envelopeData(document)
  const accessToken = firstString(data, ['accessToken', 'access_token', 'AccessToken'])
  if (accessToken === '') return { ok: true, done: false }

  session.done = true
  try {
    const account = await collectAccount(session, accessToken, data, doFetch)
    session.account = account
    if (typeof onAccount === 'function') await onAccount(account)
    OAUTH_SESSIONS.delete(id)
    return { ok: true, done: true, account: publicWorkbuddyAccount(account) }
  } catch (error) {
    session.error = messageOf(error)
    OAUTH_SESSIONS.delete(id)
    return { ok: false, done: true, error: session.error }
  }
}

/** Drop a login session (the user closed the panel / cancelled). */
export function cancelWorkbuddyOAuth(loginId) {
  const id = String(loginId || '').trim()
  if (!id) return { ok: false, error: 'loginId is required' }
  return { ok: OAUTH_SESSIONS.delete(id) }
}

// ---------- WorkBuddy credential vault (shared with dsh-connect-workbuddy) ----------
//
// The desktop connector keeps every account it knows of in
// `<DSH home>/workbuddy-vault/<region>/<accountId>.json` (upstream `writeVaultEntry` in
// `src/auth.ts`). A browser sign-in completed HERE has to land in that same store: the
// connector scans the vault for the account pool, and `dsh` dispatch selects from the pool.
// Without the vault write the login succeeds, the panel says "signed in", and the connector
// still sees no account.
//
// The id derivation, the document shape and the credit parser are ported from the upstream
// so the two sides agree on what one account is — a mismatched id makes the connector skip
// the file (`readVaultEntries` compares the document id with the file name).

/** Directory name (inside the DSH home) of the shared WorkBuddy credential vault. */
export const WORKBUDDY_VAULT_DIRNAME = 'workbuddy-vault'
/** The region directories the vault can hold. */
export const WORKBUDDY_VAULT_REGIONS = ['cn', 'global']
/** On-disk format of one vault entry; a document of another version is rejected on read. */
export const WORKBUDDY_VAULT_FORMAT_VERSION = 1
/** A vault account id: sha256 hex sliced to 24 chars, i.e. always a safe path segment. */
const VAULT_ACCOUNT_ID_RE = /^[0-9a-f]{24}$/

/** The upstream billing endpoint that answers the remaining credit per package. */
const BILLING_METER_PATH = '/v2/billing/meter/get-user-resource'
/**
 * The meter window the desktop client sends: now .. now + ~36.9 days, formatted as local
 * `YYYY-MM-DD HH:mm:ss`. Values are copied from the upstream request body.
 */
const BILLING_METER_WINDOW_MS = 3185136e6
/** A package expiring within three days counts towards `expiringSoon` (upstream value). */
const BILLING_EXPIRING_SOON_MS = 2592e5
/** `CapacityType` of a monthly-cycle package (`4`), as opposed to a one-off package. */
const BILLING_MONTHLY_CAPACITY_TYPE = 4

/** trim + non-empty, else undefined; finite numbers are stringified. */
function vaultString(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' ? undefined : trimmed
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/**
 * The identity seed the upstream hashes: `uin` first (the billing identity, stable across a
 * re-login), then `uid`, then `nickname`, else `unknown`.
 */
function vaultStableIdentity(identity) {
  const source = isPlainObject(identity) ? identity : {}
  for (const key of ['uin', 'uid', 'nickname']) {
    const value = vaultString(source[key])
    if (value !== undefined) return value
  }
  return 'unknown'
}

/**
 * Stable account id of one WorkBuddy account: `sha256("workbuddy\0" + stable)` sliced to
 * 24 hex chars — exactly the upstream `workbuddyAccountId`, so the id this server writes is
 * the id the desktop connector computes when it reads the vault back.
 *
 * @param {{ uin?: string|number, uid?: string|number, nickname?: string|number }} [identity]
 * @returns {string}
 */
export function workbuddyVaultAccountId(identity) {
  const stable = vaultStableIdentity(identity)
  return createHash('sha256').update(`workbuddy\0${stable}`).digest('hex').slice(0, 24)
}

/** `expiresAtMs` -> the document's second-precision `expiresAt` (0 when unknown). */
function vaultExpirySeconds(value) {
  const ms = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(ms) || ms <= 0) return 0
  return Math.floor(ms / 1000)
}

/**
 * Serialise one credential into the vault's on-disk document.
 *
 * The FIELD NAMES are the desktop document's (`expiresAt` in SECONDS), not this module's
 * runtime camelCase (`expiresAtMs`): the connector parses the vault with
 * `parseWorkBuddyAuth`, which reads `expiresAt` and would read `expiresAtMs` as "no expiry"
 * — every restart would then re-refresh (or drop) a perfectly healthy account.
 */
function vaultDocument(credential, accountId) {
  const uid = vaultString(credential.uid)
  const nickname = vaultString(credential.nickname)
  const uin = vaultString(credential.uin)
  const enterpriseId = vaultString(credential.enterpriseId)
  const domain = vaultString(credential.domain)
  const refreshExpiresAt = vaultExpirySeconds(credential.refreshExpiresAtMs)
  return {
    version: WORKBUDDY_VAULT_FORMAT_VERSION,
    accountId,
    refreshedAtMs: Date.now(),
    auth: {
      accessToken: credential.accessToken,
      refreshToken: vaultString(credential.refreshToken) ?? '',
      expiresAt: vaultExpirySeconds(credential.expiresAtMs),
      ...refreshExpiresAt === 0 ? {} : { refreshExpiresAt },
      domain: domain ?? '',
    },
    account: {
      uid: uid ?? '',
      nickname: nickname ?? '',
      uin: uin ?? '',
      ...enterpriseId === undefined ? {} : { enterpriseId },
    },
  }
}

/**
 * Write one account into the shared credential vault, atomically.
 *
 * The file name is the account id this module derives from the identity (see
 * {@link workbuddyVaultAccountId}), so a re-login of the same account overwrites its entry
 * instead of duplicating it, and no caller-supplied string ever becomes a path segment.
 *
 * @param {{ dshHome?: string, region?: string, account?: object }} [options]
 * @returns {{ ok: boolean, accountId: string, region: string, vaultDir: string, file: string, refreshedAtMs: number }}
 */
export function writeWorkbuddyVaultEntry({ dshHome, region = DEFAULT_REGION, account } = {}) {
  const home = String(dshHome || '').trim()
  if (!home) throw new Error('writeWorkbuddyVaultEntry: dshHome is required')
  const normalizedRegion = normalizeWorkbuddyRegion(region)
  if (normalizedRegion === '') {
    throw new Error(`writeWorkbuddyVaultEntry: region 必须是 'cn' 或 'global'（收到 '${region}'）`)
  }
  if (!isPlainObject(account)) throw new Error('writeWorkbuddyVaultEntry: account must be an object')
  const accessToken = vaultString(account.accessToken)
  if (accessToken === undefined) throw new Error('writeWorkbuddyVaultEntry: account 缺少 accessToken')

  const credential = { ...account, accessToken }
  const accountId = workbuddyVaultAccountId(credential)
  if (!VAULT_ACCOUNT_ID_RE.test(accountId)) throw new Error('writeWorkbuddyVaultEntry: derived account id is malformed')
  const document = vaultDocument(credential, accountId)

  const vaultDir = path.join(home, WORKBUDDY_VAULT_DIRNAME, normalizedRegion)
  fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 })
  const file = path.join(vaultDir, `${accountId}.json`)
  // tmp + rename: a reader (the connector, a `dsh` dispatch) never sees a half-written file.
  const tmp = `${file}.${process.pid}-${Date.now()}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(document, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try { fs.chmodSync(tmp, 0o600) } catch {}
  fs.renameSync(tmp, file)

  return {
    ok: true,
    accountId,
    region: normalizedRegion,
    vaultDir,
    file,
    refreshedAtMs: document.refreshedAtMs,
  }
}

/** One vault credential read back into the runtime account shape (tokens included). */
function vaultAccountFromDocument(document, { accountId, region, file }) {
  const auth = objectOrUndefined(document.auth) || {}
  const identity = objectOrUndefined(document.account) || {}
  const expiresAtMs = timeToMs(auth.expiresAt)
  const refreshExpiresAtMs = timeToMs(auth.refreshExpiresAt)
  const uid = vaultString(identity.uid)
  const nickname = vaultString(identity.nickname)
  const uin = vaultString(identity.uin)
  const enterpriseId = vaultString(identity.enterpriseId)
  const domain = vaultString(auth.domain)
  const refreshedAtMs = typeof document.refreshedAtMs === 'number' && document.refreshedAtMs > 0 ? document.refreshedAtMs : undefined
  return {
    route: 'workbuddy',
    accountId,
    accountName: nickname || uin || uid || accountId,
    ...uid === undefined ? {} : { uid },
    ...nickname === undefined ? {} : { nickname },
    ...uin === undefined ? {} : { uin },
    ...enterpriseId === undefined ? {} : { enterpriseId },
    ...domain === undefined ? {} : { domain },
    accessToken: vaultString(auth.accessToken),
    ...vaultString(auth.refreshToken) === undefined ? {} : { refreshToken: vaultString(auth.refreshToken) },
    expiresAtMs: expiresAtMs === undefined ? 0 : expiresAtMs,
    ...refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs },
    ...refreshedAtMs === undefined ? {} : { refreshedAtMs },
    region,
    source: 'vault',
    vaultFile: file,
  }
}

/**
 * Read every account the shared vault holds, for both regions.
 *
 * Only `<id>.json` files whose stem is a real account id contribute: the vault directory
 * also holds bookkeeping (`.dismissed.json`) and transient `<id>.json.<hex>.tmp` siblings,
 * and neither is a credential. A document whose id disagrees with its file name is skipped
 * as well — a file copied between accounts must not answer for the wrong one.
 *
 * The result carries raw tokens ON PURPOSE (the server queries credits with them); it must
 * never be returned to a tool call as-is.
 *
 * @param {{ dshHome?: string, regions?: string[] }} [options]
 * @returns {{ ok: boolean, accounts: object[], dirs: string[], errors: object[] }}
 */
export function readWorkbuddyVaultAccounts({ dshHome, regions = WORKBUDDY_VAULT_REGIONS } = {}) {
  const home = String(dshHome || '').trim()
  const accounts = []
  const dirs = []
  const errors = []
  if (!home) return { ok: false, accounts, dirs, errors: [{ error: 'dshHome is required' }] }

  const wanted = Array.isArray(regions) && regions.length ? regions : WORKBUDDY_VAULT_REGIONS
  const seen = new Set()
  for (const candidate of wanted) {
    const region = normalizeWorkbuddyRegion(candidate)
    if (region === '' || seen.has(region)) continue
    seen.add(region)
    const dir = path.join(home, WORKBUDDY_VAULT_DIRNAME, region)
    dirs.push(dir)
    let names
    try {
      names = fs.readdirSync(dir)
    } catch (error) {
      // A missing region directory is normal: that region simply never signed in here.
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) continue
      errors.push({ dir, error: messageOf(error) })
      continue
    }
    for (const name of names) {
      if (name.startsWith('.')) continue
      const match = /^([0-9a-f]{24})\.json$/.exec(name)
      if (!match) continue
      const file = path.join(dir, name)
      let document
      try {
        document = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
      } catch (error) {
        errors.push({ path: file, error: messageOf(error) })
        continue
      }
      if (!isPlainObject(document)) { errors.push({ path: file, error: 'vault document is not an object' }); continue }
      if (document.version !== WORKBUDDY_VAULT_FORMAT_VERSION) {
        errors.push({ path: file, error: `unsupported vault version ${JSON.stringify(document.version)}` })
        continue
      }
      const accountId = match[1]
      const declared = vaultString(document.accountId)
      if (declared !== undefined && declared !== accountId) {
        errors.push({ path: file, error: 'vault account id does not match its file name' })
        continue
      }
      if (!isPlainObject(document.auth) || vaultString(document.auth.accessToken) === undefined) {
        errors.push({ path: file, error: 'vault document has no accessToken' })
        continue
      }
      accounts.push(vaultAccountFromDocument(document, { accountId, region, file }))
    }
  }
  return { ok: errors.length === 0, accounts, dirs, errors }
}

/** Local `YYYY-MM-DD HH:mm:ss`, the shape the desktop client's meter window uses. */
function billingClock(date) {
  const pad = (value, size = 2) => String(value).padStart(size, '0')
  const day = `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  return `${day} ${time}`
}

/** Billing base for one account: the region decides, the domain only when it is absent. */
function billingBaseOf(account) {
  const explicit = String(account.region === undefined || account.region === null ? '' : account.region).trim()
  if (explicit !== '') {
    const region = normalizeWorkbuddyRegion(explicit)
    if (region === 'global') return { region: 'global', base: GLOBAL_BILLING_BASE }
    if (region === 'cn') return { region: 'cn', base: CN_BILLING_BASE }
  }
  // No usable region: the upstream brands the global host on the domain.
  const domain = String(account.domain || '').toLowerCase()
  if (domain.includes('workbuddy')) return { region: 'global', base: GLOBAL_BILLING_BASE }
  return { region: DEFAULT_REGION, base: CN_BILLING_BASE }
}

function meterNumberField(source, key) {
  const value = source[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * `XxxPrecise` (a decimal string) wins over the rounded integer field, exactly like the
 * upstream: the card shows `250.75`, not `250`.
 */
function meterPreciseField(source, key) {
  const precise = source[`${key}Precise`]
  if (typeof precise === 'string' && precise.trim() !== '') {
    const parsed = Number.parseFloat(precise)
    if (Number.isFinite(parsed)) return parsed
  }
  if (typeof precise === 'number' && Number.isFinite(precise)) return precise
  return meterNumberField(source, key)
}

/** One `Accounts[]` row, or undefined when the row is unusable / already gone. */
function meterPackageOf(row, nowMs) {
  const monthly = meterNumberField(row, 'CapacityType') === BILLING_MONTHLY_CAPACITY_TYPE
  const size = meterPreciseField(row, 'CycleCapacitySize') || meterPreciseField(row, 'CapacitySize')
  const hasCycleRemain = row.CycleCapacityRemain !== undefined || row.CycleCapacityRemainPrecise !== undefined
  const remain = hasCycleRemain ? meterPreciseField(row, 'CycleCapacityRemain') : meterPreciseField(row, 'CapacityRemain')
  const cappedRemain = remain < 0 ? 0 : remain
  const cycleEndMs = timeToMs(row.CycleEndTime)
  // A monthly package never "expires" — it resets; a one-off package expires.
  const expiresAtMs = monthly ? undefined : timeToMs(row.ExpiredTime) ?? cycleEndMs
  const refreshAtMs = monthly ? (cycleEndMs === undefined ? undefined : cycleEndMs + 1000) : undefined
  // An exhausted / already expired one-off package adds nothing and must not become a row.
  if (!monthly && (cappedRemain <= 0 || (expiresAtMs !== undefined && expiresAtMs <= nowMs))) return undefined
  return {
    package: {
      packageName: typeof row.PackageName === 'string' ? row.PackageName : '(unnamed)',
      remain: cappedRemain,
      size,
      monthly,
      ...refreshAtMs === undefined ? {} : { refreshAtMs },
      ...expiresAtMs === undefined ? {} : { expiresAtMs },
    },
    cappedRemain,
    expiresAtMs,
  }
}

/**
 * Query one account's REAL remaining credit from the upstream billing meter.
 *
 * Endpoint, headers and body are the desktop connector's (`fetchCredits`): the pool file's
 * cached `credits` only describes the moment of the last sign-in, so a quota panel built on
 * it alone keeps showing stale numbers after every use.
 *
 * Never throws: a per-account failure answers `{ ok: false, error }` so a quota sweep can
 * report one broken account without losing the others.
 *
 * @param {object} account account with at least an `accessToken` (region/domain optional)
 * @param {{ fetchImpl?: Function }} [options]
 * @returns {Promise<object>}
 */
export async function fetchWorkbuddyAccountCredits(account, { fetchImpl } = {}) {
  const source = isPlainObject(account) ? account : {}
  const accessToken = vaultString(source.accessToken)
  const accountId = vaultString(source.accountId)
  if (accessToken === undefined) {
    return { ok: false, accountId: accountId ?? null, error: '账号没有 accessToken，无法查询实时额度' }
  }
  const doFetch = resolveFetch(fetchImpl)
  if (!doFetch) {
    return { ok: false, accountId: accountId ?? null, error: 'this Node runtime has no global fetch(); pass fetchImpl' }
  }

  const { region, base } = billingBaseOf(source)
  const domain = vaultString(source.domain)
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  if (domain !== undefined) headers['X-Domain'] = domain

  const now = new Date()
  const body = {
    PageNumber: 1,
    PageSize: 100,
    ProductCode: 'p_tcaca',
    Status: [0, 3],
    PackageEndTimeRangeBegin: billingClock(now),
    PackageEndTimeRangeEnd: billingClock(new Date(now.getTime() + BILLING_METER_WINDOW_MS)),
  }

  const meta = { accountId: accountId ?? null, region, base }
  let response
  try {
    response = await doFetch(`${base}${BILLING_METER_PATH}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: timeoutSignal(),
    })
  } catch (error) {
    return { ok: false, ...meta, error: `无法连接 ${base} 查询额度（${messageOf(error)}）` }
  }

  const document = await readJson(response)
  if (document === undefined) {
    return { ok: false, ...meta, error: `额度服务返回了非 JSON 响应（http ${response.status}）` }
  }
  const code = typeof document.code === 'number' ? document.code : 0
  if (!response.ok || code !== 0) {
    const reason = firstString(document, ['msg', 'message', 'Message', 'error'])
    return {
      ok: false,
      ...meta,
      code,
      httpStatus: response.status,
      error: `额度查询失败（http ${response.status}${code === 0 ? '' : `, code ${code}`}${reason === '' ? '' : `, ${reason}`}）`,
    }
  }

  // Envelope: data.Response.Data.Accounts — one row per purchased package.
  const data = envelopeData(document)
  const responseWrapper = objectOrUndefined(data.Response) || {}
  const inner = objectOrUndefined(responseWrapper.Data) || {}
  const rows = Array.isArray(inner.Accounts) ? inner.Accounts : []

  const nowMs = Date.now()
  const packages = []
  let total = 0
  let expiringSoon = 0
  let nearestExpiryMs
  for (const row of rows) {
    if (!isPlainObject(row)) continue
    const parsed = meterPackageOf(row, nowMs)
    if (!parsed) continue
    total += parsed.cappedRemain
    if (parsed.expiresAtMs !== undefined) {
      if (nearestExpiryMs === undefined || parsed.expiresAtMs < nearestExpiryMs) nearestExpiryMs = parsed.expiresAtMs
      if (parsed.expiresAtMs - nowMs <= BILLING_EXPIRING_SOON_MS) expiringSoon += parsed.cappedRemain
    }
    packages.push(parsed.package)
  }

  return {
    ok: true,
    ...meta,
    atMs: nowMs,
    total,
    packages,
    packageCount: packages.length,
    expiringSoon,
    ...nearestExpiryMs === undefined ? {} : { nearestExpiryMs },
  }
}

// ---------- Trae local-client credential sync ----------

// Salt halves the Trae client XORs together before deriving the AES key. Values are the
// exact byte arrays shipped in the upstream `src/decrypt.ts`.
const SALT_A = Buffer.from([
  82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251,
  124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203,
  84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78,
  8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37,
])
const SALT_B = Buffer.from([
  31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95,
  96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239,
  160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97,
  23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125,
])
const SALT_C = Buffer.from([
  191, 192, 216, 250, 122, 246, 220, 97, 31, 254, 98, 27, 8, 72, 71, 176,
  135, 99, 96, 18, 127, 101, 203, 104, 211, 102, 191, 125, 37, 72, 150, 156,
  51, 229, 121, 35, 17, 153, 141, 177, 110, 131, 150, 128, 172, 255, 254, 6,
  18, 140, 55, 62, 236, 249, 135, 64, 135, 12, 117, 4, 89, 149, 168, 209,
])
const SALT_D = Buffer.from([
  246, 204, 26, 232, 232, 70, 129, 109, 223, 146, 169, 242, 23, 241, 105, 145,
  50, 196, 165, 42, 254, 120, 3, 54, 244, 207, 209, 85, 53, 6, 138, 106,
  175, 148, 31, 204, 186, 186, 165, 182, 87, 142, 49, 10, 39, 110, 26, 154,
  86, 56, 173, 125, 18, 64, 198, 225, 99, 99, 83, 82, 191, 134, 76, 170,
])

/** The two 6-byte headers Trae writes in front of an encrypted auth blob. */
const HEADER_AES = Buffer.from([116, 99, 5, 16, 0, 0])
const HEADER_AES_PRIVATE = Buffer.from([18, 57, 32, 32, 2, 3])

function xorBytes(a, b) {
  const out = Buffer.alloc(a.length)
  for (let i = 0; i < a.length; i += 1) out[i] = (a[i] ^ (b[i] ?? 0)) & 0xff
  return out
}

function encryptionTypeOf(header) {
  if (header.equals(HEADER_AES)) return 'aes'
  if (header.equals(HEADER_AES_PRIVATE)) return 'aes-private'
  throw new Error('unsupported Trae auth encryption header')
}

/** Derive the AES-128 key/IV Trae uses: sha512(sha512(random) || salt). */
function traeDerivedKey(random, type) {
  const salt = type === 'aes-private' ? xorBytes(SALT_C, SALT_D) : xorBytes(SALT_A, SALT_B)
  const first = createHash('sha512').update(random).digest()
  const derived = createHash('sha512').update(Buffer.concat([first, salt])).digest()
  return { key: derived.subarray(0, 16), iv: derived.subarray(16, 32) }
}

/**
 * Decrypt one `iCubeAuthInfo://icube.cloudide` value from Trae's `storage.json`.
 *
 * Layout: `[6-byte header][32-byte random][AES-128-CBC ciphertext]`, where the plaintext
 * is `sha512(body) || body`. The digest is verified after decryption, so a wrong
 * key/format is reported as an integrity failure instead of handing back garbage.
 *
 * @param {string} encoded base64 value exactly as stored on disk
 * @returns {string} the plaintext JSON
 */
export function decryptTraeStorageValue(encoded) {
  const buffer = Buffer.from(String(encoded || ''), 'base64')
  if (buffer.length <= 102) throw new Error('Trae auth ciphertext is too short')
  const type = encryptionTypeOf(buffer.subarray(0, 6))
  const random = buffer.subarray(6, 38)
  const encrypted = buffer.subarray(38)
  const { key, iv } = traeDerivedKey(random, type)
  const decipher = createDecipheriv('aes-128-cbc', key, iv)
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()])
  if (decrypted.length < 64) throw new Error('Trae auth plaintext is too short')
  const expected = decrypted.subarray(0, 64)
  const plaintext = decrypted.subarray(64)
  const actual = createHash('sha512').update(plaintext).digest()
  if (!expected.equals(actual)) throw new Error('Trae auth integrity check failed')
  return plaintext.toString('utf8')
}

/** The encrypted JSON document Trae keeps under {@link TRAE_AUTH_STORAGE_KEY}. */
export function parseTraeAuthValue(value) {
  const trimmed = String(value === undefined || value === null ? '' : value).trim()
  if (trimmed === '') throw new Error('Trae auth value is empty')
  const plaintext = trimmed.startsWith('{') ? trimmed : decryptTraeStorageValue(trimmed)
  const parsed = JSON.parse(plaintext)
  if (!isPlainObject(parsed)) throw new Error('Trae auth plaintext must be a JSON object')
  return parsed
}

/** Parse a whole `storage.json` and return its decrypted auth document. */
export function parseTraeStorageDocument(text) {
  const parsed = JSON.parse(text)
  if (!isPlainObject(parsed)) throw new Error('Trae storage document must be an object')
  const value = parsed[TRAE_AUTH_STORAGE_KEY]
  if (typeof value !== 'string') throw new Error(`Trae storage document has no ${TRAE_AUTH_STORAGE_KEY}`)
  return parseTraeAuthValue(value)
}

// Directory names each Trae edition writes, per platform family. Windows uses the
// installer-registered product name (`win32DirName`), which happens to match the macOS
// spelling; the lowercase `applicationName` spellings are probed as well because they are
// what the same family uses on Linux.
const TRAE_EDITIONS = ['cn', 'sg', 'solo', 'solo-sg']
const TRAE_MAC_APP_NAMES = { cn: 'Trae CN', sg: 'Trae', solo: 'TRAE SOLO CN', 'solo-sg': 'TRAE SOLO' }
const TRAE_WINDOWS_APP_NAMES = {
  cn: ['Trae CN', 'trae-cn'],
  sg: ['Trae'],
  solo: ['TRAE SOLO CN', 'trae-solo-cn'],
  'solo-sg': ['TRAE SOLO'],
}
const TRAE_LINUX_APP_NAMES = {
  cn: ['trae-cn', 'Trae CN', 'trae', 'Trae'],
  sg: ['trae', 'Trae'],
  solo: ['trae-solo-cn', 'TRAE SOLO CN'],
  'solo-sg': ['trae-solo', 'TRAE SOLO'],
}

function uniqueRoots(values) {
  const out = []
  for (const value of values) {
    if (typeof value === 'string' && value !== '' && !out.includes(value)) out.push(value)
  }
  return out
}

/**
 * Every plausible `storage.json` path, in probe order, for one platform.
 * @returns {Array<{ edition: string, path: string, source: string }>}
 */
export function traeStorageCandidates(platform = process.platform, home = os.homedir(), env = process.env) {
  const environment = env || {}
  const userHome = home || os.homedir()
  const result = []
  for (const edition of TRAE_EDITIONS) {
    let roots
    let appNames
    if (platform === 'darwin') {
      roots = [path.join(userHome, 'Library', 'Application Support')]
      appNames = [TRAE_MAC_APP_NAMES[edition]]
    } else if (platform === 'win32') {
      roots = uniqueRoots([environment.APPDATA, path.join(userHome, 'AppData', 'Roaming')])
      appNames = TRAE_WINDOWS_APP_NAMES[edition]
    } else if (platform === 'linux') {
      roots = [environment.XDG_CONFIG_HOME || path.join(userHome, '.config')]
      appNames = TRAE_LINUX_APP_NAMES[edition]
    } else {
      roots = []
      appNames = [TRAE_MAC_APP_NAMES[edition]]
    }
    for (const root of roots) {
      for (const appName of appNames) {
        result.push({
          edition,
          path: path.join(root, appName, 'User', 'globalStorage', 'storage.json'),
          source: 'desktop',
        })
      }
    }
  }
  return result
}

function userRegionOf(value) {
  const raw = isPlainObject(value) ? value.region : value
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
}

/** The endpoint a credential belongs to (`account.saasBootConfig.apiHost` fallback). */
function hostOfTraeCredential(value, account) {
  const top = optionalString(value, ['host'])
  if (top !== undefined) return top
  const boot = objectOrUndefined(account && account.saasBootConfig)
  const apiHost = boot ? optionalString(boot, ['apiHost']) : undefined
  return apiHost !== undefined ? apiHost : ''
}

function traeAccountId(edition, userId, accountName, accessToken) {
  const stable = `${edition}\0${userId || accountName || accessToken}`
  return 'trae_' + createHash('sha256').update(stable).digest('hex').slice(0, 24)
}

/**
 * Normalise one decrypted Trae credential into the shape the connector credential file
 * (`credentials: [...]`) expects, with the extra fields the sync found.
 */
export function normalizeTraeAccount(raw, { edition = 'cn', source = 'desktop', storagePath } = {}) {
  if (!isPlainObject(raw)) return null
  const accessToken = optionalString(raw, ['token', 'accessToken'])
  if (accessToken === undefined) return null
  const account = objectOrUndefined(raw.account)
  const userId = optionalString(raw, ['userId', 'user_id']) || ''
  const accountName = account ? optionalString(account, ['username']) : optionalString(raw, ['accountName'])
  const tenantId = account ? (optionalString(account, ['tenant_id'])) : undefined
  const host = hostOfTraeCredential(raw, account)
  const expiresAtMs = timeToMs(raw.expiredAt ?? raw.expiresAt) ?? 0
  const refreshExpiresAtMs = timeToMs(raw.refreshExpiredAt ?? raw.refreshExpiresAt)
  const refreshToken = optionalString(raw, ['refreshToken'])
  const userRegion = userRegionOf(raw.userRegion)
  return {
    route: 'trae',
    accountId: traeAccountId(edition, userId, accountName, accessToken),
    accessToken,
    token: accessToken,
    ...refreshToken === undefined ? {} : { refreshToken },
    userId,
    ...accountName === undefined ? {} : { accountName },
    ...tenantId === undefined ? {} : { tenantId },
    host,
    ...userRegion === undefined ? {} : { userRegion },
    expiresAtMs,
    ...refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs },
    edition,
    source,
    ...storagePath === undefined ? {} : { storagePath },
  }
}

/** The credential objects inside one decrypted auth document (array or single). */
function traeAccountsOfDocument(document) {
  const rows = []
  if (Array.isArray(document.accounts)) rows.push(...document.accounts)
  if (Array.isArray(document.credentials)) rows.push(...document.credentials)
  if (!rows.length) rows.push(document)
  return rows.filter(isPlainObject)
}

/**
 * Scan the local Trae client's storage files and return the accounts it is signed in to.
 *
 * Only readable / decryptable files contribute; a missing file is normal (that edition is
 * simply not installed) and is not reported as an error. Results are de-duplicated by
 * account id so an edition reachable through two spellings is imported once.
 *
 * @param {{ platform?: NodeJS.Platform, home?: string, env?: object }} [options]
 * @returns {{ ok: boolean, accounts: object[], searchedPaths: string[], foundPaths: string[], errors: object[] }}
 */
export function readLocalTraeDesktopLogins({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  const candidates = traeStorageCandidates(platform, home, env)
  const accounts = []
  const foundPaths = []
  const errors = []
  const seen = new Set()

  for (const candidate of candidates) {
    let text
    try {
      text = fs.readFileSync(candidate.path, 'utf8')
    } catch (error) {
      if (error && error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        errors.push({ path: candidate.path, error: messageOf(error) })
      }
      continue
    }
    let document
    try {
      document = parseTraeStorageDocument(text)
    } catch (error) {
      errors.push({ path: candidate.path, error: messageOf(error) })
      continue
    }
    foundPaths.push(candidate.path)
    for (const row of traeAccountsOfDocument(document)) {
      const account = normalizeTraeAccount(row, {
        edition: candidate.edition,
        source: candidate.source,
        storagePath: candidate.path,
      })
      if (!account) {
        errors.push({ path: candidate.path, error: 'auth entry has no token/accessToken' })
        continue
      }
      if (seen.has(account.accountId)) continue
      seen.add(account.accountId)
      accounts.push(account)
    }
  }

  return {
    ok: true,
    accounts,
    searchedPaths: candidates.map((candidate) => candidate.path),
    foundPaths,
    errors,
  }
}

/** Masked, token-free view of a Trae account (safe to return from a tool call). */
export function publicTraeAccount(account) {
  if (!isPlainObject(account)) return null
  return {
    route: 'trae',
    accountId: account.accountId || null,
    accountName: account.accountName || null,
    userId: account.userId || null,
    host: account.host || null,
    edition: account.edition || null,
    source: account.source || null,
    userRegion: account.userRegion || null,
    tenantId: account.tenantId || null,
    expiresAtMs: typeof account.expiresAtMs === 'number' ? account.expiresAtMs : null,
    hasAccessToken: typeof account.accessToken === 'string' && account.accessToken !== '',
    hasRefreshToken: typeof account.refreshToken === 'string' && account.refreshToken !== '',
    accessTokenMasked: maskSecret(account.accessToken),
    storagePath: account.storagePath || null,
  }
}

/**
 * Import every account signed in to the local Trae client.
 *
 * `onImport(account)` receives the FULL credential (tokens included) and is awaited, so a
 * persistence failure for one account is recorded without losing the others.
 *
 * @param {{ onImport?: Function, platform?: NodeJS.Platform, home?: string, env?: object }} [options]
 * @returns {Promise<{ ok: boolean, importedCount: number, accounts: object[], searchedPaths: string[], foundPaths: string[], failures: object[], error: string|null, warnings: object[] }>}
 */
export async function traeSyncDesktop({ onImport, platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  const scanned = readLocalTraeDesktopLogins({ platform, home, env })
  const accounts = []
  const failures = []

  for (const account of scanned.accounts) {
    if (typeof onImport !== 'function') {
      accounts.push(publicTraeAccount(account))
      continue
    }
    try {
      const persisted = await onImport(account)
      const row = { ...publicTraeAccount(account), storagePath: account.storagePath || null }
      if (isPlainObject(persisted)) row.persisted = persisted
      accounts.push(row)
    } catch (error) {
      failures.push({
        accountId: account.accountId || null,
        accountName: account.accountName || null,
        storagePath: account.storagePath || null,
        error: messageOf(error),
      })
    }
  }

  const warnings = scanned.errors || []
  let error = null
  if (failures.length) error = `${failures.length} 个账号导入失败：${failures[0].error}`
  else if (!scanned.accounts.length && warnings.length) error = `读取 Trae 本地存储失败：${warnings[0].error}`

  return {
    ok: error === null,
    importedCount: accounts.length,
    accounts,
    searchedPaths: scanned.searchedPaths,
    foundPaths: scanned.foundPaths,
    failures,
    error,
    warnings,
  }
}
