#!/usr/bin/env node
// Architecture integration test suite:
//   1. Job persistence across server restarts (restoreFromDisk + interrupted orphan handling)
//   2. Route health cooldowns (402/429 marks route cooling down, success clears, exposed in multimodel_jobs)
//   3. Cross-platform scripts/install.mjs --dry-run --json + scripts/install.ps1 UTF-8 BOM & AST check
import { spawn, execFileSync } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(__dirname, '..')
const serverPath = path.join(pluginRoot, 'server.mjs')
const installMjsPath = path.join(pluginRoot, 'scripts', 'install.mjs')
const installPs1Path = path.join(pluginRoot, 'scripts', 'install.ps1')

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-arch-test-'))
const tmpRoutesDir = path.join(tmpRoot, 'routes')
const tmpDataDir = path.join(tmpRoot, 'data')
const mockWorkerPath = path.join(tmpRoot, 'mock-worker.ps1')

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg)
}

function setupFixtures() {
  fs.mkdirSync(tmpRoutesDir, { recursive: true })
  fs.mkdirSync(tmpDataDir, { recursive: true })
  fs.copyFileSync(path.join(pluginRoot, 'routes', 'channels.json'), path.join(tmpRoutesDir, 'channels.json'))
  fs.copyFileSync(path.join(pluginRoot, 'routes', 'apikey.yml'), path.join(tmpRoutesDir, 'apikey.yml'))
  fs.copyFileSync(path.join(pluginRoot, 'routes', 'account.yml'), path.join(tmpRoutesDir, 'account.yml'))
  fs.writeFileSync(path.join(tmpRoutesDir, 'workbuddy.yml'), '- id: dsh-connect-workbuddy\n  config:\n    regions:\n      cn:\n        enabledModelIds:\n          - deepseek-v4.1-flash\n', 'utf8')
  fs.writeFileSync(path.join(tmpRoutesDir, 'qwenwork.yml'), '- insert:\n    - id: llm-qwenwork\n      config:\n        enabledSites: [cn]\n', 'utf8')

  fs.writeFileSync(
    mockWorkerPath,
    Buffer.from('\uFEFF' + `[CmdletBinding()]
param([string]$Task,[string]$TaskFile,[string]$WorkDir,[string]$SessionId,[string]$Route='auto',[string]$Model,[string]$ThinkingEffort,[string]$OverlayFile,[string]$StatusFile,[switch]$NoContract,[switch]$DryRun)
$utf8 = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8; $OutputEncoding = $utf8
if ($Route -eq 'workbuddy') {
  [pscustomobject]@{ ok=$false; exitCode=1; route=$Route; model=$Model; toolCalls=0; changed=@(); error='HTTP 402 hard_credit'; errors=@('402 hard_credit') } | ConvertTo-Json -Compress
  exit 1
}
[pscustomobject]@{ ok=$true; exitCode=0; durationMs=50; route=$Route; model=$Model; sessionId='sid-arch'; toolCalls=1; final='ARCH_OK'; errors=@(); changed=@(); warnings=@() } | ConvertTo-Json -Compress
exit 0
`, 'utf8'),
  )
}

function startServer() {
  const child = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NEON_DSH_WORKER: mockWorkerPath,
      NEON_DSH_ROUTES: tmpRoutesDir,
      NEON_DSH_DATA_DIR: tmpDataDir,
    },
  })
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
  return { child, rpc }
}

