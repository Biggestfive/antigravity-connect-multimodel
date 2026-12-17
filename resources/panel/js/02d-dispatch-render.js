// Module: dispatch-render — history / results rendering and the Tab 3 quota + usage views.
//
// Split out of 02-dispatch.js so the dispatch core (route/model selection, prompt building,
// run flow and live jobs) stays well under the panel's 900-line red line. This module owns
// the read-only renderers for dispatch results: recent history, quota pools, the quota
// visualization, the usage table, plus the quota fetch. It depends on `state-bridge` and
// `dispatch` and only consumes their explicitly exported APIs (no undeclared globals).
PanelModules.define('dispatch-render', ['state-bridge', 'dispatch'], function (ctx) {
  'use strict';
  var sb = ctx['state-bridge'];
  var $ = sb.$;
  var state = sb.state;
  var services = sb.services;
  var callServerTool = sb.callServerTool;
  var esc = sb.esc;
  var fmt = sb.fmt;
  var fmtTok = sb.fmtTok;
  var fmtDur = sb.fmtDur;
  var fmtDate = sb.fmtDate;
  var showToast = sb.showToast;
  var dispatch = ctx['dispatch'];
  var routeById = dispatch.routeById;
  var renderRoutePills = dispatch.renderRoutePills;
  var updatePreview = dispatch.updatePreview;
  var badgesHtml = dispatch.badgesHtml;

  function recentJobOf(jobId) {
    var list = Array.isArray(state.recentJobs) ? state.recentJobs : [];
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].jobId === jobId) return list[i];
    return null;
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

  function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }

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
    .register('renderQuotaViz', renderQuotaViz)
    .register('refreshQuota', refreshQuota);

  return {
    renderHistory: renderHistory,
    renderQuota: renderQuota,
    renderQuotaViz: renderQuotaViz,
    renderVizUsage: renderVizUsage,
    renderUsageTable: renderUsageTable,
    refreshQuota: refreshQuota,
  };
});
