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
          try { currentVersion = JSON.parse(fs.readFileSync(pkgJson, 'utf8')).version || null } catch {}
        }
      } catch {}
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
    for (const [workDir, items] of byDir.entries()) {
      const usePnpm = workDir === DESKTOP_PROFILE_DIR && fs.existsSync(path.join(workDir, 'pnpm-lock.yaml'))
      // 有精确最新版本时直接钉版本号，绕开 pnpm minimumReleaseAge 对 @latest 的静默拦截
      const specs = items.map((item) => item.latestVersion ? `${item.packageName}@${item.latestVersion}` : `${item.packageName}@latest`)
      const pkgMgr = usePnpm ? 'pnpm' : 'npm'
      const pkgArgs = usePnpm
        ? ['add', '--reporter=append-only', ...specs]
        : ['install', '--no-audit', '--no-fund', ...specs]
      const cmdLine = `${pkgMgr} ${pkgArgs.join(' ')}`
      const timeoutMs = usePnpm ? 180000 : 120000
      const res = await new Promise((resolve) => {
        // Run npm/pnpm directly inside the target dir — no powershell.exe wrapper — so this works
        // on Windows/macOS/Linux. `shell` is only needed on Windows to resolve the npm.cmd shim.
        let child = null
        try {
          child = spawn(pkgMgr, pkgArgs, {
            cwd: workDir,
            windowsHide: true,
            shell: process.platform === 'win32',
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env },
          })
        } catch (e) {
          resolve({ ok: false, error: String(e), command: cmdLine, workDir })
          return
        }
        let out = ''
        let err = ''
        const timer = setTimeout(() => { killProcessTree(child); resolve({ ok: false, error: `update timed out (${Math.round(timeoutMs / 1000)}s)` }) }, timeoutMs)
        child.stdout.on('data', (d) => { out += d.toString('utf8') })
        child.stderr.on('data', (d) => { err += d.toString('utf8') })
        child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: String(e) }) })
        child.on('close', (code) => {
          clearTimeout(timer)
          resolve({ ok: code === 0, exitCode: code, command: cmdLine, workDir, stdoutTail: out.slice(-1000), stderrTail: err.slice(-1000) })
        })
      })
      logs.push(res)
      if (!res.ok) {
        const detail = res.stderrTail || res.error || 'exit ' + res.exitCode
        const lockedHint = /EBUSY|EPERM|ELIFECYCLE|locked|os error 32|另一个程序正在使用此文件|being used by another process/i.test(`${res.stderrTail || ''}\n${res.stdoutTail || ''}`)
          ? '（可能被正在运行的 DSH 桌面端占用文件，请先关闭 DSH 桌面端后重试）'
          : ''
        return { ok: false, error: `更新失败 (${cmdLine}): ${detail}${lockedHint}`, logs }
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
    }
  }

  // ---------- sync routes ----------

  function runSyncRoutes({ dryRun, discover = true } = {}) {
    return new Promise((resolve) => {
      if (!fs.existsSync(SYNC_SCRIPT)) {
        resolve({ ok: false, error: `sync script not found: ${SYNC_SCRIPT}` })
        return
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
      const child = spawn(usesNode ? process.execPath : POWER_SHELL, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          NEON_DSH_DESKTOP_HOME: DESKTOP_HOME,
          NEON_DSH_ROUTES: ROUTES_DIR,
          NEON_DSH_DSH_HOME: EFFECTIVE_DSH_HOME,
          NEON_DSH_SYNC_DISCOVER: discover ? '1' : '0',
          NEON_DSH_SYNC_DRY_RUN: dryRun ? '1' : '0',
        },
      })
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => { killProcessTree(child) }, 30000)
      child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
      child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
      child.on('error', (err) => {
        clearTimeout(timer)
        resolve({ ok: false, error: String(err) })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        const trimmed = stdout.trim()
        let parsed = null
        if (trimmed) {
          try { parsed = JSON.parse(trimmed) } catch {
            const idx = trimmed.indexOf('{')
            if (idx >= 0) { try { parsed = JSON.parse(trimmed.slice(idx)) } catch {} }
          }
        }
        if (parsed && typeof parsed === 'object') {
          resolve({ ...parsed, exitCode: code, updatedRoutes: listRoutes() })
        } else {
          resolve({ ok: false, exitCode: code, error: stderr.trim() || trimmed || 'sync-routes failed' })
        }
      })
    })
  }

  return {
    compareSemver,
    checkConnectors,
    updateConnectors,
    runSyncRoutes,
  }
}
