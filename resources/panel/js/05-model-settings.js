// Module: model-settings — per-route model catalog state, context-window / thinking-effort
// overrides and the model manager list rendering.
PanelModules.define('model-settings', ['state-bridge', 'dispatch', 'manage-tools'], function (ctx) {
  'use strict';
  var sb = ctx['state-bridge'];
  var $ = sb.$;
  var state = sb.state;
  var services = sb.services;
  var esc = sb.esc;
  var fmtTok = sb.fmtTok;
  var showToast = sb.showToast;
  var routeById = ctx['dispatch'].routeById;
  var tools = ctx['manage-tools'];
  var callManageModelsTool = tools.callManageModelsTool;

  // ---------- 模型参数（上下文窗口 / 思考强度）----------
  function normCtx(v) { return (typeof v === 'number' && isFinite(v) && v > 0) ? v : null; }
  function normEff(v) { return typeof v === 'string' ? v : ''; }

  // currentBudget ?? contextWindow（并校验落在 contextOptions 内）
  function pickInitialContextWindow(m) {
    var opts = Array.isArray(m.contextOptions) ? m.contextOptions : [];
    var cands = [];
    if (typeof m.currentBudget === 'number' && m.currentBudget > 0) cands.push(m.currentBudget);
    if (typeof m.contextWindow === 'number' && m.contextWindow > 0) cands.push(m.contextWindow);
    for (var i = 0; i < cands.length; i++) {
      if (!opts.length || opts.indexOf(cands[i]) >= 0) return cands[i];
    }
    return opts.length ? opts[opts.length - 1] : null;
  }

  // currentEffort ?? defaultEffort ?? ''（并校验落在 supportedEfforts 内）
  function pickInitialEffort(m) {
    var effs = Array.isArray(m.supportedEfforts) ? m.supportedEfforts : [];
    var cands = [];
    if (typeof m.currentEffort === 'string' && m.currentEffort) cands.push(m.currentEffort);
    if (typeof m.defaultEffort === 'string' && m.defaultEffort) cands.push(m.defaultEffort);
    for (var i = 0; i < cands.length; i++) {
      if (!effs.length || effs.indexOf(cands[i]) >= 0) return cands[i];
    }
    return effs.length ? effs[0] : '';
  }

  function isCustomRoute(route) {
    var r = routeById(route);
    return !!(r && r.kind === 'custom-api');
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

  function syncMgrCustomUi() {
    var row = $('mgrAddRow');
    if (!row) return;
    row.hidden = !(isCustomRoute(state.mgrRoute) && state.mgrSupported);
  }

  function mgrSettingsDirty(id) {
    var a = state.mgrSettings[id] || {};
    var b = state.mgrInitialSettings[id] || {};
    return normCtx(a.contextWindow) !== normCtx(b.contextWindow) ||
           normEff(a.thinkingEffort) !== normEff(b.thinkingEffort);
  }

  function isMgrRowDirty(id) {
    return (!!state.mgrSelected[id] !== !!state.mgrInitial[id]) || mgrSettingsDirty(id);
  }

  // ---------- 模型列表就地更新 ----------
  function updateMgrCount() {
    var enabledCnt = state.mgrModels.filter(function (m) { return !!state.mgrSelected[m.id]; }).length;
    var dirtyCnt = state.mgrModels.filter(function (m) { return isMgrRowDirty(m.id); }).length;
    $('mgrCount').textContent = '已启用 ' + enabledCnt + ' / ' + state.mgrModels.length +
      (dirtyCnt ? (' · ' + dirtyCnt + ' 项待保存') : '');
  }

  function setMgrSetting(id, key, value) {
    if (!state.mgrSettings[id]) state.mgrSettings[id] = { contextWindow: null, thinkingEffort: '' };
    state.mgrSettings[id][key] = value;
    applyMgrRowState(id);
    updateMgrCount();
  }

  function applyMgrRowState(id) {
    var entry = state.mgrRows && state.mgrRows[id];
    if (!entry || !entry.row) return;
    var on = !!state.mgrSelected[id];
    var checked = on ? 'true' : 'false';
    entry.row.setAttribute('aria-checked', checked);
    if (on) entry.row.classList.remove('is-off');
    else entry.row.classList.add('is-off');
    if (isMgrRowDirty(id)) entry.row.classList.add('is-dirty');
    else entry.row.classList.remove('is-dirty');
    if (entry.switchEl) entry.switchEl.setAttribute('aria-checked', checked);

    var cur = state.mgrSettings[id] || {};
    var init = state.mgrInitialSettings[id] || {};
    if (entry.ctxWrap) {
      if (normCtx(cur.contextWindow) !== normCtx(init.contextWindow)) entry.ctxWrap.classList.add('is-changed');
      else entry.ctxWrap.classList.remove('is-changed');
    }
    if (entry.effWrap) {
      if (normEff(cur.thinkingEffort) !== normEff(init.thinkingEffort)) entry.effWrap.classList.add('is-changed');
      else entry.effWrap.classList.remove('is-changed');
    }
  }

  function refreshMgrRowStates() {
    Object.keys(state.mgrRows || {}).forEach(applyMgrRowState);
    updateMgrCount();
  }

  function toggleMgrModel(id) {
    state.mgrSelected[id] = !state.mgrSelected[id];
    applyMgrRowState(id);
    updateMgrCount();
  }

  function setMgrUnavailable(message, countText) {
    state.mgrSupported = false;
    state.mgrModels = [];
    state.mgrSelected = {};
    state.mgrInitial = {};
    state.mgrSettings = {};
    state.mgrInitialSettings = {};
    state.mgrRows = {};
    $('mgrCount').textContent = countText || '已启用 0 / 0';
    $('mgrAllBtn').disabled = true;
    $('mgrInvertBtn').disabled = true;
    $('mgrSaveBtn').disabled = true;
    $('mgrList').innerHTML = '<div class="empty">' + esc(message) + '</div>';
    syncMgrCustomUi();
  }

  // 刷新当前通道的模型型号：让后端重新扫描 / 同步一次目录，再用返回的 catalog 就地重建列表。
  // 固定模型通道同样允许点击（后端会回落到重载本地 channels.json 目录）。
  async function refreshManagedModels() {
    if (!state.mgrRoute) return;
    var route = state.mgrRoute;
    var btn = $('mgrRefreshBtn');
    if (btn) {
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
      btn.textContent = '刷新中…';
    }
    try {
      var sc = await callManageModelsTool({ action: 'refresh', route: route });
      if (Array.isArray(sc.routes)) services.call('setRoutes', sc.routes);
      // 刷新期间可能已切到别的通道，丢弃过期响应，避免覆盖当前 UI
      if (route !== state.mgrRoute) return;

      var catalogModels = (sc.catalog && Array.isArray(sc.catalog.models)) ? sc.catalog.models : null;
      var custom = isCustomRoute(route);
      var r = routeById(route);
      var supported = !!(r && r.supportsModelManager);
      if (catalogModels && (supported || custom)) {
        state.mgrSupported = true;
        state.mgrRows = {};
        state.mgrModels = catalogModels;
        state.mgrSelected = {};
        state.mgrInitial = {};
        state.mgrSettings = {};
        state.mgrInitialSettings = {};
        state.mgrModels.forEach(function (m) {
          state.mgrSelected[m.id] = !!m.enabled;
          state.mgrInitial[m.id] = !!m.enabled;
          var initCtx = pickInitialContextWindow(m);
          var initEff = pickInitialEffort(m);
          state.mgrSettings[m.id] = { contextWindow: initCtx, thinkingEffort: initEff };
          state.mgrInitialSettings[m.id] = { contextWindow: initCtx, thinkingEffort: initEff };
        });
        $('mgrAllBtn').disabled = false;
        $('mgrInvertBtn').disabled = false;
        $('mgrSaveBtn').disabled = false;
        // custom-api 的通道元信息（baseURL / 已启用模型）可能被后端改写，下次按最新重拉
        if (custom) state.customProvidersLoaded = false;
        syncMgrCustomUi();
        renderMgrList();
      } else {
        // 后端未回传可用 catalog：退回常规加载（固定模型通道会显示友好提示）
        await loadManagedModels(route);
      }

      var total = catalogModels ? catalogModels.length : state.mgrModels.length;
      if (typeof sc.totalCatalog === 'number') total = sc.totalCatalog;
      else if (typeof sc.total === 'number') total = sc.total;
      var addedCount = typeof sc.addedCount === 'number' ? sc.addedCount : 0;
      var source = sc.source;
      var text;
      if (source === 'custom_api_scan') {
        text = '已刷新 ' + route + '：共 ' + total + ' 个模型';
        if (addedCount > 0) text += '（新增 ' + addedCount + ' 个，默认未启用）';
      } else if (source === 'connector_live') {
        text = '已直连 ' + route + ' 拉取最新模型：共 ' + total + ' 个';
        if (addedCount > 0) text += '（新增 ' + addedCount + ' 个，默认未启用）';
      } else if (source === 'sync_routes') {
        text = '已同步 ' + route + ' 模型目录：共 ' + total + ' 个';
        if (addedCount > 0) text += '（新增 ' + addedCount + ' 个）';
      } else {
        text = '已重载 ' + route + ' 本地模型目录：共 ' + total + ' 个';
      }
      // 直连未命中、后端已回退本地目录时明确告知，避免把旧目录当成最新结果。
      if (source !== 'connector_live' && source !== 'custom_api_scan' && sc.liveError) {
        text += '（直连未命中，已回退本地）';
      }
      showToast(text, 'ok');
    } catch (err) {
      showToast('刷新模型失败：' + ((err && err.message) || String(err)), 'err');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.removeAttribute('aria-busy');
        btn.textContent = '刷新模型';
      }
    }
  }

  async function loadManagedModels(route) {
    var r = routeById(route);
    var custom = !!(r && r.kind === 'custom-api');
    state.mgrRows = {};
    state.mgrSupported = false;
    syncMgrCustomUi();
    if (!custom && (!r || !r.supportsModelManager)) {
      setMgrUnavailable('当前通道使用固定默认模型，无需管理目录', '不支持');
      return;
    }
    $('mgrList').innerHTML = '<div class="empty">加载模型目录中…</div>';
    $('mgrAllBtn').disabled = true;
    $('mgrInvertBtn').disabled = true;
    $('mgrSaveBtn').disabled = true;
    try {
      var models;
      if (custom) {
        models = await services.call('fetchCustomCatalog', route);
      } else {
        var sc = await callManageModelsTool({ action: 'list', route: route });
        models = Array.isArray(sc.models) ? sc.models : [];
      }
      // 加载期间可能已切到别的通道，丢弃过期响应
      if (route !== state.mgrRoute) return;
      state.mgrSupported = true;
      state.mgrModels = models;
      state.mgrSelected = {};
      state.mgrInitial = {};
      state.mgrSettings = {};
      state.mgrInitialSettings = {};
      state.mgrModels.forEach(function (m) {
        state.mgrSelected[m.id] = !!m.enabled;
        state.mgrInitial[m.id] = !!m.enabled;
        var initCtx = pickInitialContextWindow(m);
        var initEff = pickInitialEffort(m);
        state.mgrSettings[m.id] = { contextWindow: initCtx, thinkingEffort: initEff };
        state.mgrInitialSettings[m.id] = { contextWindow: initCtx, thinkingEffort: initEff };
      });
      $('mgrAllBtn').disabled = false;
      $('mgrInvertBtn').disabled = false;
      $('mgrSaveBtn').disabled = false;
      syncMgrCustomUi();
      renderMgrList();
    } catch (err) {
      if (route !== state.mgrRoute) return;
      setMgrUnavailable('加载失败：' + ((err && err.message) || String(err)));
    }
  }

  // 构建一个「标签 + 微型下拉」字段
  function buildMiniField(label, options, currentValue, ariaLabel) {
    var field = document.createElement('label');
    field.className = 'mini-field';
    var k = document.createElement('span');
    k.className = 'mini-k';
    k.textContent = label;
    var wrap = document.createElement('span');
    wrap.className = 'mini-select';
    var sel = document.createElement('select');
    sel.className = 'select--mini';
    sel.setAttribute('aria-label', ariaLabel);
    var matched = false;
    options.forEach(function (o) {
      var opt = document.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      if (String(o.value) === String(currentValue)) matched = true;
      sel.appendChild(opt);
    });
    if (matched) sel.value = String(currentValue);
    wrap.appendChild(sel);
    wrap.insertAdjacentHTML('beforeend',
      '<svg class="mini-caret" viewBox="0 0 12 12" aria-hidden="true">' +
      '<path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>');
    field.appendChild(k);
    field.appendChild(wrap);
    return { field: field, wrap: wrap, select: sel };
  }

  // 绑定微型下拉：必须 stopPropagation，避免误触发整行的启用开关
  function bindMiniSelect(f, id, key, isNumber) {
    ['click', 'mousedown', 'mouseup', 'keydown', 'keyup', 'change'].forEach(function (type) {
      f.select.addEventListener(type, function (e) { e.stopPropagation(); });
    });
    f.wrap.addEventListener('click', function (e) { e.stopPropagation(); });
    f.field.addEventListener('click', function (e) { e.stopPropagation(); });
    f.select.addEventListener('change', function () {
      setMgrSetting(id, key, isNumber ? Number(f.select.value) : String(f.select.value));
    });
  }

  function renderMgrList() {
    var list = $('mgrList');
    var q = (($('mgrSearch') && $('mgrSearch').value) || '').trim().toLowerCase();
    updateMgrCount();
    var filtered = state.mgrModels.filter(function (m) {
      if (!q) return true;
      return String(m.id || '').toLowerCase().indexOf(q) >= 0 || String(m.name || '').toLowerCase().indexOf(q) >= 0;
    });
    state.mgrRows = {};
    if (!filtered.length) { list.innerHTML = '<div class="empty">无匹配模型</div>'; return; }
    var frag = document.createDocumentFragment();
    filtered.forEach(function (m) {
      var on = !!state.mgrSelected[m.id];
      var checked = on ? 'true' : 'false';
      var row = document.createElement('div');
      row.className = 'model-row' + (on ? '' : ' is-off') + (isMgrRowDirty(m.id) ? ' is-dirty' : '');
      // 整行即开关：键盘 Enter / Space 等价于点击
      row.setAttribute('role', 'switch');
      row.setAttribute('aria-checked', checked);
      row.setAttribute('tabindex', '0');
      row.setAttribute('aria-label', '启用 ' + m.id);

      var ctxOpts = Array.isArray(m.contextOptions) ? m.contextOptions : [];
      var effOpts = Array.isArray(m.supportedEfforts) ? m.supportedEfforts : [];
      var cur = state.mgrSettings[m.id] || {};

      var tags = '';
      if (m.free) tags += '<span class="tag tag--ok">免费</span>';
      else if (m.multiplier != null) tags += '<span class="tag tag--mono">x' + esc(m.multiplier) + '</span>';
      if (m.contextWindow && !ctxOpts.length) tags += '<span class="tag tag--mono">' + fmtTok(m.contextWindow) + '</span>';

      // 上行：id + 名称 + 倍率徽章 + 启用开关
      row.innerHTML =
        '<div class="model-main">' +
          '<span class="mid" title="' + esc(m.id) + '">' + esc(m.id) + '</span>' +
          (m.name && m.name !== m.id ? '<span class="mname" title="' + esc(m.name) + '">' + esc(m.name) + '</span>' : '') +
          '<span class="mmeta">' + tags + '</span>' +
          '<button class="switch" type="button" tabindex="-1" aria-hidden="true" aria-checked="' + checked + '"></button>' +
        '</div>';
      var switchEl = row.querySelector('.switch');
      var entry = { row: row, switchEl: switchEl, ctxWrap: null, effWrap: null };

      // 下行：参数调节条（仅当该模型支持上下文窗口或思考强度调节时渲染）
      if (ctxOpts.length > 0 || effOpts.length > 0) {
        var params = document.createElement('div');
        params.className = 'model-params';
        params.setAttribute('data-no-toggle', '');
        if (ctxOpts.length > 0) {
          var ctxField = buildMiniField('上下文', ctxOpts.map(function (v) {
            return { value: String(v), label: fmtTok(v) + (m.contextWindow && v === m.contextWindow ? ' (原生)' : '') };
          }), normCtx(cur.contextWindow) !== null ? normCtx(cur.contextWindow) : ctxOpts[ctxOpts.length - 1], '上下文窗口');
          params.appendChild(ctxField.field);
          entry.ctxWrap = ctxField.wrap;
          bindMiniSelect(ctxField, m.id, 'contextWindow', true);
        }
        if (effOpts.length > 0) {
          var effField = buildMiniField('思考', effOpts.map(function (e) {
            return { value: String(e), label: String(e) };
          }), normEff(cur.thinkingEffort) || effOpts[0], '思考强度');
          params.appendChild(effField.field);
          entry.effWrap = effField.wrap;
          bindMiniSelect(effField, m.id, 'thinkingEffort', false);
        }
        row.appendChild(params);
      }

      // 点击整行切换；内部交互子元素（按钮/输入/下拉/参数条）自己处理，避免重复触发
      row.addEventListener('click', function (e) {
        var t = e.target;
        if (t && t.closest && t.closest('button, a, input, select, textarea, label, [data-no-toggle]')) return;
        toggleMgrModel(m.id);
      });
      switchEl.addEventListener('click', function (e) {
        e.stopPropagation();
        toggleMgrModel(m.id);
      });
      row.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
        var t = e.target;
        if (t && t !== row && t.closest && t.closest('button, a, input, select, textarea, label, [data-no-toggle]')) return;
        e.preventDefault();
        toggleMgrModel(m.id);
      });
      state.mgrRows[m.id] = entry;
      applyMgrRowState(m.id);
      frag.appendChild(row);
    });
    list.innerHTML = '';
    list.appendChild(frag);
  }

  async function saveManagedModels() {
    if (!state.mgrSupported || !state.mgrRoute) return;
    if (isCustomRoute(state.mgrRoute)) { await services.call('saveCustomModels'); return; }
    var ids = state.mgrModels.filter(function (m) { return !!state.mgrSelected[m.id]; }).map(function (m) { return m.id; });
    if (!ids.length) { showToast('至少保留 1 个启用模型', 'err'); return; }

    // 仅提交该模型确实支持调节的字段，避免覆盖后端不认识的参数
    var modelSettings = buildMgrModelSettings();

    $('mgrSaveBtn').disabled = true;
    try {
      var sc = await callManageModelsTool({
        action: 'set',
        route: state.mgrRoute,
        enabledModelIds: ids,
        modelSettings: modelSettings,
      });
      if (Array.isArray(sc.routes)) services.call('setRoutes', sc.routes);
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
      // 就地刷新，避免重建 DOM 丢失滚动位置
      refreshMgrRowStates();
      showToast('已保存 ' + state.mgrRoute + ' 的 ' + ids.length + ' 个启用模型及参数配置', 'ok');
    } catch (err) {
      showToast('保存失败：' + ((err && err.message) || String(err)), 'err');
    } finally {
      $('mgrSaveBtn').disabled = false;
    }
  }

  // Cross-view refresh callback consumed by connectors-orchestration.
  services.register('loadManagedModels', loadManagedModels);

  return {
    normCtx: normCtx,
    normEff: normEff,
    pickInitialContextWindow: pickInitialContextWindow,
    pickInitialEffort: pickInitialEffort,
    isCustomRoute: isCustomRoute,
    buildMgrModelSettings: buildMgrModelSettings,
    syncMgrCustomUi: syncMgrCustomUi,
    mgrSettingsDirty: mgrSettingsDirty,
    isMgrRowDirty: isMgrRowDirty,
    updateMgrCount: updateMgrCount,
    setMgrSetting: setMgrSetting,
    applyMgrRowState: applyMgrRowState,
    refreshMgrRowStates: refreshMgrRowStates,
    toggleMgrModel: toggleMgrModel,
    setMgrUnavailable: setMgrUnavailable,
    refreshManagedModels: refreshManagedModels,
    loadManagedModels: loadManagedModels,
    buildMiniField: buildMiniField,
    bindMiniSelect: bindMiniSelect,
    renderMgrList: renderMgrList,
    saveManagedModels: saveManagedModels,
  };
});
