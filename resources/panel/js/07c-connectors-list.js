// Module: connectors-list — connector list rendering, connector check/update actions, and the
// three-role orchestration UI rendering (pills + per-role selectors).
//
// Split out of 07-connectors-orchestration.js so the orchestration core stays well under the
// panel's 900-line red line. This module owns everything visual: the connector list and its
// error/retry box, plus the orchestration preset pills and role cards. It depends on
// `state-bridge`, `dispatch`, `manage-tools` and `connectors-orchestration`, consuming only
// their explicitly exported APIs (no undeclared globals).
PanelModules.define('connectors-list', ['state-bridge', 'dispatch', 'manage-tools', 'connectors-orchestration'], function (ctx) {
  'use strict';
  var sb = ctx['state-bridge'];
  var $ = sb.$;
  var state = sb.state;
  var services = sb.services;
  var esc = sb.esc;
  var fmtTok = sb.fmtTok;
  var showToast = sb.showToast;
  var dispatch = ctx['dispatch'];
  var routeById = dispatch.routeById;
  var enabledModels = dispatch.enabledModels;
  var modelById = dispatch.modelById;
  var renderRoutePills = dispatch.renderRoutePills;
  var updatePreview = dispatch.updatePreview;
  var tools = ctx['manage-tools'];
  var callConnectorsTool = tools.callConnectorsTool;
  var orch = ctx['connectors-orchestration'];
  var orchRoleDef = orch.orchRoleDef;
  var ensureOrchRoles = orch.ensureOrchRoles;

  // ---------- Tab: Connectors ----------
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
        showToast(sc.updates ? ('发现 ' + sc.updates + ' 个更新') : '连接器检查完成', 'ok');
      } else {
        renderConnectorsError((sc && (sc.error || sc.text)) || '未返回结果');
      }
    } catch (err) {
      renderConnectorsError(err && err.message ? err.message : String(err));
    } finally {
      $('checkConnBtn').disabled = false;
    }
  }

  async function updateConnectors(packages) {
    var list = Array.isArray(packages) ? packages : null;
    $('updateAllConnBtn').disabled = true;
    showToast(list ? '正在更新所选连接器…' : '正在更新全部连接器…');
    try {
      var sc = await callConnectorsTool({ action: 'update', packages: list || undefined });
      if (sc && sc.ok) {
        if (sc.status) renderConnectors(sc.status);
        showToast(sc.updated && sc.updated.length ? ('已更新：' + sc.updated.join(', ')) : '已是最新', 'ok');
      } else {
        showToast('更新失败：' + ((sc && (sc.error || sc.text)) || '未知错误'), 'err');
      }
    } catch (err) {
      showToast('更新失败：' + ((err && err.message) || String(err)), 'err');
    } finally {
      $('updateAllConnBtn').disabled = false;
    }
  }

  // ---------- Orchestration UI (pills + per-role selectors) ----------
  var ORCH_ROLE_KEYS = ['planner', 'executor', 'reviewer'];
  var ORCH_AUTO_ID = 'auto';
  var ORCH_CARET_SVG = '<svg class="select-caret" viewBox="0 0 12 12" aria-hidden="true">' + '<path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function orchRoleSpecified(r) { return !!(r && !r.auto && r.route && r.model); }

  function buildOrchPill(p, on) {
    var b = document.createElement('button'); b.type = 'button'; b.className = 'orch-pill';
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.title = p.desc || p.name;
    b.innerHTML = '<span class="orch-pill-name">' + esc(p.name) + '</span>';
    b.addEventListener('click', function () { orch.applyOrchPreset(p.id); });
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
    hd.querySelector('.orch-role-apply').addEventListener('click', function () { orch.applyOrchRoleToDispatch(key); });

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
      b.addEventListener('click', function () { orch.setOrchRoleMode(key, item[0] === 'auto'); });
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
      orch.afterOrchRoleChange(key, key + ':route');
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
        orch.afterOrchRoleChange(key, key + ':model');
      }));

      var cur = modelById(role.route, role.model);
      var effs = (cur && Array.isArray(cur.supportedEfforts)) ? cur.supportedEfforts : [];
      var effOpts = [{ value: '', label: '默认' }].concat(effs.map(function (e) { return { value: e, label: e }; }));
      fields.appendChild(buildOrchSelect('思考强度', effOpts, role.thinkingEffort, def.label + ' 思考强度', key + ':effort', function (v) {
        var target = ensureOrchRoles().roles[key];
        target.thinkingEffort = v;
        orch.afterOrchRoleChange(key, key + ':effort');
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
          orch.afterOrchRoleChange(key, key + ':ctx');
        }));
    }

    card.appendChild(fields);

    var hint = document.createElement('p');
    hint.className = 'hint orch-role-hint';
    hint.textContent = specified ? orch.orchRoleSummary(role) : '由大模型自主选择该角色使用的模型。';
    card.appendChild(hint);
    return card;
  }

  function renderOrchestration() {
    if (!$('orchCard')) return;
    orch.sanitizeOrchestration();
    var mode = orch.orchMode();
    var presets = orch.availableOrchPresets();

    var pills = $('orchPresets');
    pills.innerHTML = '';
    var activeDesc = mode === 'custom' ? '自定义：三个角色使用下方各自指定的通道 / 模型 / 参数。' : '';
    pills.appendChild(buildOrchPill({ id: ORCH_AUTO_ID, name: '大模型自主架构 (Auto)', desc: '不固定绑定模型：由对话中的大模型按任务类型与实时额度，自主指派规划 / 执行 / 审核三个阶段。' }, mode === 'auto'));
    if (mode === 'auto') activeDesc = '不固定绑定模型：由对话中的大模型按任务类型与实时额度，自主指派规划 / 执行 / 审核三个阶段。';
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
    return orch.orchMode() !== 'auto';
  }

  function orchestrationPromptLines() {
    var o = ensureOrchRoles();
    var mode = orch.orchMode();
    var lines = ['[角色编排设定]'];
    if (mode === 'preset') {
      var p = orch.orchPresetById(o.presetId);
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

  services.register('renderOrchestration', renderOrchestration)
    .register('effectiveOrchAttach', effectiveOrchAttach)
    .register('orchestrationPromptLines', orchestrationPromptLines);

  return {
    renderConnectors: renderConnectors,
    renderConnectorsError: renderConnectorsError,
    checkConnectors: checkConnectors,
    updateConnectors: updateConnectors,
    renderOrchRole: renderOrchRole,
    renderOrchestration: renderOrchestration,
    effectiveOrchAttach: effectiveOrchAttach,
    orchestrationPromptLines: orchestrationPromptLines,
  };
});
