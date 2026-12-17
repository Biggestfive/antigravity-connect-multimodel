// Connector version check & update plus route sync - the backend of the
// `deepseek_connectors` and `deepseek_sync_routes` MCP tools.
//
//   compareSemver()   - the ordering used to decide whether npm has something newer;
//   checkConnectors() - installed / latest version per connector package (npm registry);
//   updateConnectors()- npm / pnpm install into the right work dir, then re-sync and re-check;
//   runSyncRoutes()   - runs scripts/sync-routes.{mjs,ps1} against routes/channels.json.
//
// Extracted verbatim from server.mjs (the 'connector version check & update' and 'sync routes'
// sections): behaviour, error messages and returned payloads are unchanged, and the extracted
// body keeps its original indentation. Server-scope config arrives through `deps`:
//   DESKTOP_HOME, DESKTOP_PROFILE_DIR, EFFECTIVE_DSH_HOME, POWER_SHELL, ROUTES_DIR,
//   SYNC_SCRIPT, SYNC_MODE, __dirname, describeRuntime, killProcessTree, listRoutes,
//   loadChannelRegistry, resolveConnectorPkgDir, withTimeout
//
// The runners stay env-selectable (NEON_DSH_SYNC_SCRIPT): an explicit .ps1 keeps the PowerShell
// path, otherwise the bundled cross-platform scripts/sync-routes.mjs wins.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Build the connector updater surface used by deepseek_connectors / deepseek_sync_routes.
 *
 * @param {object} deps server-scope config and helpers (listed above)
 */
