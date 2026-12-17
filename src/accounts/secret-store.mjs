// Windows DPAPI hardening for credentials written by the plugin.
//
// Why this module exists: `fs.chmodSync(path, 0o600)` is a no-op on Windows (NTFS uses ACLs,
// not POSIX mode bits), so a "owner-only" credential file was in fact readable by every account
// on the machine. On Windows we therefore converge the ACL with `icacls` instead, and secrets
// THAT HAVE TO leave the process are optionally protected with the current user's DPAPI key.
//
// Design constraints (kept deliberately, do not "simplify" them away):
//   - zero dependencies: node builtins only, so it can be imported from server.mjs / scripts;
//   - a plaintext NEVER appears in a command line. The PowerShell helper reads raw bytes from
//     stdin, and even the script itself is passed via `-EncodedCommand` (no argv interpolation);
//   - graceful degradation: non-Windows hosts / a missing PowerShell / a failed DPAPI call must
//     never crash the server. They emit a STRUCTURED warning (stderr JSON, plus an in-memory
//     buffer) and fall back to the legacy on-disk representation, which stays readable by the
//     existing connectors;
//   - a value carrying our prefix is NEVER silently returned as a credential when it cannot be
//     decrypted. Corrupted / foreign DPAPI blobs throw an explicit error instead.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'

/** Prefix stored in front of every DPAPI-protected value. */
export const SECRET_PREFIX = 'dpapi:v1:'

/**
 * Sensitive field names protected by {@link protectSecretFields} / {@link unprotectSecretFields}.
 *
 * Only these keys are transformed: display metadata (accountName, uid, host, expiry, …) stays
 * human-readable on disk so the panel and the connectors can keep indexing the JSON documents.
 * `apiKey` is included for the plugin-owned custom-api channel records; a value written to the
 * shared `.env` / `.credentials.yaml` files is NEVER passed through these helpers (the external
 * dsh CLI cannot parse our envelope).
 */
export const SECRET_FIELD_KEYS = Object.freeze([
  'token', 'accessToken', 'refreshToken', 'pat', 'cookie', 'apiKey',
])

/** Test-only escape hatch: leave secret fields in plaintext instead of calling DPAPI. */
function plaintextSecretsRequested() {
  return String(process.env.NEON_DSH_PLAINTEXT_SECRETS || '').trim() === '1'
}

const MAX_WARNINGS = 64
const WARNINGS = []
const WARNED_ONCE = new Set()
const PS_TIMEOUT_MS = 10000

function messageOf(error) {
  return String((error && error.message) || error || 'unknown error')
}

/**
 * One structured warning: a JSON line on stderr (safe for an MCP stdio server — stdout is the
 * protocol channel) and a capped in-memory buffer for tests / diagnostics.
 *
 * A code is only printed once per process so a degraded host does not flood the log; every
 * occurrence is still recorded in the buffer returned by {@link getSecretWarnings}.
 */
export function warnSecret(code, message, details) {
  const warning = {
    level: 'warn',
    code,
    message,
    ...(details && typeof details === 'object' ? { details } : {}),
    at: new Date().toISOString(),
  }
  WARNINGS.push(warning)
  if (WARNINGS.length > MAX_WARNINGS) WARNINGS.shift()
  if (!WARNED_ONCE.has(code)) {
    WARNED_ONCE.add(code)
    try {
      process.stderr.write(`[secret-dpapi] ${JSON.stringify(warning)}\n`)
    } catch (error) {
      // stderr may be a closed pipe (MCP client went away). The warning is already in WARNINGS;
      // record the transport failure there too, WITHOUT recursing through warnSecret().
      WARNINGS.push({
        level: 'warn',
        code: 'STDERR_WRITE_FAILED',
        message: '无法向 stderr 输出结构化告警（已保留在内存缓冲区）',
        details: { originalCode: code, error: messageOf(error) },
        at: new Date().toISOString(),
      })
      if (WARNINGS.length > MAX_WARNINGS) WARNINGS.shift()
    }
  }
  return warning
}

