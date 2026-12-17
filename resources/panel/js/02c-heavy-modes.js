// Module: heavy-modes — 渐进式披露的重型编排模式（赛马 Race / 审校闭环 / 多模块 DAG）。
//
// 默认 single（日常单兵）：#heavyModePanel 保持 hidden，dispatch 的派单与 #dispatch-guards-box
// 流程原样不动。切到重型模式才展开对应配置，并生成结构化派单指令（multimodel_parallel
// mode:'race' / multimodel_pipeline reviewBy / dependsOn / contractFile），可一键写入 #task
// 或复制到剪贴板。状态轻量保存在内存 + localStorage，不写入服务端 prefs，不破坏原有状态桥。
PanelModules.define('heavy-modes', ['state-bridge', 'dispatch'], function (ctx) {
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
  var readDispatchGuards = dispatch.readDispatchGuards;

  var STORE_KEY = 'mm.panel.heavy.v1';
  var HEAD = '──── 重型派单指令 ────';
  var MODES = ['single', 'race', 'review', 'dag'];
  var MODE_LABEL = { single: '日常单兵', race: '赛马 Race', review: '审校闭环', dag: '多模块 DAG' };
  var MODE_TOOL = { race: 'multimodel_parallel', review: 'multimodel_pipeline', dag: 'multimodel_pipeline' };
  var MODE_DESC = {
    single: '日常单兵：沿用上方派单流程，直接「派单到对话」或「在面板直接执行」。',
    race: '同一任务并发给 2–3 路候选，先通过宿主自检（verifyCmd）的一路胜出，其余取消；强制 worktree 隔离。',
    review: '执行者通过自检后由异构评审者审 diff，REJECT 自动带同一 sessionId 返工重验。',
    dag: '把任务拆成多阶段 DAG：依赖就绪即并发波次，共享一份只读契约。',
  };
  var LANES = 3;
  var LANE_NAMES = ['A', 'B', 'C'];
  var OFFICIAL = { apikey: true, account: true };
  var TOPO = {
    fanout: [['Plan'], ['API ∥ UI', 'par'], ['Verify']],
    cleanup: [['实现'], ['验收'], ['失败清理', 'fail']],
  };
  var CARET = '<svg class="select-caret" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  // ---------- state ----------
  function defaults() {
    return {
      mode: 'single',
      race: { lanes: [{ route: '', model: '' }, { route: '', model: '' }, { route: '', model: '' }], allowPaid: false },
      review: { route: '', model: '', effort: '', maxRounds: 2 },
      dag: { preset: 'fanout', contractFile: '' },
    };
  }
  function sanitize(raw) {
    var d = defaults();
    if (!raw || typeof raw !== 'object') return d;
    if (MODES.indexOf(raw.mode) >= 0) d.mode = raw.mode;
    var race = (raw.race && typeof raw.race === 'object') ? raw.race : {};
    d.race.allowPaid = race.allowPaid === true;
    if (Array.isArray(race.lanes)) {
      for (var i = 0; i < LANES; i++) {
        var ln = race.lanes[i];
        if (ln && typeof ln === 'object') {
          d.race.lanes[i].route = typeof ln.route === 'string' ? ln.route : '';
          d.race.lanes[i].model = typeof ln.model === 'string' ? ln.model : '';
        }
      }
    }
    var rv = (raw.review && typeof raw.review === 'object') ? raw.review : {};
    d.review.route = typeof rv.route === 'string' ? rv.route : '';
    d.review.model = typeof rv.model === 'string' ? rv.model : '';
    d.review.effort = typeof rv.effort === 'string' ? rv.effort : '';
    var rounds = Number(rv.maxRounds);
    d.review.maxRounds = isFinite(rounds) ? Math.max(1, Math.min(3, Math.round(rounds))) : 2;
    var dag = (raw.dag && typeof raw.dag === 'object') ? raw.dag : {};
    d.dag.preset = dag.preset === 'cleanup' ? 'cleanup' : 'fanout';
    d.dag.contractFile = typeof dag.contractFile === 'string' ? dag.contractFile : '';
    return d;
  }
  function loadStore() {
    try {
      var raw = window.localStorage.getItem(STORE_KEY);
      if (raw) state.heavy = sanitize(JSON.parse(raw));
    } catch (e) { /* 沙箱 iframe 可能禁用 localStorage：退回内存态 */ }
  }
  function saveStore() {
    try { window.localStorage.setItem(STORE_KEY, JSON.stringify(state.heavy)); } catch (e) { /* 忽略 */ }
  }
  if (!state.heavy) state.heavy = defaults();
  loadStore();

  // ---------- small readers ----------
  function routes() { return Array.isArray(state.routes) ? state.routes : []; }
  function mainRoute() { return state.selectedRoute || ''; }
  function mainModel() { var el = $('model'); return el ? (el.value || '') : ''; }
  function workDirValue() { var el = $('workDir'); return el ? el.value.trim() : ''; }
  function taskValue() { var el = $('task'); return el ? el.value.trim() : ''; }
  function taskHasBlock() { var el = $('task'); return !!(el && (el.value || '').indexOf(HEAD) >= 0); }
  function activeLanes() {
    return state.heavy.race.lanes.filter(function (lane) { return !!(lane && lane.route); });
  }
  function verifyCmds() {
    var g = {};
    try { g = readDispatchGuards() || {}; } catch (e) { g = {}; }
    if (Array.isArray(g.verifyCmd)) return g.verifyCmd;
    return (typeof g.verifyCmd === 'string' && g.verifyCmd) ? [g.verifyCmd] : [];
  }
  function guardLine() {
    var g = {};
    try { g = readDispatchGuards() || {}; } catch (e) { g = {}; }
    var cmds = Array.isArray(g.verifyCmd) ? g.verifyCmd : (g.verifyCmd ? [g.verifyCmd] : []);
    var parts = [cmds.length ? ('宿主自检 ' + cmds.length + ' 条') : '宿主自检 未设置'];
    parts.push(typeof g.autoFixRounds === 'number' ? ('失败自动修复 ' + g.autoFixRounds + ' 轮') : '失败自动修复 未设置');
    parts.push(typeof g.maxToolCalls === 'number' ? ('工具预算 ' + g.maxToolCalls + ' 次') : '工具预算 不限');
    parts.push(typeof g.stallTimeoutMs === 'number'
      ? (g.stallTimeoutMs > 0 ? ('静默熔断 ' + Math.round(g.stallTimeoutMs / 1000) + 's') : '静默熔断 已禁用')
      : '静默熔断 默认 60s');
    return '护栏：' + parts.join('；');
  }

  // ---------- option builders ----------
  function fillSelect(sel, opts, value) {
    if (!sel) return;
    sel.innerHTML = '';
    opts.forEach(function (o) {
      var opt = document.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      sel.appendChild(opt);
    });
    if (opts.some(function (o) { return o.value === value; })) sel.value = value;
    else sel.value = opts.length ? opts[0].value : '';
  }
  function routeOptions(emptyLabel) {
    var out = emptyLabel ? [{ value: '', label: emptyLabel }] : [];
    routes().forEach(function (r) {
      var suffix = OFFICIAL[String(r.route).toLowerCase()] ? ' · 官方付费' : '';
      out.push({ value: r.route, label: (r.displayName || r.route) + '（' + enabledModels(r).length + '）' + suffix });
    });
    return out;
  }
  function modelOptions(routeId) {
    var ms = enabledModels(routeById(routeId));
    if (!ms.length) return [{ value: '', label: '（该通道无启用模型）' }];
    return ms.map(function (m) {
      var suffix = [];
      if (m.free) suffix.push('免费');
      else if (m.multiplier != null) suffix.push('x' + m.multiplier);
      if (m.contextWindow) suffix.push(fmtTok(m.contextWindow));
      return { value: m.id, label: m.id + (suffix.length ? '  [' + suffix.join(' · ') + ']' : '') };
    });
  }
  function effortOptions(routeId, modelId) {
    var m = modelById(routeId, modelId);
    var effs = (m && Array.isArray(m.supportedEfforts)) ? m.supportedEfforts : [];
    return [{ value: '', label: '默认' }].concat(effs.map(function (e) { return { value: e, label: e }; }));
  }
  function laneMetaHtml(routeId, modelId) {
    var m = modelById(routeId, modelId);
    var out = '';
    if (OFFICIAL[String(routeId).toLowerCase()]) out += '<span class="tag tag--warn">官方付费</span>';
    if (m) {
      if (m.free) out += '<span class="tag tag--ok">免费</span>';
      else if (m.multiplier != null) out += '<span class="tag ' + (m.multiplier > 1 ? 'tag--warn' : 'tag--mono') + '">倍率 x' + esc(m.multiplier) + '</span>';
      if (m.contextWindow) out += '<span class="tag tag--mono">' + esc(fmtTok(m.contextWindow)) + '</span>';
    }
    return out;
  }

  // ---------- race ----------
  function seedRace() {
    var lanes = state.heavy.race.lanes;
    if (lanes[0].route) return;
    var main = mainRoute();
    if (main) { lanes[0].route = main; lanes[0].model = mainModel(); }
    var alt = routes().filter(function (r) { return r.route !== main && enabledModels(r).length; })[0];
    if (!alt) return;
    var ms = enabledModels(alt);
    var pick = ms.filter(function (m) { return m.free; })[0] || ms[0];
    if (pick) { lanes[1].route = alt.route; lanes[1].model = pick.id; }
  }
  function raceBlocked() {
    if (state.heavy.race.allowPaid) return [];
    var out = [];
    state.heavy.race.lanes.forEach(function (lane, i) {
      if (!lane || !lane.route) return;
      var label = '候选 ' + LANE_NAMES[i];
      if (OFFICIAL[String(lane.route).toLowerCase()]) { out.push(label + ' 使用官方付费通道 ' + lane.route); return; }
      var m = modelById(lane.route, lane.model);
      if (m && typeof m.multiplier === 'number' && m.multiplier > 1) {
        out.push(label + ' 模型 ' + lane.model + ' 倍率 x' + m.multiplier + ' > 1');
      }
    });
    return out;
  }
  function renderRaceLanes() {
    var wrap = $('heavyRaceLanes');
    if (!wrap) return;
    var lanes = state.heavy.race.lanes;
    if (!wrap.children.length) {
      for (var i = 0; i < LANES; i++) {
        var row = document.createElement('div');
        row.className = 'hm-lane';
        row.innerHTML =
          '<span class="hm-lane-k">候选 ' + LANE_NAMES[i] + '</span>' +
          '<div class="select select--sm"><select id="heavyRaceRoute' + i + '" aria-label="候选 ' + LANE_NAMES[i] + ' 通道"></select>' + CARET + '</div>' +
          '<div class="select select--sm"><select id="heavyRaceModel' + i + '" aria-label="候选 ' + LANE_NAMES[i] + ' 模型"></select>' + CARET + '</div>' +
          '<span class="hm-lane-meta" id="heavyRaceMeta' + i + '"></span>';
        wrap.appendChild(row);
        bindLane(i);
      }
    }
    for (var j = 0; j < LANES; j++) {
      var lane = lanes[j] || (lanes[j] = { route: '', model: '' });
      fillSelect($('heavyRaceRoute' + j), routeOptions(j === 0 ? '' : '（不参与）'), lane.route);
      lane.route = $('heavyRaceRoute' + j) ? $('heavyRaceRoute' + j).value : '';
      fillSelect($('heavyRaceModel' + j), lane.route ? modelOptions(lane.route) : [{ value: '', label: '（未参与）' }], lane.model);
      lane.model = $('heavyRaceModel' + j) ? $('heavyRaceModel' + j).value : '';
      var meta = $('heavyRaceMeta' + j);
      if (meta) meta.innerHTML = lane.route ? laneMetaHtml(lane.route, lane.model) : '';
    }
  }
  function bindLane(i) {
    var routeSel = $('heavyRaceRoute' + i);
    var modelSel = $('heavyRaceModel' + i);
    if (routeSel) {
      routeSel.addEventListener('change', function () {
        var lane = state.heavy.race.lanes[i];
        lane.route = routeSel.value;
        var ms = enabledModels(routeById(lane.route));
        lane.model = ms.length ? ms[0].id : '';
        saveStore();
        render();
      });
    }
    if (modelSel) {
      modelSel.addEventListener('change', function () {
        state.heavy.race.lanes[i].model = modelSel.value;
        saveStore();
        render();
      });
    }
  }
  function renderJudge(el, missingText) {
    if (!el) return;
    var cmds = verifyCmds();
    el.innerHTML = '';
    var tag = document.createElement('span');
    var text = document.createElement('span');
    text.className = 'hint';
    if (cmds.length) {
      tag.className = 'tag tag--ok';
      tag.textContent = '客观裁判就绪';
      text.textContent = '宿主自检 ' + cmds.length + ' 条：' + cmds.join('；');
      el.appendChild(tag);
      el.appendChild(text);
      return;
    }
    tag.className = 'tag tag--warn';
    tag.textContent = '缺少客观裁判';
    text.className = 'hint hint--warn';
    text.textContent = missingText;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn--xs';
    btn.textContent = '去填写';
    btn.addEventListener('click', openGuards);
    el.appendChild(tag);
    el.appendChild(text);
    el.appendChild(btn);
  }
  function openGuards() {
    var box = $('dispatch-guards-box');
    if (box) box.open = true;
    var input = $('verify-cmd-input');
    if (input && input.focus) { try { input.focus(); } catch (e) { /* 忽略 */ } }
  }
  function renderRace() {
    renderRaceLanes();
    renderJudge($('heavyRaceJudge'), 'race 需要宿主自检命令（verifyCmd）判定哪一路先胜出；未填写时服务端会直接拒绝。');
    var paid = $('heavyAllowPaid');
    if (paid) paid.checked = !!state.heavy.race.allowPaid;
    var guard = $('heavyRaceGuard');
    if (!guard) return;
    var blocked = raceBlocked();
    var count = activeLanes().length;
    var parts = [];
    if (count < 2) parts.push('至少需要 2 路候选（当前 ' + count + ' 路）。');
    if (blocked.length) parts.push('服务端会拒绝：' + blocked.join('；') + '。可改用免费 / 低倍率通道，或勾选「允许付费通道参赛」。');
    guard.className = 'hint' + (blocked.length || count < 2 ? ' hint--warn' : '');
    guard.textContent = parts.length ? parts.join(' ') : '候选全部为免费 / 低倍率非官方通道，可直接开跑。';
  }

  // ---------- review ----------
  function seedReview() {
    var rv = state.heavy.review;
    if (rv.route) return;
    var main = mainRoute();
    var alt = routes().filter(function (r) { return r.route !== main && enabledModels(r).length; })[0] || routes()[0];
    if (!alt) return;
    var ms = enabledModels(alt);
    var pick = ms.filter(function (m) { return m.id !== mainModel(); })[0] || ms[0];
    rv.route = alt.route;
    rv.model = pick ? pick.id : '';
    rv.effort = '';
  }
  function reviewIsHomogeneous() {
    var rv = state.heavy.review;
    return !!(rv.route && rv.model && rv.route === mainRoute() && rv.model === mainModel());
  }
  function renderReview() {
    var rv = state.heavy.review;
    fillSelect($('heavyReviewRoute'), routeOptions('（选择评审通道）'), rv.route);
    rv.route = $('heavyReviewRoute') ? $('heavyReviewRoute').value : '';
    fillSelect($('heavyReviewModel'), rv.route ? modelOptions(rv.route) : [{ value: '', label: '先选择评审通道' }], rv.model);
    rv.model = $('heavyReviewModel') ? $('heavyReviewModel').value : '';
    fillSelect($('heavyReviewEffort'), effortOptions(rv.route, rv.model), rv.effort);
    rv.effort = $('heavyReviewEffort') ? $('heavyReviewEffort').value : '';
    Array.prototype.forEach.call(document.querySelectorAll('#heavyReviewRounds .seg-item'), function (b) {
      b.setAttribute('aria-checked', Number(b.getAttribute('data-rounds')) === rv.maxRounds ? 'true' : 'false');
    });
    renderJudge($('heavyReviewJudge'), '审校闭环建议先配置宿主自检命令（verifyCmd）：执行者通过自检后才会派评审者。');
    var hint = $('heavyReviewHint');
    if (!hint) return;
    var same = reviewIsHomogeneous();
    hint.className = 'hint' + (same ? ' hint--warn' : '');
    hint.textContent = same
      ? '建议换异构模型审计：评审者与执行者同通道同模型时，盲点会重叠。'
      : '评审者只读不改：审 diff 后输出 PASS / REJECT，REJECT 自动带同一 sessionId 返工重验。';
  }

  // ---------- dag ----------
  function renderDag() {
    var d = state.heavy.dag;
    var input = $('heavyContractFile');
    if (input && input.value !== d.contractFile) input.value = d.contractFile;
    Array.prototype.forEach.call(document.querySelectorAll('#heavyDagPane [data-preset]'), function (b) {
      b.classList.toggle('is-active', b.getAttribute('data-preset') === d.preset);
    });
    var wrap = $('heavyDagTopology');
    if (!wrap) return;
    var groups = TOPO[d.preset] || TOPO.fanout;
    wrap.innerHTML = '';
    groups.forEach(function (group, gi) {
      if (gi) {
        var arrow = document.createElement('span');
        arrow.className = 'hm-arrow';
        arrow.textContent = '→';
        wrap.appendChild(arrow);
      }
      group.forEach(function (item) {
        var chip = document.createElement('span');
        chip.className = 'hm-chip' + (item[1] ? ' hm-chip--' + item[1] : '');
        chip.textContent = item[1] === 'par' ? ('[' + item[0] + ']') : item[0];
        wrap.appendChild(chip);
      });
    });
  }

  // ---------- structured args ----------
  function raceArgs() {
    var lanes = activeLanes();
    var args = {
      mode: 'race',
      isolate: 'worktree',
      async: true,
      tasks: lanes.map(function (lane, i) {
        return {
          id: 'race-' + LANE_NAMES[i].toLowerCase(),
          role: '赛马候选 ' + LANE_NAMES[i],
          task: taskValue() || '（这里填任务描述）',
          route: lane.route,
          model: lane.model || undefined,
        };
      }),
    };
    var dir = workDirValue();
    if (dir) args.defaultWorkDir = dir;
    var cmds = verifyCmds();
    if (cmds.length) args.verifyCmd = cmds;
    if (state.heavy.race.allowPaid) args.allowPaidInRace = true;
    var g = {};
    try { g = readDispatchGuards() || {}; } catch (e) { g = {}; }
    if (typeof g.autoFixRounds === 'number') args.autoFixRounds = g.autoFixRounds;
    if (typeof g.maxToolCalls === 'number') args.maxToolCalls = g.maxToolCalls;
    if (typeof g.stallTimeoutMs === 'number') args.stallTimeoutMs = g.stallTimeoutMs;
    return args;
  }
  function reviewArgs() {
    var rv = state.heavy.review;
    var stage = {
      id: 'impl',
      kind: 'single',
      name: '实现',
      role: '执行者',
      task: taskValue() || '（这里填任务描述）',
    };
    if (mainRoute()) stage.route = mainRoute();
    if (mainModel()) stage.model = mainModel();
    if (state.selectedEffort) stage.thinkingEffort = state.selectedEffort;
    var cmds = verifyCmds();
    if (cmds.length) stage.verifyCmd = cmds;
    var reviewBy = { route: rv.route, model: rv.model, maxRounds: rv.maxRounds };
    if (rv.effort) reviewBy.thinkingEffort = rv.effort;
    stage.reviewBy = reviewBy;
    var args = { name: 'review-loop', async: true, stages: [stage] };
    var dir = workDirValue();
    if (dir) args.defaultWorkDir = dir;
    return args;
  }
  function dagStages(preset) {
    var task = taskValue() || '（这里填任务描述）';
    var route = mainRoute() || undefined;
    var model = mainModel() || undefined;
    var cmds = verifyCmds();
    if (preset === 'cleanup') {
      var impl = { id: 'impl', kind: 'single', name: '实现', role: '执行者', task: task, route: route, model: model, dependsOn: [] };
      if (cmds.length) impl.verifyCmd = cmds;
      var verify = { id: 'verify', kind: 'verify', name: '验收', dependsOn: ['impl'] };
      if (cmds.length) verify.verifyCmd = cmds;
      return [impl, verify, {
        id: 'cleanup',
        kind: 'single',
        name: '失败清理',
        role: '清理者',
        when: 'on_failure',
        dependsOn: ['verify'],
        task: '前序阶段失败：清理半成品改动、回滚未完成的文件，并输出失败报告。',
      }];
    }
    var plan = {
      id: 'plan', kind: 'single', name: 'Plan', role: '规划者', route: route, model: model, dependsOn: [],
      task: '只输出实现计划与共享契约要点，不要改代码：' + task,
    };
    var api = {
      id: 'api', kind: 'single', name: 'API', role: '后端', route: route, model: model, dependsOn: ['plan'],
      task: '{{stages.plan.final}}\n\n按计划实现后端接口：' + task,
    };
    var ui = {
      id: 'ui', kind: 'single', name: 'UI', role: '前端', route: route, model: model, dependsOn: ['plan'],
      task: '{{stages.plan.final}}\n\n按计划实现前端界面：' + task,
    };
    var gate = { id: 'verify', kind: 'verify', name: 'Verify', dependsOn: ['api', 'ui'] };
    if (cmds.length) gate.verifyCmd = cmds;
    return [plan, api, ui, gate];
  }
  function dagArgs() {
    var d = state.heavy.dag;
    var args = {
      name: d.preset === 'cleanup' ? 'impl-cleanup' : 'fanout-verify',
      async: true,
      stages: dagStages(d.preset),
    };
    var dir = workDirValue();
    if (dir) args.defaultWorkDir = dir;
    if (d.contractFile) args.contractFile = d.contractFile;
    return args;
  }
  function modeArgs(mode) {
    if (mode === 'race') return raceArgs();
    if (mode === 'review') return reviewArgs();
    if (mode === 'dag') return dagArgs();
    return null;
  }
  function blockWarnings(mode) {
    var out = [];
    if (mode === 'race') {
      if (activeLanes().length < 2) out.push('至少需要 2 路候选通道');
      if (!verifyCmds().length) out.push('缺少 verifyCmd 客观裁判，服务端会拒绝 race');
      var blocked = raceBlocked();
      if (blocked.length) out.push(blocked.join('；'));
      return out;
    }
    if (mode === 'review') {
      var rv = state.heavy.review;
      if (!rv.route || !rv.model) out.push('请先选择评审通道与评审模型');
      if (reviewIsHomogeneous()) out.push('评审者与执行者同通道同模型，建议换异构模型审计');
      if (!verifyCmds().length) out.push('执行阶段未配置 verifyCmd，评审闭环可能不会触发');
      return out;
    }
    if (mode === 'dag' && !verifyCmds().length) out.push('验收阶段缺少 verifyCmd（kind=verify 必填）');
    return out;
  }
  function buildBlock() {
    var mode = state.heavy.mode;
    if (mode === 'single') return '';
    var args = modeArgs(mode);
    if (!args) return '';
    var lines = [
      '请调用工具 ' + MODE_TOOL[mode] + '（' + MODE_LABEL[mode] + '），参数 JSON：',
      JSON.stringify(args, null, 2),
      guardLine(),
    ];
    var warn = blockWarnings(mode);
    if (warn.length) lines.push('注意：' + warn.join('；'));
    return lines.join('\n');
  }

  // ---------- promptPreview 同步（只追加自己的后缀，绝不改动 dispatch 生成的正文） ----------
  var lastAppended = '';
  function applyPreview() {
    var el = $('promptPreview');
    if (!el) return;
    var raw = el.textContent || '';
    var text = raw;
    if (lastAppended && text.slice(-lastAppended.length) === lastAppended) {
      text = text.slice(0, text.length - lastAppended.length);
    }
    var append = '';
    if (state.heavy.mode !== 'single' && !taskHasBlock()) {
      var block = buildBlock();
      if (block) append = '\n\n' + HEAD + '\n' + block;
    }
    var base = append ? text.replace(/\s+$/, '') : text;
    var next = base + append;
    lastAppended = append;
    if (next !== raw) el.textContent = next;
  }
  function installPreviewSync() {
    var el = $('promptPreview');
    if (!el || !window.MutationObserver) return;
    new MutationObserver(function () { applyPreview(); })
      .observe(el, { childList: true, characterData: true, subtree: true });
  }

  // ---------- actions ----------
  function setMode(mode) {
    if (MODES.indexOf(mode) < 0) return;
    state.heavy.mode = mode;
    if (mode === 'race') seedRace();
    if (mode === 'review') seedReview();
    saveStore();
    render();
  }
  function stripBlock(text) {
    var i = text.indexOf(HEAD);
    return i < 0 ? text : text.slice(0, i).replace(/\s+$/, '');
  }
  function syncToTask() {
    var block = buildBlock();
    if (!block) { showToast('日常单兵模式无需重型指令', 'warn'); return; }
    var warn = blockWarnings(state.heavy.mode);
    if (warn.length) { showToast('请先补齐：' + warn[0], 'warn'); return; }
    var ta = $('task');
    if (!ta) return;
    var head = stripBlock(ta.value || '');
    ta.value = (head ? head + '\n\n' : '') + HEAD + '\n' + block;
    try { ta.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) { /* 忽略 */ }
    showToast('已写入任务指令', 'ok');
    applyPreview();
  }
  function copyBlock() {
    var block = buildBlock();
    if (!block) { showToast('日常单兵模式无需重型指令', 'warn'); return; }
    var text = HEAD + '\n' + block;
    function fallback() {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        showToast('指令已复制', 'ok');
      } catch (e) { showToast('复制失败，请手动复制预览内容', 'err'); }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { showToast('指令已复制', 'ok'); }, fallback);
    } else fallback();
  }

  // ---------- render ----------
  function summaryText() {
    var h = state.heavy;
    if (h.mode === 'race') {
      return '赛马 Race · ' + activeLanes().length + ' 路候选 · 裁判' + (verifyCmds().length ? '就绪' : '缺失') +
        ' · 付费开关' + (h.race.allowPaid ? '开' : '关');
    }
    if (h.mode === 'review') {
      return '审校闭环 · 评审 ' + (h.review.route ? (h.review.route + ' / ' + (h.review.model || '—')) : '未选择') +
        ' · 最多 ' + h.review.maxRounds + ' 轮返工';
    }
    if (h.mode === 'dag') {
      return '多模块 DAG · 预设「' + (h.dag.preset === 'cleanup' ? '实现 + 失败清理' : '前后端并行 + 验收') + '」· 契约 ' +
        (h.dag.contractFile || '未设置');
    }
    return MODE_LABEL.single;
  }
  function paneId(mode) { return 'heavy' + mode.charAt(0).toUpperCase() + mode.slice(1) + 'Pane'; }
  function render() {
    var h = state.heavy;
    Array.prototype.forEach.call(document.querySelectorAll('#heavyModePills .seg-item'), function (b) {
      b.setAttribute('aria-checked', b.getAttribute('data-mode') === h.mode ? 'true' : 'false');
    });
    var panel = $('heavyModePanel');
    if (panel) panel.hidden = h.mode === 'single';
    ['race', 'review', 'dag'].forEach(function (m) {
      var pane = $(paneId(m));
      if (pane) pane.hidden = h.mode !== m;
    });
    var desc = $('heavyModeDesc');
    if (desc) desc.textContent = MODE_DESC[h.mode] || '';
    if (h.mode === 'race') renderRace();
    else if (h.mode === 'review') renderReview();
    else if (h.mode === 'dag') renderDag();
    var sum = $('heavyModeSummary');
    if (sum) sum.textContent = summaryText();
    var prev = $('heavyModePreview');
    if (prev) prev.textContent = buildBlock();
    applyPreview();
  }

  // ---------- events ----------
  function bind() {
    Array.prototype.forEach.call(document.querySelectorAll('#heavyModePills .seg-item'), function (b) {
      b.addEventListener('click', function () { setMode(b.getAttribute('data-mode')); });
    });
    var paid = $('heavyAllowPaid');
    if (paid) {
      paid.addEventListener('change', function () {
        state.heavy.race.allowPaid = paid.checked;
        saveStore();
        render();
      });
    }
    var rvRoute = $('heavyReviewRoute');
    if (rvRoute) {
      rvRoute.addEventListener('change', function () {
        var rv = state.heavy.review;
        rv.route = rvRoute.value;
        var ms = enabledModels(routeById(rv.route));
        rv.model = ms.length ? ms[0].id : '';
        rv.effort = '';
        saveStore();
        render();
      });
    }
    var rvModel = $('heavyReviewModel');
    if (rvModel) {
      rvModel.addEventListener('change', function () {
        state.heavy.review.model = rvModel.value;
        state.heavy.review.effort = '';
        saveStore();
        render();
      });
    }
    var rvEffort = $('heavyReviewEffort');
    if (rvEffort) {
      rvEffort.addEventListener('change', function () {
        state.heavy.review.effort = rvEffort.value;
        saveStore();
        render();
      });
    }
    Array.prototype.forEach.call(document.querySelectorAll('#heavyReviewRounds .seg-item'), function (b) {
      b.addEventListener('click', function () {
        var n = Number(b.getAttribute('data-rounds'));
        state.heavy.review.maxRounds = Math.max(1, Math.min(3, isFinite(n) ? Math.round(n) : 2));
        saveStore();
        render();
      });
    });
    var contract = $('heavyContractFile');
    if (contract) {
      contract.addEventListener('input', function () {
        state.heavy.dag.contractFile = contract.value.trim();
        saveStore();
        render();
      });
    }
    Array.prototype.forEach.call(document.querySelectorAll('#heavyDagPane [data-preset]'), function (b) {
      b.addEventListener('click', function () {
        state.heavy.dag.preset = b.getAttribute('data-preset') === 'cleanup' ? 'cleanup' : 'fanout';
        saveStore();
        render();
      });
    });
    var sync = $('heavySyncBtn');
    if (sync) sync.addEventListener('click', syncToTask);
    var copy = $('heavyCopyBtn');
    if (copy) copy.addEventListener('click', copyBlock);
    // 护栏 / 任务输入变化时刷新裁判状态与预览（不接管 dispatch 自己的监听）。
    ['verify-cmd-input', 'auto-fix-rounds-select', 'max-tool-calls-input', 'stall-timeout-sec-input']
      .forEach(function (id) {
        var el = $(id);
        if (el) el.addEventListener('input', render);
        if (el) el.addEventListener('change', render);
      });
    ['task', 'workDir'].forEach(function (id) {
      var el = $(id);
      if (el) el.addEventListener('input', render);
    });
    var modelSel = $('model');
    if (modelSel) modelSel.addEventListener('change', render);
  }

  function initHeavyModes() {
    if (state.heavyInit) return;
    state.heavyInit = true;
    bind();
    installPreviewSync();
    render();
  }

  services.register('renderHeavyModes', render);

  return {
    initHeavyModes: initHeavyModes,
    renderHeavyModes: render,
    syncHeavyPreview: applyPreview,
    heavyMode: function () { return state.heavy.mode; },
    heavyPromptBlock: buildBlock,
  };
});
