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
import { createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  hardenFilePermissions,
  protectSecretFields,
  unprotectSecretFields,
} from './secret-store.mjs'
import { updateYamlDocument, withRoutesLockSync } from '../routes/route-store.mjs'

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
  } catch (error) {
    // A non-JSON body is a normal upstream answer for some endpoints; the caller decides
    // severity. Surface the parse failure in a structured warning instead of swallowing it.
    console.warn(`[connector-auth] ${JSON.stringify({
      level: 'warn',
      code: 'UPSTREAM_JSON_PARSE_FAILED',
      message: '上游响应不是合法 JSON',
      error: messageOf(error),
      at: new Date().toISOString(),
    })}`)
  }
  return undefined
}

function timeoutSignal(ms = FETCH_TIMEOUT_MS) {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(ms)
    }
  } catch (error) {
    // Older runtimes lack AbortSignal.timeout: a structured warning replaces the bare catch.
    console.warn(`[connector-auth] ${JSON.stringify({
      level: 'warn',
      code: 'ABORT_SIGNAL_TIMEOUT_UNAVAILABLE',
      message: '运行时不支持 AbortSignal.timeout，请求将不设超时信号',
      error: messageOf(error),
      at: new Date().toISOString(),
    })}`)
  }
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
    } catch (error) {
      // One profile endpoint may fail while the other still works: keep trying, but record the
      // failure so an operator can see why an identity had to come from the JWT fallback.
      console.warn(`[connector-auth] ${JSON.stringify({
        level: 'warn',
        code: 'WORKBUDDY_PROFILE_FETCH_FAILED',
        message: '获取 WorkBuddy 账号资料失败，尝试下一个端点',
        path: profilePath,
        error: messageOf(error),
        at: new Date().toISOString(),
      })}`)
    }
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

// ---------- QwenWork native PKCE device flow ----------
//
// Protocol ported from dsh-qwenwork-connect (`src/protocol/auth/device-flow.ts`, reachable as
// `dist/cli/login.mjs`): the browser authorises ONE device at
// `<gateway>/device/selectAccounts?challenge=…`, and the client polls
// `<gateway>/api/v1/deviceToken/poll?nonce=…&verifier=…&challenge_method=S256` until the
// token appears. Porting it (instead of shelling out to the connector CLI) keeps the sign-in
// available when the CLI is only installed as a library, and lets a completed login feed
// `<DSH home>/.credentials.yaml` through the same callback the WorkBuddy flow uses.
//
// The gateway, OAuth client id and redirect scheme are the upstream constants verbatim: the
// browser authorises against the client id the token endpoint later validates.

/** The two QwenWork deployments; each has its own gateway, OAuth client and redirect scheme. */
export const QWENWORK_SITES = Object.freeze({
  cn: Object.freeze({
    id: 'cn',
    label: 'QwenWork',
    provider: 'qwenwork',
    gateway: 'https://gateway.qwenwork.cn',
    clientId: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
    redirectUri: 'qwenwork-cn://',
  }),
  intl: Object.freeze({
    id: 'intl',
    label: 'QwenWork Global',
    provider: 'qwenwork-intl',
    gateway: 'https://gateway.qwenwork.ai',
    clientId: 'cc65e5fc-05bd-4f5d-a4e8-0df19aa3d75a',
    redirectUri: 'qwenwork://',
  }),
})

/** A device-flow sign-in must be completed within this window (upstream: 5 minutes). */
export const QWENWORK_DEVICE_SESSION_TTL_MS = 300000

/** In-process device-flow sessions, keyed by `qwo_<uuid>`; never persisted. */
const QWENWORK_SESSIONS = new Map()

/**
 * The canonical QwenWork site id, or '' when the value names no known site.
 *
 * `global` is accepted for `intl` because the rest of this module (and the panels) call the
 * international deployment "global", while the upstream connector calls it "intl".
 *
 * @param {string} [siteId]
 * @returns {'cn'|'intl'|''}
 */
export function normalizeQwenworkSiteId(siteId) {
  const value = String(siteId || '').trim().toLowerCase()
  if (value === '') return 'cn'
  if (value === 'cn' || value === 'china' || value === 'qwenwork' || value === 'qwenwork-cn') return 'cn'
  if (value === 'intl' || value === 'global' || value === 'international' || value === 'ai' || value === 'qwenwork-intl') return 'intl'
  return ''
}

/** Drop expired device-flow sessions so a long-lived server does not grow the map. */
function pruneQwenworkSessions() {
  const now = Date.now()
  for (const [loginId, session] of QWENWORK_SESSIONS) {
    if (now > session.expiresAtMs) QWENWORK_SESSIONS.delete(loginId)
  }
}

/** PKCE pair for one login: 48 random bytes, challenge = base64url(sha256(verifier)). */
function qwenworkPkce() {
  const verifier = randomBytes(48).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

/** The exact authorisation page the upstream `buildAuthUrl` builds (same param order). */
function qwenworkAuthUrl({ site, challenge, nonce, machineId }) {
  const query = new URLSearchParams({
    challenge,
    challenge_method: 'S256',
    nonce,
    machine_id: machineId,
    client_id: site.clientId,
    redirect_uri: site.redirectUri,
  })
  return `${site.gateway}/device/selectAccounts?${query.toString()}`
}

/** Unsigned JWT payload of a QwenWork token (never trusted, only used for display metadata). */
function qwenworkJwtClaims(token) {
  if (typeof token !== 'string' || token === '') return {}
  const parts = token.split('.')
  if (parts.length < 2 || !parts[1]) return {}
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return isPlainObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** One wire timestamp as an ISO string, or null (upstream `normalizeTimestampIso`). */
function qwenworkIsoTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value > 1e12 ? Math.round(value) : Math.round(value * 1000)).toISOString()
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const trimmed = value.trim()
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed)
      if (Number.isFinite(numeric) && numeric > 0) {
        return new Date(numeric > 1e12 ? Math.round(numeric) : Math.round(numeric * 1000)).toISOString()
      }
    }
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return null
}

/** A positive number of seconds, or null. */
function qwenworkPositiveSeconds(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

/** An ISO timestamp only when it is still in the future (upstream `futureIsoOrNull`). */
function qwenworkFutureIso(iso, nowMs) {
  if (iso === null) return null
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) && parsed > nowMs ? iso : null
}

/**
 * Token lifetimes, in the upstream precedence: an explicit `expires_at` first, then the
 * relative `expires_in`, then the JWT `exp`. Expired values become null.
 */
function qwenworkExpiries(body, jwtExp, nowMs) {
  const pick = (...keys) => {
    for (const key of keys) {
      if (body[key] !== undefined && body[key] !== null) return body[key]
    }
    return undefined
  }
  const expiresIn = qwenworkPositiveSeconds(pick('expires_in', 'expiresIn'))
  const relativeExpiresAt = expiresIn === null ? null : new Date(nowMs + Math.round(expiresIn * 1000)).toISOString()
  const refreshIn = qwenworkPositiveSeconds(pick('refresh_token_expires_in', 'refreshTokenExpiresIn'))
  const relativeRefreshAt = refreshIn === null ? null : new Date(nowMs + Math.round(refreshIn * 1000)).toISOString()
  return {
    expiresAt: qwenworkFutureIso(qwenworkIsoTimestamp(pick('expires_at', 'expiresAt')), nowMs)
      ?? qwenworkFutureIso(relativeExpiresAt, nowMs)
      ?? qwenworkFutureIso(qwenworkIsoTimestamp(jwtExp), nowMs),
    refreshTokenExpiresAt: qwenworkFutureIso(qwenworkIsoTimestamp(pick('refresh_token_expires_at', 'refreshTokenExpiresAt')), nowMs)
      ?? qwenworkFutureIso(relativeRefreshAt, nowMs),
  }
}

/** First 200 characters of a response body, for an error sentence (never a token dump). */
async function readBodyPreview(response, max = 200) {
  try {
    const text = await response.text()
    return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max)
  } catch {
    return ''
  }
}

/**
 * Start one QwenWork device-flow sign-in (PKCE).
 *
 * Pure local work plus (optionally) opening the browser: nothing is sent to the gateway, so
 * a caller can hand the URL to the user instead. The session is kept in-process for
 * {@link QWENWORK_DEVICE_SESSION_TTL_MS}; {@link qwenworkDevicePoll} completes it.
 *
 * @param {{ siteId?: string, openBrowser?: boolean, machineId?: string,
 *   spawnImpl?: Function, platform?: NodeJS.Platform }} [options]
 * @returns {{ ok: boolean, route: 'qwenwork', siteId?: string, loginId?: string,
 *   verificationUri?: string, browserOpened?: boolean, browserError?: string,
 *   expiresIn?: number, error?: string }}
 */
export function qwenworkDeviceStart({ siteId = 'cn', openBrowser = true, machineId, spawnImpl, platform } = {}) {
  const siteKey = normalizeQwenworkSiteId(siteId)
  if (siteKey === '') {
    return { ok: false, route: 'qwenwork', error: `siteId 必须是 'cn' 或 'intl'（收到 '${siteId}'）` }
  }
  const site = QWENWORK_SITES[siteKey]
  const { verifier, challenge } = qwenworkPkce()
  const nonce = randomUUID()
  const deviceId = String(machineId || '').trim() || randomUUID()
  const verificationUri = qwenworkAuthUrl({ site, challenge, nonce, machineId: deviceId })

  pruneQwenworkSessions()
  const loginId = `qwo_${randomUUID().replace(/-/g, '')}`
  QWENWORK_SESSIONS.set(loginId, {
    loginId,
    siteId: siteKey,
    verifier,
    challenge,
    nonce,
    machineId: deviceId,
    expiresAtMs: Date.now() + QWENWORK_DEVICE_SESSION_TTL_MS,
    done: false,
  })

  let browserOpened = false
  let browserError
  if (openBrowser !== false) {
    try {
      // `platform` stays undefined unless the caller pinned one, so openExternalUrl keeps
      // defaulting to process.platform.
      const opened = openExternalUrl(verificationUri, { spawnImpl, platform })
      browserOpened = !!opened.ok
      if (!opened.ok) browserError = opened.error
    } catch (error) {
      browserError = messageOf(error)
    }
  }

  return {
    ok: true,
    route: 'qwenwork',
    siteId: siteKey,
    loginId,
    verificationUri,
    browserOpened,
    ...browserError === undefined ? {} : { browserError },
    expiresIn: QWENWORK_DEVICE_SESSION_TTL_MS / 1000,
  }
}

/**
 * Poll a QwenWork device-flow sign-in ONCE.
 *
 * `404` is the upstream's "the browser has not finished yet" answer and stays
 * `{ ok: true, done: false }`; a completed token is verified against the nonce / PKCE
 * challenge this session was created with (a response that does not match is refused),
 * assembled into the `.credentials.yaml` payload, and handed to `onCredential(siteId,
 * payload)` so the caller can persist it. The raw token is never part of the result.
 *
 * @param {{ loginId?: string, fetchImpl?: Function,
 *   onCredential?: (siteId: string, payload: object) => any }} [options]
 * @returns {Promise<{ ok: boolean, done: boolean, siteId?: string,
 *   accountName?: string|null, error?: string }>}
 */
export async function qwenworkDevicePoll({ loginId, fetchImpl, onCredential } = {}) {
  const id = String(loginId || '').trim()
  if (!id) return { ok: false, done: true, error: 'loginId is required (accountsOAuthStart first)' }
  const session = QWENWORK_SESSIONS.get(id)
  if (!session) return { ok: false, done: true, error: '登录会话不存在或已结束，请重新发起登录' }
  if (session.done) return { ok: false, done: true, error: '登录会话已结束，请重新发起登录' }
  if (Date.now() > session.expiresAtMs) {
    QWENWORK_SESSIONS.delete(id)
    return { ok: false, done: true, error: '登录已超时，请重新发起' }
  }

  const doFetch = resolveFetch(fetchImpl)
  if (!doFetch) return { ok: false, done: false, error: 'this Node runtime has no global fetch(); pass fetchImpl' }

  const site = QWENWORK_SITES[session.siteId]
  const query = new URLSearchParams({
    nonce: session.nonce,
    verifier: session.verifier,
    challenge_method: 'S256',
  })
  const url = `${site.gateway}/api/v1/deviceToken/poll?${query.toString()}`

  let response
  try {
    response = await doFetch(url, { method: 'GET', headers: { Accept: 'application/json' }, signal: timeoutSignal() })
  } catch {
    // A transient network failure is not a terminal state: let the client poll again.
    return { ok: true, done: false, siteId: session.siteId }
  }

  if (response.status === 404) {
    try {
      if (response.body && typeof response.body.cancel === 'function') await response.body.cancel()
    } catch (error) {
      // Cancelling an already-consumed body is best-effort; a structured warning replaces the
      // bare catch so a real stream bug is visible in the MCP stderr log.
      console.warn(`[connector-auth] ${JSON.stringify({
        level: 'warn',
        code: 'RESPONSE_BODY_CANCEL_FAILED',
        message: '取消上游响应体失败（不影响本次轮询结果）',
        error: messageOf(error),
        at: new Date().toISOString(),
      })}`)
    }
    return { ok: true, done: false, siteId: session.siteId }
  }
  if (response.status !== 200) {
    const preview = await readBodyPreview(response)
    QWENWORK_SESSIONS.delete(id)
    return {
      ok: false,
      done: true,
      siteId: session.siteId,
      error: `deviceToken/poll 失败（http ${response.status}${preview === '' ? '' : `: ${preview}`}）`,
    }
  }

  const body = await readJson(response) || {}
  const token = firstString(body, ['token'])
  if (token === '') return { ok: true, done: false, siteId: session.siteId }

  // The answer must belong to THIS login: a mismatched nonce / challenge means the token was
  // minted for another authorisation and must never be stored.
  if (body.nonce !== session.nonce
    || body.code_challenge !== session.challenge
    || body.code_challenge_method !== 'S256') {
    QWENWORK_SESSIONS.delete(id)
    return { ok: false, done: true, siteId: session.siteId, error: '设备登录响应与本次授权不匹配，请重新登录' }
  }

  const claims = qwenworkJwtClaims(token)
  const nowMs = Date.now()
  const { expiresAt, refreshTokenExpiresAt } = qwenworkExpiries(body, claims.exp, nowMs)
  const user = {
    id: firstString(body, ['user_id']) || firstString(claims, ['user_id', 'sub']) || null,
    name: firstString(body, ['user_name']) || firstString(claims, ['username']) || null,
    username: firstString(claims, ['username']) || null,
    email: firstString(claims, ['email']) || null,
    organizationId: firstString(claims, ['biz_org_id', 'org_id']) || null,
    teamId: firstString(claims, ['team_id']) || null,
    dataPolicyAgreed: true,
  }
  const payload = {
    // Schema 3 is what the DSH credential store (and the connector's own login CLI) writes:
    // the site id is part of the payload so a token is never replayed against the other site.
    schemaVersion: 3,
    siteId: session.siteId,
    token,
    refreshToken: firstString(body, ['refresh_token', 'refreshToken']),
    expiresAt,
    refreshTokenExpiresAt,
    loginDeviceId: session.machineId,
    loginMethod: 'device-flow',
    user,
  }
  const accountName = user.name || user.username || user.id || null

  session.done = true
  if (typeof onCredential === 'function') {
    try {
      await onCredential(session.siteId, payload)
    } catch (error) {
      QWENWORK_SESSIONS.delete(id)
      return { ok: false, done: true, siteId: session.siteId, error: messageOf(error) }
    }
  }
  QWENWORK_SESSIONS.delete(id)
  return { ok: true, done: true, siteId: session.siteId, accountName }
}

