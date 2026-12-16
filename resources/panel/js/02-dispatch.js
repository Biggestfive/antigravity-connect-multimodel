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

  function renderHistory() {
    var list = $('historyList');
    var all = state.history || [];
    var items = all.filter(function (h) {
      if (state.historyFilter === 'success') return h.ok === true;
      if (state.historyFilter === 'failed') return h.ok === false;
      return true;
    }).slice(0, 20);
    if (!items.length) {
      list.innerHTML = '<li class="tl-item"><p class="tl-title">' + (all.length ? '当前筛选下暂无记录' : '暂无派单记录') + '</p></li>';
        return;
    }
    list.innerHTML = '';
    items.forEach(function (h) {
      var li = document.createElement('li');
      li.className = 'tl-item ' + (h.ok ? 'is-ok' : 'is-err');
      var t = h.at ? new Date(h.at).toLocaleTimeString() : '';
      var deltaHtml = '';
      if (typeof h.quotaDelta === 'number') {
        deltaHtml = '<span class="tag tag--delta">' + (h.quotaDelta > 0 ? ('-' + fmt(h.quotaDelta)) : (h.quotaDelta === 0 ? '0 消耗' : fmt(h.quotaDelta))) + '</span>';
      }
      var badgeRow = badgesHtml(h) || badgesHtml(recentJobOf(h.jobId));
      li.innerHTML =
        '<div class="tl-head">' +
          '<span class="tag ' + (h.ok ? 'tag--ok' : 'tag--err') + '">' + (h.ok ? '成功' : '失败') + '</span>' +
          (h.role ? '<span class="tag">' + esc(h.role) + '</span>' : '') +
          deltaHtml +
          '<span class="sp"></span>' +
          '<span class="tl-time">' + esc(t) + '</span>' +
        '</div>' +
        (badgeRow ? '<div class="tl-badges">' + badgeRow + '</div>' : '') +
        '<p class="tl-title">' + esc(h.taskSummary || '（无摘要）') + '</p>' +
        '<div class="tl-meta">' +
          '<span class="meta mono">' + esc((h.route || 'auto') + (h.model ? ' / ' + h.model : '')) + '</span>' +
          (h.durationMs ? '<span class="meta">' + fmtDur(h.durationMs) + '</span>' : '') +
          (typeof h.changedCount === 'number' ? '<span class="meta">' + h.changedCount + ' 文件改动</span>' : '') +
          (h.error ? '<span class="meta" style="color:var(--err)">' + esc(String(h.error).slice(0, 80)) + '</span>' : '') +
        '</div>' +
        '<details class="tl-detail"><summary>任务详情</summary><dl>' +
          '<dt>工作目录</dt><dd class="mono">' + esc(h.workDir || '—') + '</dd>' +
          '<dt>会话</dt><dd class="mono">' + esc(h.sessionId || '—') + '</dd>' +
          '<dt>上下文</dt><dd>' + esc(h.contextWindow ? fmtTok(h.contextWindow) : '默认') + '</dd>' +
          '<dt>思考强度</dt><dd>' + esc(h.thinkingEffort || '默认') + '</dd>' +
          '<dt>结果</dt><dd>' + esc(h.error || (h.ok ? '执行成功' : '执行失败')) + '</dd>' +
        '</dl></details>' +
        (h.sessionId ? '<div class="tl-actions"><button class="btn btn--ghost btn--xs reuse-btn" type="button">查看 / 复用 sessionId</button></div>' : '');
      var btn = li.querySelector('.reuse-btn');
      if (btn) {
        btn.addEventListener('click', function () {
          if (h.workDir) $('workDir').value = h.workDir;
          if (h.sessionId) $('session').value = h.sessionId;
          if (typeof h.contextWindow === 'number') state.prefill.contextWindow = h.contextWindow;
          if (h.thinkingEffort) state.prefill.thinkingEffort = h.thinkingEffort;
          if (h.route && routeById(h.route)) {
            state.selectedRoute = h.route;
            if (h.model) state.prefill.model = h.model;
            renderRoutePills();
          }
          $('moreOpts').open = true;
          updatePreview();
          services.call('switchTab', 'dispatch');
          showToast('已填入返工会话 ' + String(h.sessionId).slice(0, 14), 'ok');
        });
      }
      list.appendChild(li);
    });
  }

    // ---------- Tab 3: Quota & Usage ----------
  function renderQuota(q) {
    state.quota = q;
    var grid = $('quotaGrid');
    grid.innerHTML = '';
    if (!q) {
      grid.innerHTML = '<article class="pool is-off"><header class="pool-hd"><span class="pool-name">额度</span></header><div class="pool-val"><span class="num">—</span></div><p class="pool-sub">点击「刷新额度」获取</p></article>';
      $('quotaSub').textContent = '';
      $('topCreditsValue').textContent = '—';
      renderQuotaViz();
      return;
    }

    function addPool(html, off) {
      var art = document.createElement('article');
      art.className = 'pool' + (off ? ' is-off' : '');
      art.innerHTML = html;
      grid.appendChild(art);
    }

    // WorkBuddy
    var wb = q.workbuddy || {};
    if (wb.ok) {
      var pool = (wb.live && wb.live.length) ? wb.live : (wb.accounts || []);
      var total = typeof wb.totalCredits === 'number' ? wb.totalCredits : pool.reduce(function (s, a) { return s + (typeof a.total === 'number' ? a.total : 0); }, 0);
      var srcLabel = wb.liveSource === 'desktop' ? '桌面' : (wb.liveSource === 'cli' ? '直连' : (wb.liveSource === 'vault' ? '账号池直连' : '本地'));
      var acctHtml = pool.length ? '<ul class="pool-accts">' + pool.map(function (a, i) {
        return '<li class="' + (a.selected ? 'is-selected' : '') + '"><span class="acct-name">' + esc(a.accountName || ('账号' + (i + 1))) + '</span><span class="num">' + fmt(a.total) + '</span></li>';
      }).join('') + '</ul>' : '';
      addPool(
        '<header class="pool-hd"><span class="pool-name">WorkBuddy</span><span class="sp"></span><span class="tag ' + (wb.liveSource === 'local' ? '' : 'tag--ok') + '">' + srcLabel + '</span></header>' +
        '<div class="pool-val"><span class="num">' + fmt(total) + '</span><span class="unit">积分</span></div>' + acctHtml,
        false
      );
    } else {
      addPool('<header class="pool-hd"><span class="pool-name">WorkBuddy</span></header><div class="pool-val"><span class="num">—</span></div><p class="pool-sub">' + esc(wb.error || '不可用') + '</p>', true);
    }

    // QwenWork
    var qw = q.qwenwork || {};
    if (qw.ok) {
      var wq = qw.wallets || {};
      var qSites = Array.isArray(qw.sites) ? qw.sites : [];
      var qwRemaining = typeof qw.totalRemaining === 'number' ? qw.totalRemaining : qw.remaining;
      var qSub = qSites.length > 1
        ? '<ul class="pool-accts">' + qSites.map(function (s) { return '<li><span class="acct-name">' + esc(s.siteId) + '</span><span class="num">' + (s.ok ? fmt(s.remaining) : '失败') + '</span></li>'; }).join('') + '</ul>'
        : '<p class="pool-sub">月度 ' + fmt(wq.monthlyBalance) + ' · 长期 ' + fmt(wq.longtermBalance) + (qw.nextDueDate ? ' · 到期 ' + fmtDate(Date.parse(qw.nextDueDate)) : '') + '</p>';
      addPool(
        '<header class="pool-hd"><span class="pool-name">千问办公</span><span class="sp"></span><span class="tag tag--ok">' + esc(qw.plan || qw.siteId || 'cn') + '</span></header>' +
        '<div class="pool-val"><span class="num">' + fmt(qwRemaining) + '</span><span class="unit">积分</span></div>' + qSub,
        false
      );
    } else {
      addPool('<header class="pool-hd"><span class="pool-name">千问办公</span></header><div class="pool-val"><span class="num">—</span></div><p class="pool-sub">' + esc(qw.error || '未登录') + '</p>', true);
    }

    // Trae
    var tr = q.trae || {};
    if (tr.ok) {
      var pct = tr.totalQuota ? Math.max(0, Math.min(100, (tr.totalBalance / tr.totalQuota) * 100)) : 0;
      var barCls = pct < 10 ? ' bar--err' : (pct < 20 ? ' bar--warn' : '');
      var trAccs = Array.isArray(tr.accounts) ? tr.accounts : [];
      var trList = trAccs.length > 1 ? '<ul class="pool-accts">' + trAccs.map(function (a) {
        return '<li class="' + (a.ok ? '' : 'is-err') + '"><span class="acct-name">' + esc(a.accountName || '账号') + '</span><span class="num">' + (a.ok ? fmt(a.totalBalance) : '失败') + '</span></li>';
      }).join('') + '</ul>' : '<p class="pool-sub">' + esc(tr.accountName || '') + ' · 已用 ' + fmt(tr.used) + '</p>';
      addPool(
        '<header class="pool-hd"><span class="pool-name">Trae</span><span class="sp"></span>' + (trAccs.length > 1 ? '<span class="tag">' + trAccs.length + ' 账号</span>' : '') + '</header>' +
        '<div class="pool-val"><span class="num">' + fmt(tr.totalBalance) + '</span><span class="unit">/ ' + fmt(tr.totalQuota) + '</span></div>' +
        '<div class="bar' + barCls + '"><i style="width:' + pct.toFixed(1) + '%"></i></div>' + trList,
        false
      );
    } else {
      addPool('<header class="pool-hd"><span class="pool-name">Trae</span></header><div class="pool-val"><span class="num">—</span></div><p class="pool-sub">' + esc(tr.error || '不可用') + '</p>', true);
    }

    // Doubao
    var db = q.doubao || {};
    if (db.ok) {
      var dbWindows = Array.isArray(db.windows) ? db.windows : [];
      var w = dbWindows[0] || null;
      var rem = typeof db.remaining === 'number' ? db.remaining : null;
      var dbAmount = 0, dbUsed = 0, dbHasAmount = false, dbRemainingSum = 0, dbHasRemaining = false;
      dbWindows.forEach(function (item) {
        if (typeof item.totalAmount === 'number') { dbAmount += item.totalAmount; dbHasAmount = true; }
        if (typeof item.usedAmount === 'number') dbUsed += item.usedAmount;
        var left = typeof item.remaining === 'number' ? item.remaining : (typeof item.totalAmount === 'number' && typeof item.usedAmount === 'number' ? Math.max(0, item.totalAmount - item.usedAmount) : null);
        if (left !== null) { dbRemainingSum += left; dbHasRemaining = true; }
      });
      if (rem === null && dbHasRemaining) rem = dbRemainingSum;
      if (rem === null && dbHasAmount) rem = Math.max(0, dbAmount - dbUsed);
      var pctDb = typeof db.remainingPercent === 'number' ? Math.max(0, Math.min(100, db.remainingPercent)) : (w && typeof w.remainingPercent === 'number' ? Math.max(0, Math.min(100, w.remainingPercent)) : (dbAmount > 0 && rem !== null ? Math.max(0, Math.min(100, rem / dbAmount * 100)) : 100));
      var dbBarCls = pctDb < 10 ? ' bar--err' : (pctDb < 20 ? ' bar--warn' : '');
      var dbList = dbWindows.length > 1 ? '<ul class="pool-accts">' + dbWindows.map(function (item) {
        var left = typeof item.remaining === 'number' ? item.remaining : (typeof item.totalAmount === 'number' && typeof item.usedAmount === 'number' ? Math.max(0, item.totalAmount - item.usedAmount) : null);
        return '<li><span class="acct-name">' + esc(item.label || '额度窗口') + (item.resetsAt ? ' · ' + fmtDate(item.resetsAt) : '') + '</span><span class="num">' + (left !== null ? fmt(left) : '—') + '</span></li>';
      }).join('') + '</ul>' : '<p class="pool-sub">' + esc((w && w.label) || '套餐额度') + (w && w.resetsAt ? ' · 重置 ' + fmtDate(w.resetsAt) : '') + '</p>';
      addPool(
        '<header class="pool-hd"><span class="pool-name">豆包</span><span class="sp"></span><span class="tag tag--ok">' + esc(db.plan || '已登录') + '</span></header>' +
        '<div class="pool-val"><span class="num">' + (rem !== null ? fmt(rem) : (pctDb + '%')) + '</span><span class="unit">' + (dbAmount ? ('/ ' + fmt(dbAmount)) : (w && w.totalAmount ? ('/ ' + fmt(w.totalAmount)) : '')) + '</span></div>' +
        '<div class="bar' + dbBarCls + '"><i style="width:' + pctDb.toFixed(1) + '%"></i></div>' +
        dbList,
        false
      );
    } else {
      addPool('<header class="pool-hd"><span class="pool-name">豆包</span></header><div class="pool-val"><span class="num">—</span></div><p class="pool-sub">' + esc(db.error || '不可用') + '</p>', true);
    }

    // Official API Key
    var ak = q.apikey || {};
    if (ak.ok) {
      var b = (ak.balances && ak.balances[0]) || {};
      addPool(
        '<header class="pool-hd"><span class="pool-name">官方 API Key</span><span class="sp"></span><span class="tag tag--warn">付费</span></header>' +
        '<div class="pool-val"><span class="num">' + esc(b.total_balance !== undefined ? b.total_balance : '—') + '</span><span class="unit">' + esc(b.currency || 'CNY') + '</span></div>' +
        '<p class="pool-sub">充值 ' + esc(b.topped_up_balance || '—') + ' · 赠金 ' + esc(b.granted_balance || '—') + '</p>',
        false
      );
    } else {
      addPool('<header class="pool-hd"><span class="pool-name">官方 API Key</span></header><div class="pool-val"><span class="num">—</span></div><p class="pool-sub">' + esc(ak.error || '未配置') + '</p>', true);
    }

    // Official Account
    var ac = q.account || {};
    if (ac.ok) {
      var nw = (ac.normalWallets && ac.normalWallets[0]) || {};
      addPool(
        '<header class="pool-hd"><span class="pool-name">官方账号</span><span class="sp"></span><span class="tag tag--warn">付费</span></header>' +
        '<div class="pool-val"><span class="num">' + esc(nw.balance !== undefined ? Number(nw.balance).toFixed(2) : '—') + '</span><span class="unit">' + esc(nw.currency || 'CNY') + '</span></div>' +
        '<p class="pool-sub">累计花费 ' + esc((ac.totalCosts && ac.totalCosts[0] && ac.totalCosts[0].amount) || '—') + '</p>',
        false
      );
    } else {
      addPool('<header class="pool-hd"><span class="pool-name">官方账号</span></header><div class="pool-val"><span class="num">—</span></div><p class="pool-sub">' + esc(ac.error || '未登录') + '</p>', true);
    }

    $('quotaSub').textContent = q.fetchedAt ? ('更新于 ' + new Date(q.fetchedAt).toLocaleTimeString()) : '';
    renderQuotaViz();
  }

  function renderQuotaViz() {
    var q = state.quota;
    var topValue = $('topCreditsValue');
    var boardSub = $('vizBoardSub');
    var bars = $('vizChannelBars');
    var share = $('vizChannelShare');
    var legend = $('vizChannelLegend');
    if (!q) {
      if (topValue) topValue.textContent = '—';
      if (boardSub) boardSub.textContent = '点击「刷新额度」获取实时数据';
      if (bars) bars.innerHTML = '<p class="hint">暂无额度数据</p>';
      if (share) share.innerHTML = '';
      if (legend) legend.innerHTML = '';
      ['vizKpiCredits', 'vizKpiRuns', 'vizKpiSpent', 'vizKpiAccounts'].forEach(function (id) { if ($(id)) $(id).textContent = '—'; });
      return;
    }
    function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
    var wb = q.workbuddy || {}, qw = q.qwenwork || {}, tr = q.trae || {}, db = q.doubao || {};
    var wbTotal = num(wb.totalCredits);
    var qwTotal = num(qw.totalRemaining) !== null ? num(qw.totalRemaining) : num(qw.remaining);
    var trTotal = num(tr.totalBalance);
    var dbTotal = num(db.remaining);
    if (dbTotal === null && Array.isArray(db.windows)) {
      var dbSum = 0, dbKnown = false;
      db.windows.forEach(function (w) {
        var v = num(w && w.remaining);
        if (v === null && w && num(w.totalAmount) !== null && num(w.usedAmount) !== null) v = Math.max(0, w.totalAmount - w.usedAmount);
        if (v !== null) { dbSum += v; dbKnown = true; }
      });
      if (dbKnown) dbTotal = dbSum;
    }
    var channels = [
      { key: 'workbuddy', name: 'WorkBuddy', value: wb.ok ? wbTotal : null, color: 'var(--ch-workbuddy)' },
      { key: 'qwenwork', name: '千问办公', value: qw.ok ? qwTotal : null, color: 'var(--ch-qwenwork)' },
      { key: 'trae', name: 'Trae', value: tr.ok ? trTotal : null, color: 'var(--ch-trae)' },
      { key: 'doubao', name: '豆包', value: db.ok ? dbTotal : null, color: 'var(--ch-doubao)' },
    ];
    var known = channels.filter(function (c) { return c.value !== null; });
    var total = known.reduce(function (sum, c) { return sum + c.value; }, 0);
    var max = Math.max.apply(null, known.map(function (c) { return c.value; }).concat([1]));
    if (topValue) topValue.textContent = known.length ? fmt(total) : '—';
    if (boardSub) boardSub.textContent = q.fetchedAt ? ('更新于 ' + new Date(q.fetchedAt).toLocaleTimeString()) : '实时额度快照';
    if (bars) {
      bars.innerHTML = channels.map(function (c) {
        var pct = c.value === null ? 0 : Math.max(0, Math.min(100, c.value / max * 100));
        return '<div class="viz-ch" style="--ch-color:' + c.color + '">' +
          '<span class="viz-ch-name"><i class="viz-ch-dot"></i>' + esc(c.name) + '</span>' +
          '<span class="viz-ch-track"><i class="viz-ch-fill" style="width:' + pct.toFixed(1) + '%"></i></span>' +
          '<span class="viz-ch-val">' + (c.value === null ? '—' : fmt(c.value)) + '<span class="viz-ch-pct">' + (c.value !== null && total > 0 ? fmt(c.value / total * 100) + '%' : '') + '</span></span>' +
        '</div>';
      }).join('');
    }
    if (share) {
      share.innerHTML = known.map(function (c) {
        return '<i style="--ch-color:' + c.color + ';width:' + (total > 0 ? (c.value / total * 100).toFixed(2) : '0') + '%" title="' + esc(c.name + ' ' + fmt(c.value)) + '"></i>';
      }).join('');
    }
    if (legend) {
      legend.innerHTML = known.map(function (c) {
        return '<span class="viz-legend-item" style="--ch-color:' + c.color + '"><i class="viz-ch-dot"></i>' + esc(c.name) + ' ' + fmt(total > 0 ? c.value / total * 100 : 0) + '%</span>';
      }).join('');
    }
    var start = new Date(); start.setHours(0, 0, 0, 0);
    var today = (state.history || []).filter(function (h) { return h.at && Date.parse(h.at) >= start.getTime(); });
    var done = today.filter(function (h) { return h.ok === true; }).length;
    var spent = today.reduce(function (sum, h) { return sum + (typeof h.quotaDelta === 'number' ? h.quotaDelta : 0); }, 0);
    var accountCount = num(q.accountCount);
    if (accountCount === null) {
      accountCount = 0;
      [wb, qw, tr, db].forEach(function (entry) {
        if (num(entry.accountCount) !== null) accountCount += entry.accountCount;
        else if (Array.isArray(entry.accounts)) accountCount += entry.accounts.length;
        else if (Array.isArray(entry.sites)) accountCount += entry.sites.length;
        else if (entry.ok) accountCount += 1;
      });
    }
    if ($('vizKpiCredits')) $('vizKpiCredits').textContent = known.length ? fmt(total) : '—';
    if ($('vizKpiRuns')) $('vizKpiRuns').textContent = String(today.length);
    if ($('vizKpiRunsSub')) $('vizKpiRunsSub').textContent = '成功率 ' + (today.length ? fmt(done / today.length * 100) : '—') + '%';
    if ($('vizKpiSpent')) $('vizKpiSpent').textContent = fmt(spent);
    if ($('vizKpiAccounts')) $('vizKpiAccounts').textContent = String(accountCount);
    if ($('vizKpiCreditsSub')) $('vizKpiCreditsSub').textContent = known.length + ' 个通道已返回额度';
    renderVizUsage();
  }

  function renderVizUsage() {
    var sec = $('vizUsageSec');
    if (!sec) return;
    var now = Date.now();
    var start = new Date(); start.setHours(0, 0, 0, 0);
    var cutoff = state.usageRange === 'today' ? start.getTime() : (state.usageRange === '7d' ? now - 7 * 86400000 : 0);
    var map = {};
    (state.history || []).forEach(function (h) {
      var ts = h.at ? Date.parse(h.at) : 0;
      if (cutoff && ts < cutoff) return;
      if (typeof h.quotaDelta !== 'number') return;
      var key = h.route || 'auto';
      map[key] = (map[key] || 0) + h.quotaDelta;
    });
    var entries = Object.keys(map).map(function (k) { return { route: k, spent: map[k] }; });
    if (!entries.length && state.usageStats) {
      var byRoute = state.usageStats.byRoute || state.usageStats.routes || {};
      var raw = Array.isArray(byRoute) ? byRoute : Object.keys(byRoute).map(function (k) { return Object.assign({ route: k }, byRoute[k]); });
      entries = raw.filter(function (r) { return r && (numLike(r.quotaDelta) || numLike(r.spent)); }).map(function (r) {
        return { route: r.route, spent: Number(r.quotaDelta != null ? r.quotaDelta : r.spent) };
      });
    }
    sec.hidden = !entries.length;
    if (!entries.length) return;
    var total = entries.reduce(function (sum, r) { return sum + Number(r.quotaDelta != null ? r.quotaDelta : r.spent); }, 0);
    var colors = ['var(--ch-workbuddy)', 'var(--ch-qwenwork)', 'var(--ch-trae)', 'var(--ch-doubao)', 'var(--accent)'];
    $('vizUsageShare').innerHTML = entries.map(function (r, i) {
      var value = Number(r.quotaDelta != null ? r.quotaDelta : r.spent);
      return '<i style="--ch-color:' + colors[i % colors.length] + ';width:' + (total > 0 ? (value / total * 100).toFixed(2) : '0') + '%"></i>';
    }).join('');
    $('vizUsageLegend').innerHTML = entries.map(function (r, i) {
      var value = Number(r.quotaDelta != null ? r.quotaDelta : r.spent);
      return '<span class="viz-legend-item" style="--ch-color:' + colors[i % colors.length] + '"><i class="viz-ch-dot"></i>' + esc(r.route || 'auto') + ' ' + fmt(total > 0 ? value / total * 100 : 0) + '%</span>';
    }).join('');
    $('vizUsageHint').textContent = state.usageRange === 'today' ? '今日' : (state.usageRange === '7d' ? '近 7 天' : '累计');
  }

  function numLike(v) { return typeof v === 'number' && isFinite(v); }

  function renderUsageTable() {
    var body = $('usageTableBody');
    var foot = $('usageTableFoot');
    var range = state.usageRange || 'today';
    var now = Date.now();
    var startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
    var cutoff = range === 'today' ? startOfToday.getTime() : (range === '7d' ? (now - 7 * 86400000) : 0);

    var map = {};
    (state.history || []).forEach(function (h) {
      var ts = h.at ? Date.parse(h.at) : 0;
      if (cutoff && ts < cutoff) return;
      var key = h.route || 'auto';
      if (!map[key]) map[key] = { route: key, runs: 0, dur: 0, spent: 0, hasSpent: false };
      map[key].runs += 1;
      if (typeof h.durationMs === 'number') map[key].dur += h.durationMs;
      if (typeof h.quotaDelta === 'number') { map[key].spent += h.quotaDelta; map[key].hasSpent = true; }
    });

    var rows = Object.keys(map).map(function (k) { return map[k]; });
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--fg-subtle)">当前区间暂无派单消耗记录</td></tr>';
      foot.innerHTML = '';
      return;
    }
    var totRuns = 0, totDur = 0, totSpent = 0, anySpent = false;
    rows.forEach(function (r) { if (r.hasSpent) { totSpent += r.spent; anySpent = true; } });
    totRuns = rows.reduce(function (sum, r) { return sum + r.runs; }, 0);
    totDur = rows.reduce(function (sum, r) { return sum + r.dur; }, 0);
    body.innerHTML = rows.map(function (r) {
      var share = totSpent > 0 ? Math.max(0, Math.min(100, r.spent / totSpent * 100)) : 0;
      return '<tr>' +
        '<td data-label="通道"><span class="ch">' + esc(r.route) + '</span></td>' +
        '<td data-label="派单" class="num">' + r.runs + '</td>' +
        '<td data-label="总耗时" class="num">' + fmtDur(r.dur) + '</td>' +
        '<td data-label="积分" class="num">' + (r.hasSpent ? fmt(r.spent) : '—') + '</td>' +
        '<td data-label="占比" class="usage-share-cell"><span class="usage-share"><span class="bar"><i style="width:' + share.toFixed(1) + '%"></i></span><span class="num">' + (anySpent && r.hasSpent ? fmt(share) + '%' : '—') + '</span></span></td>' +
      '</tr>';
    }).join('');
    foot.innerHTML = '<tr><td data-label="合计">合计</td><td data-label="派单" class="num">' + totRuns + '</td><td data-label="总耗时" class="num">' + fmtDur(totDur) + '</td><td data-label="积分" class="num">' + (anySpent ? fmt(totSpent) : '—') + '</td><td data-label="占比">' + (anySpent ? '100%' : '—') + '</td></tr>';
  }

  async function refreshQuota(force) {
    $('quotaBtn').disabled = true;
    try {
      var sc = await callServerTool('deepseek_quota', { force: !!force }, 20000);
      if (sc && (sc.workbuddy || sc.qwenwork || sc.trae || sc.doubao || sc.apikey || sc.account)) renderQuota(sc);
      else showToast('额度查询返回为空', 'warn');
    } catch (err) {
      showToast('额度查询失败：' + err.message, 'err');
    } finally {
      $('quotaBtn').disabled = false;
    }
  }

  // Cross-view refresh callbacks consumed by state-bridge (late bound to avoid a cycle).
  services.register('renderHistory', renderHistory)
    .register('renderUsageTable', renderUsageTable)
    .register('renderQuotaViz', renderQuotaViz);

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
    renderHistory: renderHistory,
    renderQuota: renderQuota,
    renderQuotaViz: renderQuotaViz,
    renderVizUsage: renderVizUsage,
    renderUsageTable: renderUsageTable,
    refreshQuota: refreshQuota,
  };
});