/** Copy of the structured warnings emitted so far (never the live buffer). */
export function getSecretWarnings() {
  return WARNINGS.slice()
}

/** True only for a string carrying our DPAPI envelope. */
export function isProtectedSecret(value) {
  return typeof value === 'string' && value.startsWith(SECRET_PREFIX)
}

// The two helpers differ ONLY in the direction of the byte flow; neither script embeds data.
// Raw bytes are read from / written to the standard streams so UTF-8 content (a Chinese nickname
// inside a JSON credential, for instance) is never mangled by the Windows console code page.
const PROTECT_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$stream = [Console]::OpenStandardInput()
$buffer = New-Object System.IO.MemoryStream
$stream.CopyTo($buffer)
$bytes = $buffer.ToArray()
$protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
$encoded = [Convert]::ToBase64String($protected)
$output = [Console]::OpenStandardOutput()
$ascii = [System.Text.Encoding]::ASCII.GetBytes($encoded)
$output.Write($ascii, 0, $ascii.Length)
$output.Flush()
`

const UNPROTECT_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$stream = [Console]::OpenStandardInput()
$buffer = New-Object System.IO.MemoryStream
$stream.CopyTo($buffer)
$encoded = [System.Text.Encoding]::UTF8.GetString($buffer.ToArray()).Trim()
$cipher = [Convert]::FromBase64String($encoded)
$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
$output = [Console]::OpenStandardOutput()
$output.Write($plain, 0, $plain.Length)
$output.Flush()
`

/**
 * Run one of the fixed PowerShell scripts. `-EncodedCommand` (UTF-16LE base64) is used instead
 * of `-Command` so no script text is re-parsed by a shell, and `input` is the ONLY data channel.
 *
 * @returns {{ ok: boolean, stdout?: Buffer, error?: string, stderr?: string }}
 */
function runPowerShell(script, input) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  // -EncodedCommand ships the script itself in argv (no data there), so no temp .ps1 file is
  // needed at all. The plaintext/ciphertext travel exclusively through stdin.
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle',
    'Hidden',
    '-EncodedCommand',
    encoded,
  ]
  let lastError = null
  // powershell.exe ships with Windows; pwsh.exe is the fallback when only PowerShell 7 is on PATH.
  for (const command of ['powershell.exe', 'pwsh.exe']) {
    let result
    try {
      result = spawnSync(command, args, {
        input,
        encoding: null, // buffers: never let a decoded stdout re-encode our plaintext
        timeout: PS_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      })
    } catch (error) {
      lastError = error
      continue
    }
    if (result.error) {
      lastError = result.error
      continue
    }
    const stderr = Buffer.isBuffer(result.stderr) ? result.stderr.toString('utf8').trim() : ''
    if (result.status !== 0) {
      lastError = new Error(stderr || `PowerShell exited with ${result.status}`)
      continue
    }
    return { ok: true, stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0) }
  }
  return {
    ok: false,
    error: messageOf(lastError || 'no PowerShell executable available'),
    ...(lastError && lastError.stderr ? { stderr: String(lastError.stderr).trim() } : {}),
  }
}

/**
 * Protect a plaintext with the CURRENT USER's DPAPI key.
 *
 * Already-protected values pass through unchanged (idempotent). On a non-Windows host, or when
 * DPAPI is unavailable, the plaintext is returned VERBATIM and a structured warning is emitted:
 * the plugin keeps working with its legacy on-disk format instead of losing the credential.
 *
 * @param {string} plaintext
 * @returns {string} `dpapi:v1:<base64>` on success, the input on graceful degradation
 */
