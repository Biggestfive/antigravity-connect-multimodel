#!/usr/bin/env node
// Comprehensive automated test suite for v1.7 improvements (zero external LLM calls).
// Covers:
//   1. async: true dispatch (single & parallel) + multimodel_jobs status/result/wait/cancel
//   2. 402/429/503 automatic failover (explicit fallback + autoFallback, toolCalls===0 safety gate)
//   3. sync-routes.ps1 `- insert:` auto-wrap/preservation + server.mjs `- insert:` YAML parsing
//   4. deepseek_parallel parameter tolerance (stringified tasks/allowPaths/fallback) & validation
//   5. Windows .ps1 UTF-8 BOM contract, BOM preservation & AST syntax validation
//   6. SKILL.md documentation completeness
//   7. dsh-worker.ps1 single-line JSON report (-Compress) & parseWorkerJsonOutput noise resilience
//   8. per-channel contextWindow physical-ceiling clamp (trae 350000 / doubao 131072 / 1000000)
import { spawn, execFileSync } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import readline from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(__dirname, '..')
const serverPath = path.join(pluginRoot, 'server.mjs')
const syncScriptPath = path.join(pluginRoot, 'scripts', 'sync-routes.ps1')
const workerScriptPath = path.join(pluginRoot, 'scripts', 'dsh-worker.ps1')
const skillPath = path.join(pluginRoot, 'skills', 'antigravity-connect-multimodel', 'SKILL.md')

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acm-v17-test-'))
const tmpDesktopHome = path.join(tmpRoot, 'dsh-home')
const tmpRoutesDir = path.join(tmpRoot, 'routes')
const tmpDataDir = path.join(tmpRoot, 'data')
const mockWorkerPath = path.join(tmpRoot, 'mock-worker.ps1')

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg)
}

function writeFileUtf8(p, content, bom = false) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const buf = Buffer.from((bom ? '\uFEFF' : '') + content, 'utf8')
  fs.writeFileSync(p, buf)
}

