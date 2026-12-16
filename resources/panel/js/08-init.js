  // ---------- event bindings ----------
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

  $('topRefreshBtn').addEventListener('click', function () {
    refreshModels();
    refreshQuota(true);
    refreshJobs();
    loadSavedState();
    loadOrchestration();
    if (state.activeTab === 'manage') ensureManageLoaded();
    if (state.activeTab === 'manage') checkConnectors();
    showToast('已刷新全部数据', 'ok');
  });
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
  $('quotaBtn').addEventListener('click', function () { refreshQuota(true); });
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
      loadOrchestration();
      refreshQuota(false);
      refreshJobs();
    } catch (err) {
      setConn('err', '未连接');
      setStatus('与宿主连通失败：' + err.message, 'err');
      renderRoutePills();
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
})();
