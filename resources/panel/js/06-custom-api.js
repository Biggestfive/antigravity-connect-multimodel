// Module: custom-api — third-party (custom provider) API registration form, candidate
// model catalogue, per-model parameters and the custom model-manager rows. Shared
// cross-view refresh callbacks are late-bound through `services`.
PanelModules.define('custom-api', ['state-bridge', 'dispatch', 'manage-tools', 'model-settings'], function (ctx) {
  'use strict';
  var sb = ctx['state-bridge'];
  var $ = sb.$;
  var state = sb.state;
  var services = sb.services;
  var callServerTool = sb.callServerTool;
  var esc = sb.esc;
  var fmtTok = sb.fmtTok;
  var showToast = sb.showToast;
  var dispatch = ctx['dispatch'];
  var routeById = dispatch.routeById;
  var renderRoutePills = dispatch.renderRoutePills;
  var renderModels = dispatch.renderModels;
  var tools = ctx['manage-tools'];
  var normalizeManageResult = tools.normalizeManageResult;
  var callManageModelsTool = tools.callManageModelsTool;
  var ms = ctx['model-settings'];
  var normCtx = ms.normCtx;
  var normEff = ms.normEff;
  var pickInitialContextWindow = ms.pickInitialContextWindow;
  var pickInitialEffort = ms.pickInitialEffort;
  var buildMiniField = ms.buildMiniField;
  var renderMgrList = ms.renderMgrList;
  var refreshMgrRowStates = ms.refreshMgrRowStates;

  // ---------- 第三方 API 接入（custom provider，App-only: neon_dsh_state） ----------
  var CUSTOM_API_FORMATS = [
    { api: 'openai-completions', short: 'OpenAI Chat', label: 'OpenAI Chat 兼容', base: 'https://api.openai.com/v1',
      note: '最常见的中转 / 聚合站格式：模型列表 GET {base}/models，对话 POST {base}/chat/completions。' },
    { api: 'openai-responses', short: 'Responses', label: 'OpenAI Responses', base: 'https://api.openai.com/v1',
      note: 'OpenAI 新版 Responses 协议（POST {base}/responses）。' },
    { api: 'anthropic-messages', short: 'Anthropic', label: 'Anthropic Messages', base: 'https://api.anthropic.com',
      note: 'Claude 原生协议；Base URL 一般不带 /v1（服务端会自动拼 /v1/messages）。' },
    { api: 'google-generative-ai', short: 'Gemini', label: 'Google Gemini', base: 'https://generativelanguage.googleapis.com/v1beta',
      note: 'Google Generative Language API，通常以 /v1beta 结尾。' },
  ];
  var CUSTOM_CTX_PRESETS = [8192, 16384, 32768, 65536, 128000, 200000, 400000, 1000000, 2000000];
  var CUSTOM_EFFORT_PRESETS = ['off', 'minimal', 'low', 'medium', 'high'];
  var CUSTOM_DEFAULT_CTX = 128000;
  var ROUTE_ID_RE = /^[a-z][a-z0-9-]{0,63}$/;

  function apiFormatById(api) {
    for (var i = 0; i < CUSTOM_API_FORMATS.length; i++) {
      if (CUSTOM_API_FORMATS[i].api === api) return CUSTOM_API_FORMATS[i];
    }
    return CUSTOM_API_FORMATS[0];
  }
  function isPresetBaseURL(v) {
    return CUSTOM_API_FORMATS.some(function (f) { return f.base === v; });
  }
  function isCustomRoute(route) {
    var r = routeById(route);
    return !!(r && r.kind === 'custom-api');
  }

  function uniqNums(list) {
    var seen = {}, out = [];
    (list || []).forEach(function (v) {
      var n = Number(v);
      if (!isFinite(n) || n <= 0 || seen[n]) return;
      seen[n] = true; out.push(n);
    });
    return out.sort(function (a, b) { return a - b; });
  }
  function uniqStrs(list) {
    var seen = {}, out = [];
    (list || []).forEach(function (v) {
      var s = String(v === null || v === undefined ? '' : v).trim();
      if (!s || seen[s]) return;
      seen[s] = true; out.push(s);
    });
    return out;
  }

  // 候选模型的上下文窗口档位：服务端给了 contextOptions 就直接用，否则按原生窗口推导预设档
  function customCtxOptions(raw) {
    var opts = uniqNums(raw && raw.contextOptions);
    if (opts.length) return opts;
    var base = normCtx(raw && raw.contextWindow);
    var max = normCtx(raw && raw.maxContextWindow);
    if (!base && !max) return [];
    if (!base) base = max;
    var cap = (max && max > base) ? max : base;
    var list = CUSTOM_CTX_PRESETS.filter(function (v) { return v <= cap; });
    list.push(base);
    if (max && max > base) list.push(max);
    return uniqNums(list);
  }
  // 思考强度档位：服务端给了就用；手动补充的模型默认给标准档（可自行选 off）
  function customEffortOptions(raw, manual) {
    var effs = uniqStrs(raw && raw.supportedEfforts);
    if (effs.length) return effs;
    return manual ? CUSTOM_EFFORT_PRESETS.slice() : [];
  }

  function normalizeCustomModel(raw, manual) {
    if (!raw) return null;
    var id = String(raw.id === null || raw.id === undefined ? '' : raw.id).trim();
    if (!id) return null;
    var isManual = !!manual || !!raw.manual;
    var m = {
      id: id,
      name: String(raw.name || id),
      contextWindow: normCtx(raw.contextWindow),
      maxContextWindow: normCtx(raw.maxContextWindow),
      contextOptions: [],
      supportedEfforts: [],
      defaultEffort: typeof raw.defaultEffort === 'string' ? raw.defaultEffort : '',
      currentBudget: normCtx(raw.currentBudget),
      currentEffort: typeof raw.currentEffort === 'string' ? raw.currentEffort : '',
      enabled: raw.enabled === undefined ? true : !!raw.enabled,
      free: !!raw.free,
      multiplier: typeof raw.multiplier === 'number' ? raw.multiplier : null,
      manual: isManual,
    };
    if (isManual && !m.contextWindow) m.contextWindow = CUSTOM_DEFAULT_CTX;
    m.contextOptions = customCtxOptions({
      contextOptions: raw.contextOptions,
      contextWindow: m.contextWindow,
      maxContextWindow: m.maxContextWindow,
    });
    m.supportedEfforts = customEffortOptions(raw, isManual);
    if (isManual && m.supportedEfforts.length && !m.defaultEffort) m.defaultEffort = m.supportedEfforts[0];
    return m;
  }

  // 保存时回传给服务端的模型定义（与 customProviderScan 返回结构保持一致）
  function customModelPayload(m) {
    var out = { id: m.id, name: m.name || m.id };
    var ctx = normCtx(m.contextWindow);
    if (ctx !== null) out.contextWindow = ctx;
    if (Array.isArray(m.contextOptions) && m.contextOptions.length) out.contextOptions = m.contextOptions.slice();
    if (Array.isArray(m.supportedEfforts) && m.supportedEfforts.length) out.supportedEfforts = m.supportedEfforts.slice();
    if (m.defaultEffort) out.defaultEffort = m.defaultEffort;
    return out;
  }

  function buildMgrModelSettings() {
    var modelSettings = {};
    state.mgrModels.forEach(function (m) {
      var s = state.mgrSettings[m.id];
      if (!s) return;
      var item = {};
      var ctxOpts = Array.isArray(m.contextOptions) ? m.contextOptions : [];
      var effOpts = Array.isArray(m.supportedEfforts) ? m.supportedEfforts : [];
      var c = normCtx(s.contextWindow);
      var e = normEff(s.thinkingEffort);
      if (ctxOpts.length && c !== null) item.contextWindow = c;
      if (effOpts.length && e) item.thinkingEffort = e;
      if (item.contextWindow !== undefined || item.thinkingEffort !== undefined) modelSettings[m.id] = item;
    });
    return modelSettings;
  }

  function catalogModelsOf(catalog) {
    if (Array.isArray(catalog)) return catalog;
    if (catalog && Array.isArray(catalog.models)) return catalog.models;
    return null;
  }
  function cacheCustomCatalog(route, catalog, fallback) {
    var list = catalogModelsOf(catalog);
    if (!list || !list.length) list = fallback;
    if (!list || !list.length) return;
    state.customCatalog[route] = list.map(function (m) { return normalizeCustomModel(m, false); }).filter(Boolean);
  }

  async function loadCustomProviders(force) {
    if (force) state.customProvidersLoaded = false;
    try {
      var sc = await callServerTool('neon_dsh_state', { action: 'customProviderList' }, 15000);
      var res = normalizeManageResult(sc);
      if (res.ok) {
        var map = {};
        (Array.isArray(res.providers) ? res.providers : []).forEach(function (p) {
          if (p && p.route) map[String(p.route)] = p;
        });
        state.customProviders = map;
      }
    } catch (e) {}
    state.customProvidersLoaded = true;
    return state.customProviders;
  }
  function ensureCustomProvider(route) {
    if (!isCustomRoute(route)) return Promise.resolve(null);
    if (state.customProviders[route]) return Promise.resolve(state.customProviders[route]);
    return loadCustomProviders().then(function () { return state.customProviders[route] || null; });
  }

  // 候选模型目录：优先通用模型目录接口，回退到本地缓存 / 通道已启用模型
  async function fetchCustomCatalog(route) {
    var list = null;
    try {
      var sc = await callManageModelsTool({ action: 'list', route: route });
      var fromCatalog = catalogModelsOf(sc);
      if (fromCatalog && fromCatalog.length) list = fromCatalog;
    } catch (e) {}
    if (!list) {
      var cached = state.customCatalog[route];
      if (cached && cached.length) list = cached;
    }
    if (!list) {
      var r = routeById(route);
      list = r && Array.isArray(r.models) ? r.models : [];
    }
    return list.map(function (m) { return normalizeCustomModel(m, false); }).filter(Boolean);
  }

  function syncMgrCustomUi() {
    var row = $('mgrAddRow');
    if (!row) return;
    row.hidden = !(isCustomRoute(state.mgrRoute) && state.mgrSupported);
  }

  function addMgrManualModel() {
    var input = $('mgrAddInput');
    var id = (input.value || '').trim();
    if (!id) { showToast('请输入模型 ID', 'err'); input.focus(); return; }
    if (/\s/.test(id)) { showToast('模型 ID 不能包含空格', 'err'); return; }
    if (state.mgrModels.some(function (m) { return m.id === id; })) { showToast('该模型已在目录中', 'warn'); input.value = ''; return; }
    var m = normalizeCustomModel({ id: id, name: id }, true);
    state.mgrModels.push(m);
    state.mgrSelected[id] = true;
    state.mgrInitial[id] = false;
    state.mgrSettings[id] = { contextWindow: pickInitialContextWindow(m), thinkingEffort: pickInitialEffort(m) };
    state.mgrInitialSettings[id] = { contextWindow: null, thinkingEffort: '' };
    input.value = '';
    renderMgrList();
    showToast('已补充模型 ' + id + '，记得点「保存模型配置」', 'ok');
  }

  async function saveCustomModels() {
    var route = state.mgrRoute;
    if (!route) return;
    var p = state.customProviders[route] || {};
    var cr = routeById(route);
    var ids = state.mgrModels.filter(function (m) { return !!state.mgrSelected[m.id]; }).map(function (m) { return m.id; });
    if (!ids.length) { showToast('至少保留 1 个启用模型', 'err'); return; }
    $('mgrSaveBtn').disabled = true;
    try {
      var sc = await callServerTool('neon_dsh_state', {
        action: 'customProviderSave',
        route: route,
        displayName: p.displayName || (cr && cr.displayName) || route,
        api: p.api || 'openai-completions',
        baseURL: p.baseURL || (cr && cr.baseURL) || '',
        apiKey: '',
        models: state.mgrModels.map(customModelPayload),
        enabledModelIds: ids,
        modelSettings: buildMgrModelSettings(),
      }, 45000);
      var res = normalizeManageResult(sc);
      if (!res.ok) throw new Error(res.error || '保存失败');
      if (Array.isArray(res.routes)) services.call('setRoutes', res.routes);
      cacheCustomCatalog(route, res.catalog, state.mgrModels);
      state.mgrModels.forEach(function (m) {
        state.mgrInitial[m.id] = !!state.mgrSelected[m.id];
        var s = state.mgrSettings[m.id];
        if (s) {
          state.mgrInitialSettings[m.id] = {
            contextWindow: normCtx(s.contextWindow),
            thinkingEffort: normEff(s.thinkingEffort),
          };
        }
      });
      refreshMgrRowStates();
      showToast('已保存 ' + route + ' 的 ' + ids.length + ' 个启用模型及参数配置', 'ok');
    } catch (err) {
      showToast('保存失败：' + ((err && err.message) || String(err)), 'err');
    } finally {
      $('mgrSaveBtn').disabled = false;
    }
  }

  async function deleteCustomProvider(route) {
    try {
      var sc = await callServerTool('neon_dsh_state', { action: 'customProviderDelete', route: route }, 30000);
      var res = normalizeManageResult(sc);
      if (!res.ok) throw new Error(res.error || '删除失败');
      delete state.customProviders[route];
      delete state.customCatalog[route];
      if (state.selectedRoute === route) state.selectedRoute = '';
      state.mgrRoute = '';
      if (Array.isArray(res.routes)) services.call('setRoutes', res.routes);
      else services.call('refreshModels');
      if (state.activeTab === 'manage') services.call('ensureManageLoaded');
      showToast('已删除通道 ' + route, 'ok');
    } catch (err) {
      showToast('删除失败：' + ((err && err.message) || String(err)), 'err');
    }
  }

  // ---------- 接入 / 编辑表单 ----------
  function setCpScanStatus(text, kind) {
    var el = $('cpScanStatus');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'hint' + (kind === 'ok' ? ' hint--ok' : (kind === 'err' ? ' hint--err' : (kind === 'warn' ? ' hint--warn' : '')));
  }
  function markCpInvalid(id, message) {
    var el = $(id);
    if (el) { el.setAttribute('aria-invalid', 'true'); el.focus(); }
    showToast(message, 'err');
  }
  function cpSelectedIds() {
    return state.cp.models.filter(function (m) { return !!state.cp.selected[m.id]; }).map(function (m) { return m.id; });
  }
  function updateCpCount() {
    var el = $('cpCount');
    if (el) el.textContent = '候选 ' + state.cp.models.length + ' · 已选 ' + cpSelectedIds().length;
  }

  // mode: 'reset' 默认勾选 | 'keep' 保留已有勾选与参数 | 'catalog' 按模型自带 enabled 标记
  function applyCpModels(models, mode) {
    var cp = state.cp;
    var prevSel = cp.selected;
    var prevSet = cp.settings;
    cp.models = models;
    if (mode !== 'keep') { cp.selected = {}; cp.settings = {}; }
    var total = models.length;
    models.forEach(function (m, i) {
      if (mode === 'catalog') {
        cp.selected[m.id] = !!m.enabled;
      } else if (mode !== 'keep' || prevSel[m.id] === undefined) {
        cp.selected[m.id] = total <= 12 ? true : i < 12;
      }
      if (mode !== 'keep' || !prevSet[m.id]) {
        cp.settings[m.id] = { contextWindow: pickInitialContextWindow(m), thinkingEffort: pickInitialEffort(m) };
      }
    });
  }

  function syncCpApiHint() {
    var f = apiFormatById(state.cp.api);
    var hint = $('cpApiHint');
    if (hint) hint.textContent = f.label + '（' + f.api + '）· ' + f.note;
    var base = $('cpBaseURL');
    if (base) {
      base.placeholder = f.base;
      var cur = (base.value || '').trim();
      if (!cur || isPresetBaseURL(cur)) base.value = f.base;
    }
  }

  function renderCpApiSeg() {
    var wrap = $('cpApiSeg');
    if (!wrap) return;
    wrap.innerHTML = '';
    CUSTOM_API_FORMATS.forEach(function (f) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'seg-item';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', f.api === state.cp.api ? 'true' : 'false');
      b.setAttribute('data-api', f.api);
      b.title = f.label + '（' + f.api + '）';
      b.textContent = f.short;
      b.addEventListener('click', function () {
        if (state.cp.api === f.api) return;
        state.cp.api = f.api;
        state.cp.apiTouched = true;
        renderCpApiSeg();
      });
      wrap.appendChild(b);
    });
    syncCpApiHint();
  }

  function toggleCpModel(id) {
    var cp = state.cp;
    cp.selected[id] = !cp.selected[id];
    var on = !!cp.selected[id];
    var entry = cp.rows[id];
    if (entry && entry.row) {
      entry.row.setAttribute('aria-checked', on ? 'true' : 'false');
      if (on) entry.row.classList.remove('is-off');
      else entry.row.classList.add('is-off');
      if (entry.switchEl) entry.switchEl.setAttribute('aria-checked', on ? 'true' : 'false');
    }
    updateCpCount();
  }

  function bindCpMiniSelect(f, id, key, isNumber) {
    ['click', 'mousedown', 'mouseup', 'keydown', 'keyup', 'change'].forEach(function (type) {
      f.select.addEventListener(type, function (e) { e.stopPropagation(); });
    });
    f.wrap.addEventListener('click', function (e) { e.stopPropagation(); });
    f.field.addEventListener('click', function (e) { e.stopPropagation(); });
    f.select.addEventListener('change', function () {
      if (!state.cp.settings[id]) state.cp.settings[id] = { contextWindow: null, thinkingEffort: '' };
      state.cp.settings[id][key] = isNumber ? Number(f.select.value) : String(f.select.value);
    });
  }

  function renderCpModelList() {
    var list = $('cpModelList');
    if (!list) return;
    var cp = state.cp;
    cp.rows = {};
    var q = (($('cpSearch') && $('cpSearch').value) || '').trim().toLowerCase();
    var filtered = cp.models.filter(function (m) {
      if (!q) return true;
      return String(m.id).toLowerCase().indexOf(q) >= 0 || String(m.name || '').toLowerCase().indexOf(q) >= 0;
    });
    updateCpCount();
    if (!filtered.length) {
      list.innerHTML = '<div class="empty">' +
        (cp.models.length ? '无匹配模型' : '尚未获取候选模型：点「自动扫描可用模型」，或在下方手动补充模型 ID') + '</div>';
      return;
    }
    var frag = document.createDocumentFragment();
    filtered.forEach(function (m) {
      var on = !!cp.selected[m.id];
      var checked = on ? 'true' : 'false';
      var cur = cp.settings[m.id] || {};
      var row = document.createElement('div');
      row.className = 'model-row is-static' + (on ? '' : ' is-off');
      row.setAttribute('data-model-id', m.id);
      row.innerHTML =
        '<div class="model-main">' +
          '<span class="mid" title="' + esc(m.id) + '">' + esc(m.id) + '</span>' +
          (m.name && m.name !== m.id ? '<span class="mname" title="' + esc(m.name) + '">' + esc(m.name) + '</span>' : '') +
          '<span class="mmeta">' +
            (m.manual ? '<span class="tag">手动</span>' : '') +
            (m.contextWindow ? '<span class="tag tag--mono">' + fmtTok(m.contextWindow) + '</span>' : '') +
          '</span>' +
          '<button class="switch" type="button" aria-checked="' + checked + '" aria-label="启用 ' + esc(m.id) + '"></button>' +
        '</div>';
      var switchEl = row.querySelector('.switch');
      var ctxOpts = Array.isArray(m.contextOptions) ? m.contextOptions : [];
      var effOpts = Array.isArray(m.supportedEfforts) ? m.supportedEfforts : [];
      if (ctxOpts.length || effOpts.length) {
        var params = document.createElement('div');
        params.className = 'model-params';
        params.setAttribute('data-no-toggle', '');
        if (ctxOpts.length) {
          var ctxField = buildMiniField('上下文', ctxOpts.map(function (v) {
            return { value: String(v), label: fmtTok(v) + (m.contextWindow && v === m.contextWindow ? ' (原生)' : '') };
          }), normCtx(cur.contextWindow) !== null ? normCtx(cur.contextWindow) : ctxOpts[ctxOpts.length - 1], '上下文窗口');
          params.appendChild(ctxField.field);
          bindCpMiniSelect(ctxField, m.id, 'contextWindow', true);
        }
        if (effOpts.length) {
          var effField = buildMiniField('思考', effOpts.map(function (e) {
            return { value: String(e), label: String(e) };
          }), normEff(cur.thinkingEffort) || effOpts[0], '思考强度');
          params.appendChild(effField.field);
          bindCpMiniSelect(effField, m.id, 'thinkingEffort', false);
        }
        row.appendChild(params);
      }
      switchEl.addEventListener('click', function (e) { e.stopPropagation(); toggleCpModel(m.id); });
      cp.rows[m.id] = { row: row, switchEl: switchEl };
      frag.appendChild(row);
    });
    list.innerHTML = '';
    list.appendChild(frag);
  }

  function addCpManualModel() {
    var input = $('cpAddInput');
    var id = (input.value || '').trim();
    if (!id) { showToast('请输入模型 ID', 'err'); input.focus(); return; }
    if (/\s/.test(id)) { showToast('模型 ID 不能包含空格', 'err'); return; }
    var cp = state.cp;
    if (cp.models.some(function (m) { return m.id === id; })) { showToast('该模型已在候选列表中', 'warn'); input.value = ''; return; }
    var m = normalizeCustomModel({ id: id, name: id }, true);
    cp.models.push(m);
    cp.selected[id] = true;
    cp.settings[id] = { contextWindow: pickInitialContextWindow(m), thinkingEffort: pickInitialEffort(m) };
    input.value = '';
    renderCpModelList();
    showToast('已补充模型 ' + id, 'ok');
  }

  function openCustomForm(route) {
    var cp = state.cp;
    var editing = route || '';
    var p = editing ? (state.customProviders[editing] || {}) : {};
    cp.open = true;
    cp.editing = editing;
    cp.busy = false;
    cp.models = [];
    cp.selected = {};
    cp.settings = {};
    cp.rows = {};
    cp.api = p.api || 'openai-completions';
    cp.apiTouched = false;

    var routeEl = $('cpRoute');
    routeEl.value = editing;
    routeEl.readOnly = !!editing;
    routeEl.setAttribute('aria-invalid', 'false');
    $('cpName').value = p.displayName || '';
    $('cpBaseURL').value = p.baseURL || '';
    $('cpBaseURL').setAttribute('aria-invalid', 'false');
    $('cpApiKey').value = '';
    $('cpApiKey').setAttribute('aria-invalid', 'false');
    $('cpSearch').value = '';
    $('cpAddInput').value = '';
    setCpScanStatus('', '');
    $('cpTitle').textContent = editing ? ('编辑第三方 API · ' + editing) : '接入第三方 API';
    $('cpSaveBtn').textContent = editing ? '保存并更新' : '保存并接入';
    $('cpRouteHint').textContent = editing
      ? '通道 ID 保存后不可修改。'
      : '英文小写字母开头，可含数字与连字符（如 openrouter）。';
    $('cpKeyHint').textContent = editing
      ? ('留空表示保留原 Key' + (p.apiKeyMasked ? ('（当前 ' + p.apiKeyMasked + '）') : '') + '；填写则覆盖。')
      : '密钥仅写入本机 DSH 配置，界面只回显脱敏值。';

    renderCpApiSeg();
    renderCpModelList();
    var card = $('customApiCard');
    card.hidden = false;

    if (editing) {
      if (!state.customProviders[editing]) {
        // 通道元信息尚未拉到时补拉一次，只回填仍为空的字段，避免覆盖用户输入
        loadCustomProviders(true).then(function () {
          if (state.cp.editing !== editing) return;
          var p2 = state.customProviders[editing];
          if (!p2) return;
          if (p2.api && !state.cp.apiTouched) { state.cp.api = p2.api; renderCpApiSeg(); }
          if (p2.displayName && !$('cpName').value) $('cpName').value = p2.displayName;
          var curBase = ($('cpBaseURL').value || '').trim();
          if (p2.baseURL && (!curBase || isPresetBaseURL(curBase))) $('cpBaseURL').value = p2.baseURL;
          if (p2.apiKeyMasked) {
            $('cpKeyHint').textContent = '留空表示保留原 Key（当前 ' + p2.apiKeyMasked + '）；填写则覆盖。';
          }
        });
      }
      fetchCustomCatalog(editing).then(function (models) {
        if (state.cp.editing !== editing || state.cp.models.length) return;
        applyCpModels(models, 'catalog');
        renderCpModelList();
      });
    }
    if (card.scrollIntoView) {
      try { card.scrollIntoView({ block: 'nearest' }); } catch (e) { card.scrollIntoView(); }
    }
  }

  function closeCustomForm() {
    var cp = state.cp;
    cp.open = false;
    cp.editing = '';
    cp.busy = false;
    cp.models = [];
    cp.selected = {};
    cp.settings = {};
    cp.rows = {};
    var card = $('customApiCard');
    if (card) card.hidden = true;
  }

  async function scanCustomModels() {
    var cp = state.cp;
    if (cp.busy) return;
    var baseURL = ($('cpBaseURL').value || '').trim();
    var apiKey = ($('cpApiKey').value || '').trim();
    if (!baseURL) { markCpInvalid('cpBaseURL', '请先填写 Base URL'); return; }
    if (!/^https?:\/\//i.test(baseURL)) { markCpInvalid('cpBaseURL', 'Base URL 需以 http:// 或 https:// 开头'); return; }
    if (!apiKey && !cp.editing) { markCpInvalid('cpApiKey', '请先填写 API Key'); return; }

    cp.busy = true;
    var btn = $('cpScanBtn');
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    setCpScanStatus('正在扫描可用模型…', '');
    try {
      var args = { action: 'customProviderScan', api: cp.api, baseURL: baseURL, apiKey: apiKey };
      if (cp.editing) args.route = cp.editing;
      var sc = await callServerTool('neon_dsh_state', args, 45000);
      var res = normalizeManageResult(sc);
      if (!res.ok) throw new Error(res.error || '扫描失败');
      var raw = Array.isArray(res.models) ? res.models : [];
      var models = raw.map(function (m) { return normalizeCustomModel(m, false); }).filter(Boolean);
      // 保留手动补充的模型
      var manualOnes = cp.models.filter(function (m) { return m.manual; });
      var seen = {};
      var merged = models.filter(function (m) { if (seen[m.id]) return false; seen[m.id] = true; return true; });
      manualOnes.forEach(function (m) { if (!seen[m.id]) { seen[m.id] = true; merged.push(m); } });
      applyCpModels(merged, 'keep');
      renderCpModelList();
      if (!models.length) {
        setCpScanStatus('接口未返回任何模型，可手动补充模型 ID。', 'warn');
      } else {
        setCpScanStatus('扫描到 ' + models.length + ' 个模型，默认勾选 ' + cpSelectedIds().length + ' 个（可一键全选 / 清空）。', 'ok');
      }
    } catch (err) {
      setCpScanStatus('扫描失败：' + ((err && err.message) || String(err)), 'err');
      showToast('扫描失败', 'err');
    } finally {
      cp.busy = false;
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    }
  }

  async function saveCustomProvider() {
    var cp = state.cp;
    if (cp.busy) return;
    var route = ($('cpRoute').value || '').trim().toLowerCase();
    var displayName = ($('cpName').value || '').trim();
    var baseURL = ($('cpBaseURL').value || '').trim();
    var apiKey = ($('cpApiKey').value || '').trim();

    if (!route || !ROUTE_ID_RE.test(route)) {
      markCpInvalid('cpRoute', '通道 ID 需以小写字母开头，仅含小写字母、数字与连字符');
      return;
    }
    if (!cp.editing && routeById(route)) {
      markCpInvalid('cpRoute', '该通道 ID 已存在，请在通道胶囊中选中后点「编辑」');
      return;
    }
    if (!baseURL || !/^https?:\/\//i.test(baseURL)) {
      markCpInvalid('cpBaseURL', 'Base URL 需以 http:// 或 https:// 开头');
      return;
    }
    if (!apiKey && !cp.editing) { markCpInvalid('cpApiKey', '首次接入需要填写 API Key'); return; }
    var ids = cpSelectedIds();
    if (!ids.length) { showToast('请至少勾选 1 个要启用的模型', 'err'); return; }

    var modelSettings = {};
    cp.models.forEach(function (m) {
      var s = cp.settings[m.id];
      if (!s) return;
      var item = {};
      var ctxOpts = Array.isArray(m.contextOptions) ? m.contextOptions : [];
      var effOpts = Array.isArray(m.supportedEfforts) ? m.supportedEfforts : [];
      var c = normCtx(s.contextWindow);
      var e = normEff(s.thinkingEffort);
      if (ctxOpts.length && c !== null) item.contextWindow = c;
      if (effOpts.length && e) item.thinkingEffort = e;
      if (item.contextWindow !== undefined || item.thinkingEffort !== undefined) modelSettings[m.id] = item;
    });

    cp.busy = true;
    var btn = $('cpSaveBtn');
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    try {
      var sc = await callServerTool('neon_dsh_state', {
        action: 'customProviderSave',
        route: route,
        displayName: displayName || route,
        api: cp.api,
        baseURL: baseURL,
        apiKey: apiKey,
        models: cp.models.map(customModelPayload),
        enabledModelIds: ids,
        modelSettings: modelSettings,
      }, 45000);
      var res = normalizeManageResult(sc);
      if (!res.ok) throw new Error(res.error || '保存失败');
      cacheCustomCatalog(route, res.catalog, cp.models);
      state.customProvidersLoaded = false;
      state.selectedRoute = route;
      state.prefill.route = undefined;
      state.mgrRoute = route;
      closeCustomForm();
      if (Array.isArray(res.routes)) services.call('setRoutes', res.routes);
      else services.call('refreshModels');
      loadCustomProviders().then(function () {
        if (state.activeTab !== 'manage') return;
        services.call('renderMgrRoutePills');
        services.call('renderAccountSection');
        services.call('loadManagedModels', route);
      });
      showToast('已接入 ' + route + '（启用 ' + ids.length + ' 个模型）', 'ok');
    } catch (err) {
      showToast('保存失败：' + ((err && err.message) || String(err)), 'err');
    } finally {
      cp.busy = false;
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    }
  }

  // Cross-view callbacks consumed by model-settings / accounts (late bound; avoids a cycle).
  services.register('fetchCustomCatalog', fetchCustomCatalog)
    .register('saveCustomModels', saveCustomModels);

  return {
    apiFormatById: apiFormatById,
    isPresetBaseURL: isPresetBaseURL,
    isCustomRoute: isCustomRoute,
    uniqNums: uniqNums,
    uniqStrs: uniqStrs,
    customCtxOptions: customCtxOptions,
    customEffortOptions: customEffortOptions,
    normalizeCustomModel: normalizeCustomModel,
    customModelPayload: customModelPayload,
    buildMgrModelSettings: buildMgrModelSettings,
    catalogModelsOf: catalogModelsOf,
    cacheCustomCatalog: cacheCustomCatalog,
    loadCustomProviders: loadCustomProviders,
    ensureCustomProvider: ensureCustomProvider,
    fetchCustomCatalog: fetchCustomCatalog,
    syncMgrCustomUi: syncMgrCustomUi,
    addMgrManualModel: addMgrManualModel,
    saveCustomModels: saveCustomModels,
    deleteCustomProvider: deleteCustomProvider,
    setCpScanStatus: setCpScanStatus,
    markCpInvalid: markCpInvalid,
    cpSelectedIds: cpSelectedIds,
    updateCpCount: updateCpCount,
    applyCpModels: applyCpModels,
    syncCpApiHint: syncCpApiHint,
    renderCpApiSeg: renderCpApiSeg,
    toggleCpModel: toggleCpModel,
    bindCpMiniSelect: bindCpMiniSelect,
    renderCpModelList: renderCpModelList,
    addCpManualModel: addCpManualModel,
    openCustomForm: openCustomForm,
    closeCustomForm: closeCustomForm,
    scanCustomModels: scanCustomModels,
    saveCustomProvider: saveCustomProvider,
  };
});

