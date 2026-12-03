'use strict';

// ReleaseLens Custom UI (project page + issue panel).
// Plain JS on top of the Forge global bridge (window.__bridge):
// no bundler, no framework. All data comes from the backend resolver;
// every number rendered here was computed by the deterministic rule
// engine in src/rules.js — this file only displays it.

(function () {
  // --- Forge bridge access ------------------------------------------
  // The global bridge (global-bridge.js, loaded by index.html) exposes
  // ONLY a low-level transport: window.__bridge = { callBridge,
  // __SEMVER } — proven from the current global-bridge.js bundle
  // (getGlobalBridge() returns exactly { callBridge, __SEMVER:
  // "1.16.0" }). The friendly @forge/bridge package APIs are thin
  // wrappers over that transport: invoke(fn, payload) is
  // callBridge('invoke', { functionKey, payload }) and
  // view.getContext() is callBridge('getContext') — verified against
  // @forge/bridge 7.4.0 source (out/bridge.js reads ONLY
  // globalThis.__bridge.callBridge; out/invoke/invoke.js and
  // out/view/getContext.js are the wrappers quoted above).
  //
  // This file originally treated window.__bridge AS the package API
  // (bridge.invoke(...), bridge.view.getContext()): bridge.invoke is
  // undefined in every real iframe, so the availability guard fired
  // "Forge bridge unavailable" inside real Jira pages and the UI never
  // once reached a resolver (found live 2026-12-04 on a clean-site
  // production install; the round-1 vm tests missed it because their
  // mock bridge was shaped like the imagined package API, not the
  // real global bridge). Two rules follow:
  //   1. Talk to the bridge ONLY through callBridge.
  //   2. Look window.__bridge up LAZILY, at call time — the pattern
  //      @forge/bridge itself uses (getCallBridge() reads
  //      globalThis.__bridge when a call is made) — never capture it
  //      at script-evaluation time, and poll briefly for it to appear
  //      before declaring it unavailable.
  function rawBridge() {
    if (typeof window !== 'undefined' && window.__bridge) return window.__bridge;
    if (typeof globalThis !== 'undefined' && globalThis.__bridge) return globalThis.__bridge;
    return null;
  }

  function bridgeReady() {
    var b = rawBridge();
    return !!(b && typeof b.callBridge === 'function');
  }

  // Bounded wait for the host to provide the bridge. Resolves as soon
  // as callBridge is callable; rejects with the honest "open inside
  // Jira" error only after the full wait elapsed with no bridge.
  var BRIDGE_WAIT_MS = 20000;
  var BRIDGE_POLL_MS = 100;
  function waitForBridge() {
    return new Promise(function (resolve, reject) {
      if (bridgeReady()) {
        resolve();
        return;
      }
      var waited = 0;
      var timer = setInterval(function () {
        if (bridgeReady()) {
          clearInterval(timer);
          resolve();
          return;
        }
        waited += BRIDGE_POLL_MS;
        if (waited >= BRIDGE_WAIT_MS) {
          clearInterval(timer);
          reject(new Error('Forge bridge unavailable — open this page inside Jira.'));
        }
      }, BRIDGE_POLL_MS);
    });
  }

  function invoke(functionKey, payload) {
    return rawBridge().callBridge('invoke', {
      functionKey: functionKey,
      payload: payload,
    });
  }

  function getContext() {
    return rawBridge().callBridge('getContext');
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
        try {
          renderProjectPage(data);
        } catch (err) {
          showError('Failed to render: ' + errText(err));
        }
      })
      .catch(function (err) {
        showError('Failed to load: ' + errText(err));
      });
  }

  function loadIssuePanel() {
    withTimeout(invoke('getIssuePanelData', {}), 'The ReleaseLens issue panel')
      .then(function (data) {
        try {
          renderIssuePanel(data);
        } catch (err) {
          showError('Failed to render: ' + errText(err));
        }
      })
      .catch(function (err) {
        showError('Failed to load: ' + errText(err));
      });
  }

  function main() {
    // Render only starts once the bridge is really callable; the
    // 60-second invoke watchdog in withTimeout runs after this wait.
    // A context failure is not fatal (the old behaviour fell back to
    // the project page); a bridge that never arrives is the one
    // honest "unavailable" state.
    waitForBridge()
      .then(function () {
        return getContext().catch(function () {
          return null;
        });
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
        showError(errText(err));
      });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', main);
  } else {
    main();
  }
})();