async function testPersistenceAndCooldown() {
  // Server instance #1: run async failover job (workbuddy 402 -> qwenwork ok)
  const s1 = startServer()
  let jobId = ''
  try {
    await s1.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'arch-1', version: '1.0' } })
    const disp = await s1.rpc('tools/call', {
      name: 'deepseek_code',
      arguments: {
        workDir: pluginRoot,
        route: 'workbuddy',
        model: 'deepseek-v4.1-flash',
        task: 'arch test',
        async: true,
        fallback: [{ route: 'qwenwork', model: 'deepseek-flash' }],
      },
    })
    assert(disp.isError === false && disp.structuredContent?.jobId, 'instance 1 async dispatch ok')
    jobId = disp.structuredContent.jobId

    const waited = await s1.rpc('tools/call', { name: 'multimodel_jobs', arguments: { action: 'wait', jobId, waitMs: 10000 } })
    assert(waited.structuredContent?.done === true && waited.structuredContent?.report?.ok === true, 'instance 1 job completed')

    const jobs1 = await s1.rpc('tools/call', { name: 'multimodel_jobs', arguments: { action: 'list' } })
    const cooldowns = jobs1.structuredContent?.routeCooldowns || []
    assert(cooldowns.some((c) => c.route === 'workbuddy' && c.reason === 'credit_402'), 'workbuddy entered credit_402 cooldown')
    assert(!cooldowns.some((c) => c.route === 'qwenwork'), 'qwenwork is healthy (not cooling down)')
    console.log('[OK] 1. Route health cooldown tracked 402 and cleared healthy route')
  } finally {
    s1.child.stdin.end()
    s1.child.kill()
  }

  // Inject an orphaned running job file with dead PID to verify interrupted recovery
  const jobsDir = path.join(tmpDataDir, 'jobs')
  fs.writeFileSync(
    path.join(jobsDir, 'job-orphan-dead.json'),
    JSON.stringify({
      job: {
        jobId: 'job-orphan-dead',
        kind: 'single',
        route: 'qwenwork',
        model: 'deepseek-flash',
        startedAt: new Date().toISOString(),
        status: 'running',
      },
      pid: 999999,
      savedAt: new Date().toISOString(),
      report: null,
    }),
    'utf8',
  )

  // Server instance #2: fresh process must restore completed job + report & mark orphan as interrupted
  const s2 = startServer()
  try {
    await s2.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'arch-2', version: '1.0' } })
    const restored = await s2.rpc('tools/call', { name: 'multimodel_jobs', arguments: { action: 'result', jobId } })
    assert(restored.isError === false && restored.structuredContent?.done === true && restored.structuredContent?.report?.final === 'ARCH_OK', 'instance 2 restored finished job report from disk')

    const orphan = await s2.rpc('tools/call', { name: 'multimodel_jobs', arguments: { action: 'status', jobId: 'job-orphan-dead' } })
    assert(orphan.structuredContent?.job?.status === 'interrupted', 'dead orphaned job marked as interrupted on restart')
    console.log('[OK] 2. Job store persisted & restored reports across MCP server restart')
  } finally {
    s2.child.stdin.end()
    s2.child.kill()
  }
}

function testInstallers() {
  const out = execFileSync(process.execPath, [installMjsPath, '--dry-run', '--json'], { encoding: 'utf8' })
  const res = JSON.parse(out.trim())
  assert(res.ok === true && res.dryRun === true, 'install.mjs --dry-run --json ok')

  const psBuf = fs.readFileSync(installPs1Path)
  assert(psBuf.length >= 3 && psBuf[0] === 0xEF && psBuf[1] === 0xBB && psBuf[2] === 0xBF, 'install.ps1 has UTF-8 BOM')
  const psErrs = execFileSync('powershell.exe', [
    '-NoProfile', '-Command',
    `$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${installPs1Path.replace(/'/g, "''")}',[ref]$t,[ref]$e);Write-Output $e.Count`,
  ], { encoding: 'utf8' }).trim()
  assert(psErrs === '0', `install.ps1 parse errors: ${psErrs}`)
  console.log('[OK] 3. Cross-platform install.mjs dryRun & install.ps1 BOM/AST verified')
}

try {
  setupFixtures()
  await testPersistenceAndCooldown()
  testInstallers()
  console.log('\nALL ARCH TESTS PASSED!')
} catch (err) {
  console.error('\nARCH TEST FAILED:', err.message)
  process.exitCode = 1
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
}