export function createConnectorUpdater(deps = {}) {
  const requiredDeps = [
    'DESKTOP_HOME',
    'DESKTOP_PROFILE_DIR',
    'EFFECTIVE_DSH_HOME',
    'POWER_SHELL',
    'ROUTES_DIR',
    'SYNC_SCRIPT',
    'SYNC_MODE',
    '__dirname',
    'describeRuntime',
    'killProcessTree',
    'listRoutes',
    'loadChannelRegistry',
    'resolveConnectorPkgDir',
    'withTimeout',
  ]
  const missing = requiredDeps.filter((key) => deps[key] === undefined)
  if (missing.length) {
    throw new TypeError(`createConnectorUpdater() is missing dependency: ${missing.join(', ')}`)
  }
  const {
    DESKTOP_HOME,
    DESKTOP_PROFILE_DIR,
    EFFECTIVE_DSH_HOME,
    POWER_SHELL,
    ROUTES_DIR,
    SYNC_SCRIPT,
    SYNC_MODE,
    __dirname,
    describeRuntime,
    killProcessTree,
    listRoutes,
    loadChannelRegistry,
    resolveConnectorPkgDir,
    withTimeout,
  } = deps
  // Injectable for offline unit tests; production falls back to the real child_process.spawn.
  // `spawn` is accepted as an alias so older call sites keep working.
  const spawnImpl = deps.spawnImpl || deps.spawn || spawn

  // ---------- connector version check & update ----------

  function compareSemver(a, b) {
    if (!a || !b) return 0
    const pa = String(a).replace(/^v/, '').split('-')[0].split('.').map((x) => parseInt(x, 10) || 0)
    const pb = String(b).replace(/^v/, '').split('-')[0].split('.').map((x) => parseInt(x, 10) || 0)
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const da = pa[i] || 0
      const db = pb[i] || 0
      if (da !== db) return da < db ? -1 : 1
    }
    return a === b ? 0 : (String(a).includes('-') && !String(b).includes('-') ? -1 : 0)
  }

  async function checkConnectors() {
    const { list } = loadChannelRegistry()
    const desktopPresent = fs.existsSync(DESKTOP_PROFILE_DIR)
    const seen = new Set()
    const pkgs = []
    for (const ch of list) {
      if (ch.kind !== 'connector' || !ch.pluginPackage) continue
      if (seen.has(ch.pluginPackage)) continue
      seen.add(ch.pluginPackage)
      pkgs.push({ route: ch.route, displayName: ch.displayName || ch.route, packageName: ch.pluginPackage })
    }
    // A missing package — or a machine without the DSH desktop profile at all — still resolves
    // package name + npm latest, so the panel can offer a one-click install instead of erroring.
    const results = await Promise.all(pkgs.map(async (item) => {
      const dir = resolveConnectorPkgDir(item.packageName)
      let installed = false
      let currentVersion = null
      let location = 'missing'
      const pkgJson = path.join(dir, 'package.json')
      try {
        if (fs.existsSync(pkgJson)) {
          installed = true
          location = dir.startsWith(__dirname) ? 'plugin' : 'desktop'
          // A partially written / corrupt package.json is not fatal for a version check: keep
          // the connector listed as installed without a resolved current version.
          try { currentVersion = JSON.parse(fs.readFileSync(pkgJson, 'utf8')).version || null } catch { /* unreadable package.json: leave currentVersion null */ }
        }
      } catch { /* package dir vanished mid-scan: treat as not installed */ }
      let latestVersion = null
      let checkError = null
      try {
        const reg = await withTimeout(async (signal) => {
          const r = await fetch(`https://registry.npmjs.org/${encodeURIComponent(item.packageName)}/latest`, {
            headers: { Accept: 'application/json' },
            signal,
          })
          if (!r.ok) throw new Error('HTTP ' + r.status)
          return await r.json()
        }, 6000)
        latestVersion = (reg && reg.version) || null
      } catch (err) {
        checkError = String(err && err.message || err)
      }
      const hasUpdate = !!(installed && currentVersion && latestVersion && compareSemver(currentVersion, latestVersion) < 0)
      return {
        ...item,
        installed,
        location,
        needsInstall: !installed,
        currentVersion,
        latestVersion,
        hasUpdate,
        checkError,
        pkgDir: dir,
        installTarget: resolveInstallWorkDir({ location }),
      }
    }))
    return {
      ok: true,
      checkedAt: new Date().toISOString(),
      updatesAvailable: results.filter((r) => r.hasUpdate).length,
      missing: results.filter((r) => r.needsInstall).length,
      desktopPresent,
      standalone: !desktopPresent,
      runtime: describeRuntime(),
      connectors: results,
    }
  }

  // Where a connector should be installed. Standalone machines (no DSH desktop profile) install
  // into the plugin's own node_modules; otherwise the desktop profile is used when it is a real
  // npm project, and the plugin dir remains the last resort.
  function resolveInstallWorkDir(target) {
    const location = (target && target.location) || 'missing'
    if (location === 'plugin') return __dirname
    if (location === 'desktop') return DESKTOP_PROFILE_DIR
    if (fs.existsSync(DESKTOP_PROFILE_DIR) && fs.existsSync(path.join(DESKTOP_PROFILE_DIR, 'package.json'))) {
      return DESKTOP_PROFILE_DIR
    }
    return __dirname
  }

  // One child-process runner shared by package installs and the sync-routes script, so both paths
  // have identical timeout / output-capture / error semantics. `spawnFn` can be injected via deps
  // to simulate an npm ERESOLVE peer conflict without launching a real package manager.
  function runProcess(command, args, { cwd, shell = false, env = process.env, timeoutMs = 30000, commandLine } = {}) {
    return new Promise((resolve) => {
      let child = null
      try {
        child = spawnImpl(command, args, {
          cwd,
          windowsHide: true,
          shell,
          stdio: ['ignore', 'pipe', 'pipe'],
          env,
        })
      } catch (e) {
        resolve({ ok: false, error: String(e), command: commandLine, cwd })
        return
      }
      let out = ''
      let err = ''
      const settle = (extra) => resolve({
        ok: false,
        command: commandLine,
        cwd,
        stdout: out,
        stderr: err,
        stdoutTail: out.slice(-1000),
        stderrTail: err.slice(-1000),
        ...extra,
      })
      const timer = setTimeout(() => {
        killProcessTree(child)
        settle({ ok: false, error: `timed out (${Math.round(timeoutMs / 1000)}s)`, exitCode: null, timedOut: true })
      }, timeoutMs)
      child.stdout.on('data', (d) => { out += d.toString('utf8') })
      child.stderr.on('data', (d) => { err += d.toString('utf8') })
      child.on('error', (e) => {
        clearTimeout(timer)
        settle({ error: String(e) })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({
          ok: code === 0,
          exitCode: code,
          command: commandLine,
          cwd,
          stdout: out,
          stderr: err,
          stdoutTail: out.slice(-1000),
          stderrTail: err.slice(-1000),
        })
      })
    })
  }

  // Shared package-manager runner used for both the initial install and the --force retry, so
  // spawn is wired up in exactly one place.
  function runPkgCommand({ pkgMgr, pkgArgs, workDir, timeoutMs }) {
    return runProcess(pkgMgr, pkgArgs, {
      cwd: workDir,
      shell: process.platform === 'win32',
      timeoutMs,
      commandLine: `${pkgMgr} ${pkgArgs.join(' ')}`,
    })
  }

  // Classify a failed install. Both checks look at the captured stdout/stderr (plus the spawn
  // error) so they work with real npm/pnpm output as well as injected test doubles.
  function installOutput(res) {
    return `${(res && res.stderrTail) || ''}\n${(res && res.stdoutTail) || ''}\n${(res && res.error) || ''}`
  }

  function isFileLockError(res) {
    return /EBUSY|EPERM|ELIFECYCLE|locked|os error 32|另一个程序正在使用此文件|being used by another process/i.test(installOutput(res))
  }

  function isEresolveError(res) {
    return !!(res && !res.ok)
      && /ERESOLVE|could not resolve dependency|conflicting peer dependency/i.test(installOutput(res))
  }

  // Initial install + one npm ERESOLVE -> --force retry, shared by the desktop-profile install
  // and the plugin-dir fallback. pnpm has no ERESOLVE, so only the npm path gets the fallback.
  // Never use --legacy-peer-deps: that would silently skip the peers required by
  // @deepseek-ai/dsh-app-boot.
  async function installIntoDir({ workDir, specs, usePnpm, timeoutMs }) {
    const pkgMgr = usePnpm ? 'pnpm' : 'npm'
    const baseArgs = usePnpm
      ? ['add', '--reporter=append-only', ...specs]
      : ['install', '--no-audit', '--no-fund', ...specs]
    const runInstall = (pkgArgs) => runPkgCommand({ pkgMgr, pkgArgs, workDir, timeoutMs })
    const cmdLineFor = (args) => `${pkgMgr} ${args.join(' ')}`

    let res = await runInstall(baseArgs)
    const initialExitCode = res.exitCode
    if (!usePnpm && isEresolveError(res)) {
      const forcedArgs = [...baseArgs, '--force']
      res = await runInstall(forcedArgs)
      res.usedForceFallback = true
      res.initialExitCode = initialExitCode
      res.originalCommand = cmdLineFor(baseArgs)
      res.fallbackReason = 'initial npm install hit an ERESOLVE peer dependency conflict'
    }
    return res
  }

  async function updateConnectors({ packages } = {}) {
    const status = await checkConnectors()
    let targets = Array.isArray(packages) && packages.length
      ? status.connectors.filter((c) => packages.includes(c.packageName) || packages.includes(c.route))
      : status.connectors.filter((c) => c.hasUpdate)

    if (!targets.length) {
      const missing = status.connectors.filter((c) => c.needsInstall).map((c) => c.packageName)
      return {
        ok: true,
        updated: [],
        message: missing.length
          ? `已安装的连接器均为最新版本；尚未安装：${missing.join(', ')}（传 packages 可一键安装）`
          : '所有连接器均已是最新版本',
        status,
      }
    }

    const byDir = new Map()
    for (const t of targets) {
      const workDir = resolveInstallWorkDir(t)
      if (!byDir.has(workDir)) byDir.set(workDir, [])
      byDir.get(workDir).push({ packageName: t.packageName, latestVersion: t.latestVersion || null })
    }

    const logs = []
    let pluginFallbackUsed = false
    for (const [workDir, items] of byDir.entries()) {
      const usePnpm = workDir === DESKTOP_PROFILE_DIR && fs.existsSync(path.join(workDir, 'pnpm-lock.yaml'))
      // 有精确最新版本时直接钉版本号，绕开 pnpm minimumReleaseAge 对 @latest 的静默拦截
      const specs = items.map((item) => item.latestVersion ? `${item.packageName}@${item.latestVersion}` : `${item.packageName}@latest`)
      const timeoutMs = usePnpm ? 180000 : 120000
      // Run npm/pnpm directly inside the target dir — no powershell.exe wrapper — so this works
      // on Windows/macOS/Linux. `shell` is only needed on Windows to resolve the npm.cmd shim.
      let res = await installIntoDir({ workDir, specs, usePnpm, timeoutMs })

      // A running DSH desktop client may hold locks on its own profile directory. In that case
      // install the very same specs into the plugin's node_modules instead: server.mjs and
      // dsh-worker.mjs resolve __dirname/node_modules first, so the update takes effect without
      // ever closing the desktop app.
      if (!res.ok && workDir !== __dirname && isFileLockError(res)) {
        const fallback = await installIntoDir({ workDir: __dirname, specs, usePnpm: false, timeoutMs: 120000 })
        if (fallback.ok) {
          fallback.usedPluginFallback = true
          fallback.fallbackWorkDir = __dirname
          fallback.initialWorkDir = workDir
          logs.push(fallback)
          pluginFallbackUsed = true
          continue
        }
        res = fallback
      }

      logs.push(res)
      if (!res.ok) {
        const detail = res.stderrTail || res.error || 'exit ' + res.exitCode
        const lockedHint = isFileLockError(res)
          ? '（可能被正在运行的 DSH 桌面端占用文件，请先关闭 DSH 桌面端后重试）'
          : ''
        return { ok: false, error: `更新失败 (${res.command || `${usePnpm ? 'pnpm' : 'npm'} install`}): ${detail}${lockedHint}`, logs }
      }
    }

    const sync = await runSyncRoutes({ dryRun: false, discover: true })
    const nextStatus = await checkConnectors()
    return {
      ok: true,
      updated: targets.map((t) => t.packageName),
      logs,
      syncOk: !!(sync && sync.ok),
      routes: listRoutes(),
      status: nextStatus,
      ...(pluginFallbackUsed ? {
        pluginFallbackUsed: true,
        note: '桌面端目录被占用，已自动更新到插件独立目录并优先加载，无需关闭 DSH 桌面端',
      } : {}),
    }
  }

  // ---------- sync routes ----------

  function runSyncRoutes({ dryRun, discover = true } = {}) {
    return (async () => {
      if (!fs.existsSync(SYNC_SCRIPT)) {
        return { ok: false, error: `sync script not found: ${SYNC_SCRIPT}` }
      }
      // SYNC_MODE === 'node' uses the bundled cross-platform sync-routes.mjs runner on process.execPath;
      // an explicit NEON_DSH_SYNC_SCRIPT=*.ps1 keeps the PowerShell path.
      const usesNode = SYNC_MODE === 'node'
      const args = usesNode
        ? [SYNC_SCRIPT, '--desktop-home', DESKTOP_HOME, '--routes-dir', ROUTES_DIR]
        : ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SYNC_SCRIPT, '-DesktopHome', DESKTOP_HOME, '-RoutesDir', ROUTES_DIR]
      if (usesNode) {
        if (discover) args.push('--discover')
        if (dryRun) args.push('--dry-run')
      } else {
        if (discover) args.push('-Discover')
        if (dryRun) args.push('-DryRun')
      }
      const res = await runProcess(usesNode ? process.execPath : POWER_SHELL, args, {
        shell: false,
        timeoutMs: 30000,
        commandLine: `${usesNode ? process.execPath : POWER_SHELL} ${args.join(' ')}`,
        env: {
          ...process.env,
          NEON_DSH_DESKTOP_HOME: DESKTOP_HOME,
          NEON_DSH_ROUTES: ROUTES_DIR,
          NEON_DSH_DSH_HOME: EFFECTIVE_DSH_HOME,
          NEON_DSH_SYNC_DISCOVER: discover ? '1' : '0',
          NEON_DSH_SYNC_DRY_RUN: dryRun ? '1' : '0',
        },
      })
      const trimmed = res.stdout.trim()
      let parsed = null
      if (trimmed) {
        try { parsed = JSON.parse(trimmed) } catch {
          const idx = trimmed.indexOf('{')
          if (idx >= 0) { try { parsed = JSON.parse(trimmed.slice(idx)) } catch { /* trailing log noise after JSON: keep parsed null */ } }
        }
      }
      if (parsed && typeof parsed === 'object') {
        return { ...parsed, exitCode: res.exitCode, updatedRoutes: listRoutes() }
      }
      return { ok: false, exitCode: res.exitCode, error: res.stderr.trim() || trimmed || res.error || 'sync-routes failed' }
    })()
  }

  return {
    compareSemver,
    checkConnectors,
    updateConnectors,
    runSyncRoutes,
  }
}
