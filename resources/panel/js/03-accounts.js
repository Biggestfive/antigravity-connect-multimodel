// Module: accounts — account status, check-in, model-manager route pills and the
// custom-provider account view. Cross-view callbacks that would close a dependency
// cycle are exposed through the late-bound `services` registry.
PanelModules.define('accounts', ['state-bridge', 'dispatch', 'manage-tools', 'model-settings', 'custom-api', 'checkin-feedback'], function (ctx) {
  'use strict';
  var sb = ctx['state-bridge'];
  var $ = sb.$;
  var state = sb.state;
  var services = sb.services;
  var callServerTool = sb.callServerTool;
  var rpcRequest = sb.rpcRequest;
  var esc = sb.esc;
  var fmt = sb.fmt;
  var showToast = sb.showToast;
  var dispatch = ctx['dispatch'];
  var routeById = dispatch.routeById;
  var enabledModels = dispatch.enabledModels;
  var refreshQuota = dispatch.refreshQuota;
  var tools = ctx['manage-tools'];
  var normalizeManageResult = tools.normalizeManageResult;
  var clearLoginOAuthPolling = tools.clearLoginOAuthPolling;
  var clearQwenworkOAuthPolling = tools.clearQwenworkOAuthPolling;
  var copyTextWithFallback = tools.copyTextWithFallback;
  var openExternalLink = tools.openExternalLink;
  var qwenworkOAuthWaitingHtml = tools.qwenworkOAuthWaitingHtml;
  var showLoginGuide = tools.showLoginGuide;
  var submitQwenworkPat = tools.submitQwenworkPat;
  var submitApiKey = tools.submitApiKey;
  var submitConnectorCredential = tools.submitConnectorCredential;
  var openConnectorBrowser = tools.openConnectorBrowser;
  var feedback = ctx['checkin-feedback'];
  var ms = ctx['model-settings'];
  var setMgrUnavailable = ms.setMgrUnavailable;
  var renderMgrList = ms.renderMgrList;
  var loadManagedModels = ms.loadManagedModels;
  var customApi = ctx['custom-api'];
  var loadCustomProviders = customApi.loadCustomProviders;
  var ensureCustomProvider = customApi.ensureCustomProvider;
  var apiFormatById = customApi.apiFormatById;
  var openCustomForm = customApi.openCustomForm;
  var deleteCustomProvider = customApi.deleteCustomProvider;

  // ---------- Tab 4: Models & Accounts ----------
  function ensureManageLoaded() {
    if (!state.routes.length) {
      renderMgrRoutePills();
      renderAllAccountsCard();
      setMgrUnavailable('未检测到可用通道，请先点「同步桌面配置」', '不支持');
      return;
    }
    if (!state.mgrRoute || !routeById(state.mgrRoute)) {
      state.mgrRoute = state.selectedRoute || state.routes[0].route;
    }
    renderMgrRoutePills();
    Promise.all([loadAccounts(), loadCustomProviders()]).then(function () {
      renderAllAccountsCard();
      renderAccountSection();
    });
    loadCheckinStatus();
    loadManagedModels(state.mgrRoute);
  }

  function renderMgrRoutePills() {
    var wrap = $('mgrRoutePills');
    wrap.innerHTML = '';
    if (!state.routes.length) { wrap.innerHTML = '<span class="seg-empty">无可用通道</span>'; return; }
    if (!state.mgrRoute || !routeById(state.mgrRoute)) state.mgrRoute = state.routes[0].route;
    state.routes.forEach(function (r) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'seg-item';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', r.route === state.mgrRoute ? 'true' : 'false');
      b.textContent = r.displayName || r.route;
      b.addEventListener('click', function () {
        if (r.route === state.mgrRoute && state.mgrSupported) return;
        clearLoginOAuthPolling();
        state.mgrRoute = r.route;
        renderMgrRoutePills();
        ensureCustomProvider(r.route).then(function () {
          renderAllAccountsCard();
          renderAccountSection();
        });
        loadManagedModels(r.route);
      });
      wrap.appendChild(b);
    });
  }

  // deepseek_accounts 的工具调用与回退逻辑由 manage-tools 统一提供。
  var callAccountsTool = tools.callAccountsTool;

  async function loadAccounts() {
    try {
      var sc = await callAccountsTool({ action: 'list' });
      state.accounts = sc.accounts || {};
      state.accountsError = '';
    } catch (e) {
      state.accountsError = (e && e.message) || String(e);
      showToast('账号状态读取失败：' + state.accountsError, 'err');
    }
  }

  // The backend answers `routes` as the per-channel map (`checkin_status`) or as a LIST of
  // channel results (`checkin_run`, whose own map lives under `checkinStatus`). Older builds
  // used `statuses` / `checkins` / `daily` / `items`; every spelling is still accepted.
  function normalizeCheckinStatus(sc) {
    if (!sc || typeof sc !== 'object') return null;
    if (sc.checkinStatus && typeof sc.checkinStatus === 'object' && !Array.isArray(sc.checkinStatus)) return sc.checkinStatus;
    var root = sc.routes || sc.statuses || sc.checkins || sc.daily || sc.items || sc.status;
    if (root && typeof root === 'object' && !Array.isArray(root)) return root;
    return sc;
  }

  function checkinRouteEntry(status, route) {
    if (!status || typeof status !== 'object') return null;
    var root = status.routes || status.statuses || status.checkins || status.daily || status.items || status;
    if (Array.isArray(root)) {
      for (var i = 0; i < root.length; i++) {
        var item = root[i];
        if (item && (item.route === route || item.provider === route || item.platform === route)) return item;
      }
      return null;
    }
    if (root && typeof root === 'object') return root[route] || null;
    return null;
  }

  function numOf(v) { return typeof v === 'number' && isFinite(v) ? v : null; }

  var LEGACY_DONE = ['done', 'checked', 'checked_in', 'checked-in', 'success', 'claimed', 'new', 'newly_claimed', 'already', 'already_checked', 'already_signed', 'signed'];
  var LEGACY_FAILED = ['failed', 'failure', 'error'];

  /**
   * One channel's progress badge: `WorkBuddy 2/2 已签` / `Trae 0/1 待签` / `豆包 未配置`.
   * The title carries the last attempt time and the last error, so hovering explains a
   * pending or failed channel without leaving the settings view.
   */
  function checkinBadge(status, route, label) {
    var entry = checkinRouteEntry(status, route);
    if (typeof entry === 'string') entry = { status: entry };
    var text = '待签';
    var dot = 'dot';
    var cls = 'tag';
    var tips = [];
    if (!entry) {
      text = '读取中…';
    } else {
      var doneCount = numOf(entry.doneCount);
      var totalCount = numOf(entry.totalCount);
      var hasCounts = doneCount !== null || totalCount !== null;
      if (entry.available === false || (hasCounts && (totalCount || 0) === 0 && doneCount === null)) {
        text = '未配置';
      } else if (hasCounts) {
        var done = doneCount || 0;
        var total = totalCount || 0;
        var allDone = entry.done === true || (total > 0 && done >= total);
        var prefix = done + '/' + total + ' ';
        if (allDone) {
          text = prefix + '已签';
          dot = 'dot dot--ok';
          cls = 'tag tag--ok';
        } else if (entry.error) {
          text = prefix + '失败';
          dot = 'dot dot--err';
          cls = 'tag tag--err';
        } else {
          text = prefix + '待签';
          dot = 'dot dot--warn';
          cls = 'tag tag--warn';
        }
      } else if (entry.error) {
        text = '失败';
        dot = 'dot dot--err';
        cls = 'tag tag--err';
      } else if (entry === true || entry.checkedIn === true || entry.checked === true || entry.success === true ||
        entry.done === true || entry.claimed === true || LEGACY_DONE.indexOf(String(entry.status || '').toLowerCase()) !== -1) {
        text = '已签';
        dot = 'dot dot--ok';
        cls = 'tag tag--ok';
      } else if (entry.failed === true || entry.ok === false || LEGACY_FAILED.indexOf(String(entry.status || '').toLowerCase()) !== -1) {
        text = '失败';
        dot = 'dot dot--err';
        cls = 'tag tag--err';
      }
      var at = numOf(entry.lastAttemptAtMs);
      if (at !== null) {
        var when = new Date(at);
        if (!isNaN(when.getTime())) tips.push('最后签到时间：' + when.toLocaleString());
      }
      if (entry.lastError) tips.push('最近错误：' + String(entry.lastError));
      if (entry.error && entry.error !== entry.lastError) tips.push('错误：' + String(entry.error));
      if (entry.day) tips.push('签到日：' + String(entry.day));
    }
    return '<span class="' + cls + '"' + (tips.length ? ' title="' + esc(tips.join('\n')) + '"' : '') + '><i class="' + dot +
      '" aria-hidden="true"></i>' + esc(label) + ' ' + text + '</span>';
  }

  function updateCheckinControls() {
    var toggle = $('autoCheckinEnabled');
    if (toggle) {
      toggle.checked = state.prefs.autoCheckinEnabled !== false;
      toggle.disabled = state.checkinPrefSaving;
    }
    var runBtn = $('checkinRunBtn');
    if (runBtn) {
      runBtn.disabled = !!state.checkinRunning;
      runBtn.textContent = state.checkinRunning ? '签到中…' : '一键签到';
    }
    var probeBtn = $('checkinProbeBtn');
    if (probeBtn) {
      probeBtn.disabled = !!state.checkinProbing || !!state.checkinRunning;
      probeBtn.textContent = state.checkinProbing ? '检测中…' : '检测状态';
    }
    var statusBox = $('checkinStatusList');
    if (!statusBox) return;
    if (state.checkinStatusError) {
      statusBox.innerHTML = '<span class="status-line is-err">' + esc(state.checkinStatusError) + '</span>';
      return;
    }
    if (state.checkinStatusLoading && !state.checkinStatus) {
      statusBox.innerHTML = '<span class="status-line">正在读取签到状态…</span>';
      return;
    }
    statusBox.innerHTML =
      checkinBadge(state.checkinStatus, 'workbuddy', 'WorkBuddy') +
      checkinBadge(state.checkinStatus, 'trae', 'Trae') +
      checkinBadge(state.checkinStatus, 'doubao', '豆包');
  }

  async function loadCheckinStatus() {
    if (state.checkinStatusLoading) return;
    state.checkinStatusLoading = true;
    state.checkinStatusError = '';
    updateCheckinControls();
    try {
      var sc = await callAccountsTool('checkin_status', 'checkinStatus', {});
      state.checkinStatus = normalizeCheckinStatus(sc);
    } catch (err) {
      state.checkinStatus = null;
      state.checkinStatusError = '签到状态读取失败：' + ((err && err.message) || String(err));
    } finally {
      state.checkinStatusLoading = false;
      updateCheckinControls();
    }
  }

  async function saveAutoCheckinEnabled(enabled) {
    if (state.checkinPrefSaving) return;
    state.checkinPrefSaving = true;
    updateCheckinControls();
    try {
      var sc = await callServerTool('neon_dsh_state', { action: 'savePrefs', prefs: { autoCheckinEnabled: enabled } }, 10000);
      var res = normalizeManageResult(sc);
      if (!res.ok) throw new Error(res.error || '保存失败');
      state.prefs = Object.assign({}, state.prefs, { autoCheckinEnabled: enabled });
      showToast(enabled ? '每日自动签到已开启' : '每日自动签到已关闭', 'ok');
    } catch (err) {
      showToast('自动签到设置保存失败：' + ((err && err.message) || String(err)), 'err');
    } finally {
      state.checkinPrefSaving = false;
      updateCheckinControls();
    }
  }

  function checkinSummary(sc) {
    return feedback.summaryText(sc);
  }

  function applyCheckinResult(sc) {
    var normalized = normalizeCheckinStatus(sc);
    if (normalized) state.checkinStatus = normalized;
    state.checkinStatusError = '';
  }

  /**
   * Ask the connectors' own status endpoints for the live per-account state (never the claim
   * endpoint, so no reward is consumed) and keep the answer on screen.
   */
  async function probeCheckinStatus() {
    if (state.checkinProbing || state.checkinRunning) return;
    state.checkinProbing = true;
    updateCheckinControls();
    feedback.begin('probe', '正在联网检测各通道签到状态（逐账号查询，可能需要几十秒）…');
    try {
      var sc = await callAccountsTool('checkin_status', 'checkinStatus', { probe: true });
      applyCheckinResult(sc);
      feedback.finish('probe', sc);
      showToast(feedback.probeSummary(sc), 'ok');
    } catch (err) {
      feedback.fail(err, 'probe');
      state.checkinStatusError = '实时检测失败：' + ((err && err.message) || String(err));
      showToast('实时检测失败：' + ((err && err.message) || String(err)), 'err');
    } finally {
      state.checkinProbing = false;
      updateCheckinControls();
    }
  }

  async function runAllCheckins() {
    if (state.checkinRunning) return;
    state.checkinRunning = true;
    updateCheckinControls();
    feedback.begin('run', '正在签到（通道串行、逐账号领取，最多约 1 分钟）…');
    try {
      var forceEl = $('checkinForce');
      var payload = { force: !!(forceEl && forceEl.checked) };
      var sc = await callAccountsTool('checkin_run', 'checkinRun', payload);
      // Show the outcome FIRST: the refresh below may take seconds and must never be what the
      // user is waiting on to learn whether the check-in worked.
      applyCheckinResult(sc);
      feedback.finish('run', sc);
      var counts = feedback.checkinCounts(sc);
      var ok = sc && sc.ok !== false && !(counts.failed > 0);
      var summary = checkinSummary(sc);
      showToast(summary, ok ? 'ok' : 'warn');
      try {
        await loadCheckinStatus();
        await loadAccounts();
        renderAllAccountsCard();
        renderAccountSection();
        await refreshQuota(true);
      } catch (refreshErr) {
        showToast('签到已完成，但刷新余额失败：' + ((refreshErr && refreshErr.message) || String(refreshErr)), 'warn');
      }
    } catch (err) {
      feedback.fail(err, 'run');
      showToast('签到失败：' + ((err && err.message) || String(err)), 'err');
    } finally {
      state.checkinRunning = false;
      updateCheckinControls();
    }
  }

  // ---------- whole-account overview + per-account removal ----------
  var OVERVIEW_ROUTES = [
    ['workbuddy', 'WorkBuddy'], ['qwenwork', '千问办公'], ['trae', 'Trae'],
    ['doubao', '豆包'], ['apikey', 'API Key'], ['account', '官方账号'],
  ];

  function acctRows(info) {
    return Array.isArray(info && info.accounts) ? info.accounts : [];
  }

  function acctIsCurrent(a, info) {
    if (!a) return false;
    return !!(a.selected || (info && info.accountId && (a.accountId === info.accountId || a.userId === info.accountId)));
  }

  function acctBadge(a, info, logged) {
    if (a && a.ok === false) return '<span class="tag tag--err">已失效</span>';
    if (acctIsCurrent(a, info)) return '<span class="tag tag--ok">当前使用</span>';
    if (!logged) return '<span class="tag tag--warn">未登录</span>';
    if (!a) return '<span class="tag tag--ok">当前使用</span>';
    return '';
  }

  function acctLocation(route, a) {
    if (!a) return '';
    if (route === 'qwenwork') return a.siteId || '—';
    if (route === 'workbuddy') return a.region || a.siteId || '—';
    if (route === 'trae') return a.host || '—';
    return '';
  }

  function acctBalance(route, a, info) {
    if (route === 'workbuddy' && a) return fmt(a.total);
    if (route === 'qwenwork' && a) return fmt(a.remaining);
    if (route === 'trae' && a) return fmt(a.totalBalance);
    if (route === 'doubao') return fmt(info && info.remaining);
    if (route === 'apikey') return (info && info.balanceCny != null) ? fmt(info.balanceCny) : '—';
    return '—';
  }

  function acctRemoveBtn(route, a) {
    return '<button class="btn btn--danger btn--xs" type="button" aria-label="移除账号"' +
      ' data-acct-remove-route="' + esc(route) + '"' +
      ' data-acct-remove-id="' + esc((a && (a.accountId || a.userId)) || '') + '"' +
      ' data-acct-remove-userid="' + esc((a && a.userId) || '') + '"' +
      ' data-acct-remove-site="' + esc((a && (a.siteId || a.region)) || '') + '"' +
      ' data-acct-remove-name="' + esc((a && (a.accountName || a.userId)) || '') + '">移除</button>';
  }

  function acctCanRemove(route) {
    return route === 'workbuddy' || route === 'qwenwork' || route === 'trae';
  }

  function renderAllAccountsOverview() {
    var rows = [];
    OVERVIEW_ROUTES.forEach(function (entry) {
      var route = entry[0];
      var label = entry[1];
      var info = (state.accounts && state.accounts[route]) || null;
      var accounts = acctRows(info);
      var logged = !!(info && (info.loggedIn || info.configured));
      if (!accounts.length) {
        rows.push('<li class="acct-overview-row"><span class="acct-label">' + esc(label) + '</span>' +
          '<span class="acct-name">' + esc((info && info.accountName) || '账号') + '</span>' +
          acctBadge(null, info, logged) +
          '<span class="num">' + acctBalance(route, null, info) + '</span></li>');
        return;
      }
      accounts.forEach(function (a) {
        var ops = '';
        if (route === 'qwenwork' && !acctIsCurrent(a, info)) {
          ops += '<button class="btn btn--xs" type="button" data-qw-switch-site="' + esc(a.siteId || '') +
            '" data-qw-switch-id="' + esc(a.accountId || '') + '">切换</button>';
        }
        if (acctCanRemove(route)) ops += acctRemoveBtn(route, a);
        rows.push('<li class="acct-overview-row"><span class="acct-label">' + esc(label) + '</span>' +
          '<span class="acct-name">' + esc(a.accountName || a.userId || '账号') + '</span>' +
          '<span class="acct-loc">' + esc(acctLocation(route, a)) + '</span>' +
          acctBadge(a, info, logged) +
          '<span class="num">' + acctBalance(route, a, info) + '</span>' +
          (ops ? '<span class="acct-ops">' + ops + '</span>' : '') + '</li>');
      });
    });
    return '<section id="allAccountsOverview" class="acct-overview" aria-label="全部账号总览">' +
      '<h3 class="acct-overview-title">全部账号总览 <span class="sec-count">' + rows.length + '</span></h3>' +
      (rows.length ? '<ul class="acct-overview-list">' + rows.join('') + '</ul>' : '<p class="hint">暂无账号状态，点「刷新」重试。</p>') +
      '</section>';
  }

  // 全部账号总览现在是通道切换区之上的独立卡片：这里负责它的表头、刷新按钮、
  // 以及总览行内的「切换 / 移除」事件。单通道卡片 #accountSection 不再重复渲染总览。
  function renderAllAccountsCard() {
    var card = $('allAccountsSection');
    if (!card) return;
    card.innerHTML = '<div class="card-hd"><h2 class="card-title">全部账号总览</h2><span class="sp"></span>' +
      '<button class="btn btn--ghost btn--xs" type="button" id="allAcctRefreshBtn">刷新</button></div>' +
      '<div class="card-bd">' + renderAllAccountsOverview() + '</div>';

    var refBtn = $('allAcctRefreshBtn');
    if (refBtn) refBtn.addEventListener('click', function () {
      Promise.all([loadAccounts(), loadCheckinStatus()]).then(function () {
        renderAccountSection();
        showToast('全部账号总览已刷新', 'ok');
      });
    });
    Array.prototype.forEach.call(card.querySelectorAll('[data-qw-switch-site]'), function (btn) {
      btn.addEventListener('click', async function () {
        if (btn.disabled) return;
        btn.disabled = true;
        try {
          await callAccountsTool('qwenwork_switch', 'qwenworkSwitchAccount', {
            siteId: btn.getAttribute('data-qw-switch-site'),
            accountId: btn.getAttribute('data-qw-switch-id'),
          });
          showToast('千问办公账号切换成功', 'ok');
          await loadAccounts();
          renderAllAccountsCard();
          renderAccountSection();
          refreshQuota(true);
        } catch (err) {
          showToast('账号切换失败：' + ((err && err.message) || String(err)), 'err');
        } finally {
          if (document.body.contains(btn)) btn.disabled = false;
        }
      });
    });
    Array.prototype.forEach.call(card.querySelectorAll('[data-acct-remove-route]'), function (btn) {
      btn.addEventListener('click', function () { handleRemoveAccount(btn); });
    });
  }

  // 受限 webview 里 window.confirm 常被拦截，所以用按钮原地的两段式确认。
  function handleRemoveAccount(btn) {
    if (!btn || btn.disabled) return;
    if (btn.getAttribute('data-confirm') !== '1') {
      btn.setAttribute('data-confirm', '1');
      btn.textContent = '确认移除?';
      btn.classList.add('is-confirming');
      clearTimeout(btn._removeConfirmTimer);
      btn._removeConfirmTimer = setTimeout(function () {
        if (!document.body.contains(btn)) return;
        btn.removeAttribute('data-confirm');
        btn.textContent = '移除';
        btn.classList.remove('is-confirming');
      }, 4000);
      return;
    }
    clearTimeout(btn._removeConfirmTimer);
    btn.disabled = true;
    btn.textContent = '移除中…';
    var payload = {
      route: btn.getAttribute('data-acct-remove-route'),
      accountId: btn.getAttribute('data-acct-remove-id'),
      userId: btn.getAttribute('data-acct-remove-userid'),
      siteId: btn.getAttribute('data-acct-remove-site'),
      accountName: btn.getAttribute('data-acct-remove-name'),
    };
    callAccountsTool('remove_account', 'removeAccount', payload).then(function () {
      showToast('账号已移除：' + (payload.accountName || payload.accountId || payload.userId || ''), 'ok');
      return loadAccounts()
        .then(function () { return loadCheckinStatus(); })
        .then(function () {
          renderAllAccountsCard();
          renderAccountSection();
          return refreshQuota(true);
        })
        .catch(function (refreshErr) {
          showToast('账号已移除，但刷新失败：' + ((refreshErr && refreshErr.message) || String(refreshErr)), 'warn');
        });
    }).catch(function (err) {
      showToast('账号移除失败：' + ((err && err.message) || String(err)), 'err');
      if (document.body.contains(btn)) {
        btn.disabled = false;
        btn.textContent = '移除';
        btn.removeAttribute('data-confirm');
        btn.classList.remove('is-confirming');
      }
    });
  }

  function renderAccountSection() {
    clearLoginOAuthPolling();
    clearQwenworkOAuthPolling();
    // 任何单通道账号刷新都同步顶层总览，避免两处状态漂移。
    renderAllAccountsCard();
    var card = $('accountSection');
    var route = state.mgrRoute;
    var info = (state.accounts && state.accounts[route]) || null;
    var cr = routeById(route);
    var isCustom = !!(cr && cr.kind === 'custom-api');
    var title = (info && info.displayName) || (cr && cr.displayName) || route || '账号';
    var bd = '<div class="card-hd"><h2 class="card-title">账号 · ' + esc(title) + '</h2><span class="sp"></span>' +
      '<button class="btn btn--ghost btn--xs" type="button" id="acctRefreshBtn">刷新</button></div><div class="card-bd">';
    if (state.accountsError) {
      bd += '<div class="callout callout--err login-guide"><span>账号状态读取失败：' + esc(state.accountsError) + '。可点「刷新」重试。</span></div>';
    }

    if (isCustom) {
      var cpInfo = state.customProviders[route] || null;
      if (!cpInfo && !state.customProvidersLoaded) {
        loadCustomProviders().then(function () { if (state.mgrRoute === route) renderAccountSection(); });
      }
      var fmtInfo = apiFormatById(cpInfo && cpInfo.api);
      var baseText = (cpInfo && cpInfo.baseURL) || (cr && cr.baseURL) || '—';
      var keyText = cpInfo ? (cpInfo.apiKeyMasked || (cpInfo.hasApiKey ? '已配置' : '未配置')) : '读取中…';
      var enabledCnt = cpInfo && typeof cpInfo.enabledCount === 'number' ? cpInfo.enabledCount : enabledModels(cr).length;
      var totalCnt = cpInfo && typeof cpInfo.totalCount === 'number' ? cpInfo.totalCount : enabledModels(cr).length;
      bd += '<div class="acct-status"><span class="dot ' + (cpInfo && cpInfo.hasApiKey === false ? 'dot--warn' : 'dot--ok') + '"></span><span>' +
        '第三方 API 通道 · ' + esc(fmtInfo.label) + '</span></div>' +
        '<dl class="cp-kv">' +
          '<dt>协议格式</dt><dd class="mono">' + esc(fmtInfo.api) + '</dd>' +
          '<dt>Base URL</dt><dd class="mono">' + esc(baseText) + '</dd>' +
          '<dt>API Key</dt><dd class="mono">' + esc(keyText) + (cpInfo && cpInfo.apiKeyEnv ? ' <span class="hint">（' + esc(cpInfo.apiKeyEnv) + '）</span>' : '') + '</dd>' +
          '<dt>模型</dt><dd>已启用 ' + enabledCnt + ' / ' + totalCnt + '</dd>' +
        '</dl>' +
        '<p class="hint">下方「模型目录」可直接搜索、开关模型，并调节每个模型的上下文窗口与思考强度；点「保存模型配置」立即同步到派单 Tab。</p>' +
        '<div class="acct-actions">' +
          '<button class="btn btn--sm" type="button" id="cpEditBtn">编辑 / 重扫模型</button>' +
          '<button class="btn btn--danger btn--sm" type="button" id="cpDeleteBtn">删除通道</button>' +
        '</div>';
    } else if (!info && !state.accountsError) {
      bd += '<div class="acct-status"><span class="dot"></span><span>正在读取账号状态…</span></div>';
    } else if (!info) {
      bd += '<div class="acct-status"><span class="dot dot--warn"></span><span>暂无账号状态</span></div>';
    } else if (route === 'qwenwork') {
      var sites = Array.isArray(info.sites) ? info.sites : [];
      var qwAccounts = Array.isArray(info.accounts) ? info.accounts : [];
      var qwTotalRemaining = info.totalRemaining != null ? info.totalRemaining : info.remaining;
      bd += '<div class="acct-status"><span class="dot ' + (info.loggedIn ? 'dot--ok' : 'dot--warn') + '"></span><span>' +
        (info.loggedIn ? ('已登录：' + esc(info.accountName || '') + ' · ' + esc(info.plan || '') + ' · 总余额 ' + fmt(qwTotalRemaining) + ' 积分' +
          (qwAccounts.length > 1 ? (' · ' + qwAccounts.length + ' 个账号') : '')) : '未登录千问办公') + '</span></div>';
      if (qwAccounts.length) {
        bd += '<ul class="pool-accts">' + qwAccounts.map(function (a) {
          var switchBtn = a.selected
            ? '<span class="tag tag--ok">当前使用</span>'
            : '<button class="btn btn--xs" type="button" data-qw-switch-site="' + esc(a.siteId || '') + '" data-qw-switch-id="' + esc(a.accountId || '') + '">切换</button>';
          var invalid = a.ok === false ? '<span class="tag tag--err">已失效</span>' : '';
          return '<li><span class="acct-name">[' + esc(a.siteId || '—') + '] ' + esc(a.accountName || '账号') + ' · ' + esc(a.plan || '—') +
            '</span>' + invalid + '<span class="num">' + fmt(a.remaining) + '</span>' + switchBtn + acctRemoveBtn('qwenwork', a) + '</li>';
        }).join('') + '</ul>';
      }
      if (sites.length) {
        bd += '<ul class="pool-accts">' + sites.map(function (s) {
          return '<li><span class="acct-name">' + esc(s.siteId) + ' · ' + esc(s.accountName || (s.loggedIn ? '已登录' : '未登录')) + '</span><span class="num">' + (s.loggedIn ? fmt(s.remaining) : '—') + '</span></li>';
        }).join('') + '</ul>';
      }
      bd += '<div class="acct-form">' +
        '<div class="acct-actions">' +
          '<button class="btn btn--primary btn--sm" type="button" id="qwOAuthStartBtn">浏览器一键登录（Device Flow）</button>' +
          '<button class="btn btn--sm" type="button" id="qwOAuthCancelBtn" hidden>取消等待</button>' +
        '</div>' +
        '<p class="hint" id="qwOAuthStatus" aria-live="polite">选择 cn / intl 站点，然后点击按钮开始浏览器授权登录。</p>' +
        '<div class="input-row">' +
          '<select class="input input--sm" id="qwSiteSel" style="flex:0 0 76px"><option value="cn">cn</option><option value="intl">intl</option></select>' +
          '<input class="input input--sm input--mono" id="qwPatInput" type="password" placeholder="粘贴千问办公 PAT 令牌…">' +
          '<button class="btn btn--primary btn--sm" type="button" id="qwPatLoginBtn">PAT 登录</button>' +
        '</div>' +
        '<div class="acct-actions"><button class="btn btn--sm" type="button" id="launchLoginBtn">浏览器登录指引</button>' +
          '<button class="btn btn--sm" type="button" id="qwOpenBrowserBtn">打开千问官网</button></div>' +
        '<div id="loginGuideBox"></div></div>';
    } else if (route === 'apikey') {
      bd += '<div class="acct-status"><span class="dot ' + (info.configured ? 'dot--ok' : 'dot--warn') + '"></span><span>' +
        (info.configured ? ('已配置：' + esc(info.masked || 'sk-****') + (info.balanceCny != null ? (' · 余额 ' + info.balanceCny + ' CNY') : '')) : '未配置 DEEPSEEK_API_KEY') + '</span></div>' +
        '<div class="acct-form"><div class="input-row">' +
          '<input class="input input--sm input--mono" id="apiKeyInput" type="password" placeholder="输入 sk-... API Key">' +
          '<button class="btn btn--primary btn--sm" type="button" id="saveApiKeyBtn">保存 Key</button>' +
        '</div><p class="hint">密钥将安全写入本地 .env，不会明文回显。</p></div>';
    } else {
      var logged = !!(info.loggedIn || info.configured);
      var accs = Array.isArray(info.accounts) ? info.accounts : [];
      bd += '<div class="acct-status"><span class="dot ' + (logged ? 'dot--ok' : 'dot--warn') + '"></span><span>' +
        (logged ? ('已登录' + (accs.length ? ('（' + accs.length + ' 个账号）') : (info.plan ? (' · ' + esc(info.plan)) : ''))) : '未检测到有效登录态') + '</span></div>';
      if (accs.length) {
        bd += '<ul class="pool-accts">' + accs.map(function (a, i) {
          var v = a.total != null ? fmt(a.total) : (a.totalBalance != null ? fmt(a.totalBalance) : '可用');
          var invalid = a.ok === false ? '<span class="tag tag--err">已失效</span>' : '';
          return '<li class="' + (a.selected ? 'is-selected' : '') + '"><span class="acct-name">' + esc(a.accountName || ('账号' + (i + 1))) + '</span>' + invalid +
            '<span class="num">' + v + '</span>' + acctRemoveBtn(route, a) + '</li>';
        }).join('') + '</ul>';
      }
      if (info.hint) bd += '<p class="hint">' + esc(info.hint) + '</p>';
      if (route === 'workbuddy' || route === 'trae' || route === 'doubao') {
        var loginLabel = route === 'workbuddy' ? '浏览器 OAuth 登录' : (route === 'trae' ? '同步本机 Trae 登录态' : '豆包网页登录');
        bd += '<div class="acct-actions"><button class="btn btn--sm" type="button" id="launchLoginBtn">' + loginLabel + '</button></div>';
        bd += '<div id="loginGuideBox"></div>';
      }
    }
    bd += '</div>';
    card.innerHTML = bd;
    updateCheckinControls();

    var refBtn = $('acctRefreshBtn');
    if (refBtn) refBtn.addEventListener('click', function () {
      Promise.all([loadAccounts(), isCustom ? loadCustomProviders(true) : null, loadCheckinStatus()]).then(function () { renderAccountSection(); showToast('账号状态已刷新', 'ok'); });
    });
    Array.prototype.forEach.call(card.querySelectorAll('[data-qw-switch-site]'), function (btn) {
      btn.addEventListener('click', async function () {
        if (btn.disabled) return;
        var siteId = btn.getAttribute('data-qw-switch-site');
        var accountId = btn.getAttribute('data-qw-switch-id');
        btn.disabled = true;
        try {
          await callAccountsTool('qwenwork_switch', 'qwenworkSwitchAccount', { siteId: siteId, accountId: accountId });
          showToast('千问办公账号切换成功', 'ok');
          await loadAccounts();
          renderAccountSection();
          refreshQuota(true);
        } catch (err) {
          showToast('账号切换失败：' + ((err && err.message) || String(err)), 'err');
        } finally {
          if (document.body.contains(btn)) btn.disabled = false;
        }
      });
    });
    Array.prototype.forEach.call(card.querySelectorAll('[data-acct-remove-route]'), function (btn) {
      btn.addEventListener('click', function () { handleRemoveAccount(btn); });
    });
    var cpEditBtn = $('cpEditBtn');
    if (cpEditBtn) cpEditBtn.addEventListener('click', function () { openCustomForm(route); });
    var cpDeleteBtn = $('cpDeleteBtn');
    if (cpDeleteBtn) cpDeleteBtn.addEventListener('click', function () {
      if (cpDeleteBtn.getAttribute('data-confirm') === '1') { deleteCustomProvider(route); return; }
      cpDeleteBtn.setAttribute('data-confirm', '1');
      cpDeleteBtn.textContent = '确认删除？';
      cpDeleteBtn.classList.add('is-confirming');
      setTimeout(function () {
        if (!document.body.contains(cpDeleteBtn)) return;
        cpDeleteBtn.removeAttribute('data-confirm');
        cpDeleteBtn.textContent = '删除通道';
        cpDeleteBtn.classList.remove('is-confirming');
      }, 4000);
    });
    var qwOAuthStartBtn = $('qwOAuthStartBtn');
    if (qwOAuthStartBtn) {
      $('qwOAuthCancelBtn').addEventListener('click', function () {
        clearQwenworkOAuthPolling();
        $('qwOAuthStatus').textContent = '已取消等待，可重新开始浏览器登录。';
        $('qwOAuthCancelBtn').hidden = true;
        qwOAuthStartBtn.disabled = false;
      });
      $('qwOAuthStatus').addEventListener('click', async function (event) {
        var link = event.target && event.target.closest ? event.target.closest('[data-oauth-url]') : null;
        var copyBtn = event.target && event.target.closest ? event.target.closest('[data-oauth-copy]') : null;
        var reopenBtn = event.target && event.target.closest ? event.target.closest('[data-oauth-reopen]') : null;
        if (copyBtn) {
          var copied = await copyTextWithFallback(copyBtn.getAttribute('data-oauth-copy'));
          showToast(copied ? '已复制授权链接' : '复制失败，请手动选择并复制授权链接', copied ? 'ok' : 'warn');
          return;
        }
        if (reopenBtn) {
          var reopenUrl = reopenBtn.getAttribute('data-oauth-reopen');
          try { await openExternalLink(reopenUrl); } catch (err) {}
          try { await callAccountsTool('open_browser', 'accountsOpenBrowser', { url: reopenUrl }); } catch (err) {}
          return;
        }
        if (!link) return;
        // 保留原生 <a target="_blank"> 导航，同时异步通知宿主，避免拦截 WebView 手势。
        rpcRequest('ui/open-link', { url: link.getAttribute('data-oauth-url') }, 2000).catch(function () {});
      });
      qwOAuthStartBtn.addEventListener('click', async function () {
        var placeholder = null;
        try { placeholder = window.open('about:blank', '_blank'); } catch (e) {}
        if (qwOAuthStartBtn.disabled) return;
        clearQwenworkOAuthPolling(false);
        var currentRun = state.qwenOAuthRun;
        var cancelBtn = $('qwOAuthCancelBtn');
        var status = $('qwOAuthStatus');
        qwOAuthStartBtn.disabled = true;
        status.textContent = '正在请求 OAuth 授权…';
        try {
          var sc = await callAccountsTool('oauth_start', 'accountsOAuthStart', {
            route: 'qwenwork', siteId: $('qwSiteSel').value || 'cn', openBrowser: true
          });
          if (currentRun !== state.qwenOAuthRun || !document.body.contains(status)) return;
          if (!sc || sc.ok === false || sc.error) throw new Error((sc && sc.error) || 'OAuth 启动失败');
          var loginId = sc.loginId;
          var verificationUri = sc.verificationUri || sc.verification_uri;
          if (!loginId || !verificationUri) throw new Error('OAuth 返回缺少 loginId 或 verificationUri');
          var browserOpened = sc.browserOpened === true;
          if (placeholder && !placeholder.closed) {
            placeholder.location.href = verificationUri;
            browserOpened = true;
          } else if (!browserOpened) {
            browserOpened = await openExternalLink(verificationUri);
            if (!browserOpened) {
              try {
                await callAccountsTool('open_browser', 'accountsOpenBrowser', { url: verificationUri });
              } catch (openErr) {
                // 保留页面上的授权链接，供用户手动复制。
              }
            }
          }
          if (currentRun !== state.qwenOAuthRun || !document.body.contains(status)) return;
          status.innerHTML = qwenworkOAuthWaitingHtml(browserOpened, verificationUri);
          cancelBtn.hidden = false;
          var attempts = 0;
          var polling = false;
          var poll = async function () {
            if (currentRun !== state.qwenOAuthRun || polling) return;
            if (attempts >= 150) {
              clearQwenworkOAuthPolling();
              status.innerHTML = '<span style="color:var(--warn)">等待授权超时（已轮询 150 次），请重新开始浏览器登录。</span>';
              cancelBtn.hidden = true;
              qwOAuthStartBtn.disabled = false;
              return;
            }
            attempts += 1;
            polling = true;
            try {
              var result = await callAccountsTool('oauth_poll', 'accountsOAuthPoll', { route: 'qwenwork', loginId: loginId });
              if (currentRun !== state.qwenOAuthRun || !document.body.contains(status)) return;
              if (result && result.error) throw new Error(result.error);
              if (result && result.done === true) {
                clearQwenworkOAuthPolling();
                var names = accountNamesFromResult(result);
                status.innerHTML = '<span style="color:var(--ok)">千问办公登录成功' + (names.length ? '：' + esc(names.join('、')) : '') + '。</span>';
                showToast('千问办公登录成功' + (names.length ? '：' + names.join('、') : ''), 'ok');
                cancelBtn.hidden = true;
                qwOAuthStartBtn.disabled = false;
                await loadAccounts();
                refreshQuota(true);
                return;
              }
              status.innerHTML = qwenworkOAuthWaitingHtml(browserOpened, verificationUri, attempts);
            } catch (err) {
              if (currentRun !== state.qwenOAuthRun || !document.body.contains(status)) return;
              clearQwenworkOAuthPolling();
              status.innerHTML = '<span style="color:var(--err)">千问办公登录失败：' + esc(err.message) + '</span>';
              cancelBtn.hidden = true;
              qwOAuthStartBtn.disabled = false;
            } finally {
              polling = false;
            }
          };
          state.qwenOAuthPollTimer = setInterval(poll, 2000);
          poll();
        } catch (err) {
          try { if (placeholder && !placeholder.closed) placeholder.close(); } catch (e) {}
          if (currentRun !== state.qwenOAuthRun || !document.body.contains(status)) return;
          status.innerHTML = '<span style="color:var(--err)">千问办公登录启动失败：' + esc(err.message) + '</span>';
          cancelBtn.hidden = true;
          qwOAuthStartBtn.disabled = false;
        }
      });
    }
    var patBtn = $('qwPatLoginBtn');
    if (patBtn) patBtn.addEventListener('click', submitQwenworkPat);
    var keyBtn = $('saveApiKeyBtn');
    if (keyBtn) keyBtn.addEventListener('click', submitApiKey);
    var cancelCredentialBtn = $('cancelCredentialBtn');
    var credentialForm = $('connectorCredentialForm');
    if (cancelCredentialBtn && credentialForm) {
      cancelCredentialBtn.addEventListener('click', function () {
        credentialForm.open = false;
        if ($('connectorCredentialInput')) $('connectorCredentialInput').value = '';
        $('saveCredentialBtn').focus();
      });
    }
    var saveCredentialBtn = $('saveCredentialBtn');
    if (saveCredentialBtn) saveCredentialBtn.addEventListener('click', function () { submitConnectorCredential(route); });
    var loginBtn = $('launchLoginBtn');
    if (loginBtn) loginBtn.addEventListener('click', function () { showLoginGuide(route); });
    var openQwenworkBtn = $('qwOpenBrowserBtn');
    if (openQwenworkBtn) openQwenworkBtn.addEventListener('click', function () {
      var siteSel = $('qwSiteSel');
      var siteId = (siteSel && siteSel.value ? siteSel.value : 'cn').toLowerCase();
      openConnectorBrowser('qwenwork', openQwenworkBtn, siteId === 'intl' ? 'intl' : 'cn');
    });
  }

  // Cross-view refresh callbacks consumed by state-bridge / manage-tools / dispatch / custom-api.
  services.register('ensureManageLoaded', ensureManageLoaded)
    .register('renderMgrRoutePills', renderMgrRoutePills)
    .register('updateCheckinControls', updateCheckinControls)
    .register('loadAccounts', loadAccounts)
    .register('renderAccountSection', renderAccountSection);

  return {
    ensureManageLoaded: ensureManageLoaded,
    renderMgrRoutePills: renderMgrRoutePills,
    loadAccounts: loadAccounts,
    normalizeCheckinStatus: normalizeCheckinStatus,
    checkinRouteEntry: checkinRouteEntry,
    checkinBadge: checkinBadge,
    updateCheckinControls: updateCheckinControls,
    loadCheckinStatus: loadCheckinStatus,
    probeCheckinStatus: probeCheckinStatus,
    saveAutoCheckinEnabled: saveAutoCheckinEnabled,
    checkinSummary: checkinSummary,
    runAllCheckins: runAllCheckins,
    renderAccountSection: renderAccountSection,
  };
});
