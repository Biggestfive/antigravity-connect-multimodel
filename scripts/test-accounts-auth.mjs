#!/usr/bin/env node
// Native connector sign-in tests — no DSH desktop app, no network, no real browser:
//   1. WorkBuddy browser OAuth: state -> pending poll -> token -> account profile/JWT merge,
//      including the region binding and the "profile endpoint answers empty" fallback.
//   2. Trae local client: AES-128-CBC storage.json decryption, candidate scanning, import
//      callback, tamper detection (sha512 integrity) and de-duplication.
//   3. server.mjs over stdio: neon_dsh_state / deepseek_accounts expose the new actions and
//      really run them (trae sync import + full WorkBuddy account persistence).
import { spawn } from 'node:child_process'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import {
  decryptTraeStorageValue,
  openExternalUrl,
  readLocalTraeDesktopLogins,
  traeSyncDesktop,
  workbuddyOAuthPoll,
  workbuddyOAuthStart,
} from '../src/accounts/connector-auth.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(__dirname, '..')
const serverPath = path.join(pluginRoot, 'server.mjs')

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
    assert(traeDoc.credentials[0].accessToken === token, 'the decrypted token was persisted')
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
    assert(row.accessToken === account.accessToken, 'accessToken preserved')
    assert(row.refreshToken === account.refreshToken, 'refreshToken preserved')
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
    assert(againDoc.accounts[0].accessToken === account.accessToken, 're-import kept the token')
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
  const sandboxFor = (opened) => vm.runInNewContext(`(${openSource})`, {
    openExternalUrl: () => opened,
    ACCOUNTS_LOGIN_URLS: {
      doubao: 'https://www.doubao.com/',
      qwenwork: 'https://qianwen.aliyun.com/',
      workbuddy: 'https://www.codebuddy.cn/',
      trae: 'https://www.trae.cn/',
    },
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
}

// ---------- runner ----------

async function main() {
  const started = Date.now()
  const cases = [
    ['WorkBuddy browser OAuth', testWorkbuddyOAuth],
    ['Trae local client sync', testTraeSync],
    ['server.mjs stdio integration', testServerStdio],
    ['panel / server contract', testPanelAndServerContract],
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
