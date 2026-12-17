// Orchestration (planner / executor / reviewer) state + preset catalogue manager.
//
// Extracted from server.mjs as a zero-dependency factory: every piece of server-scope state
// (panel-state persistence, route catalogue, thinking-effort ladder, warning sink, fs/path/crypto)
// arrives through `createOrchestrationManager(deps)`, so this module is independently testable.
// server.mjs destructures the public surface below and keeps exposing it to src/mcp/tool-router.mjs
// and src/mcp/tools-schema.mjs exactly as before.
//
//   const {
//     ORCHESTRATION_PRESETS, ORCHESTRATION_ROLE_NAMES,
//     getOrchestrationState, updateOrchestrationState,
//     listOrchestrationPresets, saveOrchestrationPreset, deleteOrchestrationPreset,
//   } = createOrchestrationManager({ fs, path, crypto, STATE_FILE, MAX_HISTORY, ... })

/** Three-stage model: the main model plans, a worker model executes, a reviewer audits. */
export const ORCHESTRATION_ROLE_NAMES = ['planner', 'executor', 'reviewer']
const ORCHESTRATION_ROLE_LABELS = {
  planner: '规划 planner',
  executor: '编码执行 executor',
  reviewer: '审核复核 reviewer',
}
const ORCHESTRATION_MODES = ['auto', 'preset', 'custom']

export const ORCHESTRATION_PRESETS = [
  {
    id: 'auto',
    name: '大模型自主架构',
    description:
      '不固定绑定任何模型：主模型按任务类型、能力边界矩阵与实时额度，为规划/执行/审核三个阶段动态指派通道与模型。',
    badge: '智能',
    mode: 'auto',
    // 仅作参考分工；auto 模式不会把它们写进 roles。
    roles: { planner: null, executor: null, reviewer: null },
  },
  {
    id: 'flagship-balanced',
    name: '旗舰均衡',
    description:
      '规划用 Step-5（12.01 正式版，视觉多模态 + 复杂架构，Token 剪枝 -53%），执行用 deepseek-flash（12.14 V4.1-Flash 并行工具调用，x0.1 高性价比长程 Agent），审核用 GLM-5.4 max（11.23 Loop Transformer 循环推演）严格复核。三者同走 qwenwork 通道，规避未启用通道。',
    badge: '推荐',
    mode: 'preset',
    roles: {
      planner: { route: 'qwenwork', model: 'step-5', thinkingEffort: 'high' },
      executor: { route: 'qwenwork', model: 'deepseek-flash', thinkingEffort: 'high' },
      reviewer: { route: 'qwenwork', model: 'glm-5.4', thinkingEffort: 'max' },
    },
  },
  {
    id: 'fast-frugal',
    name: '极速省积分',
    description:
      '全程走低倍率 Flash 档：规划用 Ling-3.1-Flash（7:1 混合线性注意力，1M 上下文，x0.1），执行用 trae/deepseek-v4.1-flash（x0.06，350k），审核用 qwenwork/deepseek-flash（x0.1，1M）。',
    badge: '省积分',
    mode: 'preset',
    roles: {
      planner: { route: 'qwenwork', model: 'ling-3.1-flash', thinkingEffort: 'high' },
      executor: { route: 'trae', model: 'deepseek-v4.1-flash', thinkingEffort: 'high' },
      reviewer: { route: 'qwenwork', model: 'deepseek-flash', thinkingEffort: 'high' },
    },
  },
  {
    id: 'fullstack-ui',
    name: '全栈前端',
    description:
      '规划交给 MiniMax-M4（12.03 正式版，UI 审美 + 原生多模态，x0.35）把握多文件前端落地，执行用 qwenwork/deepseek-flash（x0.1，1M）写后端/终端，审核复核交给 MiniMax-M4 xhigh 把关（同源异构：与规划同模型、与执行异通道，界面与交互一致性由它终审）。',
    badge: '前端',
    mode: 'preset',
    roles: {
      planner: { route: 'workbuddy', model: 'minimax-m4', thinkingEffort: 'high' },
      executor: { route: 'qwenwork', model: 'deepseek-flash', thinkingEffort: 'high' },
      reviewer: { route: 'workbuddy', model: 'minimax-m4', thinkingEffort: 'xhigh' },
    },
  },
  {
    id: 'deep-repo',
    name: '整仓深水区',
    description:
      '规划用 Kimi K3.1 Pro（10.24 2.8–3T MoE + 1M 跨文件整仓理解，走 workbuddy x0.97 避开 x2.4），执行用 deepseek-flash（x0.1），审核用 GLM-5.4 max。',
    badge: '深水区',
    mode: 'preset',
    roles: {
      planner: { route: 'workbuddy', model: 'kimi-k3.1-pro', thinkingEffort: 'high' },
      executor: { route: 'qwenwork', model: 'deepseek-flash', thinkingEffort: 'high' },
      reviewer: { route: 'qwenwork', model: 'glm-5.4', thinkingEffort: 'max' },
    },
  },
  {
    id: 'zero-cost',
    name: '零积分免费',
    description:
      '三个阶段全部落在 0 积分通道：规划 qwenwork/flash，执行 workbuddy/hy4flash-free，审核 qwenwork/flash xhigh。适合补单测、小改与试错。',
    badge: '0 积分',
    mode: 'preset',
    roles: {
      planner: { route: 'qwenwork', model: 'flash', thinkingEffort: 'high' },
      executor: { route: 'workbuddy', model: 'hy4flash-free', thinkingEffort: 'high' },
      reviewer: { route: 'qwenwork', model: 'flash', thinkingEffort: 'xhigh' },
    },
  },
]

