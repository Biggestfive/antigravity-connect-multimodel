// MCP tool dispatch tree for the neon-dsh server.
//
// `callTool(name, args)` - one branch per tool of src/mcp/tools-schema.mjs - lived inline in
// server.mjs and is moved here verbatim: every branch, error string, isError flag and
// structuredContent shape is unchanged, so the panel / CLI / MCP hosts see the same answers.
//
// server.mjs instantiates the factory once:
//
//   const { callTool } = createToolRouter({ ...serverScope, ...dispatcherSurface })
//
// Every tool - including the four that used to bypass this router through a `callHostTool`
// backdoor - is now answered here. The host injects the concrete dependencies rather than a
// catch-all dispatcher:
//   multimodel_pipeline     registers a `kind: 'pipeline'` live job and drives
//                           src/jobs/pipeline-runner.mjs through `normalizePipelineSpec` / `runPipeline`
//                           plus the three stage executors and `persistJob`, all from `deps`.
//   deepseek_manage_models  delegates to `getRouteCatalog` / `setRouteEnabledModels`.
//   deepseek_accounts       delegates to the account-manager surface in `deps`, including
//                           `accountsOpenBrowser` for its `open_browser` action.
//   neon_dsh_state          `accountsOpenBrowser` app-only fallback lives in the same tree below.
//
// scripts/test-v19.mjs §1 and scripts/test-accounts-auth.mjs §4 pin these branches by scanning
// server.mjs TOGETHER with this file, so no tool's ownership is locked to a single file.

// The live check-in probe is imported directly (not only through `deps`): `probe: true` on
// `checkinStatus` must work on a host that has not yet wired `getCheckinStatusReport` through
// createAccountManager(). The module is pure node-builtins, so this adds no startup cost.
import { probeCheckinStatus } from '../accounts/connector-auth.mjs'

