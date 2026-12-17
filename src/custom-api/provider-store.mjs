// Third-party (custom-api) provider store - the backend of the deepseek_accounts
// customProvider* actions (scan / save / delete / list).
//
// A `custom-api` channel is one third-party endpoint exposed through DSH's bundled
// `@deepseek-ai/dsh-llm-pi-ai/provider`. Everything the desktop normally keeps in its GUI lives
// in these two files: channels.json holds the channel + the full scanned model list + which
// models the user enabled + per-model context / effort overrides, and routes/<route>.yml is
// always regenerated from that record (never hand-edited). The API key never enters either file -
// only the env-var name does, and the value lives in <DSH_HOME>/.env.
//
// Extracted verbatim from server.mjs (the 'third-party (custom-api) providers' section):
// behaviour, error messages and returned payloads are unchanged, and the extracted body keeps
// its original indentation. Server-scope config and helpers arrive through `deps`:
//   CHANNELS_FILE, ROUTES_DIR, CUSTOM_API_KIND, CUSTOM_API_PRIORITY, CUSTOM_API_PROTOCOLS,
//   RESERVED_ROUTE_NAMES, THINKING_EFFORT_ORDER,
//   maskSecret, readEnvFileValue, upsertEnvFileVar, effectiveDshHome, ensureEffectiveDshHome,
//   computeContextOptions, disabledModelSet, listRoutes, loadChannelRegistry,
//   normalizeStoredModelSettings, normalizeIncomingModelSettings
//
// The six channel-file writers (readChannelsDocRaw .. normalizeEnabledModelIds) come from the
// route model manager in src/routes/model-manager.mjs, which is created right after this store
// because it in turn needs sanitizeCustomModelSettings / writeCustomRouteFile back from here.
// Both directions are used at request time only, so server.mjs passes them as deferred forwards.

import fs from 'node:fs'
import path from 'node:path'

import {
  inferCustomModelCapabilities,
  normalizeCustomApi,
  scanCustomProviderModels,
  trimTrailingSlash,
} from './scanner.mjs'
import { unprotectSecret } from '../accounts/secret-store.mjs'

/**
 * Build the custom (third-party) provider store.
 *
 * @param {object} deps server-scope config and helpers (listed above)
 */