/** Drop a device-flow session (the user closed the panel / cancelled). */
export function cancelQwenworkDevice(loginId) {
  const id = String(loginId || '').trim()
  if (!id) return { ok: false, error: 'loginId is required' }
  return { ok: QWENWORK_SESSIONS.delete(id) }
}

// ---------- QwenWork account pool (multi-account, no more single-slot overwrite) ----------
//
// `.credentials.yaml` carries exactly ONE account per site (`llm-qwenwork/cn|intl`) because that
// is what the DSH credential store reads at dispatch time. Signing into a second QwenWork account
// therefore used to silently REPLACE the first one. The pool below keeps every account that has
// signed in here — token, plan, last measured remaining quota — so a dispatch can archive the
// account it is about to overwrite, select the healthiest one, and rotate on a 402 / 401.
//
// File: `<dshHome>/.qwenwork-pool.json`, owner-only, written atomically (tmp + rename):
//   { version: 1, updatedAt, rotation: { cn?, intl? }, accounts: [ ... ] }
// One account record:
//   { accountId, siteId, accountName, plan, remaining, expiresAt, updatedAt, payload }
// `rotation[siteId]` names the accountKey (`<siteId>:<accountId>`) the credentials slot holds.

/** File name (inside the DSH home) of the QwenWork account pool. */
export const QWENWORK_POOL_FILENAME = '.qwenwork-pool.json'
/** On-disk schema version of the pool document. */
export const QWENWORK_POOL_VERSION = 1
/** The two sites a pool account can belong to. */
export const QWENWORK_POOL_SITES = ['cn', 'intl']

/** Absolute path of the pool file for one DSH home. */
function qwenworkPoolFile({ dshHome } = {}) {
  const home = vaultString(dshHome) ?? path.join(os.homedir(), '.dsh')
  return path.join(home, QWENWORK_POOL_FILENAME)
}

/**
 * Stable id of one QwenWork account: the upstream user id, else the username / display name,
 * else the first 12 hex chars of sha256(token) (a token is unique per account).
 *
 * @param {object} [payload] a `.credentials.yaml` QwenWork payload
 * @returns {string} the account id, or '' when the payload names nothing
 */
export function qwenworkAccountIdOf(payload) {
  if (!isPlainObject(payload)) return ''
  const user = isPlainObject(payload.user) ? payload.user : {}
  const named = vaultString(user.id)
    ?? vaultString(user.username)
    ?? vaultString(user.name)
  if (named !== undefined) return named
  const token = vaultString(payload.token)
  if (token === undefined) return ''
  return createHash('sha256').update(token).digest('hex').slice(0, 12)
}

/**
 * The pool's de-duplication key for one account: `<siteId>:<accountId>`.
 *
 * @param {string} siteId canonical site id (cn / intl)
 * @param {string} accountId id from {@link qwenworkAccountIdOf}
 * @returns {string}
 */
export function qwenworkAccountKey(siteId, accountId) {
  return `${String(siteId || '').trim()}:${String(accountId || '').trim()}`
}

/** The token a payload carries ('' when it has none). */
function qwenworkPayloadToken(payload) {
  return isPlainObject(payload) ? (vaultString(payload.token) ?? '') : ''
}

/** The expiry a payload carries, as an ISO string (null when unknown). */
function qwenworkPayloadExpiresAt(payload) {
  if (!isPlainObject(payload)) return null
  return vaultString(payload.expiresAt) ?? vaultString(payload.expires_at) ?? null
}

/**
 * One pool record from loose on-disk input, or null when it cannot serve a dispatch
 * (no site, no account id, or no token to activate).
 *
 * @param {object} raw
 * @param {string} [siteIdHint] site to assume when the row does not name one
 * @returns {{ accountId: string, siteId: string, accountName: string|null, plan: string|null,
 *   remaining: number|null, expiresAt: string|null, updatedAt: string|null, payload: object }|null}
 */
export function normalizeQwenworkPoolAccount(raw, siteIdHint) {
  if (!isPlainObject(raw)) return null
  const payload = isPlainObject(raw.payload) ? raw.payload : null
  if (!payload || qwenworkPayloadToken(payload) === '') return null
  const siteId = normalizeQwenworkSiteId(raw.siteId ?? siteIdHint ?? payload.siteId ?? 'cn')
  if (siteId === '') return null
  const accountId = vaultString(raw.accountId) ?? qwenworkAccountIdOf(payload)
  if (accountId === '') return null
  const rawRemaining = raw.remaining
  const user = isPlainObject(payload.user) ? payload.user : {}
  return {
    accountId,
    siteId,
    accountName: vaultString(raw.accountName)
      ?? vaultString(user.name)
      ?? vaultString(user.username)
      ?? vaultString(user.id)
      ?? null,
    plan: vaultString(raw.plan) ?? null,
    remaining: typeof rawRemaining === 'number' && Number.isFinite(rawRemaining) ? rawRemaining : null,
    expiresAt: vaultString(raw.expiresAt) ?? qwenworkPayloadExpiresAt(payload),
    updatedAt: vaultString(raw.updatedAt) ?? null,
    payload,
  }
}

/**
 * Build one pool record from a fresh credential payload.
 *
 * `previous` (the record being replaced) supplies the display / quota fields the caller has no
 * live value for, so an archive pass never wipes a measured `remaining` or `plan` down to null.
 *
 * @param {{ siteId?: string, payload?: object, accountName?: string|null,
 *   remaining?: number|null, plan?: string|null, previous?: object|null }} [options]
 * @returns {object|null} the record, or null when the payload cannot be pooled
 */
export function qwenworkPoolAccountRow({ siteId, payload, accountName, remaining, plan, previous } = {}) {
  if (!isPlainObject(payload) || qwenworkPayloadToken(payload) === '') return null
  const site = normalizeQwenworkSiteId(siteId ?? payload.siteId ?? 'cn')
  if (site === '') return null
  const accountId = qwenworkAccountIdOf(payload)
  if (accountId === '') return null
  const prior = isPlainObject(previous) ? previous : {}
  const user = isPlainObject(payload.user) ? payload.user : {}
  const measured = typeof remaining === 'number' && Number.isFinite(remaining) ? remaining : null
  const cached = typeof prior.remaining === 'number' && Number.isFinite(prior.remaining) ? prior.remaining : null
  return {
    accountId,
    siteId: site,
    accountName: vaultString(accountName)
      ?? vaultString(user.name)
      ?? vaultString(user.username)
      ?? vaultString(user.id)
      ?? vaultString(prior.accountName)
      ?? null,
    plan: vaultString(plan) ?? vaultString(prior.plan) ?? null,
    remaining: measured !== null ? measured : cached,
    expiresAt: qwenworkPayloadExpiresAt(payload),
    updatedAt: new Date().toISOString(),
    payload,
  }
}

/**
 * Read the QwenWork pool. A missing / unreadable / malformed file is an EMPTY pool, never an
 * error: the pool is an optimisation over `.credentials.yaml`, which stays authoritative for
 * "who is signed in right now".
 *
 * @param {{ dshHome?: string }} [options]
 * @returns {{ version: number, updatedAt: string|null, rotation: { cn?: string, intl?: string },
 *   accounts: object[], poolFile: string, exists: boolean }}
 */
export function readQwenworkPool({ dshHome } = {}) {
  const poolFile = qwenworkPoolFile({ dshHome })
  const document = readJsonDocumentFile(poolFile) || {}
  const rawRotation = isPlainObject(document.rotation) ? document.rotation : {}
  const rotation = {}
  for (const site of QWENWORK_POOL_SITES) {
    const key = vaultString(rawRotation[site])
    if (key !== undefined) rotation[site] = key
  }
  const accounts = []
  for (const raw of Array.isArray(document.accounts) ? document.accounts : []) {
    const row = normalizeQwenworkPoolAccount(raw)
    if (row) accounts.push(row)
  }
  return {
    version: QWENWORK_POOL_VERSION,
    updatedAt: vaultString(document.updatedAt) ?? null,
    rotation,
    accounts,
    poolFile,
    exists: fs.existsSync(poolFile),
  }
}

/**
 * Write the pool atomically (tmp + rename), owner-only. Only the documented keys are persisted,
 * so the `poolFile` / `exists` decoration `readQwenworkPool` adds never leaks to disk.
 *
 * @param {{ dshHome?: string, pool?: object }} [options]
 * @returns {{ ok: boolean, poolFile: string, accountCount: number, updatedAt: string }}
 */
export function writeQwenworkPool({ dshHome, pool } = {}) {
  const poolFile = qwenworkPoolFile({ dshHome })
  const source = isPlainObject(pool) ? pool : {}
  const rawRotation = isPlainObject(source.rotation) ? source.rotation : {}
  const rotation = {}
  for (const site of QWENWORK_POOL_SITES) {
    const key = vaultString(rawRotation[site])
    if (key !== undefined) rotation[site] = key
  }
  const accounts = []
  const seen = new Set()
  for (const raw of Array.isArray(source.accounts) ? source.accounts : []) {
    const row = normalizeQwenworkPoolAccount(raw)
    if (!row) continue
    const key = qwenworkAccountKey(row.siteId, row.accountId)
    if (seen.has(key)) continue
    seen.add(key)
    accounts.push({
      accountId: row.accountId,
      siteId: row.siteId,
      accountName: row.accountName,
      plan: row.plan,
      remaining: row.remaining,
      expiresAt: row.expiresAt,
      updatedAt: row.updatedAt,
      payload: row.payload,
    })
  }
  const updatedAt = new Date().toISOString()
  // `.qwenwork-pool.json` is the only fully plugin-owned account pool: no external connector
  // reads it, so its tokens are the one set that may be DPAPI-protected on disk.
  writeJsonDocumentFile(poolFile, {
    version: QWENWORK_POOL_VERSION,
    updatedAt,
    rotation,
    accounts,
  }, 0o600, { encryptSecrets: true })
  return { ok: true, poolFile, accountCount: accounts.length, updatedAt }
}

/**
 * Insert or update ONE account in the pool and (optionally) point `rotation[siteId]` at it.
 *
 * The de-duplication key is `siteId` + `accountId`, so re-logging into the SAME account updates
 * its record instead of duplicating it, while a different account of the same site is added
 * alongside the existing one — which is the whole point, since the single-slot overwrite used to
 * lose the previous account.
 *
 * @param {{ dshHome?: string, siteId?: string, payload?: object, accountName?: string|null,
 *   remaining?: number|null, plan?: string|null, makeActive?: boolean }} [options]
 * @returns {{ ok: boolean, siteId: string, accountId: string, accountKey: string,
 *   created: boolean, active: boolean, accountCount: number, poolFile: string }}
 */
export function upsertQwenworkPoolAccount({
  dshHome,
  siteId,
  payload,
  accountName,
  remaining,
  plan,
  makeActive = true,
} = {}) {
  if (!isPlainObject(payload)) throw new Error('upsertQwenworkPoolAccount: payload 必须是对象')
  if (qwenworkPayloadToken(payload) === '') throw new Error('upsertQwenworkPoolAccount: payload 缺少 token')
  const site = normalizeQwenworkSiteId(siteId ?? payload.siteId ?? 'cn')
  if (site === '') throw new Error(`siteId 必须是 'cn' 或 'intl'（收到 '${siteId}'）`)

  const pool = readQwenworkPool({ dshHome })
  const accountId = qwenworkAccountIdOf(payload)
  const index = pool.accounts.findIndex((row) => row.siteId === site && row.accountId === accountId)
  const previous = index >= 0 ? pool.accounts[index] : null
  const row = qwenworkPoolAccountRow({ siteId: site, payload, accountName, remaining, plan, previous })
  if (!row) throw new Error('upsertQwenworkPoolAccount: 无法从 payload 得到账号标识')

  if (index >= 0) pool.accounts[index] = row
  else pool.accounts.push(row)
  const accountKey = qwenworkAccountKey(site, row.accountId)
  if (makeActive !== false) pool.rotation[site] = accountKey

  const written = writeQwenworkPool({ dshHome, pool })
  return {
    ok: true,
    siteId: site,
    accountId: row.accountId,
    accountKey,
    created: index < 0,
    active: makeActive !== false,
    accountCount: written.accountCount,
    poolFile: written.poolFile,
  }
}

/** The account id a rotation value (`<site>:<accountId>`) names, or ''. */
function qwenworkRotationAccountId(value, siteId) {
  const raw = vaultString(value)
  if (raw === undefined) return ''
  const prefix = `${siteId}:`
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw
}

/**
 * Choose the account a QwenWork dispatch should serve from one pool.
 *
 * Preference order: an unexpired account with quota left (`remaining > 0`), highest remaining
 * first; when nothing measures positive, the best unexpired account whose remaining is not
 * already known to be spent. Accounts named by `excludeAccountIds` (bare id or `<site>:<id>`)
 * and accounts whose `expiresAt` is in the past are never chosen.
 *
 * @param {{ pool?: object, siteId?: string, excludeAccountIds?: string[] }} [options]
 * @returns {{ ok: boolean, siteId: string, accountId: string|null, accountKey: string|null,
 *   accountName: string|null, plan: string|null, remaining: number|null, expiresAt: string|null,
 *   payload: object|null, candidateCount: number, usableCount: number, error?: string }}
 */
export function selectBestQwenworkAccount({ pool, siteId = 'cn', excludeAccountIds = [] } = {}) {
  const site = normalizeQwenworkSiteId(siteId)
  const source = isPlainObject(pool) ? pool : {}
  const excluded = new Set()
  for (const raw of Array.isArray(excludeAccountIds) ? excludeAccountIds : []) {
    const id = vaultString(raw)
    if (id === undefined) continue
    excluded.add(id)
    if (id.startsWith(`${site}:`)) excluded.add(id.slice(site.length + 1))
  }
  const nowMs = Date.now()
  const rows = []
  for (const raw of Array.isArray(source.accounts) ? source.accounts : []) {
    const row = normalizeQwenworkPoolAccount(raw, site)
    if (!row || row.siteId !== site) continue
    rows.push(row)
  }
  const usable = rows.filter((row) => {
    if (excluded.has(row.accountId) || excluded.has(qwenworkAccountKey(site, row.accountId))) return false
    const expiresMs = row.expiresAt === null ? NaN : Date.parse(row.expiresAt)
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) return false
    return true
  })
  const byRemaining = (left, right) => (right.remaining ?? -Infinity) - (left.remaining ?? -Infinity)
  const withCredit = usable.filter((row) => typeof row.remaining === 'number' && row.remaining > 0).sort(byRemaining)
  const untouched = usable
    .filter((row) => !(typeof row.remaining === 'number' && row.remaining <= 0))
    .sort(byRemaining)
  const chosen = (withCredit.length ? withCredit[0] : untouched[0]) ?? null

  const result = {
    ok: chosen !== null,
    siteId: site,
    accountId: chosen ? chosen.accountId : null,
    accountKey: chosen ? qwenworkAccountKey(site, chosen.accountId) : null,
    accountName: chosen ? chosen.accountName : null,
    plan: chosen ? chosen.plan : null,
    remaining: chosen ? chosen.remaining : null,
    expiresAt: chosen ? chosen.expiresAt : null,
    payload: chosen ? chosen.payload : null,
    candidateCount: rows.length,
    usableCount: usable.length,
  }
  if (!chosen) {
    result.error = rows.length
      ? '没有可用的千问办公账号（均已过期、额度已耗尽或被排除）'
      : `账号池中没有 ${site} 站点的账号`
  }
  return result
}