function setupFixtures() {
  fs.mkdirSync(tmpRoutesDir, { recursive: true })
  fs.mkdirSync(tmpDataDir, { recursive: true })

  // Fake installed connector packages in desktop profile node_modules
  const nm = path.join(tmpDesktopHome, 'profiles', 'desktop', 'node_modules')
  writeFileUtf8(path.join(nm, 'dsh-connect-workbuddy', 'package.json'), JSON.stringify({ name: 'dsh-connect-workbuddy', main: 'lib/index.js' }))
  writeFileUtf8(path.join(nm, 'dsh-connect-workbuddy', 'lib', 'index.js'), 'export default {}\n')
  writeFileUtf8(path.join(nm, 'dsh-qwenwork-connect', 'package.json'), JSON.stringify({ name: 'dsh-qwenwork-connect', main: 'dist/host/index.js' }))
  writeFileUtf8(path.join(nm, 'dsh-qwenwork-connect', 'dist', 'host', 'index.js'), 'export default {}\n')
  writeFileUtf8(path.join(nm, 'dsh-connect-trae', 'package.json'), JSON.stringify({ name: 'dsh-connect-trae', main: 'lib/index.js' }))
  writeFileUtf8(path.join(nm, 'dsh-connect-trae', 'lib', 'index.js'), 'export default {}\n')
  writeFileUtf8(path.join(nm, 'dsh-connect-newplug', 'package.json'), JSON.stringify({ name: 'dsh-connect-newplug', main: 'dist/entry.js' }))
  writeFileUtf8(path.join(nm, 'dsh-connect-newplug', 'dist', 'entry.js'), 'export default {}\n')

  // Desktop cordis.patch.yml (top-level + nested under - insert:)
  writeFileUtf8(
    path.join(tmpDesktopHome, 'profiles', 'desktop', 'cordis.patch.yml'),
    [
      '- id: dsh-connect-workbuddy',
      '  name: dsh-connect-workbuddy',
      '  config:',
      '    regions:',
      '      cn:',
      '        enabled: true',
      '        enabledModelIds:',
      '          - deepseek-v4.1-flash',
      '          - hy4flash-free',
      '        lastCatalog:',
      '          - id: deepseek-v4.1-flash',
      '            name: DeepSeek-V4.1-Flash',
      '            creditMultiplier: 0.11',
      '            contextWindow: 1000000',
      '          - id: hy4flash-free',
      '            name: HY4-Flash-Free',
      '            creditMultiplier: 0',
      '            contextWindow: 960000',
      '- id: dsh-connect-trae',
      '  name: dsh-connect-trae',
      '  config:',
      '    regions:',
      '      cn:',
      '        enabled: true',
      '        enabledModelIds:',
      '          - deepseek-v4.1-flash',
      '        lastCatalog:',
      '          - id: deepseek-v4.1-flash',
      '            name: DeepSeek-V4.1-Flash',
      '            creditMultiplier: 0.06',
      '            contextWindow: 1000000',
      '- id: llm-qwenwork',
      '  name: dsh-qwenwork-connect',
      '  config:',
      '    enabledSites:',
      '      - cn',
      '    generation:',
      '      contextWindowTier: 1000000',
      '- insert:',
      '    - id: dsh-connect-newplug',
      '      name: dsh-connect-newplug',
      '      config:',
      '        regions:',
      '          cn:',
      '            enabled: true',
      '            enabledModelIds:',
      '              - newplug-alpha',
      '            lastCatalog:',
      '              - id: newplug-alpha',
      '                name: NewPlug Alpha',
      '                creditMultiplier: 0.2',
      '                contextWindow: 256000',
      '',
    ].join('\n'),
  )

  // Headless cordis.patch.yml ONLY has dsh-connect-workbuddy and dsh-connect-trae
  writeFileUtf8(
    path.join(tmpDesktopHome, 'profiles', 'headless', 'cordis.patch.yml'),
    [
      '- insert:',
      '    - id: dsh-connect-workbuddy',
      '      name: dsh-connect-workbuddy',
      '    - id: dsh-connect-trae',
      '      name: dsh-connect-trae',
      '',
    ].join('\n'),
  )

  // channels.json
  writeFileUtf8(
    path.join(tmpRoutesDir, 'channels.json'),
    JSON.stringify({
      version: 1,
      channels: [
        { route: 'workbuddy', displayName: 'WorkBuddy', provider: 'workbuddy', kind: 'connector', pluginId: 'dsh-connect-workbuddy', pluginPackage: 'dsh-connect-workbuddy', priority: 10, autoEligible: true, supportsContextOverride: true, supportsModelManager: true },
        { route: 'trae', displayName: 'Trae', provider: 'trae', kind: 'connector', pluginId: 'dsh-connect-trae', pluginPackage: 'dsh-connect-trae', priority: 15, autoEligible: true, supportsContextOverride: true, supportsModelManager: true },
        {
          route: 'qwenwork', displayName: 'QwenWork', provider: 'qwenwork', kind: 'connector', pluginId: 'llm-qwenwork', pluginPackage: 'dsh-qwenwork-connect', priority: 20, autoEligible: true, supportsContextOverride: true, supportsModelManager: false,
          defaultModels: [
            { id: 'deepseek-flash', name: 'DeepSeek-Flash', multiplier: 0.1, contextWindow: 1000000 },
            { id: 'flash', name: 'QwenWork Flash', multiplier: 0, free: true, contextWindow: 1000000 },
          ],
        },
        { route: 'apikey', displayName: 'DeepSeek API Key', provider: 'deepseek-official', kind: 'official', priority: 90, autoEligible: false, defaultModels: ['deepseek-flash'] },
      ],
    }, null, 2),
  )

  // Pre-existing qwenwork.yml wrapped in - insert: with head + tail
  writeFileUtf8(
    path.join(tmpRoutesDir, 'qwenwork.yml'),
    [
      '- id: credentials',
      '  disabled: false',
      '',
      '- insert:',
      '    - id: llm-qwenwork',
      '      name: file:///old/path.js',
      '      config:',
      '        enabledSites:',
      '          - cn',
      '',
      '- id: agent-default-model',
      '  config:',
      '    provider: qwenwork',
      '    model: flash',
      '',
    ].join('\n'),
  )
  writeFileUtf8(path.join(tmpRoutesDir, 'apikey.yml'), '- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: deepseek-flash\n')

  // Mock worker .ps1 with UTF-8 BOM
  writeFileUtf8(
    mockWorkerPath,
    `[CmdletBinding()]
param(
    [string]$Task,
    [string]$TaskFile,
    [string]$WorkDir,
    [string]$SessionId,
    [string]$Route = 'auto',
    [string]$Model,
    [string]$ThinkingEffort,
    [string]$OverlayFile,
    [string]$StatusFile,
    [switch]$NoContract,
    [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8
if ($TaskFile -and (Test-Path -LiteralPath $TaskFile)) {
    $Task = [IO.File]::ReadAllText($TaskFile, [Text.Encoding]::UTF8)
}
if ($DryRun) {
    [pscustomobject]@{
        ok = $true; dryRun = $true; route = $Route; model = $Model; thinkingEffort = $ThinkingEffort
        overlayUsed = [bool]$OverlayFile; taskPreview = $Task
    } | ConvertTo-Json -Compress
    exit 0
}
if ($Task -match 'slow_sleep') {
    Start-Sleep -Milliseconds 2400
}
if ($Route -eq 'workbuddy') {
    [pscustomobject]@{
        ok = $false; exitCode = 1; route = $Route; model = $Model; toolCalls = 0
        changed = @(); error = 'HTTP 402 hard_credit: insufficient credit'; errors = @('402 hard_credit')
    } | ConvertTo-Json -Compress
    exit 1
}
if ($Route -eq 'trae') {
    $tc = if ($Task -match 'after_tool') { 1 } else { 0 }
    [pscustomobject]@{
        ok = $false; exitCode = 1; route = $Route; model = $Model; toolCalls = $tc
        changed = @(); error = 'HTTP 429 soft_rate RATE_LIMIT'; errors = @('429 RATE_LIMIT')
    } | ConvertTo-Json -Compress
    exit 1
}
[pscustomobject]@{
    ok = $true; exitCode = 0; durationMs = 120; route = $Route; model = $Model
    thinkingEffort = $ThinkingEffort; receivedEffort = $ThinkingEffort
    sessionId = "mock-sid-$Route"; toolCalls = 2; final = "OK:$($Route):$($Model)"
    errors = @(); changed = @(); warnings = @()
} | ConvertTo-Json -Compress
exit 0
`,
    true,
  )
}