const CUSTOM_PRESET_ID_PATTERN = /[^a-z0-9_-]+/g

/**
 * Create an orchestration manager bound to the server-scope dependencies.
 *
 * @param {object} deps
 * @param {*} deps.fs Node `fs` module (or a compatible stub in tests).
 * @param {*} deps.path Node `path` module.
 * @param {*} deps.crypto Node `crypto` module (used for atomic temp-file names).
 * @param {string} deps.STATE_FILE absolute path to panel-state.json.
 * @param {number} deps.MAX_HISTORY history entry cap.
 * @param {string[]} deps.THINKING_EFFORT_ORDER supported thinking-effort ladder.
 * @param {() => any[]} deps.listRoutes route catalogue supplier.
 * @param {() => object} deps.readPanelState read the panel state document from disk.
 * @param {(state: object) => object} deps.writePanelState persist the panel state document.
 * @param {(context: string, err: *) => void} deps.warnPath structured warning sink.
 */
export function createOrchestrationManager(deps = {}) {
  const {
    fs,
    path,
    crypto,
    STATE_FILE,
    MAX_HISTORY,
    THINKING_EFFORT_ORDER,
    listRoutes,
    readPanelState,
    writePanelState,
    warnPath,
  } = deps

  function defaultOrchestration() {
    return {
      mode: 'auto',
      presetId: 'auto',
      roles: { planner: null, executor: null, reviewer: null },
      updatedAt: null,
    }
  }

  function findOrchestrationPreset(id) {
    if (!id) return null
    const key = String(id).trim().toLowerCase()
    return listOrchestrationPresets().find((p) => p.id === key) || null
  }

  // Stored role spec -> canonical shape, or null when unbound / unusable.
  function normalizeOrchestrationRole(spec) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null
    const route = typeof spec.route === 'string' ? spec.route.trim().toLowerCase() : ''
    const model = typeof spec.model === 'string' ? spec.model.trim() : ''
    if (!route || !model) return null
    const out = { route, model }
    if (typeof spec.thinkingEffort === 'string' && spec.thinkingEffort.trim()) {
      out.thinkingEffort = spec.thinkingEffort.trim().toLowerCase()
    }
    if (spec.contextWindow !== undefined && spec.contextWindow !== null && spec.contextWindow !== '') {
      const cw = Number(spec.contextWindow)
      if (Number.isFinite(cw) && cw > 0) out.contextWindow = Math.round(cw)
    }
    return out
  }

  // Any user-supplied id becomes a safe slug: lower-case `[a-z0-9-_]`, no leading/trailing dashes.
  function slugifyPresetId(value) {
    if (value === undefined || value === null) return ''
    return String(value)
      .trim()
      .toLowerCase()
      .replace(CUSTOM_PRESET_ID_PATTERN, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^[-_]+|[-_]+$/g, '')
      .slice(0, 48)
      .replace(/[-_]+$/g, '')
  }

  // One stored record -> canonical shape, or null when it cannot describe a preset at all.
  function normalizeStoredPreset(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const id = slugifyPresetId(raw.id)
    // `auto` is the built-in "let the main model decide" mode: never overridable, never a custom id.
    if (!id || id === 'auto') return null
    const roles = {}
    let boundRoleCount = 0
    for (const role of ORCHESTRATION_ROLE_NAMES) {
      const spec = raw.roles && typeof raw.roles === 'object' && !Array.isArray(raw.roles) ? raw.roles[role] : null
      roles[role] = normalizeOrchestrationRole(spec)
      if (roles[role]) boundRoleCount += 1
    }
    // A preset without a single bound role is meaningless; drop it instead of showing a dead entry.
    if (!boundRoleCount) return null
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 60) : `自定义预设 ${id}`
    const description = typeof raw.description === 'string' && raw.description.trim()
      ? raw.description.trim().slice(0, 400)
      : '用户自定义编排预设。'
    const badge = typeof raw.badge === 'string' && raw.badge.trim() ? raw.badge.trim().slice(0, 12) : '自定义'
    const overridesBuiltin = raw.overridesBuiltin === true
    const out = { id, name, description, badge, mode: 'preset', roles, custom: true }
    if (overridesBuiltin) out.overridesBuiltin = true
    return out
  }

  function normalizeStoredCustomPresets(raw) {
    if (!Array.isArray(raw)) return []
    const out = []
    const seen = new Set()
    for (const item of raw) {
      const preset = normalizeStoredPreset(item)
      if (!preset || seen.has(preset.id)) continue
      seen.add(preset.id)
      out.push(preset)
    }
    return out
  }

  // Read just the custom-preset records straight off disk. Kept separate from readPanelState() on
  // purpose: readPanelState() normalises `orchestration` through findOrchestrationPreset(), which in
  // turn lists presets - going through readPanelState() here would recurse forever.
  function readStoredCustomPresets() {
    try {
      if (fs.existsSync(STATE_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
        return normalizeStoredCustomPresets(parsed && parsed.customOrchestrationPresets)
      }
    } catch (err) { warnPath('readStoredCustomPresets', err) }
    return []
  }

  // Full preset catalogue: built-ins in their declared order (overridden in place when the user saved
  // a same-id record), then every user-created preset in save order.
  function listOrchestrationPresets() {
    const stored = readStoredCustomPresets()
    const overrides = new Map()
    const additions = []
    for (const item of stored) {
      if (ORCHESTRATION_PRESETS.some((p) => p.id === item.id)) overrides.set(item.id, item)
      else additions.push(item)
    }
    const out = ORCHESTRATION_PRESETS.map((preset) => {
      if (preset.mode === 'auto') return { ...preset, roles: { ...preset.roles } }
      const override = overrides.get(preset.id)
      if (!override) return { ...preset, roles: { ...preset.roles } }
      return {
        ...preset,
        name: override.name || preset.name,
        description: override.description || preset.description,
        roles: { ...override.roles },
        // 仍然是「内置预设，只是被用户改过」：面板据此把按钮显示成「恢复默认」而不是「删除」。
        custom: false,
        overridesBuiltin: true,
      }
    })
    for (const item of additions) out.push({ ...item, roles: { ...item.roles } })
    return out
  }

  // Whatever is on disk must never break the panel: an unusable record degrades to auto.
  function normalizeStoredOrchestration(raw) {
    const base = defaultOrchestration()
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
    const mode = ORCHESTRATION_MODES.includes(String(raw.mode || '')) ? String(raw.mode) : 'auto'
    const roles = {}
    for (const role of ORCHESTRATION_ROLE_NAMES) {
      const spec = raw.roles && typeof raw.roles === 'object' && !Array.isArray(raw.roles) ? raw.roles[role] : null
      roles[role] = normalizeOrchestrationRole(spec)
    }
    const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : null
    if (mode === 'auto') {
      return { mode: 'auto', presetId: 'auto', roles: { planner: null, executor: null, reviewer: null }, updatedAt }
    }
    const preset = findOrchestrationPreset(raw.presetId)
    return { mode, presetId: mode === 'preset' && preset ? preset.id : null, roles, updatedAt }
  }

  // null/undefined = legal ("let the main model decide"); otherwise the route must exist and the
  // model must already be enabled for it — the same "only enabled models can be dispatched" rule
  // as validateWorkerInput(), so a saved role binding is always dispatchable.
  function validateRoleSpec(roleName, spec) {
    const role = ORCHESTRATION_ROLE_NAMES.includes(roleName) ? roleName : String(roleName || 'role')
    const label = ORCHESTRATION_ROLE_LABELS[role] || role
    if (spec === null || spec === undefined) return null
    if (typeof spec !== 'object' || Array.isArray(spec)) {
      return `${label}：角色设定必须是 { route, model, thinkingEffort?, contextWindow? } 对象或 null`
    }
    const route = typeof spec.route === 'string' ? spec.route.trim().toLowerCase() : ''
    const model = typeof spec.model === 'string' ? spec.model.trim() : ''
    if (!route) return `${label}：缺少 route`
    if (!model) return `${label}：缺少 model`
    if (route === 'auto') return `${label}：route 不能是 'auto'；该阶段交给大模型自主选择时请传 null`
    let routes = []
    try { routes = listRoutes() } catch (err) {
      // A degraded route catalogue cannot validate a binding; leave it to the worker as unknown.
      void err
      routes = []
    }
    const target = routes.find((r) => r && String(r.route || '').toLowerCase() === route)
    if (!target) return `${label}：通道 '${route}' 不存在或当前不可用`
    if (Array.isArray(target.models)) {
      // A metadata-degraded route cannot answer "was this model enabled?", so leave it to the worker.
      const canJudge = target.models.length > 0 || !target.metadataDegraded
      const known = target.models.some((m) => m && m.id === model)
      if (canJudge && !known) {
        return `${label}：模型 '${model}' 未在通道 '${route}' 中启用，请先在「账号与模型」中启用后再编排。`
      }
    }
    if (spec.thinkingEffort !== undefined && spec.thinkingEffort !== null && spec.thinkingEffort !== '') {
      if (typeof spec.thinkingEffort !== 'string') return `${label}：thinkingEffort 必须是字符串`
      const effort = spec.thinkingEffort.trim().toLowerCase()
      if (effort && !THINKING_EFFORT_ORDER.includes(effort)) {
        return `${label}：thinkingEffort '${spec.thinkingEffort}' 不受支持（可用：${THINKING_EFFORT_ORDER.join(' / ')}）`
      }
    }
    if (spec.contextWindow !== undefined && spec.contextWindow !== null && spec.contextWindow !== '') {
      const cw = Number(spec.contextWindow)
      if (!Number.isFinite(cw) || cw <= 0) return `${label}：contextWindow 必须是正整数（tokens）`
      if (target.supportsContextOverride === false) return `${label}：通道 '${route}' 不支持自定义上下文窗口`
    }
    return null
  }

  // Public read model for tools/panel: adds preset name & binding count on top of the stored record.
  function getOrchestrationState() {
    let stored = null
    try { stored = readPanelState().orchestration } catch (err) { warnPath('getOrchestrationState', err) }
    const orchestration = normalizeStoredOrchestration(stored)
    const preset = findOrchestrationPreset(orchestration.presetId)
    const boundRoleCount = ORCHESTRATION_ROLE_NAMES.filter((r) => !!orchestration.roles[r]).length
    return {
      mode: orchestration.mode,
      presetId: orchestration.presetId,
      presetName: preset ? preset.name : null,
      roles: orchestration.roles,
      boundRoleCount,
      autoByModel: orchestration.mode === 'auto',
      updatedAt: orchestration.updatedAt,
    }
  }

  // Persist a new orchestration record. `presetId` applies that preset's roles, `mode: 'auto'`
  // clears every binding, explicit planner/executor/reviewer entries (null allowed) override.
  function updateOrchestrationState(patch) {
    const input = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
    const warnings = []
    const current = getOrchestrationState()
    let mode = current.mode
    let presetId = current.presetId
    let roles = { ...current.roles }
    let appliedPreset = null

    const wantsMode = input.mode !== undefined && input.mode !== null && input.mode !== ''
    let requestedMode = null
    if (wantsMode) {
      requestedMode = String(input.mode).trim().toLowerCase()
      if (!ORCHESTRATION_MODES.includes(requestedMode)) {
        throw new Error(`未知编排模式 '${input.mode}'（可用：${ORCHESTRATION_MODES.join(' / ')}）`)
      }
    }

    if (input.presetId !== undefined && input.presetId !== null && input.presetId !== '') {
      const preset = findOrchestrationPreset(input.presetId)
      if (!preset) {
        throw new Error(
          `未知编排预设 '${input.presetId}'（可用：${listOrchestrationPresets().map((p) => p.id).join('、')}）`,
        )
      }
      appliedPreset = preset
      mode = preset.mode === 'auto' ? 'auto' : 'preset'
      presetId = preset.mode === 'auto' ? 'auto' : preset.id
      roles = {}
      for (const role of ORCHESTRATION_ROLE_NAMES) {
        roles[role] = normalizeOrchestrationRole(preset.roles ? preset.roles[role] : null)
        // A preset may reference a model the user has meanwhile disabled: keep the preset but warn,
        // so the panel can show "先启用该模型" instead of failing the whole switch.
        const err = validateRoleSpec(role, roles[role])
        if (err) warnings.push(`${err}（预设 ${preset.id} 已保存；派单前请先启用该模型或换用其它预设）`)
      }
    }

    if (requestedMode === 'auto') {
      mode = 'auto'
      presetId = 'auto'
      roles = { planner: null, executor: null, reviewer: null }
    } else if (requestedMode === 'preset') {
      if (!appliedPreset) {
        const preset = findOrchestrationPreset(presetId)
        if (!preset || preset.mode === 'auto') {
          const ids = listOrchestrationPresets().filter((p) => p.mode !== 'auto').map((p) => p.id).join('、')
          throw new Error(`preset 模式需要指定 presetId（可用：${ids}）`)
        }
        appliedPreset = preset
        presetId = preset.id
        roles = {}
        for (const role of ORCHESTRATION_ROLE_NAMES) {
          roles[role] = normalizeOrchestrationRole(preset.roles ? preset.roles[role] : null)
          const err = validateRoleSpec(role, roles[role])
          if (err) warnings.push(`${err}（预设 ${preset.id} 已保存；派单前请先启用该模型或换用其它预设）`)
        }
      }
      mode = 'preset'
    } else if (requestedMode === 'custom') {
      mode = 'custom'
      presetId = null
    }

    // Explicit role bindings: accept them from `roles: {...}` and/or top-level planner/executor/reviewer.
    const rolePatch = {}
    if (input.roles && typeof input.roles === 'object' && !Array.isArray(input.roles)) {
      for (const role of ORCHESTRATION_ROLE_NAMES) {
        if (Object.prototype.hasOwnProperty.call(input.roles, role)) rolePatch[role] = input.roles[role]
      }
    }
    for (const role of ORCHESTRATION_ROLE_NAMES) {
      if (Object.prototype.hasOwnProperty.call(input, role)) rolePatch[role] = input[role]
    }
    const patchedRoles = Object.keys(rolePatch)
    if (patchedRoles.length) {
      const errors = []
      const nextRoles = { ...roles }
      for (const role of patchedRoles) {
        const err = validateRoleSpec(role, rolePatch[role])
        if (err) errors.push(err)
        else nextRoles[role] = normalizeOrchestrationRole(rolePatch[role])
      }
      if (errors.length) throw new Error(errors.join('；'))
      const anyBound = ORCHESTRATION_ROLE_NAMES.some((r) => !!nextRoles[r])
      if (mode === 'auto' && anyBound) {
        if (requestedMode === 'auto') {
          throw new Error('mode=auto 与固定角色设定冲突：auto 由大模型自主编排，请改用 mode=custom 或省略 mode')
        }
        mode = 'custom'
        presetId = null
      } else if (mode !== 'auto' && appliedPreset && requestedMode !== 'preset') {
        // 预设被手工改过就不再等于预设本身，按自定义绑定记账，免得面板把差异显示成预设。
        mode = 'custom'
        presetId = null
      }
      roles = nextRoles
    }

    const allUnbound = ORCHESTRATION_ROLE_NAMES.every((r) => !roles[r])
    if (allUnbound && mode !== 'auto') {
      mode = 'auto'
      presetId = 'auto'
      roles = { planner: null, executor: null, reviewer: null }
    }
    if (mode === 'preset' && !findOrchestrationPreset(presetId)) {
      mode = allUnbound ? 'auto' : 'custom'
      presetId = mode === 'auto' ? 'auto' : null
    }

    const saved = {
      mode,
      presetId: mode === 'auto' ? 'auto' : (mode === 'preset' ? presetId : null),
      roles: {
        planner: roles.planner || null,
        executor: roles.executor || null,
        reviewer: roles.reviewer || null,
      },
      updatedAt: new Date().toISOString(),
    }
    const state = readPanelState()
    state.orchestration = saved
    writePanelState(state)
    return { ok: true, orchestration: getOrchestrationState(), warnings }
  }

  // Save a preset. A built-in id (never `auto`) is stored as an override record - the constant stays
  // untouched - while a fresh id creates a preset of the user's own. Roles left out fall back to
  // "whatever this preset already had" (override) / "the current bindings" (new preset), so the panel
  // can save the live orchestration with one click. `apply !== false` also switches the current
  // orchestration onto the saved preset.
  function saveOrchestrationPreset(input) {
    const args = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
    const requestedRaw = args.presetId === undefined || args.presetId === null ? '' : String(args.presetId).trim()
    const requestedId = slugifyPresetId(requestedRaw)
    if (requestedId === 'auto') {
      throw new Error("'auto'（大模型自主架构）是内置模式，不能保存成预设；请换一个预设 id")
    }
    const stored = readStoredCustomPresets()
    const builtin = requestedId
      ? ORCHESTRATION_PRESETS.find((p) => p.id === requestedId && p.mode !== 'auto') || null
      : null
    const previous = requestedId ? stored.find((p) => p.id === requestedId) || null : null

    // No id at all = a brand-new preset. `custom-<timestamp>` can neither shadow a built-in nor an
    // existing user preset, and stays inside the safe-slug alphabet.
    let presetId = requestedId
    if (!presetId) {
      let stamp = Date.now()
      while (
        stored.some((p) => p.id === `custom-${stamp}`)
        || ORCHESTRATION_PRESETS.some((p) => p.id === `custom-${stamp}`)
      ) {
        stamp += 1
      }
      presetId = `custom-${stamp}`
    }

    const requestedName = typeof args.name === 'string' ? args.name.trim() : ''
    const name = (requestedName || (builtin ? builtin.name : (previous ? previous.name : ''))).slice(0, 60)
    if (!name) throw new Error('新建编排预设需要名称：请传 presetName（或 name）')

    const requestedDesc = typeof args.description === 'string' ? args.description.trim() : ''
    const description = (
      requestedDesc
      || (builtin ? builtin.description : (previous ? previous.description : ''))
      || `用户自定义编排预设（${presetId}）。`
    ).slice(0, 400)
    const requestedBadge = typeof args.badge === 'string' ? args.badge.trim() : ''
    const badge = (
      requestedBadge
      || (builtin ? builtin.badge : (previous ? previous.badge : '自定义'))
      || '自定义'
    ).slice(0, 12)

    const providedRoles = args.roles && typeof args.roles === 'object' && !Array.isArray(args.roles) ? args.roles : null
    // 新预设且没给角色时，把当前正在用的绑定存成预设（「把当前编排保存为预设」）。
    const currentRoles = getOrchestrationState().roles || {}
    const saveWarnings = []
    const roles = {}
    let boundRoleCount = 0
    for (const role of ORCHESTRATION_ROLE_NAMES) {
      let fallback = null
      if (previous && previous.roles) fallback = previous.roles[role]
      else if (builtin && builtin.roles) fallback = builtin.roles[role]
      else fallback = currentRoles[role] || null
      const supplied = providedRoles && Object.prototype.hasOwnProperty.call(providedRoles, role)
        ? providedRoles[role]
        : fallback
      // An unusable binding is a warning, not a rejection: the preset is still worth saving (the panel
      // shows "先启用该模型"), exactly like switching to a preset whose model got disabled meanwhile.
      const err = validateRoleSpec(role, supplied)
      if (err) saveWarnings.push(`${err}（预设 ${presetId} 仍已保存；派单前请先启用该模型或改用其它预设）`)
      roles[role] = normalizeOrchestrationRole(supplied)
      if (roles[role]) boundRoleCount += 1
    }
    if (!boundRoleCount) {
      throw new Error(`预设「${name}」至少要绑定一个角色（planner / executor / reviewer）`)
    }

    const record = normalizeStoredPreset({
      id: presetId,
      name,
      description,
      badge,
      mode: 'preset',
      roles,
      custom: true,
      overridesBuiltin: !!builtin,
    })
    if (!record) throw new Error(`无法保存预设「${name}」：角色绑定全部不可用`)

    const state = readPanelState()
    const records = Array.isArray(state.customOrchestrationPresets) ? state.customOrchestrationPresets.slice() : []
    const at = records.findIndex((p) => p.id === presetId)
    if (at >= 0) records[at] = record
    else records.push(record)
    state.customOrchestrationPresets = records
    writePanelState(state)

    const apply = args.apply !== false
    const warnings = []
    let orchestration = getOrchestrationState()
    if (apply) {
      const applied = updateOrchestrationState({ mode: 'preset', presetId })
      orchestration = applied.orchestration || orchestration
      if (Array.isArray(applied.warnings)) warnings.push(...applied.warnings)
    } else {
      warnings.push(...saveWarnings)
    }
    return {
      ok: true,
      presetId,
      preset: record,
      applied: apply,
      overridesBuiltin: !!builtin,
      orchestration,
      warnings,
    }
  }

  // Drop a saved preset record. For a built-in id that means "restore the shipped default"; for a
  // user-created preset it means "delete". If the preset was the active one, the live orchestration is
  // moved back onto the built-in default (restore) or onto `custom` keeping today's roles (delete),
  // so nobody's stage bindings vanish because a preset record was removed.
  function deleteOrchestrationPreset(presetId) {
    const requested = presetId === undefined || presetId === null ? '' : String(presetId).trim()
    const id = slugifyPresetId(requested)
    if (!id) throw new Error('delete_preset 需要 presetId')
    if (id === 'auto') {
      throw new Error("'auto'（大模型自主架构）是内置模式，不能删除；如需清空固定绑定请用 action=reset_auto")
    }
    const builtin = ORCHESTRATION_PRESETS.find((p) => p.id === id && p.mode !== 'auto') || null
    const state = readPanelState()
    const before = Array.isArray(state.customOrchestrationPresets) ? state.customOrchestrationPresets.slice() : []
    const after = before.filter((p) => p.id !== id)
    const removed = after.length !== before.length
    if (!removed && !builtin) {
      throw new Error(`未知编排预设 '${presetId}'（可用：${listOrchestrationPresets().map((p) => p.id).join('、')}）`)
    }
    // Read the active record BEFORE the write: once the record is gone, normalizeStoredOrchestration()
    // can no longer resolve `presetId`, which would hide the fact that the deleted preset was in use.
    const activeBefore = getOrchestrationState()
    if (removed) {
      state.customOrchestrationPresets = after
      writePanelState(state)
    }
    const wasActive = activeBefore.mode === 'preset' && activeBefore.presetId === id
    const warnings = []
    if (wasActive) {
      const next = builtin
        ? updateOrchestrationState({ mode: 'preset', presetId: id })
        : updateOrchestrationState({ mode: 'custom' })
      if (Array.isArray(next.warnings)) warnings.push(...next.warnings)
    }
    return {
      ok: true,
      presetId: id,
      // removed: 磁盘上的用户记录被删掉了（内置预设没被覆写时为 false）
      removed,
      // restored: 内置预设且确实撤掉了覆写 -> 等于「恢复默认」
      restored: !!(removed && builtin),
      // applied: 当前编排原本正用着这个预设，已随之切走 / 同步回默认
      applied: wasActive,
      orchestration: getOrchestrationState(),
      warnings,
    }
  }

  return {
    ORCHESTRATION_PRESETS,
    ORCHESTRATION_ROLE_NAMES,
    ORCHESTRATION_MODES,
    getOrchestrationState,
    updateOrchestrationState,
    listOrchestrationPresets,
    saveOrchestrationPreset,
    deleteOrchestrationPreset,
    findOrchestrationPreset,
    defaultOrchestration,
    normalizeOrchestrationRole,
    normalizeStoredPreset,
    normalizeStoredCustomPresets,
    normalizeStoredOrchestration,
    slugifyPresetId,
    readStoredCustomPresets,
    validateRoleSpec,
  }
}
