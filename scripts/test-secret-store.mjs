#!/usr/bin/env node
// Windows DPAPI credential hardening — no DSH desktop, no network:
//   1. SECRET_PREFIX / isProtectedSecret envelope detection
//   2. protectSecret -> unprotectSecret round-trip (Windows) / graceful degradation (other OS)
//   3. historical plaintext passes through unchanged; corrupted dpapi:v1: blobs throw loudly
//   4. hardenFilePermissions: POSIX 0o600 / Windows icacls / NEON_DSH_SKIP_ACL no-op
//   5. WARNINGS are structured, capped and never contain the raw secret
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  SECRET_PREFIX,
  getSecretWarnings,
  hardenFilePermissions,
  isProtectedSecret,
  protectSecret,
  unprotectSecret,
  warnSecret,
} from '../src/accounts/secret-store.mjs'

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

// ---------- 1. envelope constants ----------

function testEnvelope() {
  step('1. SECRET_PREFIX / isProtectedSecret')
  assert(SECRET_PREFIX === 'dpapi:v1:', 'prefix is exactly dpapi:v1:')
  assert(isProtectedSecret('dpapi:v1:abc') === true, 'a prefixed value is recognised')
  assert(isProtectedSecret('sk-plain-token') === false, 'a historical plaintext is not "protected"')
  assert(isProtectedSecret('') === false, 'empty string is not protected')
  assert(isProtectedSecret(undefined) === false, 'undefined is not protected')
  assert(isProtectedSecret({ toString: () => 'dpapi:v1:x' }) === false, 'non-string cannot spoof the envelope')
  assert(isProtectedSecret(' DPAPI:v1:abc') === false, 'prefix is case sensitive')
  ok('envelope detection is string-only and case sensitive')
}

// ---------- 2. round-trip / degradation ----------

function testRoundTrip() {
  step('2. protectSecret -> unprotectSecret round-trip (with graceful fallback)')
  const secret = 'sk-测试-0123456789-abcdefgh'

  const beforeWarnings = getSecretWarnings().length
  const protectedValue = protectSecret(secret)
  assert(typeof protectedValue === 'string' && protectedValue.length > 0, 'protectSecret returns a string')

  if (isProtectedSecret(protectedValue)) {
    // Windows + working DPAPI: the envelope is real and decrypts back to the exact bytes.
    assert(protectedValue.startsWith(SECRET_PREFIX), 'protected value starts with the envelope prefix')
    assert(!protectedValue.includes(secret), 'the plaintext never appears inside the protected value')
    const plain = unprotectSecret(protectedValue)
    assert(plain === secret, 'unprotectSecret recovers the exact UTF-8 plaintext: ' + JSON.stringify(plain))
    ok('DPAPI round-trip preserves the plaintext byte-for-byte (UTF-8 safe)')
  } else {
    // Non-Windows / DPAPI unavailable: a structured warning was emitted and the plaintext kept.
    assert(protectedValue === secret, 'unavailable DPAPI falls back to the plaintext unchanged')
    assert(getSecretWarnings().length > beforeWarnings, 'a structured warning accompanied the fallback')
    assert(unprotectSecret(protectedValue) === secret, 'a historical plaintext is still readable')
    ok('DPAPI unavailable degrades safely: plaintext kept + warning emitted, no crash')
  }

  // Idempotency: protecting an already protected value must not double-envelope it.
  const again = protectSecret(protectedValue)
  assert(again === protectedValue, 'protectSecret is idempotent on an already protected value')
  ok('protectSecret is idempotent')
}

// ---------- 3. historical plaintext + corruption ----------

function testCompatibilityAndCorruption() {
  step('3. historical plaintext compatibility + explicit failure on corrupted ciphertext')
  const legacy = 'legacy-plaintext-token'
  assert(unprotectSecret(legacy) === legacy, 'a value without the prefix returns unchanged')
  assert(unprotectSecret('') === '', 'an empty value returns unchanged')

  const badPayloads = [
    SECRET_PREFIX,                    // nothing after the prefix
    SECRET_PREFIX + 'not-base64!!!',  // invalid base64 characters
    SECRET_PREFIX + 'aGVsbG8=',       // valid base64, but not a real DPAPI blob
  ]
  for (const bad of badPayloads) {
    let error = null
    try { unprotectSecret(bad) } catch (err) { error = err }
    assert(error, 'corrupted ciphertext throws: ' + JSON.stringify(bad))
    assert(/dpapi:v1:|DPAPI|解密/.test(String(error && error.message)), 'the error names the dpapi envelope: ' + (error && error.message))
    assert(String(error && error.message).length > 0, 'the error is non-empty (never a silent empty string)')
  }
  ok('corrupted dpapi:v1: blobs throw explicit errors; historical plaintext still works')
}

