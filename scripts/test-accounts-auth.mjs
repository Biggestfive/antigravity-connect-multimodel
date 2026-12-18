#!/usr/bin/env node
// Native connector sign-in tests — no DSH desktop app, no network, no real browser:
//   1. WorkBuddy browser OAuth: state -> pending poll -> token -> account profile/JWT merge,
//      including the region binding and the "profile endpoint answers empty" fallback.
//   2. Trae local client: AES-128-CBC storage.json decryption, candidate scanning, import
//      callback, tamper detection (sha512 integrity) and de-duplication.
//   3. server.mjs over stdio: neon_dsh_state / deepseek_accounts expose the new actions and
//      really run them (trae sync import + full WorkBuddy account persistence).
//   7. QwenWork native PKCE device flow: the exact authorisation URL per site, the
//      nonce/challenge check on the poll, and the credential record written to
//      .credentials.yaml.
//   8. QwenWork multi-account pool: the `{ kind: 'grant', payload }` record (schemaVersion 3, no
//      updatedAt), the second login archiving the first account instead of replacing it,
//      selectBest / rotate, and the manual qwenworkSwitchAccount / qwenwork_switch actions.
import { spawn } from 'node:child_process'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import {
  checkinDayBeijing,
  decryptTraeStorageValue,
  fetchWorkbuddyAccountCredits,
  getCheckinStatus,
  normalizeQwenworkSiteId,
  openExternalUrl,
  probeCheckinStatus,
  qwenworkAccountIdOf,
  qwenworkAccountKey,
  qwenworkDevicePoll,
  qwenworkDeviceStart,
  qwenworkPoolAccountRow,
  readQwenworkPool,
  readLocalTraeDesktopLogins,
  readWorkbuddyVaultAccounts,
  removeQwenworkAccount,
  removeTraeAccount,
  removeWorkbuddyAccount,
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
} from '../src/accounts/connector-auth.mjs'
// Shared connector stores (.trae-auth.cn.json / .workbuddy-pool.cn.json / .workbuddy-accounts.json)
// are written in the upstream PLAINTEXT format: the external dsh-connect-* connectors read these
// files directly and cannot decrypt a `dpapi:v1:` envelope. Only the plugin-owned .qwenwork-pool.json
// protects its tokens, so that one is read back through `unprotectSecret` when checking raw bytes.
import { unprotectSecret } from '../src/accounts/secret-store.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(__dirname, '..')
const serverPath = path.join(pluginRoot, 'server.mjs')
const routerPath = path.join(pluginRoot, 'src', 'mcp', 'tool-router.mjs')

const TRAE_AUTH_STORAGE_KEY = 'iCubeAuthInfo://icube.cloudide'

let failures = 0
function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg)
}
function step(title) {
  console.log('\n=== ' + title + ' ===')
}
function ok(msg) {
  console.log('[OK] ' + msg)
}
function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
}
function writeJson(file, document) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(document, null, 2) + '\n', 'utf8')
}

// A token in a shared connector file must be byte-for-byte plaintext — a `dpapi:v1:` envelope here
// would make the external connector see an empty/signed-out account. This assertion fails on any
// accidental encryption of a field the external connector needs to read.
function plainSecret(actual, expected, label) {
  assert(typeof actual === 'string' && actual === expected,
    label + ': expected raw plaintext ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual))
}

// ---------- shared fixtures ----------

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.test-signature`
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  }
}

// ---------- 1. WorkBuddy browser OAuth ----------

async function testWorkbuddyOAuth() {
  step('1. WorkBuddy browser OAuth (start -> pending -> done, JWT + profile merge)')

  const jwt = makeJwt({ sub: 'jwt-sub-1', uin: '900123', exp: Math.floor(Date.now() / 1000) + 3600 })
  const jwtOnly = makeJwt({ sub: 'jwt-sub-2', nickname: 'JWT昵称', uin: '777' })
  const seen = { state: [], token: 0, profile: [] }
  let phase = 'pending'
  let profileMode = 'full'
  let activeJwt = jwt

  const fetchImpl = async (url, init = {}) => {
    if (url === 'https://www.codebuddy.cn/v2/plugin/auth/state?platform=workbuddy'
      || url === 'https://www.workbuddy.ai/v2/plugin/auth/state?platform=workbuddy') {
      seen.state.push(url)
      assert(init.method === 'POST', 'auth/state must be POST')
      assert(init.body === '{}', 'auth/state body must be an empty JSON object')
      return jsonResponse({ code: 0, data: { state: 'state-abc' } })
    }
    if (url.includes('/v2/plugin/auth/token?state=')) {
      seen.token += 1
      if (phase === 'pending') return jsonResponse({ code: 0, data: {} })
      if (phase === 'unauthorized') return jsonResponse({ code: 401, msg: 'not yet' })
      return jsonResponse({ code: 0, data: { accessToken: activeJwt, refreshToken: 'refresh-1', expiresIn: 3600 } })
    }
    if (url.endsWith('/v2/plugin/account') || url.endsWith('/v2/plugin/login/account')) {
      seen.profile.push(url)
      assert(init.headers.Authorization === `Bearer ${activeJwt}`, 'profile request carries the bearer token')
      if (profileMode === 'empty') return jsonResponse({ code: 12151, data: {} })
      if (url.endsWith('/v2/plugin/account')) {
        return jsonResponse({ code: 0, data: { uid: 'uid-1', nickname: '主账号' } })
      }
      return jsonResponse({ code: 0, data: {} })
    }
    throw new Error('unexpected fetch: ' + url)
  }

  // -- start (browser suppressed) --
  const started = await workbuddyOAuthStart({ region: 'cn', openBrowser: false, fetchImpl })
  assert(started.ok === true, 'oauth start ok')
  assert(typeof started.loginId === 'string' && started.loginId.startsWith('wbo_'), 'loginId is a wbo_ id')
  assert(started.region === 'cn', 'region echoed back')
  assert(started.expiresIn === 600, 'session expires in 600s')
  assert(started.browserOpened === false, 'openBrowser:false does not launch a browser')
  assert(started.verificationUri === 'https://www.codebuddy.cn/login?state=state-abc', 'fallback verificationUri is /login?state=')
  assert(seen.state[0] === 'https://www.codebuddy.cn/v2/plugin/auth/state?platform=workbuddy', 'CN billing base used for region=cn')
  ok('oauth start issued a state, a sign-in URL and a loginId (browser suppressed)')

  // -- pending -> unauthorized -> done --
  const pending = await workbuddyOAuthPoll({ loginId: started.loginId, fetchImpl })
  assert(pending.ok === true && pending.done === false, 'empty token payload stays pending')
  phase = 'unauthorized'
  const notYet = await workbuddyOAuthPoll({ loginId: started.loginId, fetchImpl })
  assert(notYet.ok === true && notYet.done === false, 'non-zero upstream code stays pending')
  phase = 'done'

  let callbackAccount = null
  const done = await workbuddyOAuthPoll({
    loginId: started.loginId,
    fetchImpl,
    onAccount: (account) => { callbackAccount = account },
  })
  assert(done.ok === true && done.done === true, 'authorised poll completes')
  assert(callbackAccount && callbackAccount.accessToken === jwt, 'onAccount receives the FULL record (accessToken)')
  assert(callbackAccount.refreshToken === 'refresh-1', 'onAccount receives refreshToken')
  assert(callbackAccount.uid === 'uid-1', 'uid taken from the profile endpoint')
  assert(done.account.uid === 'uid-1' && done.account.nickname === '主账号', 'profile uid/nickname parsed')
  assert(done.account.uin === '900123', 'uin recovered from the JWT payload')
  assert(done.account.expiresAtMs > Date.now() + 3000e3, 'expiresAtMs derived from expiresIn')
  assert(done.account.hasRefreshToken === true, 'masked account reports the refresh token presence')
  assert(typeof done.account.accessTokenMasked === 'string', 'masked preview present')
  assert(!('accessToken' in done.account) && !('refreshToken' in done.account), 'poll result never returns a raw token')
  assert(seen.profile[0].endsWith('/v2/plugin/account'), '/account is tried before the legacy endpoint')
  assert(seen.token === 3, 'one token request per poll')
  ok('pending -> done transition, profile/JWT identity merge, onAccount persisted the full record')

  // -- a completed session is gone --
  const afterDone = await workbuddyOAuthPoll({ loginId: started.loginId, fetchImpl })
  assert(afterDone.ok === false && afterDone.done === true, 'poll after completion is terminal')
  assert(/会话/.test(afterDone.error), 'terminal error explains the session is gone')
  ok('a completed login session is dropped and reported as terminal')

  // -- empty profile endpoints fall back to the JWT claims --
  profileMode = 'empty'
  activeJwt = jwtOnly
  phase = 'done'
  const started2 = await workbuddyOAuthStart({ region: 'global', openBrowser: false, fetchImpl })
  assert(started2.ok === true, 'oauth start ok (global)')
  assert(started2.verificationUri === 'https://www.workbuddy.ai/login?state=state-abc', 'global billing base used for region=global')
  assert(seen.state[1] === 'https://www.workbuddy.ai/v2/plugin/auth/state?platform=workbuddy', 'global state endpoint')

  const mismatch = await workbuddyOAuthPoll({ loginId: started2.loginId, region: 'cn', fetchImpl })
  assert(mismatch.ok === false && mismatch.done === true, 'a region mismatch is refused before any I/O')
  assert(/区域/.test(mismatch.error), 'region mismatch error explains the wrong tab')

  const done2 = await workbuddyOAuthPoll({ loginId: started2.loginId, fetchImpl })
  assert(done2.ok === true && done2.done === true, 'global poll completes')
  assert(done2.account.uid === 'jwt-sub-2', 'empty profile falls back to the JWT sub')
  assert(done2.account.nickname === 'JWT昵称', 'empty profile falls back to the JWT nickname')
  assert(done2.account.region === 'global', 'account records the region it was issued for')
  ok('empty /account + /login/account falls back to JWT claims; region binding enforced')

  // -- browser launcher: protocol validation + platform command lines --
  let protocolError = null
  try { openExternalUrl('file:///etc/passwd') } catch (err) { protocolError = err }
  assert(protocolError && /http\/https/.test(protocolError.message), 'openExternalUrl rejects file: URLs')
  let emptyError = null
  try { openExternalUrl('') } catch (err) { emptyError = err }
  assert(emptyError && /url/.test(emptyError.message), 'openExternalUrl rejects an empty url')

  const launches = []
  const spawnImpl = (cmd, args, opts) => {
    launches.push({ cmd, args, opts })
    return { unref() {}, on() {} }
  }
  // A real WorkBuddy/codebuddy OAuth URL: the `&` between query params is exactly what
  // `cmd /c start` used to eat, truncating the sign-in URL at "state=abc".
  const oauthUrl = 'https://www.codebuddy.cn/login?state=abc&platform=workbuddy'
  const win = openExternalUrl(oauthUrl, { platform: 'win32', spawnImpl })
  assert(win.ok === true && win.launcher === 'powershell.exe', 'windows launcher prefers powershell.exe Start-Process')
  assert(launches.length === 1, 'the preferred windows launcher is the only one spawned when it works')
  assert(launches[0].cmd === 'powershell.exe', 'windows never spawns cmd.exe for a URL (and never needs a fallback here)')
  const winArgs = launches[0].args
  assert(winArgs.includes('-NoProfile') && winArgs.includes('-NonInteractive'), 'powershell runs without profile or interaction')
  assert(winArgs[winArgs.length - 2] === '-Command', 'powershell receives one -Command script')
  assert(
    winArgs[winArgs.length - 1] === `Start-Process -FilePath '${oauthUrl}'`,
    'powershell gets the OAuth url as a quoted literal, so `-Command` cannot split it at `&`',
  )
  assert(winArgs[winArgs.length - 1].includes('&') && winArgs[winArgs.length - 1].includes('platform=workbuddy'), 'the `&` query separator survives (no shell re-parsing)')
  assert(launches[0].opts.detached === true && launches[0].opts.stdio === 'ignore', 'launcher is detached and silent')
  assert(launches[0].opts.windowsHide !== true, 'windowsHide is not set (it can suppress the browser window)')

  // A URL may legitimately contain a quote (href keeps it); it must be doubled inside the
  // PowerShell literal instead of terminating it early.
  const quotedCalls = []
  const quotedSpawn = (cmd, args) => {
    quotedCalls.push({ cmd, args })
    return { unref() {}, on() {} }
  }
  const apostropheUrl = "https://example.com/a'b?x=1&y=2"
  const apostrophe = openExternalUrl(apostropheUrl, { platform: 'win32', spawnImpl: quotedSpawn })
  assert(apostrophe.ok === true && apostrophe.launcher === 'powershell.exe', 'a url containing an apostrophe still launches via powershell.exe')
  assert(quotedCalls.length === 1, 'no fallback needed for the apostrophe url')
  const expectedLiteral = `Start-Process -FilePath '${apostropheUrl.replace(/'/g, "''")}'`
  assert(
    quotedCalls[0].args[quotedCalls[0].args.length - 1] === expectedLiteral,
    'an apostrophe in the url is doubled for the PowerShell literal',
  )
  assert(!quotedCalls[0].args[quotedCalls[0].args.length - 1].endsWith(`a'b'`), 'the literal does not terminate at the embedded quote')

  // -- powershell.exe unavailable -> rundll32.exe FileProtocolHandler fallback --
  const dwCalls = []
  const dwSpawn = (cmd, args, opts) => {
    dwCalls.push({ cmd, args, opts })
    if (cmd === 'powershell.exe') throw new Error('spawn powershell.exe ENOENT')
    return { unref() {}, on() {} }
  }
  const dwFallback = openExternalUrl(oauthUrl, { platform: 'win32', spawnImpl: dwSpawn })
  assert(dwFallback.ok === true && dwFallback.launcher === 'rundll32.exe', 'a throwing powershell.exe falls back to rundll32.exe')
  assert(dwCalls.length === 2 && dwCalls[0].cmd === 'powershell.exe' && dwCalls[1].cmd === 'rundll32.exe', 'rundll32 is only spawned after powershell.exe throws')
  assert(dwCalls[1].args.length === 2, 'rundll32 receives exactly two args (entry point + url)')
  assert(dwCalls[1].args[0] === 'url.dll,FileProtocolHandler', 'rundll32 gets the FileProtocolHandler entry point')
  assert(dwCalls[1].args[1] === oauthUrl, 'the OAuth url is passed through verbatim to rundll32, `&` included')
  assert(dwCalls[1].opts.detached === true && dwCalls[1].opts.stdio === 'ignore', 'the rundll32 fallback is detached and silent')
  assert(dwCalls[1].opts.windowsHide !== true, 'the rundll32 fallback also keeps the browser window visible')

  // -- powershell.exe + rundll32.exe unavailable -> explorer.exe last resort --
  const exCalls = []
  const exSpawn = (cmd, args, opts) => {
    exCalls.push({ cmd, args, opts })
    if (cmd === 'powershell.exe' || cmd === 'rundll32.exe') throw new Error(`spawn ${cmd} ENOENT`)
    return { unref() {}, on() {} }
  }
  const exFallback = openExternalUrl(oauthUrl, { platform: 'win32', spawnImpl: exSpawn })
  assert(exFallback.ok === true && exFallback.launcher === 'explorer.exe', 'a throwing rundll32.exe falls back to explorer.exe')
  assert(exCalls.length === 3, 'the last resort is only reached after both earlier launchers threw')
  assert(
    exCalls.map((call) => call.cmd).join(',') === 'powershell.exe,rundll32.exe,explorer.exe',
    'the windows launcher order is powershell.exe -> rundll32.exe -> explorer.exe',
  )
  assert(exCalls[2].args.length === 1 && exCalls[2].args[0] === oauthUrl, 'explorer.exe receives the url as its only argument')
  assert(exCalls[2].opts.detached === true && exCalls[2].opts.stdio === 'ignore', 'the explorer fallback is detached and silent')
  assert(exCalls[2].opts.windowsHide !== true, 'the explorer fallback also keeps the browser window visible')

  // -- every windows launcher throwing is reported, not thrown --
  const deadCalls = []
  const deadSpawn = (cmd, args, opts) => {
    deadCalls.push({ cmd, args, opts })
    throw new Error(`spawn ${cmd} ENOENT`)
  }
  const dead = openExternalUrl(oauthUrl, { platform: 'win32', spawnImpl: deadSpawn })
  assert(dead.ok === false && /ENOENT/.test(dead.error), 'all windows launchers failing is reported as ok:false')
  assert(dead.launcher === 'explorer.exe', 'the reported launcher is the last one tried')
  assert(deadCalls.length === 3, 'all three windows launchers were attempted')
  ok('win32 launcher order: powershell.exe -> rundll32.exe -> explorer.exe, url never shell-parsed, failures reported')

  const mac = openExternalUrl('https://example.com/', { platform: 'darwin', spawnImpl })
  assert(mac.launcher === 'open' && launches[1].cmd === 'open' && launches[1].args[0] === 'https://example.com/', 'macOS launcher is open')
  assert(launches[1].opts.windowsHide !== true, 'macOS launcher is not window-hidden')
  const linux = openExternalUrl('https://example.com/', { platform: 'linux', spawnImpl })
  assert(linux.launcher === 'xdg-open' && launches[2].args[0] === 'https://example.com/', 'linux launcher is xdg-open')
  assert(launches[2].opts.windowsHide !== true, 'linux launcher is not window-hidden')
  const broken = openExternalUrl('https://example.com/', { platform: 'linux', spawnImpl: () => { throw new Error('no xdg-open') } })
  assert(broken.ok === false && /no xdg-open/.test(broken.error), 'a missing launcher is reported, not thrown')
  ok('browser launcher: http(s)-only, powershell.exe first on win32 (rundll32 / explorer fallbacks, never cmd), open / xdg-open elsewhere, no windowsHide, failures reported')
}

// ---------- 2. Trae local client decryption + sync ----------

// Trae's exact salt halves (kept as literal copies on purpose: this test must not import
// the module's encryption path, or a symmetric bug in it would still pass).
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

/** Encrypt a plaintext the way the Trae client stores it in storage.json. */
function traeEncryptStorageValue(plaintext) {
  const salt = Buffer.from(SALT_A.map((value, i) => value ^ (SALT_B[i] || 0)))
  const body = Buffer.from(plaintext, 'utf8')
  const digest = createHash('sha512').update(body).digest()
  const random = randomBytes(32)
  const first = createHash('sha512').update(random).digest()
  const derived = createHash('sha512').update(Buffer.concat([first, salt])).digest()
  const cipher = createCipheriv('aes-128-cbc', derived.subarray(0, 16), derived.subarray(16, 32))
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([digest, body])), cipher.final()])
  return Buffer.concat([Buffer.from([116, 99, 5, 16, 0, 0]), random, encrypted]).toString('base64')
}

function writeTraeStorage({ appData, appName, credential }) {
  const dir = path.join(appData, appName, 'User', 'globalStorage')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'storage.json')
  const value = traeEncryptStorageValue(JSON.stringify(credential))
  fs.writeFileSync(file, JSON.stringify({ [TRAE_AUTH_STORAGE_KEY]: value }, null, 2), 'utf8')
  return file
}

async function testTraeSync() {
  step('2. Trae local client: decrypt storage.json and import the signed-in account')

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-trae-sync-'))
  const home = path.join(root, 'home')
  const appData = path.join(root, 'AppData', 'Roaming')
  const env = { APPDATA: appData }
  const token = 'trae-token-cn-1f2e3d4c'
  const credential = {
    token,
    refreshToken: 'trae-refresh-1',
    userId: '70001',
    host: 'https://api.trae.cn',
    expiredAt: Date.now() + 86400e3,
    account: { username: 'trae-cn-user', tenant_id: 0 },
    userRegion: { region: 'cn' },
  }

  try {
    const storageFile = writeTraeStorage({ appData, appName: 'Trae CN', credential })
    assert(fs.existsSync(storageFile), 'fixture storage.json written')

    // -- decrypt round-trip --
    const encoded = JSON.parse(fs.readFileSync(storageFile, 'utf8'))[TRAE_AUTH_STORAGE_KEY]
    const plaintext = JSON.parse(decryptTraeStorageValue(encoded))
    assert(plaintext.token === token, 'decryptTraeStorageValue recovers the token')
    assert(plaintext.account.username === 'trae-cn-user', 'decryptTraeStorageValue recovers the account block')
    ok('AES-128-CBC + sha512 storage value decrypts back to the original credential JSON')

    // -- scan + import --
    const scanned = readLocalTraeDesktopLogins({ platform: 'win32', home, env })
    assert(scanned.ok === true && scanned.accounts.length === 1, 'candidate scan found exactly one account')
    assert(scanned.searchedPaths.some((p) => p.endsWith(path.join('Trae CN', 'User', 'globalStorage', 'storage.json'))), 'Trae CN storage.json is a searched candidate')
    assert(scanned.foundPaths.length === 1, 'the readable storage file is reported as found')

    const imported = []
    const sync = await traeSyncDesktop({
      platform: 'win32',
      home,
      env,
      onImport: async (account) => { imported.push(account) },
    })
    assert(sync.ok === true && sync.error === null, 'sync reports ok')
    assert(sync.importedCount === 1 && imported.length === 1, 'one account imported')
    assert(imported[0].token === token && imported[0].accessToken === token, 'import callback carries token and accessToken')
    assert(imported[0].accountName === 'trae-cn-user', 'accountName from account.username')
    assert(imported[0].host === 'https://api.trae.cn', 'host preserved')
    assert(imported[0].userId === '70001', 'userId preserved')
    assert(imported[0].edition === 'cn' && imported[0].source === 'desktop', 'edition/source recorded')
    assert(imported[0].refreshToken === 'trae-refresh-1', 'refreshToken preserved')
    assert(imported[0].expiresAtMs > Date.now(), 'expiry preserved')
    assert(sync.accounts[0].accessTokenMasked && !('accessToken' in sync.accounts[0]), 'sync result masks the token')
    ok('traeSyncDesktop decrypted storage.json, matched the candidate path and imported the account')

    // -- two spellings of the same edition must not import twice --
    writeTraeStorage({ appData, appName: 'trae-cn', credential })
    const twice = await traeSyncDesktop({ platform: 'win32', home, env, onImport: () => {} })
    assert(twice.foundPaths.length === 2, 'both storage spellings were read')
    assert(twice.importedCount === 1, 'the same account is de-duplicated across spellings')
    ok('the same account reachable through two directory spellings is imported once')

    // -- a tampered ciphertext must fail the integrity check, not import garbage --
    const dir = path.join(appData, 'Trae CN', 'User', 'globalStorage')
    const good = JSON.parse(fs.readFileSync(path.join(dir, 'storage.json'), 'utf8'))[TRAE_AUTH_STORAGE_KEY]
    const raw = Buffer.from(good, 'base64')
    raw[raw.length - 1] = raw[raw.length - 1] ^ 0xff
    fs.writeFileSync(path.join(dir, 'storage.json'), JSON.stringify({ [TRAE_AUTH_STORAGE_KEY]: raw.toString('base64') }), 'utf8')
    fs.rmSync(path.join(appData, 'trae-cn'), { recursive: true, force: true })

    let integrityError = null
    try { decryptTraeStorageValue(raw.toString('base64')) } catch (err) { integrityError = err }
    assert(integrityError, 'tampered ciphertext is rejected')
    assert(/integrity|padding|too short|decrypt/i.test(integrityError.message), 'the rejection is a decryption failure: ' + integrityError.message)

    const tampered = await traeSyncDesktop({ platform: 'win32', home, env, onImport: () => { throw new Error('must not import') } })
    assert(tampered.importedCount === 0, 'nothing imported from a tampered file')
    assert(tampered.ok === false && typeof tampered.error === 'string', 'tampered file reported as an error')
    assert(tampered.warnings.length >= 1, 'the read failure is surfaced as a warning')
    ok('tampered storage.json fails the sha512 integrity check and imports nothing')
  } finally {
    cleanup(root)
  }
}

