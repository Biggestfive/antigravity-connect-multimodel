// Module: manage-tools — host tool callers (with App-only fallbacks), OAuth / credential
// login flows and the shared result normalizer.
PanelModules.define('manage-tools', ['state-bridge', 'dispatch'], function (ctx) {
  'use strict';
  var sb = ctx['state-bridge'];
  var $ = sb.$;
  var state = sb.state;
  var services = sb.services;
  var rpcRequest = sb.rpcRequest;
  var callServerTool = sb.callServerTool;
  var esc = sb.esc;
  var showToast = sb.showToast;
  var refreshQuota = ctx['dispatch'].refreshQuota;

  // deepseek_accounts 在部分宿主未放行；自动回退到 App-only 的 neon_dsh_state。
  //
  // A check-in sweep answers `ok: false` as soon as ONE account failed, while still carrying the
  // counters and per-account rows the panel needs. Throwing on that would turn a partially
  // successful run into "签到失败" with no detail — the exact symptom this panel is fixing — so a
  // check-in payload is always handed back to the caller, `ok` flag included.
  function isCheckinPayload(action, res) {
    if (action !== 'checkin_run' && action !== 'checkin_status') return false;
    if (!res || typeof res !== 'object') return false;
    return typeof res.claimed === 'number' || typeof res.already === 'number' || typeof res.failed === 'number' ||
      Array.isArray(res.routes) || (res.routes && typeof res.routes === 'object') ||
      typeof res.doneCount === 'number' || !!res.probeRoutes || !!res.checkinStatus;
  }

  async function callAccountsTool(dsAction, appAction, payload) {
    var fallbackActions = {
      list: 'accountsList',
      add_apikey: 'accountsAddApiKey',
      qwenwork_pat: 'accountsQwenworkPat',
      qwenwork_switch: 'qwenworkSwitchAccount',
      launch_login: 'accountsLaunchLogin',
      save_credential: 'accountsSaveCredential',
      oauth_start: 'accountsOAuthStart',
      oauth_poll: 'accountsOAuthPoll',
      sync_desktop: 'accountsSyncDesktop',
      open_browser: 'accountsOpenBrowser',
      checkin_status: 'checkinStatus',
      checkin_run: 'checkinRun',
    };
    var p;
    if (dsAction && typeof dsAction === 'object') {
      // 兼容旧的 callAccountsTool({ action: ... }) 调用；新交互使用三参数形式。
      p = dsAction;
      appAction = appAction || fallbackActions[p.action];
    } else if (typeof dsAction === 'string') {
      // 三参数形式：字符串动作必须写进 p.action，否则宿主按默认的 list 处理，
      // oauth_start 拿不到 loginId / verificationUri，open_browser 根本不会执行。
      p = Object.assign({ action: dsAction }, payload || {});
      // payload 里若自带 action，仍以 dsAction 为准（不改动传入的 payload 对象）。
      p.action = dsAction;
    } else {
      p = payload || {};
    }
    var fallbackAction = appAction || fallbackActions[p.action];
    if (!fallbackAction) throw new Error('不支持的账号操作：' + p.action);
    // 多账号签到是「按通道串行、每个账号最多两次联网调用」的长任务：15s 会在跑到一半时把
    // 整批掐断，面板既拿不到 claimed / already / failed，也没有任何反馈。实时检测（probe）
    // 同样要逐账号问上游状态接口，所以两者都给 60s。
    var isCheckinRun = p.action === 'checkin_run';
    var isLiveProbe = p.action === 'checkin_status' && p.probe === true;
    var timeoutMs = isCheckinRun || isLiveProbe
      ? 60000
      : (p.action === 'qwenwork_pat' || p.action === 'save_credential' || p.action === 'oauth_start' || p.action === 'sync_desktop' ? 25000 : 15000);
    var primaryErr = null;
    try {
      var sc = await callServerTool('deepseek_accounts', p, timeoutMs);
      var res = normalizeManageResult(sc);
      if (res.ok || isCheckinPayload(p.action, res)) return res;
      primaryErr = new Error(res.error || '账号操作失败');
    } catch (err) {
      primaryErr = new Error((err && err.message) || String(err));
    }
    try {
      var args2 = { action: fallbackAction };
      Object.keys(p).forEach(function (key) {
        if (key !== 'action') args2[key] = p[key];
      });
      var sc2 = await callServerTool('neon_dsh_state', args2, timeoutMs);
      var res2 = normalizeManageResult(sc2);
      if (res2.ok || isCheckinPayload(p.action, res2)) return res2;
      throw new Error(res2.error || '账号操作失败');
    } catch (err2) {
      var msg1 = primaryErr.message;
      var msg2 = (err2 && err2.message) || String(err2);
      throw new Error(msg2 && msg2 !== msg1 ? (msg2 + '（deepseek_accounts: ' + msg1 + '）') : (msg1 || msg2));
    }
  }

  async function submitQwenworkPat() {
    var pat = ($('qwPatInput').value || '').trim();
    var siteId = $('qwSiteSel').value || 'cn';
    if (!pat) { showToast('请输入 PAT 令牌', 'err'); return; }
    $('qwPatLoginBtn').disabled = true;
    try {
      var sc = await callAccountsTool({ action: 'qwenwork_pat', siteId: siteId, pat: pat });
      if (sc && sc.ok) {
        $('qwPatInput').value = '';
        showToast('千问办公 PAT 登录成功', 'ok');
        await services.call('loadAccounts');
        services.call('renderAccountSection');
        refreshQuota(true);
      } else {
        showToast('登录失败：' + ((sc && sc.error) || '未知错误'), 'err');
      }
    } catch (err) {
      showToast('登录失败：' + err.message, 'err');
    } finally {
      if ($('qwPatLoginBtn')) $('qwPatLoginBtn').disabled = false;
    }
  }

  async function submitApiKey() {
    var key = ($('apiKeyInput').value || '').trim();
    if (!key) { showToast('请输入 API Key', 'err'); return; }
    $('saveApiKeyBtn').disabled = true;
    try {
      var sc = await callAccountsTool({ action: 'add_apikey', apiKey: key });
      if (sc && sc.ok) {
        $('apiKeyInput').value = '';
        showToast('API Key 已保存（' + (sc.masked || '') + '）', 'ok');
        await services.call('loadAccounts');
        services.call('renderAccountSection');
        refreshQuota(true);
      } else {
        showToast('保存失败：' + ((sc && sc.error) || '未知错误'), 'err');
      }
    } catch (err) {
      showToast('保存失败：' + err.message, 'err');
    } finally {
      if ($('saveApiKeyBtn')) $('saveApiKeyBtn').disabled = false;
    }
  }

  async function submitConnectorCredential(route) {
    var input = $('connectorCredentialInput');
    var credential = input ? (input.value || '').trim() : '';
    if (!credential) { showToast('请粘贴凭证 JSON 或 Token', 'err'); return; }
    var saveBtn = $('saveCredentialBtn');
    if (saveBtn) saveBtn.disabled = true;
    try {
      var sc = await callAccountsTool({ action: 'save_credential', route: route, credential: credential });
      if (sc && sc.ok) {
        if (input && document.body.contains(input)) input.value = '';
        showToast((route === 'workbuddy' ? 'WorkBuddy' : 'Trae') + ' 凭证已保存', 'ok');
        await services.call('loadAccounts');
        services.call('renderAccountSection');
        refreshQuota(true);
      } else {
        showToast('凭证保存失败：' + ((sc && sc.error) || '未知错误'), 'err');
      }
    } catch (err) {
      showToast('凭证保存失败：' + err.message, 'err');
    } finally {
      if (saveBtn && document.body.contains(saveBtn)) saveBtn.disabled = false;
    }
  }

  function clearLoginOAuthPolling(invalidate) {
    if (state.oauthPollTimer) clearInterval(state.oauthPollTimer);
    state.oauthPollTimer = null;
    if (invalidate !== false) state.loginGuideRun += 1;
  }

  function clearQwenworkOAuthPolling(invalidate) {
    if (state.qwenOAuthPollTimer) clearInterval(state.qwenOAuthPollTimer);
    state.qwenOAuthPollTimer = null;
    if (invalidate !== false) state.qwenOAuthRun += 1;
  }

  function connectorCredentialFormHtml(route) {
    var credentialHint = route === 'workbuddy'
      ? '粘贴 WorkBuddy 账号池凭据 JSON（.workbuddy-pool.cn.json 文件内容）。'
      : '粘贴 Trae JWT Token，或完整 credentials JSON（.trae-auth.cn.json 文件内容）。';
    return '<details class="disclosure acct-credential" id="connectorCredentialForm">' +
      '<summary>' + (route === 'workbuddy' ? '高级：手工导入凭据 JSON / Token' : '高级：手工导入 .trae-auth.cn.json / JWT') + '</summary>' +
      '<div class="acct-form">' +
        '<div class="field"><label class="field-label" for="connectorCredentialInput">' + (route === 'workbuddy' ? '账号池凭据 JSON / Token' : 'JWT Token / credentials JSON') + '</label>' +
          '<textarea class="textarea input--mono" id="connectorCredentialInput" rows="6" autocomplete="off" spellcheck="false" placeholder="' + esc(credentialHint) + '"></textarea>' +
          '<p class="hint">' + esc(credentialHint) + ' 凭据仅发送到本地工具并写入连接器凭据文件，不会回显。</p>' +
        '</div>' +
        '<div class="acct-actions">' +
          '<button class="btn btn--primary btn--sm" type="button" id="saveCredentialBtn">保存凭证</button>' +
          '<button class="btn btn--ghost btn--sm" type="button" id="cancelCredentialBtn">取消</button>' +
        '</div>' +
      '</div>' +
    '</details>';
  }

  function bindConnectorCredentialForm(route) {
    var saveBtn = $('saveCredentialBtn');
    if (saveBtn) saveBtn.addEventListener('click', function () { submitConnectorCredential(route); });
    var form = $('connectorCredentialForm');
    var cancelBtn = $('cancelCredentialBtn');
    if (form && cancelBtn) cancelBtn.addEventListener('click', function () {
      form.open = false;
      if ($('connectorCredentialInput')) $('connectorCredentialInput').value = '';
      if (saveBtn) saveBtn.focus();
    });
  }

  function accountNamesFromResult(sc) {
    var accounts = sc && (sc.accounts || sc.importedAccounts);
    if (Array.isArray(accounts)) {
      var names = accounts.map(function (a) {
        return a && typeof a === 'object' ? (a.accountName || a.name || a.email || '') : String(a || '');
      }).filter(Boolean);
      if (names.length) return names;
    }
    var single = sc && (sc.accountName || (sc.account && (sc.account.accountName || sc.account.name)) || sc.name);
    return single ? [String(single)] : [];
  }

  async function openExternalLink(url) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
    try {
      var result = await rpcRequest('ui/open-link', { url: url }, 3000);
      if (result && result.ok === false) throw new Error('host open-link failed');
      return true;
    } catch (err) {
      try {
        var opened = window.open(url, '_blank', 'noopener,noreferrer');
        return !!opened;
      } catch (openErr) {
        return false;
      }
    }
  }

  function oauthVerificationLink(uri) {
    if (!/^https?:\/\//i.test(uri)) return '<code>' + esc(uri) + '</code>';
    return '<a href="' + esc(uri) + '" data-oauth-url="' + esc(uri) + '" target="_blank" rel="noopener noreferrer">' + esc(uri) + '</a>';
  }

  async function copyTextWithFallback(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (err) {
        // 非安全上下文或剪贴板权限受限时，继续使用隐藏文本框兜底。
      }
    }
    var textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    try {
      textarea.select();
      textarea.setSelectionRange(0, text.length);
      return document.execCommand('copy');
    } catch (err) {
      return false;
    } finally {
      document.body.removeChild(textarea);
    }
  }

  function workbuddyOAuthWaitingHtml(browserOpened, verificationUri, attempts) {
    return (browserOpened ? '已打开浏览器，' : '') + '请在页面中完成扫码/授权登录…<br>若浏览器未自动弹出，请点击或复制此链接：' + oauthVerificationLink(verificationUri) +
      '<div class="acct-actions" style="margin-top:8px">' +
        '<button class="btn btn--sm" type="button" data-oauth-copy="' + esc(verificationUri) + '">复制授权链接</button>' +
        '<button class="btn btn--sm" type="button" data-oauth-reopen="' + esc(verificationUri) + '">重新打开</button>' +
      '</div>' +
      (typeof attempts === 'number' ? '<br><span class="hint">正在等待授权（' + attempts + ' / 180）…</span>' : '');
  }

  function qwenworkOAuthWaitingHtml(browserOpened, verificationUri, attempts) {
    return (browserOpened ? '已打开浏览器，' : '') + '请在页面中完成扫码/授权登录…<br>若浏览器未自动弹出，请点击或复制此链接：' + oauthVerificationLink(verificationUri) +
      '<div class="acct-actions" style="margin-top:8px">' +
        '<button class="btn btn--sm" type="button" data-oauth-copy="' + esc(verificationUri) + '">复制授权链接</button>' +
        '<button class="btn btn--sm" type="button" data-oauth-reopen="' + esc(verificationUri) + '">重新打开</button>' +
      '</div>' +
      (typeof attempts === 'number' ? '<br><span class="hint">正在等待授权（' + attempts + ' / 150）…</span>' : '');
  }

  function showWorkbuddyLogin(runId) {
    var box = $('loginGuideBox');
    box.innerHTML = '<div class="callout login-guide"><div class="login-guide-body">' +
      '<div class="acct-actions">' +
        '<select class="input input--sm" id="wbOAuthRegion" aria-label="WorkBuddy 区域" style="flex:0 0 110px"><option value="cn">中国版</option><option value="global">国际版</option></select>' +
        '<button class="btn btn--primary btn--sm" type="button" id="wbOAuthStartBtn">浏览器一键 OAuth 登录</button>' +
        '<button class="btn btn--sm" type="button" id="wbOAuthCancelBtn" hidden>取消等待</button>' +
      '</div>' +
      '<p class="hint" id="wbOAuthStatus">选择中国版或国际版，然后点击按钮开始授权。</p>' +
      connectorCredentialFormHtml('workbuddy') +
      '<button class="btn btn--ghost btn--xs" type="button" id="closeLoginGuideBtn">关闭登录引导</button>' +
      '</div></div>';
    bindConnectorCredentialForm('workbuddy');
    $('closeLoginGuideBtn').addEventListener('click', function () {
      clearLoginOAuthPolling();
      box.innerHTML = '';
    });
    $('wbOAuthCancelBtn').addEventListener('click', function () {
      clearLoginOAuthPolling();
      $('wbOAuthStatus').textContent = '已取消等待，可重新开始 OAuth 登录。';
      $('wbOAuthCancelBtn').hidden = true;
      $('wbOAuthStartBtn').disabled = false;
    });
    $('wbOAuthStatus').addEventListener('click', async function (event) {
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
    $('wbOAuthStartBtn').addEventListener('click', async function () {
      var placeholder = null;
      try { placeholder = window.open('about:blank', '_blank'); } catch (e) {}
      var startBtn = $('wbOAuthStartBtn');
      var cancelBtn = $('wbOAuthCancelBtn');
      var status = $('wbOAuthStatus');
      if (!startBtn || startBtn.disabled) return;
      clearLoginOAuthPolling(false);
      var currentRun = state.loginGuideRun;
      startBtn.disabled = true;
      status.textContent = '正在请求 OAuth 授权…';
      try {
        var sc = await callAccountsTool('oauth_start', 'accountsOAuthStart', {
          route: 'workbuddy', region: $('wbOAuthRegion').value || 'cn', openBrowser: true
        });
        if (currentRun !== state.loginGuideRun || !document.body.contains(status)) return;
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
        if (currentRun !== state.loginGuideRun || !document.body.contains(status)) return;
        status.innerHTML = workbuddyOAuthWaitingHtml(browserOpened, verificationUri);
        cancelBtn.hidden = false;
        var attempts = 0;
        var polling = false;
        var poll = async function () {
          if (currentRun !== state.loginGuideRun || polling) return;
          if (attempts >= 180) {
            clearLoginOAuthPolling();
            status.innerHTML = '<span style="color:var(--warn)">等待授权超时（已轮询 180 次），请重新开始 OAuth 登录。</span>';
            cancelBtn.hidden = true;
            startBtn.disabled = false;
            return;
          }
          attempts += 1;
          polling = true;
          try {
            var result = await callAccountsTool('oauth_poll', 'accountsOAuthPoll', { route: 'workbuddy', loginId: loginId });
            if (currentRun !== state.loginGuideRun || !document.body.contains(status)) return;
            if (result && result.error) throw new Error(result.error);
            if (result && result.done === true) {
              clearLoginOAuthPolling();
              var names = accountNamesFromResult(result);
              status.innerHTML = '<span style="color:var(--ok)">OAuth 登录成功' + (names.length ? '：' + esc(names.join('、')) : '') + '。</span>';
              showToast('WorkBuddy OAuth 登录成功' + (names.length ? '：' + names.join('、') : ''), 'ok');
              cancelBtn.hidden = true;
              startBtn.disabled = false;
              await services.call('loadAccounts');
              refreshQuota(true);
              return;
            }
            status.innerHTML = workbuddyOAuthWaitingHtml(browserOpened, verificationUri, attempts);
          } catch (err) {
            if (currentRun !== state.loginGuideRun || !document.body.contains(status)) return;
            clearLoginOAuthPolling();
            status.innerHTML = '<span style="color:var(--err)">OAuth 登录失败：' + esc(err.message) + '</span>';
            cancelBtn.hidden = true;
            startBtn.disabled = false;
          } finally {
            polling = false;
          }
        };
        state.oauthPollTimer = setInterval(poll, 2000);
        poll();
      } catch (err) {
        try { if (placeholder && !placeholder.closed) placeholder.close(); } catch (e) {}
        if (currentRun !== state.loginGuideRun || !document.body.contains(status)) return;
        status.innerHTML = '<span style="color:var(--err)">OAuth 登录启动失败：' + esc(err.message) + '</span>';
        cancelBtn.hidden = true;
        startBtn.disabled = false;
      }
    });
  }

  function showTraeLogin(runId) {
    var box = $('loginGuideBox');
    box.innerHTML = '<div class="callout login-guide"><div class="login-guide-body">' +
      '<div class="acct-actions"><button class="btn btn--primary btn--sm" type="button" id="traeSyncBtn">一键同步本机 Trae 客户端登录态</button></div>' +
      '<p class="hint" id="traeSyncStatus">请先在 Trae 桌面客户端完成登录，然后点击同步。</p>' +
      connectorCredentialFormHtml('trae') +
      '<button class="btn btn--ghost btn--xs" type="button" id="closeLoginGuideBtn">关闭登录引导</button>' +
      '</div></div>';
    bindConnectorCredentialForm('trae');
    $('closeLoginGuideBtn').addEventListener('click', function () { box.innerHTML = ''; });
    $('traeSyncBtn').addEventListener('click', async function () {
      var btn = $('traeSyncBtn');
      var status = $('traeSyncStatus');
      if (!btn || btn.disabled) return;
      btn.disabled = true;
      status.textContent = '正在检测并同步本机 Trae 客户端登录态…';
      try {
        var sc = await callAccountsTool('sync_desktop', 'accountsSyncDesktop', { route: 'trae' });
        if (runId !== state.loginGuideRun || !document.body.contains(status)) return;
        if (!sc || sc.ok === false || sc.error) throw new Error((sc && sc.error) || '同步失败');
        var count = typeof sc.importedCount === 'number' ? sc.importedCount
          : (typeof sc.count === 'number' ? sc.count : (typeof sc.imported === 'number' ? sc.imported : null));
        var names = accountNamesFromResult(sc);
        if (count == null && Array.isArray(sc.accounts)) count = sc.accounts.length;
        if (count == null && Array.isArray(sc.importedAccounts)) count = sc.importedAccounts.length;
        if (count === 0 || sc.found === false) {
          status.innerHTML = '<span style="color:var(--warn)">未检测到 Trae 桌面端登录态，请先登录 Trae 客户端，或展开下方手工导入。</span>';
          showToast('未检测到 Trae 桌面端登录态', 'warn');
          return;
        }
        status.innerHTML = '<span style="color:var(--ok)">Trae 登录态同步成功' + (count != null ? '，导入 ' + count + ' 个账号' : '') +
          (names.length ? '：' + esc(names.join('、')) : '') + '。</span>';
        showToast('Trae 登录态同步成功' + (count != null ? '：导入 ' + count + ' 个账号' : ''), 'ok');
        await services.call('loadAccounts');
        refreshQuota(true);
      } catch (err) {
        if (runId !== state.loginGuideRun || !document.body.contains(status)) return;
        status.innerHTML = '<span style="color:var(--err)">同步失败：' + esc(err.message) + '。请先登录 Trae 桌面客户端，或展开下方手工导入。</span>';
        showToast('Trae 登录态同步失败：' + err.message, 'err');
      } finally {
        if (btn && document.body.contains(btn)) btn.disabled = false;
      }
    });
  }

  function showConnectorBrowserLink(route, url, btn) {
    if (!btn || !document.body.contains(btn) || !/^https?:\/\//i.test(url)) return;
    var existing = document.querySelector('[data-connector-browser-link="' + esc(route) + '"]');
    if (existing && document.body.contains(existing)) return;
    var box = document.createElement('div');
    box.className = 'hint';
    box.setAttribute('data-connector-browser-link', esc(route));
    box.style.marginTop = '8px';
    box.innerHTML = '若浏览器未自动打开，<a href="' + esc(url) + '" data-oauth-url="' + esc(url) + '" target="_blank" rel="noopener noreferrer">点击打开授权链接</a>' +
      ' <button class="btn btn--xs" type="button" data-connector-copy="' + esc(url) + '">复制链接</button>';
    box.querySelector('[data-oauth-url]').addEventListener('click', function (event) {
      rpcRequest('ui/open-link', { url: url }, 2000).catch(function () {});
    });
    box.querySelector('[data-connector-copy]').addEventListener('click', async function () {
      var copied = await copyTextWithFallback(url);
      showToast(copied ? '已复制授权链接' : '复制失败，请手动选择并复制授权链接', copied ? 'ok' : 'warn');
    });
    btn.insertAdjacentElement('afterend', box);
  }

  async function openConnectorBrowser(route, btn, siteId) {
    // 千问办公分 cn / intl 两个独立站点，登录域名不同：把当前下拉框选中的站点一并传给后端，
    // 否则后端只能按 cn 打开默认页。
    var payload = { route: route };
    if (siteId) payload.siteId = siteId;
    var backendOpen = callAccountsTool('open_browser', 'accountsOpenBrowser', payload).then(function (result) {
      return result;
    }, function () {
      return null;
    });
    if (btn) btn.disabled = true;
    try {
      var sc = await backendOpen;
      if (!sc || sc.ok === false || sc.error) throw new Error((sc && sc.error) || '宿主未返回结果');
      var browserOpened = sc.browserOpened === true;
      if (!browserOpened && sc.url) browserOpened = await openExternalLink(sc.url);
      if (sc.url) showConnectorBrowserLink(route, sc.url, btn);
      showToast((route === 'doubao' ? '豆包' : '千问办公') +
        (browserOpened ? '网页已打开，请在页面中完成登录' : '未确认浏览器已打开，请检查系统浏览器后重试'),
        browserOpened ? 'ok' : 'warn');
      return sc;
    } catch (err) {
      showToast('打开网页失败：' + err.message, 'err');
      return null;
    } finally {
      if (btn && document.body.contains(btn)) btn.disabled = false;
    }
  }

  async function showLoginGuide(route) {
    var box = $('loginGuideBox');
    if (!box) return;
    clearLoginOAuthPolling();
    var runId = state.loginGuideRun;
    box.innerHTML = '<p class="hint">正在获取登录指引…</p>';
    if (route === 'workbuddy') { showWorkbuddyLogin(runId); return; }
    if (route === 'trae') { showTraeLogin(runId); return; }
    try {
      var sc;
      try {
        sc = await callAccountsTool({ action: 'launch_login', route: route });
      } catch (loginErr) {
        if (route !== 'doubao') throw loginErr;
        sc = { hint: '登录说明暂时无法获取：' + loginErr.message };
      }
      if (runId !== state.loginGuideRun || !document.body.contains(box)) return;
      if (!sc) throw new Error('宿主未返回登录指引');
      var commandText = function (value) {
        if (Array.isArray(value)) return value.map(function (item) {
          if (item && typeof item === 'object') return item.command || item.text || JSON.stringify(item);
          return String(item);
        }).join('\n');
        if (value && typeof value === 'object') return value.command || value.text || JSON.stringify(value);
        return value ? String(value) : '';
      };
      var html = '<div class="callout login-guide"><div class="login-guide-body">';
      var hasContent = false;
      if (sc.hint) {
        html += '<p class="hint" style="color:var(--fg)">' + esc(sc.hint) + '</p>';
        hasContent = true;
      }
      if (Array.isArray(sc.steps) && sc.steps.length) {
        html += '<ol class="login-guide-steps">' + sc.steps.map(function (step) {
          var stepHtml;
          if (step && typeof step === 'object') {
            var title = step.title || step.text || step.description || '';
            var detail = step.detail || step.command || '';
            stepHtml = esc(title) + (detail ? '<br><code>' + esc(detail) + '</code>' : '');
          } else {
            stepHtml = esc(step);
          }
          return '<li>' + stepHtml + '</li>';
        }).join('') + '</ol>';
        hasContent = true;
      }
      if (Array.isArray(sc.commands) && sc.commands.length) {
        html += '<p class="hint">命令：</p><pre class="code">' + esc(commandText(sc.commands)) + '</pre>';
        hasContent = true;
      }
      if (sc.command) {
        html += '<p class="hint">命令：</p><pre class="code">' + esc(commandText(sc.command)) + '</pre>';
        hasContent = true;
      }
      if (sc.toolCommand) {
        html += '<p class="hint">工具命令：</p><pre class="code">' + esc(commandText(sc.toolCommand)) + '</pre>';
        hasContent = true;
      }
      if (sc.credentialFile) {
        html += '<p class="hint">凭据文件：<code>' + esc(sc.credentialFile) + '</code></p>';
        hasContent = true;
      }
      if (!hasContent) html += '<p class="hint">已获取登录指引，但服务端未返回详细内容；可稍后重试。</p>';
      if (route === 'doubao') {
        html += '<div class="acct-actions"><button class="btn btn--primary btn--sm" type="button" id="openDoubaoBtn">打开豆包网页登录</button>' +
          '<button class="btn btn--sm" type="button" id="checkDoubaoLoginBtn">检查登录态 / 刷新账号</button></div>';
      }
      html += '<button class="btn btn--ghost btn--xs" type="button" id="closeLoginGuideBtn">关闭登录引导</button></div></div>';
      box.innerHTML = html;
      $('closeLoginGuideBtn').addEventListener('click', function () { box.innerHTML = ''; });
      var openDoubaoBtn = $('openDoubaoBtn');
      if (openDoubaoBtn) openDoubaoBtn.addEventListener('click', function () { openConnectorBrowser('doubao', openDoubaoBtn); });
      var checkDoubaoBtn = $('checkDoubaoLoginBtn');
      if (checkDoubaoBtn) checkDoubaoBtn.addEventListener('click', async function () {
        checkDoubaoBtn.disabled = true;
        await services.call('loadAccounts');
        if (runId !== state.loginGuideRun || !document.body.contains(checkDoubaoBtn)) return;
        services.call('renderAccountSection');
        var info = state.accounts && state.accounts.doubao;
        showToast(info && (info.loggedIn || info.configured) ? '豆包登录态已刷新' : '暂未检测到豆包登录态，请先在网页完成登录', info && (info.loggedIn || info.configured) ? 'ok' : 'warn');
        refreshQuota(true);
      });
    } catch (err) {
      if (runId !== state.loginGuideRun || !document.body.contains(box)) return;
      box.innerHTML = '<p class="hint hint--err">' + esc(err.message) + '</p>';
    }
  }

  // ---------- 模型目录工具调用（带回退） ----------
  function normalizeManageResult(sc) {
    if (sc && typeof sc === 'object') {
      if (typeof sc.ok === 'boolean') return sc;
      // tools/call 返回 isError 时只有 content[0].text，unwrapResult 会变成 { text }
      if (typeof sc.text === 'string' && sc.text) return { ok: false, error: sc.text };
      if (typeof sc.error === 'string' && sc.error) return { ok: false, error: sc.error };
    }
    if (sc == null) return { ok: false, error: '宿主未返回结果' };
    return { ok: false, error: '无法识别的工具返回' };
  }

  // 优先用 deepseek_manage_models；部分宿主未对该工具放行（tool ... is not enabled），
  // 此时自动回退到 App-only 的 neon_dsh_state（manageModelsList / manageModelsSet）。
  async function callManageModelsTool(payload) {
    var p = payload || {};
    var isSet = p.action === 'set';
    // refresh 会联网重扫通道的模型型号（custom-api 走 /models 扫描，DSH 通道走路由同步），
    // 比纯本地读目录慢得多，因此单独放宽超时；list / set 保持原有的 15s。
    var isRefresh = p.action === 'refresh';
    var timeoutMs = isRefresh ? 45000 : 15000;
    var ids = Array.isArray(p.enabledModelIds) ? p.enabledModelIds : [];
    var settings = (p.modelSettings && typeof p.modelSettings === 'object') ? p.modelSettings : null;
    var primaryErr = null;
    try {
      var args = isSet
        ? { action: 'set', route: p.route, enabledModelIds: ids }
        : (isRefresh ? { action: 'refresh', route: p.route } : { action: 'list', route: p.route });
      if (isSet && settings) args.modelSettings = settings;
      var sc = await callServerTool('deepseek_manage_models', args, timeoutMs);
      var res = normalizeManageResult(sc);
      if (res.ok) return res;
      primaryErr = new Error(res.error || '模型目录操作失败');
    } catch (err) {
      primaryErr = new Error((err && err.message) || String(err));
    }
    try {
      var args2 = isSet
        ? { action: 'manageModelsSet', route: p.route, enabledModelIds: ids }
        : (isRefresh ? { action: 'manageModelsRefresh', route: p.route } : { action: 'manageModelsList', route: p.route });
      if (isSet && settings) args2.modelSettings = settings;
      var sc2 = await callServerTool('neon_dsh_state', args2, timeoutMs);
      var res2 = normalizeManageResult(sc2);
      if (res2.ok) return res2;
      throw new Error(res2.error || '模型目录操作失败');
    } catch (err2) {
      var msg1 = primaryErr.message;
      var msg2 = (err2 && err2.message) || String(err2);
      throw new Error(msg2 && msg2 !== msg1 ? (msg2 + '（deepseek_manage_models: ' + msg1 + '）') : (msg1 || msg2));
    }
  }

  // ---------- 连接器 / 路由同步工具调用（带回退） ----------
  // 同理：部分宿主未启用 deepseek_connectors / deepseek_sync_routes（tool ... is not enabled），
  // 此时自动回退到 App-only 的 neon_dsh_state（connectorsCheck / connectorsUpdate / syncRoutes）。
  async function callConnectorsTool(payload) {
    var p = payload || {};
    var isUpdate = p.action === 'update';
    var packages = Array.isArray(p.packages) ? p.packages : [];
    var timeoutMs = isUpdate ? 175000 : 20000;
    var primaryErr = null;
    try {
      var args = { action: isUpdate ? 'update' : 'check' };
      if (isUpdate && packages.length) args.packages = packages;
      var sc = await callServerTool('deepseek_connectors', args, timeoutMs);
      var res = normalizeManageResult(sc);
      if (res.ok) return res;
      primaryErr = new Error(res.error || '连接器操作失败');
    } catch (err) {
      primaryErr = new Error((err && err.message) || String(err));
    }
    try {
      var args2 = { action: isUpdate ? 'connectorsUpdate' : 'connectorsCheck' };
      if (isUpdate && packages.length) args2.packages = packages;
      var sc2 = await callServerTool('neon_dsh_state', args2, timeoutMs);
      var res2 = normalizeManageResult(sc2);
      if (res2.ok) return res2;
      throw new Error(res2.error || '连接器操作失败');
    } catch (err2) {
      var msg1 = primaryErr.message;
      var msg2 = (err2 && err2.message) || String(err2);
      throw new Error(msg2 && msg2 !== msg1 ? (msg2 + '（deepseek_connectors: ' + msg1 + '）') : (msg1 || msg2));
    }
  }

  async function callSyncRoutesTool(payload) {
    var p = payload || {};
    var discover = p.discover !== false;
    var dryRun = !!p.dryRun;
    var timeoutMs = 35000;
    var primaryErr = null;
    try {
      var sc = await callServerTool('deepseek_sync_routes', { discover: discover, dryRun: dryRun }, timeoutMs);
      var res = normalizeManageResult(sc);
      if (res.ok) return res;
      primaryErr = new Error(res.error || '路由同步失败');
    } catch (err) {
      primaryErr = new Error((err && err.message) || String(err));
    }
    try {
      var sc2 = await callServerTool('neon_dsh_state', { action: 'syncRoutes', discover: discover, dryRun: dryRun }, timeoutMs);
      var res2 = normalizeManageResult(sc2);
      if (res2.ok) return res2;
      throw new Error(res2.error || '路由同步失败');
    } catch (err2) {
      var msg1 = primaryErr.message;
      var msg2 = (err2 && err2.message) || String(err2);
      throw new Error(msg2 && msg2 !== msg1 ? (msg2 + '（deepseek_sync_routes: ' + msg1 + '）') : (msg1 || msg2));
    }
  }

  return {
    callAccountsTool: callAccountsTool,
    submitQwenworkPat: submitQwenworkPat,
    submitApiKey: submitApiKey,
    submitConnectorCredential: submitConnectorCredential,
    clearLoginOAuthPolling: clearLoginOAuthPolling,
    clearQwenworkOAuthPolling: clearQwenworkOAuthPolling,
    connectorCredentialFormHtml: connectorCredentialFormHtml,
    bindConnectorCredentialForm: bindConnectorCredentialForm,
    accountNamesFromResult: accountNamesFromResult,
    openExternalLink: openExternalLink,
    oauthVerificationLink: oauthVerificationLink,
    copyTextWithFallback: copyTextWithFallback,
    workbuddyOAuthWaitingHtml: workbuddyOAuthWaitingHtml,
    qwenworkOAuthWaitingHtml: qwenworkOAuthWaitingHtml,
    showWorkbuddyLogin: showWorkbuddyLogin,
    showTraeLogin: showTraeLogin,
    showConnectorBrowserLink: showConnectorBrowserLink,
    openConnectorBrowser: openConnectorBrowser,
    showLoginGuide: showLoginGuide,
    normalizeManageResult: normalizeManageResult,
    callManageModelsTool: callManageModelsTool,
    callConnectorsTool: callConnectorsTool,
    callSyncRoutesTool: callSyncRoutesTool,
  };
});