function testSyncRoutesInsert() {
  const out = execFileSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', syncScriptPath,
    '-DesktopHome', tmpDesktopHome,
    '-RoutesDir', tmpRoutesDir,
    '-Discover',
  ], { encoding: 'utf8' })
  const res = JSON.parse(out.trim())
  assert(res.ok === true, 'sync-routes ok')
  assert(Array.isArray(res.discovered) && res.discovered.includes('newplug'), `newplug discovered (got ${JSON.stringify(res.discovered)})`)

  const byRoute = new Map(res.routes.map((r) => [r.route, r]))
  assert(byRoute.get('workbuddy')?.wrappedInInsert === false, 'workbuddy in headless patch -> wrappedInInsert=false')
  assert(byRoute.get('trae')?.wrappedInInsert === false, 'trae in headless patch -> wrappedInInsert=false')
  assert(byRoute.get('qwenwork')?.wrappedInInsert === true, 'qwenwork preserved wrappedInInsert=true')
  assert(byRoute.get('newplug')?.wrappedInInsert === true, 'newplug auto-wrapped wrappedInInsert=true')

  const qwText = fs.readFileSync(path.join(tmpRoutesDir, 'qwenwork.yml'), 'utf8')
  assert(qwText.includes('- id: credentials'), 'qwenwork.yml kept head (- id: credentials)')
  assert(qwText.includes('- insert:') && qwText.includes('    - id: llm-qwenwork'), 'qwenwork.yml kept - insert: wrap')
  assert(qwText.includes('file:///') && qwText.includes('dist/host/index.js'), 'qwenwork.yml resolved package.json main')
  assert(qwText.includes('- id: agent-default-model'), 'qwenwork.yml kept tail (- id: agent-default-model)')

  const npText = fs.readFileSync(path.join(tmpRoutesDir, 'newplug.yml'), 'utf8')
  assert(npText.includes('- insert:') && npText.includes('    - id: dsh-connect-newplug'), 'newplug.yml auto-wrapped in - insert:')
  assert(npText.includes('dist/entry.js'), 'newplug.yml resolved custom package.json main')
  assert(npText.includes('- id: agent-default-model'), 'newplug.yml generated default tail')
  console.log('[OK] 3A. sync-routes.ps1: - insert: auto-wrap, head/tail preservation, -Discover')
}