// ---------- 3a. Trae credential de-duplication ----------

// A Trae re-login / token refresh issues a NEW accessToken for the SAME account. Rows used to be
// keyed by accessToken, so every refresh appended another account and its quota was counted
// twice. These checks pin the identity to userId: one row per account, carrying the newest token,
// including for a file that already holds legacy duplicates.
async function testTraeCredentialDedupe() {
  step('3a. Trae credentials: one row per userId across token refreshes + legacy duplicates')

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-trae-dedupe-'))
  const routesDir = path.join(root, 'routes')
  const dataDir = path.join(root, 'data')
  const dshHome = path.join(root, 'dsh-home')
  const home = path.join(root, 'user-home')
  const appData = path.join(root, 'AppData', 'Roaming')
  for (const dir of [routesDir, dataDir, dshHome, home]) fs.mkdirSync(dir, { recursive: true })
  for (const file of ['channels.json', 'apikey.yml', 'account.yml']) {
    fs.copyFileSync(path.join(pluginRoot, 'routes', file), path.join(routesDir, file))
  }

  const fixtures = { root, routesDir, dataDir, dshHome, home, appData }
  const traeFile = path.join(dshHome, '.trae-auth.cn.json')
  const initRequest = {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'trae-dedupe-test', version: '1.0' } },
  }
  const stateCall = (id, args) => ({ id, method: 'tools/call', params: { name: 'neon_dsh_state', arguments: args } })
  const importTrae = (payload) => runServerSession({
    fixtures,
    requests: [
      initRequest,
      stateCall(2, { action: 'accountsSaveCredential', route: 'trae', credential: JSON.stringify(payload) }),
    ],
  })
  const readTraeFile = () => JSON.parse(fs.readFileSync(traeFile, 'utf8'))

  try {
    // -- the same userId imported twice with two different accessTokens (a refresh) --
    const firstToken = 'trae-dedupe-token-first-0a1b'
    const secondToken = 'trae-dedupe-token-second-2c3d'
    const run1 = await importTrae({
      accessToken: firstToken, userId: '90002', accountName: 'trae-dup-account',
      host: 'https://api.trae.cn', edition: 'cn',
    })
    assert(run1.exit && run1.exit.code === 0, 'server.mjs (import 1) exited cleanly: ' + JSON.stringify(run1.exit) + '\n' + run1.stderr.slice(-2000))
    resultOf(run1, 1)
    const saved1 = resultOf(run1, 2)
    assert(saved1.isError === false, 'the first Trae credential import did not error: ' + textOf(saved1))
    assert(saved1.structuredContent.accountCount === 1, 'the first import reports 1 account (got ' + saved1.structuredContent.accountCount + ')')
    plainSecret(readTraeFile().credentials[0].accessToken, firstToken, 'the first token is on disk as plaintext (connector-readable)')

    const run2 = await importTrae({
      accessToken: secondToken, userId: '90002', accountName: 'trae-dup-account',
      host: 'https://api.trae.cn', edition: 'cn',
    })
    assert(run2.exit && run2.exit.code === 0, 'server.mjs (import 2) exited cleanly: ' + JSON.stringify(run2.exit) + '\n' + run2.stderr.slice(-2000))
    resultOf(run2, 1)
    const saved2 = resultOf(run2, 2)
    assert(saved2.isError === false, 'the second Trae credential import did not error: ' + textOf(saved2))
    assert(saved2.structuredContent.accountCount === 1,
      'a refreshed token for the same userId stays ONE account (got ' + saved2.structuredContent.accountCount + ')')
    const afterRefresh = readTraeFile()
    assert(afterRefresh.credentials.length === 1, 'the file holds exactly one credential row: ' + JSON.stringify(afterRefresh.credentials))
    plainSecret(afterRefresh.credentials[0].accessToken, secondToken, 'the newest accessToken replaced the previous one')
    assert(!afterRefresh.credentials.some((c) => c.accessToken === firstToken), 'the superseded token is gone')
    assert(afterRefresh.credentials[0].userId === '90002', 'the surviving row still names its userId')
    ok('a token refresh for the same userId updates its row instead of appending a duplicate account')

    // -- a legacy file that ALREADY holds two rows for one userId --
    const now = Date.now()
    const legacyOld = 'trae-legacy-token-old-4e5f'
    const legacyNew = 'trae-legacy-token-new-6a7b'
    fs.writeFileSync(traeFile, JSON.stringify({
      version: 1,
      credentials: [
        { accessToken: legacyOld, userId: '90002', accountName: 'trae-dup-account', host: 'https://api.trae.cn', edition: 'cn', expiresAtMs: now + 60e3 },
        { accessToken: legacyNew, userId: '90002', accountName: 'trae-dup-account', host: 'https://api.trae.cn', edition: 'cn', expiresAtMs: now + 3600e3 },
      ],
    }, null, 2) + '\n', 'utf8')

    const readRun = await runServerSession({
      fixtures,
      requests: [
        initRequest,
        stateCall(2, { action: 'accountsList' }),
        { id: 3, method: 'tools/call', params: { name: 'deepseek_quota', arguments: {} } },
      ],
    })
    assert(readRun.exit && readRun.exit.code === 0, 'server.mjs (read) exited cleanly: ' + JSON.stringify(readRun.exit) + '\n' + readRun.stderr.slice(-2000))
    resultOf(readRun, 1)

    const listed = resultOf(readRun, 2)
    const traeInfo = ((listed.structuredContent || {}).accounts || {}).trae || {}
    assert(Array.isArray(traeInfo.accounts) && traeInfo.accounts.length === 1,
      'accountsList reports the duplicated history as ONE Trae account (got ' + JSON.stringify(traeInfo.accounts) + ')')
    assert(traeInfo.accounts[0].userId === '90002', 'the single reported account is the real userId')
    ok('accountsList collapses a legacy duplicated .trae-auth.cn.json to one account')

    const quota = resultOf(readRun, 3)
    const traeQuota = (quota.structuredContent || {}).trae || {}
    assert(traeQuota.accountCount === 1,
      'quotaTrae measures the duplicated history as ONE account (got ' + JSON.stringify({ accountCount: traeQuota.accountCount, error: traeQuota.error }) + ')')
    assert(Array.isArray(traeQuota.accounts) && traeQuota.accounts.length === 1,
      'quotaTrae returns a single per-account measurement (got ' + JSON.stringify(traeQuota.accounts) + ')')
    ok('quotaTrae no longer double-counts a duplicated Trae history')

    // -- the duplicate rows are pruned the next time the file is written (with a backup) --
    const run3 = await importTrae({
      accessToken: 'trae-dedupe-token-third-8c9d', userId: '91003', accountName: 'trae-third-account',
      host: 'https://api.trae.cn', edition: 'cn',
    })
    assert(run3.exit && run3.exit.code === 0, 'server.mjs (import 3) exited cleanly: ' + JSON.stringify(run3.exit) + '\n' + run3.stderr.slice(-2000))
    resultOf(run3, 1)
    const saved3 = resultOf(run3, 2)
    assert(saved3.structuredContent.accountCount === 2,
      'the legacy duplicate pair collapsed next to the new account (got ' + saved3.structuredContent.accountCount + ')')
    const written = readTraeFile()
    assert(written.credentials.length === 2, 'the rewritten file holds two rows: ' + JSON.stringify(written.credentials))
    const dupRow = written.credentials.find((c) => c.userId === '90002') || null
    assert(dupRow, 'the refreshed account kept its row')
    plainSecret(dupRow.accessToken, legacyNew, 'the row with the later expiresAtMs won')
    assert(!written.credentials.some((c) => c.accessToken === legacyOld), 'the stale duplicate row is gone')
    assert(written.credentials.every((c) => c.accessToken), 'no token-less row was written')
    assert(saved3.structuredContent.backupFile && fs.existsSync(saved3.structuredContent.backupFile),
      'the pre-dedupe file was backed up before the atomic rewrite')
    ok('saveConnectorCredential prunes legacy duplicates, keeps the newest row and backs the old file up')
  } finally {
    cleanup(root)
  }
}

// ---------- 3. server.mjs over stdio ----------

// The MCP session is driven through FILES rather than pipes: every request is written up
// front, the server answers into an output file and exits on stdin EOF. The calls below are
// independent of each other, so batching them loses nothing — and file-backed stdio also
// keeps this test runnable inside a sandbox that refuses piped child stdio.
async function runServerSession({ fixtures, requests, timeoutMs = 60000 }) {
  const reqFile = path.join(fixtures.root, 'requests.jsonl')
  const outFile = path.join(fixtures.root, 'responses.jsonl')
  const errFile = path.join(fixtures.root, 'server-stderr.log')
  fs.writeFileSync(reqFile, requests.map((request) => JSON.stringify({ jsonrpc: '2.0', ...request })).join('\n') + '\n', 'utf8')

  const inFd = fs.openSync(reqFile, 'r')
  const outFd = fs.openSync(outFile, 'w')
  const errFd = fs.openSync(errFile, 'w')
  let child
  try {
    child = spawn(process.execPath, [serverPath], {
      stdio: [inFd, outFd, errFd],
      windowsHide: true,
      env: {
        ...process.env,
        // The daily check-in sweep must never claim a REAL reward while a test runs.
        NEON_DSH_AUTO_CHECKIN: '0',
        NEON_DSH_ROUTES: fixtures.routesDir,
        NEON_DSH_DATA_DIR: fixtures.dataDir,
        NEON_DSH_DESKTOP_HOME: fixtures.dshHome,
        APPDATA: fixtures.appData,
        USERPROFILE: fixtures.home,
        HOME: fixtures.home,
        XDG_CONFIG_HOME: path.join(fixtures.home, '.config'),
      },
    })
  } finally {
    // The child owns duplicates of these descriptors now.
    fs.closeSync(inFd)
    fs.closeSync(outFd)
    fs.closeSync(errFd)
  }

  const exit = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      resolve({ timedOut: true })
    }, timeoutMs)
    child.on('error', (error) => { clearTimeout(timer); resolve({ error: String((error && error.message) || error) }) })
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code }) })
  })

  const raw = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : ''
  const responses = new Map()
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    if (message && message.id !== undefined) {
      responses.set(message.id, message.error ? { error: message.error } : message.result)
    }
  }
  const stderr = fs.existsSync(errFile) ? fs.readFileSync(errFile, 'utf8') : ''
  return { responses, stderr, exit }
}

function resultOf(session, id) {
  const found = session.responses.get(id)
  if (!found) {
    throw new Error(`server.mjs did not answer request #${id} (exit=${JSON.stringify(session.exit)})\n${session.stderr.slice(-2000)}`)
  }
  if (found.error) throw new Error(`server.mjs errored on request #${id}: ${JSON.stringify(found.error)}`)
  return found
}

function textOf(result) {
  const content = result && Array.isArray(result.content) ? result.content : []
  return content.map((item) => (item && typeof item.text === 'string' ? item.text : '')).join('\n')
}

async function testServerStdio() {
  step('3. server.mjs over stdio: new neon_dsh_state / deepseek_accounts actions')

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-auth-server-'))
  const routesDir = path.join(root, 'routes')
  const dataDir = path.join(root, 'data')
  const dshHome = path.join(root, 'dsh-home')
  const home = path.join(root, 'user-home')
  const appData = path.join(root, 'AppData', 'Roaming')
  for (const dir of [routesDir, dataDir, dshHome, home]) fs.mkdirSync(dir, { recursive: true })
  for (const file of ['channels.json', 'apikey.yml', 'account.yml']) {
    fs.copyFileSync(path.join(pluginRoot, 'routes', file), path.join(routesDir, file))
  }

  const token = 'trae-server-token-9a8b'
  const credential = {
    token,
    refreshToken: 'trae-server-refresh',
    userId: '90002',
    host: 'https://api.trae.cn',
    expiredAt: Date.now() + 86400e3,
    account: { username: 'trae-coupled-user' },
  }
  // Every layout the child may probe, so this test is platform-agnostic.
  const layouts = [
    path.join(appData, 'Trae CN'),
    path.join(home, 'Library', 'Application Support', 'Trae CN'),
    path.join(home, '.config', 'trae-cn'),
  ]
  for (const base of layouts) {
    const dir = path.join(base, 'User', 'globalStorage')
    fs.mkdirSync(dir, { recursive: true })
    const value = traeEncryptStorageValue(JSON.stringify(credential))
    fs.writeFileSync(path.join(dir, 'storage.json'), JSON.stringify({ [TRAE_AUTH_STORAGE_KEY]: value }), 'utf8')
  }

  const account = {
    route: 'workbuddy',
    accountId: 'wb_test123',
    uid: 'uid-test-1',
    nickname: '测试账号',
    uin: '123456',
    region: 'cn',
    accessToken: 'at-abcdefghijklmnopqrstuvwxyz',
    refreshToken: 'rt-abcdefghijklmnop',
    expiresAtMs: Date.now() + 3600e3,
  }

  const fixtures = { root, routesDir, dataDir, dshHome, home, appData }
  const stateCall = (id, args) => ({ id, method: 'tools/call', params: { name: 'neon_dsh_state', arguments: args } })
  const accountsCall = (id, args) => ({ id, method: 'tools/call', params: { name: 'deepseek_accounts', arguments: args } })
  const initRequest = {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'accounts-auth-test', version: '1.0' } },
  }

  // Two server runs: the file written by the first import is inspected before the second
  // run re-imports the same account (a merge), so "written" and "updated" are both provable.
  const first = await runServerSession({
    fixtures,
    requests: [
      initRequest,
      { id: 2, method: 'tools/list', params: {} },
      // Trae local client sync: real decryption + import through saveConnectorCredential.
      stateCall(3, { action: 'accountsSyncDesktop', route: 'trae' }),
      // Full WorkBuddy account object: every field must survive.
      stateCall(4, { action: 'accountsSaveCredential', route: 'workbuddy', credential: JSON.stringify(account) }),
      // OAuth polling / starting and browser opening: reachable without network or a browser.
      stateCall(5, { action: 'accountsOAuthPoll', route: 'workbuddy', loginId: 'wbo_missing' }),
      stateCall(6, { action: 'accountsOAuthStart', route: 'workbuddy', region: 'mars', openBrowser: false }),
      stateCall(7, { action: 'accountsOpenBrowser', url: 'file:///etc/passwd' }),
      stateCall(8, { action: 'accountsOpenBrowser', url: 'javascript:alert(1)' }),
      stateCall(9, { action: 'accountsOpenBrowser' }),
    ],
  })
  try {
    assert(first.exit && first.exit.code === 0, 'server.mjs (run 1) exited cleanly: ' + JSON.stringify(first.exit) + '\n' + first.stderr.slice(-2000))
    resultOf(first, 1)
    const toolsList = resultOf(first, 2)
    const tools = toolsList.tools || []
    const stateTool = tools.find((t) => t.name === 'neon_dsh_state')
    const accountsTool = tools.find((t) => t.name === 'deepseek_accounts')
    assert(stateTool && accountsTool, 'both account tools are listed')

    const stateActions = stateTool.inputSchema.properties.action.enum
    for (const action of ['accountsOAuthStart', 'accountsOAuthPoll', 'accountsSyncDesktop', 'accountsOpenBrowser']) {
      assert(stateActions.includes(action), `neon_dsh_state action enum includes ${action}`)
    }
    for (const prop of ['region', 'loginId', 'openBrowser', 'url']) {
      assert(stateTool.inputSchema.properties[prop], `neon_dsh_state schema declares ${prop}`)
    }
    const aliasActions = accountsTool.inputSchema.properties.action.enum
    for (const action of ['oauth_start', 'oauth_poll', 'sync_desktop', 'open_browser']) {
      assert(aliasActions.includes(action), `deepseek_accounts action enum includes ${action}`)
    }
    ok('both tool schemas advertise the 4 new actions and their arguments')

    // -- accountsSyncDesktop (trae): real decryption + import through saveConnectorCredential --
    const sync = resultOf(first, 3)
    assert(sync.isError === false, 'accountsSyncDesktop did not error: ' + textOf(sync))
    assert(sync.structuredContent && sync.structuredContent.importedCount >= 1, 'accountsSyncDesktop imported the local account')
    assert(sync.structuredContent.route === 'trae', 'sync reports the trae route')
    assert(Array.isArray(sync.structuredContent.searchedPaths) && sync.structuredContent.searchedPaths.length > 0, 'sync reports searchedPaths')

    const traeFile = path.join(dshHome, '.trae-auth.cn.json')
    assert(fs.existsSync(traeFile), 'Trae credential file written into the effective DSH home')
    assert(sync.structuredContent.credentialFile === traeFile, 'sync returns the credential file it wrote')
    const traeDoc = JSON.parse(fs.readFileSync(traeFile, 'utf8'))
    assert(Array.isArray(traeDoc.credentials) && traeDoc.credentials.length === 1, 'one credential persisted')
    plainSecret(traeDoc.credentials[0].accessToken, token, 'the decrypted token was persisted as plaintext (connector-readable)')
    assert(traeDoc.credentials[0].accountName === 'trae-coupled-user', 'the account name was persisted')
    assert(traeDoc.credentials[0].host === 'https://api.trae.cn', 'the host was persisted')
    ok('neon_dsh_state accountsSyncDesktop decrypted storage.json and wrote the credential file')

    // -- a full WorkBuddy account object keeps every field --
    const savedRes = resultOf(first, 4)
    assert(savedRes.isError === false, 'accountsSaveCredential accepted a full account object')
    const accountsFile = savedRes.structuredContent.accountsFile
    assert(accountsFile && fs.existsSync(accountsFile), 'the full-record file was written')
    assert(accountsFile === path.join(dshHome, '.workbuddy-accounts.json'), 'the full-record file lives in the effective DSH home')
    assert(path.basename(accountsFile) === '.workbuddy-accounts.json', 'the full-record file is .workbuddy-accounts.json')
    assert(savedRes.structuredContent.accountsFileCount === 1, 'the returned record count is 1')
    const accountsDoc = JSON.parse(fs.readFileSync(accountsFile, 'utf8'))
    const row = (accountsDoc.accounts || []).find((item) => item.accountId === 'wb_test123')
    assert(row, 'the account record is stored')
    plainSecret(row.accessToken, account.accessToken, 'accessToken preserved in plaintext')
    plainSecret(row.refreshToken, account.refreshToken, 'refreshToken preserved in plaintext')
    assert(row.uid === 'uid-test-1', 'uid preserved')
    assert(row.nickname === '测试账号', 'nickname preserved')
    assert(row.uin === '123456', 'uin preserved')
    assert(row.expiresAtMs === account.expiresAtMs, 'expiresAtMs preserved')
    assert(row.region === 'cn', 'region preserved')
    ok('saveConnectorCredential keeps the complete WorkBuddy account in .workbuddy-accounts.json')

    // Re-importing the same account must update, not duplicate. A second server run is used
    // so the state written by the first import was already inspected above.
    const second = await runServerSession({
      fixtures,
      requests: [
        initRequest,
        stateCall(2, { action: 'accountsSaveCredential', route: 'workbuddy', credential: JSON.stringify({ ...account, nickname: '重命名账号' }) }),
        // deepseek_accounts aliases hit the same code paths.
        accountsCall(3, { action: 'sync_desktop', route: 'trae' }),
        accountsCall(4, { action: 'oauth_poll', route: 'workbuddy', loginId: 'wbo_missing2' }),
        accountsCall(5, { action: 'oauth_start', route: 'workbuddy', region: 'mars', openBrowser: false }),
        accountsCall(6, { action: 'open_browser', url: 'data:text/html,hi' }),
      ],
    })
    assert(second.exit && second.exit.code === 0, 'server.mjs (run 2) exited cleanly: ' + JSON.stringify(second.exit) + '\n' + second.stderr.slice(-2000))
    resultOf(second, 1)
    const resaved = resultOf(second, 2)
    assert(resaved.isError === false && resaved.structuredContent.accountsFileCount === 1, 're-import kept a single record')
    const againDoc = JSON.parse(fs.readFileSync(accountsFile, 'utf8'))
    assert(againDoc.accounts.length === 1, 're-import updates the existing record')
    assert(againDoc.accounts[0].nickname === '重命名账号', 're-import refreshed the nickname')
    plainSecret(againDoc.accounts[0].accessToken, account.accessToken, 're-import kept the token in plaintext')
    assert(againDoc.accounts[0].uid === 'uid-test-1', 're-import kept the uid')
    ok('a repeated import updates the same record instead of duplicating it')

    // -- accountsOAuthPoll: dispatched, and a missing session is a clean terminal answer --
    const poll = resultOf(first, 5)
    assert(poll.structuredContent && poll.structuredContent.action === 'accountsOAuthPoll', 'accountsOAuthPoll is dispatched')
    assert(poll.structuredContent.done === true && poll.structuredContent.ok === false, 'unknown loginId is a terminal failure')
    assert(/会话/.test(textOf(poll)), 'the error explains the session is unknown')
    ok('neon_dsh_state accountsOAuthPoll is wired (no network needed for an unknown session)')

    // -- accountsOAuthStart: region validation happens before any network call --
    const badRegion = resultOf(first, 6)
    assert(badRegion.isError === true, 'an invalid region is rejected')
    assert(/region/.test(textOf(badRegion)), 'the rejection names the region argument')
    ok('neon_dsh_state accountsOAuthStart validates region without touching the network')

    // -- accountsOpenBrowser: only http(s) may be opened --
    const badUrl = resultOf(first, 7)
    assert(badUrl.isError === true, 'a non-http(s) url is rejected')
    assert(/http\/https/.test(textOf(badUrl)), 'the rejection explains the protocol rule')
    const jsUrl = resultOf(first, 8)
    assert(jsUrl.isError === true, 'a javascript: url is rejected')
    const noTarget = resultOf(first, 9)
    assert(noTarget.isError === true, 'neither url nor a known route is an error')
    ok('neon_dsh_state accountsOpenBrowser refuses unsafe targets')

    // -- deepseek_accounts aliases hit the same code paths --
    const aliasSync = resultOf(second, 3)
    assert(aliasSync.isError === false, 'deepseek_accounts sync_desktop ok: ' + textOf(aliasSync))
    assert(aliasSync.structuredContent.action === 'accountsSyncDesktop', 'sync_desktop maps to accountsSyncDesktop')
    assert(aliasSync.structuredContent.importedCount >= 1, 'sync_desktop imported the account')
    assert(aliasSync.structuredContent.accountCount === 1,
      're-syncing the same Trae userId keeps a single credential row (got ' + aliasSync.structuredContent.accountCount + ')')

    const aliasPoll = resultOf(second, 4)
    assert(aliasPoll.structuredContent.action === 'accountsOAuthPoll', 'oauth_poll maps to accountsOAuthPoll')

    const aliasStart = resultOf(second, 5)
    assert(aliasStart.isError === true, 'oauth_start rejects an invalid region')
    assert(aliasStart.structuredContent.action === 'accountsOAuthStart', 'oauth_start maps to accountsOAuthStart')

    const aliasOpen = resultOf(second, 6)
    assert(aliasOpen.isError === true && /http\/https/.test(textOf(aliasOpen)), 'open_browser refuses a data: url')
    ok('deepseek_accounts oauth_start / oauth_poll / sync_desktop / open_browser all delegate correctly')
  } finally {
    cleanup(root)
  }
}