export function createToolRouter(deps = {}) {
  const {
    newJobId,
    registerJob,
    finishJob,
    storeJobResult,
    cancelJobDeep,
    summarizeTask,
    recordDispatchHistory,
    jobsSnapshot,
    getJobPublicById,
    waitForJob,
    ACTIVE_JOBS,
    JOB_RESULTS,
    // Pipeline engine + stage executors + job persistence (previously reached through the
    // `callHostTool` backdoor). Every one is injected by server.mjs.
    normalizePipelineSpec,
    runPipeline,
    persistJob,
    runPipelineSingleStage,
    runPipelineParallelStage,
    runPipelineVerifyStage,
    warnPath,
    ROUTE_HEALTH,
    listRoutes,
    readPanelState,
    writePanelState,
    describeRuntime,
    getOrchestrationState,
    updateOrchestrationState,
    // 预设目录不再直接读内置常量：listOrchestrationPresets() 会叠加用户自建/覆写记录。
    listOrchestrationPresets,
    saveOrchestrationPreset,
    deleteOrchestrationPreset,
    ORCHESTRATION_ROLE_NAMES,
    buildUsageStats,
    getQuota,
    getRouteCatalog,
    setRouteEnabledModels,
    checkConnectors,
    updateConnectors,
    runSyncRoutes,
    // 直连连接器刷新模型目录（src/routes/connector-catalog-refresh.mjs，经 server.mjs 注入）。
    // 可选依赖：旧宿主未传入时 refreshRouteModels 照旧走本地同步 / channels.json 重载。
    refreshConnectorModels,
    listCustomProviders,
    scanCustomProvider,
    saveCustomProvider,
    deleteCustomProvider,
    collectAccounts,
    saveApiKey,
    qwenworkLogin,
    switchQwenworkAccount,
    removeAccount,
    launchLogin,
    saveConnectorCredential,
    accountsOAuthStart,
    accountsOAuthPoll,
    accountsSyncDesktop,
    accountsOpenBrowser,
    checkinHome,
    getCheckinStatus,
    // Injected by server.mjs (the account-manager surface). Optional on purpose: an older host
    // that does not pass it still gets `probe` support through the direct probeCheckinStatus
    // import, so the panel never has to know which one it is talking to.
    getCheckinStatusReport,
    runAllCheckins,
    toFiniteNumber,
    normalizeFallbackInput,
    normalizeParallelTasks,
    validateWorkerInput,
    runWorkerWithFallback,
    runParallelTasks,
  } = deps

  // Non-fatal degraded-path warning. The host injects `warnPath`; standalone unit tests may omit
  // it, in which case the warning is still made observable on stderr instead of vanishing.
  const reportWarn = (context, err) => {
    if (typeof warnPath === 'function') { warnPath(context, err); return }
    try {
      process.stderr.write(`[tool-router] ${JSON.stringify({
        event: 'path-warning', context,
        message: String((err && err.message) || err || ''),
        at: new Date().toISOString(),
      })}\n`)
    } catch (writeError) {
      // stderr closed during shutdown; the failure is deliberately noted, not swallowed.
      void writeError
    }
  }

  /**
   * True when a verify command was actually supplied (string, non-empty array, or a
   * `{ argv: [...] }` / `{ cmd: [...] }` parameterized command). Mirrors the dispatcher helper so
   * the race gate judges exactly what the worker layer would run.
   */
  function hasVerifyCommand(verifyCmd) {
    if (verifyCmd === undefined || verifyCmd === null) return false
    if (Array.isArray(verifyCmd)) return verifyCmd.length > 0
    if (typeof verifyCmd === 'string') return verifyCmd.trim() !== ''
    if (typeof verifyCmd === 'object') {
      if (Array.isArray(verifyCmd.argv)) return verifyCmd.argv.length > 0
      if (Array.isArray(verifyCmd.cmd)) return verifyCmd.cmd.length > 0
      return typeof verifyCmd.cmd === 'string' && verifyCmd.cmd.trim() !== ''
    }
    return false
  }

  /**
   * Best-effort credit multiplier lookup for one route/model pair. Reads the already-loaded route
   * catalogue first and falls back to the full catalog; an unknown model returns null (never a
   * false rejection) — the hard ban on official paid routes does not depend on this lookup.
   */
  function lookupModelMultiplier(route, model) {
    const routeKey = String(route || '').trim().toLowerCase()
    const modelId = String(model || '').trim()
    if (!routeKey || routeKey === 'auto' || !modelId) return null
    const pick = (models) => {
      if (!Array.isArray(models)) return null
      const hit = models.find((m) => m && String(m.id || '') === modelId)
      if (!hit) return null
      const raw = typeof hit.multiplier === 'number'
        ? hit.multiplier
        : typeof hit.creditMultiplier === 'number' ? hit.creditMultiplier : null
      return typeof raw === 'number' && Number.isFinite(raw) ? raw : null
    }
    try {
      const routes = typeof listRoutes === 'function' ? listRoutes() : []
      const entry = Array.isArray(routes)
        ? routes.find((r) => r && String(r.route || '').toLowerCase() === routeKey)
        : null
      const fromRoutes = entry ? pick(entry.models) : null
      if (fromRoutes !== null) return fromRoutes
    } catch (err) {
      // Route catalogue lookup degraded; fall through to the model manager catalogue.
      reportWarn('lookupModelMultiplier.listRoutes', err)
    }
    try {
      if (typeof getRouteCatalog === 'function') {
        const catalog = getRouteCatalog(routeKey)
        const fromCatalog = catalog ? pick(catalog.models) : null
        if (fromCatalog !== null) return fromCatalog
      }
    } catch (err) {
      // Model-manager catalogue lookup degraded; no multiplier can be determined.
      reportWarn('lookupModelMultiplier.getRouteCatalog', err)
    }
    return null
  }

  /**
   * Refresh the model catalog of one route according to its channel type:
   * - custom-api: rescan the upstream /models endpoint and merge the result into the saved
   *   provider. User-added models are preserved, newly discovered models are appended and are
   *   NOT auto-enabled (avoiding accidental TTS/image models), and the stored API key is kept.
   * - workbuddy / trae (route yml backed by the model manager): first ask the connector itself for
   *   its latest catalog (source: 'connector_live'); when that misses, fall back to syncing the
   *   desktop route catalog and report `liveError`.
   * - other channels (defaultModels channels and official apikey/account routes): qwenwork also
   *   tries the live connector first, otherwise reload the local channels.json route list and
   *   report the current catalog.
   */
  async function refreshRouteModels(route) {
    const key = String(route || '').trim().toLowerCase()
    if (!key) throw new Error('route is required')
    const meta = listRoutes().find((r) => String(r.route || '').toLowerCase() === key)
    if (!meta) throw new Error(`unknown route: ${key}`)

    if (meta.kind === 'custom-api') {
      const scanned = await scanCustomProvider({ route: key })
      const existing = listCustomProviders().find((p) => p.route === key)
      if (!existing) throw new Error(`custom provider '${key}' not found`)
      const existingModels = Array.isArray(existing.models) ? existing.models : []
      const scannedModels = Array.isArray(scanned && scanned.models) ? scanned.models : []
      const existingIds = new Set(existingModels.map((m) => String((m && m.id) || '')).filter(Boolean))
      const scanById = new Map()
      for (const m of scannedModels) {
        const id = String((m && m.id) || '')
        if (id) scanById.set(id, m)
      }
      // Refresh metadata of existing models from the scan while keeping their enabled state.
      const mergedModels = existingModels.map((m) => {
        const id = String((m && m.id) || '')
        const fresh = scanById.get(id)
        if (!fresh) return { ...m }
        return {
          ...m,
          ...fresh,
          ...(m && m.enabled !== undefined ? { enabled: m.enabled } : {}),
        }
      })
      const addedModels = []
      for (const [id, m] of scanById) {
        if (existingIds.has(id)) continue
        existingIds.add(id)
        addedModels.push(id)
        mergedModels.push({ ...m })
      }
      let enabledModelIds = Array.isArray(existing.enabledModelIds) ? [...existing.enabledModelIds] : []
      if (!enabledModelIds.length && mergedModels.length) enabledModelIds = [String(mergedModels[0].id)]
      const saved = saveCustomProvider({
        route: key,
        displayName: existing.displayName,
        api: existing.api,
        baseURL: existing.baseURL,
        models: mergedModels,
        enabledModelIds,
        modelSettings: existing.modelSettings,
      })
      return {
        ok: true,
        route: key,
        source: 'custom_api_scan',
        refreshed: true,
        scannedCount: scannedModels.length,
        addedModels,
        addedCount: addedModels.length,
        removedCount: 0,
        totalCatalog: mergedModels.length,
        models: (saved && saved.catalog && saved.catalog.models) || mergedModels,
        catalog: (saved && saved.catalog) || null,
        routes: (saved && saved.routes) || listRoutes(),
      }
    }

    if (meta.supportsModelManager && meta.modelManagerMode !== 'defaultModels') {
      // 直连优先：连接器自己报的目录才是最新的；命中即写回 routes/<route>.yml 并直接读回目录。
      const live = typeof refreshConnectorModels === 'function' ? await refreshConnectorModels(key) : null
      if (live && live.ok) {
        const catalog = getRouteCatalog(key)
        const liveModels = (catalog && catalog.models) || []
        return {
          ok: true,
          route: key,
          source: 'connector_live',
          refreshed: true,
          addedModels: live.addedModels || [],
          addedCount: live.addedCount || 0,
          removedCount: live.removedCount || 0,
          totalCatalog: liveModels.length,
          models: liveModels,
          catalog,
          routes: listRoutes(),
        }
      }
      let beforeIds = new Set()
      try {
        const before = getRouteCatalog(key)
        beforeIds = new Set(
          (Array.isArray(before && before.models) ? before.models : [])
            .map((m) => String((m && m.id) || ''))
            .filter(Boolean),
        )
      } catch {
        beforeIds = new Set()
      }
      const sync = await runSyncRoutes({ dryRun: false, discover: false })
      const catalog = getRouteCatalog(key)
      const newModels = Array.isArray(catalog && catalog.models) ? catalog.models : []
      const newIds = new Set(newModels.map((m) => String((m && m.id) || '')).filter(Boolean))
      const addedModels = [...newIds].filter((id) => !beforeIds.has(id))
      let removedCount = 0
      for (const id of beforeIds) {
        if (!newIds.has(id)) removedCount += 1
      }
      return {
        ok: true,
        route: key,
        source: 'sync_routes',
        refreshed: true,
        syncOk: !!(sync && sync.ok),
        addedModels,
        addedCount: addedModels.length,
        removedCount,
        totalCatalog: newModels.length,
        models: newModels,
        catalog,
        routes: listRoutes(),
        liveError: (live && live.error) || null,
      }
    }

    // QwenWork 等固定目录通道同样可以直连连接器取最新目录；未命中则照旧重载本地 channels.json。
    let live = null
    if (key === 'qwenwork' && typeof refreshConnectorModels === 'function') {
      live = await refreshConnectorModels(key)
      if (live && live.ok) {
        const routes = listRoutes()
        const catalog = getRouteCatalog(key)
        const liveModels = (catalog && catalog.models) || []
        return {
          ok: true,
          route: key,
          source: 'connector_live',
          refreshed: true,
          addedModels: live.addedModels || [],
          addedCount: live.addedCount || 0,
          removedCount: live.removedCount || 0,
          totalCatalog: liveModels.length,
          models: liveModels,
          catalog,
          routes,
        }
      }
    }

    const routes = listRoutes()
    let catalog = null
    let models = []
    if (meta.supportsModelManager) {
      catalog = getRouteCatalog(key)
      models = Array.isArray(catalog && catalog.models) ? catalog.models : []
    } else {
      models = (Array.isArray(meta.models) ? meta.models : []).map((m) => ({ ...m, enabled: true }))
    }
    return {
      ok: true,
      route: key,
      source: 'channels.json',
      refreshed: false,
      addedModels: [],
      addedCount: 0,
      removedCount: 0,
      totalCatalog: models.length,
      models,
      catalog: catalog || null,
      routes,
      liveError: (live && live.error) || null,
    }
  }

  /**
   * Best-of-N pre-flight gate. Returns the rejection message, or null when the batch may run.
   *
   * 1. A race needs an objective referee: without any verifyCmd nothing can decide which branch won.
   * 2. Racing costs N attempts, so by default only free / low-multiplier non-official channels may
   *    take part; official paid routes and creditMultiplier > 1 models need an explicit opt-in.
   */
  function raceGuardError(tasks, allowPaidInRace) {
    const list = Array.isArray(tasks) ? tasks : []
    if (!list.some((task) => hasVerifyCommand(task && task.verifyCmd))) {
      return 'race 模式必须提供 verifyCmd 作为客观裁判：请在顶层 verifyCmd 或 tasks[i].verifyCmd 传入宿主侧验证命令（字符串或字符串数组），否则无法判定哪个分支先胜出。'
    }
    if (allowPaidInRace === true) return null
    const blocked = []
    list.forEach((task, i) => {
      const routeKey = String((task && task.route) || '').trim().toLowerCase()
      const label = `tasks[${i}]${task && task.id ? `(${task.id})` : ''}`
      if (routeKey === 'apikey' || routeKey === 'account') {
        blocked.push(`${label} 使用官方付费通道 ${routeKey}`)
        return
      }
      const multiplier = lookupModelMultiplier(task && task.route, task && task.model)
      if (multiplier !== null && multiplier > 1) {
        blocked.push(`${label} 模型 ${task.model} 倍率 x${multiplier} > 1`)
      }
    })
    if (!blocked.length) return null
    return `race 模式默认仅允许免费/低倍率非官方通道：${blocked.join('；')}。请改用免费/低倍率通道，或显式传 allowPaidInRace: true 放开（等于同意为 N 路并发付费）。`
  }

  /**
   * Dispatch one MCP `tools/call`. Never throws for a tool-level failure: every problem comes back
   * as `{ content, isError: true }` so the host renders it as a message, not a protocol error.
   *
   * @param {string} name tool name from src/mcp/tools-schema.mjs
   * @param {object} [args] tool arguments (already defaulted to {} by the caller)
   * @returns {Promise<{content: Array<object>, structuredContent?: object, isError: boolean}>}
   */
  async function callTool(name, args = {}) {
    if (name === 'multimodel_pipeline') {
      let spec = null
      try {
        spec = normalizePipelineSpec(args)
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
      const jobId = newJobId()
      // A pipeline is a live job of its own kind: it has no child process (its stages spawn worker
      // sub-jobs, tracked in `subJobIds`), and its progress is reported through `lastEvent` /
      // `stageIndex` / `stageResults` so multimodel_jobs can follow it like any other job.
      const job = registerJob({
        jobId,
        kind: 'pipeline',
        role: null,
        route: 'pipeline',
        model: null,
        workDir: spec.defaultWorkDir || null,
        taskSummary: `流水线「${spec.name}」 (${spec.stages.length} 个阶段)`,
        startedAtMs: Date.now(),
        startedAt: new Date().toISOString(),
        status: 'running',
        toolCalls: 0,
        lastEvent: '流水线已提交',
        sessionId: null,
        child: null,
        statusFile: null,
        pipelineName: spec.name,
        stageIndex: 0,
        stageTotal: spec.stages.length,
        stageResults: [],
        subJobIds: [],
      })
      const reportWarn = (context, err) => {
        if (typeof warnPath === 'function') warnPath(context, err)
      }
      const runPipelineJob = async () => {
        try {
          const summary = await runPipeline({
            spec,
            job,
            isCancelled: () => {
              const live = ACTIVE_JOBS.get(jobId)
              return !!(live && (live.cancelled || live.status === 'cancelled'))
            },
            runSingle: (stageArgs) => runPipelineSingleStage({ ...stageArgs, job }),
            runParallel: (stageArgs) => runPipelineParallelStage({ ...stageArgs, job }),
            runVerify: (stageArgs) => runPipelineVerifyStage(stageArgs),
          })
          const report = { ...summary, jobId, kind: 'pipeline', route: 'pipeline' }
          // Surface WHICH stage failed at the top level: the caller should not have to walk the stage
          // graph to find out why the whole pipeline came back ok:false.
          if (summary.ok !== true && !report.error) {
            const failedStage = (Array.isArray(summary.stages) ? summary.stages : [])
              .find((stage) => stage && stage.ok === false)
            if (failedStage) {
              report.error = `流水线阶段「${failedStage.name || failedStage.id}」失败：${failedStage.error || 'unknown error'}`
            } else {
              report.error = summary.cancelled ? 'pipeline cancelled' : 'pipeline failed'
            }
          }
          storeJobResult(jobId, report)
          finishJob(jobId, summary.cancelled ? 'cancelled' : (summary.ok ? 'done' : 'failed'), report)
          // finishJob() persists the finished snapshot already; persist again so the report carries
          // the completed stage graph even when the job had been closed by an earlier attempt.
          try { persistJob(job, report) } catch (e) { reportWarn('pipeline.persistJob', e) }
          return report
        } catch (err) {
          const errorReport = {
            ok: false,
            cancelled: false,
            jobId,
            kind: 'pipeline',
            route: 'pipeline',
            pipelineName: spec.name,
            stagesTotal: spec.stages.length,
            stagesCompleted: 0,
            failedStageId: null,
            durationMs: 0,
            toolCalls: 0,
            changed: [],
            stages: [],
            error: String(err && err.message || err),
          }
          try { storeJobResult(jobId, errorReport) } catch (e) { reportWarn('pipeline.storeErrorResult', e) }
          try { finishJob(jobId, 'failed', errorReport) } catch (e) { reportWarn('pipeline.finishFailed', e) }
          try { persistJob(job, errorReport) } catch (e) { reportWarn('pipeline.persistErrorReport', e) }
          return errorReport
        }
      }
      if (args.async === true) {
        runPipelineJob().catch(() => {})
        const res = {
          ok: true,
          async: true,
          jobId,
          kind: 'pipeline',
          name: spec.name,
          stagesTotal: spec.stages.length,
          status: 'running',
          hint: `流水线已在后台异步启动（jobId=${jobId}，共 ${spec.stages.length} 个阶段）。请使用 multimodel_jobs action=wait（分段等待，默认 120s，最大 150s）或 action=status/result 获取阶段进度与最终汇总。`,
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: false,
        }
      }
      const report = await runPipelineJob()
      return {
        content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
        structuredContent: report,
        isError: report.ok === false,
      }
    }
    if (name === 'deepseek_manage_models') {
      try {
        let res
        if (args.action === 'refresh') {
          res = await refreshRouteModels(args.route)
        } else if (args.action === 'set') {
          res = setRouteEnabledModels(args.route, args.enabledModelIds, args.modelSettings)
        } else {
          res = getRouteCatalog(args.route)
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: false,
        }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (name === 'deepseek_accounts') {
      const action = String(args.action || 'list')
      try {
        if (action === 'add_apikey') {
          const res = { action, ...saveApiKey(args.apiKey) }
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
        }
        if (action === 'qwenwork_pat') {
          const res = { action, ...(await qwenworkLogin({ siteId: args.siteId, pat: args.pat })) }
          return {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
            isError: !res.ok,
          }
        }
        // Manual QwenWork account switch (same helper the app-only action uses).
        if (action === 'qwenwork_switch') {
          const res = await switchQwenworkAccount({ siteId: args.siteId, accountId: args.accountId })
          return {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
            isError: !res.ok,
          }
        }
        // Remove one account from a WorkBuddy / Trae / QwenWork channel.
        if (action === 'remove_account') {
          const res = await removeAccount({ route: args.route, accountId: args.accountId, userId: args.userId, siteId: args.siteId })
          return {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
            isError: !res.ok,
          }
        }
        if (action === 'launch_login') {
          const res = { action, ...(await launchLogin({ route: args.route })) }
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
        }
        // Native sign-in (no DSH desktop), mirroring the neon_dsh_state app-only actions.
        if (action === 'oauth_start') {
          const res = await accountsOAuthStart({ route: args.route, region: args.region, siteId: args.siteId, openBrowser: args.openBrowser })
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
        }
        if (action === 'oauth_poll') {
          const res = await accountsOAuthPoll({ route: args.route, loginId: args.loginId, region: args.region })
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
        }
        if (action === 'sync_desktop') {
          const res = await accountsSyncDesktop({ route: args.route })
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
        }
        if (action === 'open_browser') {
          const res = accountsOpenBrowser({ route: args.route, url: args.url, siteId: args.siteId })
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
        }
        if (action === 'checkin_status') {
          const probe = !!args.probe
          const report = await getCheckinStatusReport({ routes: args.routes, probe })
          const res = { ok: true, action: 'checkinStatus', dshHome: checkinHome(), ...report }
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: probe ? res.ok === false : false }
        }
        if (action === 'checkin_run') {
          const res = { action: 'checkinRun', ...(await runAllCheckins({ routes: args.routes, force: !!args.force, probe: !!args.probe })) }
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
        }
        if (action === 'list') {
          const res = await collectAccounts()
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
        }
        return { content: [{ type: 'text', text: `unknown action: ${action}` }], isError: true }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (name === 'multimodel_panel' || name === 'neon_dsh_panel') {
      const prefills = {}
      for (const k of ['workDir', 'task', 'route', 'model', 'thinkingEffort', 'contextWindow']) {
        if (typeof args[k] === 'string' && args[k]) prefills[k] = args[k]
        else if (typeof args[k] === 'number') prefills[k] = args[k]
      }
      const saved = readPanelState()
      return {
        content: [{
          type: 'text',
          text: 'Antigravity Connect MultiModel 面板已打开：可查看多账号实时额度、免桌面端管理模型、调整上下文/思考强度、检查连接器更新、查看派单历史并派发编码任务。',
        }],
        structuredContent: {
          routes: listRoutes(),
          prefill: prefills,
          prefs: saved.prefs,
          history: saved.history,
          jobs: jobsSnapshot(),
          runtime: describeRuntime(),
          orchestration: getOrchestrationState(),
          orchestrationPresets: listOrchestrationPresets(),
        },
        isError: false,
      }
    }
    if (name === 'multimodel_orchestration') {
      const action = String(args.action || 'get').trim().toLowerCase()
      try {
        if (action === 'get') {
          const res = {
            ok: true,
            action,
            orchestration: getOrchestrationState(),
            orchestrationPresets: listOrchestrationPresets(),
          }
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
        }
        if (action === 'save_preset') {
          // 角色绑定沿用 set 的取法；没给角色时由 saveOrchestrationPreset 回落到
          // 「该预设原有绑定」/「当前编排」，实现「把当前编排存成预设」。
          const roles = {}
          for (const role of ORCHESTRATION_ROLE_NAMES) {
            if (args[role] !== undefined) roles[role] = args[role]
          }
          const saved = saveOrchestrationPreset({
            presetId: args.presetId,
            name: args.presetName !== undefined ? args.presetName : args.name,
            description: args.presetDesc !== undefined ? args.presetDesc : args.description,
            roles: Object.keys(roles).length ? roles : null,
            apply: args.applyPreset,
          })
          const res = {
            ok: true,
            action,
            presetId: saved.presetId,
            preset: saved.preset,
            applied: saved.applied,
            overridesBuiltin: saved.overridesBuiltin,
            orchestration: saved.orchestration || getOrchestrationState(),
            orchestrationPresets: listOrchestrationPresets(),
          }
          if (Array.isArray(saved.warnings) && saved.warnings.length) res.warnings = saved.warnings
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
        }
        if (action === 'delete_preset') {
          if (!args.presetId) {
            return { content: [{ type: 'text', text: 'delete_preset 需要 presetId' }], isError: true }
          }
          const removed = deleteOrchestrationPreset(args.presetId)
          const res = {
            ok: true,
            action,
            presetId: removed.presetId,
            removed: removed.removed,
            restored: removed.restored,
            applied: removed.applied,
            orchestration: removed.orchestration || getOrchestrationState(),
            orchestrationPresets: listOrchestrationPresets(),
          }
          if (Array.isArray(removed.warnings) && removed.warnings.length) res.warnings = removed.warnings
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
        }
        let patch = null
        if (action === 'reset_auto') {
          // Hand every stage back to the main model; any role bindings sent alongside are ignored.
          patch = { mode: 'auto' }
        } else if (action === 'apply_preset') {
          if (!args.presetId) {
            return { content: [{ type: 'text', text: 'apply_preset 需要 presetId' }], isError: true }
          }
          patch = { presetId: args.presetId }
          if (args.mode !== undefined && args.mode !== null && args.mode !== '') patch.mode = args.mode
        } else if (action === 'set') {
          patch = {}
          if (args.mode !== undefined && args.mode !== null && args.mode !== '') patch.mode = args.mode
          if (args.presetId !== undefined && args.presetId !== null && args.presetId !== '') patch.presetId = args.presetId
          const roles = {}
          for (const role of ORCHESTRATION_ROLE_NAMES) {
            if (args[role] !== undefined) roles[role] = args[role]
          }
          if (Object.keys(roles).length) patch.roles = roles
          if (!Object.keys(patch).length) {
            return {
              content: [{ type: 'text', text: 'set 需要 mode / presetId / 至少一个 planner|executor|reviewer 角色设定' }],
              isError: true,
            }
          }
        } else {
          return {
            content: [{ type: 'text', text: `未知 action '${args.action}'（可用：get / set / apply_preset / reset_auto / save_preset / delete_preset）` }],
            isError: true,
          }
        }
        const res = { action, ...updateOrchestrationState(patch) }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (name === 'deepseek_models') {
      const routes = listRoutes()
      return {
        content: [{ type: 'text', text: JSON.stringify({ routes }, null, 2) }],
        structuredContent: { routes },
        isError: false,
      }
    }
    if (name === 'deepseek_quota') {
      const quota = await getQuota(!!args.force)
      // Backward compatible: every existing quota field is untouched, channel cooldowns ride along.
      const res = { ...quota, routeCooldowns: ROUTE_HEALTH.snapshot() }
      // Per-channel usage stats ride along so the panel can reconcile the quota it just read against
      // local dispatch history in one round-trip. A broken/unreadable state file returns null stats
      // instead of failing the quota probe.
      try {
        res.usageStats = buildUsageStats(readPanelState().history)
      } catch {
        res.usageStats = null
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        structuredContent: res,
        isError: false,
      }
    }
    if (name === 'deepseek_sync_routes') {
      const result = await runSyncRoutes({ dryRun: !!args.dryRun, discover: args.discover !== false })
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
        isError: !result.ok,
      }
    }
    if (name === 'neon_dsh_state') {
      const action = args.action || 'get'
      if (action === 'savePrefs') {
        const current = readPanelState()
        const next = writePanelState({ ...current, prefs: { ...current.prefs, ...(args.prefs || {}) } })
        return { content: [{ type: 'text', text: JSON.stringify(next) }], structuredContent: next, isError: false }
      }
      if (action === 'clearHistory') {
        const current = readPanelState()
        const next = writePanelState({ ...current, history: [] })
        return { content: [{ type: 'text', text: JSON.stringify(next) }], structuredContent: next, isError: false }
      }
      if (action === 'manageModelsList') {
        try {
          const res = getRouteCatalog(args.route)
          return {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
            isError: false,
          }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      if (action === 'manageModelsSet') {
        try {
          const res = setRouteEnabledModels(args.route, args.enabledModelIds, args.modelSettings)
          return {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
            isError: false,
          }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      if (action === 'manageModelsRefresh') {
        try {
          const res = await refreshRouteModels(args.route)
          return {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
            isError: false,
          }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      // Connector / route-sync fallbacks: the host may not expose deepseek_connectors
      // or deepseek_sync_routes to the app, so the panel routes them through here.
      if (action === 'connectorsCheck') {
        try {
          const res = await checkConnectors()
          return {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
            isError: !res.ok,
          }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      if (action === 'connectorsUpdate') {
        try {
          const res = await updateConnectors({ packages: args.packages })
          return {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
            isError: !res.ok,
          }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      if (action === 'syncRoutes') {
        try {
          const result = await runSyncRoutes({ dryRun: !!args.dryRun, discover: args.discover !== false })
          return {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            structuredContent: result,
            isError: !result.ok,
          }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      if (action === 'customProviderList') {
        const providers = listCustomProviders()
        const res = { ok: true, action, count: providers.length, providers, routes: listRoutes() }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
      }
      if (action === 'customProviderScan') {
        try {
          const res = { action, ...(await scanCustomProvider({
            route: args.route,
            api: args.api,
            baseURL: args.baseURL,
            apiKey: args.apiKey,
          })) }
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      if (action === 'customProviderSave') {
        try {
          const res = { action, ...saveCustomProvider(args) }
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      if (action === 'customProviderDelete') {
        try {
          const res = { action, ...deleteCustomProvider({ route: args.route }) }
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      // Orchestration record for the planner/executor/reviewer stages (app-only panel path).
      if (action === 'getOrchestration') {
        const res = {
          ok: true,
          action,
          orchestration: getOrchestrationState(),
          orchestrationPresets: listOrchestrationPresets(),
        }
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
      }
      if (action === 'saveOrchestration') {
        try {
          const raw = args.orchestration && typeof args.orchestration === 'object' && !Array.isArray(args.orchestration)
            ? args.orchestration
            : {}
          const res = { action, ...updateOrchestrationState(raw) }
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      // Account / connector credential app-only fallbacks: the host may not expose
      // deepseek_accounts to the panel, so login + manual credential import land here.
      if (action === 'accountsList') {
        try {
          const res = await collectAccounts()
          return {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
            isError: !res.ok,
          }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      if (action === 'accountsAddApiKey') {
        try {
          const res = { action, ...saveApiKey(args.apiKey) }
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      if (action === 'accountsQwenworkPat') {
        try {
          const res = { action, ...(await qwenworkLogin({ siteId: args.siteId, pat: args.pat })) }
          return {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
            isError: !res.ok,
          }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      // Manual QwenWork account switch: the pool keeps every signed-in account, one of them is the
      // active slot in `.credentials.yaml`. Switching rewrites that record (kind grant), moves the
      // pool rotation and clears the quota cache, so the next dispatch uses the chosen account.
      if (action === 'qwenworkSwitchAccount') {
        try {
          const res = await switchQwenworkAccount({ siteId: args.siteId, accountId: args.accountId })
          return {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
            isError: !res.ok,
          }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      // Remove one account from a WorkBuddy / Trae / QwenWork channel (app-only fallback).
      if (action === 'removeAccount') {
        try {
          const res = await removeAccount({ route: args.route, accountId: args.accountId, userId: args.userId, siteId: args.siteId })
          return {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
            isError: !res.ok,
          }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      if (action === 'accountsLaunchLogin') {
        try {
          const res = { action, ...(await launchLogin({ route: args.route })) }
          return {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
            isError: !res.ok,
          }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      if (action === 'accountsSaveCredential') {
        try {
          const res = { action, ...saveConnectorCredential({ route: args.route, credential: args.credential }) }
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      // Native sign-in without the DSH desktop: WorkBuddy browser OAuth (start + poll), Trae
      // local-client credential sync, and opening a connector login page.
      if (action === 'accountsOAuthStart') {
        try {
          const res = await accountsOAuthStart({
            route: args.route,
            region: args.region,
            siteId: args.siteId,
            openBrowser: args.openBrowser,
          })
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      if (action === 'accountsOAuthPoll') {
        try {
          const res = await accountsOAuthPoll({ route: args.route, loginId: args.loginId, region: args.region })
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      if (action === 'accountsSyncDesktop') {
        try {
          const res = await accountsSyncDesktop({ route: args.route })
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      // App-only fallback for the same browser launch the `deepseek_accounts` tool performs with
      // `open_browser`. scripts/test-accounts-auth.mjs §4 asserts both forwarders (this one and the
      // deepseek_accounts branch above) forward `siteId` into `accountsOpenBrowser(...)`.
      if (action === 'accountsOpenBrowser') {
        try {
          const res = accountsOpenBrowser({ route: args.route, url: args.url, siteId: args.siteId })
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      // Daily check-in: read today's progress (disk only) or claim it now.
      if (action === 'checkinStatus') {
        try {
          const dshHome = checkinHome()
          const probe = !!args.probe
          // `probe: true` asks the connectors' own status endpoints (never their claim endpoint)
          // and returns per-account rows. The default path is unchanged: a pure disk read.
          const report = typeof getCheckinStatusReport === 'function'
            ? await getCheckinStatusReport({ routes: args.routes, probe })
            : probe
              ? await probeCheckinStatus({ dshHome, routes: args.routes })
              : getCheckinStatus({ dshHome })
          const res = { ok: true, action, dshHome, ...report }
          return {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
            isError: probe ? res.ok === false : false,
          }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      if (action === 'checkinRun') {
        try {
          const res = {
            action,
            ...(await runAllCheckins({ routes: args.routes, force: !!args.force, probe: !!args.probe })),
          }
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: !res.ok }
        } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      const saved = readPanelState()
      const withUsage = {
        ...saved,
        usageStats: buildUsageStats(saved.history),
        orchestration: getOrchestrationState(),
        orchestrationPresets: listOrchestrationPresets(),
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(withUsage) }],
        structuredContent: withUsage,
        isError: false,
      }
    }
    if (name === 'deepseek_code') {
      const contextWindow = toFiniteNumber(args.contextWindow)
      let fallback
      if (args.fallback !== undefined && args.fallback !== null) {
        try { fallback = normalizeFallbackInput(args.fallback) } catch (err) {
          return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
        }
      }
      const input = {
        task: args.task,
        taskFile: args.taskFile,
        workDir: args.workDir,
        sessionId: args.sessionId,
        route: args.route,
        model: args.model,
        thinkingEffort: args.thinkingEffort,
        contextWindow: contextWindow !== null ? contextWindow : undefined,
        dryRun: args.dryRun,
        noContract: args.noContract,
        timeoutMs: args.timeoutMs,
        fallback,
        autoFallback: args.autoFallback,
        // Watchdog: kill a 0-toolCall silent stall fast, cap a runaway tool loop, and turn the hard
        // timeout into a soft-deadline warning + grace instead of a blind guillotine.
        stallTimeoutMs: args.stallTimeoutMs,
        softDeadlineMs: args.softDeadlineMs,
        graceExtensionMs: args.graceExtensionMs,
        maxToolCalls: args.maxToolCalls,
        // Host-side verification (+ bounded auto-repair) once the worker reports success.
        verifyCmd: args.verifyCmd,
        verifyTimeoutMs: args.verifyTimeoutMs,
        autoFixRounds: args.autoFixRounds,
      }
      const validationError = validateWorkerInput(input)
      if (validationError) {
        return { content: [{ type: 'text', text: validationError }], isError: true }
      }
      if (args.async === true) {
        const jobId = newJobId()
        registerJob({
          jobId,
          kind: 'single',
          role: input.role || null,
          route: input.route || 'auto',
          model: input.model || null,
          workDir: input.workDir || null,
          taskSummary: summarizeTask(input),
          startedAtMs: Date.now(),
          startedAt: new Date().toISOString(),
          status: 'running',
          toolCalls: 0,
          lastEvent: '异步任务已提交',
          sessionId: null,
          child: null,
          statusFile: null,
        })
        ;(async () => {
          try {
            const report = await runWorkerWithFallback(input, { jobId, kind: 'single' })
            recordDispatchHistory(input, report)
            storeJobResult(jobId, report)
          } catch (err) {
            const errorReport = {
              ok: false,
              error: String(err && err.message || err),
              jobId,
              route: input.route || 'auto',
              model: input.model || null,
              cancelled: false,
            }
            try { recordDispatchHistory(input, errorReport) } catch (err) { reportWarn('asyncDispatch.recordHistory', err) }
            try { storeJobResult(jobId, errorReport) } catch (err) { reportWarn('asyncDispatch.storeResult', err) }
            if (ACTIVE_JOBS.has(jobId)) {
              try { finishJob(jobId, 'failed', errorReport) } catch (err) { reportWarn('asyncDispatch.finishJob', err) }
            }
          }
        })()
        const res = {
          ok: true,
          async: true,
          jobId,
          status: 'running',
          route: input.route || 'auto',
          model: input.model || null,
          workDir: input.workDir,
          hint: `任务已在后台异步启动（jobId=${jobId}）。请使用 multimodel_jobs action=wait（分段等待，默认 120s，最大 150s）或 action=result/status 获取最终报告，避免单次调用触及 180s 超时。`,
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: false,
        }
      }
      const report = await runWorkerWithFallback(input, { kind: 'single' })
      recordDispatchHistory(input, report)
      return {
        content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
        structuredContent: report,
        isError: report && report.ok === false,
      }
    }
    if (name === 'multimodel_parallel' || name === 'deepseek_parallel') {
      const normalized = normalizeParallelTasks(args.tasks, args.defaultWorkDir)
      if (!normalized.ok) {
        return { content: [{ type: 'text', text: normalized.error || 'tasks must be a non-empty array' }], isError: true }
      }
      const tasks = normalized.tasks
      // Top-level watchdog / verification knobs are defaults for every subagent that does not carry
      // its own; a per-task value always wins.
      const inheritedOptionKeys = [
        'stallTimeoutMs', 'softDeadlineMs', 'graceExtensionMs', 'maxToolCalls',
        'verifyCmd', 'verifyTimeoutMs', 'autoFixRounds',
      ]
      const inherited = {}
      for (const key of inheritedOptionKeys) {
        if (args[key] !== undefined && args[key] !== null) inherited[key] = args[key]
      }
      if (Object.keys(inherited).length) {
        for (const task of tasks) {
          for (const [key, value] of Object.entries(inherited)) {
            if (task[key] === undefined) task[key] = value
          }
        }
      }
      // Best-of-N: `mode: 'race'` needs its two hard gates before anything is dispatched. A dry run
      // only validates inputs/config, so it is let through untouched.
      const mode = String(args.mode === undefined || args.mode === null ? '' : args.mode).trim().toLowerCase() === 'race'
        ? 'race'
        : 'partition'
      const allowPaidInRace = args.allowPaidInRace === true
      if (mode === 'race' && args.dryRun !== true) {
        const raceError = raceGuardError(tasks, allowPaidInRace)
        if (raceError) {
          return { content: [{ type: 'text', text: raceError }], isError: true }
        }
      }
      // Same "only an enabled model may be dispatched" gate as deepseek_code, per subagent.
      const taskErrors = []
      tasks.forEach((task, i) => {
        const err = validateWorkerInput(task)
        if (err) taskErrors.push(`tasks[${i}]${task && task.id ? `(${task.id})` : ''}: ${err}`)
      })
      if (taskErrors.length) {
        return { content: [{ type: 'text', text: taskErrors.join('；') }], isError: true }
      }
      const maxConcurrency = toFiniteNumber(args.maxConcurrency)
      if (args.async === true) {
        const batchJobId = newJobId()
        const batchJob = registerJob({
          jobId: batchJobId,
          kind: 'parallel',
          role: null,
          route: 'parallel',
          model: null,
          workDir: args.defaultWorkDir || null,
          taskSummary: `并行批次 (${tasks.length} 个子任务)`,
          startedAtMs: Date.now(),
          startedAt: new Date().toISOString(),
          status: 'running',
          toolCalls: 0,
          lastEvent: '并行批次已提交',
          sessionId: null,
          child: null,
          statusFile: null,
          progress: { total: tasks.length, completed: 0, succeeded: 0, failed: 0 },
          subJobIds: [],
        })
        ;(async () => {
          try {
            const summary = await runParallelTasks({
              tasks,
              defaultWorkDir: args.defaultWorkDir,
              maxConcurrency: maxConcurrency !== null ? maxConcurrency : undefined,
              batchJob,
              isolate: args.isolate,
              mode,
              allowPaidInRace,
            })
            finishJob(batchJobId, summary.ok ? 'done' : 'failed', summary)
          } catch (err) {
            const errSummary = {
              ok: false,
              error: String(err && err.message || err),
              total: tasks.length,
              succeeded: 0,
              failed: tasks.length,
              results: [],
            }
            finishJob(batchJobId, 'failed', errSummary)
          }
        })()
        const res = {
          ok: true,
          async: true,
          jobId: batchJobId,
          kind: 'parallel',
          total: tasks.length,
          status: 'running',
          hint: `并行批次已在后台异步启动（jobId=${batchJobId}，共 ${tasks.length} 个子任务）。请使用 multimodel_jobs action=wait（分段等待，默认 120s，最大 150s）或 action=result/status 获取聚合结果与各子任务进度。`,
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: false,
        }
      }
      const summary = await runParallelTasks({
        tasks,
        defaultWorkDir: args.defaultWorkDir,
        maxConcurrency: maxConcurrency !== null ? maxConcurrency : undefined,
        isolate: args.isolate,
        mode,
        allowPaidInRace,
      })
      return {
        content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
        structuredContent: summary,
        isError: !summary.ok,
      }
    }
    if (name === 'multimodel_jobs') {
      const action = String(args.action || 'list')
      try {
        if (action === 'cancel') {
          const res = { action, ...cancelJobDeep(args.jobId), ...jobsSnapshot() }
          return {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
            isError: !res.ok,
          }
        }
        if (action === 'list') {
          const snapshot = { ...jobsSnapshot(), routeCooldowns: ROUTE_HEALTH.snapshot() }
          return { content: [{ type: 'text', text: JSON.stringify(snapshot, null, 2) }], structuredContent: snapshot, isError: false }
        }
        if (action === 'status' || action === 'result' || action === 'wait') {
          const jobId = String(args.jobId || '').trim()
          if (!jobId) {
            return { content: [{ type: 'text', text: `jobId is required for action=${action}` }], isError: true }
          }
          const state = getJobPublicById(jobId)
          if (!state) {
            return { content: [{ type: 'text', text: `job not found: ${jobId}` }], isError: true }
          }
          const reportOf = () => (JOB_RESULTS.has(jobId) ? JOB_RESULTS.get(jobId) : null)
          if (action === 'status') {
            const report = reportOf()
            const res = { ok: true, jobId, done: !!state.done, job: state.job }
            if (state.done && report) res.report = report
            return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
          }
          if (action === 'wait' && !state.done) {
            const rawWait = toFiniteNumber(args.waitMs)
            const waitMs = Math.min(150000, Math.max(1000, rawWait !== null ? Math.round(rawWait) : 120000))
            const waited = await waitForJob(jobId, waitMs)
            if (waited && waited.done) {
              const nextState = getJobPublicById(jobId) || state
              const doneReport = (waited.report !== undefined && waited.report !== null) ? waited.report : reportOf()
              const status = (nextState.job && nextState.job.status) || 'done'
              if (!doneReport) {
                const res = { ok: false, done: true, jobId, status, job: nextState.job || state.job || null, report: null, error: 'result not available for this job' }
                return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: true }
              }
              const res = { ok: doneReport.ok !== false, done: true, jobId, status, job: nextState.job || state.job || null, report: doneReport }
              return {
                content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
                structuredContent: res,
                isError: doneReport.ok === false,
              }
            }
            const stillState = getJobPublicById(jobId)
            const res = {
              ok: true,
              done: false,
              timedOutWaiting: true,
              jobId,
              status: 'running',
              job: (stillState && stillState.job) || state.job || null,
              hint: `任务仍在运行（本次已等待 ${waitMs}ms）。可再次调用 multimodel_jobs action=wait 分段等待，或用 action=status 查看进度，或 action=result 获取当前状态。`,
            }
            return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
          }
          if (state.done) {
            const report = reportOf()
            const status = (state.job && state.job.status) || 'done'
            if (!report) {
              const res = { ok: false, done: true, jobId, status, job: state.job || null, report: null, error: 'result not available for this job' }
              return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: true }
            }
            const res = { ok: report.ok !== false, done: true, jobId, status, job: state.job || null, report }
            return {
              content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
              structuredContent: res,
              isError: report.ok === false,
            }
          }
          const res = {
            ok: true,
            done: false,
            jobId,
            status: 'running',
            job: state.job,
            hint: '任务仍在运行，可使用 action=wait（分段等待）或 action=status 查询进度。',
          }
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], structuredContent: res, isError: false }
        }
        return { content: [{ type: 'text', text: `unknown action: ${action}` }], isError: true }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    if (name === 'deepseek_connectors') {
      try {
        const res = args.action === 'update'
          ? await updateConnectors({ packages: args.packages })
          : await checkConnectors()
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: !res.ok,
        }
      } catch (err) {
        return { content: [{ type: 'text', text: String(err && err.message || err) }], isError: true }
      }
    }
    return { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true }
  }

  return { callTool }
}
