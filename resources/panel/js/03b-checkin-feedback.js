// Module: checkin-feedback — the inline, always-visible result panel for the daily check-in.
//
// Before this module a check-in was reported ONLY through a toast that disappeared after 2.6s,
// and the 15s tool timeout cut a multi-account sweep off before any answer arrived — so
// "nothing happened" and "everything was claimed" looked exactly the same. This module owns
// `#checkinFeedbackBox`: it shows a loading line immediately, then keeps the run's summary plus
// the per-channel / per-account detail (account name, claimed / already / failed, reward amount,
// the concrete error) on screen until the next action.
//
// It parses the backend's REAL answer fields — `claimed` / `already` / `failed` / `routes`
// (checkin_run) and `routes` + `probeRoutes` (checkin_status, probe: true) — and only falls
// back to the older field names when those are absent.
PanelModules.define('checkin-feedback', ['state-bridge'], function (ctx) {
  'use strict';
  var sb = ctx['state-bridge'];
  var $ = sb.$;
  var state = sb.state;
  var esc = sb.esc;
  var fmt = sb.fmt;

  var ROUTE_LABELS = { workbuddy: 'WorkBuddy', trae: 'Trae', doubao: '豆包' };

  function routeLabel(route) { return ROUTE_LABELS[route] || String(route || '未知通道'); }
  function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
  function firstNum() {
    for (var i = 0; i < arguments.length; i++) {
      var v = num(arguments[i]);
      if (v !== null) return v;
    }
    return null;
  }
  function clock(ms) {
    var t = num(ms);
    if (t === null) return '';
    var d = new Date(t);
    return isNaN(d.getTime()) ? '' : d.toLocaleTimeString();
  }

  // ---------- parsing ----------
  // checkin_run answers `routes` as an ARRAY of channel results; checkin_status answers an
  // object keyed by channel. Both are flattened to a list carrying an explicit `route`.
  function routeList(sc) {
    if (!sc || typeof sc !== 'object') return [];
    var routes = sc.routes || sc.results || sc.routeResults;
    if (Array.isArray(routes)) {
      return routes.filter(function (r) { return r && typeof r === 'object'; });
    }
    if (routes && typeof routes === 'object') {
      return Object.keys(routes).map(function (key) {
        var r = routes[key];
        return (r && typeof r === 'object') ? Object.assign({}, r, { route: r.route || key }) : null;
      }).filter(Boolean);
    }
    return [];
  }
  function rowList(entry) {
    return (entry && Array.isArray(entry.rows)) ? entry.rows.filter(function (r) { return r && typeof r === 'object'; }) : [];
  }
  function rowState(row) {
    var s = String((row && row.status) || '').toLowerCase();
    if (s === 'claimed' || s === 'new' || s === 'newly_claimed' || row.claimed === true) return 'claimed';
    if (s === 'failed' || s === 'failure' || s === 'error') return 'failed';
    if (s === 'already' || s === 'signed' || s === 'done' || s === 'checked_in' || s === 'checked-in' || row.checkedIn === true) return 'already';
    if (s === 'disabled') return 'disabled';
    if (s === 'unavailable') return 'unavailable';
    return 'pending';
  }

  /**
   * The three counters a check-in run reports. The backend's own `claimed` / `already` /
   * `failed` win; per-channel results and finally the per-account rows are only used to fill
   * a counter the top-level answer left out.
   */
  function checkinCounts(sc) {
    sc = sc || {};
    var src = (sc.summary && typeof sc.summary === 'object' ? sc.summary : null) ||
      (sc.stats && typeof sc.stats === 'object' ? sc.stats : null) || sc;
    var claimed = firstNum(src.claimed, src.claimedCount, src.newClaims, src.newlyClaimed, src.newlyCheckedIn);
    var already = firstNum(src.already, src.alreadyCount, src.alreadyCheckedIn, src.alreadyChecked);
    var failed = firstNum(src.failed, src.failedCount, src.failures);

    if (claimed === null || already === null || failed === null) {
      var sumC = 0, sumA = 0, sumF = 0, seen = false;
      routeList(sc).forEach(function (entry) {
        var ec = firstNum(entry.claimed, entry.claimedCount);
        var ea = firstNum(entry.already, entry.alreadyCount);
        var ef = firstNum(entry.failed, entry.failedCount);
        if (ec === null && ea === null && ef === null) return;
        seen = true;
        sumC += ec || 0; sumA += ea || 0; sumF += ef || 0;
      });
      if (seen) {
        if (claimed === null) claimed = sumC;
        if (already === null) already = sumA;
        if (failed === null) failed = sumF;
      }
    }

    if (claimed === null && already === null && failed === null) {
      var rowC = 0, rowA = 0, rowF = 0, any = false;
      routeList(sc).forEach(function (entry) {
        // An older answer can carry the per-account row directly in the channel entry
        // (`results: [{ status: 'claimed' }]`) instead of nesting it under `rows`.
        var rows = rowList(entry);
        if (!rows.length && (entry.status !== undefined || entry.checkedIn !== undefined || entry.claimed !== undefined)) rows = [entry];
        rows.forEach(function (row) {
          any = true;
          var st = rowState(row);
          if (st === 'claimed') rowC += 1;
          else if (st === 'failed') rowF += 1;
          else if (st === 'already') rowA += 1;
        });
      });
      if (any) { claimed = rowC; already = rowA; failed = rowF; }
    }

    return { claimed: claimed, already: already, failed: failed };
  }

  function summaryText(sc) {
    var c = checkinCounts(sc);
    var parts = [];
    if (c.claimed !== null) parts.push('新领取 ' + c.claimed);
    if (c.already !== null) parts.push('已签 ' + c.already);
    if (c.failed !== null) parts.push('失败 ' + c.failed);
    if (!parts.length) return '签到完成';
    return '签到完成：' + parts.join(' · ');
  }

  function statusRouteMap(sc) {
    var routes = sc && sc.routes;
    if (routes && typeof routes === 'object' && !Array.isArray(routes)) return routes;
    return {};
  }

  function probeSummary(sc) {
    var routes = statusRouteMap(sc);
    var keys = Object.keys(routes);
    if (!keys.length) return '未取得签到状态';
    var done = 0, total = 0;
    keys.forEach(function (k) {
      var r = routes[k] || {};
      done += firstNum(r.doneCount) || 0;
      total += firstNum(r.totalCount) || 0;
    });
    var pending = Array.isArray(sc.pendingRoutes)
      ? sc.pendingRoutes.length
      : keys.filter(function (k) { return !(routes[k] && routes[k].done === true); }).length;
    return '已签 ' + done + ' / ' + total + ' · ' + (pending ? ('待签 ' + pending + ' 个通道') : '全部通道已签');
  }

  // ---------- rendering ----------
  var ROW_META = {
    claimed: { text: '新领取', cls: 'tag--ok', dot: 'dot--ok' },
    already: { text: '已签', cls: 'tag--ok', dot: 'dot--ok' },
    pending: { text: '待签', cls: 'tag--warn', dot: 'dot--warn' },
    failed: { text: '失败', cls: 'tag--err', dot: 'dot--err' },
    disabled: { text: '无活动', cls: '', dot: '' },
    unavailable: { text: '未配置', cls: '', dot: '' },
  };

  function rewardText(row) {
    var v = firstNum(row.rewardAmount, row.credit);
    if (v === null) return '';
    return (v > 0 ? '+' : '') + fmt(v) + ' 积分';
  }

  function rowsHtml(entry) {
    var rows = rowList(entry);
    if (!rows.length) return '';
    return '<ul class="ckfb-rows">' + rows.map(function (row) {
      var meta = ROW_META[rowState(row)] || ROW_META.pending;
      var reward = rewardText(row);
      return '<li class="ckfb-row">' +
        '<span class="ckfb-acct">' + esc(row.accountName || row.accountId || '账号') + '</span>' +
        '<span class="tag ' + meta.cls + '"><i class="dot ' + meta.dot + '" aria-hidden="true"></i>' + meta.text + '</span>' +
        '<span class="num ckfb-reward">' + esc(reward) + '</span>' +
        (row.error ? '<span class="ckfb-err">' + esc(String(row.error)) + '</span>' : '') +
      '</li>';
    }).join('') + '</ul>';
  }

  function routeHtml(entry) {
    var claimed = firstNum(entry.claimed, entry.claimedCount);
    var already = firstNum(entry.already, entry.alreadyCount);
    var failed = firstNum(entry.failed, entry.failedCount);
    var doneCount = firstNum(entry.doneCount);
    var totalCount = firstNum(entry.totalCount);
    var counters = '';
    if (claimed !== null || already !== null || failed !== null) {
      counters = '新领 ' + (claimed || 0) + ' · 已签 ' + (already || 0) + ' · 失败 ' + (failed || 0);
    } else if (doneCount !== null || totalCount !== null) {
      counters = (doneCount || 0) + ' / ' + (totalCount || 0) + ' 已签';
    }
    var duration = num(entry.durationMs);
    var rows = rowList(entry);
    // Per-account rows already render their own `row.error`. Repeating the same sentence in
    // the channel header would show it twice, so the header error is a FALLBACK for channels
    // with no rows at all (e.g. an unavailable connector).
    var err = rows.length ? '' : (entry.error || entry.lastError || '');
    return '<div class="ckfb-route">' +
      '<div class="ckfb-route-hd">' +
        '<span class="ckfb-route-name">' + esc(routeLabel(entry.route)) + '</span>' +
        (counters ? '<span class="tag tag--mono">' + esc(counters) + '</span>' : '') +
        '<span class="sp"></span>' +
        (duration !== null ? '<span class="num ckfb-dur">' + (Math.round(duration / 100) / 10) + 's</span>' : '') +
      '</div>' +
      (err ? '<p class="ckfb-err">' + esc(String(err)) + '</p>' : '') +
      rowsHtml(entry) +
    '</div>';
  }

  function detailEntries(sc, isProbe) {
    if (isProbe) {
      var probe = sc && sc.probeRoutes;
      if (probe && typeof probe === 'object' && !Array.isArray(probe) && Object.keys(probe).length) {
        return Object.keys(probe).map(function (key) {
          var r = probe[key] || {};
          return Object.assign({}, r, { route: r.route || key });
        });
      }
    }
    return routeList(sc);
  }

  function resultHtml(fb) {
    var sc = fb.sc || {};
    var isProbe = fb.kind === 'probe';
    var counts = checkinCounts(sc);
    var ok = sc.ok !== false && !(counts.failed > 0);
    var summary = isProbe ? probeSummary(sc) : summaryText(sc);
    var entries = detailEntries(sc, isProbe);
    return '<div class="ckfb ckfb--' + (ok ? 'ok' : 'err') + '" role="status">' +
      '<div class="ckfb-hd">' +
        '<span class="ckfb-title">' + (isProbe ? '实时检测结果' : '本次签到结果') + '</span>' +
        '<span class="ckfb-sum">' + esc(summary) + '</span>' +
        '<span class="sp"></span>' +
        '<span class="num ckfb-time">' + esc(clock(fb.at)) + '</span>' +
      '</div>' +
      (entries.length ? '<div class="ckfb-routes">' + entries.map(routeHtml).join('') + '</div>' : '') +
      (isProbe && sc.error ? '<p class="ckfb-err">' + esc(String(sc.error)) + '</p>' : '') +
    '</div>';
  }

  function loadingHtml(fb) {
    return '<div class="ckfb ckfb--loading" role="status" aria-live="polite">' +
      '<div class="bar bar--indeterminate"><i></i></div>' +
      '<div class="ckfb-hd"><span class="dot dot--live" aria-hidden="true"></span>' +
      '<span class="ckfb-sum">' + esc(fb.text || '正在处理…') + '</span>' +
      '<span class="sp"></span><span class="num ckfb-time">' + esc(clock(fb.at)) + '</span></div>' +
    '</div>';
  }

  function errorHtml(fb) {
    return '<div class="ckfb ckfb--err" role="status">' +
      '<div class="ckfb-hd"><span class="ckfb-title">' + (fb.kind === 'probe' ? '检测失败' : '签到失败') + '</span>' +
      '<span class="sp"></span><span class="num ckfb-time">' + esc(clock(fb.at)) + '</span></div>' +
      '<p class="ckfb-err">' + esc(fb.error || '未知错误') + '</p>' +
    '</div>';
  }

  function render() {
    var box = $('checkinFeedbackBox');
    if (!box) return;
    var fb = state.checkinFeedback;
    if (!fb) { box.innerHTML = ''; box.hidden = true; return; }
    box.hidden = false;
    if (fb.loading) { box.innerHTML = loadingHtml(fb); return; }
    if (fb.error) { box.innerHTML = errorHtml(fb); return; }
    box.innerHTML = resultHtml(fb);
  }

  // ---------- lifecycle ----------
  function begin(kind, text) {
    state.checkinFeedback = { kind: kind || 'run', loading: true, text: text || '', at: Date.now() };
    render();
  }
  function finish(kind, sc) {
    state.checkinFeedback = {
      kind: kind || 'run',
      loading: false,
      sc: sc || {},
      at: firstNum(sc && sc.checkedAtMs) || Date.now(),
    };
    render();
  }
  function fail(err, kind) {
    state.checkinFeedback = {
      kind: kind || 'run',
      loading: false,
      error: String((err && err.message) || err || '未知错误'),
      at: Date.now(),
    };
    render();
  }

  return {
    begin: begin,
    finish: finish,
    fail: fail,
    render: render,
    checkinCounts: checkinCounts,
    summaryText: summaryText,
    probeSummary: probeSummary,
    routeList: routeList,
    rowState: rowState,
  };
});