// ---------- 4. panel / server contract ----------

// Both checks below read the real source and EXECUTE the extracted function against stubs.
// A plain regex would still pass if the action were dropped at runtime; running it proves
// what is actually sent to the host.
function extractFunction(source, signature) {
  const start = source.indexOf(signature)
  if (start < 0) throw new Error(`signature not found in source: ${signature}`)
  // Skip the parameter list first: a destructured parameter (`{ route, url }`) would
  // otherwise be mistaken for the function body.
  const open = source.indexOf('(', start)
  if (open < 0) throw new Error(`parameter list not found: ${signature}`)
  let parens = 0
  let close = -1
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '(') parens += 1
    else if (source[i] === ')') {
      parens -= 1
      if (parens === 0) { close = i; break }
    }
  }
  if (close < 0) throw new Error(`unbalanced parameter list: ${signature}`)
  const begin = source.indexOf('{', close)
  if (begin < 0) throw new Error(`function body not found: ${signature}`)
  let depth = 0
  let mode = null
  let quote = null
  for (let i = begin; i < source.length; i += 1) {
    const ch = source[i]
    const next = source[i + 1]
    if (mode === 'line') { if (ch === '\n') mode = null; continue }
    if (mode === 'block') { if (ch === '*' && next === '/') { mode = null; i += 1 } continue }
    if (mode === 'string') {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) { mode = null; quote = null }
      continue
    }
    if (ch === '/' && next === '/') { mode = 'line'; i += 1; continue }
    if (ch === '/' && next === '*') { mode = 'block'; i += 1; continue }
    if (ch === '"' || ch === "'" || ch === '`') { mode = 'string'; quote = ch; continue }
    if (ch === '{') { depth += 1; continue }
    if (ch === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  throw new Error(`unbalanced function body: ${signature}`)
}

async function testPanelAndServerContract() {
  step('4. panel.html / server.mjs contract: dsAction reaches p.action, open_browser reports browserOpened')

  // -- a) panel.html callAccountsTool must forward the string action into p.action --
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'resources', 'panel.html'), 'utf8')
  const callSource = extractFunction(panelSource, 'async function callAccountsTool(')
  const sent = []
  let dsEnabled = true
  const callAccountsTool = vm.runInNewContext(`(${callSource})`, {
    callServerTool: async (tool, args, timeoutMs) => {
      sent.push({ tool, args, timeoutMs })
      const ok = tool === 'deepseek_accounts' ? dsEnabled : true
      return {
        structuredContent: ok ? { ok: true, tool, action: args.action } : { ok: false, error: tool + ' 未放行' },
      }
    },
    normalizeManageResult: (sc) => (sc && sc.structuredContent) || { ok: false, error: 'empty result' },
  })

  const payload = { url: 'https://www.codebuddy.cn/login?state=abc&platform=workbuddy' }
  await callAccountsTool('open_browser', 'accountsOpenBrowser', payload)
  assert(sent.length === 1 && sent[0].tool === 'deepseek_accounts', 'open_browser goes to deepseek_accounts first')
  assert(
    sent[0].args.action === 'open_browser',
    'the string dsAction is assigned to p.action (it was undefined before the fix, so the host ran "list")',
  )
  assert(sent[0].args.url === payload.url && sent[0].args.url.includes('&platform=workbuddy'), 'payload fields are merged next to the action')
  assert(sent[0].timeoutMs === 15000, 'open_browser keeps the default 15s timeout')
  assert(!('action' in payload), 'the caller payload object is not mutated')
  ok('callAccountsTool("open_browser", ...) sends action=open_browser with the caller payload')

  await callAccountsTool('oauth_start', 'accountsOAuthStart', { route: 'workbuddy', region: 'cn' })
  assert(sent[1].args.action === 'oauth_start', 'oauth_start is forwarded the same way')
  assert(sent[1].timeoutMs === 25000, 'the oauth_start 25s timeout branch works again (it keys off p.action)')
  ok('oauth_start / oauth_poll style actions carry their action and the long timeout')

  await callAccountsTool({ action: 'list' })
  assert(sent[2].args.action === 'list', 'the legacy single-object form still works')
  await callAccountsTool('oauth_poll', 'accountsOAuthPoll', { action: 'list', route: 'workbuddy', loginId: 'wbo_x' })
  assert(sent[3].args.action === 'oauth_poll', 'dsAction wins over a stray payload.action')
  ok('legacy object form unchanged, dsAction always wins')

  // -- a2) the QwenWork button must hand the selected site to openConnectorBrowser --
  const qwClickAt = panelSource.indexOf("openConnectorBrowser('qwenwork', openQwenworkBtn")
  assert(qwClickAt >= 0, 'panel.html wires the 🌐 打开千问办公 button to openConnectorBrowser')
  const qwClickWindow = panelSource.slice(Math.max(0, qwClickAt - 400), qwClickAt + 200)
  assert(/qwSiteSel/.test(qwClickWindow), 'the QwenWork button reads the selected site from #qwSiteSel')
  assert(/,\s*siteId\b/.test(panelSource.slice(qwClickAt, qwClickAt + 200)), 'the QwenWork button passes that siteId as the third argument')
  ok('panel.html passes the selected QwenWork siteId (cn / intl) into openConnectorBrowser')

  dsEnabled = false
  const fallback = await callAccountsTool('open_browser', 'accountsOpenBrowser', { route: 'doubao' })
  const last = sent[sent.length - 1]
  assert(last.tool === 'neon_dsh_state', 'the app-only fallback is used when deepseek_accounts is unavailable')
  assert(fallback && fallback.tool === 'neon_dsh_state', 'the fallback result is returned')
  assert(last.args.action === 'accountsOpenBrowser' && last.args.route === 'doubao', 'the fallback maps open_browser -> accountsOpenBrowser')
  ok('fallback to neon_dsh_state maps open_browser to accountsOpenBrowser')

  // -- b) server.mjs accountsOpenBrowser must report a boolean browserOpened --
  const serverSource = fs.readFileSync(serverPath, 'utf8')
  const openSource = extractFunction(serverSource, 'function accountsOpenBrowser(')
  // The route -> login page map is read back out of server.mjs instead of being re-typed here:
  // a wrong default (the old C-end https://qianwen.aliyun.com/ for qwenwork) then fails below.
  const loginUrlsMatch = serverSource.match(/const ACCOUNTS_LOGIN_URLS = \{[\s\S]*?\n\}/)
  assert(loginUrlsMatch, 'server.mjs still declares the ACCOUNTS_LOGIN_URLS map')
  const loginUrls = vm.runInNewContext(
    `(${loginUrlsMatch[0].replace(/^const\s+ACCOUNTS_LOGIN_URLS\s*=\s*/, '')})`,
  )
  const launched = []
  const sandboxFor = (opened) => vm.runInNewContext(`(${openSource})`, {
    openExternalUrl: (target) => { launched.push(target); return opened },
    ACCOUNTS_LOGIN_URLS: loginUrls,
  })

  const opened = sandboxFor({ ok: true, url: 'https://www.doubao.com/', launcher: 'powershell.exe' })({ route: 'doubao' })
  assert(opened.browserOpened === true && typeof opened.browserOpened === 'boolean', 'a successful launch reports browserOpened===true')
  assert(opened.ok === true && opened.url === 'https://www.doubao.com/', 'the launch result is still returned')
  const failed = sandboxFor({ ok: false, url: 'https://www.doubao.com/', launcher: 'explorer.exe', error: 'spawn ENOENT' })({ route: 'doubao' })
  assert(failed.browserOpened === false && typeof failed.browserOpened === 'boolean', 'a failed launch reports browserOpened===false')
  assert(failed.ok === false && failed.browserError === 'spawn ENOENT', 'browserError carries the launcher failure')
  let noTarget = null
  try { sandboxFor({ ok: true })({}) } catch (err) { noTarget = err }
  assert(noTarget && /url/.test(noTarget.message), 'no url and no known route still throws')
  ok('accountsOpenBrowser returns browserOpened (boolean) plus browserError on failure')

  // -- c) QwenWork opens its own product site, and follows siteId for the intl site --
  launched.length = 0
  const qwCn = sandboxFor({ ok: true, launcher: 'powershell.exe' })({ route: 'qwenwork' })
  assert(launched[0] === 'https://www.qwenwork.cn/', `qwenwork opens https://www.qwenwork.cn/ (got ${launched[0]})`)
  assert(qwCn.loginUrl === 'https://www.qwenwork.cn/', 'loginUrl reports the cn QwenWork page')
  const qwIntl = sandboxFor({ ok: true, launcher: 'powershell.exe' })({ route: 'qwenwork', siteId: 'intl' })
  assert(launched[1] === 'https://www.qwenwork.ai/', `siteId=intl opens https://www.qwenwork.ai/ (got ${launched[1]})`)
  assert(qwIntl.loginUrl === 'https://www.qwenwork.ai/', 'loginUrl follows siteId')
  sandboxFor({ ok: true, launcher: 'powershell.exe' })({ route: 'qwenwork', siteId: 'intl', url: 'https://www.qwenwork.cn/sso' })
  assert(launched[2] === 'https://www.qwenwork.cn/sso', 'an explicit url still wins over siteId')
  // Both action dispatchers (neon_dsh_state / deepseek_accounts) forward siteId into
  // accountsOpenBrowser. They now live in src/mcp/tool-router.mjs, but scan server.mjs too so
  // this assertion does not lock the branch to a single file if it is moved back.
  const routerSource = fs.readFileSync(routerPath, 'utf8')
  const forwarderPattern = /accountsOpenBrowser\(\{ route: args\.route, url: args\.url, siteId: args\.siteId \}\)/g
  const forwarderCount = ((serverSource.match(forwarderPattern) || []).length)
    + ((routerSource.match(forwarderPattern) || []).length)
  assert(
    forwarderCount === 2,
    'both action dispatchers (neon_dsh_state / deepseek_accounts) forward siteId into accountsOpenBrowser (found ' + forwarderCount + ' across server.mjs + tool-router.mjs)',
  )
  ok('accountsOpenBrowser maps qwenwork to www.qwenwork.cn / www.qwenwork.ai by siteId')
}

// ---------- 5. WorkBuddy credential vault + real-time credits ----------

function expectedVaultId(stable) {
  return createHash('sha256').update(`workbuddy\0${stable}`).digest('hex').slice(0, 24)
}

async function testWorkbuddyVault() {
  step('5. WorkBuddy vault: account id, atomic write (expiresAt in seconds), read-back, live credits, save -> vault')

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-wb-vault-'))
  try {
    const dshHome = path.join(root, 'dsh-home')
    fs.mkdirSync(dshHome, { recursive: true })

    // -- a) the account id the desktop connector derives too --
    const accountId = workbuddyVaultAccountId({ uin: '123456', uid: 'uid-test-1', nickname: '测试账号' })
    assert(accountId === expectedVaultId('123456'), 'uin is the identity seed (it outranks uid/nickname)')
    assert(workbuddyVaultAccountId({ uin: '', uid: 'uid-1' }) === expectedVaultId('uid-1'), 'an EMPTY uin falls through to uid')
    assert(workbuddyVaultAccountId({ uin: undefined, uid: 'uid-1' }) === expectedVaultId('uid-1'), 'an undefined uin falls through to uid')
    assert(workbuddyVaultAccountId({ uid: 'uid-1', nickname: 'nick' }) === expectedVaultId('uid-1'), 'uid outranks nickname')
    assert(workbuddyVaultAccountId({}) === expectedVaultId('unknown'), 'no identity at all seeds "unknown"')
    assert(/^[0-9a-f]{24}$/.test(accountId), 'the id is 24 hex chars, i.e. a safe path segment')
    ok('workbuddyVaultAccountId hashes "workbuddy\\0" + (uin -> uid -> nickname -> unknown), sliced to 24 hex')

    // -- b) atomic write, in the document shape the connector parses --
    const expiresAtMs = Date.now() + 28 * 86400e3
    const refreshExpiresAtMs = expiresAtMs + 30 * 86400e3
    const account = {
      accessToken: 'at-vault-abcdefghijklmnop',
      refreshToken: 'rt-vault-abcdefghijklmnop',
      expiresAtMs,
      refreshExpiresAtMs,
      uid: 'uid-test-1',
      nickname: '测试账号',
      uin: '123456',
      enterpriseId: 'ent-9',
      domain: 'www.workbuddy.ai',
      region: 'cn',
    }
    const written = writeWorkbuddyVaultEntry({ dshHome, region: 'cn', account })
    assert(written.ok === true && written.accountId === accountId, 'the write reports the derived account id')
    const cnFile = path.join(dshHome, 'workbuddy-vault', 'cn', `${accountId}.json`)
    assert(written.file === cnFile, 'the entry lands in <dshHome>/workbuddy-vault/cn/<id>.json')
    assert(fs.existsSync(cnFile), 'the vault file exists')
    const document = JSON.parse(fs.readFileSync(cnFile, 'utf8'))
    assert(document.version === 1, 'the document carries version 1')
    assert(document.accountId === accountId, 'the document repeats its account id')
    assert(typeof document.refreshedAtMs === 'number' && document.refreshedAtMs > 0, 'refreshedAtMs is a local write timestamp')
    assert(document.auth.accessToken === account.accessToken, 'accessToken written')
    assert(document.auth.refreshToken === account.refreshToken, 'refreshToken written')
    assert(document.auth.expiresAt === Math.floor(expiresAtMs / 1000), 'expiresAt is written in SECONDS (the desktop parser expects seconds)')
    assert(document.auth.expiresAt < 1e12, 'expiresAt cannot be mistaken for epoch ms')
    assert(document.auth.refreshExpiresAt === Math.floor(refreshExpiresAtMs / 1000), 'refreshExpiresAt is in seconds too')
    assert(document.auth.domain === 'www.workbuddy.ai', 'domain kept in auth (the connector forwards it as X-Domain)')
    assert(document.account.uid === 'uid-test-1', 'uid written')
    assert(document.account.nickname === '测试账号', 'nickname written')
    assert(document.account.uin === '123456', 'uin written')
    assert(document.account.enterpriseId === 'ent-9', 'enterpriseId written')
    assert(!fs.readdirSync(path.join(dshHome, 'workbuddy-vault', 'cn')).some((name) => name.endsWith('.tmp')), 'no temp file is left behind')

    const second = writeWorkbuddyVaultEntry({
      dshHome,
      region: 'cn',
      account: { ...account, refreshExpiresAtMs: undefined },
    })
    assert(second.file === cnFile, 'a re-login of the same account overwrites its entry instead of duplicating it')
    const secondDocument = JSON.parse(fs.readFileSync(second.file, 'utf8'))
    assert(!('refreshExpiresAt' in secondDocument.auth), 'no refreshExpiresAt key when the refresh lifetime is unknown')
    ok('writeWorkbuddyVaultEntry writes atomically with expiresAt/refreshExpiresAt in seconds and one file per account')

    // -- c) read back, ignoring the vault's bookkeeping / transient siblings --
    const globalId = workbuddyVaultAccountId({ uid: 'uid-global' })
    writeWorkbuddyVaultEntry({ dshHome, region: 'global', account: { accessToken: 'at-global-abcdefghijkl', uid: 'uid-global', region: 'global' } })
    assert(fs.existsSync(path.join(dshHome, 'workbuddy-vault', 'global', `${globalId}.json`)), 'region=global writes into workbuddy-vault/global')
    fs.writeFileSync(path.join(dshHome, 'workbuddy-vault', 'cn', '.dismissed.json'), JSON.stringify({ dismissed: ['x'] }), 'utf8')
    fs.writeFileSync(path.join(dshHome, 'workbuddy-vault', 'cn', `${accountId}.json.abc123.tmp`), '{}', 'utf8')

    const readBack = readWorkbuddyVaultAccounts({ dshHome })
    assert(readBack.ok === true, 'a clean vault reads without errors')
    assert(readBack.accounts.length === 2, 'both regional entries are read and the decoys are ignored')
    const cnRow = readBack.accounts.find((row) => row.accountId === accountId)
    assert(cnRow, 'the cn account is read back')
    assert(cnRow.region === 'cn' && cnRow.source === 'vault', 'region and source recorded')
    assert(cnRow.accessToken === account.accessToken, 'the token is available to the server (needed for the meter call)')
    assert(cnRow.uid === 'uid-test-1' && cnRow.nickname === '测试账号' && cnRow.uin === '123456', 'identity recovered')
    assert(cnRow.domain === 'www.workbuddy.ai', 'domain recovered')
    assert(cnRow.expiresAtMs === Math.floor(expiresAtMs / 1000) * 1000, 'the seconds on disk come back as epoch ms')
    assert(!readBack.accounts.some((row) => row.accountId === 'dismissed'), '.dismissed.json is never a credential')
    const globalRow = readBack.accounts.find((row) => row.accountId === globalId)
    assert(globalRow && globalRow.region === 'global', 'the global-region entry is read too')
    ok('readWorkbuddyVaultAccounts reads cn+global, skips dot files and .tmp siblings, converts seconds back to ms')

    // -- d) the real-time meter call (mock fetch: no network) --
    const dayMs = 86400e3
    const nowMs = Date.now()
    const cycleEndMs = Date.parse(new Date(nowMs + 12 * dayMs).toISOString())
    const billingDocument = {
      code: 0,
      msg: 'ok',
      data: {
        Response: {
          Data: {
            Accounts: [
              {
                PackageName: '月包 1000',
                CapacityType: 4, // monthly cycle
                CycleCapacitySize: 1000,
                CycleCapacitySizePrecise: '1000',
                CycleCapacityRemain: 251, // rounded field: the precise one must win
                CycleCapacityRemainPrecise: '250.75',
                CycleEndTime: new Date(cycleEndMs).toISOString(),
              },
              {
                PackageName: '一次性 500',
                CapacityType: 1, // one-off package
                CapacitySizePrecise: '500',
                CapacityRemain: 340,
                CapacityRemainPrecise: '340.25',
                ExpiredTime: nowMs + 10 * dayMs,
              },
              {
                PackageName: '即将到期',
                CapacityType: 1,
                CapacitySize: 20,
                CapacityRemain: 10,
                ExpiredTime: nowMs + 2 * dayMs,
              },
              {
                PackageName: '已用完',
                CapacityType: 1,
                CapacitySize: 40,
                CapacityRemain: 0,
                ExpiredTime: nowMs + 9 * dayMs,
              },
              {
                PackageName: '已过期',
                CapacityType: 1,
                CapacitySize: 40,
                CapacityRemain: 40,
                ExpiredTime: nowMs - dayMs,
              },
            ],
          },
        },
      },
    }
    const billingCalls = []
    const fetchImpl = async (url, init = {}) => {
      billingCalls.push({ url, init })
      return jsonResponse(billingDocument)
    }

    const credits = await fetchWorkbuddyAccountCredits(cnRow, { fetchImpl })
    assert(credits.ok === true, 'the meter answer parses: ' + (credits.error || ''))
    assert(billingCalls.length === 1, 'exactly one meter request')
    const call = billingCalls[0]
    assert(call.url === 'https://www.codebuddy.cn/v2/billing/meter/get-user-resource', 'a cn account hits the CN billing base')
    assert(call.init.method === 'POST', 'the meter endpoint is a POST')
    assert(call.init.headers.Authorization === `Bearer ${account.accessToken}`, 'Authorization: Bearer <accessToken>')
    assert(call.init.headers['Content-Type'] === 'application/json', 'Content-Type: application/json')
    assert(call.init.headers.Accept === 'application/json', 'Accept: application/json')
    assert(call.init.headers['X-Domain'] === 'www.workbuddy.ai', 'X-Domain is forwarded when the account carries a domain')
    const body = JSON.parse(call.init.body)
    assert(body.PageNumber === 1 && body.PageSize === 100, 'paging matches the desktop client (1 / 100)')
    assert(body.ProductCode === 'p_tcaca', 'ProductCode is p_tcaca')
    assert(Array.isArray(body.Status) && body.Status.join(',') === '0,3', 'Status is [0, 3]')
    assert(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(body.PackageEndTimeRangeBegin),
      'the meter window is formatted "YYYY-MM-DD HH:mm:ss": ' + body.PackageEndTimeRangeBegin,
    )
    assert(
      Date.parse(body.PackageEndTimeRangeEnd.replace(' ', 'T')) > Date.parse(body.PackageEndTimeRangeBegin.replace(' ', 'T')),
      'the window end is after its begin',
    )
    assert(credits.total === 601, 'precise decimals kept, exhausted/expired one-off packages dropped: ' + credits.total)
    assert(credits.packages.length === 3, 'three usable packages survive')
    const monthly = credits.packages.find((pkg) => pkg.monthly)
    assert(monthly && monthly.packageName === '月包 1000', 'the monthly package is recognised (CapacityType 4)')
    assert(monthly.remain === 250.75 && monthly.size === 1000, 'the monthly package keeps its PRECISE remain and size')
    assert(monthly.refreshAtMs === cycleEndMs + 1000, 'a monthly package reports a refresh time one second after the cycle ends')
    assert(monthly.expiresAtMs === undefined, 'a monthly package never counts as expiring')
    const oneOff = credits.packages.find((pkg) => pkg.packageName === '一次性 500')
    assert(oneOff && oneOff.remain === 340.25 && oneOff.size === 500, 'a one-off package keeps its precise remain and size')
    assert(oneOff.expiresAtMs === nowMs + 10 * dayMs, 'a one-off package carries its absolute expiry')
    assert(credits.expiringSoon === 10, 'only the package inside the 3-day window counts towards expiringSoon')
    assert(credits.nearestExpiryMs === nowMs + 2 * dayMs, 'nearestExpiryMs is the earliest one-off expiry')
    assert(credits.accountId === accountId && credits.region === 'cn', 'the result names the account and region it queried')
    ok('fetchWorkbuddyAccountCredits parses data.Response.Data.Accounts: precise decimals, monthly vs one-off, expiringSoon/nearestExpiryMs')

    await fetchWorkbuddyAccountCredits({ accessToken: 'at-global-abcdefghijkl', region: 'global' }, { fetchImpl })
    assert(
      billingCalls[1].url === 'https://www.workbuddy.ai/v2/billing/meter/get-user-resource',
      'a global account hits the international billing base',
    )
    assert(billingCalls[1].init.headers['X-Domain'] === undefined, 'no X-Domain header when the account has no domain')
    await fetchWorkbuddyAccountCredits({ accessToken: 'at-domain-only', domain: 'www.workbuddy.ai' }, { fetchImpl })
    assert(billingCalls[2].url.startsWith('https://www.workbuddy.ai/'), 'a workbuddy domain without a region is treated as global')
    ok('the billing base follows the region (cn / global), with the domain as the fallback signal')

    const tokenless = await fetchWorkbuddyAccountCredits({ accountId: 'no-token' }, { fetchImpl })
    assert(tokenless.ok === false && /accessToken/.test(tokenless.error), 'an account without a token is refused')
    assert(billingCalls.length === 3, 'no request is sent for a token-less account')
    const refused = await fetchWorkbuddyAccountCredits({ accessToken: 'at-refused' }, {
      fetchImpl: async () => jsonResponse({ code: 12151, msg: 'not choose login account', data: {} }),
    })
    assert(refused.ok === false && /12151/.test(refused.error), 'a non-zero upstream code is an error, not an empty quota')
    const broken = await fetchWorkbuddyAccountCredits({ accessToken: 'at-broken' }, {
      fetchImpl: async () => { throw new Error('ECONNRESET') },
    })
    assert(broken.ok === false && /ECONNRESET/.test(broken.error), 'a network failure is reported, never thrown')
    ok('fetchWorkbuddyAccountCredits never throws: missing token / upstream refusal / network failure are all per-account errors')

    // -- e) neon_dsh_state accountsSaveCredential must ALSO write the connector's vault --
    const serverRoot = path.join(root, 'server')
    const routesDir = path.join(serverRoot, 'routes')
    const dataDir = path.join(serverRoot, 'data')
    const serverHome = path.join(serverRoot, 'dsh-home')
    const userHome = path.join(serverRoot, 'user-home')
    for (const dir of [routesDir, dataDir, serverHome, userHome]) fs.mkdirSync(dir, { recursive: true })
    for (const file of ['channels.json', 'apikey.yml', 'account.yml']) {
      fs.copyFileSync(path.join(pluginRoot, 'routes', file), path.join(routesDir, file))
    }
    const savedAccount = {
      route: 'workbuddy',
      accountId: 'wb_vaultsave',
      uid: 'uid-save-1',
      nickname: '落盘账号',
      uin: '778899',
      region: 'cn',
      accessToken: 'at-save-abcdefghijklmnop',
      refreshToken: 'rt-save-0123456789',
      expiresAtMs: Date.now() + 3600e3,
      domain: 'www.codebuddy.cn',
    }
    const session = await runServerSession({
      fixtures: {
        root: serverRoot,
        routesDir,
        dataDir,
        dshHome: serverHome,
        home: userHome,
        appData: path.join(serverRoot, 'AppData'),
      },
      requests: [
        {
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wb-vault-test', version: '1.0' } },
        },
        {
          id: 2,
          method: 'tools/call',
          params: {
            name: 'neon_dsh_state',
            arguments: { action: 'accountsSaveCredential', route: 'workbuddy', credential: JSON.stringify(savedAccount) },
          },
        },
      ],
    })
    assert(session.exit && session.exit.code === 0, 'server.mjs exited cleanly: ' + JSON.stringify(session.exit) + '\n' + session.stderr.slice(-2000))
    resultOf(session, 1)
    const savedResult = resultOf(session, 2)
    assert(savedResult.isError === false, 'accountsSaveCredential accepted the account: ' + textOf(savedResult))

    const savedVaultId = workbuddyVaultAccountId(savedAccount)
    const savedVaultFile = path.join(serverHome, 'workbuddy-vault', 'cn', `${savedVaultId}.json`)
    assert(fs.existsSync(savedVaultFile), 'the credential save ALSO wrote workbuddy-vault/cn/<id>.json')
    assert(savedResult.structuredContent.vaultFile === savedVaultFile, 'the tool result names the vault file it wrote')
    assert(savedResult.structuredContent.vaultAccountId === savedVaultId, 'the tool result names the derived account id')
    const savedDocument = JSON.parse(fs.readFileSync(savedVaultFile, 'utf8'))
    assert(savedDocument.version === 1 && savedDocument.accountId === savedVaultId, 'the vault document uses the shared format')
    assert(savedDocument.auth.expiresAt === Math.floor(savedAccount.expiresAtMs / 1000), 'the vault copy stores expiresAt in seconds')
    assert(savedDocument.auth.accessToken === savedAccount.accessToken, 'the vault copy carries the token')
    assert(savedDocument.account.uin === '778899' && savedDocument.account.uid === 'uid-save-1', 'the identity block is written')
    assert(fs.existsSync(path.join(serverHome, '.workbuddy-pool.cn.json')), 'the pool file is still written (existing behaviour kept)')
    const connectorView = readWorkbuddyVaultAccounts({ dshHome: serverHome })
    assert(
      connectorView.accounts.some((row) => row.accountId === savedVaultId && row.accessToken === savedAccount.accessToken),
      'the vault read the connector performs now finds the new account',
    )
    ok('accountsSaveCredential writes the pool file AND the shared vault entry dsh-connect-workbuddy scans')
  } finally {
    cleanup(root)
  }
}

