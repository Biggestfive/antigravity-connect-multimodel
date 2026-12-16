#!/usr/bin/env node
// ---------------------------------------------------------------------------
// install.mjs — cross-platform one-shot installer for antigravity-connect-multimodel.
//
// Full Node built-ins replacement for scripts/install.ps1 (Windows / macOS /
// Linux), extended with --dry-run and --json:
//
//   [1/4] copy the plugin payload (assets, resources, routes, scripts, skills,
//         src, plugin.json, package.json, server.mjs, README.md, README.en.md,
//         LICENSE) into the target plugin directory, skipping .backups and
//         node_modules at every depth;
//   [2/4] write mcp_config.json (NEON_DSH_ROUTES / NEON_DSH_DATA_DIR, plus
//         NEON_DSH_DESKTOP_HOME / NEON_DSH_ROOT only when those paths exist);
//   [3/4] run `npm install --no-audit --no-fund` inside the target directory;
//   [4/4] unless --skip-sync: run the installed scripts/sync-routes.mjs with
//         --routes-dir <target>/routes --discover (and --desktop-home when it exists).
//
// Usage: node scripts/install.mjs [options]     (see --help)
// Exit codes: 0 = success, 1 = install error, 2 = bad CLI usage.
// ---------------------------------------------------------------------------

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_ROOT = path.resolve(__dirname, '..')
const PLUGIN_NAME = 'antigravity-connect-multimodel'

// Items copied from the repository root into the plugin directory
// (superset of install.ps1: adds `src`, `README.en.md`).
const COPY_ITEMS = [
  'assets', 'resources', 'routes', 'scripts', 'skills', 'src',
  'plugin.json', 'package.json', 'server.mjs',
  'README.md', 'README.en.md', 'LICENSE',
]

// Directory / file names never copied, at any depth.
const SKIP_NAMES = new Set(['.backups', 'node_modules'])

const MAX_WALK_DEPTH = 64

const USAGE = [
  `Usage: node scripts/install.mjs [options]`,
  ``,
  `  --target-dir <path>     Plugin install directory`,
  `                          (default: ~/.gemini/config/plugins/${PLUGIN_NAME})`,
  `  --dsh-root <path>       deepseek-harness checkout -> NEON_DSH_ROOT`,
  `                          (default: $NEON_DSH_ROOT; only used when the path exists)`,
  `  --desktop-home <path>   DSH home -> NEON_DSH_DESKTOP_HOME`,
  `                          (default: $NEON_DSH_DESKTOP_HOME or ~/.dsh;`,
  `                           only used when the path exists)`,
  `  --skip-sync             Skip step [4/4] (connector route sync)`,
  `  --dry-run               Print the copy/config/npm/sync plan; no writes, no commands`,
  `  --json                  Emit a single JSON report on stdout (suppresses logs)`,
  `  --help, -h              Show this help and exit`,
  ``,
  `Exit codes: 0 = success, 1 = install error, 2 = bad CLI usage.`,
].join('\n')

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

const VALUE_KEYS = new Set(['targetdir', 'dshroot', 'desktophome'])
const BOOL_KEYS = new Set(['skipsync', 'dryrun', 'json', 'help', 'h'])
const KEY_FLAG = { targetdir: 'target-dir', dshroot: 'dsh-root', desktophome: 'desktop-home' }

function parseArgs(argv) {
  const opts = {}
  const unknown = []
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (typeof token !== 'string' || !token.startsWith('-')) {
      unknown.push(token)
      continue
    }
    let body = token.replace(/^-+/, '')
    let value = null
    const eq = body.indexOf('=')
    if (eq >= 0) {
      value = body.slice(eq + 1)
      body = body.slice(0, eq)
    } else {
      const colon = body.indexOf(':')
      if (colon > 0) {
        value = body.slice(colon + 1)
        body = body.slice(0, colon)
      }
    }
    const key = body.replace(/[-_]/g, '').toLowerCase()
    if (!key) {
      unknown.push(token)
      continue
    }
    if (BOOL_KEYS.has(key)) {
      opts[key] = true
      continue
    }
    if (VALUE_KEYS.has(key)) {
      if (value === null) {
        const next = argv[i + 1]
        if (typeof next === 'string' && !next.startsWith('--')) {
          value = next
          i += 1
        }
      }
      if (value === null) {
        unknown.push(token) // flag without a value -> treat as usage error
        continue
      }
      opts[key] = value
      continue
    }
    unknown.push(token)
  }
  return { opts, unknown }
}

