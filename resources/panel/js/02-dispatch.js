// Module: dispatch — route/model selection, prompt building, dispatch run, live jobs,
// history, quota pools and usage table rendering.
PanelModules.define('dispatch', ['state-bridge'], function (ctx) {
  'use strict';
  var sb = ctx['state-bridge'];
  var $ = sb.$;
  var state = sb.state;
  var services = sb.services;
  var rpcRequest = sb.rpcRequest;
  var callServerTool = sb.callServerTool;
  var esc = sb.esc;
  var fmt = sb.fmt;
  var fmtTok = sb.fmtTok;
  var fmtDur = sb.fmtDur;
  var fmtClock = sb.fmtClock;
  var showToast = sb.showToast;
  var setStatus = sb.setStatus;
  var overrideKey = sb.overrideKey;
  var scheduleSavePrefs = sb.scheduleSavePrefs;
  var loadSavedState = sb.loadSavedState;
  // Late-bound delegate: quota fetch/render lives in 02d-dispatch-render.js.
  function refreshQuota(force) { return services.call('refreshQuota', force); }

  // ---------- Tab 1: Dispatch ----------
  function routeById(id) {
    return state.routes.find(function (r) { return r.route === id; }) || null;
  }
  // 派单 Tab 只暴露「已启用」的模型（服务端已按 disabledModels 过滤，这里再兜一层 enabled !== false）
  function enabledModels(r) {
    if (!r || !Array.isArray(r.models)) return [];
    return r.models.filter(function (m) { return m && m.id && m.enabled !== false; });
  }
  function modelById(route, id) {
    var r = routeById(route);
    if (!r) return null;
    var m = r.models.find(function (x) { return x.id === id; }) || null;
    return (m && m.enabled !== false) ? m : null;
  }

  function renderRoutePills() {
    var wrap = $('routePills');
    wrap.innerHTML = '';
    if (!state.routes.length) {
      wrap.innerHTML = '<span class="seg-empty">无可用通道</span>';
      renderModels();
      return;
    }
    var target = state.prefill.route || state.selectedRoute || state.prefs.route;
    if (!target || !routeById(target)) target = state.routes[0].route;
    state.selectedRoute = target;

    state.routes.forEach(function (r) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'seg-item';
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', r.route === state.selectedRoute ? 'true' : 'false');
      btn.innerHTML = esc(r.displayName || r.route) + ' <span class="seg-meta">' + enabledModels(r).length + '</span>';
      btn.addEventListener('click', function () {
        state.selectedRoute = r.route;
        state.prefill.route = undefined;
        renderRoutePills();
        scheduleSavePrefs();
      });
      wrap.appendChild(btn);
    });
    renderModels();
  }

  function renderModels() {
    var r = routeById(state.selectedRoute);
    var sel = $('model');
    var prev = sel.value;
    var models = enabledModels(r);
    sel.innerHTML = '';
    $('routeHint').textContent = r ? (r.note || '') : '';
    if (!models.length) {
      sel.innerHTML = '<option value="">当前通道无启用模型</option>';
      $('modelChips').innerHTML = '';
      renderContextAndEffort();
      return;
    }
    models.forEach(function (m) {
      var opt = document.createElement('option');
      opt.value = m.id;
      var label = (m.name && m.name !== m.id) ? (m.id + ' · ' + m.name) : m.id;
      var suffix = [];
      if (m.free) suffix.push('免费');
      else if (m.multiplier != null) suffix.push('x' + m.multiplier);
      if (m.contextWindow) suffix.push(fmtTok(m.contextWindow));
      opt.textContent = label + (suffix.length ? '  [' + suffix.join(' · ') + ']' : '');
      sel.appendChild(opt);
    });
    var pref = state.prefill.model || (models.some(function (m) { return m.id === prev; }) ? prev : null) || (state.prefs.route === r.route ? state.prefs.model : null);
    if (pref && models.some(function (m) { return m.id === pref; })) sel.value = pref;
    else if (models.some(function (m) { return m.id === 'hy4flash-free'; })) sel.value = 'hy4flash-free';
    else sel.value = models[0].id;
    renderModelChips(modelById(r.route, sel.value));
    renderContextAndEffort();
  }

  function renderModelChips(m) {
    var wrap = $('modelChips');
    wrap.innerHTML = '';
    if (!m) return;
    function add(text, cls) {
      var s = document.createElement('span');
      s.className = 'tag' + (cls ? ' ' + cls : '');
      s.textContent = text;
      wrap.appendChild(s);
    }
    if (m.free) add('0 倍率 · 免费', 'tag--ok');
    else if (m.multiplier != null) add('倍率 x' + m.multiplier + (m.discount ? ' → x' + m.discount : ''), 'tag--mono');
    if (m.contextWindow) add('上下文 ' + fmtTok(m.contextWindow), 'tag--mono');
    if (m.defaultEffort) add('默认思考 ' + m.defaultEffort);
  }

  function renderContextAndEffort() {
    var r = routeById(state.selectedRoute);
    var m = modelById(state.selectedRoute, $('model').value);
    var ctxWrap = $('ctxPills');
    var effWrap = $('effortPills');
    ctxWrap.innerHTML = '';
    effWrap.innerHTML = '';

    if (!m) {
      state.selectedCtx = null;
      state.selectedEffort = '';
      ctxWrap.innerHTML = '<span class="seg-empty">先选择模型</span>';
      effWrap.innerHTML = '<span class="seg-empty">—</span>';
      $('ctxHint').textContent = '';
      $('effortHint').textContent = '';
      updatePreview();
      return;
    }
    var savedMap = (state.prefs && state.prefs.modelOverrides) || {};
    var saved = savedMap[overrideKey(state.selectedRoute, m.id)] || {};

    var opts = (m.contextOptions || []).slice();
    if (!opts.length) {
      state.selectedCtx = null;
      ctxWrap.innerHTML = '<span class="seg-empty">该通道不可按次覆盖</span>';
      $('ctxHint').textContent = '';
    } else {
      var picked = null;
      if (typeof state.prefill.contextWindow === 'number' && opts.indexOf(state.prefill.contextWindow) >= 0) picked = state.prefill.contextWindow;
      else if (typeof saved.contextWindow === 'number' && opts.indexOf(saved.contextWindow) >= 0) picked = saved.contextWindow;
      else if (typeof m.currentBudget === 'number' && opts.indexOf(m.currentBudget) >= 0) picked = m.currentBudget;
      else if (m.contextWindow && opts.indexOf(m.contextWindow) >= 0) picked = m.contextWindow;
      else picked = opts[opts.length - 1];
      state.selectedCtx = picked;

      opts.forEach(function (v) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'seg-item';
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', v === state.selectedCtx ? 'true' : 'false');
        b.textContent = fmtTok(v) + (m.contextWindow && v === m.contextWindow ? ' 原生' : '');
        b.addEventListener('click', function () {
          state.selectedCtx = v;
          state.prefill.contextWindow = undefined;
          Array.prototype.forEach.call(ctxWrap.querySelectorAll('.seg-item'), function (x) { x.setAttribute('aria-checked', 'false'); });
          b.setAttribute('aria-checked', 'true');
          $('ctxHint').textContent = '本次生效：' + Number(v).toLocaleString() + ' tokens';
          updatePreview();
          scheduleSavePrefs();
        });
        ctxWrap.appendChild(b);
      });
      $('ctxHint').textContent = '本次生效：' + Number(state.selectedCtx).toLocaleString() + ' tokens';
    }

    var effs = (m.supportedEfforts || []).slice();
    if (!effs.length) {
      state.selectedEffort = '';
      effWrap.innerHTML = '<span class="seg-empty">不支持调节</span>';
      $('effortHint').textContent = '';
    } else {
      var allowDefault = !!(r && r.kind === 'official');
      var cur = '';
      if (typeof state.prefill.thinkingEffort === 'string' && effs.indexOf(state.prefill.thinkingEffort) >= 0) cur = state.prefill.thinkingEffort;
      else if (typeof saved.thinkingEffort === 'string' && (saved.thinkingEffort === '' && allowDefault || effs.indexOf(saved.thinkingEffort) >= 0)) cur = saved.thinkingEffort;
      else if (m.currentEffort && effs.indexOf(m.currentEffort) >= 0) cur = m.currentEffort;
      else if (m.defaultEffort && effs.indexOf(m.defaultEffort) >= 0) cur = m.defaultEffort;
      else cur = allowDefault ? '' : effs[0];
      state.selectedEffort = cur;

      var list = allowDefault ? [''].concat(effs) : effs;
      list.forEach(function (e) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'seg-item';
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', e === state.selectedEffort ? 'true' : 'false');
        b.textContent = e === '' ? '默认' : e;
        b.addEventListener('click', function () {
          state.selectedEffort = e;
          state.prefill.thinkingEffort = undefined;
          Array.prototype.forEach.call(effWrap.querySelectorAll('.seg-item'), function (x) { x.setAttribute('aria-checked', 'false'); });
          b.setAttribute('aria-checked', 'true');
          updatePreview();
          scheduleSavePrefs();
        });
        effWrap.appendChild(b);
      });
      $('effortHint').textContent = effs.length === 1 ? ('该模型仅支持单档 ' + effs[0]) : ('支持档位：' + effs.join(' / '));
    }
    updatePreview();
  }

  function buildPrompt() {
    var route = state.selectedRoute || 'auto';
    var model = $('model').value || '（默认）';
    var workDir = $('workDir').value.trim() || '（填项目目录）';
    var task = $('task').value.trim() || '（这里填任务描述）';
    var session = $('session').value.trim();
    var timeout = Math.max(1, Math.min(120, Number($('timeout').value) || 10));
    var lines = ['请通过 antigravity-connect-multimodel 执行这个任务：', '', task, ''];
    lines.push('- 项目目录：' + workDir);
    lines.push('- 通道 route：' + route);
    lines.push('- 模型 model：' + model);
    if (typeof state.selectedCtx === 'number' && state.selectedCtx > 0) lines.push('- 上下文窗口：' + Number(state.selectedCtx).toLocaleString() + ' tokens');
    if (state.selectedEffort) lines.push('- 思考强度：' + state.selectedEffort);
    if (session) lines.push('- 续接 sessionId：' + session);
    if ($('noContract').checked) lines.push('- noContract: true');
    if ($('dryRun').checked) lines.push('- dryRun: true');
    lines.push('- 超时：' + timeout + ' 分钟');
    lines.push('', '完成后请亲自 git diff 审计并运行测试验收。');
    if (services.call('shouldAttachOrchestration')) {
      var orchLines = services.call('orchestrationPromptLines');
      if (orchLines.length) { lines.push(''); lines.push(orchLines.join('\n')); }
    }
    return lines.join('\n');
  }

  function updatePreview() {
    $('promptPreview').textContent = buildPrompt();
    var summary = $('dispatchSummary');
    if (summary) {
      var r = routeById(state.selectedRoute);
      summary.innerHTML =
        '<span><b>通道</b> ' + esc(r ? (r.displayName || r.route) : '—') + '</span>' +
        '<span><b>模型</b> ' + esc($('model').value || '—') + '</span>' +
        '<span><b>上下文</b> ' + esc(state.selectedCtx ? fmtTok(state.selectedCtx) : '默认') + '</span>' +
        '<span><b>思考</b> ' + esc(state.selectedEffort || '默认') + '</span>' +
        '<span><b>编排</b> ' + esc(services.call('orchModeLabel', services.call('orchMode'))) + '</span>';
    }
  }

  async function sendToConversation() {
    if (!state.hostCapabilities.message) { showToast('当前全局视图不支持发送到对话', 'warn'); return; }
    var text = buildPrompt();
    if (services.call('shouldAttachOrchestration')) {
      var orchLines = services.call('orchestrationPromptLines');
      var block = orchLines.join('\n');
      if (block && text.indexOf(block) < 0) text = text.replace(/\s+$/, '') + '\n\n' + block;
    }
    var params = { role: 'user', content: { type: 'text', text: text } };
    if ($('newConv').checked) params._meta = { 'com.google.antigravity/message': { target: 'new' } };
    try {
      await rpcRequest('ui/message', params, 20000);
      showToast($('newConv').checked ? '已创建后台对话并派单' : '已发送到当前对话', 'ok');
    } catch (err) {
      showToast('发送失败：' + err.message, 'err');
    }
  }
  async function sendMessage() { return sendToConversation(); }

  async function runHere(forceDry) {
    if (state.running) return;
    var task = $('task').value.trim();
    var workDir = $('workDir').value.trim();
    if (!workDir) { showToast('请填写项目目录', 'err'); $('workDir').focus(); return; }
    if (!task) { showToast('请填写任务单', 'err'); $('task').focus(); return; }
    var timeoutMin = Math.max(1, Math.min(120, Number($('timeout').value) || 10));
    var timeoutMs = timeoutMin * 60000;
    state.running = true;
    $('runBtn').disabled = true;
    $('sendBtn').disabled = true;
    setStatus('worker 运行中，可切到「实时任务」查看进度与中止…');
    setTimeout(refreshJobs, 600);
    try {
      var args = {
        task: task,
        workDir: workDir,
        sessionId: $('session').value.trim() || undefined,
        route: state.selectedRoute || undefined,
        model: $('model').value || undefined,
        thinkingEffort: state.selectedEffort || undefined,
        dryRun: forceDry === true || $('dryRun').checked || undefined,
        noContract: $('noContract').checked || undefined,
        timeoutMs: timeoutMs,
      };
      if (typeof state.selectedCtx === 'number' && state.selectedCtx > 0) args.contextWindow = state.selectedCtx;
      Object.assign(args, readDispatchGuards()); // 高级护栏：只透传填了有效值的字段，其余保持请求体干净
      if (invalidGuardIds().length) showToast('高级护栏有无效取值，已忽略该项', 'warn');
      var report = await callServerTool('deepseek_code', args, timeoutMs + 60000);
      if ($('runBadges')) $('runBadges').innerHTML = badgesHtml({ report: report });
      $('output').hidden = false;
      var txt = JSON.stringify(report, null, 2);
      $('output').textContent = txt.length > 20000 ? txt.slice(0, 20000) + '\n…（已截断）' : txt;
      var ok = report && report.ok;
      var deltaStr = (report && typeof report.quotaDelta === 'number') ? (' · 消耗 ' + fmt(report.quotaDelta)) : '';
      setStatus(ok ? ('完成：' + (report.sessionId || 'dryRun') + '（' + fmtDur(report.durationMs) + '）' + deltaStr) : ('失败：' + ((report && (report.error || report.final)) || '见下方输出')), ok ? 'ok' : 'err');
      showToast(ok ? '执行完成' + deltaStr : '执行失败', ok ? 'ok' : 'err');
      if (report && report.sessionId && !$('session').value) $('session').value = report.sessionId;
      refreshQuota(false);
      loadSavedState();
      refreshJobs();
    } catch (err) {
      setStatus('执行失败：' + err.message, 'err');
      showToast('执行失败：' + err.message, 'err');
    } finally {
      state.running = false;
      $('runBtn').disabled = false;
      $('sendBtn').disabled = !state.hostCapabilities.message;
    }
  }

  // ---------- v1.9 徽章：流水线阶段 / watchdog 护栏 / 宿主自检 ----------
  function badgeHtml(text, cls, title) {
    return '<span class="tag' + (cls ? ' ' + cls : '') + '"' + (title ? ' title="' + esc(title) + '"' : '') + '>' + esc(text) + '</span>';
  }
  // 流水线阶段徽章 + 进度条：仅当 job 真的是 pipeline 且带 stageIndex / stageTotal 时出现。
  function stageHtml(j) {
    var total = j ? Number(j.stageTotal) : 0;
    if (!j || j.kind !== 'pipeline' || !(total > 0)) return '';
    var cur = Math.max(1, Math.min(total, Number(j.stageIndex) || 1));
    var name = String(j.currentStageName || j.currentStageId || j.stageName || '').slice(0, 24);
    var pct = Math.max(0, Math.min(100, cur / total * 100));
    return badgeHtml('流水线 ' + cur + '/' + total + (name ? ' · ' + name : ''), 'tag--mono') +
      '<span class="bar bar--stage"><i style="width:' + pct.toFixed(1) + '%"></i></span>';
  }
  // watchdog / 预算护栏徽章：静默熔断、预算上限、宽限、捞回改动。
  function guardHtml(src) {
    if (!src || typeof src !== 'object') return '';
    var wd = (src.watchdog && typeof src.watchdog === 'object') ? src.watchdog : {}, out = '';
    if (src.stallDetected) out += badgeHtml('静默熔断', 'tag--err', 'watchdog：超过 stallTimeoutMs 无任何工具调用与进展，已中止');
    else if (src.budgetExceeded) out += badgeHtml('预算上限', 'tag--warn', '工具调用次数达到 maxToolCalls 预算，已中止');
    else if (src.killReason) out += badgeHtml('已中止 · ' + String(src.killReason).slice(0, 24), 'tag--warn', String(src.killReason));
    if (Number(wd.graceUsedMs) > 0) out += badgeHtml('宽限 +' + Math.round(Number(wd.graceUsedMs) / 1000) + 's', '', '硬超时后因仍在持续输出而自动宽限');
    if (src.partialWorkRecovered) out += badgeHtml('已捞回改动', 'tag--ok', '被中止前已写出的改动已回收进报告');
    return out;
  }
  // 宿主自检徽章：verification.ok 与自动修复轮数。
  function verifyHtml(src) {
    if (!src || typeof src !== 'object') return '';
    var v = src.verification, out = '';
    if (v && typeof v === 'object') out += v.ok ? badgeHtml('自检通过', 'tag--ok') : badgeHtml('自检失败', 'tag--err', v.error ? String(v.error) : '');
    if (Number(src.fixRounds) > 0) out += badgeHtml('自动修复 ' + Number(src.fixRounds) + ' 轮', 'tag--mono');
    return out;
  }
  // job 自身或它携带的 report 都可能带这些字段；report 优先，避免同一徽章出现两次。
  function badgesHtml(j) {
    if (!j || typeof j !== 'object') return '';
    var src = (j.report && typeof j.report === 'object') ? j.report : j;
    return stageHtml(j) + guardHtml(src) + verifyHtml(src);
  }
  function recentJobOf(jobId) {
    var list = Array.isArray(state.recentJobs) ? state.recentJobs : [];
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].jobId === jobId) return list[i];
    return null;
  }

  // ---------- 高级护栏：仅在用户真的填了有效值时才透传，未填写时请求体保持干净 ----------
  function splitVerifyCmds(raw) {
    return String(raw === null || raw === undefined ? '' : raw).split(/[;\r\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
  }
  function readGuardInt(id, min, max) {
    var el = $(id);
    if (!el) return null;
    var raw = String(el.value === null || el.value === undefined ? '' : el.value).trim();
    if (!raw) { el.setAttribute('aria-invalid', 'false'); return null; }
    var n = Number(raw);
    var ok = isFinite(n) && Math.floor(n) === n && n >= min && (max === undefined || n <= max);
    el.setAttribute('aria-invalid', ok ? 'false' : 'true');
    return ok ? n : null;
  }
  function readDispatchGuards() {
    var out = {};
    var cmds = splitVerifyCmds(($('verify-cmd-input') || {}).value);
    if (cmds.length) out.verifyCmd = cmds;
    var rounds = readGuardInt('auto-fix-rounds-select', 0, 3);
    if (rounds !== null) out.autoFixRounds = rounds;
    var maxCalls = readGuardInt('max-tool-calls-input', 0);
    if (maxCalls !== null) out.maxToolCalls = maxCalls;
    var stallSec = readGuardInt('stall-timeout-sec-input', 0);
    if (stallSec !== null) out.stallTimeoutMs = stallSec * 1000;
    return out;
  }
  function invalidGuardIds() {
    return ['auto-fix-rounds-select', 'max-tool-calls-input', 'stall-timeout-sec-input'].filter(function (id) { var el = $(id); return !!(el && el.getAttribute('aria-invalid') === 'true'); });
  }

  // ---------- Tab 2: Live Jobs & History ----------
  function renderActiveJobs() {
    var list = $('activeJobsList');
    var badge = $('activeJobBadge');
    var active = state.activeJobs || [];
    if (active.length > 0) {
      badge.hidden = false;
      var numEl = badge.querySelector('.num');
      if (numEl) numEl.textContent = String(active.length);
    } else {
      badge.hidden = true;
    }
    var runCard = $('activeJobsCard');
    if (runCard) runCard.hidden = !active.length;
    if (!active.length) {
      list.innerHTML = '<div class="empty">暂无运行中的任务</div>';
      return;
    }
    list.innerHTML = '';
    var now = Date.now();
    active.forEach(function (j) {
      var elapsed = typeof j.startedAt === 'number' ? (now - j.startedAt) : (j.startedAt ? (now - Date.parse(j.startedAt)) : 0);
      var card = document.createElement('article');
      card.className = 'live-card';
      var liveBadges = badgesHtml(j);
      card.innerHTML =
        '<div class="bar bar--indeterminate"><i></i></div>' +
        '<div class="live-hd">' +
          '<span class="dot dot--live"></span>' +
          '<span class="live-state">' + esc(j.role || '运行中') + '</span>' +
          '<span class="tag tag--mono">' + esc((j.route || 'auto') + (j.model ? ' · ' + j.model : '')) + '</span>' +
          '<span class="sp"></span>' +
          '<span class="live-elapsed" data-start="' + esc(j.startedAt || '') + '">' + fmtClock(elapsed) + '</span>' +
        '</div>' +
        '<div class="live-stats">' +
          '<span class="stat"><span class="stat-k">工具调用</span><span class="stat-v">' + (j.toolCalls || 0) + '</span></span>' +
          (j.sessionId ? '<span class="stat"><span class="stat-k">会话</span><span class="stat-v mono">' + esc(String(j.sessionId).slice(0, 18)) + '</span></span>' : '') +
        '</div>' +
        (liveBadges ? '<div class="live-badges">' + liveBadges + '</div>' : '') +
        '<div class="live-log"><span class="ev">' + esc(j.lastEvent || j.taskSummary || '执行中…') + '</span></div>' +
        '<div class="live-ft"><span class="hint" style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(j.workDir || '') + '</span>' +
          '<button class="btn btn--danger btn--xs cancel-job-btn" type="button">中止任务</button>' +
        '</div>';
      card.querySelector('.cancel-job-btn').addEventListener('click', function () { cancelJob(j.jobId); });
      list.appendChild(card);
    });
  }

  async function refreshJobs() {
    if (!state.connected) return;
    try {
      var sc = await callServerTool('multimodel_jobs', { action: 'list' }, 8000);
      if (sc) {
        var prevCount = state.activeJobs.length;
        state.activeJobs = Array.isArray(sc.active) ? sc.active : [];
        state.recentJobs = Array.isArray(sc.recentDone) ? sc.recentDone : [];
        renderActiveJobs();
        if (prevCount > 0 && state.activeJobs.length === 0) {
          loadSavedState();
          refreshQuota(false);
        }
      }
    } catch (e) {}
    scheduleNextJobPoll();
  }

  function scheduleNextJobPoll() {
    if (state.jobPollTimer) clearTimeout(state.jobPollTimer);
    var interval = state.activeJobs.length > 0 ? 1500 : (state.activeTab === 'dispatch' ? 3000 : 6000);
    state.jobPollTimer = setTimeout(refreshJobs, interval);
  }

  async function cancelJob(jobId) {
    try {
      var sc = await callServerTool('multimodel_jobs', { action: 'cancel', jobId: jobId }, 10000);
      showToast(sc && sc.ok ? '已发送中止信号' : ('中止失败：' + ((sc && sc.error) || '')), sc && sc.ok ? 'warn' : 'err');
      refreshJobs();
    } catch (err) {
      showToast('中止失败：' + err.message, 'err');
    }
  }

  return {
    routeById: routeById,
    enabledModels: enabledModels,
    modelById: modelById,
    renderRoutePills: renderRoutePills,
    renderModels: renderModels,
    renderModelChips: renderModelChips,
    renderContextAndEffort: renderContextAndEffort,
    buildPrompt: buildPrompt,
    updatePreview: updatePreview,
    sendToConversation: sendToConversation,
    sendMessage: sendMessage,
    runHere: runHere,
    renderActiveJobs: renderActiveJobs,
    readDispatchGuards: readDispatchGuards,
    badgesHtml: badgesHtml,
    refreshJobs: refreshJobs,
    scheduleNextJobPoll: scheduleNextJobPoll,
    cancelJob: cancelJob,
    refreshQuota: refreshQuota,
  };
});