// ---------- 6. multi-account rotation + daily check-in ----------

async function testPoolRotationAndCheckin() {
  step('6. pool account selection/rotation + WorkBuddy/Trae daily check-in (mock fetch)')

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-checkin-'))
  try {
    // -- a) selectBestPoolAccount: expired / tokenless / spent accounts are never chosen --
    const now = Date.now()
    const accounts = [
      { accountId: 'expired', accountName: '已过期', accessToken: 'at-expired', expiresAtMs: now - 1000, total: 900 },
      { accountId: 'zero', accountName: '零余额', accessToken: 'at-zero', expiresAtMs: now + 3600e3, total: 0 },
      { accountId: 'tiny', accountName: '少量', accessToken: 'at-tiny', expiresAtMs: now + 3600e3, total: 12 },
      { accountId: 'big', accountName: '充足', accessToken: 'at-big', expiresAtMs: 0, total: 480 },
      { accountId: 'tokenless', accountName: '无token', accessToken: '', total: 5000 },
    ]
    const best = selectBestPoolAccount({ accounts })
    assert(best.ok === true, 'a pool with a funded account selects one')
    assert(best.accountId === 'big', 'the account with the most credit wins, not the first row')
    assert(best.total === 480, 'the chosen credit is reported')
    assert(best.candidateCount === 5 && best.usableCount === 3, 'expired and token-less rows are not usable: ' + JSON.stringify(best))
    assert(!['expired', 'zero', 'tokenless'].includes(best.accountId), 'an expired / spent / token-less account is never preferred')

    const preferred = selectBestPoolAccount({ accounts, preferredId: 'tiny' })
    assert(preferred.accountId === 'tiny', 'a healthy preferredId wins over the ranking')
    const preferredSpent = selectBestPoolAccount({ accounts, preferredId: 'zero' })
    assert(preferredSpent.accountId === 'big', 'a SPENT preferredId is ignored (it cannot drag a dead account back in)')
    const preferredExpired = selectBestPoolAccount({ accounts, preferredId: 'expired' })
    assert(preferredExpired.accountId === 'big', 'an EXPIRED preferredId is ignored too')
    const noCredit = selectBestPoolAccount({ accounts: [accounts[0], accounts[1], accounts[3]] })
    assert(noCredit.accountId === 'big', 'credit-unknown / unspent accounts still qualify')
    const allZero = selectBestPoolAccount({
      accounts: [
        { accountId: 'dead', accessToken: 'at-dead', expiresAtMs: now - 1, total: 50 },
        { accountId: 'alive-zero', accessToken: 'at-alive', expiresAtMs: now + 3600e3, total: 0 },
      ],
    })
    assert(allZero.accountId === 'alive-zero', 'with no funded account the first live one is returned')
    const noneUsable = selectBestPoolAccount({ accounts: [{ accountId: 'dead', accessToken: 'at-dead', expiresAtMs: now - 1 }] })
    assert(noneUsable.ok === false && noneUsable.accountId === null, 'an all-expired pool selects nothing')
    ok('selectBestPoolAccount ranks by credit and skips expired / token-less / spent accounts')

    // -- a2) expiring credit is spent FIRST, and only then does the balance decide --
    // Credit that lapses unspent is simply lost, so a small balance about to expire must be used
    // before a large one that never expires — while two accounts with no pending expiry keep the
    // original "highest total wins" order.
    const dayMs = 86400e3
    const base = (accountId, total, extra = {}) => ({
      accountId,
      accountName: accountId,
      accessToken: `at-${accountId}`,
      expiresAtMs: now + 30 * dayMs,
      total,
      ...extra,
    })
    const rich = base('rich', 10000)
    const expiringB = base('expiring-b', 200, { expiringSoon: 50, nearestExpiryMs: now + 2 * dayMs })
    const expiringC = base('expiring-c', 200, { expiringSoon: 40, nearestExpiryMs: now + 1 * dayMs })

    const expiringWins = selectBestPoolAccount({ accounts: [rich, expiringB], nowMs: now })
    assert(expiringWins.ok === true, 'a pool with an expiring account still selects one')
    assert(expiringWins.accountId === 'expiring-b',
      'the account whose 200 credits lapse in 2 days is spent before the 10000 that never expire: ' + JSON.stringify(expiringWins))
    assert(expiringWins.total === 200, 'the chosen balance is reported: ' + JSON.stringify(expiringWins.total))
    assert(expiringWins.expiringSoon === 50, 'the chosen expiringSoon is reported: ' + JSON.stringify(expiringWins.expiringSoon))
    assert(expiringWins.nearestExpiryMs === now + 2 * dayMs, 'the chosen nearestExpiryMs is reported: ' + JSON.stringify(expiringWins.nearestExpiryMs))
    assert(expiringWins.expiringSoonPreferred === true, 'the selection flags that expiring credit drove the choice')

    const soonestFirst = selectBestPoolAccount({ accounts: [rich, expiringB, expiringC], nowMs: now })
    assert(soonestFirst.accountId === 'expiring-c',
      'among two expiring accounts the one lapsing SOONEST wins (1 day before 2 days): ' + JSON.stringify(soonestFirst))
    const orderInsensitive = selectBestPoolAccount({ accounts: [expiringC, rich, expiringB], nowMs: now })
    assert(orderInsensitive.accountId === 'expiring-c', 'the row order of the input never decides the choice')

    // expiringSoon alone (no nearestExpiryMs yet) already marks an account as expiring.
    const expiringNoDeadline = selectBestPoolAccount({
      accounts: [rich, base('expiring-no-deadline', 200, { expiringSoon: 30 })],
      nowMs: now,
    })
    assert(expiringNoDeadline.accountId === 'expiring-no-deadline',
      'expiringSoon > 0 alone puts an account ahead of a bigger non-expiring balance: ' + JSON.stringify(expiringNoDeadline))
    assert(expiringNoDeadline.expiringSoonPreferred === true, 'the flagged account is reported as chosen for its expiring credit')
    assert(expiringNoDeadline.nearestExpiryMs === null, 'an unknown nearestExpiryMs stays null instead of being invented')

    // The 7-day window: an expiry inside it counts, an expiry beyond it does not.
    const justInside = selectBestPoolAccount({
      accounts: [rich, base('inside-window', 200, { nearestExpiryMs: now + 7 * dayMs })],
      nowMs: now,
    })
    assert(justInside.accountId === 'inside-window', 'an expiry inside the 7-day window outranks a bigger balance')
    const beyondWindow = selectBestPoolAccount({
      accounts: [rich, base('beyond-window', 200, { nearestExpiryMs: now + 7 * dayMs + 1 })],
      nowMs: now,
    })
    assert(beyondWindow.accountId === 'rich', 'an expiry just OUTSIDE the 7-day window does not outrank the bigger balance')
    const alreadyLapsed = selectBestPoolAccount({
      accounts: [rich, base('lapsed', 900, { expiringSoon: 0, nearestExpiryMs: now - dayMs })],
      nowMs: now,
    })
    assert(alreadyLapsed.accountId === 'rich', 'a nearestExpiryMs in the past is not a reason to jump the queue')

    // No pending expiry anywhere: the original balance ranking is untouched.
    const plainPoor = base('plain-poor', 200)
    const byBalance = selectBestPoolAccount({ accounts: [plainPoor, rich], nowMs: now })
    assert(byBalance.accountId === 'rich', 'without expiring credit the highest total still wins (original order): ' + JSON.stringify(byBalance))
    assert(byBalance.expiringSoonPreferred === false, 'a balance-driven choice is not flagged as expiring')
    const zeroExpiring = selectBestPoolAccount({
      accounts: [plainPoor, base('measured-zero', 480, { expiringSoon: 0, nearestExpiryMs: now + 20 * dayMs })],
      nowMs: now,
    })
    assert(zeroExpiring.accountId === 'measured-zero', 'expiringSoon: 0 with a far expiry keeps the balance ranking (480 > 200)')

    // The pool FILE's credit cache carries the same window, so a file-driven choice agrees.
    const expiryPoolFile = path.join(root, 'pool-expiring', '.workbuddy-pool.cn.json')
    fs.mkdirSync(path.dirname(expiryPoolFile), { recursive: true })
    fs.writeFileSync(expiryPoolFile, JSON.stringify({
      version: 1,
      accounts: {
        rich: { accountId: 'rich', accountName: '余额充足', accessToken: 'at-rich', expiresAtMs: now + 30 * dayMs },
        lapsing: { accountId: 'lapsing', accountName: '临期', accessToken: 'at-lapsing', expiresAtMs: now + 30 * dayMs },
      },
      credits: {
        rich: { atMs: now, credits: { total: 10000, expiringSoon: 0 } },
        lapsing: { atMs: now, credits: { total: 200, expiringSoon: 50, nearestExpiryMs: now + 2 * dayMs } },
      },
    }, null, 2), 'utf8')
    const fromExpiringFile = selectBestPoolAccount({ poolFile: expiryPoolFile, nowMs: now })
    assert(fromExpiringFile.accountId === 'lapsing',
      'the pool file credit cache is enough to prefer the expiring balance: ' + JSON.stringify(fromExpiringFile))
    // The dispatch path passes its own rows (id / token / total); the expiry window still comes
    // from the pool file, so the same account is chosen there too.
    const fromRows = selectBestPoolAccount({
      poolFile: expiryPoolFile,
      nowMs: now,
      accounts: [
        { accountId: 'rich', accessToken: 'at-rich', expiresAtMs: now + 30 * dayMs, total: 10000 },
        { accountId: 'lapsing', accessToken: 'at-lapsing', expiresAtMs: now + 30 * dayMs, total: 200 },
      ],
    })
    assert(fromRows.accountId === 'lapsing',
      'caller rows without expiry fields are enriched from the pool file cache: ' + JSON.stringify(fromRows))
    ok('selectBestPoolAccount spends expiring credit first (soonest expiry first), then falls back to the balance order')

    // -- b) the same choice from a pool FILE (the `credits` cache is the ranking input) --
    const poolDir = path.join(root, 'pool')
    fs.mkdirSync(poolDir, { recursive: true })
    const poolFile = path.join(poolDir, '.workbuddy-pool.cn.json')
    fs.writeFileSync(poolFile, JSON.stringify({
      version: 1,
      accounts: {
        a1: { accountId: 'a1', accountName: '池账号一', accessToken: 'at-pool-1', expiresAtMs: now + 3600e3 },
        a2: { accountId: 'a2', accountName: '池账号二', accessToken: 'at-pool-2', expiresAtMs: now + 3600e3 },
        a3: { accountId: 'a3', accountName: '池账号三', accessToken: 'at-pool-3', expiresAtMs: now - 1000 },
      },
      credits: {
        a1: { atMs: now, credits: { total: 0 } },
        a2: { atMs: now, credits: { total: 77 } },
        a3: { atMs: now, credits: { total: 500 } },
      },
    }, null, 2), 'utf8')
    const fromFile = selectBestPoolAccount({ poolFile })
    assert(fromFile.ok === true && fromFile.accountId === 'a2', 'the pool file credit cache ranks the accounts: ' + JSON.stringify(fromFile))

    // -- c) rotatePoolAccount skips the current / excluded / dead accounts and writes rotation --
    const first = rotatePoolAccount({ poolFile })
    assert(first.switched === true && first.accountId === 'a2', 'rotation moves to the funded account')
    assert(first.previousAccountId === null, 'a pool without a rotation record reports no previous account')
    assert(first.rotationWritten === true && typeof first.atMs === 'number', 'the rotation write is reported')
    const rotatedDoc = JSON.parse(fs.readFileSync(poolFile, 'utf8'))
    assert(rotatedDoc.rotation && rotatedDoc.rotation.accountId === 'a2', 'rotation.accountId is persisted in the pool file')
    assert(typeof rotatedDoc.rotation.atMs === 'number' && rotatedDoc.rotation.atMs > 0, 'rotation.atMs is a timestamp')
    assert(rotatedDoc.version === 1 && rotatedDoc.accounts.a1 && rotatedDoc.credits.a2, 'every other pool key survives the rewrite')

    const second = rotatePoolAccount({ poolFile })
    assert(second.switched === true && second.accountId === 'a1', 'the next rotation skips the account it just left')
    assert(second.previousAccountId === 'a2', 'the previous rotation is reported')
    const third = rotatePoolAccount({ poolFile, excludeAccountIds: ['a1', 'a2'] })
    assert(third.switched === false && third.accountId === null, 'nothing is rotated to when every usable account is excluded')
    assert(typeof third.reason === 'string' && third.reason !== '', 'the refusal carries a reason: ' + third.reason)
    const afterRefusal = JSON.parse(fs.readFileSync(poolFile, 'utf8'))
    assert(afterRefusal.rotation.accountId === 'a1', 'a refused rotation does not rewrite the pool file')
    ok('rotatePoolAccount skips excluded / expired accounts and persists rotation { accountId, atMs }')

    // -- d) WorkBuddy check-in: one claim, one already-done account, then idempotent re-runs --
    const home = path.join(root, 'dsh-home')
    fs.mkdirSync(home, { recursive: true })
    const tokenA = 'at-checkin-a-0123456789'
    const tokenB = 'at-checkin-b-0123456789'
    const accountA = { accessToken: tokenA, uid: 'uid-checkin-a', nickname: '签到甲', uin: '500001', region: 'cn' }
    const accountB = { accessToken: tokenB, uid: 'uid-checkin-b', nickname: '签到乙', uin: '500002', region: 'cn' }
    writeWorkbuddyVaultEntry({ dshHome: home, region: 'cn', account: accountA })
    writeWorkbuddyVaultEntry({ dshHome: home, region: 'cn', account: accountB })

    const wbCalls = []
    const claimedTokens = new Set()
    const wbFetch = async (url, init = {}) => {
      wbCalls.push({ url, init })
      const auth = String((init.headers && init.headers.Authorization) || '')
      const token = auth.replace(/^Bearer /, '')
      assert(init.method === 'POST', 'check-in calls are POST')
      assert(init.body === '{}', 'check-in calls send an empty JSON body')
      if (url === 'https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status') {
        if (token === tokenB) {
          return jsonResponse({ code: 0, data: { active: true, today_checked_in: true, streak_days: 4, daily_credit: 5, today_credit: 5 } })
        }
        const done = claimedTokens.has(token)
        return jsonResponse({ code: 0, data: { active: true, today_checked_in: done, streak_days: 2, daily_credit: 5, today_credit: done ? 5 : 0 } })
      }
      if (url === 'https://www.codebuddy.cn/v2/billing/meter/daily-checkin') {
        claimedTokens.add(token)
        return jsonResponse({ code: 0, data: { credit: 5, streak_days: 3, is_streak_day: false } })
      }
      throw new Error('unexpected workbuddy fetch: ' + url)
    }

    const wbRun = await runWorkbuddyCheckin({ dshHome: home, fetchImpl: wbFetch })
    assert(wbRun.ok === true, 'the WorkBuddy sweep succeeded: ' + JSON.stringify(wbRun))
    assert(wbRun.route === 'workbuddy' && wbRun.day === checkinDayBeijing(), 'the sweep names its route and the Beijing day')
    assert(wbRun.claimed === 1, 'exactly one account claimed: ' + wbRun.claimed)
    assert(wbRun.already === 1, 'the account that had already checked in is reported as already')
    assert(wbRun.failed === 0, 'no account failed')
    assert(wbRun.rows.length === 2, 'one row per account')
    const claimedRow = wbRun.rows.find((row) => row.status === 'claimed')
    assert(claimedRow && claimedRow.credit === 5 && claimedRow.streakDays === 3, 'the claim reports the granted credit + streak')
    const alreadyRow = wbRun.rows.find((row) => row.status === 'already')
    assert(alreadyRow && alreadyRow.source !== 'local-state', 'an upstream "already checked in" is a real answer, not a local skip')
    assert(wbCalls.length === 3, 'two status reads + one claim = 3 requests, got ' + wbCalls.length)

    const wbStateFile = path.join(home, '.workbuddy-auto-checkin.cn.json')
    assert(fs.existsSync(wbStateFile), 'the WorkBuddy progress file is written')
    const wbState = JSON.parse(fs.readFileSync(wbStateFile, 'utf8'))
    assert(wbState.day === checkinDayBeijing(), 'the state records the Beijing day')
    assert(Array.isArray(wbState.doneAccountIds) && wbState.doneAccountIds.length === 2, 'both account ids are recorded done')
    assert(wbState.scopeSize === 2, 'the scope size is recorded')
    assert(wbState.failures === 0, 'a progressing sweep resets the failure counter')
    assert(typeof wbState.lastAttemptAtMs === 'number' && wbState.lastAttemptAtMs > 0, 'the attempt timestamp is recorded')
    assert(wbState.version === 1, 'the document carries the version the connector expects')
    assert(wbState.regions && wbState.regions.cn && wbState.regions.cn.day === wbState.day,
      'the flat keys AND the connector`s regions.cn block are written (dsh-connect-workbuddy reads the latter)')

    // A second sweep must not spend another claim: everything is already recorded done today.
    const wbAgain = await runWorkbuddyCheckin({ dshHome: home, fetchImpl: wbFetch })
    assert(wbAgain.claimed === 0 && wbAgain.already === 2, 'a repeated sweep claims nothing: ' + JSON.stringify({ c: wbAgain.claimed, a: wbAgain.already }))
    assert(wbAgain.rows.every((row) => row.source === 'local-state'), 'the repeat is answered from the local day record')
    assert(wbCalls.length === 3, 'the repeat sends no request at all')

    // force re-asks the upstream; the mock now reports both accounts checked in.
    const wbForced = await runWorkbuddyCheckin({ dshHome: home, fetchImpl: wbFetch, force: true })
    assert(wbForced.claimed === 0 && wbForced.already === 2, 'force re-checks and finds both already done')
    assert(wbCalls.length === 5, 'force really re-reads the upstream status of both accounts, got ' + wbCalls.length)
    ok('runWorkbuddyCheckin claims what is claimable, records the day, and stays idempotent (force re-checks)')

    // -- e) Trae check-in: x-device-id, claim, and the upstream-compatible progress file --
    const traeTokenA = 'trae-checkin-token-a'
    const traeTokenB = 'trae-checkin-token-b'
    fs.writeFileSync(path.join(home, '.trae-auth.cn.json'), JSON.stringify({
      updatedAt: new Date().toISOString(),
      credentials: [
        { accessToken: traeTokenA, accountName: 'trae-甲', userId: 't-1', host: 'https://api.trae.cn', edition: 'cn', expiredAt: now + 86400e3 },
        { accessToken: traeTokenB, accountName: 'trae-乙', userId: 't-2', host: 'https://api.trae.cn', edition: 'cn', expiredAt: now + 86400e3 },
      ],
    }, null, 2), 'utf8')

    const traeCalls = []
    const traeFetch = async (url, init = {}) => {
      traeCalls.push({ url, init })
      const auth = String((init.headers && init.headers.Authorization) || '')
      const token = auth.replace(/^Cloud-IDE-JWT /, '')
      assert(init.method === 'POST', 'Trae check-in calls are POST')
      if (url === 'https://api.trae.cn/trae/api/v2/ug/checkin_credits/status') {
        if (token === traeTokenB) return jsonResponse({ code: 0, checked_in: true, credits: 5, enable: true })
        return jsonResponse({ code: 0, checked_in: false, credits: 10, enable: true })
      }
      if (url === 'https://api.trae.cn/trae/api/v2/ug/checkin_credits/claim') {
        return jsonResponse({ code: 0, message: 'ok' })
      }
      throw new Error('unexpected trae fetch: ' + url)
    }

    const traeRun = await runTraeCheckin({ dshHome: home, fetchImpl: traeFetch })
    assert(traeRun.ok === true, 'the Trae sweep succeeded: ' + JSON.stringify(traeRun))
    assert(traeRun.route === 'trae' && traeRun.day === checkinDayBeijing(), 'the Trae sweep names its route and day')
    assert(traeRun.claimed === 1 && traeRun.already === 1 && traeRun.failed === 0,
      'one claim + one already: ' + JSON.stringify({ c: traeRun.claimed, a: traeRun.already, f: traeRun.failed }))
    const traeClaimCall = traeCalls.find((call) => call.url.endsWith('/checkin_credits/claim'))
    assert(traeClaimCall, 'the claim endpoint was called')
    assert(/^Cloud-IDE-JWT trae-checkin-token-a$/.test(traeClaimCall.init.headers.Authorization), 'the claim carries the account JWT')
    assert(/^\d{16}$/.test(String(traeClaimCall.init.headers['x-device-id'] || '')),
      'the claim carries a 16-digit x-device-id (Trae refuses it with 9004 otherwise)')
    assert(traeClaimCall.init.headers['Content-Type'] === 'application/json', 'Trae calls are JSON')
    assert(traeClaimCall.init.headers.Origin === 'https://www.trae.cn', 'Trae calls present the CN origin')

    const traeStateFile = path.join(home, '.trae-auto-checkin.cn.json')
    assert(fs.existsSync(traeStateFile), 'the Trae progress file is written')
    const traeState = JSON.parse(fs.readFileSync(traeStateFile, 'utf8'))
    assert(traeState.day === checkinDayBeijing(), 'the Trae state records the Beijing day')
    assert(Array.isArray(traeState.doneAccountIds) && traeState.doneAccountIds.length === 2, 'both Trae accounts are recorded done')
    assert(JSON.stringify(traeState.done) === JSON.stringify(traeState.doneAccountIds),
      'the upstream `done` array is written alongside (dsh-connect-trae validates it)')
    assert(traeState.deviceBlocked === false && typeof traeState.retryAt === 'number', 'the upstream fields deviceBlocked / retryAt are present')
    assert(traeState.scopeSize === 2 && traeState.failures === 0, 'scope size and failures are recorded')
    ok('runTraeCheckin claims with x-device-id and writes an upstream-compatible progress file')

    // -- e2) 9074 recovery: a blacked-out device id is rotated and the claim retried at once --
    const busyHome = path.join(root, 'trae-busy-home')
    fs.mkdirSync(busyHome, { recursive: true })
    const busyToken = 'trae-checkin-busy-token'
    fs.writeFileSync(path.join(busyHome, '.trae-auth.cn.json'), JSON.stringify({
      updatedAt: new Date().toISOString(),
      credentials: [
        { accessToken: busyToken, accountName: 'trae-忙', userId: 't-busy', host: 'https://api.trae.cn', edition: 'cn', expiredAt: now + 86400e3 },
      ],
    }, null, 2), 'utf8')
    const busyClaimDevices = []
    let busyClaimCount = 0
    const busyFetch = async (url, init = {}) => {
      assert(init.method === 'POST', 'Trae 9074 retry calls are POST')
      if (url === 'https://api.trae.cn/trae/api/v2/ug/checkin_credits/status') {
        return jsonResponse({ code: 0, checked_in: false, credits: 10, enable: true })
      }
      if (url === 'https://api.trae.cn/trae/api/v2/ug/checkin_credits/claim') {
        busyClaimCount += 1
        const device = String((init.headers && init.headers['x-device-id']) || '')
        busyClaimDevices.push(device)
        // First claim with the stable id is refused (9074); the rotated id succeeds.
        return busyClaimCount === 1
          ? jsonResponse({ code: 9074, message: 'current participants too many' })
          : jsonResponse({ code: 0, message: 'ok' })
      }
      throw new Error('unexpected trae 9074 fetch: ' + url)
    }

    const busyRun = await runTraeCheckin({ dshHome: busyHome, fetchImpl: busyFetch })
    assert(busyRun.ok === true, 'the 9074 retry sweep succeeds: ' + JSON.stringify(busyRun))
    assert(busyRun.claimed === 1 && busyRun.failed === 0,
      'the retry claims once and loses no account: ' + JSON.stringify({ c: busyRun.claimed, f: busyRun.failed }))
    assert(busyClaimCount === 2, 'the claim is retried exactly once after 9074, got ' + busyClaimCount)
    assert(busyClaimDevices.length === 2 && /^\d{16}$/.test(busyClaimDevices[0]) && /^\d{16}$/.test(busyClaimDevices[1]),
      'both claims carry 16-digit numeric device ids: ' + JSON.stringify(busyClaimDevices))
    assert(busyClaimDevices[0] !== busyClaimDevices[1],
      'the retry uses a DIFFERENT x-device-id (no permanent 9074 deadlock): ' + JSON.stringify(busyClaimDevices))
    ok('runTraeCheckin rotates x-device-id and recovers from a 9074 refusal')

    // -- f) getCheckinStatus summarises both channels for the same Beijing day --
    const status = getCheckinStatus({ dshHome: home })
    assert(status.ok === true && status.day === checkinDayBeijing(), 'the status is for today (Beijing)')
    assert(status.routes && status.routes.workbuddy && status.routes.trae && status.routes.doubao, 'all three channels are reported')
    const wbStatus = status.routes.workbuddy
    assert(wbStatus.doneCount === 2 && wbStatus.totalCount === 2 && wbStatus.done === true,
      'WorkBuddy reports 2/2 done: ' + JSON.stringify(wbStatus))
    assert(typeof wbStatus.lastAttemptAtMs === 'number', 'the last attempt timestamp is surfaced')
    assert(wbStatus.lastError === null, 'a healthy channel has no lastError')
    const traeStatus = status.routes.trae
    assert(traeStatus.doneCount === 2 && traeStatus.totalCount === 2 && traeStatus.done === true, 'Trae reports 2/2 done')
    // Doubao depends on this machine having a session (which the test cannot control), so the
    // assertion follows whatever the summary reports instead of assuming "not installed".
    const doubao = status.routes.doubao
    assert(doubao.available === true || doubao.available === false, 'the Doubao row declares availability')
    assert(doubao.totalCount === (doubao.available ? 1 : 0), 'the Doubao denominator follows availability')
    if (doubao.available === false) assert(doubao.done === true, 'an unavailable channel is never pending')
    assert(status.doneCount === 4 + doubao.doneCount, 'the totals add up: ' + JSON.stringify({ d: status.doneCount, t: status.totalCount }))
    assert(status.totalCount === 4 + doubao.totalCount, 'the denominators add up')
    assert(Array.isArray(status.pendingRoutes), 'pendingRoutes is a list')
    assert(status.allDone === (status.pendingRoutes.length === 0), 'allDone matches the pending list')
    assert(!status.pendingRoutes.includes('workbuddy') && !status.pendingRoutes.includes('trae'),
      'the two channels signed in above are no longer pending')
    ok('getCheckinStatus reads the three state files and reports per-channel doneCount / totalCount / done')

    // -- g) a failing account is a ROW, not a thrown error, and it is remembered --
    const failHome = path.join(root, 'fail-home')
    fs.mkdirSync(failHome, { recursive: true })
    writeWorkbuddyVaultEntry({
      dshHome: failHome,
      region: 'cn',
      account: { accessToken: 'at-failing-0123456789', uid: 'uid-failing', nickname: '坏账号', uin: '509999', region: 'cn' },
    })
    const failingRun = await runWorkbuddyCheckin({
      dshHome: failHome,
      fetchImpl: async () => jsonResponse({ code: 12151, msg: 'not choose login account', data: {} }),
    })
    assert(failingRun.route === 'workbuddy', 'the failing sweep still returns a report')
    assert(failingRun.ok === false, 'a refused account makes the sweep not-ok')
    assert(failingRun.failed === 1 && failingRun.claimed === 0 && failingRun.already === 0, 'the refusal is counted as a failure')
    assert(/12151/.test(String(failingRun.rows[0].error)), 'the upstream code reaches the row: ' + failingRun.rows[0].error)
    const failState = JSON.parse(fs.readFileSync(path.join(failHome, '.workbuddy-auto-checkin.cn.json'), 'utf8'))
    assert(failState.failures === 1, 'a failed sweep increments the consecutive-failure counter')
    assert(/12151/.test(String(failState.lastError)), 'the failure sentence is stored: ' + failState.lastError)
    const failStatus = getCheckinStatus({ dshHome: failHome })
    assert(failStatus.routes.workbuddy.done === false, 'the failed channel is not done')
    assert(/12151/.test(String(failStatus.routes.workbuddy.lastError)), 'getCheckinStatus surfaces the stored error')
    assert(failStatus.pendingRoutes.includes('workbuddy'), 'the failed channel is pending for the next sweep')
    ok('a per-account upstream refusal becomes a failed row and is remembered for the next sweep')

    // -- g2) probeCheckinStatus: live status only (never a claim), mirrored into the day files --
    // The panel needs to answer "is today really signed?" without waiting for the next sweep: the
    // probe asks each connector's own STATUS endpoint, records what it confirms, and never touches
    // the claim endpoint (a status poll must not be able to consume the reward).
    const probeHome = path.join(root, 'probe-home')
    fs.mkdirSync(probeHome, { recursive: true })
    const probeSignedWb = { accessToken: 'at-probe-signed-0123456789', uid: 'uid-probe-a', nickname: '探针甲', uin: '512001', region: 'cn' }
    const probePendingWb = { accessToken: 'at-probe-pending-0123456789', uid: 'uid-probe-b', nickname: '探针乙', uin: '512002', region: 'cn' }
    writeWorkbuddyVaultEntry({ dshHome: probeHome, region: 'cn', account: probeSignedWb })
    writeWorkbuddyVaultEntry({ dshHome: probeHome, region: 'cn', account: probePendingWb })
    const probeTraeSigned = 'trae-probe-signed-token'
    const probeTraePending = 'trae-probe-pending-token'
    fs.writeFileSync(path.join(probeHome, '.trae-auth.cn.json'), JSON.stringify({
      updatedAt: new Date().toISOString(),
      credentials: [
        { accessToken: probeTraeSigned, accountName: 'trae-探针已签', userId: 'tp-1', host: 'https://api.trae.cn', edition: 'cn', expiredAt: now + 86400e3 },
        { accessToken: probeTraePending, accountName: 'trae-探针未签', userId: 'tp-2', host: 'https://api.trae.cn', edition: 'cn', expiredAt: now + 86400e3 },
      ],
    }, null, 2), 'utf8')

    const probeCalls = []
    const probeFetch = async (url, init = {}) => {
      probeCalls.push({ url, init })
      assert(init.method === 'POST', 'probe calls are POST')
      const auth = String((init.headers && init.headers.Authorization) || '')
      if (url === 'https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status') {
        const done = auth.replace(/^Bearer /, '') === probeSignedWb.accessToken
        return jsonResponse({
          code: 0,
          data: { active: true, today_checked_in: done, streak_days: done ? 3 : 0, daily_credit: 5, today_credit: done ? 5 : 0 },
        })
      }
      if (url === 'https://api.trae.cn/trae/api/v2/ug/checkin_credits/status') {
        const done = auth.replace(/^Cloud-IDE-JWT /, '') === probeTraeSigned
        return jsonResponse({ code: 0, checked_in: done, credits: 5, enable: true })
      }
      // A claim call would mean the probe SPENT today's reward: fail loudly instead.
      throw new Error('probe must not call a claim endpoint: ' + url)
    }

    const probed = await probeCheckinStatus({ dshHome: probeHome, fetchImpl: probeFetch, routes: ['workbuddy', 'trae'] })
    assert(probed.probed === true, 'the live answer is flagged probed')
    assert(probed.day === checkinDayBeijing(), 'the probe reports the Beijing day')
    assert(probed.probeRoutes && probed.probeRoutes.workbuddy && probed.probeRoutes.trae,
      'both probed channels carry per-account detail: ' + JSON.stringify(Object.keys(probed.probeRoutes || {})))

    const wbProbe = probed.probeRoutes.workbuddy
    assert(wbProbe.route === 'workbuddy' && wbProbe.totalCount === 2 && wbProbe.doneCount === 1 && wbProbe.done === false,
      'WorkBuddy reports 1/2 from the live status: ' + JSON.stringify({ d: wbProbe.doneCount, t: wbProbe.totalCount, done: wbProbe.done }))
    assert(Array.isArray(wbProbe.rows) && wbProbe.rows.length === 2, 'one row per WorkBuddy account')
    assert(wbProbe.rows.some((row) => row.status === 'already' && row.checkedIn === true && row.credit === 5),
      'the signed account is reported as already with its credit: ' + JSON.stringify(wbProbe.rows))
    assert(wbProbe.rows.some((row) => row.status === 'pending' && row.checkedIn === false), 'the unsigned account stays pending')
    assert(wbProbe.rows.every((row) => row.accountId && row.accountName), 'every row names its account')

    const traeProbe = probed.probeRoutes.trae
    assert(traeProbe.totalCount === 2 && traeProbe.doneCount === 1 && traeProbe.done === false,
      'Trae reports 1/2 from the live status: ' + JSON.stringify({ d: traeProbe.doneCount, t: traeProbe.totalCount }))
    assert(traeProbe.rows.some((row) => row.status === 'already') && traeProbe.rows.some((row) => row.status === 'pending'),
      'Trae rows carry both states')

    assert(probeCalls.length === 4, 'two WorkBuddy + two Trae status reads = 4 requests, got ' + probeCalls.length)
    assert(probeCalls.every((call) => call.url === 'https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status'
      || call.url === 'https://api.trae.cn/trae/api/v2/ug/checkin_credits/status'),
    'the probe only ever calls the status endpoints: ' + probeCalls.map((call) => call.url).join(', '))
    const traeProbeCall = probeCalls.find((call) => call.url.endsWith('/checkin_credits/status'))
    assert(/^\d{16}$/.test(String(traeProbeCall.init.headers['x-device-id'] || '')),
      'the Trae status read carries the 16-digit x-device-id (the "already done" answer is keyed on it)')

    const probeWbState = JSON.parse(fs.readFileSync(path.join(probeHome, '.workbuddy-auto-checkin.cn.json'), 'utf8'))
    assert(probeWbState.day === checkinDayBeijing(), 'the probe records the Beijing day')
    assert(Array.isArray(probeWbState.doneAccountIds) && probeWbState.doneAccountIds.length === 1,
      'only the signed WorkBuddy account is mirrored into the state file: ' + JSON.stringify(probeWbState.doneAccountIds))
    assert(probeWbState.scopeSize === 2, 'the probed scope size is recorded')
    assert(probeWbState.regions && probeWbState.regions.cn && probeWbState.regions.cn.doneAccountIds.length === 1,
      'the connector-compatible regions.cn block is written too (dsh-connect-workbuddy reads it)')
    const probeTraeState = JSON.parse(fs.readFileSync(path.join(probeHome, '.trae-auto-checkin.cn.json'), 'utf8'))
    assert(probeTraeState.day === checkinDayBeijing() && probeTraeState.doneAccountIds.length === 1,
      'only the checked-in Trae account is mirrored into the state file')
    assert(JSON.stringify(probeTraeState.done) === JSON.stringify(probeTraeState.doneAccountIds),
      'the upstream `done` array stays in sync with the probed ids')

    // What the panel reads back is the merged disk summary, now reflecting the probe.
    assert(probed.routes.workbuddy.doneCount === 1 && probed.routes.workbuddy.totalCount === 2,
      'the merged summary reflects the probe: ' + JSON.stringify(probed.routes.workbuddy))
    assert(probed.routes.trae.doneCount === 1 && probed.routes.trae.totalCount === 2, 'the Trae summary reflects the probe')
    assert(probed.pendingRoutes.includes('workbuddy') && probed.pendingRoutes.includes('trae'),
      'a half-signed day stays pending (never reported as done)')

    const reprobed = await probeCheckinStatus({ dshHome: probeHome, fetchImpl: probeFetch, routes: ['workbuddy'] })
    assert(reprobed.probeRoutes.workbuddy.doneCount === 1 && reprobed.probeRoutes.workbuddy.rows.length === 2,
      'a repeated probe is idempotent')
    assert(!reprobed.probeRoutes.trae, 'only the requested channel is re-probed')
    assert(probeCalls.length === 6, 'the second probe sent only the two requested status reads, got ' + probeCalls.length)

    // Doubao is answered locally (no status endpoint this module may call): the probe reports the
    // sealed browser session and today's recorded outcome, and sends no request at all.
    const doubaoProbe = await probeCheckinStatus({ dshHome: probeHome, fetchImpl: probeFetch, routes: ['doubao'] })
    const doubaoRoute = doubaoProbe.probeRoutes.doubao
    assert(doubaoRoute && doubaoRoute.source === 'local-state', 'the Doubao probe is answered from local state')
    assert(Array.isArray(doubaoRoute.rows) && doubaoRoute.rows.length === 1, 'the Doubao probe reports exactly one row')
    assert(doubaoRoute.totalCount === (doubaoRoute.available ? 1 : 0), 'the Doubao denominator follows the browser session')
    assert(doubaoProbe.routes.doubao && doubaoProbe.routes.doubao.day === checkinDayBeijing(), 'the merged Doubao summary is still reported')
    assert(probeCalls.length === 6, 'the Doubao probe sends no network request, got ' + probeCalls.length)
    ok('probeCheckinStatus reads only the status endpoints, mirrors the signed accounts and leaves the rest pending')

    // -- h) stdio: neon_dsh_state checkinStatus / checkinRun are real, network-free actions --
    const serverRoot = path.join(root, 'server')
    const routesDir = path.join(serverRoot, 'routes')
    const dataDir = path.join(serverRoot, 'data')
    const serverHome = path.join(serverRoot, 'dsh-home')
    const userHome = path.join(serverRoot, 'user-home')
    for (const dir of [routesDir, dataDir, serverHome, userHome]) fs.mkdirSync(dir, { recursive: true })
    for (const file of ['channels.json', 'apikey.yml', 'account.yml']) {
      fs.copyFileSync(path.join(pluginRoot, 'routes', file), path.join(routesDir, file))
    }
    const session = await runServerSession({
      fixtures: {
        root: serverRoot,
        routesDir,
        dataDir,
        dshHome: serverHome,
        home: userHome,
        appData: path.join(serverRoot, 'AppData'),
      },
      requests: [
        {
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'checkin-test', version: '1.0' } },
        },
        { id: 2, method: 'tools/list', params: {} },
        { id: 3, method: 'tools/call', params: { name: 'neon_dsh_state', arguments: { action: 'checkinStatus' } } },
        // trae only: no credential file in this home, so the sweep is a no-network no-op.
        { id: 4, method: 'tools/call', params: { name: 'neon_dsh_state', arguments: { action: 'checkinRun', routes: ['trae'] } } },
        { id: 5, method: 'tools/call', params: { name: 'deepseek_accounts', arguments: { action: 'checkin_status' } } },
        // probe: true on an empty home must stay network-free (nothing signed in, Doubao is local).
        { id: 6, method: 'tools/call', params: { name: 'neon_dsh_state', arguments: { action: 'checkinStatus', probe: true, routes: ['workbuddy', 'trae'] } } },
      ],
    })
    try {
      assert(session.exit && session.exit.code === 0, 'server.mjs exited cleanly: ' + JSON.stringify(session.exit) + '\n' + session.stderr.slice(-2000))
      resultOf(session, 1)
      const tools = (resultOf(session, 2).tools || [])
      const stateTool = tools.find((tool) => tool.name === 'neon_dsh_state')
      const accountsTool = tools.find((tool) => tool.name === 'deepseek_accounts')
      assert(stateTool && accountsTool, 'both account tools are listed')
      const stateActions = stateTool.inputSchema.properties.action.enum
      assert(stateActions.includes('checkinStatus') && stateActions.includes('checkinRun'),
        'neon_dsh_state advertises checkinStatus / checkinRun')
      assert(stateTool.inputSchema.properties.routes && stateTool.inputSchema.properties.force,
        'neon_dsh_state declares the routes / force arguments')
      assert(stateTool.inputSchema.properties.probe && stateTool.inputSchema.properties.probe.type === 'boolean',
        'neon_dsh_state declares the probe argument (live check-in status)')
      const accountActions = accountsTool.inputSchema.properties.action.enum
      assert(accountActions.includes('checkin_status') && accountActions.includes('checkin_run'),
        'deepseek_accounts advertises the checkin_status / checkin_run aliases')
      assert(accountsTool.inputSchema.properties.probe && accountsTool.inputSchema.properties.probe.type === 'boolean',
        'deepseek_accounts declares the probe argument (live check-in status)')

      const statusRes = resultOf(session, 3)
      assert(statusRes.isError === false, 'neon_dsh_state checkinStatus did not error: ' + textOf(statusRes))
      const structured = statusRes.structuredContent || {}
      assert(structured.action === 'checkinStatus', 'the action is echoed')
      assert(structured.day === checkinDayBeijing(), 'the reported day is today (Beijing)')
      assert(structured.routes && structured.routes.workbuddy && structured.routes.trae && structured.routes.doubao,
        'all three channels are present in the tool answer')
      for (const key of ['day', 'doneCount', 'totalCount', 'done', 'lastAttemptAtMs', 'lastError']) {
        assert(key in structured.routes.workbuddy, 'the per-channel summary declares ' + key)
      }
      assert(structured.routes.workbuddy.totalCount === 0, 'an empty home reports nothing to sign in')
      ok('neon_dsh_state checkinStatus answers over stdio with the per-channel summary')

      const runRes = resultOf(session, 4)
      assert(runRes.isError === false, 'neon_dsh_state checkinRun did not error: ' + textOf(runRes))
      const runStructured = runRes.structuredContent || {}
      assert(runStructured.action === 'checkinRun', 'the action is echoed')
      assert(runStructured.claimed === 0 && runStructured.failed === 0, 'an empty Trae pool claims nothing and fails nothing')
      assert(Array.isArray(runStructured.routes) && runStructured.routes.length === 1, 'only the requested channel ran')
      assert(runStructured.routes[0].route === 'trae', 'the requested channel is the one reported')
      for (const key of ['route', 'ok', 'claimed', 'already', 'failed', 'durationMs', 'rows']) {
        assert(key in runStructured.routes[0], 'the per-channel run result declares ' + key)
      }
      assert('lastError' in runStructured.routes[0] && 'error' in runStructured.routes[0],
        'the per-channel run result declares lastError / error')
      assert(Array.isArray(runStructured.routes[0].rows), 'the per-channel run result always carries a rows array')
      assert(Array.isArray(runStructured.checkinStatus) === false && runStructured.checkinStatus && runStructured.checkinStatus.trae,
        'the sweep also returns the merged checkinStatus')
      assert(typeof runStructured.checkedAtMs === 'number', 'the sweep reports checkedAtMs')
      assert(fs.existsSync(path.join(serverHome, '.trae-auto-checkin.cn.json')),
        'the sweep recorded the day in the effective DSH home')
      const runState = JSON.parse(fs.readFileSync(path.join(serverHome, '.trae-auto-checkin.cn.json'), 'utf8'))
      assert(runState.day === checkinDayBeijing() && Array.isArray(runState.doneAccountIds) && runState.doneAccountIds.length === 0,
        'the day is recorded even when there was nothing to claim')
      ok('neon_dsh_state checkinRun runs the requested channel and records the day')

      const aliasRes = resultOf(session, 5)
      assert(aliasRes.isError === false, 'deepseek_accounts checkin_status did not error: ' + textOf(aliasRes))
      assert((aliasRes.structuredContent || {}).action === 'checkinStatus', 'checkin_status maps to checkinStatus')
      assert(aliasRes.structuredContent.routes && aliasRes.structuredContent.routes.trae, 'the alias returns the same summary')
      ok('deepseek_accounts checkin_status is a working alias')

      const probeRes = resultOf(session, 6)
      assert(probeRes.isError === false, 'neon_dsh_state checkinStatus probe:true did not error: ' + textOf(probeRes))
      const probeStructured = probeRes.structuredContent || {}
      assert(probeStructured.probed === true, 'the answer is flagged probed')
      assert(probeStructured.probeRoutes && probeStructured.probeRoutes.workbuddy && probeStructured.probeRoutes.trae,
        'the requested channels carry per-account detail: ' + JSON.stringify(Object.keys(probeStructured.probeRoutes || {})))
      assert(Array.isArray(probeStructured.probeRoutes.workbuddy.rows) && probeStructured.probeRoutes.workbuddy.rows.length === 0,
        'an empty home probes nothing (no account, no request)')
      assert(probeStructured.probeRoutes.workbuddy.totalCount === 0 && probeStructured.probeRoutes.trae.totalCount === 0,
        'the probed denominators follow what is signed in')
      ok('neon_dsh_state checkinStatus probe:true forwards the flag and returns probeRoutes over stdio')
    } finally {
      cleanup(serverRoot)
    }
  } finally {
    cleanup(root)
  }
}