function testPs1BomAndSkill() {
  for (const rel of ['scripts/dsh-worker.ps1', 'scripts/sync-routes.ps1']) {
    const full = path.join(pluginRoot, rel)
    const buf = fs.readFileSync(full)
    assert(buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF, `${rel} missing UTF-8 BOM`)
    const psCheck = execFileSync('powershell.exe', [
      '-NoProfile', '-Command',
      `$tok=$null;$errs=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${full.replace(/'/g, "''")}',[ref]$tok,[ref]$errs);Write-Output $errs.Count`,
    ], { encoding: 'utf8' }).trim()
    assert(psCheck === '0', `${rel} PowerShell parse errors: ${psCheck}`)
  }
  const workerSrc = fs.readFileSync(workerScriptPath, 'utf8')
  assert(workerSrc.includes('UTF-8 with BOM') && workerSrc.includes('warnings'), 'dsh-worker.ps1 contains BOM contract + warnings field')
  // Every worker report must be ONE compact line. Multi-line ConvertTo-Json output is exactly what
  // lets the caller's "last JSON line" heuristics slice into the middle of the object and lose the
  // finished run (ok/changed/sessionId/toolCalls) behind a bogus "produced no JSON output" error.
  const compactReports = workerSrc.match(/ConvertTo-Json\s+-Depth\s+4\s+-Compress/g) || []
  assert(compactReports.length >= 2, `dsh-worker.ps1 must emit compact JSON for -DryRun and the final report (found ${compactReports.length})`)
  const depth4Lines = workerSrc.split(/\r?\n/).filter((l) => /ConvertTo-Json\s+-Depth\s+4/.test(l))
  const looseDepth4 = depth4Lines.filter((l) => !/-Compress/.test(l))
  assert(looseDepth4.length === 0, `dsh-worker.ps1 has non-compact "ConvertTo-Json -Depth 4": ${JSON.stringify(looseDepth4)}`)
  console.log('[OK] 5. Windows .ps1 UTF-8 BOM, zero AST errors, worker contract & warnings check')

  const skillSrc = fs.readFileSync(skillPath, 'utf8')
  for (const kw of ['async', 'fallback', 'multimodel_jobs', 'sessionId']) {
    assert(skillSrc.includes(kw), `SKILL.md missing keyword: ${kw}`)
  }
  console.log('[OK] 6. SKILL.md contains async, fallback, multimodel_jobs, sessionId guidance')
}

// 7. server.mjs parseWorkerJsonOutput: a finished worker must never be reported as
// "produced no JSON output" just because stdout was polluted with extra lines.
function testWorkerJsonOutputParser() {
  const report = {
    ok: true, exitCode: 0, route: 'qwenwork', model: 'deepseek-flash',
    sessionId: 'sid-noise-1', toolCalls: 1, changed: ['?? scripts/new.ps1', ' M server.mjs'],
    final: 'done',
  }
  const compactReport = JSON.stringify(report)
  const prettyReport = JSON.stringify(report, null, 2)
  // Non-JSON noise, including lines that start with '{' (the old lastIndexOf('\n{') trap).
  const plainNoise = [
    'dsh 0.3.1-rc.2 headless starting {profile=headless}',
    '{ this is not json at all',
    'progress { 42% } still going',
  ].join('\n')
  // Plus a valid DSH event line: the real report is still the LAST JSON line and must win.
  const noise = `${plainNoise}\n${JSON.stringify({ type: 'status', phase: 'turn_end' })}`

  const cases = [
    { name: 'noise-before-compact-report', stdout: `${noise}\n${compactReport}\n`, expect: report },
    // The old "lastIndexOf('\n{')" sliced from the trailing brace of garbage and lost the report.
    { name: 'broken-brace-line-after-report', stdout: `${noise}\n${compactReport}\n{ trailing garbage`, expect: report },
    { name: 'brace-only-noise-after-report', stdout: `${noise}\n${compactReport}\n{not-json-object}`, expect: report },
    // Older worker builds printed pretty-printed JSON: still recoverable as one document.
    { name: 'noise-before-pretty-printed-report', stdout: `${noise}\n${prettyReport}\n`, expect: report },
    { name: 'clean-stdout', stdout: `${compactReport}\n`, expect: report },
    { name: 'no-json-at-all', stdout: plainNoise, expect: null },
    { name: 'empty-stdout', stdout: '   \n\n', expect: null },
  ]

  const probe = `
const { parseWorkerJsonOutput } = await import(${JSON.stringify(pathToFileURL(serverPath).href)})
const cases = ${JSON.stringify(cases)}
const out = cases.map((c) => ({ name: c.name, parsed: parseWorkerJsonOutput(c.stdout) }))
console.log(JSON.stringify(out))
`
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
    encoding: 'utf8',
    // stdin is closed so server.mjs's JSON-RPC loop drains and the probe exits by itself
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NEON_DSH_ROUTES: tmpRoutesDir,
      NEON_DSH_DATA_DIR: tmpDataDir,
      NEON_DSH_DESKTOP_HOME: tmpDesktopHome,
    },
  })
  const lastLine = raw.trim().split(/\r?\n/).pop()
  let results
  try { results = JSON.parse(lastLine) } catch { throw new Error('parseWorkerJsonOutput probe produced no JSON line: ' + raw.slice(0, 500)) }
  assert(Array.isArray(results) && results.length === cases.length, `probe case count ${results && results.length} !== ${cases.length}`)

  for (const [i, c] of cases.entries()) {
    const parsed = results[i] && results[i].parsed
    if (!c.expect) {
      assert(parsed === null, `${c.name}: expected null, got ${JSON.stringify(parsed)}`)
      continue
    }
    assert(parsed && typeof parsed === 'object', `${c.name}: parser returned ${JSON.stringify(parsed)}`)
    assert(parsed.sessionId === c.expect.sessionId, `${c.name}: sessionId lost (got ${JSON.stringify(parsed.sessionId)})`)
    assert(parsed.toolCalls === c.expect.toolCalls, `${c.name}: toolCalls lost (got ${JSON.stringify(parsed.toolCalls)})`)
    assert(Array.isArray(parsed.changed) && parsed.changed.length === 2, `${c.name}: changed lost (got ${JSON.stringify(parsed.changed)})`)
    assert(parsed.final === 'done' && parsed.ok === true, `${c.name}: report body corrupted`)
  }
  console.log('[OK] 7. parseWorkerJsonOutput recovers the last JSON report through multi-line non-JSON noise')
}