function expandHome(raw) {
  if (raw === undefined || raw === null) return raw
  const value = String(raw).trim()
  if (!value) return ''
  if (value === '~') return os.homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.resolve(os.homedir(), value.slice(2))
  }
  return path.resolve(value)
}

// ---------------------------------------------------------------------------
// Small fs helpers
// ---------------------------------------------------------------------------

function exists(p) {
  try { fs.statSync(p); return true } catch { return false }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory() } catch { return false }
}

// ---------------------------------------------------------------------------
// State / reporting plumbing
// ---------------------------------------------------------------------------

const jsonMode = () => Boolean(RUNTIME.json)
const dryRun = () => Boolean(RUNTIME.dryRun)

const RUNTIME = {}
const report = {
  ok: true,
  dryRun: false,
  json: false,
  plugin: PLUGIN_NAME,
  pluginVersion: null,
  platform: process.platform,
  node: process.version,
  repoRoot: REPO_ROOT,
  targetDir: null,
  desktopHome: { path: null, exists: false, injected: false },
  dshRoot: { path: null, exists: false, injected: false },
  steps: {
    copy: { ok: false, attempted: false, dirsCreated: 0, filesCopied: 0, missing: [], skippedNames: new Set(), bytes: 0 },
    config: { ok: false, attempted: false, file: null, envKeys: [] },
    npmInstall: { ok: false, attempted: false, skipped: false, reason: null, command: null, exitCode: null },
    routeSync: { ok: false, attempted: false, skipped: false, reason: null, command: null, exitCode: null },
  },
  warnings: [],
  errors: [],
}

function log(msg = '') {
  if (!jsonMode()) process.stdout.write(msg + '\n')
}

function warn(msg) {
  report.warnings.push(msg)
  if (jsonMode()) process.stderr.write('warning: ' + msg + '\n')
  else process.stdout.write('  ! ' + msg + '\n')
}

function fail(msg) {
  report.errors.push(msg)
  report.ok = false
  if (jsonMode()) process.stderr.write('error: ' + msg + '\n')
  else process.stdout.write('  x ' + msg + '\n')
}

function readPluginVersion() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8').replace(/^\uFEFF/, ''))
    return raw && raw.version ? String(raw.version) : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Step 1 — copy plan (collect first, then execute or just report in dry-run)
// ---------------------------------------------------------------------------

function walkItem(srcPath, destPath, depth, actions) {
  let st = null
  try { st = fs.statSync(srcPath) } catch { return false } // missing item -> caller records it
  if (st.isDirectory()) {
    if (depth > MAX_WALK_DEPTH) {
      warn(`copy: maximum depth ${MAX_WALK_DEPTH} reached at ${srcPath}, subtree skipped`)
      return true
    }
    actions.push({ type: 'dir', src: srcPath, dest: destPath })
    let entries = []
    try {
      entries = fs.readdirSync(srcPath, { withFileTypes: true })
    } catch (err) {
      warn(`copy: cannot read directory ${srcPath} (${err.message}), subtree skipped`)
      return true
    }
    for (const ent of entries) {
      if (SKIP_NAMES.has(ent.name)) {
        report.steps.copy.skippedNames.add(ent.name)
        continue
      }
      walkItem(path.join(srcPath, ent.name), path.join(destPath, ent.name), depth + 1, actions)
    }
    return true
  }
  if (st.isFile()) {
    actions.push({ type: 'file', src: srcPath, dest: destPath, size: st.size })
    return true
  }
  warn(`copy: skipping unsupported entry type ${srcPath}`)
  return true
}