export function protectSecret(plaintext) {
  const value = plaintext === undefined || plaintext === null ? '' : String(plaintext)
  if (!value || isProtectedSecret(value)) return value
  if (process.platform !== 'win32') {
    warnSecret('DPAPI_UNAVAILABLE', '当前平台不支持 Windows DPAPI，凭据按历史明文格式落盘', { platform: process.platform })
    return value
  }
  const result = runPowerShell(PROTECT_SCRIPT, Buffer.from(value, 'utf8'))
  if (!result.ok) {
    warnSecret('DPAPI_PROTECT_FAILED', 'DPAPI 加密失败，凭据按历史明文格式落盘', { error: result.error })
    return value
  }
  const encoded = result.stdout.toString('ascii').trim()
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    warnSecret('DPAPI_PROTECT_INVALID_OUTPUT', 'DPAPI 返回了非法的 base64 密文，凭据按历史明文格式落盘', { length: encoded.length })
    return value
  }
  return SECRET_PREFIX + encoded
}

/**
 * Unprotect a value previously returned by {@link protectSecret}.
 *
 * - a value WITHOUT our prefix is a historical plaintext and is returned unchanged;
 * - a value WITH our prefix but a malformed payload, or one that cannot be decrypted here
 *   (a different Windows user / machine), throws an EXPLICIT error — it is never returned as if
 *   it were a usable token, and never silently downgraded to an empty string.
 *
 * @param {string} value
 * @returns {string} the recovered plaintext
 */
export function unprotectSecret(value) {
  if (!isProtectedSecret(value)) return value
  const encoded = value.slice(SECRET_PREFIX.length).trim()
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error('dpapi:v1: 凭据密文格式损坏，无法解密')
  }
  if (process.platform !== 'win32') {
    throw new Error('dpapi:v1: 当前平台不支持 Windows DPAPI，无法解密受保护凭据')
  }
  const result = runPowerShell(UNPROTECT_SCRIPT, Buffer.from(encoded, 'ascii'))
  if (!result.ok) throw new Error(`dpapi:v1: 凭据解密失败：${result.error}`)
  return result.stdout.toString('utf8')
}

/** true for a JSON object that is safe to copy field-by-field. */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !Buffer.isBuffer(value)
}

/**
 * Recursively transform the values of the named sensitive keys in `obj`, leaving every other
 * field (and the input itself) untouched. Arrays and nested objects are copied, not mutated.
 *
 * @param {*} obj any JSON value
 * @param {string[]} keys field names whose string values must be transformed
 * @param {(value: string) => string} transform protectSecret or unprotectSecret
 * @returns {*} a structurally equal value with only the selected strings transformed
 */
function mapSecretFields(obj, keys, transform) {
  if (Array.isArray(obj)) return obj.map((item) => mapSecretFields(item, keys, transform))
  if (!isPlainObject(obj)) return obj
  const selected = new Set(keys)
  const out = {}
  for (const [key, value] of Object.entries(obj)) {
    // Only string values carry an envelope. Numbers / objects under a sensitive key are left
    // verbatim so no type is silently changed by a protect/unprotect round-trip.
    out[key] = selected.has(key) && typeof value === 'string'
      ? transform(value)
      : mapSecretFields(value, keys, transform)
  }
  return out
}

/**
 * Protect sensitive fields in a plugin-owned JSON document before it is written to disk.
 *
 * `NEON_DSH_PLAINTEXT_SECRETS=1` skips DPAPI entirely (tests / fixtures keep readable JSON);
 * already-protected values pass through unchanged via {@link protectSecret}'s idempotency.
 * Values without the envelope that cannot be encrypted (no DPAPI on this host) stay plaintext
 * and emit the usual structured warning — never an exception.
 *
 * @param {object} obj
 * @param {string[]} [keys] defaults to {@link SECRET_FIELD_KEYS}
 * @returns {object} a copy with the selected fields protected
 */
export function protectSecretFields(obj, keys = SECRET_FIELD_KEYS) {
  if (plaintextSecretsRequested()) return obj
  return mapSecretFields(obj, keys, protectSecret)
}

