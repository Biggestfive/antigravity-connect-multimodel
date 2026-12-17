// Route model manager - the backend of the `deepseek_manage_models` MCP tool.
//
// Two channel families are managed here, and they persist differently:
//   * channels.json channels that declare a `defaultModels` catalog
//       -> `disabledModels` + per-model `modelSettings`
//   * route yml channels (`routes/<route>.yml`)
//       -> region.enabledModelIds + region.contextBudgets / thinkingEfforts
// Both paths back up what they overwrite (last 10 backups kept) and return the refreshed
// catalog so the panel never has to re-read the files.
//
// Extracted verbatim from server.mjs (the `manage route enabled models` section): behaviour,
// error messages and returned payloads are unchanged. Server-scope helpers arrive through
// `deps` instead of being closed over:
//   ROUTES_DIR, CHANNELS_FILE, CUSTOM_API_KIND
//   loadChannelRegistry, loadYaml, listRoutes, computeContextOptions,
//   findRouteEntryPlain, findRouteEntryAst,
//   isDefaultModelsChannel, disabledModelSet, defaultModelEntries, supportsModelManagerFor,
//   normalizeStoredModelSettings, normalizeIncomingModelSettings,
//   sanitizeCustomModelSettings, writeCustomRouteFile
//
// `writeCustomRouteFile` / `sanitizeCustomModelSettings` are called at run time only, so they
// may be declared after the factory call in server.mjs (function declarations hoist).

import fs from 'node:fs'
import path from 'node:path'

import { normalizeCustomApi } from '../custom-api/scanner.mjs'
import {
  withRoutesLock,
  writeTextAtomic,
} from './route-store.mjs'

// withFileLock is async, but this manager's public write APIs are synchronous (server.mjs,
// tool-router.mjs and provider-store.mjs call them without awaiting). Serialize writes in a
// FIFO: each write runs synchronously inside the lock callback; concurrent callers queue their
// write thunks behind it and the queue drains in later microtasks. This preserves the sync
// return contract while still guaranteeing the lock is held for every write and release.
const writeQueue = []
let queueDraining = false

function drainWriteQueue() {
  if (queueDraining || writeQueue.length === 0) return
  queueDraining = true
  const job = writeQueue.shift()
  withRoutesLock(job.routesDir, job.fn, job.options)
    .catch((err) => { if (typeof job.onError === 'function') job.onError(err) })
    .finally(() => {
      queueDraining = false
      drainWriteQueue()
    })
}

function queueWrite(routesDir, fn, options) {
  writeQueue.push({ routesDir, fn, options })
  drainWriteQueue()
}

/**
 * Build the route model manager surface. `deps` carries the server-scope config and helpers
 * this block used to close over.
 */