function stepCopy(targetDir) {
  const copy = report.steps.copy
  copy.attempted = true
  log(`[1/4] ${dryRun() ? 'Planned copy' : 'Copying'} plugin files to ${targetDir} ...`)

  const actions = []
  for (const item of COPY_ITEMS) {
    const src = path.join(REPO_ROOT, item)
    const dest = path.join(targetDir, item)
    if (!exists(src)) {
      copy.missing.push(item) // like the PowerShell Test-Path guard
      continue
    }
    if (path.resolve(src) === path.resolve(dest)) {
      warn(`copy: "${item}" is already at the target location, skipped`)
      continue
    }
    walkItem(src, dest, 0, actions)
  }
  copy.skippedNames = Array.from(copy.skippedNames).sort()

  for (const action of actions) {
    if (dryRun()) {
      if (action.type === 'dir') copy.dirsCreated += 1
      else { copy.filesCopied += 1; copy.bytes += action.size || 0 }
      continue
    }
    try {
      if (action.type === 'dir') {
        fs.mkdirSync(action.dest, { recursive: true })
        copy.dirsCreated += 1
      } else {
        fs.mkdirSync(path.dirname(action.dest), { recursive: true })
        fs.copyFileSync(action.src, action.dest)
        copy.filesCopied += 1
        copy.bytes += action.size || 0
      }
    } catch (err) {
      fail(`copy: failed to write ${action.dest} (${err.message})`)
      copy.ok = false
      return false
    }
  }
  if (!dryRun()) {
    try { fs.mkdirSync(targetDir, { recursive: true }) } catch (err) {
      fail(`copy: cannot create ${targetDir} (${err.message})`)
      copy.ok = false
      return false
    }
  }
  copy.ok = true
  if (dryRun()) {
    log(`  (dry-run) would create ${copy.dirsCreated} directories and copy ${copy.filesCopied} file(s), ${(copy.bytes / 1024).toFixed(1)} KiB`)
  } else {
    log(`  copied ${copy.filesCopied} file(s) / ${copy.dirsCreated} director(ies)`)
  }
  if (copy.skippedNames.length) log(`  skipped names: ${copy.skippedNames.join(', ')}`)
  if (copy.missing.length) log(`  not present in repo (ignored): ${copy.missing.join(', ')}`)
  return true
}

// ---------------------------------------------------------------------------
// Step 2 — mcp_config.json
// ---------------------------------------------------------------------------

function buildMcpConfig(desktopHomeInjected, dshRootInjected, desktopHome, dshRoot) {
  const mcpEnv = {
    NEON_DSH_ROUTES: '${PLUGIN_ROOT}/routes',
    NEON_DSH_DATA_DIR: '${PLUGIN_DATA}',
  }
  if (desktopHomeInjected) mcpEnv.NEON_DSH_DESKTOP_HOME = desktopHome
  if (dshRootInjected) mcpEnv.NEON_DSH_ROOT = dshRoot
  return {
    mcpServers: {
      multimodel: {
        command: 'node',
        args: ['${PLUGIN_ROOT}/server.mjs'],
        env: mcpEnv,
      },
    },
  }
}

function stepConfig(targetDir, desktopHome, dshRoot) {
  const cfg = report.steps.config
  cfg.attempted = true
  const desktopHomeInjected = Boolean(desktopHome) && report.desktopHome.exists
  const dshRootInjected = Boolean(dshRoot) && report.dshRoot.exists
  const config = buildMcpConfig(desktopHomeInjected, dshRootInjected, desktopHome, dshRoot)
  const file = path.join(targetDir, 'mcp_config.json')
  cfg.file = file
  cfg.envKeys = Object.keys(config.mcpServers.multimodel.env)

  log(`[2/4] ${dryRun() ? 'Planned' : 'Writing'} mcp_config.json (${cfg.envKeys.join(', ')}) ...`)
  if (dryRun()) {
    log('  (dry-run) would write ' + file)
    log('  (dry-run) content:\n' + JSON.stringify(config, null, 2).split('\n').map((l) => '    ' + l).join('\n'))
    cfg.ok = true
    return true
  }
  try {
    fs.mkdirSync(targetDir, { recursive: true })
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', 'utf8') // UTF-8, no BOM
    cfg.ok = true
    return true
  } catch (err) {
    fail(`config: cannot write ${file} (${err.message})`)
    cfg.ok = false
    return false
  }
}

