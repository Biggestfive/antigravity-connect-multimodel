// Module: state-bridge — shared state, JSON-RPC transport, host context and format helpers.
// Leaf module: declares no dependencies. It also owns the late-bound `services` registry
// used for cross-view refresh callbacks that would otherwise create dependency cycles.
PanelModules.define('state-bridge', [], function (ctx) {
  'use strict';
  var PROTOCOL_VERSIONS = ['2026-01-26', '2025-06-18'];
  var $ = function (id) { return document.getElementById(id); };

  // ---------- late-bound cross-view services ----------
  // Render / refresh callbacks that more than one module needs but that cannot be a static
  // dependency without creating a cycle. Each provider registers its own callbacks by name;
  // consumers resolve them at call time.
  var serviceMap = Object.create(null);
  var warnedServices = Object.create(null);
  var services = {
    register: function (name, fn) { serviceMap[name] = fn; return services; },
    has: function (name) { return typeof serviceMap[name] === 'function'; },
    get: function (name) { return typeof serviceMap[name] === 'function' ? serviceMap[name] : null; },
    call: function (name) {
      var fn = serviceMap[name];
      if (typeof fn !== 'function') {
        if (!warnedServices[name]) {
          warnedServices[name] = true;
          if (typeof console !== 'undefined' && console.warn) console.warn('[panel] service not registered: ' + name);
        }
        return undefined;
      }
      return fn.apply(null, Array.prototype.slice.call(arguments, 1));
    },
  };

  var state = {
    activeTab: 'dispatch',
    routes: [],
    selectedRoute: '',
    prefill: {},
    prefs: {},
    history: [],
    historyFilter: 'all',
    usageStats: null,
    usageRange: 'today',
    quota: null,
    accounts: null,
    accountsError: '',
    checkinStatus: null,
    checkinStatusError: '',
    checkinStatusLoading: false,
    checkinRunning: false,
    checkinProbing: false,
    checkinFeedback: null,
    checkinPrefSaving: false,
    oauthPollTimer: null,
    loginGuideRun: 0,
    qwenOAuthPollTimer: null,
    qwenOAuthRun: 0,
    activeJobs: [],
    recentJobs: [],
    connectors: null,
    hostCapabilities: {},
    connected: false,
    pending: {},
    nextId: 1,
    running: false,
    saveTimer: null,
    toastTimer: null,
    jobPollTimer: null,
    clockTimer: null,
    selectedCtx: null,
    selectedEffort: '',
    mgrRoute: '',
    mgrModels: [],
    mgrSelected: {},
    mgrInitial: {},
    mgrSettings: {},
    mgrInitialSettings: {},
    mgrRows: {},
    mgrSupported: false,
    customProviders: {},
    customProvidersLoaded: false,
    customCatalog: {},
    cp: { open: false, editing: '', api: 'openai-completions', models: [], selected: {}, settings: {}, rows: {}, busy: false },
    orchestration: { mode: 'auto', presetId: 'auto', roles: { planner: null, executor: null, reviewer: null } },
    orchPresets: [],
    orchOpen: false,
    orchAttach: false,
    orchAttachTouched: false,
    orchSaving: false,
    orchQueued: false,
    orchQueuedImmediate: false,
    orchSaveTimer: null,
    orchFocus: '',
    orchNote: '',
    orchFallbackSig: '',
    orchFallbackList: [],
  };

  // ---------- JSON-RPC over postMessage ----------
  function rpcRequest(method, params, timeoutMs) {
    var ms = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 30000;
    return new Promise(function (resolve, reject) {
      var id = state.nextId++;
      var timer = setTimeout(function () {
        if (state.pending[id]) {
          delete state.pending[id];
          reject(new Error('timeout (' + Math.round(ms / 1000) + 's): ' + method));
        }
      }, ms);
      state.pending[id] = {
        resolve: function (v) { clearTimeout(timer); resolve(v); },
        reject: function (e) { clearTimeout(timer); reject(e); },
      };
      window.parent.postMessage({ jsonrpc: '2.0', id: id, method: method, params: params || {} }, '*');
    });
  }
  function rpcNotify(method, params) {
    window.parent.postMessage({ jsonrpc: '2.0', method: method, params: params || {} }, '*');
  }
  function callServerTool(name, args, timeoutMs) {
    return rpcRequest('tools/call', { name: name, arguments: args || {} }, timeoutMs).then(unwrapResult);
  }
  function unwrapResult(res) {
    if (!res) return null;
    if (res.structuredContent) return res.structuredContent;
    if (res.content && res.content[0] && res.content[0].text) {
      try { return JSON.parse(res.content[0].text); } catch (e) { return { text: res.content[0].text }; }
    }
    return res;
  }

  window.addEventListener('message', function (event) {
    var msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    if (msg.id !== undefined && state.pending[msg.id]) {
      var p = state.pending[msg.id];
      delete state.pending[msg.id];
      if (msg.error) p.reject(new Error(msg.error.message || 'rpc error'));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'ui/notifications/tool-input' && msg.params && msg.params.arguments) {
      services.call('applyPrefill', msg.params.arguments);
    } else if (msg.method === 'ui/notifications/tool-result' && msg.params) {
      services.call('applyToolResult', msg.params);
    } else if (msg.method === 'ui/notifications/host-context-changed' && msg.params) {
      applyHostContext(msg.params);
    }
  });

  function applyHostContext(ctx) {
    if (!ctx) return;
    if (ctx.theme === 'dark' || ctx.theme === 'light') {
      document.documentElement.setAttribute('data-theme', ctx.theme);
    }
    var vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === 'object') {
      Object.keys(vars).forEach(function (k) {
        if (k.indexOf('--') === 0 && typeof vars[k] === 'string') {
          document.documentElement.style.setProperty(k, vars[k]);
        }
      });
    }
  }

  function applyHostCapabilities(caps) {
    state.hostCapabilities = caps || {};
    var canMsg = !!(state.hostCapabilities && state.hostCapabilities.message);
    $('sendBtn').disabled = !canMsg || state.running;
    $('newConvWrap').style.display = canMsg ? 'inline-flex' : 'none';
    $('surfaceHint').textContent = canMsg
      ? ''
      : '当前为全局视图（无关联对话），不可直接发送到对话；可点「在面板直接执行」，或从对话侧边栏打开。';
  }

  // ---------- format & UI helpers ----------
  function esc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c];
    });
  }
  function fmt(n) {
    if (n === null || n === undefined || isNaN(Number(n))) return '—';
    var v = Number(n);
    var r = Math.round(v * 100) / 100;
    return r.toFixed(r % 1 === 0 ? 0 : (Math.round(r * 10) === r * 10 ? 1 : 2)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  function fmtTok(n) {
    if (!n) return '—';
    if (n >= 1000000) return (n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1) + 'M';
    if (n >= 1000) return Math.round(n / 1000) + 'k';
    return String(n);
  }
  function fmtDate(ms) {
    if (!ms) return '';
    var d = new Date(ms);
    if (isNaN(d.getTime())) return '';
    return (d.getMonth() + 1) + '月' + d.getDate() + '日';
  }
  function fmtDur(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '—';
    var s = Math.round(ms / 1000);
    if (s < 60) return s + 's';
    var m = Math.floor(s / 60);
    var rem = s % 60;
    return m + 'm' + (rem < 10 ? '0' : '') + rem + 's';
  }
  function fmtClock(ms) {
    var s = Math.max(0, Math.floor((ms || 0) / 1000));
    var m = Math.floor(s / 60);
    var sec = s % 60;
    return (m < 10 ? '0' : '') + m + ':' + (sec < 10 ? '0' : '') + sec;
  }
  function showToast(msg, kind) {
    var el = $('toast');
    el.textContent = msg;
    el.className = 'toast' + (kind ? ' toast--' + kind : '');
    el.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () { el.hidden = true; }, 2600);
  }
  function setStatus(text, kind) {
    var el = $('status');
    el.textContent = text || '';
    el.className = 'status-line' + (kind === 'ok' ? ' is-ok' : (kind === 'err' ? ' is-err' : ''));
  }
  function setConn(kind, text) {
    $('connDot').className = 'dot' + (kind ? ' dot--' + kind : '');
    $('connText').textContent = text;
  }

  // ---------- persistence ----------
  function overrideKey(route, model) { return (route || '') + '::' + (model || ''); }
  function scheduleSavePrefs() {
    if (!state.connected) return;
    if (state.saveTimer) clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(function () {
      var route = state.selectedRoute;
      var model = $('model').value;
      var overrides = Object.assign({}, (state.prefs && state.prefs.modelOverrides) || {});
      if (route && model) {
        overrides[overrideKey(route, model)] = {
          contextWindow: typeof state.selectedCtx === 'number' ? state.selectedCtx : null,
          thinkingEffort: state.selectedEffort || '',
        };
      }
      var prefs = {
        workDir: $('workDir').value.trim(),
        route: route,
        model: model,
        timeout: Math.max(1, Math.min(120, Number($('timeout').value) || 10)),
        modelOverrides: overrides,
        autoCheckinEnabled: state.prefs.autoCheckinEnabled !== false,
        orchAttach: !!state.orchAttach,
        orchAttachTouched: !!state.orchAttachTouched,
      };
      state.prefs = prefs;
      callServerTool('neon_dsh_state', { action: 'savePrefs', prefs: prefs }, 10000).catch(function () {});
    }, 500);
  }

  function applySavedState(saved) {
    if (!saved) return;
    if (saved.prefs && typeof saved.prefs === 'object') {
      state.prefs = saved.prefs;
      services.call('updateCheckinControls');
      if (saved.prefs.workDir && !$('workDir').value && !state.prefill.workDir) $('workDir').value = saved.prefs.workDir;
      if (saved.prefs.timeout && $('timeout').value === '10') $('timeout').value = String(saved.prefs.timeout);
      if (typeof saved.prefs.orchAttach === 'boolean') {
        state.orchAttach = saved.prefs.orchAttach;
        state.orchAttachTouched = typeof saved.prefs.orchAttachTouched === 'boolean'
          ? saved.prefs.orchAttachTouched : true;
      }
    }
    if (Array.isArray(saved.history)) {
      state.history = saved.history;
      services.call('renderHistory');
    }
    if (saved.usageStats) state.usageStats = saved.usageStats;
    if (!state.orchSaving && !state.orchSaveTimer) {
      var orchSaved = services.call('extractOrchPayload', saved);
      if (orchSaved) services.call('applyOrchPayload', orchSaved);
    }
    services.call('renderUsageTable');
    services.call('renderOrchestration');
    services.call('renderQuotaViz');
    services.call('renderUsageViz');
  }

  async function loadSavedState() {
    try {
      var sc = await callServerTool('neon_dsh_state', { action: 'get' }, 10000);
      if (sc) applySavedState(sc);
    } catch (e) {}
    services.call('renderOrchestration');
  }

  return {
    PROTOCOL_VERSIONS: PROTOCOL_VERSIONS,
    $: $,
    state: state,
    services: services,
    rpcRequest: rpcRequest,
    rpcNotify: rpcNotify,
    callServerTool: callServerTool,
    unwrapResult: unwrapResult,
    applyHostContext: applyHostContext,
    applyHostCapabilities: applyHostCapabilities,
    esc: esc,
    fmt: fmt,
    fmtTok: fmtTok,
    fmtDate: fmtDate,
    fmtDur: fmtDur,
    fmtClock: fmtClock,
    showToast: showToast,
    setStatus: setStatus,
    setConn: setConn,
    overrideKey: overrideKey,
    scheduleSavePrefs: scheduleSavePrefs,
    applySavedState: applySavedState,
    loadSavedState: loadSavedState,
  };
});
