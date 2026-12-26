// Module: init — DOM event bindings, tab switching, connection handshake and boot.
// This module is the last to boot: it registers `switchTab` for dispatch and then starts
// the app by calling PanelModules.boot().
PanelModules.define('init', [
  'state-bridge',
  'dispatch',
  'dispatch-render',
  'heavy-modes',
  'usage-viz',
  'accounts',
  'manage-tools',
  'model-settings',
  'custom-api',
  'connectors-orchestration',
  'connectors-list',
  'orch-presets',
], function (ctx) {
  'use strict';
  var sb = ctx['state-bridge'];
  var $ = sb.$;
  var state = sb.state;
  var services = sb.services;
  var PROTOCOL_VERSIONS = sb.PROTOCOL_VERSIONS;
  var rpcRequest = sb.rpcRequest;
  var rpcNotify = sb.rpcNotify;
  var callServerTool = sb.callServerTool;
  var applyHostContext = sb.applyHostContext;
  var applyHostCapabilities = sb.applyHostCapabilities;
  var applySavedState = sb.applySavedState;
  var loadSavedState = sb.loadSavedState;
  var fmtClock = sb.fmtClock;
  var showToast = sb.showToast;
  var setConn = sb.setConn;
  var setStatus = sb.setStatus;
  var scheduleSavePrefs = sb.scheduleSavePrefs;
  var dispatch = ctx['dispatch'];
  var modelById = dispatch.modelById;
  var renderModelChips = dispatch.renderModelChips;
  var renderContextAndEffort = dispatch.renderContextAndEffort;
  var updatePreview = dispatch.updatePreview;
  var sendMessage = dispatch.sendMessage;
  var runHere = dispatch.runHere;
  var refreshJobs = dispatch.refreshJobs;
  var refreshQuota = dispatch.refreshQuota;
  var render = ctx['dispatch-render'];
  var renderHistory = render.renderHistory;
  var renderUsageTable = render.renderUsageTable;
  var renderQuota = render.renderQuota;
  var renderQuotaViz = render.renderQuotaViz;
  var renderRoutePills = dispatch.renderRoutePills;
  var heavyModes = ctx['heavy-modes'];
  var initHeavyModes = heavyModes.initHeavyModes;
  var renderHeavyModes = heavyModes.renderHeavyModes;
  var usageViz = ctx['usage-viz'];
  var renderUsageViz = usageViz.renderUsageViz;
  var accounts = ctx['accounts'];
  var ensureManageLoaded = accounts.ensureManageLoaded;
  var runAllCheckins = accounts.runAllCheckins;
  var probeCheckinStatus = accounts.probeCheckinStatus;
  var saveAutoCheckinEnabled = accounts.saveAutoCheckinEnabled;
  var tools = ctx['manage-tools'];
  var clearLoginOAuthPolling = tools.clearLoginOAuthPolling;
  var clearQwenworkOAuthPolling = tools.clearQwenworkOAuthPolling;
  var ms = ctx['model-settings'];
  var refreshMgrRowStates = ms.refreshMgrRowStates;
  var renderMgrList = ms.renderMgrList;
  var saveManagedModels = ms.saveManagedModels;
  var refreshManagedModels = ms.refreshManagedModels;
  var customApi = ctx['custom-api'];
  var openCustomForm = customApi.openCustomForm;
  var closeCustomForm = customApi.closeCustomForm;
  var scanCustomModels = customApi.scanCustomModels;
  var saveCustomProvider = customApi.saveCustomProvider;
  var addCpManualModel = customApi.addCpManualModel;
  var addMgrManualModel = customApi.addMgrManualModel;
  var renderCpModelList = customApi.renderCpModelList;
  var orch = ctx['connectors-orchestration'];
  var connList = ctx['connectors-list'];
  var checkConnectors = connList.checkConnectors;
  var updateConnectors = connList.updateConnectors;
  var refreshModels = orch.refreshModels;
  var syncRoutes = orch.syncRoutes;
  var loadOrchestration = orch.loadOrchestration;
  var persistOrchestration = orch.persistOrchestration;
  var renderOrchestration = orch.renderOrchestration;
  var effectiveOrchAttach = orch.effectiveOrchAttach;
  var orchPresets = ctx['orch-presets'];
  var initOrchPresets = orchPresets.initOrchPresets;

  // ---------- tabs ----------
  // 旧版 5 Tab 名 → 新版 3 视图：历史调用（switchTab('jobs') / switchTab('connectors')）继续可用。
  var TAB_ALIASES = { jobs: 'dispatch', connectors: 'manage' };
  function switchTab(tab) {
    var target = TAB_ALIASES[tab] || tab;
    if (target !== 'manage') {
      clearLoginOAuthPolling();
      clearQwenworkOAuthPolling();
      if ($('qwOAuthStartBtn')) {
        $('qwOAuthStatus').textContent = '已离开账号页面，授权等待已停止；可返回后重新开始浏览器登录。';
        $('qwOAuthCancelBtn').hidden = true;
        $('qwOAuthStartBtn').disabled = false;
      }
    }
    state.activeTab = target;
    Array.prototype.forEach.call(document.querySelectorAll('.tab[data-tab]'), function (btn) {
      btn.setAttribute('aria-selected', btn.getAttribute('data-tab') === target ? 'true' : 'false');
    });
    Array.prototype.forEach.call(document.querySelectorAll('.page[data-tab]'), function (sec) {
      sec.hidden = sec.getAttribute('data-tab') !== target;
    });
    $('dispatchFooter').hidden = target !== 'dispatch';
    if (target === 'dispatch') { refreshJobs(); }
    else if (target === 'quota') { if (!state.quota) refreshQuota(false); renderUsageTable(); renderQuotaViz(); renderUsageViz(); }
    else if (target === 'manage') { ensureManageLoaded(); if (!state.connectors) checkConnectors(); }
    scheduleScrollMasks();
  }
  services.register('switchTab', switchTab);

  // ---------- event bindings ----------
  // 重型编排模式（赛马 / 审校闭环 / 多模块 DAG）：默认 single，不改动原有派单流程。
  initHeavyModes();
  Array.prototype.forEach.call(document.querySelectorAll('.tab[data-tab]'), function (btn) {
    btn.addEventListener('click', function () { switchTab(btn.getAttribute('data-tab')); });
  });
  Array.prototype.forEach.call(document.querySelectorAll('#usageRange .seg-item'), function (btn) {
    btn.addEventListener('click', function () {
      state.usageRange = btn.getAttribute('data-range') || 'today';
      Array.prototype.forEach.call(document.querySelectorAll('#usageRange .seg-item'), function (b) {
        b.setAttribute('aria-checked', b === btn ? 'true' : 'false');
      });
      renderUsageTable();
      renderQuotaViz();
      renderUsageViz();
    });
  });
  Array.prototype.forEach.call(document.querySelectorAll('.job-filter'), function (btn) {
    btn.addEventListener('click', function () {
      state.historyFilter = btn.getAttribute('data-filter') || 'all';
      Array.prototype.forEach.call(document.querySelectorAll('.job-filter'), function (b) {
        b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
      });
      renderHistory();
    });
  });
  $('topCreditsBtn').addEventListener('click', function () {
    switchTab('quota');
  });
  $('autoCheckinEnabled').addEventListener('change', function () { saveAutoCheckinEnabled(this.checked); });
  $('checkinRunBtn').addEventListener('click', runAllCheckins);
  if ($('checkinProbeBtn')) $('checkinProbeBtn').addEventListener('click', probeCheckinStatus);

  $('topRefreshBtn').addEventListener('click', function () {
    refreshModels();
    renderHeavyModes();
    refreshQuota(true).then(function () { renderUsageViz(); }, function () {});
    refreshJobs();
    loadSavedState();
    loadOrchestration();
    if (state.activeTab === 'manage') ensureManageLoaded();
    if (state.activeTab === 'manage') checkConnectors();
    showToast('已刷新全部数据', 'ok');
  });
  // 重启：MCP Apps 侧边栏运行在宿主管理的 srcdoc / 沙箱 iframe 里，location.reload() 会让 iframe
  // 失联/白屏（且重复 ui/initialize 握手失败还会中断后续状态拉取），因此改为原位软重启：
  // 清理轮询 → 尽力重握手 → 重新拉取全部状态并回到派单页，全程不离开当前文档。
  if ($('topRestartBtn')) {
    $('topRestartBtn').addEventListener('click', restartPanel);
  }
  $('model').addEventListener('change', function () {
    renderModelChips(modelById(state.selectedRoute, $('model').value));
    renderContextAndEffort();
    scheduleSavePrefs();
  });
  ['workDir', 'timeout'].forEach(function (id) {
    $(id).addEventListener('input', function () { updatePreview(); scheduleSavePrefs(); });
  });
  ['task', 'session'].forEach(function (id) { $(id).addEventListener('input', updatePreview); });
  ['noContract', 'dryRun', 'newConv'].forEach(function (id) { $(id).addEventListener('change', updatePreview); });

  $('sendBtn').addEventListener('click', sendMessage);
  $('dryBtn').addEventListener('click', function () { runHere(true); });
  $('runBtn').addEventListener('click', runHere);
  $('refreshJobsBtn').addEventListener('click', refreshJobs);
  $('clearHistBtn').addEventListener('click', async function () {
    try {
      var sc = await callServerTool('neon_dsh_state', { action: 'clearHistory' }, 10000);
      if (sc) applySavedState(sc);
      showToast('历史已清空', 'ok');
    } catch (e) { showToast('清空失败', 'err'); }
  });
  $('quotaBtn').addEventListener('click', function () {
    refreshQuota(true).then(function () { renderUsageViz(); }, function () {});
  });
  $('syncBtn').addEventListener('click', syncRoutes);
  $('mgrSearch').addEventListener('input', renderMgrList);
  $('mgrAllBtn').addEventListener('click', function () {
    state.mgrModels.forEach(function (m) { state.mgrSelected[m.id] = true; });
    refreshMgrRowStates();
  });
  $('mgrInvertBtn').addEventListener('click', function () {
    state.mgrModels.forEach(function (m) { state.mgrSelected[m.id] = !state.mgrSelected[m.id]; });
    refreshMgrRowStates();
  });
  $('mgrSaveBtn').addEventListener('click', saveManagedModels);
  if ($('mgrRefreshBtn')) $('mgrRefreshBtn').addEventListener('click', refreshManagedModels);
  $('mgrAddBtn').addEventListener('click', addMgrManualModel);
  $('mgrAddInput').addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    addMgrManualModel();
  });

  // 第三方 API 接入 / 编辑表单
  $('cpOpenBtn').addEventListener('click', function () { openCustomForm(''); });
  $('cpCloseBtn').addEventListener('click', closeCustomForm);
  $('cpCancelBtn').addEventListener('click', closeCustomForm);
  $('cpScanBtn').addEventListener('click', scanCustomModels);
  $('cpSaveBtn').addEventListener('click', saveCustomProvider);
  $('cpAddBtn').addEventListener('click', addCpManualModel);
  $('cpAddInput').addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    addCpManualModel();
  });
  $('cpSearch').addEventListener('input', renderCpModelList);
  $('cpAllBtn').addEventListener('click', function () {
    state.cp.models.forEach(function (m) { state.cp.selected[m.id] = true; });
    renderCpModelList();
  });
  $('cpNoneBtn').addEventListener('click', function () {
    state.cp.models.forEach(function (m) { state.cp.selected[m.id] = false; });
    renderCpModelList();
  });
  ['cpRoute', 'cpBaseURL', 'cpApiKey'].forEach(function (id) {
    $(id).addEventListener('input', function () { $(id).setAttribute('aria-invalid', 'false'); });
  });
  $('checkConnBtn').addEventListener('click', checkConnectors);
  $('updateAllConnBtn').addEventListener('click', function () { updateConnectors(); });

  // 角色编排预设（规划 / 执行 / 审核）
  $('orchExpandBtn').addEventListener('click', function () {
    state.orchOpen = !state.orchOpen;
    renderOrchestration();
  });
  $('orchAttach').addEventListener('click', function () {
    state.orchAttach = !effectiveOrchAttach();
    state.orchAttachTouched = true;
    renderOrchestration();
    scheduleSavePrefs();
  });
  $('orchAttachLabel').addEventListener('click', function () { $('orchAttach').click(); });
  $('orchSaveBtn').addEventListener('click', function () { persistOrchestration(true); });
  // 预设管理（更新当前预设 / 另存为新预设 / 删除或恢复默认）由 07b-orch-presets.js 接管。
  initOrchPresets();
  $('task').addEventListener('keydown', function (event) {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      sendMessage();
    }
  });
  renderOrchestration();

  // Live 1s elapsed timer for running job cards
  state.clockTimer = setInterval(function () {
    if (!state.activeJobs.length) return;
    var now = Date.now();
    Array.prototype.forEach.call(document.querySelectorAll('.live-elapsed[data-start]'), function (el) {
      var s = el.getAttribute('data-start');
      var t = /^\d+$/.test(s) ? Number(s) : Date.parse(s);
      if (t) el.textContent = fmtClock(now - t);
    });
  }, 1000);

  // ---------- 横向滚动渐隐：仅当 .tabbar / .seg 真的溢出时才加 mask ----------
  var scrollMaskRaf = 0;
  function syncScrollMask(el) {
    var over = (el.scrollWidth - el.clientWidth) > 1;
    if (over) { el.classList.add('is-scroll'); } else { el.classList.remove('is-scroll'); }
  }
  function refreshScrollMasks() {
    Array.prototype.forEach.call(document.querySelectorAll('.tabbar, .seg, .orch-pills'), syncScrollMask);
  }
  function scheduleScrollMasks() {
    if (scrollMaskRaf) return;
    scrollMaskRaf = window.requestAnimationFrame(function () {
      scrollMaskRaf = 0;
      refreshScrollMasks();
    });
  }
  function initScrollMasks() {
    refreshScrollMasks();
    window.addEventListener('resize', scheduleScrollMasks);
    if (window.MutationObserver) {
      new MutationObserver(scheduleScrollMasks).observe(document.body, { childList: true, subtree: true });
    }
  }

  // ---------- handshake ----------
  async function initHandshake() {
    var lastErr = null;
    for (var i = 0; i < PROTOCOL_VERSIONS.length; i++) {
      try {
        return await rpcRequest('ui/initialize', {
          appInfo: { name: 'Antigravity Connect MultiModel Panel', version: '1.6.0' },
          appCapabilities: {},
          protocolVersion: PROTOCOL_VERSIONS[i],
        }, 12000);
      } catch (err) { lastErr = err; }
    }
    throw lastErr || new Error('ui/initialize failed');
  }

  // 原位软重启：不 reload 文档，只把可重建的运行时状态、模型列表、额度与任务列表重新拉一遍。
  async function restartPanel() {
    var btn = $('topRestartBtn');
    if (btn) btn.disabled = true;
    try {
      clearLoginOAuthPolling();
      clearQwenworkOAuthPolling();
      state.running = false;
      setStatus('', '');
      setConn('warn', '重连中…');
      showToast('正在重连并重置面板…', 'ok');
      // 宿主可能拒绝重复 ui/initialize 握手：失败也不能中断后续的状态拉取。
      try {
        var init = await initHandshake();
        if (init && init.hostContext) applyHostContext(init.hostContext);
        applyHostCapabilities(init && init.hostCapabilities);
        rpcNotify('ui/notifications/initialized', {});
      } catch (_e) {}
      await loadSavedState();
      await refreshModels();
      renderHeavyModes();
      loadOrchestration();
      refreshQuota(true).then(function () { renderUsageViz(); }, function () {});
      refreshJobs();
      switchTab('dispatch');
      state.connected = true;
      setConn('ok', '已连接');
      showToast('侧边栏已重连恢复', 'ok');
    } catch (err) {
      state.connected = false;
      setConn('err', '未连接');
      setStatus('重连失败：' + err.message, 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function connect() {
    renderQuota(null);
    try {
      var init = await initHandshake();
      if (init && init.hostContext) applyHostContext(init.hostContext);
      applyHostCapabilities(init && init.hostCapabilities);
      rpcNotify('ui/notifications/initialized', {});
      state.connected = true;
      setConn('ok', '已连接');
      await loadSavedState();
      await refreshModels();
      renderHeavyModes();
      loadOrchestration();
      refreshQuota(false).then(function () { renderUsageViz(); }, function () {});
      refreshJobs();
    } catch (err) {
      setConn('err', '未连接');
      setStatus('与宿主连通失败：' + err.message, 'err');
      renderRoutePills();
      renderHeavyModes();
      renderOrchestration();
    }
  }

  if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    document.documentElement.setAttribute('data-theme', 'dark');
  }
  window.addEventListener('pagehide', function () {
    clearLoginOAuthPolling();
    clearQwenworkOAuthPolling();
  });
  initScrollMasks();
  connect();

  return {
    switchTab: switchTab,
    connect: connect,
    restartPanel: restartPanel,
    initHandshake: initHandshake,
    initScrollMasks: initScrollMasks,
    scheduleScrollMasks: scheduleScrollMasks,
  };
});

// Boot the module graph now that every module has registered its factory.
PanelModules.boot();