export function createCustomProviderStore(deps = {}) {
  const requiredDeps = [
    'CHANNELS_FILE',
    'ROUTES_DIR',
    'CUSTOM_API_KIND',
    'CUSTOM_API_PRIORITY',
    'CUSTOM_API_PROTOCOLS',
    'RESERVED_ROUTE_NAMES',
    'THINKING_EFFORT_ORDER',
    'maskSecret',
    'readEnvFileValue',
    'upsertEnvFileVar',
    'effectiveDshHome',
    'ensureEffectiveDshHome',
    'computeContextOptions',
    'disabledModelSet',
    'listRoutes',
    'loadChannelRegistry',
    'normalizeStoredModelSettings',
    'normalizeIncomingModelSettings',
    'readChannelsDocRaw',
    'backupRoutesFile',
    'writeChannelsFileAtomic',
    'getDefaultModelsCatalog',
    'mergeChannelModelSettings',
    'normalizeEnabledModelIds',
  ]
  const missing = requiredDeps.filter((key) => deps[key] === undefined)
  if (missing.length) {
    throw new TypeError(`createCustomProviderStore() is missing dependency: ${missing.join(', ')}`)
  }
  const {
    CHANNELS_FILE,
    ROUTES_DIR,
    CUSTOM_API_KIND,
    CUSTOM_API_PRIORITY,
    CUSTOM_API_PROTOCOLS,
    RESERVED_ROUTE_NAMES,
    THINKING_EFFORT_ORDER,
    maskSecret,
    readEnvFileValue,
    upsertEnvFileVar,
    effectiveDshHome,
    ensureEffectiveDshHome,
    computeContextOptions,
    disabledModelSet,
    listRoutes,
    loadChannelRegistry,
    normalizeStoredModelSettings,
    normalizeIncomingModelSettings,
    readChannelsDocRaw,
    backupRoutesFile,
    writeChannelsFileAtomic,
    getDefaultModelsCatalog,
    mergeChannelModelSettings,
    normalizeEnabledModelIds,
  } = deps

  // ---------- third-party (custom-api) providers ----------
  //
  // A `custom-api` channel is one third-party endpoint exposed through DSH's bundled
  // `@deepseek-ai/dsh-llm-pi-ai/provider`. Everything the desktop normally keeps in its GUI
  // lives here: channels.json holds the channel + the full scanned model list + which models
  // the user enabled + per-model context/effort overrides, and routes/<route>.yml is always
  // regenerated from that record (never hand-edited). The API key never enters either file —
  // only the env-var name does, and the value lives in <DSH_HOME>/.env.
  // Protocol normalization / URL trimming come from src/custom-api/scanner.mjs (imported above);
  // only the http(s) validation of a *saved* baseURL stays local to this file.

  function isValidHttpUrl(value) {
    try {
      const parsed = new URL(String(value || '').trim())
      return parsed.protocol === 'http:' || parsed.protocol === 'https:'
    } catch { return false }
  }

  // Plain model ids / route names stay bare; anything carrying `/`, `:`, spaces or other
  // YAML-significant characters becomes a JSON-quoted scalar (valid YAML double-quoted form).
  function yamlScalar(value) {
    const text = String(value === undefined || value === null ? '' : value)
    if (!text) return "''"
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(text) ? text : JSON.stringify(text)
  }

  function normalizeCustomThinkingEffort(value) {
    const raw = String(value === undefined || value === null ? '' : value).trim().toLowerCase()
    if (!raw) return ''
    return THINKING_EFFORT_ORDER.includes(raw) ? raw : ''
  }

  // One stored/scanned model record. Every field the UI needs is materialised here so both
  // listRoutes() and the model manager read the same shape without re-scanning the upstream.
  // Capability inference (context window / thinking levels / max tokens) lives in
  // src/custom-api/scanner.mjs so the panel scanner and the stored record cannot drift apart.
  function buildCustomModel(item) {
    const source = item && typeof item === 'object' ? item : {}
    const id = String(source.id || '').trim()
    if (!id) return null
    const inferred = inferCustomModelCapabilities(id, source)
    const contextWindow = inferred.contextWindow
    return {
      id,
      name: String(source.name || source.displayName || source.display_name || id).trim() || id,
      contextWindow,
      contextOptions: computeContextOptions('custom', contextWindow, null),
      supportedEfforts: inferred.supportedEfforts,
      ...(inferred.defaultEffort ? { defaultEffort: inferred.defaultEffort } : {}),
      ...(inferred.maxTokens ? { maxTokens: inferred.maxTokens } : {}),
    }
  }

  function normalizeCustomModelEntry(item) {
    if (!item) return null
    if (typeof item === 'string') {
      const id = item.trim()
      return id ? buildCustomModel({ id }) : null
    }
    if (typeof item !== 'object' || Array.isArray(item)) return null
    return buildCustomModel({ ...item, id: String(item.id || item.model || item.name || '').trim() })
  }

  function normalizeCustomModelList(raw) {
    if (!Array.isArray(raw)) return null
    const out = []
    const seen = new Set()
    for (const item of raw) {
      const model = normalizeCustomModelEntry(item)
      if (!model || seen.has(model.id)) continue
      seen.add(model.id)
      out.push(model)
    }
    return out
  }

  function customApiKeyEnvName(route) {
    return `ACM_CUSTOM_${String(route || '').toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`
  }

  // The stored key never leaves this helper except as a mask/boolean.
  function readCustomApiKey(channel) {
    const envName = String((channel && channel.apiKeyEnv) || '').trim()
    if (!envName) return { name: '', value: null, source: null }
    const fromProcess = typeof process.env[envName] === 'string' ? String(process.env[envName]).trim() : ''
    if (fromProcess) return { name: envName, value: unprotectSecret(fromProcess), source: 'env' }
    const envFile = path.join(effectiveDshHome(), '.env')
    const fromFile = readEnvFileValue(envFile, envName)
    if (fromFile) return { name: envName, value: unprotectSecret(fromFile), source: envFile }
    return { name: envName, value: null, source: null }
  }

  function customProviderPublicView(channel) {
    const record = channel && typeof channel === 'object' ? channel : {}
    const route = String(record.route || '').trim().toLowerCase()
    const key = readCustomApiKey(record)
    const models = normalizeCustomModelList(record.defaultModels) || []
    const disabled = [...disabledModelSet(record)]
    const enabledModelIds = models.filter((m) => !disabled.includes(m.id)).map((m) => m.id)
    return {
      route,
      displayName: record.displayName || route,
      kind: CUSTOM_API_KIND,
      api: normalizeCustomApi(record.api),
      baseURL: record.baseURL || null,
      apiKeyEnv: key.name || null,
      apiKeyMasked: maskSecret(key.value),
      hasApiKey: !!key.value,
      enabledModelIds,
      disabledModels: disabled,
      enabledCount: enabledModelIds.length,
      totalCount: models.length,
      models,
      modelSettings: normalizeStoredModelSettings(record.modelSettings),
      priority: typeof record.priority === 'number' ? record.priority : CUSTOM_API_PRIORITY,
      autoEligible: record.autoEligible !== false,
    }
  }

  function listCustomProviders() {
    const { list } = loadChannelRegistry()
    return list
      .filter((ch) => String(ch.kind || '') === CUSTOM_API_KIND)
      .map((ch) => customProviderPublicView(ch))
  }

  // Endpoint discovery (protocol-specific /models URLs), auth headers and payload parsing all
  // live in src/custom-api/scanner.mjs. This wrapper only resolves the saved channel
  // (route -> api / baseURL / apiKeyEnv) and re-shapes the scan into the plugin's record format.
  async function scanCustomProvider({ route, api, baseURL, apiKey, timeoutMs } = {}) {
    const { byRoute } = loadChannelRegistry()
    const key = route ? String(route).trim().toLowerCase() : ''
    const existing = key ? byRoute.get(key) : null
    if (existing && String(existing.kind || '') !== CUSTOM_API_KIND) {
      throw new Error(`route '${key}' 不是自定义 API 通道（kind=${existing.kind || 'unknown'}），无法扫描`)
    }
    const protocol = normalizeCustomApi(api || (existing && existing.api) || CUSTOM_API_PROTOCOLS[0])
    const target = trimTrailingSlash(baseURL || (existing && existing.baseURL) || '')
    if (!target) throw new Error('扫描需要 baseURL（例如 https://host/v1）')
    if (!isValidHttpUrl(target)) throw new Error(`baseURL 不是有效的 http(s) 地址：${target}`)
    const storedKey = readCustomApiKey(existing || { apiKeyEnv: customApiKeyEnvName(key) })
    const keyValue = String(apiKey || storedKey.value || '').trim()
    if (!keyValue) throw new Error('扫描需要 API Key：请填写 apiKey，或先保存该通道的密钥')
    const scanned = await scanCustomProviderModels({
      api: protocol,
      baseURL: target,
      apiKey: keyValue,
      computeContextOptions,
      timeoutMs,
    })
    return {
      ok: true,
      route: key || null,
      api: scanned.api,
      baseURL: target,
      scannedUrl: scanned.endpoint,
      count: scanned.count,
      models: normalizeCustomModelList(scanned.models) || [],
      apiKeyEnv: storedKey.name || null,
      apiKeyMasked: maskSecret(keyValue),
      hasApiKey: true,
      warnings: [],
    }
  }

  function validateCustomProviderRoute(raw) {
    const key = String(raw || '').trim().toLowerCase()
    if (!key) throw new Error('route is required')
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(key)) {
      throw new Error(`route 只能由小写字母、数字、下划线和连字符组成，且须以字母或数字开头：'${raw}'`)
    }
    if (RESERVED_ROUTE_NAMES.has(key)) throw new Error(`route '${key}' 是内置通道保留名，请换一个名称`)
    return key
  }

  // Keep channels.json discipline: only known ids, only valid thinking levels. `modelSettings`
  // is always materialised ({} when no overrides) so the record shape stays uniform.
  function sanitizeCustomModelSettings(channel) {
    const settings = normalizeStoredModelSettings(channel && channel.modelSettings)
    const out = {}
    for (const [rawId, entry] of Object.entries(settings)) {
      const next = {}
      if (typeof entry.contextWindow === 'number' && entry.contextWindow > 0) next.contextWindow = Math.round(entry.contextWindow)
      const effort = normalizeCustomThinkingEffort(entry.thinkingEffort)
      if (effort) next.thinkingEffort = effort
      if (Object.keys(next).length) out[rawId] = next
    }
    channel.modelSettings = out
    return out
  }

  // The pi-ai provider block: only enabled models, each with its configured context window and
  // the thinking levels the selector should offer. `reasoning` is a provider-level field in
  // dsh-llm-pi-ai (model entries accept only id/name/contextWindow/maxTokens/input/
  // reasoningEfforts/compat), so a per-model effort becomes the route default only when every
  // configured model agrees on it.
  function renderCustomRouteYml(channel) {
    const record = channel && typeof channel === 'object' ? channel : {}
    const route = String(record.route || '').trim().toLowerCase()
    const api = normalizeCustomApi(record.api)
    const displayName = String(record.displayName || route)
    const disabled = disabledModelSet(record)
    const settings = normalizeStoredModelSettings(record.modelSettings)
    const models = (normalizeCustomModelList(record.defaultModels) || []).filter((m) => !disabled.has(m.id))
    const lines = []
    lines.push(`# Route: ${displayName} (custom-api · ${api})`)
    lines.push('# 本文件由 antigravity-connect-multimodel 自动生成：模型启用状态、上下文窗口、思考强度都请在')
    lines.push('# 插件的「账号与模型」里修改，手工编辑会在下次保存/同步时被覆盖。')
    lines.push('# 说明：模型级可选思考等级见 reasoningEfforts；DSH 只在 provider 级提供默认等级 reasoning，')
    lines.push('#       逐模型的默认思考强度保存在 channels.json 的 modelSettings[modelId].thinkingEffort。')
    lines.push('- id: llm-pi-ai')
    lines.push('  config:')
    lines.push('    providers:')
    lines.push(`      ${yamlScalar(route)}:`)
    lines.push(`        displayName: ${yamlScalar(displayName)}`)
    lines.push(`        api: ${yamlScalar(api)}`)
    lines.push(`        baseURL: ${yamlScalar(trimTrailingSlash(record.baseURL))}`)
    lines.push(`        apiKeyEnv: ${yamlScalar(record.apiKeyEnv || customApiKeyEnvName(route))}`)
    const routeDefaultEffort = (() => {
      const votes = new Set()
      for (const model of models) {
        const effort = settings[model.id] && normalizeCustomThinkingEffort(settings[model.id].thinkingEffort)
        if (effort) votes.add(effort)
      }
      return votes.size === 1 ? [...votes][0] : ''
    })()
    if (routeDefaultEffort) lines.push(`        reasoning: ${yamlScalar(routeDefaultEffort)}`)
    if (models.length) {
      lines.push('        models:')
      for (const model of models) {
        const override = settings[model.id] || {}
        const contextWindow = typeof override.contextWindow === 'number' && override.contextWindow > 0
          ? Math.round(override.contextWindow)
          : model.contextWindow
        lines.push(`          - id: ${yamlScalar(model.id)}`)
        lines.push(`            name: ${yamlScalar(model.name || model.id)}`)
        if (contextWindow) lines.push(`            contextWindow: ${contextWindow}`)
        if (model.maxTokens) lines.push(`            maxTokens: ${Math.round(model.maxTokens)}`)
        const efforts = Array.isArray(model.supportedEfforts) ? model.supportedEfforts : []
        if (!efforts.length) {
          lines.push('            reasoningEfforts: false')
          continue
        }
        lines.push('            reasoningEfforts:')
        // `off` always appears with an empty value (no thinking field is sent); the quoted key
        // keeps YAML 1.1 parsers from reading it as a boolean. Every other level is its wire name.
        lines.push("              'off':")
        for (const level of THINKING_EFFORT_ORDER) {
          if (level === 'off' || !efforts.includes(level)) continue
          lines.push(`              ${level}: ${level}`)
        }
      }
    }
    lines.push('- id: agent-default-model')
    lines.push('  config:')
    lines.push(`    provider: ${yamlScalar(route)}`)
    if (models.length) lines.push(`    model: ${yamlScalar(models[0].id)}`)
    return lines.join('\n') + '\n'
  }

  function writeCustomRouteFile(channel) {
    const route = String((channel && channel.route) || '').trim().toLowerCase()
    if (!route) throw new Error('custom provider route is required')
    fs.mkdirSync(ROUTES_DIR, { recursive: true })
    const file = path.join(ROUTES_DIR, `${route}.yml`)
    if (fs.existsSync(file)) backupRoutesFile(file, `${route}.yml`)
    fs.writeFileSync(file, renderCustomRouteYml(channel), 'utf8')
    return file
  }

  // `- id: llm-pi-ai` block of a generated route yml (custom-api routes only).
  function findPiAiEntryAst(doc) {
    const contents = doc && doc.contents
    if (!contents || !Array.isArray(contents.items)) return null
    for (const item of contents.items) {
      if (!item || typeof item.get !== 'function') continue
      if (String(item.get('id') || '') === 'llm-pi-ai') return item
    }
    return null
  }

  function saveCustomProvider(rawArgs) {
    const input = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
    const routeKey = validateCustomProviderRoute(input.route)
    const doc = readChannelsDocRaw()
    if (!Array.isArray(doc.channels)) doc.channels = []
    const list = doc.channels
    const existingIndex = list.findIndex((c) => c && String(c.route || '').trim().toLowerCase() === routeKey)
    const existing = existingIndex >= 0 ? list[existingIndex] : null
    if (existing && String(existing.kind || '') !== CUSTOM_API_KIND) {
      throw new Error(`route '${routeKey}' 已被内置通道占用（kind=${existing.kind || 'unknown'}），请换一个名称`)
    }

    const api = normalizeCustomApi(input.api || (existing && existing.api) || CUSTOM_API_PROTOCOLS[0])
    const baseURL = trimTrailingSlash(input.baseURL || (existing && existing.baseURL) || '')
    if (!baseURL) throw new Error('baseURL is required')
    if (!isValidHttpUrl(baseURL)) throw new Error(`baseURL 不是有效的 http(s) 地址：${baseURL}`)
    const displayName = String(input.displayName || (existing && existing.displayName) || routeKey).trim() || routeKey

    // API key -> env var name only; an empty apiKey on an existing channel keeps the stored one.
    const apiKeyEnv = String((existing && existing.apiKeyEnv) || customApiKeyEnvName(routeKey)).trim()
    const rawKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
    if (rawKey && /\s/.test(rawKey)) throw new Error('apiKey 不能包含空白字符或换行')
    let wroteKey = null
    if (rawKey) {
      const envFile = path.join(ensureEffectiveDshHome(), '.env')
      const wrote = upsertEnvFileVar(envFile, apiKeyEnv, rawKey)
      wroteKey = { file: envFile, replaced: wrote.replaced, created: wrote.created, masked: maskSecret(rawKey) }
    } else if (!readCustomApiKey({ apiKeyEnv }).value) {
      throw new Error(`新建自定义通道 '${routeKey}' 必须提供 apiKey（保存后会写入 <DSH_HOME>/.env 的 ${apiKeyEnv}）`)
    }

    const customConfig = input.customConfig && typeof input.customConfig === 'object' && !Array.isArray(input.customConfig)
      ? input.customConfig
      : {}
    const incomingModels = normalizeCustomModelList(input.models !== undefined ? input.models : customConfig.models)
    const previousModels = normalizeCustomModelList(existing && existing.defaultModels) || []
    const models = incomingModels && incomingModels.length ? incomingModels : previousModels
    if (!models.length) throw new Error('models 至少要包含一个模型（先执行 customProviderScan，或手工传 models）')
    const known = new Set(models.map((m) => m.id))

    // Enabled/disabled split. Priority: the explicit enabledModelIds list (what the panel sends
    // from its checkboxes) > an explicit customConfig.disabledModels > per-model flags plus the
    // previously disabled survivors.
    const prevDisabled = new Set(
      (Array.isArray(existing && existing.disabledModels) ? existing.disabledModels : [])
        .map((x) => String(x || '').trim()).filter(Boolean),
    )
    const explicitDisabled = Array.isArray(customConfig.disabledModels)
      ? new Set(customConfig.disabledModels.map((x) => String(x || '').trim()).filter(Boolean))
      : null
    const flagSource = Array.isArray(input.models)
      ? input.models
      : (Array.isArray(customConfig.models) ? customConfig.models : [])
    const flaggedDisabled = new Set(
      flagSource
        .filter((m) => m && typeof m === 'object' && (m.enabled === false || m.disabled === true))
        .map((m) => String(m.id || m.model || '').trim()).filter(Boolean),
    )
    const requestedEnabled = normalizeEnabledModelIds(
      input.enabledModelIds !== undefined ? input.enabledModelIds : customConfig.enabledModelIds,
    )
    let disabledModels
    if (requestedEnabled.length) {
      const keep = new Set(requestedEnabled.filter((id) => known.has(id)))
      if (!keep.size) {
        throw new Error(`enabledModelIds 与已知模型不匹配（已知：${[...known].join(', ')}）`)
      }
      disabledModels = models.filter((m) => !keep.has(m.id)).map((m) => m.id)
    } else if (explicitDisabled) {
      disabledModels = models.filter((m) => explicitDisabled.has(m.id)).map((m) => m.id)
    } else {
      disabledModels = models
        .filter((m) => flaggedDisabled.has(m.id) || prevDisabled.has(m.id))
        .map((m) => m.id)
    }
    if (disabledModels.length >= models.length) {
      throw new Error('至少要启用 1 个模型，否则该通道无法派单')
    }

    const channel = {
      route: routeKey,
      displayName,
      provider: routeKey,
      kind: CUSTOM_API_KIND,
      api,
      baseURL,
      apiKeyEnv,
      priority: CUSTOM_API_PRIORITY,
      autoEligible: true,
      supportsContextOverride: true,
      supportsModelManager: true,
      defaultModels: models,
      disabledModels,
      note: `${displayName} 第三方 API 通道（${api}，${baseURL}）。`,
    }

    // Per-model overrides: stored values survive for every model this save does not mention (a
    // partial payload must not wipe unrelated models), and the incoming map wins field by field.
    // An explicit null in the incoming map clears that override.
    const settingsIncoming = normalizeIncomingModelSettings(
      customConfig.modelSettings !== undefined ? customConfig.modelSettings : input.modelSettings,
    )
    const carriedSettings = {}
    for (const [id, entry] of Object.entries(normalizeStoredModelSettings(existing && existing.modelSettings))) {
      if (!known.has(id)) continue
      if (settingsIncoming && Object.prototype.hasOwnProperty.call(settingsIncoming, id)) continue
      carriedSettings[id] = entry
    }
    if (Object.keys(carriedSettings).length) channel.modelSettings = carriedSettings
    if (settingsIncoming) mergeChannelModelSettings(channel, settingsIncoming, known)
    sanitizeCustomModelSettings(channel)

    if (existingIndex >= 0) list[existingIndex] = channel
    else list.push(channel)
    const backup = fs.existsSync(CHANNELS_FILE) ? backupRoutesFile(CHANNELS_FILE, 'channels.json') : null
    writeChannelsFileAtomic(doc)
    const routeFile = writeCustomRouteFile(channel)
    return {
      ok: true,
      created: existingIndex < 0,
      route: routeKey,
      channel: customProviderPublicView(channel),
      apiKey: wroteKey,
      routeFile,
      backup,
      routes: listRoutes(),
      catalog: getDefaultModelsCatalog(routeKey, channel),
    }
  }

  // Only a `custom-api` channel may be deleted, and deleting it removes both the channels.json
  // record and the generated route yml (the stored env var is left intact on purpose).
  function deleteCustomProvider({ route } = {}) {
    const key = String(route || '').trim().toLowerCase()
    if (!key) throw new Error('route is required')
    const doc = readChannelsDocRaw()
    const list = Array.isArray(doc.channels) ? doc.channels : []
    const index = list.findIndex((c) => c && String(c.route || '').trim().toLowerCase() === key)
    if (index < 0) throw new Error(`自定义通道 '${key}' 不存在`)
    const channel = list[index]
    if (String(channel.kind || '') !== CUSTOM_API_KIND) {
      throw new Error(`通道 '${key}' 不是自定义 API 通道（kind=${channel.kind || 'unknown'}），拒绝删除`)
    }
    list.splice(index, 1)
    const backup = backupRoutesFile(CHANNELS_FILE, 'channels.json')
    writeChannelsFileAtomic(doc)
    const routeFile = path.join(ROUTES_DIR, `${key}.yml`)
    let removedRouteFile = null
    if (fs.existsSync(routeFile)) {
      backupRoutesFile(routeFile, `${key}.yml`)
      try {
        fs.unlinkSync(routeFile)
        removedRouteFile = routeFile
      } catch (error) {
        // The backup exists even when the unlink is refused (locked file / sandbox). Surface a
        // structured stderr warning instead of silently reporting the route file as removed.
        console.warn(`[provider-store] ${JSON.stringify({
          level: 'warn',
          code: 'CUSTOM_ROUTE_UNLINK_FAILED',
          message: '删除自定义通道路由文件失败（备份已保留）',
          path: routeFile,
          error: String((error && error.message) || error || 'unknown error'),
          at: new Date().toISOString(),
        })}`)
      }
    }
    return {
      ok: true,
      route: key,
      removedRouteFile,
      keptEnvVar: channel.apiKeyEnv || null,
      backup,
      routes: listRoutes(),
    }
  }

  return {
    isValidHttpUrl,
    yamlScalar,
    normalizeCustomThinkingEffort,
    buildCustomModel,
    normalizeCustomModelEntry,
    normalizeCustomModelList,
    customApiKeyEnvName,
    readCustomApiKey,
    customProviderPublicView,
    listCustomProviders,
    scanCustomProvider,
    validateCustomProviderRoute,
    sanitizeCustomModelSettings,
    renderCustomRouteYml,
    writeCustomRouteFile,
    findPiAiEntryAst,
    saveCustomProvider,
    deleteCustomProvider,
  }
}