// Build the REAL saveQwenworkCredentialPayload (extracted from server.mjs) bound to one fixture
// DSH home, so the pool integration is executed rather than pattern-matched.
function qwenworkSaveProbe(serverSource, home, yamlMod) {
  const saveSource = extractFunction(serverSource, 'function saveQwenworkCredentialPayload(')
  const credFile = path.join(home, '.credentials.yaml')
  return vm.runInNewContext(`(${saveSource})`, {
    fs,
    path,
    process,
    normalizeQwenworkSiteId,
    loadYaml: () => yamlMod,
    ensureEffectiveDshHome: () => home,
    readCredentialFile: () => {
      if (!fs.existsSync(credFile)) return null
      try { return yamlMod.parse(fs.readFileSync(credFile, 'utf8')) } catch { return null }
    },
    upsertQwenworkPoolAccount,
  })
}

// ---------- 6b. Doubao check-in counters + readable failures ----------

// `doubaoSignin()` lives inside the connector's minified bundle and cannot be imported by name,
// so a tiny fixture module with a `function doubaoSignin(...)` declaration stands in for it —
// `resolveDoubaoSignin` discovers the export by function.name, exactly as it does in production.
// The SAME file is rewritten between cases: a second matching file would be skipped because
// Node caches ESM modules, so keeping one file makes every case observe the new body.
function writeDoubaoConnectorFixture(dir, body) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'doubao-fixture.js'),
    `import fs from 'node:fs';\n` +
    `import path from 'node:path';\n` +
    `export function doubaoSignin() { return JSON.parse(fs.readFileSync(path.join(${JSON.stringify(dir)}, 'state.json'), 'utf8')) }\n`,
    'utf8')
}

