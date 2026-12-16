// Module: usage-viz — per-model cost/performance profile and the usage KPI sub-metrics.
//
// The usage view used to stop at "per-channel totals": which model actually burns the credits,
// how often it fails and how long it takes was invisible. This module adds the
// 「模型性价比画像」 table (`#modelPerfSection` / `#modelPerfBody`) plus the two KPI sub-lines
// the strip was missing (average credits per dispatch, active accounts per channel).
//
// Two sources are merged: the backend's `state.usageStats` (`byRoute[r].byModel[m]`, cumulative)
// and the local `state.history` (authoritative for the selected range). History wins for the
// selected range; a model the backend knows about but history does not still gets a row.
PanelModules.define('usage-viz', ['state-bridge', 'dispatch'], function (ctx) {
  'use strict';
  var sb = ctx['state-bridge'];
  var $ = sb.$;
  var state = sb.state;
  var services = sb.services;
  var esc = sb.esc;
  var fmt = sb.fmt;
  var fmtDur = sb.fmtDur;
  var routeById = ctx['dispatch'].routeById;

  var ROUTE_LABELS = { workbuddy: 'WorkBuddy', qwenwork: '千问办公', trae: 'Trae', doubao: '豆包', apikey: '官方 API Key', account: '官方账号', auto: '自动' };
  var CHANNEL_KEYS = ['workbuddy', 'qwenwork', 'trae', 'doubao'];

  function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
  function routeLabel(route) {
    var r = routeById(route);
    return ROUTE_LABELS[route] || (r && r.displayName) || route || 'auto';
  }
  function keyOf(route, model) { return (route || 'auto') + '\u0000' + (model || 'unknown'); }

  function emptyRow() {
    return { route: '', model: '', runs: 0, ok: 0, durationMs: 0, durationRuns: 0, spent: 0, spentRuns: 0 };
  }
  function addRun(row, entry) {
    row.runs += 1;
    if (entry.ok === true) row.ok += 1;
    var dur = num(entry.durationMs);
    if (dur !== null && dur >= 0) { row.durationMs += dur; row.durationRuns += 1; }
    var spent = num(entry.quotaDelta);
    if (spent !== null) { row.spent += spent; row.spentRuns += 1; }
  }

  function rangeCutoff(range) {
    var now = Date.now();
    if (range === 'today') {
      var start = new Date();
      start.setHours(0, 0, 0, 0);
      return start.getTime();
    }
    if (range === '7d') return now - 7 * 86400000;
    return 0;
  }

  function historyRows(cutoff) {
    var map = {};
    (state.history || []).forEach(function (h) {
      if (!h || typeof h !== 'object') return;
      var ts = h.at ? Date.parse(h.at) : 0;
      if (cutoff && ts && ts < cutoff) return;
      var key = keyOf(h.route, h.model);
      if (!map[key]) {
        map[key] = emptyRow();
        map[key].route = h.route || 'auto';
        map[key].model = h.model || 'unknown';
      }
      addRun(map[key], h);
    });
    return map;
  }

  function statsRows() {
    var out = {};
    var stats = state.usageStats;
    if (!stats || typeof stats !== 'object') return out;
    var byRoute = (stats.byRoute && typeof stats.byRoute === 'object' ? stats.byRoute : null) ||
      (stats.routes && typeof stats.routes === 'object' ? stats.routes : null) || stats;
    Object.keys(byRoute).forEach(function (route) {
      var routeStats = byRoute[route];
      if (!routeStats || typeof routeStats !== 'object') return;
      var byModel = routeStats.byModel && typeof routeStats.byModel === 'object' ? routeStats.byModel : null;
      if (byModel) {
        Object.keys(byModel).forEach(function (model) {
          var m = byModel[model];
          if (!m || typeof m !== 'object') return;
          var row = emptyRow();
          row.route = routeStats.route || route;
          row.model = model;
          row.runs = num(m.runs) || 0;
          row.ok = num(m.succeeded) || 0;
          row.durationMs = num(m.totalDurationMs) || 0;
          row.durationRuns = row.runs;
          row.spent = num(m.totalQuotaSpent) || 0;
          row.spentRuns = row.runs;
          out[keyOf(row.route, row.model)] = row;
        });
        return;
      }
      // A route without a per-model breakdown still earns one line instead of vanishing.
      if (num(routeStats.runs) > 0) {
        var single = emptyRow();
        single.route = routeStats.route || route;
        single.model = '（全部模型）';
        single.runs = num(routeStats.runs) || 0;
        single.ok = num(routeStats.succeeded) || 0;
        single.durationMs = num(routeStats.totalDurationMs) || 0;
        single.durationRuns = single.runs;
        single.spent = num(routeStats.totalQuotaSpent) || 0;
        single.spentRuns = single.runs;
        out[keyOf(single.route, single.model)] = single;
      }
    });
    return out;
  }

  /** Every (route, model) pair, the selected range's history taking precedence over the backend totals. */
  function collectModelRows() {
    var fromHistory = historyRows(rangeCutoff(state.usageRange || 'today'));
    var fromStats = statsRows();
    var rows = Object.keys(fromHistory).map(function (k) { return fromHistory[k]; });
    Object.keys(fromStats).forEach(function (k) {
      if (fromHistory[k]) return;
      rows.push(fromStats[k]);
    });
    rows.sort(function (a, b) {
      if (b.spent !== a.spent) return b.spent - a.spent;
      if (b.runs !== a.runs) return b.runs - a.runs;
      return a.model < b.model ? -1 : (a.model > b.model ? 1 : 0);
    });
    return rows;
  }

  function successRate(row) {
    return row.runs > 0 ? Math.max(0, Math.min(100, row.ok / row.runs * 100)) : 0;
  }
  function avgDuration(row) {
    return row.durationRuns > 0 ? row.durationMs / row.durationRuns : null;
  }
  function avgSpent(row) {
    return row.runs > 0 ? row.spent / row.runs : null;
  }

  function renderModelPerf() {
    var body = $('modelPerfBody');
    if (!body) return;
    var hint = $('modelPerfHint');
    var rows = collectModelRows();
    var rangeLabel = state.usageRange === '7d' ? '近 7 天' : (state.usageRange === 'all' ? '累计' : '今日');
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--fg-subtle)">当前区间暂无按模型的派单记录</td></tr>';
      if (hint) hint.textContent = rangeLabel + ' · 暂无数据';
      return;
    }
    var fromHistory = Object.keys(historyRows(rangeCutoff(state.usageRange || 'today'))).length > 0;
    body.innerHTML = rows.map(function (row) {
      var pct = successRate(row);
      var barCls = pct < 50 ? ' bar--err' : (pct < 80 ? ' bar--warn' : ' bar--ok');
      var avg = avgDuration(row);
      var per = avgSpent(row);
      return '<tr>' +
        '<td data-label="模型"><span class="mono perf-model">' + esc(row.model) + '</span></td>' +
        '<td data-label="通道"><span class="ch">' + esc(routeLabel(row.route)) + '</span></td>' +
        '<td data-label="派单" class="num">' + row.runs + '</td>' +
        '<td data-label="成功率" class="usage-share-cell"><span class="usage-share"><span class="bar' + barCls + '"><i style="width:' +
          pct.toFixed(1) + '%"></i></span><span class="num">' + (row.runs ? fmt(pct) + '%' : '—') + '</span></span></td>' +
        '<td data-label="平均耗时" class="num">' + (avg === null ? '—' : fmtDur(avg)) + '</td>' +
        '<td data-label="均耗积分" class="num">' + (per === null ? '—' : fmt(per)) + '</td>' +
        '<td data-label="累计积分" class="num">' + (row.spentRuns ? fmt(row.spent) : '—') + '</td>' +
      '</tr>';
    }).join('');
    if (hint) {
      hint.textContent = rangeLabel + ' · ' + rows.length + ' 个模型' + (fromHistory ? '' : ' · 来自服务端累计');
    }
  }

  // ---------- KPI sub-metrics ----------
  function channelAccountCount(entry) {
    if (!entry || typeof entry !== 'object') return null;
    if (num(entry.accountCount) !== null) return entry.accountCount;
    if (Array.isArray(entry.accounts) && entry.accounts.length) return entry.accounts.length;
    if (Array.isArray(entry.sites) && entry.sites.length) return entry.sites.length;
    if (Array.isArray(entry.live) && entry.live.length) return entry.live.length;
    if (entry.ok) return 1;
    return null;
  }

  function renderAccountKpiSub() {
    var el = $('vizKpiAccountsSub');
    if (!el) return;
    var q = state.quota;
    if (!q) { el.textContent = ''; return; }
    var parts = [];
    CHANNEL_KEYS.forEach(function (key) {
      var entry = q[key];
      if (!entry || !entry.ok) return;
      var count = channelAccountCount(entry);
      if (count === null) return;
      parts.push(routeLabel(key) + ' ' + count);
    });
    el.textContent = parts.length ? parts.join(' · ') : '暂无已登录通道';
  }

  function renderSpentKpiSub() {
    var el = $('vizKpiSpentSub');
    if (!el) return;
    var cutoff = rangeCutoff('today');
    var runs = 0, spent = 0, spentRuns = 0;
    (state.history || []).forEach(function (h) {
      if (!h || typeof h !== 'object') return;
      var ts = h.at ? Date.parse(h.at) : 0;
      if (cutoff && ts && ts < cutoff) return;
      runs += 1;
      var v = num(h.quotaDelta);
      if (v !== null) { spent += v; spentRuns += 1; }
    });
    if (!spentRuns) {
      var stats = state.usageStats;
      var byRoute = stats && (stats.byRoute || stats.routes || stats);
      if (byRoute && typeof byRoute === 'object') {
        Object.keys(byRoute).forEach(function (k) {
          var r = byRoute[k];
          if (!r || typeof r !== 'object') return;
          var tr = num(r.todayRuns);
          var ts = num(r.todayQuotaSpent);
          if (tr === null || ts === null) return;
          runs += tr;
          spent += ts;
          spentRuns += tr;
        });
      }
    }
    el.textContent = spentRuns > 0 ? ('均耗 ' + fmt(spent / spentRuns) + ' 积分/次') : (runs ? '本次区间无积分记录' : '');
  }

  function renderUsageKpiSubs() {
    renderSpentKpiSub();
    renderAccountKpiSub();
  }

  function renderUsageViz() {
    renderModelPerf();
    renderUsageKpiSubs();
  }

  // Late-bound so state-bridge / init can refresh without depending on this module directly.
  services.register('renderModelPerf', renderModelPerf)
    .register('renderUsageKpiSubs', renderUsageKpiSubs)
    .register('renderUsageViz', renderUsageViz);

  return {
    collectModelRows: collectModelRows,
    renderModelPerf: renderModelPerf,
    renderUsageKpiSubs: renderUsageKpiSubs,
    renderUsageViz: renderUsageViz,
  };
});