export function createRouteModelManager(deps = {}) {
  const requiredDeps = [
    'ROUTES_DIR',
    'CHANNELS_FILE',
    'CUSTOM_API_KIND',
    'loadChannelRegistry',
    'loadYaml',
    'listRoutes',
    'computeContextOptions',
    'findRouteEntryPlain',
    'findRouteEntryAst',
    'isDefaultModelsChannel',
    'disabledModelSet',
    'defaultModelEntries',
    'supportsModelManagerFor',
    'normalizeStoredModelSettings',
    'normalizeIncomingModelSettings',
    'sanitizeCustomModelSettings',
    'writeCustomRouteFile',
  ]
  const missing = requiredDeps.filter((key) => deps[key] === undefined)
  if (missing.length) {
    throw new TypeError(`createRouteModelManager() is missing dependency: ${missing.join(', ')}`)
  }
  const {
    ROUTES_DIR,
    CHANNELS_FILE,
    CUSTOM_API_KIND,
    loadChannelRegistry,
    loadYaml,
    listRoutes,
    computeContextOptions,
    findRouteEntryPlain,
    findRouteEntryAst,
    isDefaultModelsChannel,
    disabledModelSet,
    defaultModelEntries,
    supportsModelManagerFor,
    normalizeStoredModelSettings,
    normalizeIncomingModelSettings,
    sanitizeCustomModelSettings,
    writeCustomRouteFile,
  } = deps
  function resolveConnectorMeta(route) {
    const { byRoute } = loadChannelRegistry()
    const key = String(route || '').trim().toLowerCase()
    const meta = byRoute.get(key)
    return { key, meta, pluginId: (meta && meta.pluginId) || `dsh-connect-${key}` }
  }

  function readChannelsDocRaw() {
    if (!fs.existsSync(CHANNELS_FILE)) return { version: 1, channels: [] }
    const raw = fs.readFileSync(CHANNELS_FILE, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(raw)
  }

  function backupRoutesFile(file, baseName) {
    try {
      const backupDir = path.join(ROUTES_DIR, '.backups')
      fs.mkdirSync(backupDir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
      const target = path.join(backupDir, `${baseName}.${stamp}.bak`)
      fs.copyFileSync(file, target)
      const baks = fs.readdirSync(backupDir)
        .filter((f) => f.startsWith(`${baseName}.`) && f.endsWith('.bak'))
        .sort()
        .reverse()
      for (const old of baks.slice(10)) {
        try { fs.unlinkSync(path.join(backupDir, old)) } catch { /* best effort */ }
      }
      return target
    } catch { return null } // backups are best effort
  }

  function writeChannelsFileAtomic(doc) {
    const text = JSON.stringify(doc, null, 2) + '\n'
    queueWrite(ROUTES_DIR, () => writeTextAtomic(CHANNELS_FILE, text))
    return text
  }

  function getDefaultModelsCatalog(key, meta) {
    const disabled = disabledModelSet(meta)
    const customApi = !!meta && meta.kind === CUSTOM_API_KIND
    const models = defaultModelEntries(meta).map((m) => {
      // custom-api: the effective window may come from modelSettings, so the selectable
      // context tiers are recomputed from it instead of the scanned default.
      const effectiveWindow = typeof m.currentBudget === 'number' ? m.currentBudget : m.contextWindow
      return {
        ...m,
        ...(customApi ? { contextOptions: computeContextOptions('custom', effectiveWindow, m.maxContextWindow) } : {}),
        enabled: !disabled.has(m.id),
      }
    })
    return {
      ok: true,
      route: key,
      source: 'channels.json',
      manager: 'defaultModels',
      ...(customApi ? { kind: CUSTOM_API_KIND, api: normalizeCustomApi(meta.api), baseURL: meta.baseURL || null } : {}),
      region: null,
      enabledModelIds: models.filter((m) => m.enabled).map((m) => m.id),
      disabledModelIds: models.filter((m) => !m.enabled).map((m) => m.id),
      modelSettings: normalizeStoredModelSettings(meta && meta.modelSettings),
      totalCatalog: models.length,
      models,
    }
  }

  // Merge incoming per-model overrides into a channels.json channel's `modelSettings` map.
  // Returns the effective map that was applied (or null when nothing was supplied).
  function mergeChannelModelSettings(channel, incoming, known) {
    if (!incoming) return null
    const current = normalizeStoredModelSettings(channel.modelSettings)
    const applied = {}
    for (const [id, entry] of Object.entries(incoming)) {
      if (known && known.size && !known.has(id)) continue
      const merged = { ...(current[id] || {}) }
      if (Object.prototype.hasOwnProperty.call(entry, 'contextWindow')) {
        if (typeof entry.contextWindow === 'number') merged.contextWindow = entry.contextWindow
        else delete merged.contextWindow
      }
      if (Object.prototype.hasOwnProperty.call(entry, 'thinkingEffort')) {
        if (entry.thinkingEffort) merged.thinkingEffort = entry.thinkingEffort
        else delete merged.thinkingEffort
      }
      if (Object.keys(merged).length) current[id] = merged
      else delete current[id]
      applied[id] = { ...merged }
    }
    if (Object.keys(current).length) channel.modelSettings = current
    else delete channel.modelSettings
    return applied
  }

  // qwenwork keeps a single generation.contextWindowTier in its route yml (per-dispatch budget
  // overlay target). Mirror the chosen model's context window there so the saved setting survives.
  function syncQwenworkGenerationTier(route, channel) {
    try {
      const settings = normalizeStoredModelSettings(channel && channel.modelSettings)
      let target = typeof (channel && channel.defaultModel) === 'string' && settings[channel.defaultModel]
        ? settings[channel.defaultModel]
        : null
      if (!target) {
        const withBudget = Object.values(settings).filter((s) => typeof s.contextWindow === 'number')
        if (withBudget.length === 1) target = withBudget[0]
      }
      if (!target || typeof target.contextWindow !== 'number') return false
      const yaml = loadYaml()
      if (!yaml) return false
      const file = path.join(ROUTES_DIR, `${route}.yml`)
      if (!fs.existsSync(file)) return false
      const doc = yaml.parseDocument(fs.readFileSync(file, 'utf8'))
      const pluginId = (channel && channel.pluginId) || `dsh-connect-${route}`
      const entry = findRouteEntryAst(doc, pluginId)
      if (!entry) return false
      entry.setIn(['config', 'generation', 'contextWindowTier'], target.contextWindow)
      queueWrite(ROUTES_DIR, () => writeTextAtomic(file, doc.toString()))
      return true
    } catch { return false }
  }

  // channels.json defaultModels channels: enable/disable is persisted as `disabledModels`, per-model
  // context/effort overrides as `modelSettings` ({ [modelId]: { contextWindow?, thinkingEffort? } }).
  function setDefaultModelsEnabled(route, enabledModelIds, modelSettings) {
    const { key, meta } = resolveConnectorMeta(route)
    if (!isDefaultModelsChannel(meta)) {
      throw new Error(`route '${key}' has no defaultModels in channels.json`)
    }
    const requested = normalizeEnabledModelIds(enabledModelIds)
    const incoming = normalizeIncomingModelSettings(modelSettings)
    if (!requested.length && !incoming) {
      throw new Error('enabledModelIds must be a non-empty array of model IDs')
    }
    const entries = defaultModelEntries(meta)
    const known = new Set(entries.map((m) => m.id))
    const cleanIds = requested.filter((id) => known.has(id))
    const ignoredModelIds = requested.filter((id) => !known.has(id))
    if (requested.length && !cleanIds.length) {
      throw new Error(`enabledModelIds does not match any known model of route '${key}' (known: ${[...known].join(', ')})`)
    }

    if (!fs.existsSync(CHANNELS_FILE)) throw new Error(`channels.json not found: ${CHANNELS_FILE}`)
    const doc = readChannelsDocRaw()
    const list = doc && Array.isArray(doc.channels) ? doc.channels : null
    if (!list) throw new Error('channels.json has no channels array')
    const channel = list.find((c) => c && String(c.route || '').trim().toLowerCase() === key)
    if (!channel) throw new Error(`route '${key}' not registered in channels.json`)

    const keep = new Set(cleanIds)
    const disabledModels = entries.filter((m) => !keep.has(m.id)).map((m) => m.id)
    // No enabledModelIds supplied => keep the currently persisted enabled/disabled split untouched.
    const nextDisabled = cleanIds.length
      ? disabledModels
      : (Array.isArray(channel.disabledModels) ? channel.disabledModels.map((x) => String(x || '').trim()).filter(Boolean) : [])

    const appliedSettings = mergeChannelModelSettings(channel, incoming, known)
    if (cleanIds.length || Array.isArray(channel.disabledModels)) channel.disabledModels = nextDisabled
    if (incoming && key === 'qwenwork') syncQwenworkGenerationTier(key, channel)
    if (String(channel.kind || '') === CUSTOM_API_KIND) sanitizeCustomModelSettings(channel)
    if (String(channel.kind || '') === CUSTOM_API_KIND && entries.length && nextDisabled.length >= entries.length) {
      throw new Error('至少要启用 1 个模型，否则该通道无法派单')
    }
    const backup = backupRoutesFile(CHANNELS_FILE, 'channels.json')
    writeChannelsFileAtomic(doc)

    // custom-api: routes/<route>.yml is generated from channels.json, so any enabled-model /
    // modelSettings change has to be mirrored into the pi-ai provider block right away —
    // otherwise DSH keeps offering a model the user just disabled.
    const routeFile = String(channel.kind || '') === CUSTOM_API_KIND ? writeCustomRouteFile(channel) : null

    const next = resolveConnectorMeta(key)
    return {
      ok: true,
      route: key,
      source: 'channels.json',
      manager: 'defaultModels',
      enabledModelIds: entries.filter((m) => !nextDisabled.includes(m.id)).map((m) => m.id),
      disabledModelIds: nextDisabled,
      ignoredModelIds,
      ...(appliedSettings ? { modelSettings: appliedSettings } : {}),
      backup,
      ...(routeFile ? { routeFile } : {}),
      routes: listRoutes(),
      catalog: getDefaultModelsCatalog(key, next.meta),
    }
  }

  function getRouteCatalog(route) {
    const { key, meta, pluginId } = resolveConnectorMeta(route)
    if (meta && !supportsModelManagerFor(meta)) {
      throw new Error(`Model catalog management is not supported for route '${key}'`)
    }
    if (isDefaultModelsChannel(meta)) return getDefaultModelsCatalog(key, meta)
    const yaml = loadYaml()
    if (!yaml) throw new Error('yaml package not found')
    const file = path.join(ROUTES_DIR, `${key}.yml`)
    if (!fs.existsSync(file)) throw new Error(`route file not found: ${file}`)
    const doc = yaml.parse(fs.readFileSync(file, 'utf8'))
    const entry = findRouteEntryPlain(doc, pluginId)
    const regions = (entry && entry.config && entry.config.regions) || {}
    const regionName = regions.cn ? 'cn' : Object.keys(regions)[0]
    const region = regionName ? regions[regionName] : null
    if (!region) throw new Error(`region not found in ${key}.yml`)
    const enabledSet = new Set(Array.isArray(region.enabledModelIds) ? region.enabledModelIds : [])
    const catalogList = Array.isArray(region.lastCatalog) ? region.lastCatalog : []
    const budgets = region.contextBudgets && typeof region.contextBudgets === 'object' ? region.contextBudgets : {}
    const efforts = (region.thinkingEfforts && typeof region.thinkingEfforts === 'object' ? region.thinkingEfforts : null)
      || (region.defaultThinkingEfforts && typeof region.defaultThinkingEfforts === 'object' ? region.defaultThinkingEfforts : {})
    const seen = new Set()
    const models = catalogList.map((m) => {
      seen.add(m.id)
      const reasoning = m.reasoning || {}
      const supported = Array.isArray(reasoning.supportedEfforts)
        ? reasoning.supportedEfforts
        : Array.isArray(reasoning.supported) ? reasoning.supported : []
      const multiplier = typeof m.creditMultiplier === 'number' ? m.creditMultiplier : null
      const native = typeof m.contextWindow === 'number' ? m.contextWindow : null
      const max = typeof m.maxContextWindow === 'number' ? m.maxContextWindow : null
      return {
        id: m.id,
        name: m.name || m.id,
        enabled: enabledSet.has(m.id),
        multiplier,
        free: multiplier === 0,
        contextWindow: native,
        maxContextWindow: max,
        contextOptions: computeContextOptions(key, native, max),
        currentBudget: typeof budgets[m.id] === 'number' ? budgets[m.id] : null,
        supportedEfforts: supported,
        defaultEffort: reasoning.defaultEffort || null,
        currentEffort: typeof efforts[m.id] === 'string' ? efforts[m.id] : null,
      }
    })
    // Include any enabled IDs not present in lastCatalog
    for (const id of enabledSet) {
      if (!seen.has(id)) {
        models.unshift({
          id,
          name: id,
          enabled: true,
          multiplier: null,
          free: false,
          contextWindow: null,
          maxContextWindow: null,
          contextOptions: [],
          currentBudget: typeof budgets[id] === 'number' ? budgets[id] : null,
          supportedEfforts: [],
          defaultEffort: null,
          currentEffort: typeof efforts[id] === 'string' ? efforts[id] : null,
        })
      }
    }
    return {
      ok: true,
      route,
      region: regionName,
      manager: 'enabledModelIds',
      enabledModelIds: [...enabledSet],
      totalCatalog: models.length,
      models,
    }
  }

  function normalizeEnabledModelIds(raw) {
    if (!Array.isArray(raw)) return []
    return [...new Set(raw.map((x) => String(x || '').trim()).filter(Boolean))]
  }

  // Write per-model context/effort overrides into a route yml's region node.
  // `contextWindow: null` / `thinkingEffort: ''` remove the corresponding key.
  function applyYmlModelSettings(doc, region, settings) {
    if (!settings) return null
    const ensureMap = (parent, key) => {
      const existing = parent.get(key, true)
      if (existing && typeof existing.set === 'function') return existing
      const node = doc.createNode({})
      node.flow = false
      parent.set(key, node)
      return node
    }
    const applied = {}
    for (const [id, entry] of Object.entries(settings)) {
      const effective = {}
      if (Object.prototype.hasOwnProperty.call(entry, 'contextWindow')) {
        if (typeof entry.contextWindow === 'number') {
          ensureMap(region, 'contextBudgets').set(id, doc.createNode(entry.contextWindow))
          effective.contextWindow = entry.contextWindow
        } else {
          const node = region.get('contextBudgets', true)
          if (node && typeof node.delete === 'function') node.delete(id)
          effective.contextWindow = null
        }
      }
      if (Object.prototype.hasOwnProperty.call(entry, 'thinkingEffort')) {
        if (entry.thinkingEffort) {
          ensureMap(region, 'thinkingEfforts').set(id, doc.createNode(entry.thinkingEffort))
          effective.thinkingEffort = entry.thinkingEffort
        } else {
          for (const k of ['thinkingEfforts', 'defaultThinkingEfforts']) {
            const node = region.get(k, true)
            if (node && typeof node.delete === 'function') node.delete(id)
          }
          effective.thinkingEffort = null
        }
      }
      applied[id] = effective
    }
    return applied
  }

  // Persist the enabled-model list and (optionally) per-model settings
  // (`{ [modelId]: { contextWindow?, thinkingEffort? } }`). Passing only modelSettings is allowed:
  // the enabled list is then left untouched.
  function setRouteEnabledModels(route, enabledModelIds, modelSettings) {
    const { key, meta, pluginId } = resolveConnectorMeta(route)
    if (meta && !supportsModelManagerFor(meta)) {
      throw new Error(`Model catalog management is not supported for route '${key}'`)
    }
    const settings = normalizeIncomingModelSettings(modelSettings)
    if (isDefaultModelsChannel(meta)) return setDefaultModelsEnabled(key, enabledModelIds, modelSettings)
    const requested = normalizeEnabledModelIds(enabledModelIds)
    if (!requested.length && !settings) {
      throw new Error('enabledModelIds must be a non-empty array of model IDs')
    }
    const yaml = loadYaml()
    if (!yaml) throw new Error('yaml package not found')
    const file = path.join(ROUTES_DIR, `${key}.yml`)
    if (!fs.existsSync(file)) throw new Error(`route file not found: ${file}`)

    // Backup before writing (keep last 10)
    const backupDir = path.join(ROUTES_DIR, '.backups')
    fs.mkdirSync(backupDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    fs.copyFileSync(file, path.join(backupDir, `${key}.yml.${stamp}.bak`))
    try {
      const baks = fs.readdirSync(backupDir)
        .filter((f) => f.startsWith(`${key}.yml.`) && f.endsWith('.bak'))
        .sort()
        .reverse()
      for (const old of baks.slice(10)) {
        try { fs.unlinkSync(path.join(backupDir, old)) } catch { /* best effort */ }
      }
    } catch { /* backups are best effort */ }

    const doc = yaml.parseDocument(fs.readFileSync(file, 'utf8'))
    const entry = findRouteEntryAst(doc, pluginId)
    if (!entry) throw new Error(`entry ${pluginId} not found in ${key}.yml`)
    const cfg = entry.get('config')
    const regions = cfg && cfg.get('regions', true)
    const region = (regions && regions.get && regions.get('cn')) || (regions && regions.items && regions.items[0] && regions.items[0].value)
    if (!region) throw new Error(`region not found in ${pluginId}`)
    let cleanIds = requested
    if (cleanIds.length) {
      region.set('enabledModelIds', doc.createNode(cleanIds))
    } else {
      const current = region.get('enabledModelIds')
      cleanIds = current && Array.isArray(current.items) ? current.items.map((n) => n && n.value).filter(Boolean) : []
    }
    const appliedSettings = applyYmlModelSettings(doc, region, settings)
    queueWrite(ROUTES_DIR, () => writeTextAtomic(file, doc.toString()))
    return {
      ok: true,
      route: key,
      manager: 'enabledModelIds',
      enabledModelIds: cleanIds,
      ...(appliedSettings ? { modelSettings: appliedSettings } : {}),
      routes: listRoutes(),
      catalog: getRouteCatalog(key),
    }
  }

  return {
    resolveConnectorMeta,
    readChannelsDocRaw,
    backupRoutesFile,
    writeChannelsFileAtomic,
    getDefaultModelsCatalog,
    mergeChannelModelSettings,
    syncQwenworkGenerationTier,
    setDefaultModelsEnabled,
    getRouteCatalog,
    normalizeEnabledModelIds,
    applyYmlModelSettings,
    setRouteEnabledModels,
  }
}