// 8. Per-channel context-window clamp: asking for more than the channel can physically hold is a
// guaranteed upstream HTTP 400 (zero tool calls, whole dispatch lost), so it must be clamped
// locally with a warning instead of being passed through verbatim.
function testContextWindowClamp() {
  const cases = [
    { route: 'trae', contextWindow: 1000000, expected: 350000, clamped: true },
    { route: 'trae', contextWindow: 120000, expected: 120000, clamped: false },
    { route: 'doubao', contextWindow: 200000, expected: 131072, clamped: true },
    { route: 'doubao', contextWindow: 131072, expected: 131072, clamped: false },
    { route: 'workbuddy', contextWindow: 1200000, expected: 1000000, clamped: true },
    { route: 'qwenwork', contextWindow: 500000, expected: 500000, clamped: false },
    { route: 'qwenwork', contextWindow: 1000000, expected: 1000000, clamped: false },
    { route: 'apikey', contextWindow: 2000000, expected: 1000000, clamped: true },
    { route: 'account', contextWindow: 1000000, expected: 1000000, clamped: false },
    // Unknown / custom channels have no known physical ceiling: pass the request through untouched.
    { route: 'my-custom-route', contextWindow: 5000000, expected: 5000000, clamped: false },
  ]

  const probe = `
const { clampContextWindowForRoute } = await import(${JSON.stringify(pathToFileURL(serverPath).href)})
const cases = ${JSON.stringify(cases)}
const out = cases.map((c) => ({ route: c.route, requested: c.contextWindow, result: clampContextWindowForRoute(c.route, c.contextWindow) }))
console.log(JSON.stringify(out))
`
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NEON_DSH_ROUTES: tmpRoutesDir,
      NEON_DSH_DATA_DIR: tmpDataDir,
      NEON_DSH_DESKTOP_HOME: tmpDesktopHome,
    },
  })
  const lastLine = raw.trim().split(/\r?\n/).pop()
  let results
  try { results = JSON.parse(lastLine) } catch { throw new Error('clampContextWindowForRoute probe produced no JSON line: ' + raw.slice(0, 500)) }
  assert(Array.isArray(results) && results.length === cases.length, `clamp probe case count ${results && results.length} !== ${cases.length}`)

  for (const [i, c] of cases.entries()) {
    const res = results[i] && results[i].result
    const label = `${c.route}/${c.contextWindow}`
    assert(res && typeof res === 'object', `${label}: clamp returned ${JSON.stringify(res)}`)
    assert(res.contextWindow === c.expected, `${label}: expected contextWindow ${c.expected}, got ${JSON.stringify(res.contextWindow)}`)
    assert(res.clamped === c.clamped, `${label}: expected clamped=${c.clamped}, got ${JSON.stringify(res.clamped)}`)
    if (c.clamped) {
      assert(typeof res.warning === 'string' && res.warning.includes(String(c.expected)) && res.warning.includes(c.route), `${label}: warning must name the route and the cap, got ${JSON.stringify(res.warning)}`)
    } else {
      assert(res.warning === null, `${label}: expected no warning, got ${JSON.stringify(res.warning)}`)
    }
  }
  console.log('[OK] 8. clampContextWindowForRoute: trae 1000000 -> 350000 + warning, qwenwork 500000 untouched')
}