// ---------- 4. hardenFilePermissions ----------

function testHardenFilePermissions() {
  step('4. hardenFilePermissions: POSIX chmod / Windows icacls / skip switch')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-store-perms-'))
  const file = path.join(root, 'credential.json')
  try {
    fs.writeFileSync(file, '{}', 'utf8')

    const skipResult = hardenFilePermissions(file)
    const skipped = String(process.env.NEON_DSH_SKIP_ACL || '').trim() === '1'
    if (skipped) {
      assert(skipResult.ok === true && skipResult.skipped === true, 'NEON_DSH_SKIP_ACL=1 makes hardening a no-op')
      ok('NEON_DSH_SKIP_ACL=1 skips ACL convergence (documented no-op)')
      return
    }

    // The correct method is chosen from the platform regardless of whether the OS call succeeds.
    if (process.platform === 'win32') {
      assert(skipResult.method === 'icacls', 'Windows uses icacls, not chmod')
    } else {
      assert(skipResult.method === 'chmod' && skipResult.mode === 0o600, 'POSIX uses chmod 0o600')
    }

    if (skipResult.ok === true) {
      if (process.platform !== 'win32') {
        const mode = fs.statSync(file).mode & 0o777
        assert(mode === 0o600, 'file mode is owner-only 0o600 (got ' + mode.toString(8) + ')')
      }
      ok(process.platform === 'win32'
        ? 'Windows credential file ACL converged via icacls'
        : 'POSIX credential file mode converged to 0o600')
    } else {
      // Sandboxed hosts may block process spawning (spawn EPERM) or deny ACL edits. The contract
      // there is a GRACEFUL, STRUCTURED failure: never thrown, never silently swallowed.
      assert(typeof skipResult.error === 'string' && skipResult.error.length > 0,
        'a failed convergence returns a structured error (never silent): ' + JSON.stringify(skipResult))
      assert(getSecretWarnings().some((w) => w.code === 'ACL_ICACLS_FAILED' || w.code === 'ACL_CHMOD_FAILED'),
        'a failed convergence emits a structured warning')
      ok('ACL convergence failure is structured + warned, never thrown (sandbox-safe)')
    }

    let badPath = null
    try { badPath = hardenFilePermissions('') } catch (err) { badPath = err }
    assert(badPath && badPath.ok === false, 'an empty path is reported as a failure, not thrown')
    ok('empty filePath is a structured failure')
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
  }
}

// ---------- 5. structured warnings ----------

function testWarnings() {
  step('5. structured warnings: no raw secret, bounded buffer')
  const before = getSecretWarnings().length
  const marker = 'sk-do-not-leak-this-value'
  warnSecret('TEST_ONLY', 'a test warning', { hint: marker })
  const warnings = getSecretWarnings()
  assert(warnings.length === before + 1, 'exactly one warning appended')
  const last = warnings[warnings.length - 1]
  assert(last.code === 'TEST_ONLY' && typeof last.message === 'string' && !!last.at, 'warning is structured with code/message/at')
  // The details are recorded only when explicitly passed; a code-less secret is never leaked
  // by protectSecret's own warnings (they carry only a platform / error string).
  assert(JSON.stringify(warnings).indexOf('sk-测试') === -1, 'no protectSecret warning leaked the raw secret')
  ok('warnings are structured and carry no raw secret from protectSecret')
}

async function main() {
  testEnvelope()
  testRoundTrip()
  testCompatibilityAndCorruption()
  testHardenFilePermissions()
  testWarnings()
  console.log('\n[PASS] secret-store tests completed' + (failures ? ` (${failures} failure(s))` : ''))
  process.exitCode = failures ? 1 : 0
}

main().catch((error) => {
  console.error('\n[FAIL] ' + (error && error.stack || error))
  process.exitCode = 1
})