/**
 * Rotate one QwenWork site to its next usable account and persist that decision.
 *
 * The account currently named by `rotation[siteId]` and everything in `excludeAccountIds` are
 * skipped, which is what makes "retry after a 402" land on a DIFFERENT account instead of the one
 * that just ran out. `onActivate(siteId, payload)` writes the chosen account into
 * `.credentials.yaml`; the rotation is persisted AFTER that callback, so a callback that rewrites
 * the pool file itself (as the archive path does) cannot be clobbered.
 *
 * A pool with no other usable account answers `{ switched: false, reason }` and is left
 * untouched: pointing the rotation at an account nothing can serve would only hide the failure.
 *
 * @param {{ dshHome?: string, siteId?: string, excludeAccountIds?: string[],
 *   onActivate?: (siteId: string, payload: object) => any }} [options]
 * @returns {Promise<{ ok: boolean, switched: boolean, siteId: string, accountId: string|null,
 *   accountKey: string|null, accountName: string|null, remaining: number|null,
 *   previousAccountId: string|null, poolFile: string, candidateCount: number,
 *   excludedCount: number, reason?: string, error?: string }>}
 */
export async function rotateQwenworkPoolAccount({
  dshHome,
  siteId = 'cn',
  excludeAccountIds = [],
  onActivate,
} = {}) {
  const site = normalizeQwenworkSiteId(siteId)
  const pool = readQwenworkPool({ dshHome })
  if (site === '') {
    return {
      ok: false,
      switched: false,
      siteId: '',
      accountId: null,
      accountKey: null,
      accountName: null,
      remaining: null,
      previousAccountId: null,
      poolFile: pool.poolFile,
      candidateCount: 0,
      excludedCount: 0,
      error: `siteId 必须是 'cn' 或 'intl'（收到 '${siteId}'）`,
    }
  }

  const excluded = []
  for (const raw of Array.isArray(excludeAccountIds) ? excludeAccountIds : []) {
    const id = vaultString(raw)
    if (id !== undefined) excluded.push(id)
  }
  const previousAccountId = qwenworkRotationAccountId(pool.rotation[site], site)
  if (previousAccountId !== '') excluded.push(previousAccountId)

  const best = selectBestQwenworkAccount({ pool, siteId: site, excludeAccountIds: excluded })
  if (!best.ok) {
    return {
      ok: false,
      switched: false,
      siteId: site,
      accountId: null,
      accountKey: null,
      accountName: null,
      remaining: null,
      previousAccountId: previousAccountId === '' ? null : previousAccountId,
      poolFile: pool.poolFile,
      candidateCount: best.candidateCount,
      excludedCount: excluded.length,
      reason: best.candidateCount ? 'no-other-usable-account' : 'no-accounts',
      error: best.error,
    }
  }

  if (typeof onActivate === 'function') {
    try {
      await onActivate(site, best.payload)
    } catch (error) {
      return {
        ok: false,
        switched: false,
        siteId: site,
        accountId: best.accountId,
        accountKey: best.accountKey,
        accountName: best.accountName,
        remaining: best.remaining,
        previousAccountId: previousAccountId === '' ? null : previousAccountId,
        poolFile: pool.poolFile,
        candidateCount: best.candidateCount,
        excludedCount: excluded.length,
        reason: 'activate-failed',
        error: messageOf(error),
      }
    }
  }

  // Re-read: onActivate may have rewritten the pool (it archives the outgoing account).
  const fresh = readQwenworkPool({ dshHome })
  fresh.rotation[site] = best.accountKey
  let written = null
  let writeError
  try {
    written = writeQwenworkPool({ dshHome, pool: fresh })
  } catch (error) {
    writeError = messageOf(error)
  }
  return {
    ok: writeError === undefined,
    switched: true,
    siteId: site,
    accountId: best.accountId,
    accountKey: best.accountKey,
    accountName: best.accountName,
    remaining: best.remaining,
    previousAccountId: previousAccountId === '' ? null : previousAccountId,
    poolFile: written ? written.poolFile : pool.poolFile,
    candidateCount: best.candidateCount,
    excludedCount: excluded.length,
    ...writeError === undefined ? {} : { error: writeError, reason: 'rotation-write-failed' },
  }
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
  // NOTE: this vault is scanned by the external `dsh-connect-workbuddy` connector, which cannot
  // parse dpapi:v1: envelopes. It therefore stays in the upstream plaintext format and is only
  // hardened by ACL; DPAPI protection is applied to the plugin-owned pool stores instead.
  fs.writeFileSync(tmp, `${JSON.stringify(document, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  hardenFilePermissions(tmp)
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

// ---------- multi-account selection & rotation ----------
//
// Both the WorkBuddy pool file (`<DSH home>/.workbuddy-pool.cn.json`: an `accounts` map plus a
// `credits` cache) and the Trae credential file (`<DSH home>/.trae-auth.cn.json`: a
// `credentials` array) can hold several accounts, while one dispatch is served by exactly ONE
// of them: the account named by the file's `rotation` record. Switching accounts is therefore
// a rewrite of that record — no re-login, no token exchange, nothing to invalidate.

/**
 * Read a plugin-owned JSON document from disk; null for a missing / unreadable / non-object file.
 *
 * Sensitive fields (token/accessToken/refreshToken/pat/cookie/apiKey) are transparently
 * unprotected. A historical plaintext value passes through unchanged; a corrupt dpapi:v1: value
 * throws an explicit error (never silently returned as an empty token). The dsh-shared
 * `.credentials.yaml` / `.env` files never go through this helper.
 */
function readJsonDocumentFile(file) {
  const target = String(file || '').trim()
  if (!target) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, ''))
    return isPlainObject(parsed) ? unprotectSecretFields(parsed) : null
  } catch {
    return null
  }
}

/**
 * Write a plugin-owned JSON document atomically (tmp + rename), owner-only, creating its
 * directory.
 *
 * By default the document is written VERBATIM. Only callers that pass
 * `{ encryptSecrets: true }` have their sensitive fields protected with DPAPI first; on a host
 * without DPAPI those values stay plaintext and a structured warning is emitted. This opt-in is
 * deliberate: most of these files (`.trae-auth.cn.json`, `.workbuddy-pool.cn.json`,
 * `.workbuddy-accounts.json`, `workbuddy-vault`, check-in state files) are read by the external
 * `dsh-connect-*` connectors, which cannot decrypt a `dpapi:v1:` envelope and would see every
 * account as signed out. The one fully plugin-private store that opts in is `.qwenwork-pool.json`.
 *
 * @param {string} file
 * @param {object} document
 * @param {number} [mode] file mode (POSIX); ACLs are always hardened via hardenFilePermissions
 * @param {{ encryptSecrets?: boolean }} [opts]
 */
function writeJsonDocumentFile(file, document, mode = 0o600, opts = {}) {
  const target = String(file || '').trim()
  if (!target) throw new Error('writeJsonDocumentFile: file is required')
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  const tmp = `${target}.${process.pid}-${Date.now()}.tmp`
  const persisted = opts && opts.encryptSecrets === true ? protectSecretFields(document) : document
  fs.writeFileSync(tmp, `${JSON.stringify(persisted, null, 2)}\n`, { encoding: 'utf8', mode })
  hardenFilePermissions(tmp, { mode })
  fs.renameSync(tmp, target)
  return target
}

/** The rotation record a pool / credential file carries, or null when it has none. */
function readPoolRotation(poolFile) {
  const document = readJsonDocumentFile(poolFile)
  const rotation = document ? document.rotation : undefined
  if (!isPlainObject(rotation)) return null
  const accountId = vaultString(rotation.accountId)
  if (accountId === undefined) return null
  return {
    accountId,
    atMs: typeof rotation.atMs === 'number' && Number.isFinite(rotation.atMs) ? rotation.atMs : null,
  }
}

/**
 * One rotation candidate in the shape a choice needs.
 *
 * `total` stays null when the balance was never measured; `expiringSoon` (how much of it is about
 * to be written off) and `nearestExpiryMs` (when the earliest package lapses) stay null when
 * unknown, so "no expiring credit known" and "expiring credit is zero" are distinguishable.
 */
function normalizePoolCandidate(row, idHint) {
  if (!isPlainObject(row)) return null
  const accessToken = vaultString(row.accessToken) ?? vaultString(row.token) ?? ''
  const accountId = vaultString(row.accountId)
    ?? vaultString(idHint)
    // A row without any id is still nameable: its token is unique per account.
    ?? (accessToken === '' ? undefined : 'acc_' + createHash('sha256').update(accessToken).digest('hex').slice(0, 24))
  if (accountId === undefined) return null
  const expiresAtMs = timeToMs(row.expiresAtMs)
    ?? timeToMs(row.accessTokenExpires)
    ?? timeToMs(row.expiredAt)
    ?? timeToMs(row.expiresAt)
    ?? 0
  const rawTotal = row.total ?? row.totalCredits
  const total = typeof rawTotal === 'number' && Number.isFinite(rawTotal) ? rawTotal : null
  const rawExpiringSoon = row.expiringSoon
  const expiringSoon = typeof rawExpiringSoon === 'number' && Number.isFinite(rawExpiringSoon) ? rawExpiringSoon : null
  const nearestExpiryMs = timeToMs(row.nearestExpiryMs) ?? null
  return {
    accountId,
    accountName: vaultString(row.accountName) ?? vaultString(row.nickname) ?? vaultString(row.uin) ?? null,
    accessToken,
    expiresAtMs,
    total,
    expiringSoon,
    nearestExpiryMs,
  }
}

/** A candidate a dispatch may actually use: it has a token and has not expired. */
function poolCandidateUsable(row, nowMs = Date.now()) {
  if (!isPlainObject(row)) return false
  if (typeof row.accessToken !== 'string' || row.accessToken.trim() === '') return false
  if (typeof row.expiresAtMs === 'number' && row.expiresAtMs > 0 && row.expiresAtMs <= nowMs) return false
  return true
}

/**
 * The `expiringSoon` / `nearestExpiryMs` a pool document's credit cache records, keyed by
 * account id. The cache is written by the quota probe (`credits[id].credits`), i.e. it is the
 * only place a pool file knows which balance is about to lapse.
 *
 * @param {object|null|undefined} document a parsed pool / credential file
 * @returns {Map<string, { expiringSoon?: number, nearestExpiryMs?: number }>}
 */
function poolExpiryCacheOf(document) {
  const byAccount = new Map()
  if (!isPlainObject(document) || !isPlainObject(document.credits)) return byAccount
  for (const [rawId, entry] of Object.entries(document.credits)) {
    if (!isPlainObject(entry) || !isPlainObject(entry.credits)) continue
    const cached = entry.credits
    const accountId = String(rawId || '').trim()
    if (accountId === '') continue
    const fields = {}
    if (typeof cached.expiringSoon === 'number' && Number.isFinite(cached.expiringSoon)) {
      fields.expiringSoon = cached.expiringSoon
    }
    const nearestExpiryMs = timeToMs(cached.nearestExpiryMs)
    if (nearestExpiryMs !== undefined) fields.nearestExpiryMs = nearestExpiryMs
    if (Object.keys(fields).length) byAccount.set(accountId, fields)
  }
  return byAccount
}

/** Fill the expiry window of `rows` from a credit cache, leaving values the caller supplied. */
function applyExpiryCache(rows, cache) {
  if (!(cache instanceof Map) || cache.size === 0) return rows
  for (const row of rows) {
    const cached = cache.get(row.accountId)
    if (!cached) continue
    if (row.expiringSoon === null && cached.expiringSoon !== undefined) row.expiringSoon = cached.expiringSoon
    if (row.nearestExpiryMs === null && cached.nearestExpiryMs !== undefined) row.nearestExpiryMs = cached.nearestExpiryMs
  }
  return rows
}

/** Candidates read straight from a pool / credential file (used when the caller has none). */
function poolCandidatesFromFile(poolFile) {
  const document = readJsonDocumentFile(poolFile)
  if (!document) return []
  const credits = isPlainObject(document.credits) ? document.credits : {}
  const rows = []
  const push = (row, idHint) => {
    const candidate = normalizePoolCandidate(row, idHint)
    if (candidate) rows.push(candidate)
  }
  if (Array.isArray(document.accounts)) {
    for (const row of document.accounts) push(row, isPlainObject(row) ? row.accountId : undefined)
  } else if (isPlainObject(document.accounts)) {
    for (const [id, row] of Object.entries(document.accounts)) push(row, id)
  }
  if (Array.isArray(document.credentials)) {
    for (const row of document.credentials) push(row, isPlainObject(row) ? row.accountId : undefined)
  }
  for (const row of rows) {
    if (row.total !== null) continue
    const entry = credits[row.accountId]
    const cached = isPlainObject(entry) && isPlainObject(entry.credits) ? entry.credits : undefined
    if (cached && typeof cached.total === 'number') row.total = cached.total
  }
  return applyExpiryCache(rows, poolExpiryCacheOf(document))
}

/** The candidate list a caller brought, else the one its pool file holds. */
function poolCandidateList({ poolFile, accounts }) {
  if (Array.isArray(accounts) && accounts.length) {
    const rows = []
    for (const [index, row] of accounts.entries()) {
      const candidate = normalizePoolCandidate(row, `index-${index}`)
      if (candidate) rows.push(candidate)
    }
    // The caller's rows usually carry only id / token / expiry, while the pool file records the
    // credit expiry window its quota probe measured. Reading it here keeps "spend the expiring
    // credit first" reachable through the normal dispatch path (which passes `accounts`).
    return applyExpiryCache(rows, poolExpiryCacheOf(readJsonDocumentFile(poolFile)))
  }
  return poolCandidatesFromFile(poolFile)
}

/** Rewrite one pool file's `rotation` record, keeping every other key untouched. */
function writePoolRotation(poolFile, accountId, atMs = Date.now()) {
  const target = String(poolFile || '').trim()
  if (!target) return null
  const document = readJsonDocumentFile(target) || {}
  document.rotation = { accountId, atMs }
  writeJsonDocumentFile(target, document)
  return { accountId, atMs }
}

/** Credit lapsing within this window is "expiring soon" and is spent first (7 days). */
export const POOL_EXPIRING_WINDOW_MS = 7 * 86400 * 1000

/**
 * The expiry prospect of one candidate, as a ranking key.
 *
 * `pending` is true when the account is known to hold credit that lapses: either the probe
 * measured `expiringSoon > 0`, or its earliest package expires inside
 * {@link POOL_EXPIRING_WINDOW_MS}. `expiryRank` turns "no known expiry" into a value that sorts
 * after every real timestamp, so an account whose expiry is unknown is only preferred among
 * pending accounts when nothing else is pending.
 *
 * @param {object} row a normalized candidate
 * @param {number} nowMs
 * @returns {{ pending: boolean, expiringSoon: number, expiryRank: number }}
 */
function poolExpiringProspect(row, nowMs) {
  const expiringSoon = typeof row.expiringSoon === 'number' && Number.isFinite(row.expiringSoon) ? row.expiringSoon : 0
  const nearestExpiryMs = typeof row.nearestExpiryMs === 'number' && Number.isFinite(row.nearestExpiryMs) ? row.nearestExpiryMs : null
  const insideWindow = nearestExpiryMs !== null
    && nearestExpiryMs > nowMs
    && nearestExpiryMs - nowMs <= POOL_EXPIRING_WINDOW_MS
  return {
    pending: expiringSoon > 0 || insideWindow,
    expiringSoon,
    expiryRank: nearestExpiryMs === null ? Number.MAX_SAFE_INTEGER : nearestExpiryMs,
  }
}

/**
 * Choose the account a dispatch should serve from one pool.
 *
 * Only a live token (`accessToken` present, not expired) may be chosen at all.
 *
 * Among the candidates that still hold credit (`total > 0`) the order is:
 *   1. credit that is about to lapse first — an account with `expiringSoon > 0`, or whose
 *      `nearestExpiryMs` falls inside {@link POOL_EXPIRING_WINDOW_MS}, outranks every account
 *      without a pending expiry; several pending accounts rank by `nearestExpiryMs` ascending
 *      (soonest first), then by `expiringSoon` descending (most at risk first);
 *   2. otherwise the highest `total` first (the original behaviour).
 *
 * Using the soonest-lapsing credit first is what stops it from being written off unspent; it
 * never picks a cheaper account over a richer one when neither is about to expire. When nothing
 * measures positive, the first live account is returned (also unchanged).
 *
 * `preferredId` wins over the ranking as long as it satisfies the same "healthy" test — the
 * caller's own pick must never drag a spent / expired account back in.
 *
 * @param {{ poolFile?: string, accounts?: object[], preferredId?: string, nowMs?: number }} [options]
 * @returns {{ ok: boolean, accountId: string|null, accountName: string|null,
 *   total: number|null, expiresAtMs: number|null, expiringSoon: number|null,
 *   nearestExpiryMs: number|null, expiringSoonPreferred: boolean,
 *   candidateCount: number, usableCount: number, error?: string }}
 */
export function selectBestPoolAccount({ poolFile, accounts, preferredId, nowMs } = {}) {
  const rows = poolCandidateList({ poolFile, accounts })
  const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()
  const usable = rows.filter((row) => poolCandidateUsable(row, now))
  const byTotalDesc = (left, right) => (right.total ?? -1) - (left.total ?? -1)
  const prospects = new Map()
  for (const row of usable) prospects.set(row, poolExpiringProspect(row, now))
  const byExpiringPriority = (left, right) => {
    const a = prospects.get(left)
    const b = prospects.get(right)
    if (a.pending !== b.pending) return a.pending ? -1 : 1
    if (a.pending) {
      if (a.expiryRank !== b.expiryRank) return a.expiryRank - b.expiryRank
      if (a.expiringSoon !== b.expiringSoon) return b.expiringSoon - a.expiringSoon
    }
    return byTotalDesc(left, right)
  }
  const withCredit = usable
    .filter((row) => typeof row.total === 'number' && row.total > 0)
    .sort(byExpiringPriority)
  const preferred = String(preferredId || '').trim()
  const preferredRow = preferred === '' ? null : usable.find((row) => row.accountId === preferred) || null

  let chosen = null
  if (preferredRow && typeof preferredRow.total === 'number' && preferredRow.total > 0) chosen = preferredRow
  else if (withCredit.length) chosen = withCredit[0]
  else if (usable.length) chosen = usable[0]

  const chosenProspect = chosen ? prospects.get(chosen) : undefined
  const result = {
    ok: chosen !== null,
    accountId: chosen ? chosen.accountId : null,
    accountName: chosen ? chosen.accountName : null,
    total: chosen ? chosen.total : null,
    expiresAtMs: chosen ? chosen.expiresAtMs : null,
    expiringSoon: chosen ? (typeof chosen.expiringSoon === 'number' ? chosen.expiringSoon : null) : null,
    nearestExpiryMs: chosen ? (typeof chosen.nearestExpiryMs === 'number' ? chosen.nearestExpiryMs : null) : null,
    expiringSoonPreferred: chosenProspect ? chosenProspect.pending : false,
    candidateCount: rows.length,
    usableCount: usable.length,
  }
  if (!chosen) result.error = rows.length ? '没有可用的账号（均已过期或缺少 accessToken）' : '没有可供选择的账号'
  return result
}

/**
 * Move one pool to its next usable account and persist that decision.
 *
 * `excludeAccountIds` (plus whatever the file's `rotation` currently names) is skipped, which
 * is what makes "retry after a 402" land on a DIFFERENT account rather than the one that just
 * ran out. A pool with no other usable account answers `{ switched: false, reason }` and is
 * left untouched: writing a rotation nothing can serve would only hide the real failure.
 *
 * @param {{ poolFile?: string, excludeAccountIds?: string[], accounts?: object[] }} [options]
 * @returns {{ ok: boolean, switched: boolean, accountId: string|null, accountName: string|null,
 *   previousAccountId: string|null, total: number|null, atMs: number|null,
 *   rotationWritten: boolean, candidateCount: number, excludedCount: number, reason?: string }}
 */
export function rotatePoolAccount({ poolFile, excludeAccountIds = [], accounts } = {}) {
  const rows = poolCandidateList({ poolFile, accounts })
  const now = Date.now()
  const previous = readPoolRotation(poolFile)
  const excluded = new Set()
  for (const raw of Array.isArray(excludeAccountIds) ? excludeAccountIds : []) {
    const id = vaultString(raw)
    if (id !== undefined) excluded.add(id)
  }
  if (previous) excluded.add(previous.accountId)

  const available = rows.filter((row) => poolCandidateUsable(row, now) && !excluded.has(row.accountId))
  const withCredit = available.filter((row) => typeof row.total === 'number' && row.total > 0)
  const ranked = (withCredit.length ? withCredit : available).sort((left, right) => (right.total ?? -1) - (left.total ?? -1))
  const chosen = ranked.length ? ranked[0] : null

  if (!chosen) {
    return {
      ok: false,
      switched: false,
      accountId: null,
      accountName: null,
      previousAccountId: previous ? previous.accountId : null,
      total: null,
      atMs: null,
      rotationWritten: false,
      candidateCount: rows.length,
      excludedCount: excluded.size,
      reason: rows.length ? 'no-other-usable-account' : 'no-accounts',
    }
  }

  let rotation = null
  let writeError
  try {
    rotation = writePoolRotation(poolFile, chosen.accountId)
  } catch (error) {
    writeError = messageOf(error)
  }
  return {
    ok: true,
    switched: true,
    accountId: chosen.accountId,
    accountName: chosen.accountName,
    previousAccountId: previous ? previous.accountId : null,
    total: chosen.total,
    atMs: rotation ? rotation.atMs : null,
    rotationWritten: rotation !== null,
    candidateCount: rows.length,
    excludedCount: excluded.size,
    ...writeError === undefined ? {} : { writeError },
  }
}

// ---------- daily check-in (WorkBuddy / Trae / Doubao) ----------
//
// Ported from the connectors' own schedulers and request shapes:
//   - dsh-connect-workbuddy `src/auto-checkin.ts` + `fetchCheckinStatus` / `claimDailyCheckin`
//     (`POST /v2/billing/meter/checkin-activity-status`, `/v2/billing/meter/daily-checkin`);
//   - dsh-connect-trae `src/auto-checkin.ts` + `TraeClient.checkinStatus` / `claimCheckin`
//     (`POST /trae/api/v2/ug/checkin_credits/status`, `.../claim`, `x-device-id` required);
//   - dsh-connect-doubao `src/doubao-auto-checkin.ts` + `doubaoSignin`.
// The desktop plugins run those themselves; with no desktop app there is no scheduler, so this
// server claims on their behalf and records the day in the same files/shapes the plugins read,
// so the panel and this server never disagree about "today".

/** Per-region progress file of the WorkBuddy auto check-in (upstream name). */
export const WORKBUDDY_CHECKIN_STATE_FILE = '.workbuddy-auto-checkin.cn.json'
/** Progress file of the Trae auto check-in (upstream name). */
export const TRAE_CHECKIN_STATE_FILE = '.trae-auto-checkin.cn.json'
/** Progress file of the Doubao auto check-in. */
export const DOUBAO_CHECKIN_STATE_FILE = '.doubao-auto-checkin.json'
/** The channels `getCheckinStatus` reports, in display order. */
export const CHECKIN_ROUTES = ['workbuddy', 'trae', 'doubao']

const CHECKIN_TIMEOUT_MS = 15000
/** Beijing is UTC+8 all year (no DST), so the day key is a plain offset. */
const BEIJING_OFFSET_MS = 8 * 3600e3
const WORKBUDDY_CHECKIN_STATUS_PATH = '/v2/billing/meter/checkin-activity-status'
const WORKBUDDY_CHECKIN_CLAIM_PATH = '/v2/billing/meter/daily-checkin'
const TRAE_CHECKIN_DEFAULT_BASE = 'https://api.trae.cn'
const TRAE_CHECKIN_STATUS_PATH = '/trae/api/v2/ug/checkin_credits/status'
const TRAE_CHECKIN_CLAIM_PATH = '/trae/api/v2/ug/checkin_credits/claim'
/** The claim answers this code when THIS DEVICE already took today's reward. */
const TRAE_CHECKIN_DEVICE_ALREADY = 9095
/** The claim answers this code when the upstream is momentarily too busy (retry later). */
const TRAE_CHECKIN_BUSY = 9074
/** Sealed Doubao browser session (written by dsh-connect-doubao, read with DPAPI on Windows). */
const DOUBAO_CREDENTIAL_FILE = path.join(os.homedir(), '.dsh', 'doubao-credentials-browser.dpapi')

/** Today's date in Beijing (UTC+8) as `YYYY-MM-DD` — the day the rewards count. */
export function checkinDayBeijing(nowMs) {
  const ms = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()
  return new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 10)
}

function numberOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** A stored id list, de-duplicated and trimmed; anything non-string is dropped. */
function normalizeIdList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const raw of value) {
    const id = vaultString(raw)
    if (id !== undefined && !out.includes(id)) out.push(id)
  }
  return out
}

/**
 * Read a WorkBuddy / Trae check-in progress file.
 *
 * Two layouts are accepted because two writers exist: the connectors write
 * `{ version, regions: { cn: state } }` (WorkBuddy) or the flat upstream Trae state
 * (`{ day, done, deviceBlocked, failures, retryAt }`), and this module writes both shapes at
 * once. Anything unreadable means "nothing done today" — never a thrown error.
 */
function readCheckinState(file) {
  const document = readJsonDocumentFile(file)
  if (!document) return null
  const regions = isPlainObject(document.regions) ? document.regions : null
  const scoped = regions && isPlainObject(regions.cn) ? regions.cn : document
  const day = vaultString(scoped.day)
  if (day === undefined) return null
  return {
    day,
    doneAccountIds: normalizeIdList(scoped.doneAccountIds ?? scoped.done),
    scopeSize: typeof scoped.scopeSize === 'number' && scoped.scopeSize >= 0 ? Math.trunc(scoped.scopeSize) : 0,
    failures: typeof scoped.failures === 'number' && Number.isFinite(scoped.failures) ? scoped.failures : 0,
    lastAttemptAtMs: typeof scoped.lastAttemptAtMs === 'number' ? scoped.lastAttemptAtMs : null,
    ...typeof scoped.lastError === 'string' && scoped.lastError !== '' ? { lastError: scoped.lastError } : {},
  }
}

/**
 * Persist one day's WorkBuddy progress.
 *
 * The flat keys are the documented "compatible" shape; `regions.cn` is what the desktop
 * connector's `readAutoCheckinState` actually parses (it rejects a document without it), so
 * both are written. No token and no account name is stored — only ids and a failure sentence.
 */
function writeWorkbuddyCheckinState(file, state) {
  const scoped = {
    day: state.day,
    doneAccountIds: state.doneAccountIds,
    scopeSize: state.scopeSize,
    failures: state.failures,
    ...state.lastAttemptAtMs === undefined || state.lastAttemptAtMs === null ? {} : { lastAttemptAtMs: state.lastAttemptAtMs },
    ...state.lastError === undefined ? {} : { lastError: state.lastError },
  }
  writeJsonDocumentFile(file, {
    version: 1,
    ...scoped,
    regions: { cn: scoped },
  })
}

/**
 * Persist one day's Trae progress.
 *
 * `done` / `deviceBlocked` / `retryAt` are the upstream Trae fields (its `readAutoCheckin`
 * validates exactly those, and silently forgets the day when they are missing), so they are
 * written alongside this module's own `doneAccountIds` / `scopeSize` / `lastAttemptAtMs`.
 */
function writeTraeCheckinState(file, state) {
  const now = state.lastAttemptAtMs ?? Date.now()
  const retryDelayMs = state.failures > 0 ? 30 * 60e3 : 6 * 3600e3
  writeJsonDocumentFile(file, {
    day: state.day,
    doneAccountIds: state.doneAccountIds,
    done: state.doneAccountIds,
    scopeSize: state.scopeSize,
    failures: state.failures,
    deviceBlocked: state.deviceBlocked === true,
    retryAt: now + retryDelayMs,
    lastAttemptAtMs: now,
    ...state.lastError === undefined ? {} : { lastError: state.lastError },
  })
}

/** One WorkBuddy billing call (`{}` body, `code: 0` envelope) reduced to `{ ok, data }`. */
async function workbuddyCheckinRequest(account, requestPath, doFetch) {
  const { base } = billingBaseOf(account)
  const headers = {
    Authorization: `Bearer ${account.accessToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  const uid = vaultString(account.uid)
  if (uid !== undefined) headers['X-User-Id'] = uid
  const enterpriseId = vaultString(account.enterpriseId)
  if (enterpriseId !== undefined) {
    headers['X-Enterprise-Id'] = enterpriseId
    headers['X-Tenant-Id'] = enterpriseId
  }
  const domain = vaultString(account.domain)
  if (domain !== undefined) headers['X-Domain'] = domain

  const url = `${base}${requestPath}`
  let response
  try {
    response = await doFetch(url, { method: 'POST', headers, body: '{}', signal: timeoutSignal(CHECKIN_TIMEOUT_MS) })
  } catch (error) {
    return { ok: false, error: `无法连接 ${base}（${messageOf(error)}）` }
  }
  const document = await readJson(response)
  if (document === undefined) {
    return { ok: false, httpStatus: response.status, error: `签到服务返回了非 JSON 响应（http ${response.status}）` }
  }
  const code = typeof document.code === 'number' ? document.code : 0
  if (!response.ok || code !== 0) {
    const reason = firstString(document, ['msg', 'message', 'Message', 'error'])
    return {
      ok: false,
      httpStatus: response.status,
      code,
      error: `签到请求失败（http ${response.status}${code === 0 ? '' : `, code ${code}`}${reason === '' ? '' : `, ${reason}`}）`,
    }
  }
  return { ok: true, data: envelopeData(document) }
}

/**
 * The WorkBuddy accounts a check-in may address.
 *
 * The shared vault is the primary source (it is what the connector itself scans); the pool
 * file and `.workbuddy-accounts.json` are the fallback for an installation that has not been
 * backfilled into the vault yet.
 */
function workbuddyCheckinAccounts(home) {
  const vault = readWorkbuddyVaultAccounts({ dshHome: home, regions: ['cn'] })
  const accounts = []
  const seenTokens = new Set()
  const push = (row) => {
    if (!isPlainObject(row)) return
    const accessToken = vaultString(row.accessToken) ?? vaultString(row.token)
    if (accessToken === undefined || seenTokens.has(accessToken)) return
    seenTokens.add(accessToken)
    const accountId = vaultString(row.accountId)
      ?? 'wb_' + createHash('sha256').update(accessToken).digest('hex').slice(0, 24)
    const account = {
      accountId,
      accountName: vaultString(row.accountName) ?? vaultString(row.nickname) ?? null,
      accessToken,
      region: 'cn',
    }
    for (const key of ['uid', 'uin', 'enterpriseId', 'domain']) {
      const value = vaultString(row[key])
      if (value !== undefined) account[key] = value
    }
    accounts.push(account)
  }
  for (const row of vault.accounts) push(row)
  if (accounts.length) return { accounts, errors: vault.errors || [] }

  const poolDocument = readJsonDocumentFile(path.join(home, '.workbuddy-pool.cn.json'))
  if (poolDocument) {
    if (Array.isArray(poolDocument.accounts)) {
      for (const row of poolDocument.accounts) push(row)
    } else if (isPlainObject(poolDocument.accounts)) {
      for (const [id, row] of Object.entries(poolDocument.accounts)) {
        push({ ...(isPlainObject(row) ? row : {}), accountId: id })
      }
    }
  }
  const recordDocument = readJsonDocumentFile(path.join(home, '.workbuddy-accounts.json'))
  const recordRows = recordDocument && Array.isArray(recordDocument.accounts) ? recordDocument.accounts : []
  for (const row of recordRows) push(row)
  return { accounts, errors: vault.errors || [] }
}

/**
 * Claim today's WorkBuddy check-in for every account in `<dshHome>/workbuddy-vault/cn`.
 *
 * One account's failure is a ROW, never an exception: the batch is worth running for the
 * accounts that can answer. Accounts already recorded done today are skipped unless `force`,
 * which is what makes the periodic sweep (and a restart) idempotent.
 *
 * @param {{ dshHome?: string, fetchImpl?: Function, force?: boolean }} [options]
 * @returns {Promise<{ ok: boolean, route: 'workbuddy', day: string, claimed: number,
 *   already: number, failed: number, rows: object[], accountCount: number,
 *   stateFile: string|null, error?: string, lastError?: string }>}
 */
export async function runWorkbuddyCheckin({ dshHome, fetchImpl, force = false } = {}) {
  const home = String(dshHome || '').trim()
  const day = checkinDayBeijing()
  if (!home) {
    return { ok: false, route: 'workbuddy', day, claimed: 0, already: 0, failed: 0, rows: [], accountCount: 0, stateFile: null, error: 'dshHome is required' }
  }
  const stateFile = path.join(home, WORKBUDDY_CHECKIN_STATE_FILE)
  const previous = readCheckinState(stateFile)
  const base = previous && previous.day === day
    ? previous
    : { day, doneAccountIds: [], scopeSize: 0, failures: 0, lastAttemptAtMs: null }
  const { accounts } = workbuddyCheckinAccounts(home)
  const doFetch = resolveFetch(fetchImpl)

  const rows = []
  const doneIds = new Set(base.doneAccountIds)
  const errors = []
  let claimed = 0
  let already = 0
  let failed = 0

  for (const account of accounts) {
    const rowBase = { accountId: account.accountId, accountName: account.accountName }
    if (!force && doneIds.has(account.accountId)) {
      // Recorded done earlier today: re-asking the upstream would only prove it again.
      rows.push({ ...rowBase, status: 'already', source: 'local-state' })
      already += 1
      continue
    }
    if (!doFetch) {
      rows.push({ ...rowBase, status: 'failed', error: 'this Node runtime has no global fetch(); pass fetchImpl' })
      failed += 1
      errors.push('this Node runtime has no global fetch()')
      continue
    }

    const status = await workbuddyCheckinRequest(account, WORKBUDDY_CHECKIN_STATUS_PATH, doFetch)
    if (!status.ok) {
      rows.push({ ...rowBase, status: 'failed', error: status.error })
      failed += 1
      errors.push(status.error)
      continue
    }
    const data = isPlainObject(status.data) ? status.data : {}
    if (data.today_checked_in === true) {
      rows.push({ ...rowBase, status: 'already', credit: numberOrZero(data.today_credit), streakDays: numberOrZero(data.streak_days) })
      doneIds.add(account.accountId)
      already += 1
      continue
    }
    if (data.active === false) {
      // No campaign for this account right now: nothing to claim, nothing broken.
      rows.push({ ...rowBase, status: 'disabled', error: '该账号当前没有可参与的签到活动' })
      continue
    }

    const claim = await workbuddyCheckinRequest(account, WORKBUDDY_CHECKIN_CLAIM_PATH, doFetch)
    if (!claim.ok) {
      rows.push({ ...rowBase, status: 'failed', error: claim.error })
      failed += 1
      errors.push(claim.error)
      continue
    }
    const claimedData = isPlainObject(claim.data) ? claim.data : {}
    rows.push({
      ...rowBase,
      status: 'claimed',
      credit: numberOrZero(claimedData.credit),
      streakDays: numberOrZero(claimedData.streak_days),
      isStreakDay: claimedData.is_streak_day === true,
    })
    doneIds.add(account.accountId)
    claimed += 1
  }

  const progressed = claimed + already > 0
  const failures = progressed ? 0 : base.failures + (failed > 0 ? 1 : 0)
  const state = {
    day,
    doneAccountIds: [...doneIds],
    scopeSize: accounts.length,
    failures,
    lastAttemptAtMs: Date.now(),
    ...errors.length ? { lastError: String(errors[0]) } : {},
  }
  let writeError
  try {
    writeWorkbuddyCheckinState(stateFile, state)
  } catch (error) {
    writeError = messageOf(error)
  }

  return {
    ok: failed === 0 && writeError === undefined,
    route: 'workbuddy',
    day,
    claimed,
    already,
    failed,
    rows,
    accountCount: accounts.length,
    stateFile,
    failures,
    ...state.lastError === undefined ? {} : { lastError: state.lastError },
    ...writeError === undefined ? {} : { error: writeError },
  }
}

/**
 * A 16-digit numeric device id in `[10^15, 10^16)`, derived per account (Trae keys check-ins on it).
 * With no retry arguments it is stable across restarts; the `(attempt, round)` variant yields a
 * fresh id used to escape a `9074` ("too many participants") device blackout on the same day.
 * Matches the upstream dsh-connect-trae device-id derivation.
 */
function traeCheckinDeviceId(accountId, attempt = 0, round = 0) {
  const seed = attempt > 0
    ? (round > 0
      ? `trae-checkin\0${os.hostname()}\0${accountId}\0retry\0${Math.trunc(attempt)}\0round\0${Math.trunc(round)}`
      : `trae-checkin\0${os.hostname()}\0${accountId}\0retry\0${Math.trunc(attempt)}`)
    : `trae-checkin\0${os.hostname()}\0${accountId}`
  const value = BigInt('0x' + createHash('sha256').update(seed).digest().subarray(0, 8).toString('hex'))
  return String(1000000000000000n + (value % 9000000000000000n))
}

/** The credential file Trae accounts are imported into. */
const TRAE_CREDENTIAL_FILENAME = '.trae-auth.cn.json'

/** One Trae check-in call; `{ ok, payload }`, with a non-zero business `code` treated as failure. */
async function traeCheckinRequest(account, requestPath, deviceId, doFetch) {
  const base = String(account.host || TRAE_CHECKIN_DEFAULT_BASE).replace(/\/+$/, '')
  const url = `${base}${requestPath}`
  const headers = {
    Authorization: `Cloud-IDE-JWT ${account.accessToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': 'Mozilla/5.0',
    Origin: 'https://www.trae.cn',
    Referer: 'https://www.trae.cn/',
  }
  if (deviceId) headers['x-device-id'] = deviceId
  let response
  try {
    response = await doFetch(url, { method: 'POST', headers, body: '{}', signal: timeoutSignal(CHECKIN_TIMEOUT_MS) })
  } catch (error) {
    return { ok: false, error: `无法连接 ${base}（${messageOf(error)}）` }
  }
  const payload = await readJson(response)
  if (payload === undefined) {
    return { ok: false, httpStatus: response.status, error: `签到服务返回了非 JSON 响应（http ${response.status}）` }
  }
  if (!response.ok) {
    return { ok: false, httpStatus: response.status, error: `签到请求失败（http ${response.status}）`, payload }
  }
  return { ok: true, payload }
}

/**
 * Claim today's Trae check-in for every credential in `<dshHome>/.trae-auth.cn.json`.
 *
 * `x-device-id` is sent on BOTH calls: Trae keys the daily slot on it, so without it the read
 * cannot tell "this device already claimed" from "never claimed" and the claim is refused
 * (`9004`). The base id is derived from the machine + account, so it is stable across restarts
 * and distinct per account (upstream's opt-in "per-account device" behaviour). When a claim is
 * refused with `9074` (device blacked out for the day), the claim is retried with freshly
 * derived ids instead of failing permanently for the rest of the day.
 *
 * @param {{ dshHome?: string, fetchImpl?: Function, force?: boolean }} [options]
 * @returns {Promise<{ ok: boolean, route: 'trae', day: string, claimed: number,
 *   already: number, failed: number, rows: object[], accountCount: number,
 *   stateFile: string|null, error?: string, lastError?: string }>}
 */
export async function runTraeCheckin({ dshHome, fetchImpl, force = false } = {}) {
  const home = String(dshHome || '').trim()
  const day = checkinDayBeijing()
  if (!home) {
    return { ok: false, route: 'trae', day, claimed: 0, already: 0, failed: 0, rows: [], accountCount: 0, stateFile: null, error: 'dshHome is required' }
  }
  const stateFile = path.join(home, TRAE_CHECKIN_STATE_FILE)
  const previous = readCheckinState(stateFile)
  const base = previous && previous.day === day
    ? previous
    : { day, doneAccountIds: [], scopeSize: 0, failures: 0, lastAttemptAtMs: null }
  const document = readJsonDocumentFile(path.join(home, TRAE_CREDENTIAL_FILENAME))
  const stored = document && Array.isArray(document.credentials) ? document.credentials : []
  const accounts = []
  const seen = new Set()
  for (const entry of stored) {
    const edition = isPlainObject(entry) && typeof entry.edition === 'string' && entry.edition !== '' ? entry.edition : 'cn'
    const account = normalizeTraeAccount(entry, { edition })
    if (!account || seen.has(account.accountId)) continue
    seen.add(account.accountId)
    accounts.push(account)
  }
  const doFetch = resolveFetch(fetchImpl)

  const rows = []
  const doneIds = new Set(base.doneAccountIds)
  const errors = []
  let claimed = 0
  let already = 0
  let failed = 0
  let deviceBlocked = false

  for (const account of accounts) {
    const rowBase = { accountId: account.accountId, accountName: account.accountName || null }
    if (!force && doneIds.has(account.accountId)) {
      rows.push({ ...rowBase, status: 'already', source: 'local-state' })
      already += 1
      continue
    }
    if (!doFetch) {
      rows.push({ ...rowBase, status: 'failed', error: 'this Node runtime has no global fetch(); pass fetchImpl' })
      failed += 1
      errors.push('this Node runtime has no global fetch()')
      continue
    }
    const deviceId = traeCheckinDeviceId(account.accountId)

    const status = await traeCheckinRequest(account, TRAE_CHECKIN_STATUS_PATH, deviceId, doFetch)
    if (!status.ok) {
      rows.push({ ...rowBase, status: 'failed', error: status.error })
      failed += 1
      errors.push(status.error)
      continue
    }
    const payload = isPlainObject(status.payload) ? status.payload : {}
    const businessCode = typeof payload.code === 'number' ? payload.code : 0
    if (businessCode !== 0) {
      const message = typeof payload.message === 'string' ? payload.message.slice(0, 160) : ''
      rows.push({ ...rowBase, status: 'failed', code: businessCode, error: message || `code ${businessCode}` })
      failed += 1
      errors.push(message || `code ${businessCode}`)
      continue
    }
    const credits = numberOrZero(payload.credits)
    if (payload.checked_in === true) {
      rows.push({ ...rowBase, status: 'already', credit: credits })
      doneIds.add(account.accountId)
      already += 1
      continue
    }
    if (payload.enable === false) {
      rows.push({ ...rowBase, status: 'disabled', error: '该账号未开启签到' })
      continue
    }

    // Trae can blacklist a derived device id for the day and answer `9074` ("too many
    // participants"). Rotate to a fresh id (attempt 1..3, salted with the sweep's failure
    // round) and immediately resend the claim; stop on any answer other than `9074`.
    const retryRound = numberOrZero(base.failures)
    let claimDeviceId = deviceId
    let claim
    let claimPayload
    let claimCode
    let claimMessage
    for (let attempt = 0; attempt <= 3; attempt += 1) {
      if (attempt > 0) claimDeviceId = traeCheckinDeviceId(account.accountId, attempt, retryRound)
      claim = await traeCheckinRequest(account, TRAE_CHECKIN_CLAIM_PATH, claimDeviceId, doFetch)
      if (!claim.ok) break
      claimPayload = isPlainObject(claim.payload) ? claim.payload : {}
      claimCode = typeof claimPayload.code === 'number' ? claimPayload.code : 0
      claimMessage = typeof claimPayload.message === 'string' ? claimPayload.message.slice(0, 160) : ''
      if (claimCode !== TRAE_CHECKIN_BUSY) break
    }
    if (!claim.ok) {
      rows.push({ ...rowBase, status: 'failed', error: claim.error })
      failed += 1
      errors.push(claim.error)
      continue
    }
    if (claimCode === 0) {
      rows.push({ ...rowBase, status: 'claimed', credit: credits })
      doneIds.add(account.accountId)
      claimed += 1
      continue
    }
    if (claimCode === TRAE_CHECKIN_DEVICE_ALREADY) {
      // This device already took today's reward (another account): nothing left for the day.
      rows.push({ ...rowBase, status: 'already', code: claimCode, error: claimMessage || '本机今天已领取过签到奖励' })
      doneIds.add(account.accountId)
      deviceBlocked = true
      already += 1
      continue
    }
    rows.push({
      ...rowBase,
      status: 'failed',
      code: claimCode,
      busy: claimCode === TRAE_CHECKIN_BUSY,
      error: claimMessage || `code ${claimCode}`,
    })
    failed += 1
    errors.push(claimMessage || `code ${claimCode}`)
  }

  const progressed = claimed + already > 0
  const failures = progressed ? 0 : base.failures + (failed > 0 ? 1 : 0)
  const state = {
    day,
    doneAccountIds: [...doneIds],
    scopeSize: accounts.length,
    failures,
    deviceBlocked,
    lastAttemptAtMs: Date.now(),
    ...errors.length ? { lastError: String(errors[0]) } : {},
  }
  let writeError
  try {
    writeTraeCheckinState(stateFile, state)
  } catch (error) {
    writeError = messageOf(error)
  }

  return {
    ok: failed === 0 && writeError === undefined,
    route: 'trae',
    day,
    claimed,
    already,
    failed,
    rows,
    accountCount: accounts.length,
    stateFile,
    failures,
    deviceBlocked,
    ...state.lastError === undefined ? {} : { lastError: state.lastError },
    ...writeError === undefined ? {} : { error: writeError },
  }
}

/**
 * Resolve the Doubao connector's own `doubaoSignin()`.
 *
 * The bundled module is minified, so exports cannot be addressed by name from the outside —
 * but a function declaration keeps its name, which makes `function.name` the reliable handle.
 * Reusing the connector's own sign-in (instead of re-implementing the campaign request here)
 * is deliberate: the campaign code, the `aid` query shape and the cookie header are the
 * upstream's business, and they change when Doubao rotates the promotion.
 */
async function resolveDoubaoSignin(doubaoLibDir) {
  const dir = String(doubaoLibDir || '').trim()
  if (!dir) return { error: 'doubaoLibDir is required' }
  let names
  try {
    names = fs.readdirSync(dir)
  } catch (error) {
    return { error: `读取豆包连接器目录失败（${messageOf(error)}）` }
  }
  for (const name of names) {
    if (!name.endsWith('.js') || name.startsWith('cli-') || name === 'bin.js') continue
    const file = path.join(dir, name)
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    if (!/function\s+doubaoSignin\s*\(/.test(text)) continue
    try {
      const module = await import(pathToFileURL(file).href)
      for (const value of Object.values(module)) {
        if (typeof value === 'function' && value.name === 'doubaoSignin') return { fn: value, file }
      }
    } catch (error) {
      return { error: `加载豆包签到模块失败（${messageOf(error)}）` }
    }
  }
  return { error: '未加载豆包 Cookie 会话（未找到 dsh-connect-doubao 的签到模块）' }
}

/** Readable Chinese explanations for the connector's machine-readable failure reasons. */
const DOUBAO_REASON_TEXT = Object.freeze({
  login_expired: '登录已过期，请重新登录豆包',
  campaign_changed: '活动已换期，请更新豆包连接器',
  network_error: '网络不可达',
  upstream_error: '上游返回异常',
})

/**
 * One human-readable Doubao failure sentence. The raw `reason` / `detail` are kept on the
 * result beside it, so a panel can explain the failure without losing the wire diagnosis.
 */
function doubaoFailureError(reason, detail) {
  const base = DOUBAO_REASON_TEXT[reason] || (reason || '豆包签到失败')
  return detail ? `${base}：${detail}` : base
}

/** The single browser-session row the panel renders for Doubao. */
function doubaoRow(outcome) {
  const row = {
    route: 'doubao',
    accountId: 'doubao',
    accountName: '豆包（浏览器会话）',
    status: outcome.status,
  }
  return outcome.ok
    ? { ...row, credit: outcome.rewardAmount }
    : { ...row, error: outcome.error }
}

/** Numeric counters EVERY check-in route must expose so `runAllCheckins` can sum them. */
function doubaoCounters(outcome) {
  if (!outcome.ok) return { claimed: 0, already: 0, failed: 1 }
  return outcome.status === 'already'
    ? { claimed: 0, already: 1, failed: 0 }
    : { claimed: 1, already: 0, failed: 0 }
}

/**
 * Sign in to the Doubao daily campaign, when this machine has a Doubao session at all.
 *
 * The connector's own scheduler stops for the day once the reward is taken, and stops on a
 * failure the clock cannot fix (expired session, risk challenge). The same rule is applied
 * here: a day already recorded `signed` / `already` is not asked again unless `force`.
 *
 * @param {{ dshHome?: string, doubaoLibDir?: string, fetchImpl?: Function, force?: boolean }} [options]
 * @returns {Promise<object>}
 */
export async function runDoubaoCheckin({ dshHome, doubaoLibDir, fetchImpl, force = false } = {}) {
  const home = String(dshHome || '').trim()
  const day = checkinDayBeijing()
  if (!home) {
    const outcome = { ok: false, status: 'unavailable', error: 'dshHome is required' }
    return {
      ok: false,
      route: 'doubao',
      day,
      done: false,
      status: outcome.status,
      stateFile: null,
      ...doubaoCounters(outcome),
      rows: [doubaoRow(outcome)],
      error: outcome.error,
    }
  }
  const stateFile = path.join(home, DOUBAO_CHECKIN_STATE_FILE)
  const previous = readJsonDocumentFile(stateFile)
  const sameDay = !!previous && previous.day === day
  if (!force && sameDay && (previous.status === 'signed' || previous.status === 'already')) {
    const cached = {
      ok: true,
      status: previous.status,
      // Nothing was claimed during THIS run: a cached day is an "already" for the sweep.
      counters: { claimed: 0, already: 1, failed: 0 },
      rewardAmount: typeof previous.rewardAmount === 'number' ? previous.rewardAmount : undefined,
    }
    return {
      ok: true,
      route: 'doubao',
      day,
      done: true,
      status: previous.status,
      stateFile,
      lastAttemptAtMs: typeof previous.lastAttemptAtMs === 'number' ? previous.lastAttemptAtMs : null,
      ...cached.counters,
      rows: [doubaoRow(cached)],
      ...cached.rewardAmount === undefined ? {} : { rewardAmount: cached.rewardAmount },
    }
  }

  let outcome = { ok: false, status: 'unavailable', error: '' }
  const resolved = await resolveDoubaoSignin(doubaoLibDir)
  if (typeof resolved.fn !== 'function') {
    outcome = { ok: false, status: 'unavailable', error: resolved.error || '未加载豆包 Cookie 会话' }
  } else {
    try {
      const result = await resolved.fn()
      if (result && result.ok === true) {
        outcome = {
          ok: true,
          status: result.alreadySigned === true ? 'already' : 'signed',
          rewardAmount: numberOrZero(result.rewardAmount),
          day: typeof result.date === 'string' && result.date !== '' ? result.date : day,
        }
      } else {
        const reason = String((result && result.reason) || '')
        const detail = typeof result?.detail === 'string' && result.detail !== '' ? result.detail : undefined
        outcome = {
          ok: false,
          status: 'failed',
          error: doubaoFailureError(reason, detail),
          ...reason === '' ? {} : { reason },
          ...detail === undefined ? {} : { detail },
        }
      }
    } catch (error) {
      outcome = { ok: false, status: 'failed', error: messageOf(error) }
    }
  }

  const atMs = Date.now()
  const state = {
    day,
    status: outcome.status,
    lastAttemptAtMs: atMs,
    ...outcome.rewardAmount === undefined ? {} : { rewardAmount: outcome.rewardAmount },
    ...outcome.error ? { lastError: outcome.error } : {},
  }
  let writeError
  try {
    writeJsonDocumentFile(stateFile, state)
  } catch (error) {
    writeError = messageOf(error)
  }
  return {
    ok: outcome.ok,
    route: 'doubao',
    day,
    done: outcome.status === 'signed' || outcome.status === 'already',
    status: outcome.status,
    stateFile,
    lastAttemptAtMs: atMs,
    ...doubaoCounters(outcome),
    rows: [doubaoRow(outcome)],
    ...outcome.rewardAmount === undefined ? {} : { rewardAmount: outcome.rewardAmount },
    ...outcome.reason === undefined ? {} : { reason: outcome.reason },
    ...outcome.detail === undefined ? {} : { detail: outcome.detail },
    ...outcome.error ? { error: outcome.error } : {},
    ...writeError === undefined ? {} : { writeError },
  }
}

/** How many WorkBuddy accounts a vault home holds for cn (cheap directory count). */
function countWorkbuddyVaultAccounts(home) {
  try {
    return fs.readdirSync(path.join(home, WORKBUDDY_VAULT_DIRNAME, 'cn'))
      .filter((name) => /^[0-9a-f]{24}\.json$/.test(name)).length
  } catch {
    return 0
  }
}

/** How many usable Trae accounts a credential file holds. */
function countTraeCredentialAccounts(home) {
  const document = readJsonDocumentFile(path.join(home, TRAE_CREDENTIAL_FILENAME))
  const rows = document && Array.isArray(document.credentials) ? document.credentials : []
  return rows.filter((row) => isPlainObject(row) && (vaultString(row.accessToken) ?? vaultString(row.token)) !== undefined).length
}

/** One channel's day summary from its stored state plus the accounts it currently holds. */
function summarizeCheckinRoute({ state, day, totalCount }) {
  const liveTotal = Number.isFinite(totalCount) && totalCount > 0 ? Math.trunc(totalCount) : 0
  const sameDay = !!state && state.day === day
  const doneIds = sameDay ? state.doneAccountIds : []
  const scope = Math.max(sameDay && state.scopeSize > 0 ? state.scopeSize : 0, liveTotal)
  const doneCount = Math.min(doneIds.length, scope)
  return {
    day,
    doneCount,
    totalCount: scope,
    done: scope > 0 && doneCount >= scope,
    lastAttemptAtMs: sameDay ? state.lastAttemptAtMs ?? null : null,
    lastError: sameDay && state.lastError ? state.lastError : null,
  }
}

/**
 * Today's check-in state for all three channels, read from disk only (no network).
 *
 * `done` per channel means "every account this channel currently holds is done for the day".
 * A channel with nothing to sign in answers `done: true` with `available: false` — the panel
 * should not show a Doubao row as pending on a machine that never signed in to Doubao.
 *
 * @param {{ dshHome?: string }} [options]
 * @returns {{ ok: boolean, day: string, checkedAtMs: number,
 *   routes: Record<string, object>, doneCount: number, totalCount: number,
 *   allDone: boolean, pendingRoutes: string[], error?: string }}
 */
export function getCheckinStatus({ dshHome } = {}) {
  const home = String(dshHome || '').trim()
  const day = checkinDayBeijing()
  const checkedAtMs = Date.now()
  if (!home) {
    return { ok: false, day, checkedAtMs, routes: {}, doneCount: 0, totalCount: 0, allDone: false, pendingRoutes: [], error: 'dshHome is required' }
  }

  const workbuddy = summarizeCheckinRoute({
    state: readCheckinState(path.join(home, WORKBUDDY_CHECKIN_STATE_FILE)),
    day,
    totalCount: countWorkbuddyVaultAccounts(home),
  })
  const trae = summarizeCheckinRoute({
    state: readCheckinState(path.join(home, TRAE_CHECKIN_STATE_FILE)),
    day,
    totalCount: countTraeCredentialAccounts(home),
  })

  const doubaoState = readJsonDocumentFile(path.join(home, DOUBAO_CHECKIN_STATE_FILE))
  const doubaoAvailable = fs.existsSync(DOUBAO_CREDENTIAL_FILE)
  const doubaoSameDay = !!doubaoState && doubaoState.day === day
  const doubaoStatus = doubaoSameDay && typeof doubaoState.status === 'string' ? doubaoState.status : null
  const doubaoDone = doubaoStatus === 'signed' || doubaoStatus === 'already'
  const doubao = {
    day,
    doneCount: doubaoDone ? 1 : 0,
    totalCount: doubaoAvailable ? 1 : 0,
    // Nothing to sign in for is not "pending": it is out of scope for the day.
    done: doubaoAvailable ? doubaoDone : true,
    available: doubaoAvailable,
    status: doubaoStatus,
    lastAttemptAtMs: doubaoSameDay && typeof doubaoState.lastAttemptAtMs === 'number' ? doubaoState.lastAttemptAtMs : null,
    lastError: doubaoSameDay && typeof doubaoState.lastError === 'string' ? doubaoState.lastError : null,
  }

  const routes = { workbuddy, trae, doubao }
  const pendingRoutes = CHECKIN_ROUTES.filter((route) => !routes[route].done)
  const doneCount = CHECKIN_ROUTES.reduce((sum, route) => sum + routes[route].doneCount, 0)
  const totalCount = CHECKIN_ROUTES.reduce((sum, route) => sum + routes[route].totalCount, 0)
  return {
    ok: true,
    day,
    checkedAtMs,
    routes,
    doneCount,
    totalCount,
    allDone: pendingRoutes.length === 0,
    pendingRoutes,
  }
}

// ---------- live check-in probe (status endpoints only, never the claim endpoint) ----------
//
// `getCheckinStatus` above answers "what does the disk say", which is the right question for the
// 6 h sweep and for the offline panel. It is the WRONG question right after a manual check-in in
// another client (or on another machine): the local progress file would still say "pending" while
// the upstream already granted the reward. `probeCheckinStatus` therefore asks each channel's own
// STATUS endpoint — the same one its desktop plugin polls — and mirrors what it confirms into the
// very progress files the claim sweep writes, so the two views cannot drift apart.
//
// The CLAIM endpoint is deliberately never called here: probing a status must not be able to
// consume the day's reward, which is what makes `probe: true` safe to run on every panel poll.

/** Sanitise a probe `routes` argument: unknown / duplicate names are dropped, empty means all. */
function probeRouteList(value) {
  if (!Array.isArray(value) || !value.length) return CHECKIN_ROUTES.slice()
  const out = []
  for (const raw of value) {
    const key = String(raw || '').trim().toLowerCase()
    if (CHECKIN_ROUTES.includes(key) && !out.includes(key)) out.push(key)
  }
  return out.length ? out : CHECKIN_ROUTES.slice()
}

/** One day's done-id set: what was already recorded plus what the upstream just confirmed. */
function mergeDoneIds(previous, confirmed) {
  const out = new Set(Array.isArray(previous) ? previous : [])
  for (const id of confirmed) out.add(id)
  return [...out]
}

/** The same-day baseline of one channel's progress file (`{ day, doneAccountIds, … }`). */
function sameDayBase(previous, day) {
  return previous && previous.day === day
    ? previous
    : { day, doneAccountIds: [], scopeSize: 0, failures: 0, lastAttemptAtMs: null }
}

/**
 * Probe WorkBuddy's daily check-in for every vault account.
 *
 * Only `WORKBUDDY_CHECKIN_STATUS_PATH` is called. `today_checked_in === true` is written into
 * `.workbuddy-auto-checkin.cn.json` through {@link writeWorkbuddyCheckinState}, so the connector's
 * own `regions.cn` reader and this module agree on the day.
 *
 * @param {{ home: string, day: string, doFetch: Function|null }} context
 * @returns {Promise<object>} one route report (`{ ok, route, day, doneCount, totalCount, done, rows }`)
 */
async function probeWorkbuddyRoute({ home, day, doFetch }) {
  const stateFile = path.join(home, WORKBUDDY_CHECKIN_STATE_FILE)
  const base = sameDayBase(readCheckinState(stateFile), day)
  const { accounts } = workbuddyCheckinAccounts(home)
  const rows = []
  const confirmed = []
  const errors = []
  let failed = 0

  for (const account of accounts) {
    const rowBase = { accountId: account.accountId, accountName: account.accountName }
    if (!doFetch) {
      rows.push({ ...rowBase, status: 'unknown', error: 'this Node runtime has no global fetch(); pass fetchImpl' })
      failed += 1
      errors.push('this Node runtime has no global fetch()')
      continue
    }
    // STATUS ONLY: no claim call, so a probe can never spend the reward.
    const status = await workbuddyCheckinRequest(account, WORKBUDDY_CHECKIN_STATUS_PATH, doFetch)
    if (!status.ok) {
      rows.push({ ...rowBase, status: 'failed', error: status.error })
      failed += 1
      errors.push(status.error)
      continue
    }
    const data = isPlainObject(status.data) ? status.data : {}
    const credit = numberOrZero(data.today_credit)
    const streakDays = numberOrZero(data.streak_days)
    if (data.today_checked_in === true) {
      rows.push({ ...rowBase, status: 'already', checkedIn: true, credit, streakDays })
      confirmed.push(account.accountId)
      continue
    }
    if (data.active === false) {
      rows.push({ ...rowBase, status: 'disabled', checkedIn: false, error: '该账号当前没有可参与的签到活动' })
      continue
    }
    rows.push({ ...rowBase, status: 'pending', checkedIn: false, credit, streakDays })
  }

  const doneAccountIds = mergeDoneIds(base.doneAccountIds, confirmed)
  const progressed = doneAccountIds.length > 0
  const failures = progressed ? 0 : base.failures + (failed > 0 ? 1 : 0)
  const state = {
    day,
    doneAccountIds,
    scopeSize: accounts.length,
    failures,
    lastAttemptAtMs: Date.now(),
    ...errors.length ? { lastError: String(errors[0]) } : {},
  }
  let writeError
  try {
    writeWorkbuddyCheckinState(stateFile, state)
  } catch (error) {
    writeError = messageOf(error)
  }

  const totalCount = accounts.length
  const doneCount = Math.min(doneAccountIds.length, totalCount)
  return {
    ok: failed === 0 && writeError === undefined,
    route: 'workbuddy',
    day,
    doneCount,
    totalCount,
    done: totalCount > 0 && doneCount >= totalCount,
    rows,
    accountCount: totalCount,
    stateFile,
    ...errors.length ? { lastError: String(errors[0]) } : {},
    ...writeError === undefined ? {} : { error: writeError },
  }
}

/**
 * Probe Trae's daily check-in for every credential.
 *
 * `x-device-id` is sent exactly like the claim sweep: the upstream keys "this device already took
 * today's reward" on it, so a status read without it cannot see an already-claimed day.
 * `checked_in === true` is mirrored into `.trae-auto-checkin.cn.json`; the claim endpoint is never
 * called.
 *
 * @param {{ home: string, day: string, doFetch: Function|null }} context
 * @returns {Promise<object>} one route report (`{ ok, route, day, doneCount, totalCount, done, rows }`)
 */
async function probeTraeRoute({ home, day, doFetch }) {
  const stateFile = path.join(home, TRAE_CHECKIN_STATE_FILE)
  const base = sameDayBase(readCheckinState(stateFile), day)
  const document = readJsonDocumentFile(path.join(home, TRAE_CREDENTIAL_FILENAME))
  const stored = document && Array.isArray(document.credentials) ? document.credentials : []
  const accounts = []
  const seen = new Set()
  for (const entry of stored) {
    const edition = isPlainObject(entry) && typeof entry.edition === 'string' && entry.edition !== '' ? entry.edition : 'cn'
    const account = normalizeTraeAccount(entry, { edition })
    if (!account || seen.has(account.accountId)) continue
    seen.add(account.accountId)
    accounts.push(account)
  }

  const rows = []
  const confirmed = []
  const errors = []
  let failed = 0

  for (const account of accounts) {
    const rowBase = { accountId: account.accountId, accountName: account.accountName || null }
    if (!doFetch) {
      rows.push({ ...rowBase, status: 'unknown', error: 'this Node runtime has no global fetch(); pass fetchImpl' })
      failed += 1
      errors.push('this Node runtime has no global fetch()')
      continue
    }
    const deviceId = traeCheckinDeviceId(account.accountId)
    const status = await traeCheckinRequest(account, TRAE_CHECKIN_STATUS_PATH, deviceId, doFetch)
    if (!status.ok) {
      rows.push({ ...rowBase, status: 'failed', error: status.error })
      failed += 1
      errors.push(status.error)
      continue
    }
    const payload = isPlainObject(status.payload) ? status.payload : {}
    const businessCode = typeof payload.code === 'number' ? payload.code : 0
    if (businessCode !== 0) {
      const message = typeof payload.message === 'string' ? payload.message.slice(0, 160) : ''
      rows.push({ ...rowBase, status: 'failed', code: businessCode, error: message || `code ${businessCode}` })
      failed += 1
      errors.push(message || `code ${businessCode}`)
      continue
    }
    const credits = numberOrZero(payload.credits)
    if (payload.checked_in === true) {
      rows.push({ ...rowBase, status: 'already', checkedIn: true, credit: credits })
      confirmed.push(account.accountId)
      continue
    }
    if (payload.enable === false) {
      rows.push({ ...rowBase, status: 'disabled', checkedIn: false, error: '该账号未开启签到' })
      continue
    }
    rows.push({ ...rowBase, status: 'pending', checkedIn: false, credit: credits })
  }

  const doneAccountIds = mergeDoneIds(base.doneAccountIds, confirmed)
  const progressed = doneAccountIds.length > 0
  const failures = progressed ? 0 : base.failures + (failed > 0 ? 1 : 0)
  const state = {
    day,
    doneAccountIds,
    scopeSize: accounts.length,
    failures,
    deviceBlocked: false,
    lastAttemptAtMs: Date.now(),
    ...errors.length ? { lastError: String(errors[0]) } : {},
  }
  let writeError
  try {
    writeTraeCheckinState(stateFile, state)
  } catch (error) {
    writeError = messageOf(error)
  }

  const totalCount = accounts.length
  const doneCount = Math.min(doneAccountIds.length, totalCount)
  return {
    ok: failed === 0 && writeError === undefined,
    route: 'trae',
    day,
    doneCount,
    totalCount,
    done: totalCount > 0 && doneCount >= totalCount,
    rows,
    accountCount: totalCount,
    stateFile,
    ...errors.length ? { lastError: String(errors[0]) } : {},
    ...writeError === undefined ? {} : { error: writeError },
  }
}

/**
 * Doubao's check-in has no status endpoint this module can reach (the campaign is only known to
 * the connector's own sign-in), so the probe is a LOCAL read: is there a sealed browser session,
 * and what did the last signed attempt record for today. `doubaoLibDir` only says whether the
 * connector is installed — nothing is imported and no browser is launched.
 */
function probeDoubaoRoute({ home, day, doubaoLibDir }) {
  const stateFile = path.join(home, DOUBAO_CHECKIN_STATE_FILE)
  const state = readJsonDocumentFile(stateFile)
  const available = fs.existsSync(DOUBAO_CREDENTIAL_FILE)
  const sameDay = !!state && state.day === day
  const rawStatus = sameDay && typeof state.status === 'string' ? state.status : null
  const done = rawStatus === 'signed' || rawStatus === 'already'
  const rewardAmount = sameDay && typeof state.rewardAmount === 'number' ? state.rewardAmount : null
  const lastError = sameDay && typeof state.lastError === 'string' ? state.lastError : null
  const row = {
    accountId: null,
    accountName: '豆包（浏览器会话）',
    status: available ? (done ? 'already' : (rawStatus === 'failed' ? 'failed' : 'pending')) : 'unavailable',
    checkedIn: done,
    credit: null,
    rewardAmount,
    error: available ? lastError : null,
  }
  const libDir = String(doubaoLibDir || '').trim()
  return {
    ok: true,
    route: 'doubao',
    day,
    doneCount: available && done ? 1 : 0,
    totalCount: available ? 1 : 0,
    // Nothing to sign in for is not "pending" (same rule as getCheckinStatus).
    done: available ? done : true,
    available,
    status: rawStatus,
    rows: [row],
    stateFile,
    source: 'local-state',
    connectorLibDir: libDir || null,
    connectorInstalled: libDir === '' ? null : fs.existsSync(libDir),
    lastAttemptAtMs: sameDay && typeof state.lastAttemptAtMs === 'number' ? state.lastAttemptAtMs : null,
    lastError,
  }
}

/**
 * Today's check-in status measured LIVE: each channel's own status endpoint is asked (never the
 * claim endpoint) and whatever it confirms is written into the same progress files the claim sweep
 * uses, then the merged disk summary is returned with the per-account detail attached.
 *
 * `getCheckinStatus({ dshHome })` keeps its pure "read the disk" meaning — this is the only
 * function of the pair that touches the network, so an offline caller / test keeps working.
 *
 * @param {{ dshHome?: string, routes?: string[], fetchImpl?: Function, doubaoLibDir?: string }} [options]
 * @returns {Promise<{ ok: boolean, day: string, checkedAtMs: number, routes: Record<string, object>,
 *   doneCount: number, totalCount: number, allDone: boolean, pendingRoutes: string[],
 *   probed: true, probeRoutes: Record<string, object>, error?: string }>}
 */
export async function probeCheckinStatus({ dshHome, routes, fetchImpl, doubaoLibDir } = {}) {
  const home = String(dshHome || '').trim()
  const day = checkinDayBeijing()
  const checkedAtMs = Date.now()
  if (!home) {
    return {
      ok: false,
      day,
      checkedAtMs,
      routes: {},
      doneCount: 0,
      totalCount: 0,
      allDone: false,
      pendingRoutes: [],
      probed: true,
      probeRoutes: {},
      error: 'dshHome is required',
    }
  }

  const wanted = probeRouteList(routes)
  const doFetch = resolveFetch(fetchImpl)
  const probeRoutes = {}
  for (const route of wanted) {
    try {
      if (route === 'workbuddy') probeRoutes[route] = await probeWorkbuddyRoute({ home, day, doFetch })
      else if (route === 'trae') probeRoutes[route] = await probeTraeRoute({ home, day, doFetch })
      else probeRoutes[route] = probeDoubaoRoute({ home, day, doubaoLibDir })
    } catch (error) {
      // One channel's probe must never take the others down: it becomes a failed route report.
      probeRoutes[route] = {
        ok: false,
        route,
        day,
        doneCount: 0,
        totalCount: 0,
        done: false,
        rows: [],
        error: messageOf(error),
      }
    }
  }

  // The probe writes are on disk by now, so the disk summary reflects what was just measured.
  const status = getCheckinStatus({ dshHome: home })
  return { ...status, checkedAtMs, probed: true, probeRoutes }
}

// ---------- account removal (WorkBuddy / Trae / QwenWork) ----------
//
// The inverse of the sign-in / pool-insert paths above. Every mutation goes through the same
// atomic (tmp + rename) JSON writer with `hardenFilePermissions`, so a removal can never leave a
// half-written credential store behind. Removing the account a rotation currently points at also
// advances (or clears) that rotation: leaving it pointing at a deleted account would make the next
// dispatch select a credential that no longer exists.

/** Required, trimmed DSH home for the removal helpers. */
function removalHome(dshHome) {
  const home = String(dshHome || '').trim()
  if (!home) throw new Error('dshHome is required')
  return home
}

/** Trimmed identifier; numbers are allowed because some upstream ids arrive numeric. */
function removalId(value) {
  if (value === undefined || value === null) return ''
  return String(value).trim()
}

/**
 * Best-effort deletion of the shared WorkBuddy vault entries of one account.
 *
 * The pool id and the vault file stem are normally the same (both are 24-hex ids), but a pool
 * written by the OAuth path uses a `wb_...` id while the vault uses the identity hash. Deleting by
 * file name AND by the `accountId` inside each document covers both spellings; a missing directory
 * or a corrupt sibling is simply skipped (this cleanup must never fail the pool removal).
 */
function deleteWorkbuddyVaultEntries(home, accountId, identities = []) {
  const deleted = []
  const wanted = new Set(identities.filter((value) => typeof value === 'string' && value !== ''))
  for (const region of WORKBUDDY_VAULT_REGIONS) {
    const dir = path.join(home, WORKBUDDY_VAULT_DIRNAME, region)
    let names
    try { names = fs.readdirSync(dir) } catch { continue }
    for (const name of names) {
      const file = path.join(dir, name)
      if (name === `${accountId}.json`) {
        try { fs.unlinkSync(file); deleted.push(file) } catch { /* best effort */ }
        continue
      }
      if (!/^[0-9a-f]{24}\.json$/.test(name)) continue
      try {
        const document = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
        if (!isPlainObject(document)) continue
        // The OAuth path names the vault file by identity hash while the pool id is `wb_...`, so a
        // removed account may only be nameable through the uin / uid / nickname it carried.
        const identity = vaultStableIdentity(isPlainObject(document.account) ? document.account : {})
        const byIdentity = wanted.has(identity)
          || wanted.has(vaultString(document.account && document.account.uid))
          || wanted.has(vaultString(document.account && document.account.uin))
        if (vaultString(document.accountId) !== accountId && !byIdentity) continue
        fs.unlinkSync(file)
        deleted.push(file)
      } catch { /* an unreadable sibling is not this account's problem */ }
    }
  }
  return deleted
}

/**
 * Remove ONE account from `<dshHome>/.workbuddy-pool.cn.json` (and its shared vault entry).
 *
 * Both the array and the map `accounts` layout are accepted, and every row naming `accountId` is
 * removed (a re-import may have left duplicates). When the removed account was the one named by
 * `rotation`, the next usable account is activated and persisted; with nothing left usable the
 * rotation record is cleared instead of pointing at a deleted account.
 *
 * @param {{ dshHome?: string, accountId?: string }} [options]
 * @returns {{ ok: boolean, removed: boolean, accountId: string, remainingCount: number,
 *   rotatedTo: string|null, poolFile?: string, vaultFiles?: string[], error?: string }}
 */
export function removeWorkbuddyAccount({ dshHome, accountId } = {}) {
  const home = removalHome(dshHome)
  const target = removalId(accountId)
  if (target === '') throw new Error('removeWorkbuddyAccount: accountId is required')

  const poolFile = path.join(home, '.workbuddy-pool.cn.json')
  const document = readJsonDocumentFile(poolFile) || {}
  const rotationBefore = readPoolRotation(poolFile)

  let removedCount = 0
  let remainingRows = []
  const removedIdentities = []
  const collectIdentity = (row) => {
    if (!isPlainObject(row)) return
    for (const key of ['uin', 'uid', 'nickname']) {
      const value = vaultString(row[key])
      if (value !== undefined) removedIdentities.push(value)
    }
  }
  if (Array.isArray(document.accounts)) {
    document.accounts = document.accounts.filter((row) => {
      const id = isPlainObject(row) ? vaultString(row.accountId) : undefined
      if (id !== undefined && id === target) { removedCount += 1; collectIdentity(row); return false }
      return true
    })
    remainingRows = document.accounts.slice()
  } else if (isPlainObject(document.accounts)) {
    const next = {}
    for (const [key, row] of Object.entries(document.accounts)) {
      const id = vaultString(isPlainObject(row) ? row.accountId : undefined) ?? key
      if (id === target) { removedCount += 1; collectIdentity(row); continue }
      next[key] = row
    }
    document.accounts = next
    remainingRows = Object.values(next)
  }
  // The credit cache is keyed by account id; a stale entry would keep a removed account visible.
  if (isPlainObject(document.credits)) delete document.credits[target]
  document.updatedAt = new Date().toISOString()
  writeJsonDocumentFile(poolFile, document)

  const vaultFiles = deleteWorkbuddyVaultEntries(home, target, removedIdentities)

  let rotatedTo = null
  if (rotationBefore && rotationBefore.accountId === target) {
    const best = selectBestPoolAccount({ poolFile })
    if (best.ok && best.accountId) {
      writePoolRotation(poolFile, best.accountId)
      rotatedTo = best.accountId
    } else {
      // No usable account remains: clear the record rather than keep a dangling id.
      const fresh = readJsonDocumentFile(poolFile) || {}
      delete fresh.rotation
      writeJsonDocumentFile(poolFile, fresh)
    }
  }

  return {
    ok: true,
    removed: removedCount > 0,
    accountId: target,
    remainingCount: remainingRows.length,
    rotatedTo,
    poolFile,
    vaultFiles,
  }
}

/**
 * Stable Trae account id of one stored credential, including the edition the caller may not pass.
 * Mirrors `traeAccountId()` / `normalizeTraeAccount()` so an `trae_<sha256>` id can be matched even
 * when the stored row itself has no `accountId` field.
 */
function traeAccountIdOfStoredRow(row) {
  if (!isPlainObject(row)) return ''
  const edition = typeof row.edition === 'string' && row.edition.trim() !== '' ? row.edition.trim() : 'cn'
  const account = normalizeTraeAccount(row, { edition })
  return account ? account.accountId : ''
}

/** Filter the ids a Trae check-in progress file records for accounts that are gone. */
function cleanTraeCheckinState(home, removedIds, removedCount) {
  const stateFile = path.join(home, TRAE_CHECKIN_STATE_FILE)
  const state = readJsonDocumentFile(stateFile)
  if (!state) return null
  let changed = false
  for (const key of ['doneAccountIds', 'done']) {
    if (!Array.isArray(state[key])) continue
    const next = state[key].filter((raw) => {
      const id = vaultString(raw)
      return id === undefined || !removedIds.has(id)
    })
    if (next.length !== state[key].length) { state[key] = next; changed = true }
  }
  if (typeof state.scopeSize === 'number') {
    state.scopeSize = Math.max(0, state.scopeSize - removedCount)
    changed = true
  }
  if (!changed) return null
  writeJsonDocumentFile(stateFile, state)
  return stateFile
}

/**
 * Keep `<routesDir>/trae.yml` in sync after credentials are removed: the `dsh-connect-trae`
 * entry's per-edition pool (`config.regions.<edition>.pool.memberAccountIds`) and the active
 * account (`config.accounts.<edition>`) must never point at an account that no longer exists.
 * Returns true when the YAML was actually changed (missing file / entry is a silent no-op).
 */
function syncTraeRoutesAfterRemoval(routesDir, remainingRows, removedBareIds) {
  if (!routesDir) return false
  const traeYmlFile = path.join(routesDir, 'trae.yml')
  if (!fs.existsSync(traeYmlFile)) return false

  // Bare ids of the accounts that survived the removal, grouped by edition. Stored rows may be
  // keyed by `accountId` (`trae_<24hex>`) or carry no accountId at all — derive the latter.
  const validByEdition = new Map()
  for (const row of remainingRows) {
    if (!isPlainObject(row)) continue
    const edition = typeof row.edition === 'string' && row.edition.trim() !== '' ? row.edition.trim() : 'cn'
    const stored = vaultString(row.accountId)
    const derived = traeAccountIdOfStoredRow(row)
    const bare = (stored || derived || '').replace(/^trae_/, '')
    if (!/^[0-9a-fA-F]{24}$/.test(bare) || removedBareIds.has(bare)) continue
    if (!validByEdition.has(edition)) validByEdition.set(edition, [])
    validByEdition.get(edition).push(bare)
  }

  const nodeValue = (node) => {
    if (node && typeof node === 'object' && 'value' in node) return node.value
    return node
  }
  const isBareId = (value) => {
    const bare = vaultString(nodeValue(value))?.replace(/^trae_/, '') || ''
    return /^[0-9a-fA-F]{24}$/.test(bare)
  }

  try {
    return withRoutesLockSync(routesDir, () => updateYamlDocument(traeYmlFile, (doc) => {
      const contents = doc.contents
      if (!contents || !Array.isArray(contents.items)) return false
      const match = (node) => node && typeof node.get === 'function'
        && /(^|-)dsh-connect-trae$/.test(String(node.get('id') || ''))
      let entry = null
      for (const item of contents.items) {
        if (!item || typeof item.get !== 'function') continue
        if (match(item)) { entry = item; break }
        const insert = item.get('insert', true)
        if (insert && Array.isArray(insert.items)) {
          entry = insert.items.find(match) || null
          if (entry) break
        } else if (insert && match(insert)) {
          entry = insert
          break
        }
      }
      if (!entry) return false

      const config = entry.get('config', true)
      if (!config || typeof config.get !== 'function') return false
      const regions = config.get('regions', true)
      if (!regions || typeof regions.get !== 'function') return false
      let changed = false

      // For every edition present in the pool, keep only surviving bare ids (plus any id that
      // was never removed, so hand-maintained entries are preserved).
      for (const pair of regions.items) {
        if (!pair) continue
        const edition = String(pair.key && pair.key.value !== undefined ? pair.key.value : pair.key || '')
        const region = pair.value
        if (!region || typeof region.get !== 'function') continue
        const pool = region.get('pool', true)
        if (!pool || typeof pool.get !== 'function') continue
        const members = pool.get('memberAccountIds', true)
        if (!members || !Array.isArray(members.items)) continue
        const valid = validByEdition.get(edition) || []
        const nextIds = []
        for (const member of members.items) {
          const raw = member && member.value
          const bare = isBareId(raw) ? String(raw).replace(/^trae_/, '') : ''
          if (bare && removedBareIds.has(bare)) continue
          if (bare) { if (!nextIds.includes(bare)) nextIds.push(bare) }
          else if (raw !== undefined && raw !== null) nextIds.push(raw)
        }
        for (const bare of valid) {
          if (!nextIds.some((id) => isBareId(id) && String(id).replace(/^trae_/, '') === bare)) nextIds.push(bare)
        }
        if (JSON.stringify(nextIds) !== JSON.stringify(members.items.map((n) => n && n.value))) {
          while (members.items.length) members.delete(0)
          for (const id of nextIds) members.add(doc.createNode(id))
          changed = true
        }
      }

      // Advance the active account when it was removed; clear the key when nothing is left.
      const accounts = config.get('accounts', true)
      if (accounts && typeof accounts.get === 'function') {
        for (const edition of validByEdition.keys()) {
          const current = nodeValue(accounts.get(edition, true))
          const currentBare = isBareId(current) ? String(current).replace(/^trae_/, '') : ''
          if (!currentBare || !removedBareIds.has(currentBare)) continue
          const valid = validByEdition.get(edition) || []
          if (valid.length) accounts.set(edition, doc.createNode(valid[0]))
          else accounts.delete(edition)
          changed = true
        }
      }

      return changed ? undefined : false
    })).changed
  } catch (err) {
    console.warn(`[connector-auth] 同步 ${traeYmlFile} 失败: ${messageOf(err)}`)
    return false
  }
}

/**
 * Remove one (or several duplicated) Trae accounts from `<dshHome>/.trae-auth.cn.json`.
 *
 * A row matches when its `userId` equals `userId` OR its stored / derived account id equals
 * `accountId` (`trae_<sha256 first 24>`). All rows of an account that share its userId are removed
 * together — the local client used to append a fresh row on every token refresh. The removed ids
 * are also dropped from `.trae-auto-checkin.cn.json` so the daily sweep cannot count an account
 * that no longer exists as "already checked in".
 *
 * @param {{ dshHome?: string, routesDir?: string, userId?: string, accountId?: string }} [options]
 * @returns {{ ok: boolean, removed: boolean, userId: string|null, accountId: string|null,
 *   remainingCount: number, credentialFile?: string, removedAccountIds?: string[],
 *   stateFile?: string|null, error?: string }}
 */
export function removeTraeAccount({ dshHome, routesDir, userId, accountId } = {}) {
  const home = removalHome(dshHome)
  const wantedUserId = removalId(userId)
  const wantedAccountId = removalId(accountId)
  if (wantedUserId === '' && wantedAccountId === '') {
    throw new Error('removeTraeAccount: 需要提供 userId 或 accountId')
  }

  const credentialFile = path.join(home, TRAE_CREDENTIAL_FILENAME)
  const document = readJsonDocumentFile(credentialFile) || {}
  const rows = Array.isArray(document.credentials) ? document.credentials : []
  const matched = new Set()
  const userIds = new Set()

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (!isPlainObject(row)) continue
    const rowUserId = vaultString(row.userId) ?? vaultString(row.user_id) ?? ''
    const derived = traeAccountIdOfStoredRow(row)
    const storedId = vaultString(row.accountId) ?? derived
    const byUserId = wantedUserId !== '' && rowUserId === wantedUserId
    const byAccountId = wantedAccountId !== ''
      && (storedId === wantedAccountId || derived === wantedAccountId)
    if (!byUserId && !byAccountId) continue
    matched.add(index)
    if (rowUserId !== '') userIds.add(rowUserId)
  }
  // Legacy duplicates may carry the same userId without an accountId: clean them in the same pass.
  if (userIds.size) {
    rows.forEach((row, index) => {
      const rowUserId = isPlainObject(row) ? (vaultString(row.userId) ?? vaultString(row.user_id) ?? '') : ''
      if (rowUserId !== '' && userIds.has(rowUserId)) matched.add(index)
    })
  }

  const removedIds = new Set()
  for (const index of matched) {
    const row = rows[index]
    const storedId = vaultString(isPlainObject(row) ? row.accountId : undefined)
    if (storedId !== undefined) removedIds.add(storedId)
    const derived = traeAccountIdOfStoredRow(row)
    if (derived !== '') removedIds.add(derived)
  }

  const remaining = rows.filter((_, index) => !matched.has(index))
  let stateFile = null
  let routesFile = null
  if (matched.size) {
    document.credentials = remaining
    document.updatedAt = new Date().toISOString()
    writeJsonDocumentFile(credentialFile, document)
    stateFile = cleanTraeCheckinState(home, removedIds, removedIds.size)
    if (routesDir) {
      const removedBareIds = new Set(
        [...removedIds].map((id) => String(id).replace(/^trae_/, '')).filter((id) => /^[0-9a-fA-F]{24}$/.test(id)),
      )
      if (removedBareIds.size && syncTraeRoutesAfterRemoval(routesDir, remaining, removedBareIds)) {
        routesFile = path.join(routesDir, 'trae.yml')
      }
    }
  }

  return {
    ok: true,
    removed: matched.size > 0,
    userId: wantedUserId === '' ? null : wantedUserId,
    accountId: wantedAccountId === '' ? null : wantedAccountId,
    remainingCount: remaining.length,
    credentialFile,
    removedAccountIds: [...removedIds],
    stateFile,
    routesFile,
  }
}

/** Atomic read-modify-write of `.credentials.yaml` for the QwenWork removal path. */
function modifyQwenworkCredentialsFile({ home, yamlMod, mutate }) {
  const file = path.join(home, '.credentials.yaml')
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') : ''
  const parsed = text === '' ? null : yamlMod.parse(text)
  const document = isPlainObject(parsed) ? parsed : {}
  const records = isPlainObject(document.records) ? document.records : {}
  mutate(records)
  document.records = records

  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  let backupFile = null
  if (fs.existsSync(file)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    backupFile = `${file}.bak-${stamp}`
    try { fs.copyFileSync(file, backupFile) } catch { backupFile = null }
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, yamlMod.stringify(document), { encoding: 'utf8', mode: 0o600 })
  hardenFilePermissions(tmp)
  fs.renameSync(tmp, file)
  return { file, backupFile }
}

/**
 * Remove one QwenWork account from `<dshHome>/.qwenwork-pool.json`, optionally scoped to a site.
 *
 * When the removed account was the one holding a site's `.credentials.yaml` slot, the healthiest
 * remaining account of that site is activated through the SAME `{ kind: 'grant', payload }` record
 * the login path writes; when the site has no account left, that record is removed entirely. Both
 * the pool and the YAML file are written atomically with hardened permissions.
 *
 * @param {{ dshHome?: string, siteId?: string, accountId?: string }} [options]
 * @returns {Promise<{ ok: boolean, removed: boolean, siteId: string|null, accountId: string,
 *   remainingCount: number, rotatedTo: string|null, rotatedToBySite?: object,
 *   credentialFile?: string|null, error?: string }>}
 */
export async function removeQwenworkAccount({ dshHome, siteId, accountId } = {}) {
  const home = removalHome(dshHome)
  const target = removalId(accountId)
  if (target === '') throw new Error('removeQwenworkAccount: accountId is required')
  const wantedSite = removalId(siteId) === '' ? '' : normalizeQwenworkSiteId(siteId)
  if (wantedSite === '') throw new Error(`siteId 必须是 'cn' 或 'intl'（收到 '${siteId}'）`)

  const pool = readQwenworkPool({ dshHome: home })
  const removedRows = pool.accounts.filter((row) => {
    const matchesId = row.accountId === target || qwenworkAccountKey(row.siteId, row.accountId) === target
    return matchesId && (wantedSite === '' || row.siteId === wantedSite)
  })
  const removedBySite = new Map()
  for (const row of removedRows) {
    if (!removedBySite.has(row.siteId)) removedBySite.set(row.siteId, new Set())
    removedBySite.get(row.siteId).add(row.accountId)
  }

  // A rotation that names a removed account must not survive, even if no replacement is found.
  const nextPool = { ...pool, rotation: { ...pool.rotation }, accounts: [] }
  const removedSet = new Set(removedRows)
  for (const row of pool.accounts) {
    if (removedSet.has(row)) continue
    nextPool.accounts.push(row)
  }
  const yamlSites = []
  for (const [site, ids] of removedBySite) {
    const activeKey = pool.rotation[site]
    const activeId = activeKey ? qwenworkRotationAccountId(activeKey, site) : ''
    if (ids.has(activeId)) {
      delete nextPool.rotation[site]
      yamlSites.push(site)
    }
  }

  // Load the YAML module BEFORE touching any file: without it the credentials slot cannot be
  // kept in sync, so fail cleanly instead of leaving the pool and the slot disagreeing.
  let yamlMod = null
  if (yamlSites.length) {
    try { yamlMod = await import('yaml') } catch (error) {
      return { ok: false, removed: false, siteId: wantedSite === '' ? null : wantedSite, accountId: target, remainingCount: pool.accounts.length, rotatedTo: null, error: messageOf(error) }
    }
  }

  writeQwenworkPool({ dshHome: home, pool: nextPool })

  const rotatedToBySite = {}
  let credentialFile = null
  if (yamlSites.length) {
    const fresh = readQwenworkPool({ dshHome: home })
    for (const site of yamlSites) {
      const best = selectBestQwenworkAccount({ pool: fresh, siteId: site, excludeAccountIds: [...removedBySite.get(site)] })
      const siteId = site
      if (best.ok && best.payload) {
        const payload = { ...best.payload, schemaVersion: best.payload.schemaVersion >= 3 ? best.payload.schemaVersion : 3, siteId: site }
        const written = modifyQwenworkCredentialsFile({
          home,
          yamlMod,
          mutate: (records) => { records[`llm-qwenwork/${site}`] = { kind: 'grant', payload } },
        })
        credentialFile = written.file
        fresh.rotation[site] = qwenworkAccountKey(site, best.accountId)
        rotatedToBySite[site] = best.accountId
      } else {
        const written = modifyQwenworkCredentialsFile({
          home,
          yamlMod,
          mutate: (records) => { delete records[`llm-qwenwork/${site}`] },
        })
        credentialFile = written.file
        delete fresh.rotation[site]
        rotatedToBySite[site] = null
      }
    }
    writeQwenworkPool({ dshHome: home, pool: fresh })
  }

  const rotatedTo = Object.values(rotatedToBySite).find((value) => value !== null) ?? null
  return {
    ok: true,
    removed: removedRows.length > 0,
    siteId: wantedSite === '' ? null : wantedSite,
    accountId: target,
    remainingCount: nextPool.accounts.length,
    rotatedTo,
    rotatedToBySite,
    ...credentialFile === null ? {} : { credentialFile },
  }
}
