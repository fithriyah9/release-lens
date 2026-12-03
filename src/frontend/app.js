'use strict';

// ReleaseLens Custom UI (project page + issue panel).
// Plain JS on top of the official @forge/bridge package: entry.js
// (bundled with this file by esbuild — see package.json "build")
// loads the package and hands it to boot() below. All data comes from
// the backend resolver; every number rendered here was computed by
// the deterministic rule engine in src/rules.js — this file only
// displays it.

(function () {
  // --- Forge bridge access (round 3) --------------------------------
  // The UI talks to Jira ONLY through the official @forge/bridge
  // package (invoke / view.getContext), bundled by esbuild — the
  // configuration Atlassian documents and ships in its templates.
  // entry.js requires the package LAZILY, only after the host
  // transport global (window.__bridge, provided by the platform's
  // serving layer) is present, because the package captures
  // __bridge.callBridge at import time and throws if it is absent
  // (out/invoke/invoke.js, out/bridge.js in @forge/bridge 7.4.0).
  //
  // History, so nobody re-walks it: round 1 treated window.__bridge
  // as the package API (bridge.invoke — a method that does not exist;
  // the global is only { callBridge, __SEMVER }). Round 2 called the
  // raw transport (callBridge) directly, which reaches the resolver
  // fine in a controlled host — but live Jira pages still failed with
  // "Failed to establish ready state with product". That error is
  // raised INSIDE the bridge transport: every callBridge first awaits a
  // one-shot ready race (host answers the bridge's "__ready" request,
  // or the race times out after 20 s and the bridge is dead for the
  // life of the page — later calls reject with the same cached
  // error). A page reload is the only way to start a fresh race, so
  // boot() below retries a ready-state failure with ONE bounded
  // reload (see handleLoadFailure); a second failure renders the
  // honest error instead of looping.
  //
  // Round 5: index.html used to load a MANUAL copy of
  // global-bridge.js before the bundle — a deviation the official
  // templates do NOT have (the platform's serving layer provides
  // window.__bridge itself). The round-4 bisection (live ctx decode
  // + structural diff vs the official template) named that tag
  // suspect #1: two GlobalBridge bootstraps racing one ready
  // handshake. The tag is removed; transport is now purely the
  // platform's, as in the templates.
  var bridgePkg = null;
  var hooks = { storage: null, reload: null };

  function invoke(functionKey, payload) {
    return bridgePkg.invoke(functionKey, payload);
  }

  function getContext() {
    return bridgePkg.view.getContext();
  }

  // --- Ready-state reload retry --------------------------------------
  // sessionStorage marks the retry so a persistent failure cannot
  // loop forever; the mark expires after 10 minutes so a later,
  // unrelated visit gets one fresh retry again.
  var RETRY_KEY = 'releaseLens.bridgeRetryAt';
  var RETRY_WINDOW_MS = 10 * 60 * 1000;

  function retryMarkAge() {
    try {
      if (!hooks.storage) return null;
      var raw = hooks.storage.getItem(RETRY_KEY);
      if (!raw) return null;
      var at = parseInt(raw, 10);
      return isNaN(at) ? null : Date.now() - at;
    } catch (e) {
      return null;
    }
  }

  function markRetry() {
    try {
      if (hooks.storage) hooks.storage.setItem(RETRY_KEY, String(Date.now()));
    } catch (e) { /* storage is best-effort */ }
  }

  function clearRetry() {
    try {
      if (hooks.storage) hooks.storage.removeItem(RETRY_KEY);
    } catch (e) { /* storage is best-effort */ }
  }

  function isReadyStateError(err) {
    return !!err && typeof err.message === 'string' &&
      err.message.indexOf('Failed to establish ready state') !== -1;
  }

  // Central load-failure path. A ready-state failure with no fresh
  // retry mark reloads the page once (a fresh bridge race); anything
  // else — or a second ready-state failure — renders the honest
  // error. Returns true when a reload was triggered.
  function handleLoadFailure(err) {
    if (isReadyStateError(err)) {
      var age = retryMarkAge();
      if (age === null || age > RETRY_WINDOW_MS) {
        markRetry();
        setHtml('<h1>ReleaseLens</h1><p class="muted">Connecting to Jira…</p>');
        if (hooks.reload) {
          hooks.reload();
          return true;
        }
      }
    }
    showError('Failed to load: ' + errText(err));
    return false;
  }

  // The root element MUST be looked up lazily, at render time. This
  // script is a classic script in <head>, so it executes BEFORE the
  // parser reaches <main id="app"> in <body>: a getElementById captured
  // at script-evaluation time is null forever, and every render through
  // that null threw inside a promise callback — leaving the static
  // "Loading ReleaseLens…" text on screen forever (root cause of the
  // clean-site hang found 2026-12-04; the backend resolver was healthy,
  // only the render path was dead). Never cache the element.
  function rootEl() {
    return document.getElementById('app');
  }

  function setHtml(html) {
    var el = rootEl() || document.body;
    if (el) el.innerHTML = html;
  }

  function showError(message) {
    setHtml('<h1>ReleaseLens</h1><p class="error">' + esc(message) + '</p>');
  }

  // A resolver call that never settles must still end in a readable
  // state, not an eternal spinner.
  var LOAD_TIMEOUT_MS = 60000;
  function withTimeout(promise, label) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        reject(new Error(label + ' did not answer within ' +
          Math.round(LOAD_TIMEOUT_MS / 1000) +
          ' seconds. Reload the page to try again.'));
      }, LOAD_TIMEOUT_MS);
      promise.then(
        function (v) { clearTimeout(timer); resolve(v); },
        function (e) { clearTimeout(timer); reject(e); }
      );
    });
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function verdictClass(verdict) {
    if (verdict === 'GO') return 'go';
    if (verdict === 'NO-GO') return 'nogo';
    return 'warn';
  }

  function fmtDate(ms) {
    var d = new Date(ms);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) +
      ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }

  // Simple SVG line chart of the score trend. X is time-proportional,
  // Y is the 0-100 score; a dashed line marks the gate threshold.
  function trendSvg(points, threshold) {
    if (!points || points.length === 0) {
      return '<p class="muted">No evaluations stored yet.</p>';
    }
    var W = 680, H = 180, PL = 30, PR = 14, PT = 12, PB = 24;
    var iw = W - PL - PR, ih = H - PT - PB;
    var t0 = points[0].evaluatedAt, t1 = points[points.length - 1].evaluatedAt;
    var span = Math.max(t1 - t0, 1);
    function x(p, i) {
      return points.length === 1 ? PL + iw / 2 : PL + ((p.evaluatedAt - t0) / span) * iw;
    }
    function y(score) { return PT + ih - (score / 100) * ih; }
    var parts = [];
    parts.push('<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Readiness score trend">');
    [0, 50, 100].forEach(function (g) {
      parts.push('<line x1="' + PL + '" y1="' + y(g) + '" x2="' + (W - PR) + '" y2="' + y(g) + '" stroke="#dfe1e6" stroke-width="1"/>');
      parts.push('<text x="2" y="' + (y(g) + 4) + '">' + g + '</text>');
    });
    if (typeof threshold === 'number') {
      parts.push('<line x1="' + PL + '" y1="' + y(threshold) + '" x2="' + (W - PR) + '" y2="' + y(threshold) + '" stroke="#c9372c" stroke-width="1" stroke-dasharray="5 4"/>');
      parts.push('<text x="' + (W - PR - 118) + '" y="' + (y(threshold) - 5) + '">gate threshold ' + threshold + '</text>');
    }
    var line = points.map(function (p, i) { return x(p, i).toFixed(1) + ',' + y(p.score).toFixed(1); }).join(' ');
    if (points.length > 1) {
      parts.push('<polyline points="' + line + '" fill="none" stroke="#0052cc" stroke-width="2"/>');
    }
    points.forEach(function (p, i) {
      parts.push('<circle cx="' + x(p, i).toFixed(1) + '" cy="' + y(p.score).toFixed(1) + '" r="3.5" fill="#0052cc"><title>' + esc(fmtDate(p.evaluatedAt)) + ' — score ' + p.score + ' (' + esc(p.verdict) + ')</title></circle>');
    });
    var last = points[points.length - 1];
    parts.push('<text x="' + Math.max(PL, x(last, points.length - 1) - 14) + '" y="' + Math.max(10, y(last.score) - 9) + '">' + last.score + '</text>');
    parts.push('<text x="' + PL + '" y="' + (H - 6) + '">' + esc(fmtDate(t0)) + '</text>');
    if (points.length > 1) {
      parts.push('<text x="' + (W - PR - 92) + '" y="' + (H - 6) + '">' + esc(fmtDate(t1)) + '</text>');
    }
    parts.push('</svg>');
    return parts.join('');
  }

  function trendSummary(trend) {
    if (!trend || trend.evaluations < 2) {
      return 'Trend needs at least two evaluations — this is the first stored snapshot.';
    }
    var slope = trend.slopePerDay == null ? '' :
      ' · slope ' + (trend.slopePerDay > 0 ? '+' : '') + Math.round(trend.slopePerDay * 10) / 10 + ' pts/day';
    return 'Direction: <strong>' + esc(trend.direction) + '</strong> · delta ' +
      (trend.delta > 0 ? '+' : '') + trend.delta + ' since the previous evaluation · based on ' +
      trend.evaluations + ' evaluations' + slope + '.';
  }

  function renderProjectPage(data) {
    if (!data) {
      showError('The ReleaseLens backend returned no data.');
      return;
    }
    if (data.error) {
      setHtml('<h1>ReleaseLens</h1><p class="error">' + esc(data.error) + '</p>');
      return;
    }
    if (!data.versionName) {
      setHtml('<h1>ReleaseLens</h1><p>' + esc(data.message || 'Nothing to show yet.') + '</p>');
      return;
    }
    var html = '';
    html += '<h1>ReleaseLens — ' + esc(data.projectKey) + '</h1>';
    html += '<div><label>Fix version</label><select id="version-select">';
    data.versions.forEach(function (v) {
      html += '<option value="' + esc(v) + '"' + (v === data.versionName ? ' selected' : '') + '>' + esc(v) + '</option>';
    });
    html += '</select></div>';

    html += '<div class="head"><div class="score">' + data.score + '<small>/100</small></div>' +
      '<div><span class="badge ' + verdictClass(data.verdict) + '">' + esc(data.verdict) + '</span>' +
      '<div class="muted small" style="margin-top:6px">' + data.issueCount + ' issues in this version · ' +
      data.fails + ' failing rules · ' + data.warns + ' warnings · evaluated ' + esc(fmtDate(Date.parse(data.evaluatedAt))) + '</div></div></div>';

    html += '<h2>Readiness trend — ' + esc(data.versionName) + '</h2>';
    html += trendSvg(data.trend.points, data.gate.threshold);
    html += '<p>' + trendSummary(data.trend) + '</p>';

    html += '<h2>Blockers (' + data.violations.length + ')</h2>';
    if (data.violations.length === 0) {
      html += '<p>No rule violations. Nothing holds this release.</p>';
    } else {
      html += '<table><thead><tr><th>Severity</th><th>Issue</th><th>Rule</th><th>Evidence</th></tr></thead><tbody>';
      data.violations.forEach(function (v) {
        html += '<tr><td><span class="chip ' + (v.severity === 'fail' ? 'fail' : 'warn') + '">' + esc(v.severity.toUpperCase()) + '</span></td>' +
          '<td>' + esc(v.issueKey || '—') + '</td><td><code>' + esc(v.rule) + '</code></td><td>' + esc(v.message) + '</td></tr>';
      });
      html += '</tbody></table>';
    }

    html += '<div class="card ' + (data.gate.gateBlocked ? 'blocked' : 'open') + '">';
    html += '<strong>Acting gate: ' + (data.gate.gateBlocked ? 'RELEASE HELD' : 'release open') + '</strong>' +
      ' <span class="muted">(threshold ' + data.gate.threshold + ')</span>';
    data.gate.blockedTransitions.forEach(function (bt) {
      html += '<p>' + esc(bt.reason) + '</p>';
    });
    if (data.gateExecution) {
      var created = data.gateExecution.created || [];
      var skipped = data.gateExecution.skipped || [];
      var errors = data.gateExecution.errors || [];
      if (created.length) {
        html += '<p>Follow-up issues created by the gate:</p><ul>' + created.map(function (c) {
          return '<li>' + esc(c.followUpKey) + (c.sourceIssueKey ? ' for ' + esc(c.sourceIssueKey) : ' (release-level)') + '</li>';
        }).join('') + '</ul>';
      }
      if (skipped.length) {
        html += '<p class="muted small">' + skipped.length + ' follow-up(s) already existed — not duplicated.</p>';
      }
      if (errors.length) {
        html += '<p class="error small">' + errors.length + ' follow-up(s) failed to create — see Forge logs.</p>';
      }
    }
    html += '</div>';

    html += '<h2>Confluence checklist</h2>';
    if (data.checklist.found) {
      html += '<p>Checklist page found: <strong>' + esc(data.checklist.title || 'Release checklist') + '</strong>.</p>';
    } else if (data.checklist.available) {
      html += '<p>No Confluence checklist page found for this version — the gate treats the checklist as missing.</p>';
    } else {
      html += '<p>Confluence is not available on this site, so no checklist page can be verified — the gate treats the checklist as missing.</p>';
    }

    html += '<h2>Teamwork Graph evidence</h2>';
    if (data.graph && data.graph.available && data.graph.coverage) {
      var cov = data.graph.coverage;
      html += '<p>Assignee coverage read from the Teamwork Graph (assigned-work traversal) for ' +
        data.graph.queriedAssignees + ' assignee(s): <strong>' + cov.covered.length + ' of ' + cov.checked +
        ' open assigned issues confirmed</strong>.' +
        (cov.uncovered.length ? ' Not connected in the graph: ' + cov.uncovered.map(esc).join(', ') + ' — see the warnings above.' : ' Every open assigned issue is connected to its assignee.') +
        '</p>';
    } else {
      html += '<p class="muted">Teamwork Graph evidence was not available for this evaluation' +
        (data.graph && data.graph.note ? ' (' + esc(data.graph.note) + ')' : '') +
        ' — the graph rule stayed neutral and did not affect the score.</p>';
    }

    html += '<h2>Issues in ' + esc(data.versionName) + ' (' + data.issues.length + ')</h2>';
    if (data.issues.length === 0) {
      html += '<p class="muted">No issues carry this fix version yet.</p>';
    } else {
      html += '<table><thead><tr><th>Key</th><th>Summary</th><th>Status</th><th>Priority</th><th>Assignee</th><th>Open subtasks</th><th>Blocker</th></tr></thead><tbody>';
      data.issues.forEach(function (i) {
        html += '<tr><td>' + esc(i.key) + '</td><td>' + esc(i.summary) + '</td><td>' + esc(i.status) + '</td><td>' + esc(i.priority) + '</td><td>' +
          esc(i.assignee || '—') + '</td><td>' + i.subtasksOpen + '</td><td>' + (i.blocksRelease ? 'yes' : 'no') + '</td></tr>';
      });
      html += '</tbody></table>';
    }
    setHtml(html);

    var select = document.getElementById('version-select');
    if (select) {
      select.addEventListener('change', function () {
        setHtml('<p class="muted">Evaluating ' + esc(select.value) + '…</p>');
        loadProjectPage(select.value);
      });
    }
  }

  function renderIssuePanel(data) {
    if (!data || !data.issue) {
      showError('The ReleaseLens backend returned no issue data.');
      return;
    }
    var html = '<h1>ReleaseLens</h1>';
    html += '<p><strong>' + esc(data.issueKey) + '</strong> — ' + esc(data.issue.summary) + '</p>';
    if (!data.versions || data.versions.length === 0) {
      html += '<p class="muted">This issue has no fix version, so it does not contribute to any release gate.</p>';
      setHtml(html);
      return;
    }
    data.versions.forEach(function (v) {
      html += '<div class="card"><strong>' + esc(v.versionName) + '</strong> — score ' + v.score +
        ' · <span class="badge ' + verdictClass(v.verdict) + '">' + esc(v.verdict) + '</span>';
      if (v.contributions.length === 0) {
        html += '<p>This issue does not hold this release.</p>';
      } else {
        html += '<p>This issue holds the release:</p><ul>' + v.contributions.map(function (c) {
          return '<li><span class="chip ' + (c.severity === 'fail' ? 'fail' : 'warn') + '">' + esc(c.severity.toUpperCase()) + '</span> ' + esc(c.message) + '</li>';
        }).join('') + '</ul>';
      }
      html += '</div>';
    });
    setHtml(html);
  }

  function errText(err) {
    return err && err.message ? err.message : String(err);
  }

  function loadProjectPage(versionName) {
    var payload = versionName ? { versionName: versionName } : {};
    withTimeout(invoke('getProjectPageData', payload), 'The ReleaseLens evaluation')
      .then(function (data) {
        clearRetry();
        try {
          renderProjectPage(data);
        } catch (err) {
          showError('Failed to render: ' + errText(err));
        }
      })
      .catch(function (err) {
        handleLoadFailure(err);
      });
  }

  function loadIssuePanel() {
    withTimeout(invoke('getIssuePanelData', {}), 'The ReleaseLens issue panel')
      .then(function (data) {
        clearRetry();
        try {
          renderIssuePanel(data);
        } catch (err) {
          showError('Failed to render: ' + errText(err));
        }
      })
      .catch(function (err) {
        handleLoadFailure(err);
      });
  }

  function main() {
    // A context failure is not fatal (the old behaviour fell back to
    // the project page) — EXCEPT a ready-state failure, which means
    // the bridge itself is dead and the invoke would fail the same
    // way; that goes through the reload-retry path instead.
    getContext()
      .catch(function (err) {
        if (isReadyStateError(err)) throw err;
        return null;
      })
      .then(function (ctx) {
        var ext = (ctx && ctx.extension) || {};
        if (ext.issue && ext.issue.key) {
          loadIssuePanel();
        } else {
          loadProjectPage(null);
        }
      })
      .catch(function (err) {
        handleLoadFailure(err);
      });
  }

  // Entry point, called by entry.js with the loaded @forge/bridge
  // package (or null when the package/transport could not be loaded
  // at all — the one honest "unavailable" state) and host hooks
  // ({ storage, reload }) used by the ready-state retry.
  function boot(pkg, hostHooks) {
    hooks = hostHooks || { storage: null, reload: null };
    if (!pkg) {
      showError('Forge bridge unavailable — open this page inside Jira.');
      return;
    }
    bridgePkg = pkg;
    main();
  }

  var api = { boot: boot };
  if (typeof window !== 'undefined') window.__releaseLens = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