async function runMcpTests() {
  const child = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NEON_DSH_WORKER: mockWorkerPath,
      NEON_DSH_ROUTES: tmpRoutesDir,
      NEON_DSH_DATA_DIR: tmpDataDir,
      NEON_DSH_DESKTOP_HOME: tmpDesktopHome,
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
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-v17', version: '1.0' } })

    // 3B. server.mjs YAML parsing of - insert: routes
    const modelsRes = await rpc('tools/call', { name: 'deepseek_models', arguments: {} })
    const newplug = (modelsRes.structuredContent?.routes || []).find((r) => r.route === 'newplug')
    assert(newplug && newplug.models?.some((m) => m.id === 'newplug-alpha'), 'deepseek_models parsed - insert: newplug.yml')

    const mgrRes = await rpc('tools/call', { name: 'deepseek_manage_models', arguments: { action: 'list', route: 'newplug' } })
    assert(mgrRes.isError === false && mgrRes.structuredContent?.models?.some((m) => m.id === 'newplug-alpha'), 'deepseek_manage_models parsed - insert: newplug.yml')

    const ctxRes = await rpc('tools/call', {
      name: 'deepseek_code',
      arguments: { workDir: pluginRoot, route: 'qwenwork', model: 'deepseek-flash', contextWindow: 400000, task: 'ctx test', dryRun: true },
    })
    assert(ctxRes.isError === false && ctxRes.structuredContent?.overlayUsed === true, 'buildBudgetOverlay handled - insert: qwenwork.yml; got ' + JSON.stringify(ctxRes))
    console.log('[OK] 3B. server.mjs: deepseek_models / manage_models / buildBudgetOverlay support - insert:')

    // 3C. contextWindow over the channel's physical ceiling is clamped (not sent upstream) and
    // reported as a warning; an in-range window must stay untouched and warn about nothing.
    const clampTrae = await rpc('tools/call', {
      name: 'deepseek_code',
      arguments: { workDir: pluginRoot, route: 'trae', model: 'deepseek-v4.1-flash', contextWindow: 1000000, task: 'ctx clamp trae', dryRun: true },
    })
    const clampTraeRep = clampTrae.structuredContent || {}
    assert(clampTrae.isError === false && clampTraeRep.overlayUsed === true, 'trae dryRun built overlay; got ' + JSON.stringify(clampTraeRep))
    const traeWarnings = Array.isArray(clampTraeRep.warnings) ? clampTraeRep.warnings : []
    assert(
      traeWarnings.some((w) => typeof w === 'string' && w.includes('350000') && w.includes('trae')),
      'trae contextWindow 1000000 clamped to 350000 with warning; got ' + JSON.stringify(traeWarnings),
    )

    const clampQwen = await rpc('tools/call', {
      name: 'deepseek_code',
      arguments: { workDir: pluginRoot, route: 'qwenwork', model: 'deepseek-flash', contextWindow: 500000, task: 'ctx no clamp qwenwork', dryRun: true },
    })
    const clampQwenRep = clampQwen.structuredContent || {}
    assert(clampQwen.isError === false && clampQwenRep.overlayUsed === true, 'qwenwork dryRun built overlay; got ' + JSON.stringify(clampQwenRep))
    const qwenWarnings = Array.isArray(clampQwenRep.warnings) ? clampQwenRep.warnings : []
    assert(qwenWarnings.length === 0, 'qwenwork contextWindow 500000 kept as-is without clamp warning; got ' + JSON.stringify(qwenWarnings))
    console.log('[OK] 3C. runWorker clamps trae 1000000 -> 350000 (warning) and keeps qwenwork 500000 as-is')

    // 1A. async single dispatch + wait
    const t0 = Date.now()
    const asyncSingle = await rpc('tools/call', {
      name: 'deepseek_code',
      arguments: { workDir: pluginRoot, route: 'qwenwork', model: 'deepseek-flash', task: 'fast task', async: true },
    })
    assert(asyncSingle.isError === false && asyncSingle.structuredContent?.async === true && asyncSingle.structuredContent?.jobId, 'deepseek_code async immediate return')
    assert(Date.now() - t0 < 2000, 'async dispatch returned promptly')
    const jobId1 = asyncSingle.structuredContent.jobId

    const wait1 = await rpc('tools/call', { name: 'multimodel_jobs', arguments: { action: 'wait', jobId: jobId1, waitMs: 10000 } })
    assert(wait1.isError === false && wait1.structuredContent?.done === true && wait1.structuredContent?.report?.ok === true, 'multimodel_jobs wait retrieved single report')

    const res1 = await rpc('tools/call', { name: 'multimodel_jobs', arguments: { action: 'result', jobId: jobId1 } })
    assert(res1.isError === false && res1.structuredContent?.done === true && res1.structuredContent?.report?.final === 'OK:qwenwork:deepseek-flash', 'multimodel_jobs result returned cached report')

    // 1B. slow async single + segmented wait (timedOutWaiting then done)
    const asyncSlow = await rpc('tools/call', {
      name: 'deepseek_code',
      arguments: { workDir: pluginRoot, route: 'qwenwork', model: 'deepseek-flash', task: 'slow_sleep task', async: true },
    })
    const slowId = asyncSlow.structuredContent.jobId
    const waitSlice1 = await rpc('tools/call', { name: 'multimodel_jobs', arguments: { action: 'wait', jobId: slowId, waitMs: 1000 } })
    assert(waitSlice1.isError === false && waitSlice1.structuredContent?.done === false && waitSlice1.structuredContent?.timedOutWaiting === true, 'first wait slice timed out cleanly without error')
    const waitSlice2 = await rpc('tools/call', { name: 'multimodel_jobs', arguments: { action: 'wait', jobId: slowId, waitMs: 10000 } })
    assert(waitSlice2.isError === false && waitSlice2.structuredContent?.done === true && waitSlice2.structuredContent?.report?.ok === true, 'second wait slice completed cleanly')

    // 1C. async parallel + wait
    const asyncPar = await rpc('tools/call', {
      name: 'deepseek_parallel',
      arguments: {
        defaultWorkDir: pluginRoot,
        async: true,
        tasks: [
          { id: 't1', route: 'qwenwork', model: 'deepseek-flash', task: 'fast 1' },
          { id: 't2', route: 'qwenwork', model: 'flash', task: 'fast 2' },
        ],
      },
    })
    assert(asyncPar.isError === false && asyncPar.structuredContent?.async === true && asyncPar.structuredContent?.kind === 'parallel', 'deepseek_parallel async immediate return')
    const waitPar = await rpc('tools/call', { name: 'multimodel_jobs', arguments: { action: 'wait', jobId: asyncPar.structuredContent.jobId, waitMs: 15000 } })
    assert(waitPar.isError === false && waitPar.structuredContent?.done === true && waitPar.structuredContent?.report?.succeeded === 2, 'parallel async batch aggregated report ok')

    // 1D. cancel slow parallel batch & ensure no null holes in results
    const slowPar = await rpc('tools/call', {
      name: 'deepseek_parallel',
      arguments: {
        defaultWorkDir: pluginRoot,
        maxConcurrency: 1,
        async: true,
        tasks: [
          { id: 'c1', route: 'qwenwork', model: 'deepseek-flash', task: 'slow_sleep 1' },
          { id: 'c2', route: 'qwenwork', model: 'deepseek-flash', task: 'slow_sleep 2' },
        ],
      },
    })
    const cancelBatchId = slowPar.structuredContent.jobId
    await new Promise((r) => setTimeout(r, 300))
    const cancelRes = await rpc('tools/call', { name: 'multimodel_jobs', arguments: { action: 'cancel', jobId: cancelBatchId } })
    assert(cancelRes.structuredContent?.ok === true, 'cancel parallel batch ok')
    const waitCancelled = await rpc('tools/call', { name: 'multimodel_jobs', arguments: { action: 'wait', jobId: cancelBatchId, waitMs: 10000 } })
    const cancelledResults = waitCancelled.structuredContent?.report?.results || []
    assert(cancelledResults.length === 2 && cancelledResults.every((x) => x && typeof x === 'object'), 'cancelled parallel batch has no null/undefined holes in results')
    console.log('[OK] 1. async single/parallel + multimodel_jobs wait/result/status/cancel')

    // 2A. Explicit 402 -> 429 -> qwenwork failover
    const fbExplicit = await rpc('tools/call', {
      name: 'deepseek_code',
      arguments: {
        workDir: pluginRoot,
        route: 'workbuddy',
        model: 'deepseek-v4.1-flash',
        task: 'failover explicit',
        fallback: [
          { route: 'trae', model: 'deepseek-v4.1-flash' },
          { route: 'qwenwork', model: 'deepseek-flash' },
        ],
      },
    })
    const fbRep = fbExplicit.structuredContent
    assert(fbExplicit.isError === false && fbRep.ok === true && fbRep.fallbackUsed === true, 'explicit fallback succeeded')
    assert(fbRep.attempts?.length === 3 && fbRep.attempts[0].reason === 'credit_402' && fbRep.attempts[1].reason === 'rate_limit_429' && fbRep.attempts[2].ok === true, 'explicit fallback recorded 3 attempts with 402 & 429 reasons')

    // 2B. Auto-fallback (no explicit fallback): workbuddy(402) -> trae(429) -> qwenwork(deepseek-flash) and NEVER apikey
    const fbAuto = await rpc('tools/call', {
      name: 'deepseek_code',
      arguments: {
        workDir: pluginRoot,
        route: 'workbuddy',
        model: 'deepseek-v4.1-flash',
        task: 'failover auto',
      },
    })
    assert(fbAuto.isError === false && fbAuto.structuredContent?.ok === true && fbAuto.structuredContent?.route === 'qwenwork', 'autoFallback matched qwenwork/deepseek-flash')
    assert(!fbAuto.structuredContent.attempts.some((a) => a.route === 'apikey' || a.route === 'account'), 'autoFallback never touched official routes')

    // 2C. Safety gate: toolCalls > 0 MUST NOT trigger failover
    const noFbTool = await rpc('tools/call', {
      name: 'deepseek_code',
      arguments: {
        workDir: pluginRoot,
        route: 'trae',
        model: 'deepseek-v4.1-flash',
        task: 'after_tool failure',
        fallback: [{ route: 'qwenwork', model: 'deepseek-flash' }],
      },
    })
    assert(noFbTool.isError === true && !noFbTool.structuredContent?.fallbackUsed, 'toolCalls > 0 did NOT trigger failover')

    // 2D. autoFallback: false -> no failover
    const noFbFlag = await rpc('tools/call', {
      name: 'deepseek_code',
      arguments: {
        workDir: pluginRoot,
        route: 'workbuddy',
        model: 'deepseek-v4.1-flash',
        task: 'no auto fallback',
        autoFallback: false,
      },
    })
    assert(noFbFlag.isError === true && !noFbFlag.structuredContent?.fallbackUsed, 'autoFallback=false did NOT trigger failover')

    // 2E. Fallback omitting model clears thinkingEffort so dsh-worker does not reject
    const fbNoModel = await rpc('tools/call', {
      name: 'deepseek_code',
      arguments: {
        workDir: pluginRoot,
        route: 'workbuddy',
        model: 'deepseek-v4.1-flash',
        thinkingEffort: 'high',
        task: 'fallback omit model',
        fallback: [{ route: 'qwenwork' }],
      },
    })
    assert(fbNoModel.isError === false && !fbNoModel.structuredContent?.receivedEffort, 'fallback omitting model cleared thinkingEffort')
    console.log('[OK] 2. 402/429 automatic & explicit failover + toolCalls===0 safety gate')

    // 4. deepseek_parallel parameter tolerance & clear error messages
    const parLenient1 = await rpc('tools/call', {
      name: 'deepseek_parallel',
      arguments: {
        defaultWorkDir: pluginRoot,
        tasks: [
          JSON.stringify({
            id: 'str-task',
            route: 'qwenwork',
            model: 'deepseek-flash',
            allowPaths: '["server.mjs"]',
            contextWindow: '200000',
            fallback: JSON.stringify([{ route: 'qwenwork', model: 'flash' }]),
            task: 'lenient task item',
          }),
        ],
      },
    })
    assert(parLenient1.isError === false && parLenient1.structuredContent?.succeeded === 1, 'stringified tasks[0] + allowPaths + contextWindow + fallback parsed')

    const parLenient2 = await rpc('tools/call', {
      name: 'deepseek_parallel',
      arguments: {
        defaultWorkDir: pluginRoot,
        tasks: JSON.stringify([{ id: 'arr-str', route: 'qwenwork', model: 'flash', task: 'whole tasks string' }]),
      },
    })
    assert(parLenient2.isError === false && parLenient2.structuredContent?.succeeded === 1, 'stringified tasks array parsed')

    const parBad = await rpc('tools/call', {
      name: 'deepseek_parallel',
      arguments: {
        defaultWorkDir: pluginRoot,
        tasks: [
          { id: 'ok', route: 'qwenwork', model: 'flash', task: 'ok' },
          '{not-valid-json',
        ],
      },
    })
    assert(parBad.isError === true && String(parBad.content?.[0]?.text || '').includes('tasks[1]'), 'malformed tasks[1] returned clear indexed error')
    console.log('[OK] 4. deepseek_parallel parameter tolerance & indexed validation errors')
  } finally {
    child.stdin.end()
    child.kill()
    if (stderr && process.env.DEBUG_TEST) console.error('STDERR:', stderr)
  }
}

try {
  setupFixtures()
  testSyncRoutesInsert()
  testPs1BomAndSkill()
  testWorkerJsonOutputParser()
  testContextWindowClamp()
  await runMcpTests()
  console.log('\nALL V1.7 TESTS PASSED!')
} catch (err) {
  console.error('\nV1.7 TEST FAILED:', err.message)
  process.exitCode = 1
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
}
