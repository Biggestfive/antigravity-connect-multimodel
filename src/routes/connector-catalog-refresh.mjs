// Connector live model catalog refresh helpers.
//
// Zero hard dependencies: installed connector packages (`dsh-connect-workbuddy`,
// `dsh-connect-trae`, `dsh-qwenwork-connect/core`) are loaded dynamically at call time.
// Any missing package, missing credential, or upstream error returns
// `{ ok: false, fallback: true, route, error }` so callers can cleanly fall back to
// sync-routes / local channels.json without breaking offline environments.

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readWorkbuddyVaultAccounts } from '../accounts/connector-auth.mjs'

const DEFAULT_QWENWORK_ENDPOINT = 'https://www.qwenwork.cn'

function readJsonSafe(file) {
  try {
    if (!file || !fs.existsSync(file)) return null
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

function isNotExpired(record, nowMs = Date.now()) {
  if (!record || typeof record !== 'object') return false
  const raw = record.expiresAtMs ?? record.expiresAt ?? (record.auth && (record.auth.expiresAtMs ?? record.auth.expiresAt))
  if (raw == null || raw === '') return true
  const num = Number(raw)
  if (!Number.isFinite(num) || num <= 0) return true
  // Seconds vs milliseconds heuristic
  const ms = num < 1e12 ? num * 1000 : num
  return ms > nowMs
}

function writeFileWithOptionalLock(file, text, { routesDir, withRoutesLockSync, writeTextAtomic } = {}) {
  const writer = typeof writeTextAtomic === 'function'
    ? (target, content) => writeTextAtomic(target, content)
    : (target, content) => fs.writeFileSync(target, content, 'utf8')
  if (typeof withRoutesLockSync === 'function' && routesDir) {
    withRoutesLockSync(routesDir, () => writer(file, text))
  } else {
    writer(file, text)
  }
}

function extractEntryIds(seqOrArr) {
  if (!seqOrArr) return new Set()
  const arr = typeof seqOrArr.toJSON === 'function' ? seqOrArr.toJSON() : seqOrArr
  if (!Array.isArray(arr)) return new Set()
  return new Set(
    arr
      .map((item) => (item && typeof item === 'object' ? String(item.id || '') : String(item || '')))
      .filter(Boolean),
  )
}

function diffCatalogIds(beforeIds, newModels) {
  const afterIds = new Set(
    (Array.isArray(newModels) ? newModels : [])
      .map((m) => String((m && m.id) || ''))
      .filter(Boolean),
  )
  const addedModels = [...afterIds].filter((id) => !beforeIds.has(id))
  let removedCount = 0
  for (const id of beforeIds) {
    if (!afterIds.has(id)) removedCount += 1
  }
  return { addedModels, removedCount }
}

/**
 * Dynamically resolve and import a connector package (or subpath like `dsh-qwenwork-connect/core`)
 * from `<pluginRoot>/node_modules`, falling back to Node's bare module specifier.
 */
export async function defaultLoadConnector(pkgSpec, pluginRoot) {
  const raw = String(pkgSpec || '').trim()
  if (!raw) throw new Error('connector package name is required')
  const parts = raw.startsWith('@') ? raw.split('/') : raw.split('/')
  const pkgName = raw.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]
  const subpath = raw.startsWith('@')
    ? (parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.')
    : (parts.length > 1 ? `./${parts.slice(1).join('/')}` : '.')

  const pkgDir = path.join(pluginRoot || process.cwd(), 'node_modules', ...pkgName.split('/'))
  const pkgJsonPath = path.join(pkgDir, 'package.json')
  if (fs.existsSync(pkgJsonPath)) {
    const pkg = readJsonSafe(pkgJsonPath) || {}
    const exp = pkg.exports && pkg.exports[subpath]
    let rel = null
    if (typeof exp === 'string') rel = exp
    else if (exp && typeof exp === 'object') rel = exp.default || exp.import || null
    if (!rel && subpath === '.') rel = pkg.main || null
    if (rel) {
      const entry = path.resolve(pkgDir, rel)
      if (fs.existsSync(entry)) return import(pathToFileURL(entry).href)
    }
  }
  return import(raw)
}

function pickWorkbuddyCredential(dshHome) {
  if (!dshHome) return null
  try {
    const vaultRes = readWorkbuddyVaultAccounts({ dshHome })
    const vaultAccounts = Array.isArray(vaultRes)
      ? vaultRes
      : (vaultRes && Array.isArray(vaultRes.accounts) ? vaultRes.accounts : [])
    if (vaultAccounts.length) {
      const withToken = vaultAccounts.filter((a) => !!(a && (a.accessToken || (a.auth && a.auth.accessToken))))
      const valid = withToken.filter((a) => isNotExpired(a))
      const pool = valid.length ? valid : withToken.filter((a) => !!(a.refreshToken || (a.auth && a.auth.refreshToken)))
      const preferred = pool.find((a) => String(a.region || 'cn').toLowerCase() === 'cn') || pool[0]
      if (preferred) {
        const auth = preferred.auth && typeof preferred.auth === 'object' ? preferred.auth : {}
        return {
          ...auth,
          ...preferred,
          accessToken: preferred.accessToken || auth.accessToken,
          refreshToken: preferred.refreshToken || auth.refreshToken,
          domain: preferred.domain || auth.domain || (String(preferred.region || 'cn').toLowerCase() === 'global' ? 'www.codebuddy.ai' : 'copilot.tencent.com'),
          region: preferred.region || 'cn',
        }
      }
    }
  } catch { /* fall through to pool file */ }

  const pool = readJsonSafe(path.join(dshHome, '.workbuddy-pool.cn.json'))
  const rows = Array.isArray(pool) ? pool : (pool && Array.isArray(pool.accounts) ? pool.accounts : [])
  const match = rows.find((a) => a && (a.accessToken || (a.auth && a.auth.accessToken)) && isNotExpired(a))
  if (!match) return null
  const auth = match.auth && typeof match.auth === 'object' ? match.auth : {}
  return {
    ...auth,
    ...match,
    accessToken: match.accessToken || auth.accessToken,
    refreshToken: match.refreshToken || auth.refreshToken,
    domain: match.domain || auth.domain || 'copilot.tencent.com',
    region: match.region || 'cn',
  }
}

function pickTraeCredential(dshHome) {
  if (!dshHome) return null
  const raw = readJsonSafe(path.join(dshHome, '.trae-auth.cn.json'))
  if (!raw) return null
  const rows = Array.isArray(raw)
    ? raw
    : (Array.isArray(raw.accounts) ? raw.accounts : [raw])
  const match = rows.find((a) => a && (a.accessToken || a.token || (a.auth && a.auth.accessToken)) && isNotExpired(a))
  if (!match) return null
  const auth = match.auth && typeof match.auth === 'object' ? match.auth : {}
  return {
    ...auth,
    ...match,
    accessToken: match.accessToken || match.token || auth.accessToken,
    token: match.token || match.accessToken || auth.accessToken,
  }
}

function pickQwenworkCredential(dshHome, yaml) {
  if (!dshHome) return null
  const credFile = path.join(dshHome, '.credentials.yaml')
  if (yaml && fs.existsSync(credFile)) {
    try {
      const doc = yaml.parse(fs.readFileSync(credFile, 'utf8'))
      const records = doc && doc.records && typeof doc.records === 'object' ? doc.records : {}
      const preferred = records['llm-qwenwork/cn']
        || Object.entries(records).find(([k]) => String(k).toLowerCase().includes('qwenwork'))?.[1]
      const payload = preferred && preferred.payload && typeof preferred.payload === 'object' ? preferred.payload : preferred
      const token = payload && (payload.accessToken || payload.token)
      if (token) {
        return {
          token: String(token),
          endpoint: String(payload.endpoint || payload.baseUrl || payload.apiBaseUrl || DEFAULT_QWENWORK_ENDPOINT),
          siteId: String(payload.siteId || 'cn'),
        }
      }
    } catch { /* fall through to pool file */ }
  }
  const pool = readJsonSafe(path.join(dshHome, '.qwenwork-pool.json'))
  const rows = Array.isArray(pool) ? pool : (pool && Array.isArray(pool.accounts) ? pool.accounts : [])
  const match = rows.find((a) => {
    const p = a && a.payload && typeof a.payload === 'object' ? a.payload : a
    return p && (p.accessToken || p.token) && isNotExpired(p)
  })
  if (!match) return null
  const p = match.payload && typeof match.payload === 'object' ? match.payload : match
  return {
    token: String(p.accessToken || p.token),
    endpoint: String(p.endpoint || p.baseUrl || p.apiBaseUrl || DEFAULT_QWENWORK_ENDPOINT),
    siteId: String(p.siteId || match.siteId || 'cn'),
  }
}

function persistYamlCatalog({ routeFile, yaml, pluginId, findRouteEntryAst, models, routesDir, withRoutesLockSync, writeTextAtomic, backupRoutesFile }) {
  if (!yaml || !routeFile || !findRouteEntryAst || !fs.existsSync(routeFile)) {
    return { addedModels: [], removedCount: 0, persisted: false }
  }
  const doc = yaml.parseDocument(fs.readFileSync(routeFile, 'utf8'))
  const entry = findRouteEntryAst(doc, pluginId)
  if (!entry) return { addedModels: [], removedCount: 0, persisted: false }

  const beforeIds = extractEntryIds(entry.getIn(['config', 'regions', 'cn', 'lastCatalog']))
  const { addedModels, removedCount } = diffCatalogIds(beforeIds, models)
  if (typeof backupRoutesFile === 'function') {
    backupRoutesFile(routeFile, path.basename(routeFile))
  }
  entry.setIn(['config', 'regions', 'cn', 'lastCatalog'], models)
  writeFileWithOptionalLock(routeFile, doc.toString(), { routesDir, withRoutesLockSync, writeTextAtomic })
  return { addedModels, removedCount, persisted: true }
}

/**
 * Refresh WorkBuddy model catalog via `dsh-connect-workbuddy`'s `WorkBuddyUpstreamClient.fetchModels`.
 */
export async function refreshWorkbuddyCatalog(opts = {}) {
  const {
    dshHome,
    routesDir,
    yaml,
    routeFile,
    pluginId = 'dsh-connect-workbuddy',
    findRouteEntryAst,
    withRoutesLockSync,
    writeTextAtomic,
    backupRoutesFile,
    pluginRoot,
    signal,
    loadConnector = defaultLoadConnector,
  } = opts

  const cred = pickWorkbuddyCredential(dshHome)
  if (!cred) {
    return { ok: false, fallback: true, route: 'workbuddy', error: 'no active WorkBuddy credential found' }
  }
  let wb
  try {
    wb = await loadConnector('dsh-connect-workbuddy', pluginRoot)
  } catch (err) {
    return { ok: false, fallback: true, route: 'workbuddy', error: `failed to load dsh-connect-workbuddy: ${err && err.message || err}` }
  }
  if (!wb || typeof wb.WorkBuddyUpstreamClient !== 'function') {
    return { ok: false, fallback: true, route: 'workbuddy', error: 'WorkBuddyUpstreamClient export unavailable' }
  }

  let keepModelIds
  if (yaml && routeFile && findRouteEntryAst && fs.existsSync(routeFile)) {
    try {
      const doc = yaml.parseDocument(fs.readFileSync(routeFile, 'utf8'))
      const entry = findRouteEntryAst(doc, pluginId)
      const enabled = entry && entry.getIn(['config', 'regions', 'cn', 'enabledModelIds'])
      const arr = enabled && typeof enabled.toJSON === 'function' ? enabled.toJSON() : enabled
      if (Array.isArray(arr)) keepModelIds = arr.map((x) => String(x || '')).filter(Boolean)
    } catch { /* optional */ }
  }

  try {
    const client = new wb.WorkBuddyUpstreamClient()
    let activeCred = cred
    if (!isNotExpired(activeCred) && activeCred.refreshToken && typeof client.refreshToken === 'function') {
      try {
        const refreshed = await client.refreshToken(activeCred)
        const nextToken = refreshed && (refreshed.accessToken || (refreshed.credential && refreshed.credential.accessToken))
        if (nextToken) {
          activeCred = { ...activeCred, ...(refreshed.credential || {}), accessToken: nextToken }
        }
      } catch { /* fall back to existing token */ }
    }
    const res = await client.fetchModels(activeCred, signal, keepModelIds)
    const rawModels = Array.isArray(res && res.models) ? res.models : []
    if (!rawModels.length) {
      return { ok: false, fallback: true, route: 'workbuddy', error: 'empty catalog returned by WorkBuddy' }
    }
    const persisted = rawModels.map((m) => (typeof wb.toPersistedWorkBuddyModel === 'function' ? wb.toPersistedWorkBuddyModel(m) : m))
    const diff = persistYamlCatalog({
      routeFile,
      yaml,
      pluginId,
      findRouteEntryAst,
      models: persisted,
      routesDir,
      withRoutesLockSync,
      writeTextAtomic,
      backupRoutesFile,
    })
    return {
      ok: true,
      route: 'workbuddy',
      source: 'connector_live',
      models: persisted,
      addedModels: diff.addedModels,
      addedCount: diff.addedModels.length,
      removedCount: diff.removedCount,
      degraded: (res && res.degraded) || null,
    }
  } catch (err) {
    return { ok: false, fallback: true, route: 'workbuddy', error: String(err && err.message || err) }
  }
}

/**
 * Refresh Trae model catalog via `dsh-connect-trae`'s `TraeSoloRemoteCatalogClient.fetchModels`.
 */
export async function refreshTraeCatalog(opts = {}) {
  const {
    dshHome,
    routesDir,
    yaml,
    routeFile,
    pluginId = 'dsh-connect-trae',
    findRouteEntryAst,
    withRoutesLockSync,
    writeTextAtomic,
    backupRoutesFile,
    pluginRoot,
    signal,
    loadConnector = defaultLoadConnector,
  } = opts

  const cred = pickTraeCredential(dshHome)
  if (!cred) {
    return { ok: false, fallback: true, route: 'trae', error: 'no active Trae credential found' }
  }
  let trae
  try {
    trae = await loadConnector('dsh-connect-trae', pluginRoot)
  } catch (err) {
    return { ok: false, fallback: true, route: 'trae', error: `failed to load dsh-connect-trae: ${err && err.message || err}` }
  }
  if (!trae || typeof trae.TraeSoloRemoteCatalogClient !== 'function') {
    return { ok: false, fallback: true, route: 'trae', error: 'TraeSoloRemoteCatalogClient export unavailable' }
  }

  try {
    const client = new trae.TraeSoloRemoteCatalogClient({ credential: async () => cred })
    const models = await client.fetchModels(signal)
    if (!Array.isArray(models) || !models.length) {
      return { ok: false, fallback: true, route: 'trae', error: 'empty catalog returned by Trae' }
    }
    const diff = persistYamlCatalog({
      routeFile,
      yaml,
      pluginId,
      findRouteEntryAst,
      models,
      routesDir,
      withRoutesLockSync,
      writeTextAtomic,
      backupRoutesFile,
    })
    return {
      ok: true,
      route: 'trae',
      source: 'connector_live',
      models,
      addedModels: diff.addedModels,
      addedCount: diff.addedModels.length,
      removedCount: diff.removedCount,
    }
  } catch (err) {
    return { ok: false, fallback: true, route: 'trae', error: String(err && err.message || err) }
  }
}

/**
 * Refresh QwenWork model catalog via `dsh-qwenwork-connect/core`'s `fetchChatModesV2`.
 * Newly discovered models are appended to `channels.json` as disabled by default.
 */
export async function refreshQwenworkCatalog(opts = {}) {
  const {
    dshHome,
    channelsFile,
    yaml,
    readChannelsDocRaw,
    backupRoutesFile,
    writeChannelsFileAtomic,
    pluginRoot,
    signal,
    fetchImpl,
    loadConnector = defaultLoadConnector,
  } = opts

  const cred = pickQwenworkCredential(dshHome, yaml)
  if (!cred) {
    return { ok: false, fallback: true, route: 'qwenwork', error: 'no active QwenWork credential found' }
  }
  let qw
  try {
    qw = await loadConnector('dsh-qwenwork-connect/core', pluginRoot)
  } catch (err) {
    return { ok: false, fallback: true, route: 'qwenwork', error: `failed to load dsh-qwenwork-connect/core: ${err && err.message || err}` }
  }
  if (!qw || typeof qw.fetchChatModesV2 !== 'function') {
    return { ok: false, fallback: true, route: 'qwenwork', error: 'fetchChatModesV2 export unavailable' }
  }

  try {
    const snapshot = await qw.fetchChatModesV2({
      siteId: cred.siteId || 'cn',
      endpoint: cred.endpoint || DEFAULT_QWENWORK_ENDPOINT,
      token: cred.token,
      fetchImpl: fetchImpl || fetch,
      timeoutMs: 20000,
      signal,
    })
    const rawModels = Array.isArray(snapshot && snapshot.models)
      ? snapshot.models
      : (Array.isArray(snapshot && snapshot.catalog)
          ? snapshot.catalog
          : (Array.isArray(snapshot && snapshot.items) ? snapshot.items : []))
    if (!rawModels.length) {
      return { ok: false, fallback: true, route: 'qwenwork', error: 'empty catalog returned by QwenWork' }
    }

    const doc = typeof readChannelsDocRaw === 'function'
      ? readChannelsDocRaw()
      : (readJsonSafe(channelsFile) || { version: 1, channels: [] })
    const list = doc && Array.isArray(doc.channels) ? doc.channels : []
    const ch = list.find((c) => c && String(c.route || '').trim().toLowerCase() === 'qwenwork')
    if (!ch) {
      return { ok: false, fallback: true, route: 'qwenwork', error: 'qwenwork channel not found in channels.json' }
    }

    const existingModels = Array.isArray(ch.defaultModels) ? ch.defaultModels : []
    const existingIds = new Set(
      existingModels.map((m) => (m && typeof m === 'object' ? String(m.id || '') : String(m || ''))).filter(Boolean),
    )
    const disabledSet = new Set(
      (Array.isArray(ch.disabledModels) ? ch.disabledModels : []).map((x) => String(x || '').trim()).filter(Boolean),
    )
    const mergedModels = [...existingModels]
    const addedModels = []

    for (const raw of rawModels) {
      const id = String((raw && (raw.id || raw.modelId || raw.modeId)) || '').trim()
      if (!id || existingIds.has(id)) continue
      existingIds.add(id)
      addedModels.push(id)
      const entry = {
        id,
        name: String((raw && (raw.name || raw.displayName || raw.label)) || id),
      }
      if (raw && typeof raw.creditMultiplier === 'number') entry.multiplier = raw.creditMultiplier
      else if (raw && typeof raw.multiplier === 'number') entry.multiplier = raw.multiplier
      if (raw && typeof raw.contextWindow === 'number') entry.contextWindow = raw.contextWindow
      mergedModels.push(entry)
      // Newly discovered models start disabled so users opt in explicitly.
      disabledSet.add(id)
    }

    if (addedModels.length > 0 && channelsFile) {
      ch.defaultModels = mergedModels
      ch.disabledModels = [...disabledSet]
      if (typeof backupRoutesFile === 'function' && fs.existsSync(channelsFile)) {
        backupRoutesFile(channelsFile, 'channels.json')
      }
      if (typeof writeChannelsFileAtomic === 'function') {
        writeChannelsFileAtomic(doc)
      } else {
        fs.writeFileSync(channelsFile, JSON.stringify(doc, null, 2) + '\n', 'utf8')
      }
    }

    return {
      ok: true,
      route: 'qwenwork',
      source: 'connector_live',
      models: mergedModels,
      addedModels,
      addedCount: addedModels.length,
      removedCount: 0,
    }
  } catch (err) {
    return { ok: false, fallback: true, route: 'qwenwork', error: String(err && err.message || err) }
  }
}

/**
 * Dispatch live catalog refresh for supported connector routes.
 */
export async function refreshConnectorCatalog(route, opts = {}) {
  const key = String(route || '').trim().toLowerCase()
  if (key === 'workbuddy') return refreshWorkbuddyCatalog(opts)
  if (key === 'trae') return refreshTraeCatalog(opts)
  if (key === 'qwenwork') return refreshQwenworkCatalog(opts)
  return { ok: false, fallback: true, route: key, error: 'connector has no live catalog endpoint' }
}