// ---------------------------------------------------------------------------
// Step 3 — npm install
// ---------------------------------------------------------------------------

function stepNpm(targetDir) {
  const npmStep = report.steps.npmInstall
  const cmdText = 'npm install --no-audit --no-fund'
  npmStep.command = cmdText
  log(`[3/4] ${dryRun() ? 'Planned' : 'Installing'} standalone dependencies (@deepseek-ai/dsh, yaml, connectors) ...`)
  if (dryRun()) {
    npmStep.skipped = true
    npmStep.reason = 'dry-run'
    npmStep.attempted = false
    log(`  (dry-run) would run in ${targetDir}: ${cmdText}`)
    return true
  }
  npmStep.attempted = true
  const res = spawnSync('npm', ['install', '--no-audit', '--no-fund'], {
    cwd: targetDir,
    // json mode: keep stdout pure JSON by bouncing child output to stderr (fd 2)
    stdio: jsonMode() ? ['ignore', 2, 2] : 'inherit',
    shell: process.platform === 'win32', // resolves npm.cmd on Windows
    windowsHide: true,
  })
  if (res.error) {
    fail(`npm install could not be started (${res.error.code || res.error.message}). Is npm on PATH?`)
    npmStep.ok = false
    return false
  }
  npmStep.exitCode = res.status
  if (res.status !== 0) {
    fail(`npm install failed with exit code ${res.status}`)
    npmStep.ok = false
    return false
  }
  npmStep.ok = true
  return true
}

// ---------------------------------------------------------------------------
// Step 4 — route sync
// ---------------------------------------------------------------------------