async function testDoubaoCheckinResult() {
  step('6b. Doubao check-in: numeric counters, per-account rows and readable error detail')

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-doubao-checkin-'))
  try {
    const home = path.join(root, 'dsh-home')
    const libDir = path.join(root, 'doubao-lib')
    fs.mkdirSync(home, { recursive: true })
    writeJson(path.join(libDir, 'state.json'), { ok: false, reason: 'upstream_error', detail: 'HTTP 500 @ claim' })
    writeDoubaoConnectorFixture(libDir)

    const failed = await runDoubaoCheckin({ dshHome: home, doubaoLibDir: libDir })
    assert(failed.route === 'doubao' && failed.ok === false, 'the Doubao result names its route and is not ok')
    // The bug: a failed Doubao sweep used to carry NO failed counter, so the panel's totals
    // silently dropped it. Now every branch declares all three numeric counters.
    assert(failed.failed === 1 && failed.claimed === 0 && failed.already === 0,
      'a failed Doubao run reports failed=1, claimed=0, already=0: ' + JSON.stringify(failed))
    assert(/上游返回异常/.test(String(failed.error)) && /HTTP 500 @ claim/.test(String(failed.error)),
      'the upstream_error reason becomes readable Chinese carrying the detail: ' + failed.error
    )
    assert(failed.reason === 'upstream_error' && failed.detail === 'HTTP 500 @ claim',
      'the raw reason / detail are kept for diagnosis: ' + JSON.stringify(failed))
    assert(Array.isArray(failed.rows) && failed.rows.length === 1, 'the failed run carries one detail row')
    assert(failed.rows[0].accountId === 'doubao' && failed.rows[0].accountName === '豆包（浏览器会话）',
      'the row names the browser session')
    assert(failed.rows[0].status === 'failed' && /HTTP 500/.test(String(failed.rows[0].error)),
      'the row repeats no more than its own readable error: ' + JSON.stringify(failed.rows[0]))

    const stateFile = path.join(home, '.doubao-auto-checkin.json')
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    assert(/上游返回异常/.test(String(state.lastError)) && /HTTP 500/.test(String(state.lastError)),
      'the readable sentence (detail included) is stored for getCheckinStatus')
    ok('runDoubaoCheckin failure: failed=1, human-readable Chinese error with detail, one failure row')

    // Every documented reason must have a readable sentence; an unknown reason still survives.
    const cases = [
      ['login_expired', '登录已过期，请重新登录豆包'],
      ['campaign_changed', '活动已换期，请更新豆包连接器'],
      ['network_error', '网络不可达'],
      ['upstream_error', '上游返回异常'],
      ['something_new', 'something_new'],
    ]
    for (const [reason, text] of cases) {
      writeJson(stateFile, { day: checkinDayBeijing(), status: 'pending' })
      // Keep the failure body parameterised by a mutable variable so the cached ESM module
      // observes the new case without re-importing the file.
      writeJson(path.join(libDir, 'state.json'), { reason, detail: 'DIAG-' + reason })
      const run = await runDoubaoCheckin({ dshHome: home, doubaoLibDir: libDir, force: true })
      assert(run.failed === 1 && run.claimed === 0 && run.already === 0, reason + ' is counted as one failure')
      assert(run.error.indexOf(text) === 0, reason + ' maps to a readable sentence: ' + run.error)
      assert(run.error.endsWith('：DIAG-' + reason), reason + ' appends its detail: ' + run.error)
      assert(run.reason === reason && run.detail === 'DIAG-' + reason, reason + ' keeps the raw diagnosis')
    }
    ok('all Doubao reasons are human-readable, append their detail and keep reason / detail')

    // -- a cache hit is "already" and carries all three counters too --
    writeJson(stateFile, { day: checkinDayBeijing(), status: 'signed', rewardAmount: 5 })
    const cached = await runDoubaoCheckin({ dshHome: home, doubaoLibDir: libDir })
    assert(cached.ok === true && cached.already === 1 && cached.claimed === 0 && cached.failed === 0,
      'a cached day is an already for this sweep: ' + JSON.stringify(cached))
    assert(Array.isArray(cached.rows) && cached.rows.length === 1 && cached.rows[0].status === 'signed',
      'the cached row still describes the browser session')
    ok('a cached Doubao day reports already=1 and a browser-session row')

    // -- a fresh claim is claimed=1 and the row carries the reward --
    writeJson(stateFile, { day: '1999-01-01', status: 'failed' })
    writeJson(path.join(libDir, 'state.json'), { ok: true, rewardAmount: 7 })
    const claimed = await runDoubaoCheckin({ dshHome: home, doubaoLibDir: libDir, force: true })
    assert(claimed.ok === true && claimed.claimed === 1 && claimed.already === 0 && claimed.failed === 0,
      'a fresh reward is one claim: ' + JSON.stringify(claimed))
    assert(claimed.rows[0].credit === 7, 'the successful row carries the reward amount')
    const reload = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    assert(reload.rewardAmount === 7, 'the cached day remembers the reward for the next report')
    ok('a fresh Doubao claim reports claimed=1 and a credited row')
  } finally {
    cleanup(root)
  }
}

// ---------- 7. QwenWork native PKCE device flow ----------

async function testQwenworkDeviceFlow() {
  step('7. QwenWork device flow: exact authorisation URL, nonce/challenge poll check, credential callback')

  // -- a) the exact authorisation page each site needs (PKCE S256 + nonce + machine id) --
  const started = qwenworkDeviceStart({ siteId: 'cn', openBrowser: false, machineId: 'machine-cn-1' })
  assert(started.ok === true, 'device start ok: ' + JSON.stringify(started))
  assert(started.route === 'qwenwork', "the result is route 'qwenwork'")
  assert(started.siteId === 'cn', 'siteId echoed back')
  assert(/^qwo_[0-9a-f]{32}$/.test(started.loginId), 'loginId is qwo_ + 32 hex chars (got ' + started.loginId + ')')
  assert(started.browserOpened === false, 'openBrowser:false launches no browser')
  assert(started.expiresIn === 300, 'the session expires in 300s')

  const uri = new URL(started.verificationUri)
  assert(`${uri.origin}${uri.pathname}` === 'https://gateway.qwenwork.cn/device/selectAccounts',
    'cn authorises at https://gateway.qwenwork.cn/device/selectAccounts (got ' + started.verificationUri + ')')
  assert(
    started.verificationUri.startsWith('https://gateway.qwenwork.cn/device/selectAccounts?challenge='),
    'the cn URL starts with the exact upstream prefix',
  )
  const qs = uri.searchParams
  assert([...qs.keys()].join(',') === 'challenge,challenge_method,nonce,machine_id,client_id,redirect_uri',
    'the query parameter order is the upstream buildAuthUrl order (got ' + [...qs.keys()].join(',') + ')')
  assert(/^[A-Za-z0-9_-]{43}$/.test(qs.get('challenge')), 'challenge is a base64url sha256 (43 chars)')
  assert(qs.get('challenge_method') === 'S256', 'challenge_method=S256')
  assert(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(qs.get('nonce')),
    'nonce is a uuid (got ' + qs.get('nonce') + ')')
  assert(qs.get('machine_id') === 'machine-cn-1', 'machine_id is the one that was passed in')
  assert(qs.get('client_id') === 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb', 'cn client_id matches the upstream constant')
  assert(qs.get('redirect_uri') === 'qwenwork-cn://', 'cn redirect_uri is qwenwork-cn://')
  assert(started.verificationUri.includes('redirect_uri=qwenwork-cn%3A%2F%2F'), 'the redirect scheme is percent-encoded like the upstream')
  ok('qwenworkDeviceStart builds the exact cn /device/selectAccounts URL (S256 challenge, uuid nonce, machine_id)')

  const intl = qwenworkDeviceStart({ siteId: 'global', openBrowser: false, machineId: 'machine-intl-1' })
  assert(intl.ok === true && intl.siteId === 'intl', "siteId 'global' normalises to 'intl'")
  const intlUri = new URL(intl.verificationUri)
  assert(intlUri.origin === 'https://gateway.qwenwork.ai' && intlUri.pathname === '/device/selectAccounts',
    'intl authorises at https://gateway.qwenwork.ai/device/selectAccounts (got ' + intl.verificationUri + ')')
  assert(intlUri.searchParams.get('client_id') === 'cc65e5fc-05bd-4f5d-a4e8-0df19aa3d75a', 'intl client_id matches the upstream constant')
  assert(intlUri.searchParams.get('redirect_uri') === 'qwenwork://', 'intl redirect_uri is qwenwork://')
  assert(intlUri.searchParams.get('machine_id') === 'machine-intl-1', 'intl session keeps its own machine id')
  assert(intl.loginId !== started.loginId, 'each start issues a distinct login session')
  ok('siteId=intl/global uses the .ai gateway, its own client_id and the qwenwork:// redirect')

  assert(normalizeQwenworkSiteId('') === 'cn' && normalizeQwenworkSiteId('CN') === 'cn', 'an omitted siteId defaults to cn')
  assert(normalizeQwenworkSiteId('mars') === '', 'an unknown site name normalises to an empty id')
  const badSite = qwenworkDeviceStart({ siteId: 'mars', openBrowser: false })
  assert(badSite.ok === false && /siteId/.test(badSite.error), 'an unknown siteId is refused before anything is issued: ' + badSite.error)

  // -- b) the browser really receives that URL (launcher stubbed, nothing is spawned) --
  const launches = []
  const opened = qwenworkDeviceStart({
    siteId: 'cn',
    machineId: 'machine-browser',
    spawnImpl: (cmd, args) => { launches.push({ cmd, args }); return { unref() {}, on() {} } },
    platform: 'win32',
  })
  assert(opened.browserOpened === true && launches.length === 1, 'openBrowser defaults to true and launches once')
  assert(
    launches[0].args[launches[0].args.length - 1] === `Start-Process -FilePath '${opened.verificationUri}'`,
    'the authorisation URL reaches the launcher as a PowerShell literal (its `&` survives)',
  )
  ok('the authorisation page is handed to the browser launcher verbatim')

  // -- c) poll: 404 keeps waiting, a mismatched nonce is refused, a matching token completes --
  const token = makeJwt({
    user_id: 'u-1',
    username: 'qwen-user',
    email: 'q@example.com',
    biz_org_id: 'org-9',
    team_id: 'team-3',
    exp: Math.floor(Date.now() / 1000) + 3600,
  })
  const pollCalls = []
  let phase = 'pending'
  const fetchImpl = async (url, init = {}) => {
    pollCalls.push({ url, init })
    assert(init.method === 'GET', 'the device token poll is a GET')
    const parsed = new URL(url)
    assert(parsed.pathname === '/api/v1/deviceToken/poll', 'poll path is /api/v1/deviceToken/poll (got ' + parsed.pathname + ')')
    assert([...parsed.searchParams.keys()].join(',') === 'nonce,verifier,challenge_method',
      'the poll query order is nonce, verifier, challenge_method (got ' + [...parsed.searchParams.keys()].join(',') + ')')
    assert(parsed.searchParams.get('challenge_method') === 'S256', 'the poll announces S256')
    const verifier = parsed.searchParams.get('verifier')
    assert(/^[A-Za-z0-9_-]{64}$/.test(String(verifier || '')), 'verifier is 48 random bytes base64url (64 chars)')
    if (phase === 'pending') return jsonResponse({}, 404)
    if (phase === 'http500') return { ok: false, status: 500, text: async () => 'gateway exploded' }
    const nonce = parsed.searchParams.get('nonce')
    return jsonResponse({
      token,
      refresh_token: 'qwen-refresh-1',
      expires_in: 3600,
      refresh_token_expires_in: 86400,
      nonce: phase === 'mismatch' ? 'other-nonce' : nonce,
      // The upstream echoes the challenge it stored for THIS verifier: deriving it the same
      // way here proves the module's PKCE pairing, not just a copied query parameter.
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      user_id: 'u-1',
      user_name: '千问办公用户',
    })
  }

  const pending = await qwenworkDevicePoll({ loginId: started.loginId, fetchImpl })
  assert(pending.ok === true && pending.done === false, 'a 404 from the gateway means "still waiting": ' + JSON.stringify(pending))
  assert(pollCalls.length === 1, 'one request per poll')
  assert(pollCalls[0].url.startsWith('https://gateway.qwenwork.cn/api/v1/deviceToken/poll?'), 'the cn session polls the cn gateway')
  const firstPoll = new URL(pollCalls[0].url)
  assert(firstPoll.searchParams.get('nonce') === qs.get('nonce'), 'the poll reuses the authorisation nonce')
  assert(
    createHash('sha256').update(firstPoll.searchParams.get('verifier')).digest('base64url') === qs.get('challenge'),
    'the poll verifier hashes to the challenge the browser authorised (PKCE pairing)',
  )
  ok('a 404 poll stays pending and the verifier provably belongs to the authorisation challenge')

  // A response minted for another authorisation must never be stored.
  const mismatchSession = qwenworkDeviceStart({ siteId: 'cn', openBrowser: false, machineId: 'machine-mismatch' })
  phase = 'mismatch'
  let mismatchCallback = 0
  const mismatch = await qwenworkDevicePoll({
    loginId: mismatchSession.loginId,
    fetchImpl,
    onCredential: () => { mismatchCallback += 1 },
  })
  assert(mismatch.ok === false && mismatch.done === true, 'a nonce/challenge mismatch is terminal')
  assert(/不匹配/.test(String(mismatch.error)), 'the refusal explains the mismatch: ' + mismatch.error)
  assert(mismatchCallback === 0, 'nothing is persisted for a mismatched response')
  const afterMismatch = await qwenworkDevicePoll({ loginId: mismatchSession.loginId, fetchImpl })
  assert(afterMismatch.ok === false && /会话/.test(String(afterMismatch.error)), 'a mismatched session is dropped')
  ok('a device token minted for another nonce/challenge is refused and the session dropped')

  phase = 'ok'
  const successSession = qwenworkDeviceStart({ siteId: 'cn', openBrowser: false, machineId: 'machine-ok-1' })
  let savedSite = null
  let savedPayload = null
  const done = await qwenworkDevicePoll({
    loginId: successSession.loginId,
    fetchImpl,
    onCredential: async (siteId, payload) => { savedSite = siteId; savedPayload = payload },
  })
  assert(done.ok === true && done.done === true, 'a matching token completes the login: ' + JSON.stringify(done))
  assert(done.siteId === 'cn', 'the completed poll names its site')
  assert(done.accountName === '千问办公用户', 'the completed poll names the account (got ' + done.accountName + ')')
  assert(!JSON.stringify(done).includes(token), 'the poll result never carries the raw token')
  assert(savedSite === 'cn', 'onCredential receives the site id')
  assert(savedPayload.schemaVersion === 3, 'the payload carries schemaVersion 3 (got ' + savedPayload.schemaVersion + ')')
  assert(savedPayload.siteId === 'cn', 'the payload records the site it was authorised for')
  assert(savedPayload.token === token, 'the payload carries the token so the caller can persist it')
  assert(savedPayload.refreshToken === 'qwen-refresh-1', 'the payload carries refreshToken')
  assert(savedPayload.loginMethod === 'device-flow', "loginMethod is 'device-flow'")
  assert(savedPayload.loginDeviceId === 'machine-ok-1', 'loginDeviceId is the machine id the session started with')
  assert(
    typeof savedPayload.expiresAt === 'string' && Date.parse(savedPayload.expiresAt) > Date.now(),
    'expiresAt comes from expires_in as a FUTURE ISO timestamp (got ' + savedPayload.expiresAt + ')',
  )
  assert(
    typeof savedPayload.refreshTokenExpiresAt === 'string'
      && Date.parse(savedPayload.refreshTokenExpiresAt) > Date.parse(savedPayload.expiresAt),
    'refreshTokenExpiresAt comes from refresh_token_expires_in',
  )
  assert(savedPayload.user.id === 'u-1' && savedPayload.user.username === 'qwen-user', 'user id/username parsed')
  assert(savedPayload.user.name === '千问办公用户', 'user name from the poll body')
  assert(savedPayload.user.email === 'q@example.com', 'email recovered from the JWT claims')
  assert(savedPayload.user.organizationId === 'org-9', 'organizationId from biz_org_id')
  assert(savedPayload.user.teamId === 'team-3', 'teamId from the JWT claims')
  assert(savedPayload.user.dataPolicyAgreed === true, 'dataPolicyAgreed recorded')
  const afterDone = await qwenworkDevicePoll({ loginId: successSession.loginId, fetchImpl })
  assert(afterDone.ok === false && /会话/.test(String(afterDone.error)), 'a completed session is dropped, so a re-poll is terminal')
  ok('a matching 200 completes the login, hands the full device-flow credential to onCredential, and never returns the token')

  // -- d) terminal failures are reported, never thrown --
  const failSession = qwenworkDeviceStart({ siteId: 'cn', openBrowser: false, machineId: 'machine-500' })
  phase = 'http500'
  const httpFailed = await qwenworkDevicePoll({ loginId: failSession.loginId, fetchImpl })
  assert(httpFailed.ok === false && httpFailed.done === true, 'a non-200/404 answer is terminal')
  assert(/http 500/.test(String(httpFailed.error)) && /gateway exploded/.test(String(httpFailed.error)),
    'the failure sentence carries the status and the body preview: ' + httpFailed.error)

  phase = 'ok'
  const throwSession = qwenworkDeviceStart({ siteId: 'cn', openBrowser: false, machineId: 'machine-throw' })
  const persistFailed = await qwenworkDevicePoll({
    loginId: throwSession.loginId,
    fetchImpl,
    onCredential: () => { throw new Error('yaml 写入失败') },
  })
  assert(persistFailed.ok === false && persistFailed.done === true, 'a persistence failure is a terminal answer')
  assert(/yaml 写入失败/.test(String(persistFailed.error)), 'the persistence error reaches the caller: ' + persistFailed.error)

  const unknown = await qwenworkDevicePoll({ loginId: 'qwo_missing' })
  assert(unknown.ok === false && unknown.done === true && /会话/.test(String(unknown.error)), 'an unknown loginId is terminal')
  const noId = await qwenworkDevicePoll({})
  assert(noId.ok === false && /loginId/.test(String(noId.error)), 'loginId is required')
  const networkDown = await qwenworkDevicePoll({
    loginId: qwenworkDeviceStart({ siteId: 'cn', openBrowser: false, machineId: 'machine-net' }).loginId,
    fetchImpl: async () => { throw new Error('ECONNRESET') },
  })
  assert(networkDown.ok === true && networkDown.done === false, 'a transient network failure stays pending')
  ok('http failures / persistence failures / unknown sessions are reported, a network blip only stays pending')

  // The intl session must poll its own gateway.
  phase = 'pending'
  const intlPoll = await qwenworkDevicePoll({ loginId: intl.loginId, fetchImpl })
  assert(intlPoll.ok === true && intlPoll.done === false && intlPoll.siteId === 'intl', 'the intl session polls and stays pending')
  const lastPoll = new URL(pollCalls[pollCalls.length - 1].url)
  assert(lastPoll.origin === 'https://gateway.qwenwork.ai', 'the intl session polls the .ai gateway (got ' + lastPoll.origin + ')')
  assert(lastPoll.searchParams.get('nonce') === intlUri.searchParams.get('nonce'), 'the intl poll reuses its own nonce')
  ok('each session polls the gateway it was started for')

  // -- e) server.mjs writes the credential record into .credentials.yaml --
  const serverSource = fs.readFileSync(serverPath, 'utf8')
  const yamlMod = await import('yaml')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-qwenwork-save-'))
  try {
    const home = path.join(root, 'dsh-home')
    fs.mkdirSync(home, { recursive: true })
    const credFile = path.join(home, '.credentials.yaml')
    fs.writeFileSync(credFile, yamlMod.stringify({
      refs: { DEEPSEEK_API_KEY: 'sk-keep-me' },
      records: { 'deepseek-account-platform/default': { kind: 'oauth', payload: { token: 'other-token' } } },
    }), 'utf8')
    const save = qwenworkSaveProbe(serverSource, home, yamlMod)

    const savedCn = save('cn', savedPayload)
    assert(savedCn.ok === true, 'saveQwenworkCredentialPayload reports ok')
    assert(savedCn.recordKey === 'llm-qwenwork/cn', 'the record key is llm-qwenwork/cn (got ' + savedCn.recordKey + ')')
    assert(savedCn.credentialFile === credFile, 'the write landed in <dshHome>/.credentials.yaml')
    assert(savedCn.backupFile && fs.existsSync(savedCn.backupFile), 'the previous file is backed up before the rewrite')

    const document = yamlMod.parse(fs.readFileSync(credFile, 'utf8'))
    const record = document.records['llm-qwenwork/cn']
    assert(record && record.kind === 'grant', "the record is kind 'grant' (got " + (record && record.kind) + ')')
    assert(Object.keys(record).sort().join(',') === 'kind,payload',
      'the record carries EXACTLY kind + payload — the credential store rejects `unknown field "updatedAt"` (got ' + Object.keys(record).join(',') + ')')
    assert(record.updatedAt === undefined, 'no updatedAt is written into the credential record')
    assert(record.payload && record.payload.token === token, 'the payload (with the token) is stored')
    assert(record.payload.loginMethod === 'device-flow', 'the stored payload keeps loginMethod device-flow')
    assert(record.payload.refreshToken === 'qwen-refresh-1', 'the stored payload keeps the refresh token')
    assert(record.payload.schemaVersion === 3, 'the stored payload is schemaVersion 3 (got ' + record.payload.schemaVersion + ')')
    assert(record.payload.siteId === 'cn', 'the stored payload names its site')
    assert(document.refs.DEEPSEEK_API_KEY === 'sk-keep-me', 'an unrelated refs entry survives the rewrite')
    assert(document.records['deepseek-account-platform/default'].payload.token === 'other-token',
      'an unrelated credential record survives the rewrite')

    const savedIntl = save('global', { ...savedPayload, token: 'intl-token-abc' })
    assert(savedIntl.recordKey === 'llm-qwenwork/intl', "'global' persists under llm-qwenwork/intl")
    const merged = yamlMod.parse(fs.readFileSync(credFile, 'utf8'))
    assert(merged.records['llm-qwenwork/cn'].payload.token === token, 'the cn record is still there after the intl write')
    assert(merged.records['llm-qwenwork/intl'].payload.token === 'intl-token-abc', 'the intl record was added')
    assert(Object.keys(merged.records).length === 3, 'no record was dropped or duplicated')
    assert(!fs.readdirSync(home).some((name) => name.includes('.tmp')), 'no temp file is left behind')

    let badSite = null
    try { save('mars', savedPayload) } catch (err) { badSite = err }
    assert(badSite && /siteId/.test(badSite.message), 'an unknown site is refused')
    let noToken = null
    try { save('cn', { schemaVersion: 1 }) } catch (err) { noToken = err }
    assert(noToken && /token/.test(noToken.message), 'a payload without a token is refused')
    ok('saveQwenworkCredentialPayload writes / merges llm-qwenwork/<site> records atomically with a backup')

    // -- f) the tool actions route route=qwenwork into the device flow (no network, no browser) --
    const serverRoot = path.join(root, 'server')
    const routesDir = path.join(serverRoot, 'routes')
    const dataDir = path.join(serverRoot, 'data')
    const serverHome = path.join(serverRoot, 'dsh-home')
    const userHome = path.join(serverRoot, 'user-home')
    for (const dir of [routesDir, dataDir, serverHome, userHome]) fs.mkdirSync(dir, { recursive: true })
    for (const file of ['channels.json', 'apikey.yml', 'account.yml']) {
      fs.copyFileSync(path.join(pluginRoot, 'routes', file), path.join(routesDir, file))
    }
    const session = await runServerSession({
      fixtures: {
        root: serverRoot,
        routesDir,
        dataDir,
        dshHome: serverHome,
        home: userHome,
        appData: path.join(serverRoot, 'AppData'),
      },
      requests: [
        {
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'qwenwork-flow-test', version: '1.0' } },
        },
        {
          id: 2,
          method: 'tools/call',
          params: {
            name: 'neon_dsh_state',
            arguments: { action: 'accountsOAuthStart', route: 'qwenwork', siteId: 'intl', openBrowser: false },
          },
        },
        {
          id: 3,
          method: 'tools/call',
          params: { name: 'neon_dsh_state', arguments: { action: 'accountsOAuthPoll', loginId: 'qwo_missing' } },
        },
        {
          id: 4,
          method: 'tools/call',
          params: {
            name: 'deepseek_accounts',
            arguments: { action: 'oauth_start', route: 'qwenwork', region: 'cn', openBrowser: false },
          },
        },
      ],
    })
    try {
      assert(session.exit && session.exit.code === 0, 'server.mjs exited cleanly: ' + JSON.stringify(session.exit) + '\n' + session.stderr.slice(-2000))
      resultOf(session, 1)

      const startRes = resultOf(session, 2)
      assert(startRes.isError === false, 'accountsOAuthStart route=qwenwork did not error: ' + textOf(startRes))
      const startStructured = startRes.structuredContent || {}
      assert(startStructured.route === 'qwenwork' && startStructured.siteId === 'intl', 'the start reports the qwenwork route and site')
      assert(/^qwo_/.test(String(startStructured.loginId)), 'the start hands back a qwo_ loginId')
      assert(String(startStructured.verificationUri).startsWith('https://gateway.qwenwork.ai/device/selectAccounts?'),
        'siteId=intl produced the .ai authorisation URL: ' + startStructured.verificationUri)
      assert(startStructured.browserOpened === false, 'openBrowser:false opened nothing')
      assert(startStructured.next && startStructured.next.action === 'accountsOAuthPoll', 'the result points at accountsOAuthPoll')

      const pollRes = resultOf(session, 3)
      assert(pollRes.structuredContent.action === 'accountsOAuthPoll', 'the poll is dispatched')
      assert(pollRes.structuredContent.route === 'qwenwork', 'a qwo_ loginId is routed to the qwenwork flow even without a route')
      assert(pollRes.structuredContent.ok === false && pollRes.structuredContent.done === true, 'an unknown qwo_ session is terminal')
      assert(/会话/.test(textOf(pollRes)), 'the error explains the session is unknown')

      const aliasRes = resultOf(session, 4)
      assert(aliasRes.isError === false, 'deepseek_accounts oauth_start route=qwenwork did not error: ' + textOf(aliasRes))
      assert(aliasRes.structuredContent.siteId === 'cn', 'region=cn maps to the cn site')
      assert(String(aliasRes.structuredContent.verificationUri).startsWith('https://gateway.qwenwork.cn/device/selectAccounts?'),
        'the alias produced the cn authorisation URL')
      ok('both tool dispatchers route route=qwenwork into the device flow (start -> URL, poll -> terminal answer)')
    } finally {
      cleanup(serverRoot)
    }
  } finally {
    cleanup(root)
  }
}

