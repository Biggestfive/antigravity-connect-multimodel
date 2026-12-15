#!/usr/bin/env node
// Standalone (zero-DSH-desktop, zero-DSH-repo) integration test.
// Verifies that server.mjs, dsh-worker.mjs, and sync-routes.mjs work cleanly
// without any external DSH source tree or DSH desktop profile.
import { spawn, execFileSync } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(__dirname, '..')
const serverPath = path.join(pluginRoot, 'server.mjs')
const syncMjsPath = path.join(pluginRoot, 'scripts', 'sync-routes.mjs')
const workerMjsPath = path.join(pluginRoot, 'scripts', 'dsh-worker.mjs')

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-standalone-test-'))
const fakeMissingDshRoot = path.join(tmpRoot, 'no-such-dsh-root')
const fakeMissingDesktopHome = path.join(tmpRoot, 'no-such-dsh-home')
const tmpRoutesDir = path.join(tmpRoot, 'routes')
const tmpDataDir = path.join(tmpRoot, 'data')
const fakeDshBin = path.join(tmpRoot, 'fake-dsh-bin.mjs')

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg)
}

function writeUtf8(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, text, 'utf8')
}

function setupFixtures() {
  fs.mkdirSync(tmpRoutesDir, { recursive: true })
  fs.mkdirSync(tmpDataDir, { recursive: true })
  fs.copyFileSync(path.join(pluginRoot, 'routes', 'channels.json'), path.join(tmpRoutesDir, 'channels.json'))
  fs.copyFileSync(path.join(pluginRoot, 'routes', 'apikey.yml'), path.join(tmpRoutesDir, 'apikey.yml'))
  fs.copyFileSync(path.join(pluginRoot, 'routes', 'account.yml'), path.join(tmpRoutesDir, 'account.yml'))

  // Minimal fake bundled dsh CLI so dsh-worker.mjs dryRun/route selection runs without external DSH repo
  writeUtf8(fakeDshBin, 'console.log(JSON.stringify({ type: "final", text: "ok" }));\n')
}

function testSyncRoutesStandalone() {
  const out = execFileSync(process.execPath, [
    syncMjsPath,
    '--desktop-home', fakeMissingDesktopHome,
    '--routes-dir', tmpRoutesDir,
    '--discover',
  ], { encoding: 'utf8' })
  const res = JSON.parse(out.trim())
  assert(res.ok === true, 'standalone sync-routes.mjs ok')
  assert(res.mode === 'standalone' && res.desktopPatchFound === false, 'reported standalone mode when desktop patch missing')
  console.log('[OK] 1. sync-routes.mjs works without DSH desktop (mode=standalone)')
}

function testWorkerMjsStandaloneDryRun() {
  const out = execFileSync(process.execPath, [
    workerMjsPath,
    '--work-dir', pluginRoot,
    '--task', 'standalone dry run test',
    '--route', 'apikey',
    '--model', 'deepseek-flash',
    '--desktop-home', fakeMissingDesktopHome,
    '--dsh-root', fakeMissingDshRoot,
    '--dsh-bin', fakeDshBin,
    '--routes-dir', tmpRoutesDir,
    '--dry-run',
  ], { encoding: 'utf8' })
  const res = JSON.parse(out.trim())
  assert(res.ok === true && res.dryRun === true && res.route === 'apikey', 'dsh-worker.mjs dryRun ok without DSH desktop/repo')
  console.log('[OK] 2. dsh-worker.mjs executes cross-platform dryRun without PowerShell or DSH repo')
}

async function testServerStandaloneMode() {
  const child = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NEON_DSH_ROOT: fakeMissingDshRoot,
      NEON_DSH_DESKTOP_HOME: fakeMissingDesktopHome,
      NEON_DSH_ROUTES: tmpRoutesDir,
      NEON_DSH_DATA_DIR: tmpDataDir,
      NEON_DSH_BIN: fakeDshBin,
      DEEPSEEK_API_KEY: '',
    },
  })
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
  const rl = readline.createInterface({ input: child.stdout })
  const pending = new Map()
  let nextId = 1
  rl.on('line', (line) => {
    if (!line.trim()) return
    const msg = JSON.parse(line)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)))
      else resolve(msg.result)
    }
  })
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })

  try {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'standalone-test', version: '1.0' } })

    const accts = await rpc('tools/call', { name: 'deepseek_accounts', arguments: { action: 'list' } })
    const rt = accts.structuredContent?.runtime
    assert(rt && rt.standalone === true && rt.desktopInstalled === false, 'runtime reports standalone=true, desktopInstalled=false')
    assert(rt.workerMode === 'node' && rt.syncMode === 'node', 'server defaults to cross-platform node runners')

    // Adding an API key in standalone mode writes to DATA_DIR/dsh-home/.env instead of failing on missing ~/.dsh
    const addKey = await rpc('tools/call', { name: 'deepseek_accounts', arguments: { action: 'add_apikey', apiKey: 'sk-test-standalone-123456' } })
    assert(addKey.isError === false && addKey.structuredContent?.ok === true, 'add_apikey succeeded in standalone mode')
    assert(String(addKey.structuredContent?.path || '').startsWith(tmpDataDir), 'API key persisted inside plugin DATA_DIR/dsh-home')

    // Sync routes via server.mjs in standalone mode
    const syncRes = await rpc('tools/call', { name: 'deepseek_sync_routes', arguments: { discover: true } })
    assert(syncRes.isError === false && syncRes.structuredContent?.ok === true, 'deepseek_sync_routes ok in standalone mode')

    // Check connectors in standalone mode (returns missing/npm latest without crashing)
    const connRes = await rpc('tools/call', { name: 'deepseek_connectors', arguments: { action: 'check' } })
    assert(connRes.isError === false && connRes.structuredContent?.ok === true, 'deepseek_connectors check ok in standalone mode')

    // Check deepseek_code dryRun via dsh-worker.mjs without PowerShell
    const codeRes = await rpc('tools/call', {
      name: 'deepseek_code',
      arguments: { workDir: pluginRoot, route: 'apikey', model: 'deepseek-flash', task: 'standalone worker check', dryRun: true },
    })
    assert(codeRes.isError === false && codeRes.structuredContent?.dryRun === true, 'deepseek_code dryRun succeeded via dsh-worker.mjs')

    console.log('[OK] 3. server.mjs full standalone flow (runtime, add_apikey, sync, connectors, worker.mjs) passed')
  } finally {
    child.stdin.end()
    child.kill()
    if (stderr && process.env.DEBUG_TEST) console.error('STDERR:', stderr)
  }
}

try {
  setupFixtures()
  testSyncRoutesStandalone()
  testWorkerMjsStandaloneDryRun()
  await testServerStandaloneMode()
  console.log('\nALL STANDALONE TESTS PASSED!')
} catch (err) {
  console.error('\nSTANDALONE TEST FAILED:', err.message)
  process.exitCode = 1
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
}
