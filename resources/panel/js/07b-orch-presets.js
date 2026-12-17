// Module: orch-presets — 编排预设的用户级管理：另存为新预设 / 更新当前预设 / 删除或恢复默认。
//
// 07-connectors-orchestration.js 负责胶囊渲染与既有的三角色保存流程（已接近 900 行红线，
// 本模块不再往里加代码），这里只追加「预设级 CRUD」：
//   - 另存为新预设  → multimodel_orchestration { action: 'save_preset', presetName, presetDesc, … }
//   - 更新当前预设  → 同上，额外带 presetId（覆盖最近选中的预设）
//   - 删除 / 恢复默认 → multimodel_orchestration { action: 'delete_preset', presetId }
// 服务端返回的 orchestrationPresets + orchestration 统一交给 applyOrchPayload() + renderOrchestration()。
PanelModules.define('orch-presets', ['state-bridge', 'connectors-orchestration'], function (ctx) {
  'use strict';
  var sb = ctx['state-bridge'];
  var orch = ctx['connectors-orchestration'];
  var $ = sb.$;
  var state = sb.state;
  var callServerTool = sb.callServerTool;
  var showToast = sb.showToast;
  var applyOrchPayload = orch.applyOrchPayload;
  var renderOrchestration = orch.renderOrchestration;
  var orchMode = orch.orchMode;
  var ensureOrchRoles = orch.ensureOrchRoles;

  var ORCH_AUTO_ID = 'auto';
  var ROLE_KEYS = ['planner', 'executor', 'reviewer'];
  var TOOL = 'multimodel_orchestration';
  var TIMEOUT_MS = 15000;

  // 07 的 normOrchPreset() 只保留 id/name/badge/desc/mode/roles，会把服务端的
  // custom / overridesBuiltin 标记丢掉，所以这里单独缓存一份原始标记用于按钮显隐。
  var rawFlags = Object.create(null);
  var rawSynced = false;
  var rawSyncing = false;
  var rawAttempts = 0;
  var RAW_MAX_ATTEMPTS = 2;
  var busy = false;
  var confirmResetId = '';
  var confirmTimer = null;
  var refreshQueued = false;

  // ---------- 原始预设标记 ----------
  function rememberRaw(list) {
    if (!Array.isArray(list)) return false;
    var next = Object.create(null);
    list.forEach(function (raw) {
      if (!raw || typeof raw !== 'object') return;
      var id = String(raw.id === null || raw.id === undefined ? '' : raw.id).trim();
      if (!id) return;
      next[id] = {
        custom: raw.custom === true || raw.isCustom === true || raw.userDefined === true ||
          raw.builtin === false || raw.builtIn === false,
        overridesBuiltin: raw.overridesBuiltin === true,
        name: typeof raw.name === 'string' ? raw.name : '',
        desc: typeof raw.description === 'string' ? raw.description : (typeof raw.desc === 'string' ? raw.desc : ''),
      };
    });
    rawFlags = next;
    rawSynced = true;
    return true;
  }

  function rawFlag(id) {
    return (id && rawFlags[id]) ? rawFlags[id] : null;
  }

  // ---------- 预设列表（与 07 的 availableOrchPresets() 保持同一顺序） ----------
  function presetList() {
    var list = (state.orchPresets || []).filter(function (p) { return p && p.id && p.id !== ORCH_AUTO_ID; });
    if (list.length) return list;
    return (state.orchFallbackList || []).filter(function (p) { return p && p.id && p.id !== ORCH_AUTO_ID; });
  }
  function presetById(id) {
    if (!id || id === ORCH_AUTO_ID) return null;
    var list = presetList();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i];
    }
    return null;
  }

  // 当前生效的预设 id（改动三角色后会变成 custom，此时回落到最近选中的 lastPresetId）。
  function activePresetId() {
    var o = state.orchestration || {};
    if (orchMode() !== 'preset') return '';
    var id = typeof o.presetId === 'string' ? o.presetId : '';
    return (id && id !== ORCH_AUTO_ID && presetById(id)) ? id : '';
  }
  function trackedPresetId() {
    var id = activePresetId();
    if (id) { state.orchLastPresetId = id; return id; }
    var last = typeof state.orchLastPresetId === 'string' ? state.orchLastPresetId : '';
    return presetById(last) ? last : '';
  }

  // ---------- 三角色参数 ----------
  function roleSpecified(r) { return !!(r && !r.auto && r.route && r.model); }
  function roleArg(r) {
    if (!roleSpecified(r)) return null;
    var out = { route: r.route, model: r.model };
    if (r.thinkingEffort) out.thinkingEffort = r.thinkingEffort;
    if (typeof r.contextWindow === 'number' && r.contextWindow > 0) out.contextWindow = r.contextWindow;
    return out;
  }
  function roleArgs() {
    var roles = (ensureOrchRoles().roles) || {};
    var args = {};
    var any = false;
    ROLE_KEYS.forEach(function (k) {
      args[k] = roleArg(roles[k]);
      if (args[k]) any = true;
    });
    return { args: args, any: any };
  }

  // ---------- 服务端交互 ----------
  function toolFailed(sc) {
    if (!sc || typeof sc !== 'object') return true;
    if (sc.ok === false) return true;
    if (typeof sc.error === 'string' && sc.error) return true;
    return false;
  }
  function toolErrorText(sc) {
    if (!sc) return '宿主未返回结果';
    return String(sc.error || sc.text || '未知错误');
  }
  function setBarStatus(text) {
    var el = $('orchPresetStatus');
    if (el) el.textContent = text || '';
  }

  // 统一刷新：记录原始标记 → 交给 07 的 applyOrchPayload / renderOrchestration → 刷新按钮区。
  function applyResult(sc) {
    if (Array.isArray(sc.orchestrationPresets)) rememberRaw(sc.orchestrationPresets);
    var payload = {};
    if (sc.orchestration && typeof sc.orchestration === 'object') payload.orchestration = sc.orchestration;
    if (Array.isArray(sc.orchestrationPresets)) payload.orchestrationPresets = sc.orchestrationPresets;
    if (payload.orchestration || payload.orchestrationPresets) applyOrchPayload(payload);
    renderOrchestration();
    refreshBar();
  }

  async function callPresetTool(args, okText) {
    if (busy) return;
    busy = true;
    setBarStatus('正在提交…');
    refreshBar();
    try {
      var sc = await callServerTool(TOOL, args, TIMEOUT_MS);
      if (toolFailed(sc)) throw new Error(toolErrorText(sc));
      var savedId = '';
      if (sc.preset && typeof sc.preset === 'object' && sc.preset.id) savedId = String(sc.preset.id);
      else if (typeof sc.presetId === 'string' && sc.presetId) savedId = sc.presetId;
      else if (sc.orchestration && typeof sc.orchestration.presetId === 'string') savedId = sc.orchestration.presetId;
      if (savedId && savedId !== ORCH_AUTO_ID) state.orchLastPresetId = savedId;
      applyResult(sc);
      closeForm();
      setBarStatus(okText);
      showToast(okText, 'ok');
    } catch (err) {
      var msg = (err && err.message) || String(err);
      setBarStatus('操作失败：' + msg);
      showToast('操作失败：' + msg, 'err');
    } finally {
      busy = false;
      refreshBar();
    }
  }

  function savePreset(extra, okText) {
    var roles = roleArgs();
    if (!roles.any) { showToast('请先至少为一个角色指定通道 / 模型', 'warn'); return; }
    var args = { action: 'save_preset', applyPreset: true };
    ROLE_KEYS.forEach(function (k) { args[k] = roles.args[k]; });
    Object.keys(extra || {}).forEach(function (k) { args[k] = extra[k]; });
    callPresetTool(args, okText);
  }

  function updateCurrentPreset() {
    var id = trackedPresetId();
    var preset = presetById(id);
    if (!preset) { showToast('当前没有选中的预设，可先「另存为新预设」', 'warn'); return; }
    var flags = rawFlag(id) || {};
    savePreset(
      { presetId: id, presetName: preset.name || id, presetDesc: flags.desc || preset.desc || '' },
      '已更新预设「' + (preset.name || id) + '」'
    );
  }

  function deletePreset(id) {
    if (busy || !id) return;
    var preset = presetById(id);
    var flags = rawFlag(id) || {};
    var restore = !flags.custom && flags.overridesBuiltin;
    busy = true;
    setBarStatus(restore ? '正在恢复默认…' : '正在删除预设…');
    refreshBar();
    (async function () {
      try {
        var sc = await callServerTool(TOOL, { action: 'delete_preset', presetId: id }, TIMEOUT_MS);
        if (toolFailed(sc)) throw new Error(toolErrorText(sc));
        if (state.orchLastPresetId === id) state.orchLastPresetId = '';
        if (!sc.orchestration && !Array.isArray(sc.orchestrationPresets)) {
          // 宿主只回了 ok：回落到 07 的 loadOrchestration() 重新拉一遍。
          try { await orch.loadOrchestration(); } catch (e) {}
          rawSynced = false;
          rawAttempts = 0;
        }
        applyResult(sc);
        var okText = restore
          ? '已恢复「' + ((preset && preset.name) || id) + '」的默认设定'
          : '已删除预设「' + ((preset && preset.name) || id) + '」';
        setBarStatus(okText);
        showToast(okText, 'ok');
      } catch (err) {
        var msg = (err && err.message) || String(err);
        setBarStatus('操作失败：' + msg);
        showToast('操作失败：' + msg, 'err');
      } finally {
        busy = false;
        refreshBar();
      }
    })();
  }

  // 07 会在多条路径上刷新胶囊（applyToolResult / loadOrchestration / applySavedState），
  // 这些路径拿到的原始标记会被 normOrchPreset 丢掉，所以这里按需补一次原始预设拉取。
  async function syncRawPresets() {
    if (rawSyncing || busy) return;
    if (rawAttempts >= RAW_MAX_ATTEMPTS) return;
    if (!state.connected) return;   // 握手完成前不要抢发 tools/call
    rawAttempts += 1;
    rawSyncing = true;
    try {
      var sc = await callServerTool(TOOL, { action: 'get' }, TIMEOUT_MS);
      if (sc && Array.isArray(sc.orchestrationPresets) && rememberRaw(sc.orchestrationPresets)) refreshBar();
    } catch (e) {
      // 宿主未实现 / 未连接时静默降级：按钮区只按已知标记显示。
    } finally {
      rawSyncing = false;
    }
  }

  // ---------- 按钮区 ----------
  function formEl() { return $('orchPresetForm'); }
  function formOpen() { var f = formEl(); return !!(f && !f.hidden); }

  function refreshBar() {
    var bar = $('orchPresetBar');
    if (!bar) return;
    var saveBtn = $('orchPresetSaveBtn');
    var newBtn = $('orchPresetNewBtn');
    var resetBtn = $('orchPresetResetBtn');
    if (!saveBtn || !newBtn || !resetBtn) return;

    var id = trackedPresetId();
    var preset = presetById(id);
    var flags = rawFlag(id) || {};
    var anyRole = roleArgs().any;

    saveBtn.hidden = !preset;
    saveBtn.disabled = busy || !anyRole;
    if (preset) {
      saveBtn.textContent = '更新当前预设';
      saveBtn.title = '用当前三角色覆盖预设「' + (preset.name || id) + '」';
    }

    newBtn.disabled = busy;
    newBtn.setAttribute('aria-expanded', formOpen() ? 'true' : 'false');

    var isCustom = !!flags.custom;
    var overrides = !!flags.overridesBuiltin;
    var showReset = !!preset && (isCustom || overrides);
    resetBtn.hidden = !showReset;
    if (showReset) {
      var label = isCustom ? '删除预设' : '恢复默认';
      var confirming = confirmResetId === id;
      resetBtn.textContent = confirming ? ('确认' + label) : label;
      resetBtn.title = isCustom
        ? '删除自定义预设「' + (preset.name || id) + '」'
        : '把内置预设「' + (preset.name || id) + '」恢复为默认三角色';
      resetBtn.classList.toggle('is-confirming', confirming);
      resetBtn.classList.toggle('btn--danger', isCustom);
      resetBtn.disabled = busy;
    }

    var hint = $('orchPresetBarHint');
    if (hint) {
      if (preset) {
        hint.textContent = anyRole
          ? ('当前预设：' + (preset.name || id) + '。可更新它，或另存为新预设。')
          : ('当前预设：' + (preset.name || id) + '。三个角色均为「自动」时无法保存。');
      } else {
        hint.textContent = anyRole
          ? '自定义三角色：可另存为新预设。'
          : '先在下方为至少一个角色指定通道 / 模型，再另存为新预设。';
      }
    }
    if (!rawSynced && !rawSyncing && !busy) syncRawPresets();
  }

  function scheduleRefresh() {
    if (refreshQueued) return;
    refreshQueued = true;
    setTimeout(function () { refreshQueued = false; refreshBar(); }, 0);
  }

  // ---------- 内联新建表单 ----------
  function openForm() {
    var form = formEl();
    if (!form) return;
    if (!roleArgs().any) { showToast('请先至少为一个角色指定通道 / 模型', 'warn'); return; }
    form.hidden = false;
    var preset = presetById(trackedPresetId());
    var nameInput = $('orchPresetNameInput');
    if (nameInput) {
      var suggested = preset ? ('我的' + (preset.name || '')) : '我的编排预设';
      nameInput.value = suggested.slice(0, 40);
      nameInput.setAttribute('aria-invalid', 'false');
      try { nameInput.focus(); nameInput.select(); } catch (e) {}
    }
    var descInput = $('orchPresetDescInput');
    if (descInput) descInput.value = '';
    refreshBar();
  }

  function closeForm() {
    var form = formEl();
    if (form) form.hidden = true;
    refreshBar();
  }

  function submitForm() {
    var nameInput = $('orchPresetNameInput');
    var name = nameInput ? String(nameInput.value || '').trim() : '';
    if (!name) {
      if (nameInput) { nameInput.setAttribute('aria-invalid', 'true'); try { nameInput.focus(); } catch (e) {} }
      showToast('请填写预设名', 'warn');
      return;
    }
    if (nameInput) nameInput.setAttribute('aria-invalid', 'false');
    var descInput = $('orchPresetDescInput');
    var desc = descInput ? String(descInput.value || '').trim() : '';
    savePreset({ presetName: name, presetDesc: desc }, '已另存为新预设「' + name + '」');
  }

  function onResetClick() {
    var id = trackedPresetId();
    if (!id || busy) return;
    if (confirmResetId !== id) {
      confirmResetId = id;
      if (confirmTimer) clearTimeout(confirmTimer);
      confirmTimer = setTimeout(function () { confirmResetId = ''; refreshBar(); }, 4000);
      refreshBar();
      return;
    }
    confirmResetId = '';
    if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
    deletePreset(id);
  }

  // ---------- 挂载 ----------
  function bindPillTracking() {
    var pills = $('orchPresets');
    if (!pills) return;
    // 捕获阶段先于 07 的胶囊自身监听器，记录「最近选中的预设」——改动三角色后 presetId 会被清空。
    pills.addEventListener('click', function (event) {
      var target = event.target && event.target.closest ? event.target.closest('.orch-pill') : null;
      if (!target) return;
      var all = pills.querySelectorAll('.orch-pill');
      var idx = Array.prototype.indexOf.call(all, target);
      var list = presetList();
      state.orchLastPresetId = idx > 0 ? ((list[idx - 1] && list[idx - 1].id) || '') : '';
      confirmResetId = '';
      scheduleRefresh();
    }, true);
  }

  function observePills() {
    var pills = $('orchPresets');
    if (!pills || !window.MutationObserver) return;
    new MutationObserver(scheduleRefresh).observe(pills, { childList: true });
  }

  function observeToolResults() {
    // 宿主推送的 tool-result 里带原始 orchestrationPresets（含 custom / overridesBuiltin）。
    window.addEventListener('message', function (event) {
      var msg = event.data;
      if (!msg || typeof msg !== 'object' || msg.method !== 'ui/notifications/tool-result' || !msg.params) return;
      var params = msg.params;
      var sc = params.structuredContent || null;
      if (!sc && params.content && params.content[0] && typeof params.content[0].text === 'string') {
        try { sc = JSON.parse(params.content[0].text); } catch (e) { sc = null; }
      }
      if (!sc) sc = params;
      if (sc && Array.isArray(sc.orchestrationPresets) && rememberRaw(sc.orchestrationPresets)) scheduleRefresh();
    });
  }

  function initOrchPresets() {
    if (!$('orchPresetBar')) return;
    var newBtn = $('orchPresetNewBtn');
    var saveBtn = $('orchPresetSaveBtn');
    var resetBtn = $('orchPresetResetBtn');
    var confirmBtn = $('orchPresetConfirmBtn');
    var cancelBtn = $('orchPresetCancelBtn');
    if (newBtn) newBtn.addEventListener('click', function () { if (formOpen()) { closeForm(); } else { openForm(); } });
    if (saveBtn) saveBtn.addEventListener('click', updateCurrentPreset);
    if (resetBtn) resetBtn.addEventListener('click', onResetClick);
    if (confirmBtn) confirmBtn.addEventListener('click', submitForm);
    if (cancelBtn) cancelBtn.addEventListener('click', closeForm);
    ['orchPresetNameInput', 'orchPresetDescInput'].forEach(function (id) {
      var input = $(id);
      if (!input) return;
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); submitForm(); }
        else if (e.key === 'Escape') { e.preventDefault(); closeForm(); }
      });
      input.addEventListener('input', function () { input.setAttribute('aria-invalid', 'false'); });
    });
    bindPillTracking();
    observePills();
    observeToolResults();
    refreshBar();
  }

  return {
    initOrchPresets: initOrchPresets,
    refreshOrchPresetBar: refreshBar,
    savePreset: savePreset,
    updateCurrentPreset: updateCurrentPreset,
    deletePreset: deletePreset,
    syncRawPresets: syncRawPresets,
    rememberRawPresets: rememberRaw,
  };
});