// ---------- 8. QwenWork multi-account pool ----------

// One `.credentials.yaml` QwenWork payload (schema 3, as the device flow / CLI write it).
function qwenworkPoolPayload(accountId, token, extra = {}) {
  return {
    schemaVersion: 3,
    siteId: 'cn',
    token,
    expiresAt: new Date(Date.now() + 3600e3).toISOString(),
    loginMethod: 'device-flow',
    user: { id: accountId, name: accountId.toUpperCase(), username: accountId },
    ...extra,
  }
}

async function testQwenworkPool() {
  step('8. QwenWork pool: grant record shape, login #2 archives #1, select/rotate, manual switch')

  const serverSource = fs.readFileSync(serverPath, 'utf8')
  const yamlMod = await import('yaml')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-qwenwork-pool-'))
  try {
    // -- a) the credential record is `{ kind: 'grant', payload }` with schemaVersion 3 --
    const homeA = path.join(root, 'home-a')
    fs.mkdirSync(homeA, { recursive: true })
    const credFileA = path.join(homeA, '.credentials.yaml')
    const poolFileA = path.join(homeA, '.qwenwork-pool.json')
    const saveA = qwenworkSaveProbe(serverSource, homeA, yamlMod)

    const legacyPayload = qwenworkPoolPayload('acct-legacy', 'legacy-token')
    delete legacyPayload.schemaVersion // a payload written by an older build: must be upgraded
    const firstSave = saveA('cn', legacyPayload)
    assert(firstSave.ok === true && firstSave.schemaVersion === 3, 'a pre-schema-3 payload is upgraded on save')
    assert(firstSave.pool.registered.accountId === 'acct-legacy', 'the first account is registered in the pool')
    assert(fs.existsSync(poolFileA), 'the pool file is created next to .credentials.yaml')

    const firstDoc = yamlMod.parse(fs.readFileSync(credFileA, 'utf8'))
    const firstRecord = firstDoc.records['llm-qwenwork/cn']
    assert(firstRecord.kind === 'grant', "the record kind is 'grant' (got " + firstRecord.kind + ')')
    assert(Object.keys(firstRecord).sort().join(',') === 'kind,payload',
      'the record has exactly kind + payload (got ' + Object.keys(firstRecord).join(',') + ')')
    assert(firstRecord.payload.schemaVersion === 3, 'the stored payload is schemaVersion 3')
    ok('saveQwenworkCredentialPayload writes `{ kind: "grant", payload }` (no updatedAt, schemaVersion 3)')

    // -- b) signing into a SECOND account archives the first instead of replacing it --
    const secondSave = saveA('cn', qwenworkPoolPayload('acct-two', 'token-two'))
    assert(secondSave.pool.archived && secondSave.pool.archived.accountId === 'acct-legacy',
      'the outgoing account is archived before the overwrite: ' + JSON.stringify(secondSave.pool.archived))
    assert(secondSave.pool.registered.accountId === 'acct-two' && secondSave.pool.registered.created === true,
      'the new account is registered as a new pool member')

    const poolAfterTwo = readQwenworkPool({ dshHome: homeA })
    const idsAfterTwo = poolAfterTwo.accounts.map((row) => row.accountId).sort()
    assert(idsAfterTwo.join(',') === 'acct-legacy,acct-two',
      'both accounts are in the pool — the first login is NOT lost (got ' + idsAfterTwo.join(',') + ')')
    assert(poolAfterTwo.rotation.cn === 'cn:acct-two', 'rotation.cn names the account just signed in (got ' + poolAfterTwo.rotation.cn + ')')
    const legacyRow = poolAfterTwo.accounts.find((row) => row.accountId === 'acct-legacy')
    assert(legacyRow.payload.token === 'legacy-token', 'the archived account keeps its own token')
    assert(legacyRow.remaining === null && legacyRow.siteId === 'cn', 'the archived row keeps its site and an unknown quota')
    // The QwenWork pool is the one fully plugin-owned store: it opts into DPAPI protection, so a
    // raw read may see a dpapi:v1: envelope. unprotectSecret must recover the original token and
    // must also pass historical plaintext through unchanged.
    const rawPoolDoc = JSON.parse(fs.readFileSync(poolFileA, 'utf8').replace(/^\uFEFF/, ''))
    const rawArchivedToken = rawPoolDoc.accounts.find((row) => row.accountId === 'acct-legacy').payload.token
    assert(unprotectSecret(rawArchivedToken) === 'legacy-token',
      'the plugin-owned .qwenwork-pool.json token round-trips through unprotectSecret')
    assert(unprotectSecret('legacy-plaintext-token') === 'legacy-plaintext-token',
      'unprotectSecret keeps a historical plaintext pool token readable')
    const credAfterTwo = yamlMod.parse(fs.readFileSync(credFileA, 'utf8'))
    assert(credAfterTwo.records['llm-qwenwork/cn'].payload.token === 'token-two',
      'the credentials slot holds the NEW account')
    ok('a second QwenWork login archives the first account into .qwenwork-pool.json instead of losing it')

    // -- c) re-login of the SAME account updates it, it never duplicates --
    saveA('cn', qwenworkPoolPayload('acct-two', 'token-two-refreshed'))
    const poolAfterThree = readQwenworkPool({ dshHome: homeA })
    assert(poolAfterThree.accounts.length === 2,
      're-logging into the same account keeps the pool at 2 members (got ' + poolAfterThree.accounts.length + ')')
    assert(poolAfterThree.accounts.find((row) => row.accountId === 'acct-two').payload.token === 'token-two-refreshed',
      'the same account is updated in place')
    // The intl site is a separate slot: signing in there must not touch the cn accounts.
    saveA('global', { ...qwenworkPoolPayload('acct-intl', 'token-intl'), siteId: 'intl' })
    const poolAfterIntl = readQwenworkPool({ dshHome: homeA })
    assert(poolAfterIntl.rotation.intl === 'intl:acct-intl', 'the intl slot rotates independently')
    assert(poolAfterIntl.rotation.cn === 'cn:acct-two', 'the cn rotation is untouched by an intl login')
    assert(poolAfterIntl.accounts.filter((row) => row.siteId === 'cn').length === 2, 'the cn accounts survive the intl login')
    ok('same-account re-login updates in place, and each site keeps its own rotation')

    // -- d) selectBestQwenworkAccount: remaining > 0 first, expired / excluded never chosen --
    const selectPool = {
      rotation: { cn: 'cn:spent' },
      accounts: [
        { siteId: 'cn', accountId: 'spent', payload: qwenworkPoolPayload('spent', 't-spent'), remaining: 0 },
        { siteId: 'cn', accountId: 'rich', payload: qwenworkPoolPayload('rich', 't-rich'), remaining: 40 },
        { siteId: 'cn', accountId: 'poor', payload: qwenworkPoolPayload('poor', 't-poor'), remaining: 5 },
        { siteId: 'cn', accountId: 'unknown', payload: qwenworkPoolPayload('unknown', 't-unknown'), remaining: null },
        {
          siteId: 'cn',
          accountId: 'expired',
          payload: qwenworkPoolPayload('expired', 't-expired'),
          remaining: 999,
          expiresAt: new Date(Date.now() - 60000).toISOString(),
        },
        { siteId: 'intl', accountId: 'other-site', payload: { ...qwenworkPoolPayload('other-site', 't-intl'), siteId: 'intl' }, remaining: 900 },
      ],
    }
    const best = selectBestQwenworkAccount({ pool: selectPool, siteId: 'cn' })
    assert(best.ok === true && best.accountId === 'rich', 'the richest unexpired account wins (got ' + best.accountId + ')')
    assert(best.accountKey === 'cn:rich' && best.payload.token === 't-rich', 'the winner key/payload come back for activation')
    assert(best.candidateCount === 5 && best.usableCount === 4, 'the expired account is filtered out (candidates 5 / usable 4)')
    assert(selectBestQwenworkAccount({ pool: selectPool, siteId: 'cn', excludeAccountIds: ['rich'] }).accountId === 'poor',
      'excluding the winner falls through to the next account with credit')
    assert(selectBestQwenworkAccount({ pool: selectPool, siteId: 'cn', excludeAccountIds: ['cn:rich', 'poor'] }).accountId === 'unknown',
      'exclusion accepts the `<site>:<id>` key form and an unknown quota is still usable')
    assert(selectBestQwenworkAccount({ pool: selectPool, siteId: 'cn', excludeAccountIds: ['rich', 'poor', 'unknown'] }).ok === false,
      'only the spent account left -> nothing usable')
    assert(selectBestQwenworkAccount({ pool: selectPool, siteId: 'intl' }).accountId === 'other-site', 'sites are never mixed')
    assert(selectBestQwenworkAccount({ pool: { accounts: [] }, siteId: 'cn' }).ok === false, 'an empty pool selects nothing')
    const expiredOnly = selectBestQwenworkAccount({
      pool: { accounts: [{ siteId: 'cn', accountId: 'x', payload: qwenworkPoolPayload('x', 't-x'), expiresAt: new Date(Date.now() - 1000).toISOString() }] },
      siteId: 'cn',
    })
    assert(expiredOnly.ok === false && /过期|可用/.test(String(expiredOnly.error)), 'an expired account is refused: ' + expiredOnly.error)
    ok('selectBestQwenworkAccount prefers remaining > 0, skips expired / excluded / other-site accounts')

    // -- e) rotateQwenworkPoolAccount: activate + persist rotation, refuse when the pool is spent --
    const homeB = path.join(root, 'home-b')
    fs.mkdirSync(homeB, { recursive: true })
    // The ACTIVE account is the spent one: exactly the state a 402 leaves behind.
    writeQwenworkPool({
      dshHome: homeB,
      pool: {
        rotation: { cn: 'cn:spent-1' },
        accounts: [
          { ...qwenworkPoolAccountRow({ siteId: 'cn', payload: qwenworkPoolPayload('spent-1', 'tok-1') }), remaining: 0 },
          { ...qwenworkPoolAccountRow({ siteId: 'cn', payload: qwenworkPoolPayload('healthy-2', 'tok-2') }), remaining: 30 },
        ],
      },
    })
    assert(readQwenworkPool({ dshHome: homeB }).rotation.cn === 'cn:spent-1', 'the spent account is the active one')

    const activated = []
    const rotatedToHealthy = await rotateQwenworkPoolAccount({
      dshHome: homeB,
      siteId: 'cn',
      excludeAccountIds: ['healthy-2'],
      onActivate: async (siteId, payload) => { activated.push({ siteId, token: payload.token }) },
    })
    assert(rotatedToHealthy.ok === false && rotatedToHealthy.switched === false,
      'the spent account is not a rotation target: ' + JSON.stringify(rotatedToHealthy))
    assert(activated.length === 0, 'nothing is activated when there is no usable account')
    assert(readQwenworkPool({ dshHome: homeB }).rotation.cn === 'cn:spent-1', 'a refused rotation leaves the rotation untouched')

    const rotated = await rotateQwenworkPoolAccount({
      dshHome: homeB,
      siteId: 'cn',
      excludeAccountIds: [],
      onActivate: async (siteId, payload) => { activated.push({ siteId, token: payload.token }) },
    })
    assert(rotated.ok === true && rotated.switched === true, 'the rotation reports the switch: ' + JSON.stringify(rotated))
    assert(rotated.accountId === 'healthy-2' && rotated.siteId === 'cn', 'it switched to the healthy account')
    assert(rotated.previousAccountId === 'spent-1', 'the account it rotated AWAY from is reported: ' + rotated.previousAccountId)
    assert(activated.length === 1 && activated[0].siteId === 'cn' && activated[0].token === 'tok-2',
      'onActivate receives (siteId, payload) so the caller can write .credentials.yaml')
    assert(readQwenworkPool({ dshHome: homeB }).rotation.cn === 'cn:healthy-2', 'the rotation is persisted to the pool file')
    // The rotation now names the healthy account; the only one left is the spent one.
    const exhausted = await rotateQwenworkPoolAccount({ dshHome: homeB, siteId: 'cn', excludeAccountIds: [] })
    assert(exhausted.switched === false && /no-other-usable-account|no-accounts/.test(String(exhausted.reason)),
      'an exhausted pool refuses to rotate: ' + JSON.stringify({ reason: exhausted.reason, error: exhausted.error }))
    ok('rotateQwenworkPoolAccount activates the best account, persists rotation, and refuses an exhausted pool')

    // -- f) manual switch over stdio: neon_dsh_state qwenworkSwitchAccount / deepseek_accounts qwenwork_switch --
    const serverRoot = path.join(root, 'server')
    const routesDir = path.join(serverRoot, 'routes')
    const dataDir = path.join(serverRoot, 'data')
    const serverHome = path.join(serverRoot, 'dsh-home')
    const userHome = path.join(serverRoot, 'user-home')
    for (const dir of [routesDir, dataDir, serverHome, userHome]) fs.mkdirSync(dir, { recursive: true })
    for (const file of ['channels.json', 'apikey.yml', 'account.yml']) {
      fs.copyFileSync(path.join(pluginRoot, 'routes', file), path.join(routesDir, file))
    }
    const serverCred = path.join(serverHome, '.credentials.yaml')
    const payloadA = qwenworkPoolPayload('acct-a', 'token-a')
    const payloadB = qwenworkPoolPayload('acct-b', 'token-b')
    fs.writeFileSync(serverCred, yamlMod.stringify({
      records: { 'llm-qwenwork/cn': { kind: 'grant', payload: payloadA } },
    }), 'utf8')
    writeQwenworkPool({
      dshHome: serverHome,
      pool: {
        rotation: { cn: 'cn:acct-a' },
        accounts: [
          { ...qwenworkPoolAccountRow({ siteId: 'cn', payload: payloadA }), remaining: 0 },
          { ...qwenworkPoolAccountRow({ siteId: 'cn', payload: payloadB }), remaining: 25 },
        ],
      },
    })

    const session = await runServerSession({
      fixtures: {
        root: serverRoot,
        routesDir,
        dataDir,
        dshHome: serverHome,
        home: userHome,
        appData: path.join(serverRoot, 'AppData'),
      },
      requests: [
        {
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'qwenwork-pool-test', version: '1.0' } },
        },
        {
          id: 2,
          method: 'tools/call',
          params: {
            name: 'neon_dsh_state',
            arguments: { action: 'qwenworkSwitchAccount', siteId: 'cn', accountId: 'acct-b' },
          },
        },
        {
          id: 3,
          method: 'tools/call',
          params: {
            name: 'deepseek_accounts',
            arguments: { action: 'qwenwork_switch', siteId: 'cn', accountId: 'acct-missing' },
          },
        },
        {
          id: 4,
          method: 'tools/call',
          params: { name: 'neon_dsh_state', arguments: { action: 'accountsList' } },
        },
      ],
    })
    try {
      assert(session.exit && session.exit.code === 0,
        'server.mjs exited cleanly: ' + JSON.stringify(session.exit) + '\n' + session.stderr.slice(-2000))
      resultOf(session, 1)

      const switchRes = resultOf(session, 2)
      assert(switchRes.isError === false, 'qwenworkSwitchAccount did not error: ' + textOf(switchRes))
      const switched = switchRes.structuredContent || {}
      assert(switched.ok === true, 'the switch reports ok: ' + JSON.stringify(switched))
      assert(switched.siteId === 'cn' && switched.accountId === 'acct-b', 'the switch names the target account')
      assert(switched.accountKey === 'cn:acct-b', 'the account key is <site>:<accountId>')
      assert(switched.previousAccountId === 'acct-a', 'the account it replaced is reported')
      assert(switched.plan === null || typeof switched.plan === 'string', 'plan rides along when the pool knows it')
      assert(switched.remaining === 25, 'the cached remaining rides along (got ' + switched.remaining + ')')
      assert(switched.credentialFile === serverCred, 'the switch rewrote <dshHome>/.credentials.yaml')

      const credAfterSwitch = yamlMod.parse(fs.readFileSync(serverCred, 'utf8'))
      const switchedRecord = credAfterSwitch.records['llm-qwenwork/cn']
      assert(switchedRecord.kind === 'grant', "the rewritten record is kind 'grant' (got " + switchedRecord.kind + ')')
      assert(Object.keys(switchedRecord).sort().join(',') === 'kind,payload', 'the rewritten record has exactly kind + payload')
      assert(switchedRecord.payload.token === 'token-b', 'the credentials slot now holds the chosen account')
      assert(switchedRecord.payload.schemaVersion === 3 && switchedRecord.payload.siteId === 'cn', 'the chosen payload stays schema 3 / cn')

      const poolAfterSwitch = readQwenworkPool({ dshHome: serverHome })
      assert(poolAfterSwitch.rotation.cn === 'cn:acct-b', 'the pool rotation moved to the chosen account')
      const idsAfterSwitch = poolAfterSwitch.accounts.map((row) => row.accountId).sort()
      assert(idsAfterSwitch.join(',') === 'acct-a,acct-b', 'the account it left stays in the pool (got ' + idsAfterSwitch.join(',') + ')')
      ok('neon_dsh_state qwenworkSwitchAccount rewrites the credential record, moves the rotation and keeps the old account')

      const missingRes = resultOf(session, 3)
      assert(missingRes.isError === true, 'deepseek_accounts qwenwork_switch reports an unknown account as an error')
      const missing = missingRes.structuredContent || {}
      assert(missing.ok === false && /acct-missing/.test(String(missing.error)), 'the error names the missing account: ' + missing.error)
      assert(Array.isArray(missing.availableAccounts) && missing.availableAccounts.length === 2,
        'the failure lists the accounts that DO exist so the caller can pick one')
      ok('deepseek_accounts qwenwork_switch refuses an unknown account and lists the real ones')

      const listRes = resultOf(session, 4)
      const listed = ((listRes.structuredContent || {}).accounts || {}).qwenwork || {}
      assert(Array.isArray(listed.accounts) && listed.accounts.length === 2,
        'accountsList reports both pooled QwenWork accounts: ' + JSON.stringify(listed.accounts))
      assert(listed.accounts.map((a) => a.accountId).sort().join(',') === 'acct-a,acct-b', 'both account ids are reported')
      const selected = listed.accounts.find((a) => a.selected) || null
      assert(selected && selected.accountId === 'acct-b', 'the active account is the one flagged selected')
      assert(listed.totalRemaining === 25, 'totalRemaining sums the cached pool quotas (got ' + listed.totalRemaining + ')')
      assert(listed.poolFile === path.join(serverHome, '.qwenwork-pool.json'), 'the pool file path is reported')
      ok('accountsList merges .credentials.yaml with the pool (accountId / plan / remaining / selected / expiresAt / totalRemaining)')
    } finally {
      cleanup(serverRoot)
    }
  } finally {
    cleanup(root)
  }
}