function stepSync(targetDir, desktopHome) {
  const sync = report.steps.routeSync
  const syncScript = path.join(targetDir, 'scripts', 'sync-routes.mjs')
  const args = [syncScript, '--routes-dir', path.join(targetDir, 'routes'), '--discover']
  if (report.desktopHome.exists && desktopHome) args.push('--desktop-home', desktopHome)
  sync.command = [process.execPath, ...args].join(' ')

  if (RUNTIME.skipSync) {
    log('[4/4] Skipped route sync (--skip-sync).')
    sync.skipped = true
    sync.reason = '--skip-sync'
    return true
  }
  log('[4/4] Syncing connector routes (desktop or standalone mode) ...')
  if (dryRun()) {
    sync.skipped = true
    sync.reason = 'dry-run'
    log(`  (dry-run) would run: node scripts/sync-routes.mjs --routes-dir ${path.join(targetDir, 'routes')} --discover${report.desktopHome.exists && desktopHome ? ` --desktop-home ${desktopHome}` : ''}`)
    return true
  }
  if (!exists(syncScript)) {
    warn(`route sync skipped: ${syncScript} not found`)
    sync.skipped = true
    sync.reason = 'sync-routes.mjs missing'
    return true
  }
  sync.attempted = true
  const res = spawnSync(process.execPath, args, {
    cwd: targetDir,
    stdio: jsonMode() ? ['ignore', 2, 2] : 'inherit',
    windowsHide: true,
  })
  if (res.error) {
    fail(`route sync could not be started (${res.error.code || res.error.message})`)
    sync.ok = false
    return false
  }
  sync.exitCode = res.status
  if (res.status !== 0) {
    fail(`route sync failed with exit code ${res.status}`)
    sync.ok = false
    return false
  }
  sync.ok = true
  return true
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

function stepLabel(step, dryRunSkipped) {
  if (RUNTIME.dryRun && dryRunSkipped) return 'planned (dry-run)'
  if (step.skipped) return `skipped${step.reason ? ` (${step.reason})` : ''}`
  if (!step.attempted) return 'not run'
  return step.ok ? 'ok' : `FAILED${step.exitCode !== null && step.exitCode !== undefined ? ` (exit ${step.exitCode})` : ''}`
}

function printSummary() {
  const s = report.steps
  log('')
  log(`=== ${PLUGIN_NAME}${report.pluginVersion ? ' v' + report.pluginVersion : ''} installer summary ===`)
  log(`  mode         : ${report.dryRun ? 'dry-run (nothing written)' : 'install'}`)
  log(`  target dir   : ${report.targetDir}`)
  log(`  copy         : ${stepLabel(s.copy, false)} — ${s.copy.filesCopied} file(s), ${s.copy.dirsCreated} director(ies)`)
  log(`  mcp_config   : ${stepLabel(s.config, false)} — ${s.config.envKeys.join(', ')}`)
  log(`  npm install  : ${stepLabel(s.npmInstall, true)}`)
  log(`  route sync   : ${stepLabel(s.routeSync, true)}`)
  log(`  desktop-home : ${report.desktopHome.path || '(unset)'}${report.desktopHome.injected ? ' [injected]' : ''}`)
  log(`  dsh-root     : ${report.dshRoot.path || '(unset)'}${report.dshRoot.injected ? ' [injected]' : ''}`)
  if (report.warnings.length) log(`  warnings     : ${report.warnings.length} (see --json report)`)
  if (report.errors.length) report.errors.forEach((e) => log(`  ERROR: ${e}`))
  log('')
  if (report.dryRun) {
    log('Dry run complete — nothing was written. Re-run without --dry-run to install.')
  } else if (report.ok) {
    log('Installed! Restart Antigravity or refresh MCP Servers to activate ' + PLUGIN_NAME + '.')
  } else {
    log('Installation finished with errors — see messages above.')
  }
}

function emitReport(code) {
  if (jsonMode()) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  } else {
    printSummary()
  }
  process.exit(code)
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  const { opts, unknown } = parseArgs(process.argv.slice(2))
  if (opts.help || opts.h) {
    process.stdout.write(USAGE + '\n')
    process.exit(0)
  }
  if (unknown.length) {
    process.stderr.write(`install.mjs: unrecognized argument(s): ${unknown.join(' ')}\n\n${USAGE}\n`)
    process.exit(2)
  }

  RUNTIME.json = Boolean(opts.json)
  RUNTIME.dryRun = Boolean(opts.dryrun)
  RUNTIME.skipSync = Boolean(opts.skipsync)

  report.dryRun = RUNTIME.dryRun
  report.json = RUNTIME.json
  report.pluginVersion = readPluginVersion()

  const defaultTarget = path.join(os.homedir(), '.gemini', 'config', 'plugins', PLUGIN_NAME)
  const targetDir = opts.targetdir !== undefined ? expandHome(opts.targetdir) : defaultTarget
  if (!targetDir) {
    process.stderr.write('install.mjs: --target-dir must not be empty\n')
    process.exit(2)
  }
  const dshRoot = opts.dshroot !== undefined ? expandHome(opts.dshroot) : (process.env.NEON_DSH_ROOT || '')
  const desktopHome = opts.desktophome !== undefined ? expandHome(opts.desktophome)
    : (process.env.NEON_DSH_DESKTOP_HOME || path.join(os.homedir(), '.dsh'))

  report.targetDir = targetDir
  report.desktopHome = { path: desktopHome || null, exists: Boolean(desktopHome) && exists(desktopHome) }
  report.dshRoot = { path: dshRoot || null, exists: Boolean(dshRoot) && exists(dshRoot) }
  report.desktopHome.injected = report.desktopHome.exists
  report.dshRoot.injected = report.dshRoot.exists

  log(`Installing ${PLUGIN_NAME}${report.pluginVersion ? ' v' + report.pluginVersion : ''} from ${REPO_ROOT}`)
  log(`  platform     : ${process.platform} (node ${process.version})${RUNTIME.dryRun ? ' [dry-run]' : ''}`)
  log('')

  if (!stepCopy(targetDir)) emitReport(1)
  if (!stepConfig(targetDir, desktopHome, dshRoot)) emitReport(1)
  if (!stepNpm(targetDir)) emitReport(1)
  stepSync(targetDir, desktopHome)

  emitReport(report.ok ? 0 : 1)
}

main()