/**
 * Transparently unprotect sensitive fields of a plugin-owned JSON document read from disk.
 *
 * Historical plaintext values (no envelope) are returned unchanged, so a file written before
 * DPAPI was introduced stays readable. A value WITH our envelope that is corrupt or belongs to
 * another Windows user throws an explicit error: it is never handed back as a usable token and
 * never silently downgraded to an empty string.
 *
 * @param {object} obj
 * @param {string[]} [keys] defaults to {@link SECRET_FIELD_KEYS}
 * @returns {object} a copy with the selected fields decrypted
 */
export function unprotectSecretFields(obj, keys = SECRET_FIELD_KEYS) {
  return mapSecretFields(obj, keys, unprotectSecret)
}

/**
 * Converge a credential file to owner-only access.
 *
 * POSIX: `fs.chmodSync(file, 0o600)`. Windows: `icacls /inheritance:r /grant:r <user>:(F)`,
 * because mode bits are meaningless on NTFS. `NEON_DSH_SKIP_ACL=1` makes this a documented no-op
 * for environments that manage permissions themselves (containers, test harnesses).
 *
 * A failure is reported as a structured warning AND returned as `{ ok: false }`; it is never
 * swallowed silently and never allowed to abort the credential write.
 *
 * @param {string} filePath
 * @param {{ mode?: number, platform?: NodeJS.Platform }} [options]
 * @returns {{ ok: boolean, target: string, method: string, mode?: number, skipped?: boolean, error?: string }}
 */
export function hardenFilePermissions(filePath, { mode = 0o600, platform = process.platform } = {}) {
  const target = String(filePath || '').trim()
  if (!target) return { ok: false, target: '', method: 'none', error: 'filePath is required' }

  if (String(process.env.NEON_DSH_SKIP_ACL || '').trim() === '1') {
    return { ok: true, target, method: 'skipped', skipped: true }
  }

  if (platform !== 'win32') {
    try {
      fs.chmodSync(target, mode)
      return { ok: true, target, method: 'chmod', mode }
    } catch (error) {
      const warning = warnSecret('ACL_CHMOD_FAILED', `无法将文件权限收敛到 0o${Number(mode).toString(8)}`, {
        path: target,
        error: messageOf(error),
      })
      return { ok: false, target, method: 'chmod', error: warning.message }
    }
  }

  let username = ''
  let userInfoError = null
  try {
    username = String(os.userInfo().username || '').trim()
  } catch (error) {
    userInfoError = error
  }
  if (!username) username = String(process.env.USERNAME || process.env.USER || '').trim()
  if (!username) {
    const warning = warnSecret('ACL_USER_UNKNOWN', '无法确定当前 Windows 用户，跳过 ACL 收敛', {
      path: target,
      ...userInfoError === null ? {} : { error: messageOf(userInfoError) },
    })
    return { ok: false, target, method: 'icacls', error: warning.message }
  }
  const domain = String(process.env.USERDOMAIN || '').trim()
  const principal = domain && !username.includes('\\') ? `${domain}\\${username}` : username
  let result
  try {
    result = spawnSync('icacls', [target, '/inheritance:r', '/grant:r', `${principal}:(F)`], {
      encoding: 'utf8',
      timeout: PS_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    })
  } catch (error) {
    const warning = warnSecret('ACL_ICACLS_FAILED', 'icacls 调用失败，文件权限未收敛', {
      path: target,
      error: messageOf(error),
    })
    return { ok: false, target, method: 'icacls', error: warning.message }
  }
  if (result.error) {
    const warning = warnSecret('ACL_ICACLS_FAILED', 'icacls 调用失败，文件权限未收敛', {
      path: target,
      error: messageOf(result.error),
    })
    return { ok: false, target, method: 'icacls', error: warning.message }
  }
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim()
    const warning = warnSecret('ACL_ICACLS_FAILED', 'icacls 拒绝了 ACL 收敛请求，文件权限未收敛', {
      path: target,
      error: detail || `exit ${result.status}`,
    })
    return { ok: false, target, method: 'icacls', error: warning.message }
  }
  return { ok: true, target, method: 'icacls' }
}