// ---------- 9. account removal (WorkBuddy / Trae / QwenWork) ----------

async function testAccountRemoval() {
  step('9. account removal: WorkBuddy vault+rotation, Trae userId, QwenWork credential sync, validation')

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-account-remove-'))
  const yamlMod = await import('yaml')
  const futureExpiry = Date.now() + 3600e3
  try {
    // -- a) WorkBuddy: remove a pooled account, clean its vault entry, advance rotation --
    const wbHome = path.join(root, 'wb-home')
    fs.mkdirSync(wbHome, { recursive: true })
    const idA = workbuddyVaultAccountId({ uin: '111001' })
    const idB = workbuddyVaultAccountId({ uin: '111002' })
    const wbFile = path.join(wbHome, '.workbuddy-pool.cn.json')
    writeJson(wbFile, {
      version: 1,
      accounts: [
        { accountId: idA, accountName: '甲', accessToken: 'at-wb-a-0123456789', expiresAtMs: futureExpiry },
        { accountId: idB, accountName: '乙', accessToken: 'at-wb-b-0123456789', expiresAtMs: futureExpiry },
      ],
      credits: { [idA]: { credits: { total: 10 } }, [idB]: { credits: { total: 20 } } },
      rotation: { accountId: idA, atMs: Date.now() },
    })
    const vaultA = writeWorkbuddyVaultEntry({ dshHome: wbHome, region: 'cn', account: { accessToken: 'at-wb-a-0123456789', uin: '111001', uid: 'uid-a' } }).file
    const vaultB = writeWorkbuddyVaultEntry({ dshHome: wbHome, region: 'cn', account: { accessToken: 'at-wb-b-0123456789', uin: '111002', uid: 'uid-b' } }).file
    assert(fs.existsSync(vaultA) && fs.existsSync(vaultB), 'both vault entries exist before removal')

    const wbRemoved = removeWorkbuddyAccount({ dshHome: wbHome, accountId: idA })
    assert(wbRemoved.ok === true && wbRemoved.removed === true, 'WorkBuddy removal reports ok/removed')
    assert(wbRemoved.accountId === idA && wbRemoved.remainingCount === 1, 'the removed id and remaining count are reported')
    assert(wbRemoved.rotatedTo === idB, 'rotation advanced to the other healthy account: ' + wbRemoved.rotatedTo)
    assert(!fs.existsSync(vaultA), 'the removed account\'s vault file is deleted')
    assert(fs.existsSync(vaultB), 'the other account\'s vault file survives')
    const wbAfter = JSON.parse(fs.readFileSync(wbFile, 'utf8').replace(/^\uFEFF/, ''))
    assert(wbAfter.accounts.length === 1 && wbAfter.accounts[0].accountId === idB, 'the pool keeps only the surviving account')
    assert(wbAfter.rotation.accountId === idB, 'the rotation is persisted in the pool file')
    assert(wbAfter.credits[idA] === undefined, 'the stale credit-cache entry is dropped')
    assert(!fs.readdirSync(path.join(wbHome, 'workbuddy-vault', 'cn')).some((name) => name.endsWith('.tmp')), 'no temp file is left behind')
    ok('removeWorkbuddyAccount removed the pool row, deleted the vault entry and advanced rotation')

    // Removing the last (now active) account clears the rotation instead of leaving a dangling id.
    const wbLast = removeWorkbuddyAccount({ dshHome: wbHome, accountId: idB })
    assert(wbLast.ok === true && wbLast.removed === true && wbLast.remainingCount === 0, 'the last account is removed')
    assert(wbLast.rotatedTo === null, 'an empty pool has no rotation target')
    const wbEmpty = JSON.parse(fs.readFileSync(wbFile, 'utf8').replace(/^\uFEFF/, ''))
    assert(!wbEmpty.rotation, 'the rotation record is cleared when nothing remains')
    assert(!fs.existsSync(vaultB), 'the last vault entry is deleted too')
    ok('removing the active WorkBuddy account with no replacement clears the rotation record')

    // Map-layout pools (written by the desktop connector) are handled too.
    writeJson(wbFile, { version: 1, accounts: { [idA]: { accountId: idA, accessToken: 'at-map-1', expiresAtMs: futureExpiry } } })
    const wbMap = removeWorkbuddyAccount({ dshHome: wbHome, accountId: idA })
    assert(wbMap.ok === true && wbMap.removed === true && wbMap.remainingCount === 0, 'a map-layout pool account is removed')
    ok('removeWorkbuddyAccount handles both array and map account layouts')

    // An OAuth pool uses a `wb_...` id while the vault file stem is the identity hash: removal
    // must find the vault entry through the identity carried by the pool row.
    const wbOauthId = 'wb_oauth_hash_1234567890ab'
    const wbOauthRow = { accountId: wbOauthId, accountName: 'OAuth账号', accessToken: 'at-oauth-0123456789', uid: 'uid-oauth-9', uin: '999001', region: 'cn', expiresAtMs: futureExpiry }
    writeJson(wbFile, { version: 1, accounts: [wbOauthRow] })
    const oauthVaultFile = writeWorkbuddyVaultEntry({ dshHome: wbHome, region: 'cn', account: wbOauthRow }).file
    assert(path.basename(oauthVaultFile) !== `${wbOauthId}.json`, 'the vault stem differs from the pool id for an OAuth account')
    const wbOauth = removeWorkbuddyAccount({ dshHome: wbHome, accountId: wbOauthId })
    assert(wbOauth.ok === true && wbOauth.removed === true, 'a wb_-prefixed pool id is removed')
    assert(!fs.existsSync(oauthVaultFile), 'the identity-hashed vault entry is found and deleted via the row identity')
    ok('removeWorkbuddyAccount removes the identity-hashed vault file of an OAuth-style wb_ account')

    let wbBad = null
    try { removeWorkbuddyAccount({ dshHome: wbHome }) } catch (err) { wbBad = err }
    assert(wbBad && /accountId/.test(wbBad.message), 'WorkBuddy removal requires an accountId')
    ok('removeWorkbuddyAccount validates its required arguments')

    // -- b) Trae: remove by userId (including legacy duplicate rows) + clean the check-in state --
    const traeHome = path.join(root, 'trae-home')
    fs.mkdirSync(traeHome, { recursive: true })
    const traeFile = path.join(traeHome, '.trae-auth.cn.json')
    const traeStateFile = path.join(traeHome, '.trae-auto-checkin.cn.json')
    const userA = '70001'
    const userB = '70002'
    const idOf = (userId, token) => 'trae_' + createHash('sha256').update(`cn\0${userId || token}`).digest('hex').slice(0, 24)
    const rowA1 = { accessToken: 'trae-remove-a1', userId: userA, accountName: '甲', edition: 'cn', host: 'https://api.trae.cn' }
    const rowA2 = { accessToken: 'trae-remove-a2', userId: userA, accountName: '甲', edition: 'cn', host: 'https://api.trae.cn' }
    const rowB = { accessToken: 'trae-remove-b', userId: userB, accountName: '乙', edition: 'cn', host: 'https://api.trae.cn' }
    writeJson(traeFile, { version: 1, credentials: [rowA1, rowA2, rowB] })
    writeJson(traeStateFile, {
      day: checkinDayBeijing(),
      doneAccountIds: [idOf(userA, 'trae-remove-a1'), idOf(userB, 'trae-remove-b')],
      done: [idOf(userA, 'trae-remove-a1'), idOf(userB, 'trae-remove-b')],
      scopeSize: 2,
    })

    const traeRemoved = removeTraeAccount({ dshHome: traeHome, userId: userA })
    assert(traeRemoved.ok === true && traeRemoved.removed === true, 'Trae removal by userId reports ok/removed')
    assert(traeRemoved.userId === userA && traeRemoved.remainingCount === 1, 'the userId and remaining count are reported')
    assert(traeRemoved.removedAccountIds.some((id) => id === idOf(userA, 'trae-remove-a1')), 'the derived account id is reported: ' + JSON.stringify(traeRemoved.removedAccountIds))
    const traeAfter = JSON.parse(fs.readFileSync(traeFile, 'utf8').replace(/^\uFEFF/, ''))
    assert(traeAfter.credentials.length === 1 && traeAfter.credentials[0].userId === userB,
      'both duplicate rows of the removed user are gone: ' + JSON.stringify(traeAfter.credentials))
    const traeStateAfter = JSON.parse(fs.readFileSync(traeStateFile, 'utf8').replace(/^\uFEFF/, ''))
    assert(traeStateAfter.doneAccountIds.length === 1 && traeStateAfter.doneAccountIds[0] === idOf(userB, 'trae-remove-b'),
      'the removed account is dropped from the check-in progress: ' + JSON.stringify(traeStateAfter.doneAccountIds))
    assert(JSON.stringify(traeStateAfter.done) === JSON.stringify(traeStateAfter.doneAccountIds), 'the upstream `done` array stays in sync')
    assert(traeStateAfter.scopeSize === 1, 'the check-in scope shrinks by the removed account')
    ok('removeTraeAccount removed both duplicate rows by userId and cleaned the check-in state')

    const traeById = removeTraeAccount({ dshHome: traeHome, accountId: idOf(userB, 'trae-remove-b') })
    assert(traeById.ok === true && traeById.removed === true && traeById.remainingCount === 0, 'a Trae account can be removed by accountId too')
    let traeBad = null
    try { removeTraeAccount({ dshHome: traeHome }) } catch (err) { traeBad = err }
    assert(traeBad && /userId|accountId/.test(traeBad.message), 'Trae removal requires userId or accountId')
    ok('removeTraeAccount validates that a userId or accountId is supplied')

    // -- c) QwenWork: remove the active account, sync .credentials.yaml, then clear the slot --
    const qwHome = path.join(root, 'qw-home')
    fs.mkdirSync(qwHome, { recursive: true })
    const payloadA = qwenworkPoolPayload('qw-a', 'token-qw-a')
    const payloadB = qwenworkPoolPayload('qw-b', 'token-qw-b')
    writeQwenworkPool({
      dshHome: qwHome,
      pool: {
        rotation: { cn: 'cn:qw-a' },
        accounts: [
          { ...qwenworkPoolAccountRow({ siteId: 'cn', payload: payloadA }), remaining: 0 },
          { ...qwenworkPoolAccountRow({ siteId: 'cn', payload: payloadB }), remaining: 30 },
        ],
      },
    })
    const qwCredFile = path.join(qwHome, '.credentials.yaml')
    fs.writeFileSync(qwCredFile, yamlMod.stringify({
      refs: { DEEPSEEK_API_KEY: 'sk-keep-me' },
      records: { 'llm-qwenwork/cn': { kind: 'grant', payload: payloadA }, 'deepseek-account-platform/default': { kind: 'oauth', payload: { token: 'other' } } },
    }), 'utf8')

    const qwRemoved = await removeQwenworkAccount({ dshHome: qwHome, siteId: 'cn', accountId: 'qw-a' })
    assert(qwRemoved.ok === true && qwRemoved.removed === true, 'QwenWork removal reports ok/removed: ' + JSON.stringify(qwRemoved))
    assert(qwRemoved.siteId === 'cn' && qwRemoved.accountId === 'qw-a' && qwRemoved.remainingCount === 1, 'the site/id/remaining count are reported')
    assert(qwRemoved.rotatedTo === 'qw-b' && qwRemoved.rotatedToBySite.cn === 'qw-b', 'the next healthy account becomes active: ' + JSON.stringify(qwRemoved.rotatedToBySite))
    assert(qwRemoved.credentialFile === qwCredFile, 'the credentials file path is reported')
    const qwPoolAfter = readQwenworkPool({ dshHome: qwHome })
    assert(qwPoolAfter.accounts.map((row) => row.accountId).join(',') === 'qw-b', 'the pool keeps only the surviving account')
    assert(qwPoolAfter.rotation.cn === 'cn:qw-b', 'the pool rotation moved to the healthy account')
    const qwCredAfter = yamlMod.parse(fs.readFileSync(qwCredFile, 'utf8'))
    const qwActive = qwCredAfter.records['llm-qwenwork/cn']
    assert(qwActive && qwActive.kind === 'grant' && qwActive.payload.token === 'token-qw-b',
      'the credentials slot now holds the activated account: ' + JSON.stringify(qwActive && qwActive.payload && qwActive.payload.token))
    assert(Object.keys(qwActive).sort().join(',') === 'kind,payload', 'the rewritten record is still { kind, payload } only')
    assert(qwActive.payload.schemaVersion === 3 && qwActive.payload.siteId === 'cn', 'the activated payload stays schema 3 / cn')
    assert(qwCredAfter.refs.DEEPSEEK_API_KEY === 'sk-keep-me' && qwCredAfter.records['deepseek-account-platform/default'].payload.token === 'other',
      'unrelated credentials records/refs survive the rewrite')
    ok('removeQwenworkAccount removed the active account and activated the next healthy one in .credentials.yaml')

    const qwLast = await removeQwenworkAccount({ dshHome: qwHome, siteId: 'cn', accountId: 'qw-b' })
    assert(qwLast.ok === true && qwLast.removed === true && qwLast.remainingCount === 0, 'the last QwenWork account is removed')
    assert(qwLast.rotatedTo === null && qwLast.rotatedToBySite.cn === null, 'no replacement is reported when the site is empty')
    const qwEmptyCred = yamlMod.parse(fs.readFileSync(qwCredFile, 'utf8'))
    assert(!qwEmptyCred.records['llm-qwenwork/cn'], 'the credentials slot is cleared when the site has no account left')
    assert(readQwenworkPool({ dshHome: qwHome }).rotation.cn === undefined, 'the pool rotation is cleared too')
    assert(qwEmptyCred.refs.DEEPSEEK_API_KEY === 'sk-keep-me', 'unrelated records survive the slot cleanup')
    ok('removing the last QwenWork account clears its .credentials.yaml slot and pool rotation')

    let qwBadSite = null
    try { await removeQwenworkAccount({ dshHome: qwHome, accountId: 'qw-x', siteId: 'mars' }) } catch (err) { qwBadSite = err }
    assert(qwBadSite && /siteId/.test(qwBadSite.message), 'QwenWork removal validates siteId')
    let qwBadId = null
    try { await removeQwenworkAccount({ dshHome: qwHome }) } catch (err) { qwBadId = err }
    assert(qwBadId && /accountId/.test(qwBadId.message), 'QwenWork removal requires an accountId')
    ok('removeQwenworkAccount validates its required arguments')

    // -- d) stdio: remove_account / removeAccount are wired with validation --
    const serverRoot = path.join(root, 'server')
    const routesDir = path.join(serverRoot, 'routes')
    const dataDir = path.join(serverRoot, 'data')
    const serverHome = path.join(serverRoot, 'dsh-home')
    const userHome = path.join(serverRoot, 'user-home')
    for (const dir of [routesDir, dataDir, serverHome, userHome]) fs.mkdirSync(dir, { recursive: true })
    for (const file of ['channels.json', 'apikey.yml', 'account.yml']) {
      fs.copyFileSync(path.join(pluginRoot, 'routes', file), path.join(routesDir, file))
    }
    const session = await runServerSession({
      fixtures: { root: serverRoot, routesDir, dataDir, dshHome: serverHome, home: userHome, appData: path.join(serverRoot, 'AppData') },
      requests: [
        { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'account-remove-test', version: '1.0' } } },
        { id: 2, method: 'tools/list', params: {} },
        { id: 3, method: 'tools/call', params: { name: 'deepseek_accounts', arguments: { action: 'remove_account', route: 'mars', accountId: 'x' } } },
        { id: 4, method: 'tools/call', params: { name: 'neon_dsh_state', arguments: { action: 'removeAccount', route: 'workbuddy' } } },
        { id: 5, method: 'tools/call', params: { name: 'neon_dsh_state', arguments: { action: 'removeAccount', route: 'workbuddy', accountId: 'wb-not-there' } } },
      ],
    })
    assert(session.exit && session.exit.code === 0, 'server.mjs exited cleanly: ' + JSON.stringify(session.exit) + '\n' + session.stderr.slice(-2000))
    resultOf(session, 1)
    const tools = resultOf(session, 2).tools || []
    const stateTool = tools.find((t) => t.name === 'neon_dsh_state')
    const accountsTool = tools.find((t) => t.name === 'deepseek_accounts')
    assert(accountsTool.inputSchema.properties.action.enum.includes('remove_account'), 'deepseek_accounts advertises remove_account')
    assert(stateTool.inputSchema.properties.action.enum.includes('removeAccount'), 'neon_dsh_state advertises removeAccount')
    for (const prop of ['route', 'accountId', 'userId', 'siteId']) {
      assert(accountsTool.inputSchema.properties[prop] && stateTool.inputSchema.properties[prop], 'both tools declare ' + prop)
    }
    ok('both tool schemas advertise remove_account / removeAccount and route/accountId/userId/siteId')

    const badRoute = resultOf(session, 3)
    assert(badRoute.isError === true && /route/.test(textOf(badRoute)), 'an unsupported route is refused: ' + textOf(badRoute))
    const missingId = resultOf(session, 4)
    assert(missingId.isError === true && /accountId/.test(textOf(missingId)), 'a missing accountId is refused: ' + textOf(missingId))
    const notFound = resultOf(session, 5)
    assert(notFound.isError === false && notFound.structuredContent.ok === true && notFound.structuredContent.removed === false,
      'removing a nonexistent account is a clean no-op: ' + JSON.stringify(notFound.structuredContent))
    ok('removeAccount is wired over stdio with readable validation errors')

    // -- e) removing the active Trae account advances trae.yml accounts.cn + memberAccountIds --
    const ymlRoot = path.join(root, 'trae-yml-home')
    const ymlRoutes = path.join(ymlRoot, 'routes')
    fs.mkdirSync(ymlRoutes, { recursive: true })
    const ymlTraeFile = path.join(ymlRoutes, 'trae.yml')
    const traeIdA = idOf(userA, 'trae-remove-a1')
    const traeIdB = idOf(userB, 'trae-remove-b')
    const bareA = traeIdA.replace(/^trae_/, '')
    const bareB = traeIdB.replace(/^trae_/, '')
    fs.writeFileSync(ymlTraeFile, [
      '- id: dsh-connect-trae',
      '  config:',
      '    accounts:',
      `      cn: ${traeIdA}`,
      '    regions:',
      '      cn:',
      '        pool:',
      '          memberAccountIds:',
      `            - ${traeIdA}`,
      `            - ${traeIdB}`,
      '',
    ].join('\n'), 'utf8')
    const ymlHome = path.join(ymlRoot, 'dsh-home')
    fs.mkdirSync(ymlHome, { recursive: true })
    writeJson(path.join(ymlHome, '.trae-auth.cn.json'), { version: 1, credentials: [rowA1, rowB] })
    const ymlRemoved = removeTraeAccount({ dshHome: ymlHome, routesDir: ymlRoutes, userId: userA })
    assert(ymlRemoved.ok === true && ymlRemoved.removed === true && ymlRemoved.routesFile === ymlTraeFile,
      'Trae removal reports the synced trae.yml: ' + JSON.stringify(ymlRemoved))
    const ymlDoc = yamlMod.parse(fs.readFileSync(ymlTraeFile, 'utf8'))
    const ymlEntry = Array.isArray(ymlDoc) ? ymlDoc[0] : (ymlDoc[0] && ymlDoc[0].insert && ymlDoc[0].insert[0])
    const ymlCfg = ymlEntry && ymlEntry.config
    const activeCn = String(ymlCfg.accounts.cn || '').replace(/^trae_/, '')
    assert(activeCn === bareB, 'accounts.cn advanced to the surviving bare id: ' + JSON.stringify(ymlCfg.accounts))
    const members = ymlCfg.regions.cn.pool.memberAccountIds
    assert(!members.some((id) => String(id) === traeIdA || String(id) === bareA), 'the removed account is gone from memberAccountIds')
    assert(members.some((id) => String(id) === traeIdB || String(id) === bareB), 'the surviving account remains in memberAccountIds')
    ok('removing the active Trae account advances trae.yml accounts.cn and memberAccountIds')
  } finally {
    cleanup(root)
  }
}

// ---------- runner ----------

async function main() {
  const started = Date.now()
  const cases = [
    ['WorkBuddy browser OAuth', testWorkbuddyOAuth],
    ['Trae local client sync', testTraeSync],
    ['Trae credential de-duplication', testTraeCredentialDedupe],
    ['server.mjs stdio integration', testServerStdio],
    ['panel / server contract', testPanelAndServerContract],
    ['WorkBuddy vault + live credits', testWorkbuddyVault],
    ['pool rotation + daily check-in', testPoolRotationAndCheckin],
    ['Doubao check-in result', testDoubaoCheckinResult],
    ['QwenWork device flow', testQwenworkDeviceFlow],
    ['QwenWork account pool', testQwenworkPool],
    ['account removal (all channels)', testAccountRemoval],
  ]
  for (const [name, fn] of cases) {
    try {
      await fn()
    } catch (err) {
      failures += 1
      console.error(`\n[FAIL] ${name}: ${err && err.message ? err.message : err}`)
      if (err && err.stack) console.error(String(err.stack).split('\n').slice(1, 4).join('\n'))
    }
  }
  const elapsed = Date.now() - started
  if (failures) {
    console.error(`\n${failures} test group(s) failed in ${elapsed}ms`)
    process.exitCode = 1
    return
  }
  console.log(`\nAll account auth tests passed in ${elapsed}ms`)
}

main().catch((err) => {
  console.error('[FAIL] unhandled: ' + (err && err.stack ? err.stack : err))
  process.exitCode = 1
})
