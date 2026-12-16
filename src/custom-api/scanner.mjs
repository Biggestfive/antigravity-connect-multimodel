// Third-party (custom-api) provider protocol helpers and model-list scanner.
// Mirrors the four wire protocols accepted by @deepseek-ai/dsh-llm-pi-ai/provider.
// Zero external dependencies.

export const CUSTOM_API_PROTOCOLS = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
]

export const CUSTOM_API_ALIASES = {
  openai: 'openai-completions',
  'openai-chat': 'openai-completions',
  chat: 'openai-completions',
  anthropic: 'anthropic-messages',
  claude: 'anthropic-messages',
  gemini: 'google-generative-ai',
  google: 'google-generative-ai',
  'google-ai': 'google-generative-ai',
  'google-generative': 'google-generative-ai',
}

const THINKING_EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const DEFAULT_SCAN_TIMEOUT_MS = 20000

/** Coerce a value to a finite number, or null. */
function toFiniteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return null
}

/**
 * Normalize a user-supplied protocol name / alias to its canonical protocol id.
 * Unknown or empty values fall back to the first protocol (openai-completions).
 * @param {string} api
 * @returns {string}
 */
export function normalizeCustomApi(api) {
  const raw = String(api || '').trim().toLowerCase()
  if (!raw) return CUSTOM_API_PROTOCOLS[0]
  const canonical = CUSTOM_API_ALIASES[raw] || raw
  return CUSTOM_API_PROTOCOLS.includes(canonical) ? canonical : CUSTOM_API_PROTOCOLS[0]
}

/**
 * Strip surrounding whitespace and trailing slashes from a URL.
 * @param {string} url
 * @returns {string}
 */
export function trimTrailingSlash(url) {
  return String(url || '').trim().replace(/\/+$/, '')
}

