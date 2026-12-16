// Module: connectors-orchestration — connector version checks, shared route/prefill/tool-result
// actions and the three-role orchestration (planner / executor / reviewer) settings.
PanelModules.define('connectors-orchestration', ['state-bridge', 'dispatch', 'manage-tools'], function (ctx) {
  'use strict';
  var sb = ctx['state-bridge'];
  var $ = sb.$;
  var state = sb.state;
  var services = sb.services;
  var callServerTool = sb.callServerTool;
  var unwrapResult = sb.unwrapResult;
  var esc = sb.esc;
  var fmtTok = sb.fmtTok;
  var showToast = sb.showToast;
  var scheduleSavePrefs = sb.scheduleSavePrefs;
  var applySavedState = sb.applySavedState;
  var dispatch = ctx['dispatch'];
  var routeById = dispatch.routeById;
  var enabledModels = dispatch.enabledModels;
  var modelById = dispatch.modelById;
  var renderRoutePills = dispatch.renderRoutePills;
  var updatePreview = dispatch.updatePreview;
  var renderQuota = dispatch.renderQuota;
  var tools = ctx['manage-tools'];
  var callConnectorsTool = tools.callConnectorsTool;
  var callSyncRoutesTool = tools.callSyncRoutesTool;

  // ---------- Tab 5: Connectors ----------
  function renderConnectors(data) {
    state.connectors = data;
    var list = $('connList');
    var items = (data && Array.isArray(data.connectors)) ? data.connectors : [];
    $('updateAllConnBtn').hidden = !items.some(function (c) { return c.hasUpdate; });
    $('connSub').textContent = data && data.checkedAt ? ('最后检查：' + new Date(data.checkedAt).toLocaleTimeString()) : '';
    if (!items.length) { list.innerHTML = '<div class="empty">未配置连接器插件</div>'; return; }
    list.innerHTML = '';
    items.forEach(function (c) {
      var row = document.createElement('div');
      row.className = 'conn-row' + (c.hasUpdate ? ' has-update' : '') + (c.installed ? '' : ' is-missing');
      row.innerHTML =
        '<div class="conn-main"><span class="conn-name">' + esc(c.displayName || c.route) + '</span><span class="conn-pkg">' + esc(c.packageName) + '</span></div>' +
        '<div class="conn-ver">' +
          '<span class="ver">v' + esc(c.currentVersion || '?') + '</span>' +
          '<span class="ver-arrow">→</span>' +
          '<span class="ver' + (c.hasUpdate ? ' ver--new' : '') + '">v' + esc(c.latestVersion || (c.checkError || '?')) + '</span>' +
          '<span class="tag">' + esc(c.location || '') + '</span>' +
        '</div>' +
        '<div class="conn-act">' +
          (c.hasUpdate
            ? '<button class="btn btn--primary btn--xs upd-btn" type="button">更新</button>'
            : '<button class="btn btn--ghost btn--xs" type="button" disabled>' + (c.installed ? '已是最新' : '未安装') + '</button>') +
        '</div>';
      var btn = row.querySelector('.upd-btn');
      if (btn) btn.addEventListener('click', function () { updateConnectors([c.packageName]); });
      list.appendChild(row);
    });
  }

  // 检查失败时在列表区给出清晰原因与重试入口（宿主未启用 deepseek_connectors 时尤其需要）。
  function renderConnectorsError(message) {
    var list = $('connList');
    $('updateAllConnBtn').hidden = true;
    $('connSub').textContent = '检查失败';
    list.innerHTML = '';
    var box = document.createElement('div');
    box.className = 'empty';
    box.innerHTML =
      '<p class="hint hint--err">连接器检查失败：' + esc(message) + '</p>' +
      '<p class="hint">可能是宿主未启用 deepseek_connectors，且 App 端回退通道也未返回结果。可稍后重试，或先点「同步路由」。</p>';
    var retry = document.createElement('button');
    retry.className = 'btn btn--primary btn--xs'; retry.type = 'button'; retry.textContent = '重试';
    retry.addEventListener('click', function () { checkConnectors(); });
    box.appendChild(retry);
    list.appendChild(box);
  }

  async function checkConnectors() {
    $('checkConnBtn').disabled = true;
    $('connList').innerHTML = '<div class="empty">正在检查连接器版本…</div>';
    try {
      var sc = await callConnectorsTool({ action: 'check' });
      if (sc && sc.ok) {
        renderConnectors(sc);
        showToast(sc.updatesAvailable ? ('发现 ' + sc.updatesAvailable + ' 个可更新连接器') : '所有连接器均为最新', 'ok');
      } else {
        renderConnectorsError((sc && sc.error) || '未知错误');
        showToast('检查失败', 'err');
      }
    } catch (err) {
      renderConnectorsError((err && err.message) || String(err));
      showToast('检查失败', 'err');
    } finally {
      $('checkConnBtn').disabled = false;
    }
  }

  async function updateConnectors(packages) {
    $('checkConnBtn').disabled = true;
    $('updateAllConnBtn').disabled = true;
    showToast('正在更新连接器并同步路由…');
    try {
      var sc = await callConnectorsTool({ action: 'update', packages: packages });
      if (sc && sc.ok) {
        if (sc.status) renderConnectors(sc.status);
        if (Array.isArray(sc.routes)) setRoutes(sc.routes);
        showToast(sc.updated && sc.updated.length ? ('已更新：' + sc.updated.join(', ')) : '已是最新', 'ok');
      } else {
        showToast('更新失败：' + ((sc && sc.error) || '未知错误'), 'err');
      }
    } catch (err) {
      showToast('更新失败：' + ((err && err.message) || String(err)), 'err');
    } finally {
      $('checkConnBtn').disabled = false;
      $('updateAllConnBtn').disabled = false;
    }
  }

  // ---------- shared data actions ----------
  function setRoutes(routes) {
    state.routes = routes || [];
    renderRoutePills();
    if (state.activeTab === 'manage') services.call('renderMgrRoutePills');
    renderOrchestration();
  }

  function applyPrefill(args) {
    state.prefill = state.prefill || {};
    ['workDir', 'task', 'route', 'model', 'sessionId', 'thinkingEffort'].forEach(function (k) {
      if (typeof args[k] === 'string' && args[k]) state.prefill[k] = args[k];
    });
    if (typeof args.contextWindow === 'number') state.prefill.contextWindow = args.contextWindow;
    if (state.prefill.workDir && !$('workDir').value) $('workDir').value = state.prefill.workDir;
    if (state.prefill.task && !$('task').value) $('task').value = state.prefill.task;
    if (state.prefill.sessionId && !$('session').value) $('session').value = state.prefill.sessionId;
    if (state.routes.length) renderRoutePills();
    updatePreview();
  }

  function applyToolResult(params) {
    var sc = unwrapResult(params);
    if (!sc) return;
    if (sc.prefs || sc.history || sc.usageStats) applySavedState(sc);
    if (Array.isArray(sc.routes) && sc.routes.length) setRoutes(sc.routes);
    if (Array.isArray(sc.orchestrationPresets)) {
      state.orchPresets = sc.orchestrationPresets.map(normOrchPreset).filter(Boolean);
      state.orchFallbackSig = '';
    }
    if (sc.orchestration && !state.orchSaving && !state.orchSaveTimer) {
      applyOrchPayload({ orchestration: sc.orchestration });
    } else if (Array.isArray(sc.orchestrationPresets)) {
      renderOrchestration();
    }
    if (sc.prefill) applyPrefill(sc.prefill);
    if (sc.workbuddy) renderQuota(sc);
  }

  async function refreshModels() {
    try {
      var sc = await callServerTool('deepseek_models', {}, 15000);
      if (sc && Array.isArray(sc.routes)) setRoutes(sc.routes);
    } catch (err) {
      showToast('刷新模型失败：' + err.message, 'err');
    }
  }

  async function syncRoutes() {
    $('syncBtn').disabled = true;
    showToast('正在同步并扫描桌面连接器…');
    try {
      var sc = await callSyncRoutesTool({ discover: true });
      if (sc && sc.ok) {
        if (Array.isArray(sc.updatedRoutes)) setRoutes(sc.updatedRoutes);
        if (state.activeTab === 'manage') services.call('loadManagedModels', state.mgrRoute);
        var extra = (Array.isArray(sc.discovered) && sc.discovered.length) ? (' · 新发现：' + sc.discovered.join(', ')) : '';
        showToast('路由同步成功' + extra, 'ok');
      } else {
        showToast('同步失败：' + ((sc && sc.error) || '未知错误'), 'err');
      }
    } catch (err) {
      showToast('同步失败：' + ((err && err.message) || String(err)), 'err');
    } finally {
      $('syncBtn').disabled = false;
    }
  }

  // ---------- Tab 1: 角色编排预设（规划 planner / 执行 executor / 审核 reviewer） ----------
  // 服务端契约：orchestration = { mode, presetId, roles: { planner|executor|reviewer:
  // { route, model, thinkingEffort?, contextWindow? } | null } }；角色为 null = 该阶段交给大模型自主选择。
  var ORCH_ROLE_DEFS = [{ key: 'planner', label: '规划架构', desc: '拆解任务、产出方案与验收标准' }, { key: 'executor', label: '编码执行', desc: '按方案落地代码改动与自测' }, { key: 'reviewer', label: '审核复核', desc: '审计 diff、跑测试与最终验收' }];
  var ORCH_ROLE_KEYS = ['planner', 'executor', 'reviewer'];
  var ORCH_AUTO_ID = 'auto';
  var ORCH_AUTO_PRESET = {
    id: ORCH_AUTO_ID, name: '大模型自主架构 (Auto)', mode: 'auto',
    desc: '不固定绑定模型：由对话中的大模型按任务类型与实时额度，自主指派规划 / 执行 / 审核三个阶段。',
  };
  // 服务端未返回预设时的兜底（按关键词从已启用模型里挑，挑不到就回退自动）
  var ORCH_FALLBACK_PRESETS = [
    { id: 'flagship-balanced', name: '旗舰均衡', badge: '推荐',
      desc: '规划与审核用最强模型，执行用高性价比主力，质量优先。',
      pick: { planner:  { kw: ['opus', 'gpt-5', 'o3', 'reasoner', 'pro', 'max'] },
              executor: { kw: ['sonnet', 'gpt-5', 'deepseek', 'gemini', 'flash'] },
              reviewer: { kw: ['opus', 'gpt-5', 'o3', 'reasoner', 'pro', 'max'] } } },
    { id: 'fast-frugal', name: '极速省积分', badge: '省积分',
      desc: '三个阶段全部走低倍率快速模型，优先速度与成本。',
      pick: { planner:  { kw: ['flash', 'mini', 'haiku', 'turbo', 'lite'], cheap: true },
              executor: { kw: ['flash', 'mini', 'haiku', 'turbo', 'lite'], cheap: true },
              reviewer: { kw: ['flash', 'mini', 'haiku', 'turbo', 'lite'], cheap: true } } },
    { id: 'fullstack-ui', name: '全栈前端', badge: '前端',
      desc: '面向前端 / 全栈实现：执行位优先代码与 UI 表现力强的模型。',
      pick: { planner:  { kw: ['gemini', 'claude', 'gpt-5', 'sonnet'] },
              executor: { kw: ['claude', 'sonnet', 'gemini', 'gpt-5', 'deepseek'] },
              reviewer: { kw: ['gemini', 'claude', 'gpt-5', 'sonnet'] } } },
    { id: 'zero-cost', name: '零积分免费', badge: '0 积分',
      desc: '三个阶段全部使用 0 倍率免费模型，零积分消耗。',
      pick: { planner:  { freeOnly: true, kw: ['free', 'flash'] },
              executor: { freeOnly: true, kw: ['free', 'flash'] },
              reviewer: { freeOnly: true, kw: ['free', 'flash'] } } },
  ];
  var ORCH_CARET_SVG = '<svg class="select-caret" viewBox="0 0 12 12" aria-hidden="true">' + '<path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function orchRoleDef(key) {
    for (var i = 0; i < ORCH_ROLE_DEFS.length; i++) {
      if (ORCH_ROLE_DEFS[i].key === key) return ORCH_ROLE_DEFS[i];
    }
    return ORCH_ROLE_DEFS[0];
  }
  function blankOrchRole() {
    return { auto: true, route: '', model: '', thinkingEffort: '', contextWindow: null };
  }
  function orchRoleSpecified(r) { return !!(r && !r.auto && r.route && r.model); }

  // 状态自愈：roles 里的 null / 缺字段一律补成「自动」对象，避免后续就地修改丢失
  function ensureOrchRoles() {
    var o = state.orchestration;
    if (!o || typeof o !== 'object') o = state.orchestration = { mode: 'auto', presetId: ORCH_AUTO_ID, roles: {} };
    if (!o.roles || typeof o.roles !== 'object') o.roles = {};
    ORCH_ROLE_KEYS.forEach(function (k) {
      if (!o.roles[k] || typeof o.roles[k] !== 'object') o.roles[k] = blankOrchRole();
    });
    if (typeof o.presetId !== 'string') o.presetId = '';
    return o;
  }

  function normOrchRole(raw) {
    var r = blankOrchRole();
    if (!raw || typeof raw !== 'object') return r;
    var route = typeof raw.route === 'string' ? raw.route.trim() : '';
    var model = typeof raw.model === 'string' ? raw.model.trim() : '';
    if (!route || !model) return r;
    r.auto = false; r.route = route; r.model = model;
    r.thinkingEffort = typeof raw.thinkingEffort === 'string' ? raw.thinkingEffort : '';
    r.contextWindow = (typeof raw.contextWindow === 'number' && isFinite(raw.contextWindow) && raw.contextWindow > 0)
      ? raw.contextWindow : null;
    return r;
  }

  function normOrchPreset(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var id = String(raw.id === null || raw.id === undefined ? '' : raw.id).trim();
    if (!id) return null;
    var src = (raw.roles && typeof raw.roles === 'object') ? raw.roles : {};
    var roles = {};
    ORCH_ROLE_KEYS.forEach(function (k) { roles[k] = normOrchRole(src[k]); });
    return { id: id, name: String(raw.name || id), badge: typeof raw.badge === 'string' ? raw.badge : '', desc: typeof raw.description === 'string' ? raw.description : (typeof raw.desc === 'string' ? raw.desc : ''), mode: raw.mode === 'auto' ? 'auto' : 'preset', roles: roles };
  }

  function orchRoutesSig() {
    return (state.routes || []).map(function (r) {
      return r.route + ':' + enabledModels(r).map(function (m) { return m.id; }).join(',');
    }).join('|');
  }
  function orchPool() {
    var pool = [];
    (state.routes || []).forEach(function (r) {
      enabledModels(r).forEach(function (m) {
        pool.push({ route: r.route, id: m.id, name: m.name || m.id, free: !!m.free, multiplier: typeof m.multiplier === 'number' ? m.multiplier : null });
      });
    });
    return pool;
  }
  function orchCost(c) { return c.free ? 0 : (c.multiplier === null ? 1 : c.multiplier); }
  function pickOrchModel(pool, spec) {
    var s = spec || {};
    var list = s.freeOnly ? pool.filter(function (c) { return c.free; }) : pool.slice();
    if (!list.length) return null;
    var kws = s.kw || [];
    for (var i = 0; i < kws.length; i++) {
      var kw = String(kws[i]).toLowerCase();
      for (var j = 0; j < list.length; j++) {
        if ((list[j].id + ' ' + list[j].name).toLowerCase().indexOf(kw) >= 0) return list[j];
      }
    }
    var sorted = list.slice().sort(function (a, b) { return orchCost(a) - orchCost(b); });
    return s.cheap ? sorted[0] : sorted[sorted.length - 1];
  }
  function resolveFallbackOrchPreset(def) {
    var pool = orchPool();
    if (!pool.length) return null;
    var roles = {};
    var any = false;
    ORCH_ROLE_KEYS.forEach(function (k) {
      var cand = pickOrchModel(pool, def.pick[k]);
      if (cand) {
        any = true;
        roles[k] = { auto: false, route: cand.route, model: cand.id, thinkingEffort: '', contextWindow: null };
      } else {
        roles[k] = blankOrchRole();
      }
    });
    if (!any) return null;
    return { id: def.id, name: def.name, badge: def.badge || '', desc: def.desc, mode: 'preset', roles: roles };
  }

  function availableOrchPresets() {
    var list = (state.orchPresets || []).filter(function (p) { return p && p.id !== ORCH_AUTO_ID; });
    if (list.length) return list;
    var sig = orchRoutesSig();
    if (state.orchFallbackSig !== sig) {
      state.orchFallbackSig = sig;
      state.orchFallbackList = ORCH_FALLBACK_PRESETS.map(resolveFallbackOrchPreset).filter(Boolean);
    }
    return state.orchFallbackList || [];
  }
  function orchPresetById(id) {
    if (!id || id === ORCH_AUTO_ID) return null;
    var list = availableOrchPresets();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i];
    }
    return null;
  }

  function orchMode() {
    var o = ensureOrchRoles();
    var any = ORCH_ROLE_KEYS.some(function (k) { return orchRoleSpecified(o.roles[k]); });
    if (o.mode === 'preset' && o.presetId && o.presetId !== ORCH_AUTO_ID && orchPresetById(o.presetId)) {
      return 'preset';
    }
    if (!any) return 'auto';
    return orchPresetById(o.presetId) ? 'preset' : 'custom';
  }
  function orchModeLabel(mode) {
    if (mode === 'preset') {
      var p = orchPresetById(state.orchestration.presetId);
      return '预设：' + (p ? p.name : state.orchestration.presetId);
    }
    if (mode === 'custom') return '自定义三角色';
    return '大模型自主架构 (Auto)';
  }
  function orchRoleSummary(r) {
    var parts = [r.route + ' / ' + r.model];
    if (typeof r.contextWindow === 'number' && r.contextWindow > 0) parts.push('上下文 ' + fmtTok(r.contextWindow));
    parts.push('思考 ' + (r.thinkingEffort || '默认'));
    return parts.join(' · ');
  }

  // 丢弃「模型已不在启用列表里」的角色绑定，并清理越界参数（只在通道已加载时执行，避免误删）
  function sanitizeOrchestration() {
    var o = ensureOrchRoles();
    if (!state.routes || !state.routes.length) { state.orchNote = ''; return; }
    var dropped = [];
    ORCH_ROLE_KEYS.forEach(function (k) {
      var r = o.roles[k];
      if (!r || r.auto) return;
      if (!r.route || !r.model) { o.roles[k] = blankOrchRole(); return; }
      var m = modelById(r.route, r.model);
      if (!m) {
        dropped.push(orchRoleDef(k).label + '（' + r.route + ' / ' + r.model + '）');
        o.roles[k] = blankOrchRole();
        return;
      }
      var effs = Array.isArray(m.supportedEfforts) ? m.supportedEfforts : [];
      if (r.thinkingEffort && effs.indexOf(r.thinkingEffort) < 0) r.thinkingEffort = '';
      var opts = Array.isArray(m.contextOptions) ? m.contextOptions : [];
      if (typeof r.contextWindow === 'number' && (!opts.length || opts.indexOf(r.contextWindow) < 0)) r.contextWindow = null;
    });
    state.orchNote = dropped.length
      ? ('以下角色的模型未启用，已回退为自动：' + dropped.join('、') + '。请先在「账号与模型」中启用。')
      : '';
  }

  function orchToolFailed(sc) {
    if (!sc || typeof sc !== 'object') return true;
    if (sc.ok === false) return true;
    if (typeof sc.error === 'string' && sc.error) return true;
    if (typeof sc.text === 'string' && sc.text && !sc.orchestration && !sc.orchestrationPresets) return true;
    return false;
  }
  function orchToolErrorText(sc) {
    if (!sc) return '宿主未返回结果';
    return String(sc.error || sc.text || '未知错误');
  }
  function extractOrchPayload(sc) {
    if (!sc || typeof sc !== 'object' || orchToolFailed(sc)) return null;
    var out = null;
    if (sc.orchestration && typeof sc.orchestration === 'object') out = { orchestration: sc.orchestration };
    else if (sc.mode || sc.roles || sc.presetId) out = { orchestration: sc };
    if (Array.isArray(sc.orchestrationPresets)) {
      out = out || {};
      out.orchestrationPresets = sc.orchestrationPresets;
    }
    return out;
  }
  function applyOrchPayload(p) {
    if (!p) return;
    if (Array.isArray(p.orchestrationPresets)) {
      state.orchPresets = p.orchestrationPresets.map(normOrchPreset).filter(Boolean);
    }
    if (p.orchestration) {
      var o = p.orchestration;
      var roles = {};
      ORCH_ROLE_KEYS.forEach(function (k) {
        roles[k] = normOrchRole(o.roles && typeof o.roles === 'object' ? o.roles[k] : null);
      });
      state.orchestration = {
        mode: typeof o.mode === 'string' ? o.mode : 'auto',
        presetId: typeof o.presetId === 'string' ? o.presetId : '',
        roles: roles,
      };
    }
    renderOrchestration();
  }

  // 写回服务端的补丁：一次只表达一种语义（auto / preset / custom），避免与预设角色互相覆盖
  function orchRolePatch(key) {
    var r = ensureOrchRoles().roles[key];
    if (!orchRoleSpecified(r)) return null;
    var out = { route: r.route, model: r.model };
    if (r.thinkingEffort) out.thinkingEffort = r.thinkingEffort;
    if (typeof r.contextWindow === 'number' && r.contextWindow > 0) out.contextWindow = r.contextWindow;
    return out;
  }
  function orchPatch() {
    var mode = orchMode();
    if (mode === 'auto') return { mode: 'auto' };
    if (mode === 'preset') return { mode: 'preset', presetId: state.orchestration.presetId };
    var roles = {};
    ORCH_ROLE_KEYS.forEach(function (k) { roles[k] = orchRolePatch(k); });
    return { mode: 'custom', roles: roles };
  }
  function orchFallbackArgs(patch) {
    if (patch.mode === 'auto') return { action: 'reset_auto' };
    if (patch.mode === 'preset' && patch.presetId) return { action: 'apply_preset', presetId: patch.presetId };
    var args = { action: 'set', mode: 'custom' };
    ORCH_ROLE_KEYS.forEach(function (k) { args[k] = (patch.roles && patch.roles[k]) || null; });
    return args;
  }

  function setOrchStatus(text) {
    var el = $('orchSaveStatus');
    if (el) el.textContent = text || '';
  }

  // 统一走 neon_dsh_state（getOrchestration / saveOrchestration），失败回退到
  // App-only 的 multimodel_orchestration。
  async function callOrchestrationTool(action, payload) {
    var act = String(action || 'getOrchestration').trim();
    var isSave = act === 'saveOrchestration' || act === 'save' || act === 'set';
    var p = payload || {};
    if (!isSave) {
      var firstErr = null;
      try {
        var sc = await callServerTool('neon_dsh_state', { action: 'getOrchestration' }, 12000);
        if (!orchToolFailed(sc) && extractOrchPayload(sc)) return sc;
        firstErr = new Error(orchToolErrorText(sc));
      } catch (e) { firstErr = e; }
      try {
        var sc2 = await callServerTool('multimodel_orchestration', { action: 'get' }, 12000);
        if (!orchToolFailed(sc2) && extractOrchPayload(sc2)) return sc2;
        throw new Error(orchToolErrorText(sc2));
      } catch (e2) {
        throw new Error((e2 && e2.message) || (firstErr && firstErr.message) || '获取编排设定失败');
      }
    }
    var patch = (p && typeof p === 'object' && p.orchestration && typeof p.orchestration === 'object')
      ? p.orchestration
      : ((p && typeof p === 'object') ? p : {});
    var saveErr = null;
    try {
      var sc3 = await callServerTool('neon_dsh_state', { action: 'saveOrchestration', orchestration: patch }, 15000);
      if (!orchToolFailed(sc3)) return sc3;
      saveErr = new Error(orchToolErrorText(sc3));
    } catch (e3) { saveErr = e3; }
    try {
      var sc4 = await callServerTool('multimodel_orchestration', orchFallbackArgs(patch), 15000);
      if (!orchToolFailed(sc4)) return sc4;
      throw new Error(orchToolErrorText(sc4));
    } catch (e4) {
      throw new Error((e4 && e4.message) || (saveErr && saveErr.message) || '保存编排设定失败');
    }
  }

  async function persistOrchestration(immediate) {
    if (state.orchSaving) {
      state.orchQueued = true;
      state.orchQueuedImmediate = !!immediate || !!state.orchQueuedImmediate;
      return;
    }
    var patch = orchPatch();
    state.orchSaving = true;
    var btn = $('orchSaveBtn');
    if (btn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); }
    setOrchStatus('正在保存…');
    var ok = false, errMsg = '', res = null;
    try {
      res = await callOrchestrationTool('saveOrchestration', { orchestration: patch });
      ok = true;
    } catch (e) { errMsg = (e && e.message) || String(e); }
    state.orchSaving = false;
    if (btn) { btn.disabled = false; btn.removeAttribute('aria-busy'); }
    if (ok) {
      var payload = {};
      if (res && res.orchestration) payload.orchestration = res.orchestration;
      if (res && Array.isArray(res.orchestrationPresets)) payload.orchestrationPresets = res.orchestrationPresets;
      if (payload.orchestration || payload.orchestrationPresets) applyOrchPayload(payload);
      var warns = (res && Array.isArray(res.warnings)) ? res.warnings : [];
      setOrchStatus(warns.length ? ('已保存，但有 ' + warns.length + ' 项提醒：' + warns[0]) : '已保存到服务端');
      if (immediate) showToast(warns.length ? warns[0] : '角色编排设定已保存', warns.length ? 'warn' : 'ok');
    } else {
      setOrchStatus('保存失败：' + errMsg);
      if (immediate) showToast('保存失败：' + errMsg, 'err');
    }
    if (state.orchQueued) {
      var nextImmediate = !!state.orchQueuedImmediate;
      state.orchQueued = false;
      state.orchQueuedImmediate = false;
      persistOrchestration(nextImmediate);
    }
  }

  function scheduleSaveOrchestration() {
    if (state.orchSaveTimer) clearTimeout(state.orchSaveTimer);
    state.orchSaveTimer = setTimeout(function () {
      state.orchSaveTimer = null;
      if (!state.connected) { setOrchStatus('尚未连接宿主，暂未保存'); return; }
      persistOrchestration(false);
    }, 400);
  }

  async function loadOrchestration() {
    var got = null;
    try {
      var sc = await callOrchestrationTool('getOrchestration');
      got = extractOrchPayload(sc);
    } catch (e) {}
    if (got) applyOrchPayload(got);
    else renderOrchestration();
  }

  function applyOrchPreset(id) {
    if (id === ORCH_AUTO_ID) {
      state.orchestration = {
        mode: 'auto', presetId: ORCH_AUTO_ID,
        roles: { planner: blankOrchRole(), executor: blankOrchRole(), reviewer: blankOrchRole() },
      };
      sanitizeOrchestration();
      renderOrchestration();
      persistOrchestration(true);
      return;
    }
    var p = orchPresetById(id);
    if (!p) { showToast('预设不可用：' + id, 'err'); return; }
    var roles = {};
    ORCH_ROLE_KEYS.forEach(function (k) {
      var src = p.roles[k] || blankOrchRole();
      roles[k] = {
        auto: src.auto, route: src.route, model: src.model,
        thinkingEffort: src.thinkingEffort, contextWindow: src.contextWindow,
      };
    });
    state.orchestration = { mode: 'preset', presetId: p.id, roles: roles };
    sanitizeOrchestration();
    renderOrchestration();
    persistOrchestration(true);
  }

  function setOrchRoleMode(key, toAuto) {
    var o = ensureOrchRoles();
    if (toAuto) {
      o.roles[key] = blankOrchRole();
    } else {
      var role = o.roles[key];
      if (!orchRoleSpecified(role)) {
        var next = blankOrchRole();
        next.auto = false;
        next.route = state.selectedRoute || ((state.routes[0] && state.routes[0].route) || '');
        next.model = ($('model') && $('model').value) || '';
        if (!modelById(next.route, next.model)) {
          var ms = enabledModels(routeById(next.route));
          next.model = ms.length ? ms[0].id : '';
        }
        if (!next.model) { showToast('当前没有可用的已启用模型', 'warn'); return; }
        role = next;
      } else {
        role.auto = false;
      }
      o.roles[key] = role;
    }
    afterOrchRoleChange(key, '');
  }

  function afterOrchRoleChange(key, focusKey) {
    var o = ensureOrchRoles();
    var any = ORCH_ROLE_KEYS.some(function (k) { return orchRoleSpecified(o.roles[k]); });
    o.mode = any ? 'custom' : 'auto';
    o.presetId = any ? '' : ORCH_AUTO_ID;   // 手工改动后不再等于任何预设
    state.orchFocus = focusKey || '';
    sanitizeOrchestration();
    renderOrchestration();
    scheduleSaveOrchestration();
  }

  function applyOrchRoleToDispatch(key) {
    var role = ensureOrchRoles().roles[key];
    if (!orchRoleSpecified(role)) { showToast('该角色为「自动」，请先指定模型', 'warn'); return; }
    if (!routeById(role.route) || !modelById(role.route, role.model)) {
      showToast('该角色的模型已不可用', 'err');
      return;
    }
    state.selectedRoute = role.route;
    state.prefill.route = undefined;
    state.prefill.model = role.model;
    state.prefill.contextWindow = (typeof role.contextWindow === 'number' && role.contextWindow > 0)
      ? role.contextWindow : undefined;
    state.prefill.thinkingEffort = role.thinkingEffort || undefined;
    renderRoutePills();
    scheduleSavePrefs();
    updatePreview();
    showToast('已套用「' + orchRoleDef(key).label + '」到派单表单', 'ok');
  }

  function buildOrchPill(p, on) {
    var b = document.createElement('button'); b.type = 'button'; b.className = 'orch-pill';
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.title = p.desc || p.name;
    b.innerHTML = '<span class="orch-pill-name">' + esc(p.name) + '</span>';
    b.addEventListener('click', function () { applyOrchPreset(p.id); });
    return b;
  }

  function buildOrchSelect(label, options, value, ariaLabel, focusKey, onChange) {
    var field = document.createElement('label');
    field.className = 'orch-role-field';
    var k = document.createElement('span'); k.className = 'orch-role-k'; k.textContent = label;
    var box = document.createElement('span'); box.className = 'select select--sm';
    var sel = document.createElement('select');
    sel.setAttribute('aria-label', ariaLabel);
    sel.setAttribute('data-f', focusKey);
    var matched = false;
    options.forEach(function (o) {
      var opt = document.createElement('option'); opt.value = String(o.value); opt.textContent = o.label;
      if (String(o.value) === String(value)) matched = true;
      sel.appendChild(opt);
    });
    if (matched) sel.value = String(value);
    sel.addEventListener('change', function () { onChange(sel.value); });
    box.appendChild(sel);
    box.insertAdjacentHTML('beforeend', ORCH_CARET_SVG);
    field.appendChild(k); field.appendChild(box);
    return field;
  }

  function renderOrchRole(key) {
    var def = orchRoleDef(key);
    var role = ensureOrchRoles().roles[key];
    var specified = orchRoleSpecified(role);
    var card = document.createElement('section');
    card.className = 'orch-role orch-role--' + key;

    var hd = document.createElement('header');
    hd.className = 'orch-role-hd';
    hd.innerHTML =
      '<span class="orch-role-badge">' + esc(def.label) + '</span>' +
      '<button class="btn btn--xs orch-role-apply" type="button" title="把该角色的通道 / 模型 / 参数填入下方派单表单"' +
        (specified ? '' : ' disabled') + '>套用到派单</button>' +
      '<p class="orch-role-desc">' + esc(def.desc) + '</p>';
    card.appendChild(hd);
    hd.querySelector('.orch-role-apply').addEventListener('click', function () { applyOrchRoleToDispatch(key); });

    var seg = document.createElement('div');
    seg.className = 'seg seg--compact';
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', def.label + ' 模型来源');
    [['auto', '自动', '由大模型决定该角色使用的模型'], ['manual', '指定', '指定通道 / 模型 / 参数']].forEach(function (item) {
      var b = document.createElement('button'); b.type = 'button'; b.className = 'seg-item';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', ((item[0] === 'auto') !== specified) ? 'true' : 'false');
      b.textContent = item[1];
      b.title = item[2];
      b.addEventListener('click', function () { setOrchRoleMode(key, item[0] === 'auto'); });
      seg.appendChild(b);
    });
    card.appendChild(seg);

    var fields = document.createElement('div');
    fields.className = 'orch-role-fields';

    var routeOpts = [{ value: '', label: '自动（由大模型决定）' }].concat((state.routes || []).map(function (r) {
      return { value: r.route, label: (r.displayName || r.route) + '（' + enabledModels(r).length + '）' };
    }));
    fields.appendChild(buildOrchSelect('通道', routeOpts, role.route || '', def.label + ' 通道', key + ':route', function (v) {
      var target = ensureOrchRoles().roles[key];
      target.auto = !v; target.route = v || ''; target.model = ''; target.thinkingEffort = ''; target.contextWindow = null;
      if (v) {
        var ms = enabledModels(routeById(v));
        if (ms.length) target.model = ms[0].id;
      }
      afterOrchRoleChange(key, key + ':route');
    }));

    if (role.route) {
      var models = enabledModels(routeById(role.route));
      var modelOpts = models.length
        ? models.map(function (m) {
            var suffix = [];
            if (m.free) suffix.push('免费'); else if (m.multiplier != null) suffix.push('x' + m.multiplier);
            return { value: m.id, label: m.id + (suffix.length ? '  [' + suffix.join(' · ') + ']' : '') };
          })
        : [{ value: '', label: '（该通道无启用模型）' }];
      fields.appendChild(buildOrchSelect('模型', modelOpts, role.model, def.label + ' 模型', key + ':model', function (v) {
        var target = ensureOrchRoles().roles[key];
        if (!v) {
          target.auto = true; target.route = ''; target.model = '';
        } else {
          target.auto = false; target.model = v;
        }
        target.thinkingEffort = ''; target.contextWindow = null;
        afterOrchRoleChange(key, key + ':model');
      }));

      var cur = modelById(role.route, role.model);
      var effs = (cur && Array.isArray(cur.supportedEfforts)) ? cur.supportedEfforts : [];
      var effOpts = [{ value: '', label: '默认' }].concat(effs.map(function (e) { return { value: e, label: e }; }));
      fields.appendChild(buildOrchSelect('思考强度', effOpts, role.thinkingEffort, def.label + ' 思考强度', key + ':effort', function (v) {
        var target = ensureOrchRoles().roles[key];
        target.thinkingEffort = v;
        afterOrchRoleChange(key, key + ':effort');
      }));

      var ctxOpts = (cur && Array.isArray(cur.contextOptions)) ? cur.contextOptions : [];
      var ctxList = [{ value: '', label: '默认' }].concat(ctxOpts.map(function (v) {
        return { value: String(v), label: fmtTok(v) + ((cur && cur.contextWindow && v === cur.contextWindow) ? ' 原生' : '') };
      }));
      fields.appendChild(buildOrchSelect('上下文窗口', ctxList,
        role.contextWindow === null ? '' : String(role.contextWindow),
        def.label + ' 上下文窗口', key + ':ctx', function (v) {
          var target = ensureOrchRoles().roles[key];
          target.contextWindow = v ? Number(v) : null;
          afterOrchRoleChange(key, key + ':ctx');
        }));
    }

    card.appendChild(fields);

    var hint = document.createElement('p');
    hint.className = 'hint orch-role-hint';
    hint.textContent = specified ? orchRoleSummary(role) : '由大模型自主选择该角色使用的模型。';
    card.appendChild(hint);
    return card;
  }

  function renderOrchestration() {
    if (!$('orchCard')) return;
    sanitizeOrchestration();
    var mode = orchMode();
    var presets = availableOrchPresets();

    var pills = $('orchPresets');
    pills.innerHTML = '';
    var activeDesc = mode === 'custom' ? '自定义：三个角色使用下方各自指定的通道 / 模型 / 参数。' : '';
    pills.appendChild(buildOrchPill(ORCH_AUTO_PRESET, mode === 'auto'));
    if (mode === 'auto') activeDesc = ORCH_AUTO_PRESET.desc;
    presets.forEach(function (p) {
      var on = (mode === 'preset' && state.orchestration.presetId === p.id);
      pills.appendChild(buildOrchPill(p, on));
      if (on) activeDesc = p.desc || '';
    });
    var descEl = $('orchPresetDesc');
    if (descEl) descEl.textContent = (activeDesc + (state.orchNote ? ('　' + state.orchNote) : '')).trim();

    var rolesWrap = $('orchRoles');
    rolesWrap.innerHTML = '';
    ORCH_ROLE_KEYS.forEach(function (k) { rolesWrap.appendChild(renderOrchRole(k)); });

    var attach = $('orchAttach');
    if (attach) attach.setAttribute('aria-checked', effectiveOrchAttach() ? 'true' : 'false');

    var body = $('orchBody');
    if (body) body.hidden = !state.orchOpen;
    var expandBtn = $('orchExpandBtn');
    if (expandBtn) {
      expandBtn.setAttribute('aria-expanded', state.orchOpen ? 'true' : 'false');
      expandBtn.textContent = state.orchOpen ? '收起' : '明细';
    }

    if (state.orchFocus) {
      var target = rolesWrap.querySelector('[data-f="' + state.orchFocus + '"]');
      if (target && target.focus) { try { target.focus(); } catch (e) {} }
      state.orchFocus = '';
    }
    updatePreview();
  }

  function effectiveOrchAttach() {
    if (state.orchAttachTouched) return !!state.orchAttach;
    if (state.orchAttach) return true;
    return orchMode() !== 'auto';
  }
  function shouldAttachOrchestration() {
    return effectiveOrchAttach();
  }
  function orchestrationPromptLines() {
    var o = ensureOrchRoles();
    var mode = orchMode();
    var lines = ['[角色编排设定]'];
    if (mode === 'preset') {
      var p = orchPresetById(o.presetId);
      lines.push('- 编排模式：预设「' + (p ? p.name : o.presetId) + '」');
    } else if (mode === 'custom') {
      lines.push('- 编排模式：自定义三角色');
    } else {
      lines.push('- 编排模式：大模型自主架构 (Auto)');
    }
    ORCH_ROLE_KEYS.forEach(function (k) {
      var r = o.roles[k];
      var def = orchRoleDef(k);
      if (!orchRoleSpecified(r)) { lines.push('- ' + def.label + '：由大模型自主选择'); return; }
      var seg = '- ' + def.label + '：route=' + r.route + '，model=' + r.model;
      if (typeof r.contextWindow === 'number' && r.contextWindow > 0) seg += '，上下文窗口=' + r.contextWindow;
      if (r.thinkingEffort) seg += '，思考强度=' + r.thinkingEffort;
      lines.push(seg);
    });
    return lines;
  }

  // Cross-view callbacks consumed by state-bridge / dispatch / model-settings.
  services.register('applyPrefill', applyPrefill)
    .register('applyToolResult', applyToolResult)
    .register('extractOrchPayload', extractOrchPayload)
    .register('applyOrchPayload', applyOrchPayload)
    .register('renderOrchestration', renderOrchestration)
    .register('setRoutes', setRoutes)
    .register('refreshModels', refreshModels)
    .register('orchMode', orchMode)
    .register('orchModeLabel', orchModeLabel)
    .register('shouldAttachOrchestration', shouldAttachOrchestration)
    .register('orchestrationPromptLines', orchestrationPromptLines);

  return {
    renderConnectors: renderConnectors,
    renderConnectorsError: renderConnectorsError,
    checkConnectors: checkConnectors,
    updateConnectors: updateConnectors,
    setRoutes: setRoutes,
    applyPrefill: applyPrefill,
    applyToolResult: applyToolResult,
    refreshModels: refreshModels,
    syncRoutes: syncRoutes,
    orchRoleDef: orchRoleDef,
    ensureOrchRoles: ensureOrchRoles,
    normOrchRole: normOrchRole,
    normOrchPreset: normOrchPreset,
    orchMode: orchMode,
    orchModeLabel: orchModeLabel,
    orchRoleSummary: orchRoleSummary,
    sanitizeOrchestration: sanitizeOrchestration,
    extractOrchPayload: extractOrchPayload,
    applyOrchPayload: applyOrchPayload,
    orchPatch: orchPatch,
    orchFallbackArgs: orchFallbackArgs,
    callOrchestrationTool: callOrchestrationTool,
    persistOrchestration: persistOrchestration,
    scheduleSaveOrchestration: scheduleSaveOrchestration,
    loadOrchestration: loadOrchestration,
    applyOrchPreset: applyOrchPreset,
    setOrchRoleMode: setOrchRoleMode,
    applyOrchRoleToDispatch: applyOrchRoleToDispatch,
    renderOrchestration: renderOrchestration,
    effectiveOrchAttach: effectiveOrchAttach,
    shouldAttachOrchestration: shouldAttachOrchestration,
    orchestrationPromptLines: orchestrationPromptLines,
  };
});