function isValidHttpUrl(value) {
  try {
    const parsed = new URL(String(value || '').trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch { return false }
}

/** Context window a model family normally ships, used when the listing is silent. */
function guessContextWindow(id) {
  const text = String(id || '')
  if (/claude/i.test(text)) return 200000
  if (/gemini/i.test(text)) return 1000000
  if (/gpt-5|o1|o3|o4/i.test(text)) return 400000
  if (/gpt-4/i.test(text)) return 128000
  if (/deepseek/i.test(text)) return 128000
  if (/qwen/i.test(text)) return 131072
  if (/kimi|moonshot/i.test(text)) return 262144
  if (/glm/i.test(text)) return 128000
  if (/minimax/i.test(text)) return 204800
  if (/step/i.test(text)) return 128000
  if (/llama|mistral|mixtral|command/i.test(text)) return 131072
  return 200000
}

/** Reasoning-capable families get thinking levels even when the gateway is silent. */
function guessSupportedEfforts(id) {
  const text = String(id || '')
  if (!/reason|thinking|o1|o3|o4|gpt-5|claude|gemini-2\.5|gemini-3|deepseek|qwen|glm|kimi|minimax|step/i.test(text)) return []
  if (/o1|o3|o4|gpt-5/i.test(text)) return ['low', 'medium', 'high', 'xhigh']
  return ['low', 'medium', 'high']
}

function normalizeEffort(value) {
  const raw = String(value === undefined || value === null ? '' : value).trim().toLowerCase()
  if (!raw) return ''
  return THINKING_EFFORT_ORDER.includes(raw) ? raw : ''
}

/**
 * Infer model capabilities (context window, thinking efforts, max output tokens)
 * from a scanned listing entry, falling back to family heuristics by id.
 * @param {string} id
 * @param {object} [raw] raw model entry from the upstream listing
 * @returns {{ contextWindow: number, supportedEfforts: string[], maxTokens?: number, defaultEffort?: string }}
 */
export function inferCustomModelCapabilities(id, raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const modelId = String(id || source.id || '').trim()

  const rawContext = toFiniteNumber(
    source.contextWindow !== undefined && source.contextWindow !== null
      ? source.contextWindow
      : (source.context_window ?? source.context_length ?? source.max_input_tokens ?? source.inputTokenLimit),
  )
  const contextWindow = rawContext !== null && rawContext > 0
    ? Math.round(rawContext)
    : guessContextWindow(modelId)

  const rawEfforts = Array.isArray(source.supportedEfforts)
    ? source.supportedEfforts
    : (Array.isArray(source.supported_efforts) ? source.supported_efforts : null)
  const supportedEfforts = rawEfforts
    ? [...new Set(rawEfforts.map((x) => String(x || '').trim().toLowerCase())
      .filter((x) => THINKING_EFFORT_ORDER.includes(x)))]
    : guessSupportedEfforts(modelId)

  const rawMax = toFiniteNumber(
    source.maxTokens ?? source.max_tokens ?? source.maxOutputTokens ?? source.max_output_tokens
      ?? source.outputTokenLimit
      ?? (source.top_provider && source.top_provider.max_completion_tokens),
  )

  const defaultEffort = normalizeEffort(source.defaultEffort)
  const out = { contextWindow, supportedEfforts }
  if (rawMax !== null && rawMax > 0) out.maxTokens = Math.round(rawMax)
  if (defaultEffort) out.defaultEffort = defaultEffort
  return out
}

/**
 * Parse a provider's `/models` response payload into normalized model records.
 * Handles OpenAI (`data`), Anthropic (`data`), Gemini (`models`) and generic (`result`) shapes.
 * @param {string} api protocol (raw alias or canonical)
 * @param {object|Array} data parsed JSON payload
 * @returns {Array<object>} normalized model records without `contextOptions`
 */
export function parseScannedModelsPayload(api, data) {
  const protocol = normalizeCustomApi(api)
  let raw = []
  if (Array.isArray(data)) {
    raw = data
  } else if (data && typeof data === 'object') {
    raw = Array.isArray(data.data) ? data.data
      : (Array.isArray(data.models) ? data.models
        : (Array.isArray(data.result) ? data.result : []))
  }
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (!item) continue
    if (typeof item === 'string') {
      const id = item.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push({ id, name: id, ...inferCustomModelCapabilities(id, {}) })
      continue
    }
    if (typeof item !== 'object' || Array.isArray(item)) continue

    if (protocol === 'google-generative-ai') {
      const methods = Array.isArray(item.supportedGenerationMethods) ? item.supportedGenerationMethods : null
      if (methods && !methods.includes('generateContent')) continue
      const id = String(item.id || item.name || '').trim().replace(/^models\//i, '')
      if (!id || seen.has(id)) continue
      seen.add(id)
      const name = String(item.displayName || item.display_name || id).trim() || id
      out.push({ id, name, ...inferCustomModelCapabilities(id, item) })
      continue
    }

    const id = String(item.id || item.model || item.name || '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = String(item.name || item.displayName || item.display_name || id).trim() || id
    // For Gemini raw field names (inputTokenLimit / outputTokenLimit) are handled above;
    // for other protocols infer from the common context/max fields.
    out.push({ id, name, ...inferCustomModelCapabilities(id, item) })
  }
  return out
}

/**
 * Candidate listing URLs, most likely first. Mirrors dsh-llm-pi-ai's discovery.listingUrl():
 * - Anthropic: `{root}/v1/models?limit=1000`
 * - Gemini: `{base}/models?pageSize=1000` with `/v1beta` fallback
 * - OpenAI Chat/Responses: `{base}/models`, with `/v1/models` fallback when base lacks a version segment
 * @param {string} api
 * @param {string} baseURL
 * @returns {string[]}
 */
function buildScanUrls(api, baseURL) {
  const base = trimTrailingSlash(baseURL)
  if (!base) return []
  if (api === 'anthropic-messages') {
    if (/\/v1$/i.test(base)) return [`${base}/models?limit=1000`]
    return [`${base}/v1/models?limit=1000`]
  }
  if (api === 'google-generative-ai') {
    const urls = [`${base}/models?pageSize=1000`]
    if (!/\/v1beta\b/i.test(base)) urls.push(`${base}/v1beta/models?pageSize=1000`)
    return [...new Set(urls)]
  }
  const pathPart = base.replace(/^https?:\/\/[^/]+/i, '')
  if (/\/v\d+(\/|$)/i.test(pathPart)) return [`${base}/models`]
  return [`${base}/models`, `${base}/v1/models`]
}

function buildScanHeaders(api, apiKey) {
  const key = String(apiKey || '').trim()
  if (api === 'anthropic-messages') {
    return { 'x-api-key': key, 'anthropic-version': '2023-06-01', accept: 'application/json' }
  }
  if (api === 'google-generative-ai') {
    return { 'x-goog-api-key': key, accept: 'application/json' }
  }
  return { authorization: `Bearer ${key}`, accept: 'application/json' }
}

async function fetchJsonOnce(fetchImpl, url, headers, timeoutMs) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  if (timer && typeof timer.unref === 'function') timer.unref()
  try {
    const res = await fetchImpl(url, { method: 'GET', headers, signal: ctl.signal })
    const text = await res.text().catch(() => '')
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { json = null }
    return { ok: !!res.ok, status: res.status, text, json }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Scan a custom provider's model listing endpoint, trying protocol-appropriate URLs.
 * Throws on missing/invalid input or when every candidate endpoint fails.
 * @param {object} options
 * @param {string} options.api raw or canonical protocol name
 * @param {string} options.baseURL provider base URL
 * @param {string} options.apiKey provider API key
 * @param {Function} [options.fetchImpl=fetch] fetch implementation for testing
 * @param {Function} [options.computeContextOptions] optional callback `(kind, contextWindow, extra)` to attach contextOptions
 * @param {number} [options.timeoutMs=20000]
 * @returns {Promise<{ ok: true, api: string, endpoint: string, count: number, models: Array<object> }>}
 */
export async function scanCustomProviderModels({
  api,
  baseURL,
  apiKey,
  fetchImpl = fetch,
  computeContextOptions,
  timeoutMs,
} = {}) {
  const protocol = normalizeCustomApi(api)
  const target = trimTrailingSlash(baseURL)
  if (!target) throw new Error('扫描需要 baseURL（例如 https://host/v1）')
  if (!isValidHttpUrl(target)) throw new Error(`baseURL 不是有效的 http(s) 地址：${target}`)
  const keyValue = String(apiKey || '').trim()
  if (!keyValue) throw new Error('扫描需要 API Key：请填写 apiKey，或先保存该通道的密钥')
  if (typeof fetchImpl !== 'function') throw new Error('fetchImpl 必须是函数')

  const headers = buildScanHeaders(protocol, keyValue)
  const urls = buildScanUrls(protocol, target)
  const timeout = Math.min(60000, Math.max(5000, toFiniteNumber(timeoutMs) || DEFAULT_SCAN_TIMEOUT_MS))
  const failures = []
  for (const url of urls) {
    let res
    try {
      res = await fetchJsonOnce(fetchImpl, url, headers, timeout)
    } catch (err) {
      failures.push(`${url} -> ${String((err && err.message) || err)}`)
      continue
    }
    if (!res.ok) {
      failures.push(`${url} -> HTTP ${res.status}`)
      continue
    }
    let models = parseScannedModelsPayload(protocol, res.json)
    if (!models.length) {
      failures.push(`${url} -> 未解析到模型（响应缺少 data / models 数组）`)
      continue
    }
    if (typeof computeContextOptions === 'function') {
      models = models.map((m) => ({
        ...m,
        contextOptions: computeContextOptions('custom', m.contextWindow, null),
      }))
    }
    return {
      ok: true,
      api: protocol,
      endpoint: url,
      count: models.length,
      models,
    }
  }
  throw new Error(`模型扫描失败：${failures.join('；') || '上游无响应'}`)
}
