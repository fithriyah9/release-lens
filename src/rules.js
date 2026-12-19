'use strict';

/**
 * ReleaseLens rule engine — PURE functions, no Forge imports.
 * This is the deterministic core: readiness is computed from rules over
 * real issue data, NOT from an LLM opinion. Unit-testable with plain Node.
 *
 * Issue shape expected (normalized by the resolver before calling):
 *   { key, summary, statusCategory: 'new'|'indeterminate'|'done',
 *     priority: string, assignee: string|null, subtasksOpen: number,
 *     blocksRelease: boolean }
 */

const DEFAULT_RULES = {
  failOnOpenBlocker: true, // any open issue flagged as release blocker
  failOnUnassigned: false, // unassigned issues only warn by default
  requireChecklistPage: true, // a linked Confluence checklist page must exist
  warnThreshold: 80, // score >= warnThreshold and no failures => GO
};

function evaluateRelease(issues, context, rules = DEFAULT_RULES) {
  const violations = [];
  // Teamwork Graph evidence (may be null): assignee coverage per issue,
  // derived from the graph's assigned-work traversal. Computed by the
  // pure helper below so the engine stays deterministic and testable.
  const graphCoverage = computeAssigneeCoverage(issues, context && context.graphAssignees);

  for (const issue of issues) {
    const isOpen = issue.statusCategory !== 'done';
    if (!isOpen) continue;

    if (rules.failOnOpenBlocker && issue.blocksRelease) {
      violations.push({
        severity: 'fail',
        rule: 'open-blocker',
        issueKey: issue.key,
        message: `${issue.key} is an open release blocker`,
      });
    }
    if (issue.subtasksOpen > 0) {
      violations.push({
        severity: 'fail',
        rule: 'open-subtasks',
        issueKey: issue.key,
        message: `${issue.key} has ${issue.subtasksOpen} open subtask(s)`,
      });
    }
    if (!issue.assignee) {
      violations.push({
        severity: rules.failOnUnassigned ? 'fail' : 'warn',
        rule: 'unassigned',
        issueKey: issue.key,
        message: `${issue.key} has no assignee`,
      });
    }
    // Teamwork Graph rule (2026-12-04): Jira says this open issue is
    // assigned, but the graph's assigned-work traversal does not connect
    // it to that assignee — the ownership evidence disagrees. Only fires
    // when graph data was actually returned (see computeAssigneeCoverage:
    // available=false keeps this rule silent by design).
    if (graphCoverage.available && graphCoverage.uncovered.includes(issue.key)) {
      violations.push({
        severity: 'warn',
        rule: 'graph-assignee-uncovered',
        issueKey: issue.key,
        message:
          `${issue.key} is assigned to ${issue.assignee} in Jira, but the Teamwork Graph ` +
          'does not connect the issue to that assignee (assigned-work traversal returned no match)',
      });
    }
  }

  if (rules.requireChecklistPage && !(context && context.checklistPageFound)) {
    violations.push({
      severity: 'fail',
      rule: 'missing-checklist',
      issueKey: null,
      message: 'No linked Confluence release checklist page found',
    });
  }

  const fails = violations.filter((v) => v.severity === 'fail').length;
  const warns = violations.filter((v) => v.severity === 'warn').length;
  // Simple transparent scoring: start at 100, -15 per fail, -5 per warn.
  const score = Math.max(0, 100 - fails * 15 - warns * 5);
  const verdict = fails > 0 ? 'NO-GO' : score >= rules.warnThreshold ? 'GO' : 'GO-WITH-WARNINGS';

  return { score, verdict, fails, warns, violations, graphCoverage };
}

/**
 * Score trend for ONE fixVersion — HEADLINE FEATURE (2026-12-03).
 * Competitors record single decisions; ReleaseLens tracks how the
 * readiness score of a version MOVES over time, from the evaluation
 * history persisted by the daily scan / resolver (Forge Storage).
 *
 * history: array of evaluation snapshots, each
 *   { projectKey, versionName, evaluatedAt (ISO string or epoch ms),
 *     score, verdict }
 * Snapshots may arrive unsorted and may mix projects/versions; only
 * entries matching projectKey + versionName with a parseable timestamp
 * and a numeric score are used.
 *
 * Returns pure data:
 *   { projectKey, versionName, points (ascending by time), evaluations,
 *     current, previous, delta, direction, slopePerDay }
 * direction: 'improving' | 'declining' | 'flat' | 'insufficient-data'
 * delta / slopePerDay are null when there is not enough data.
 */
function computeScoreTrend(history, projectKey, versionName) {
  const points = (history || [])
    .filter((h) => h && h.projectKey === projectKey && h.versionName === versionName)
    .map((h) => ({
      evaluatedAt: typeof h.evaluatedAt === 'number' ? h.evaluatedAt : Date.parse(h.evaluatedAt),
      score: h.score,
      verdict: h.verdict,
    }))
    .filter((p) => Number.isFinite(p.evaluatedAt) && typeof p.score === 'number')
    .sort((a, b) => a.evaluatedAt - b.evaluatedAt);

  const result = {
    projectKey,
    versionName,
    points,
    evaluations: points.length,
    current: points.length ? points[points.length - 1].score : null,
    previous: points.length > 1 ? points[points.length - 2].score : null,
    delta: null,
    direction: 'insufficient-data',
    slopePerDay: null,
  };
  if (points.length < 2) return result;

  result.delta = result.current - result.previous;
  result.direction = result.delta > 0 ? 'improving' : result.delta < 0 ? 'declining' : 'flat';

  // Least-squares slope, x measured in days from the first evaluation.
  const DAY_MS = 86400000;
  const xs = points.map((p) => (p.evaluatedAt - points[0].evaluatedAt) / DAY_MS);
  const meanX = xs.reduce((a, b) => a + b, 0) / xs.length;
  const meanY = points.reduce((a, p) => a + p.score, 0) / points.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < points.length; i += 1) {
    num += (xs[i] - meanX) * (points[i].score - meanY);
    den += (xs[i] - meanX) * (xs[i] - meanX);
  }
  result.slopePerDay = den > 0 ? num / den : null;

  return result;
}

const DEFAULT_GATE_CONFIG = {
  blockThreshold: 80, // gate blocks while score < threshold (matches warnThreshold)
  releaseTransition: 'Release', // workflow transition name the gate holds shut
};

/**
 * The ACTING gate — HEADLINE FEATURE (2026-12-03).
 * A failing gate does not just display a verdict: it produces a concrete,
 * executable plan as PURE DATA (handlers execute it in Fase 4):
 *   - one follow-up issue per failing source issue (violations for the
 *     same issue are merged into a single follow-up), plus one for a
 *     missing Confluence checklist page;
 *   - the release transition for the fixVersion is held blocked while
 *     the verdict is NO-GO or the score is below the threshold.
 *
 * evaluation: the object returned by evaluateRelease(), plus
 *   projectKey / versionName fields identifying the release.
 * trend: the object returned by computeScoreTrend() (may be null).
 * options: { blockThreshold, releaseTransition } overrides.
 */
function planGateActions(evaluation, trend, options = {}) {
  const threshold = options.blockThreshold ?? DEFAULT_GATE_CONFIG.blockThreshold;
  const transition = options.releaseTransition ?? DEFAULT_GATE_CONFIG.releaseTransition;
  const score = evaluation.score;
  const verdict = evaluation.verdict;

  const gateBlocked = verdict === 'NO-GO' || score < threshold;

  // Merge all 'fail' violations per source issue into one follow-up.
  const byIssue = new Map();
  for (const v of evaluation.violations || []) {
    if (v.severity !== 'fail') continue;
    const key = v.issueKey || '__release__';
    if (!byIssue.has(key)) byIssue.set(key, { issueKey: v.issueKey, rules: [], messages: [] });
    const entry = byIssue.get(key);
    entry.rules.push(v.rule);
    entry.messages.push(v.message);
  }
  const followUpIssues = [...byIssue.values()].map((entry) => ({
    type: 'follow-up-issue',
    projectKey: evaluation.projectKey,
    sourceIssueKey: entry.issueKey,
    rules: entry.rules,
    summary: entry.issueKey
      ? `Release blocker: ${entry.messages.join('; ')}`
      : `Release gate: ${entry.messages.join('; ')}`,
    linkType: 'Blocks',
  }));

  const blockedTransitions = [];
  if (gateBlocked && evaluation.versionName) {
    const trendNote =
      trend && trend.direction === 'declining'
        ? ` Score trend is declining (${trend.delta} since the previous evaluation).`
        : '';
    blockedTransitions.push({
      type: 'block-transition',
      projectKey: evaluation.projectKey,
      versionName: evaluation.versionName,
      transition,
      reason: `Release gate blocked: verdict ${verdict}, score ${score} below threshold ${threshold}.${trendNote}`,
    });
  }

  return {
    gateBlocked,
    threshold,
    score,
    verdict,
    trendDirection: trend ? trend.direction : 'insufficient-data',
    followUpIssues,
    blockedTransitions,
  };
}

const BLOCKER_LABEL = 'release-blocker';
const BLOCKER_PRIORITIES = ['Highest', 'Blocker'];

/**
 * Teamwork Graph assignee coverage — PURE helper behind the graph rule
 * in evaluateRelease (2026-12-04). The graph client (src/graph.js)
 * traverses, for each distinct assignee of the release's issues, the
 * curated `atlassianUserAssignedJiraWorkItems` field and returns the
 * Jira work-item keys the graph connects to that person:
 *   graphAssignees: [{ accountId, name, workItemKeys: [issueKey, ...] }]
 *
 * NEUTRAL BY DESIGN: when the graph could not be read at all (null /
 * missing / empty input), the result is { available: false } and the
 * graph rule never fires — an unreadable graph must not fail or warn a
 * release. When data WAS returned, an open issue that Jira shows as
 * assigned but that does not appear in its assignee's graph work items
 * is "uncovered": the two sources disagree about who owns it.
 *
 * Returns { available, checked, covered: [keys], uncovered: [keys] }.
 */
function computeAssigneeCoverage(issues, graphAssignees) {
  const empty = { available: false, checked: 0, covered: [], uncovered: [] };
  if (!Array.isArray(graphAssignees) || graphAssignees.length === 0) return empty;
  const coveredKeys = new Set();
  for (const person of graphAssignees) {
    for (const key of (person && person.workItemKeys) || []) coveredKeys.add(key);
  }
  const covered = [];
  const uncovered = [];
  let checked = 0;
  for (const issue of issues || []) {
    if (!issue || issue.statusCategory === 'done' || !issue.assignee) continue;
    checked += 1;
    if (coveredKeys.has(issue.key)) covered.push(issue.key);
    else uncovered.push(issue.key);
  }
  return { available: true, checked, covered, uncovered };
}

/**
 * Normalize a raw Jira REST issue (GET /rest/api/3/issue or search result)
 * into the engine's issue shape. PURE — unit-tested.
 * An open issue counts as a release blocker when it carries the
 * `release-blocker` label or a Highest/Blocker priority.
 */
function normalizeIssue(raw) {
  const fields = (raw && raw.fields) || {};
  const subtasks = Array.isArray(fields.subtasks) ? fields.subtasks : [];
  const subtasksOpen = subtasks.filter((s) => {
    const cat = s && s.fields && s.fields.status && s.fields.status.statusCategory;
    return !cat || cat.key !== 'done';
  }).length;
  const labels = Array.isArray(fields.labels) ? fields.labels : [];
  const priorityName = fields.priority && fields.priority.name ? fields.priority.name : null;
  return {
    key: raw && raw.key,
    id: raw && raw.id != null ? String(raw.id) : null,
    summary: fields.summary || '',
    status: fields.status && fields.status.name ? fields.status.name : '',
    statusCategory:
      fields.status && fields.status.statusCategory ? fields.status.statusCategory.key : 'new',
    priority: priorityName || 'None',
    assignee: fields.assignee
      ? fields.assignee.displayName || fields.assignee.accountId || 'assigned'
      : null,
    assigneeAccountId:
      fields.assignee && fields.assignee.accountId ? fields.assignee.accountId : null,
    subtasksOpen,
    blocksRelease:
      labels.some((l) => String(l).toLowerCase() === BLOCKER_LABEL) ||
      BLOCKER_PRIORITIES.includes(priorityName),
    fixVersions: (Array.isArray(fields.fixVersions) ? fields.fixVersions : []).map((v) => v.name),
  };
}

// --- Forge Storage keys (pure builders so they are testable) ---

const HISTORY_LIMIT = 90; // snapshots kept per project+version
const INDEX_KEY = 'releases:index'; // [{ projectKey, versionName }] scanned daily

// Forge KVS keys must match /^(?!\s+$)[a-zA-Z0-9:._\s-#]+$/ — '%' is
// NOT allowed, so encodeURIComponent broke every version name with a
// space (live 2026-12-20: fix version "Billing v2.0" produced
// "history:SAM1:Billing%20v2.0" and the panel died with "Field 'key'
// must match pattern ..."). Escape each UTF-8 byte outside the safe
// set as #XX instead: '#' is in the allowed set, the encoding stays
// injective ("a b" != "a#20b" != "a:b"), and plain names like "1.0"
// keep their existing keys.
function encodeKeyPart(value) {
  let out = '';
  for (const byte of Buffer.from(String(value), 'utf8')) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9._-]/.test(ch)
      ? ch
      : `#${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}
function historyKey(projectKey, versionName) {
  return `history:${encodeKeyPart(projectKey)}:${encodeKeyPart(versionName)}`;
}
function latestKey(projectKey, versionName) {
  return `latest:${encodeKeyPart(projectKey)}:${encodeKeyPart(versionName)}`;
}
function followupsKey(projectKey, versionName) {
  return `followups:${encodeKeyPart(projectKey)}:${encodeKeyPart(versionName)}`;
}

/** Stable dedupe key for one planned follow-up issue. */
function followUpDedupeKey(item) {
  const rules = [...(item.rules || [])].sort().join(',');
  return `${item.sourceIssueKey || '__release__'}|${rules}`;
}

/**
 * Transition-gate decision for the jira:workflowValidator function.
 * PURE: given the fix versions of the issue being transitioned and the
 * latest stored snapshot per version, decide whether the gate holds.
 * Only a stored gate that is explicitly blocked blocks the transition —
 * no snapshot (or an open gate) always allows it (fail-open by design).
 */
function decideTransitionGate(fixVersionNames, latestByVersion) {
  const reasons = [];
  for (const name of fixVersionNames || []) {
    const snap = latestByVersion ? latestByVersion[name] : null;
    if (snap && snap.gate && snap.gate.gateBlocked) {
      const held = (snap.gate.blockedTransitions || [])[0];
      reasons.push(
        held
          ? held.reason
          : `ReleaseLens gate blocked for ${name}: verdict ${snap.verdict}, score ${snap.score}.`,
      );
    }
  }
  return { blocked: reasons.length > 0, reasons };
}

module.exports = {
  DEFAULT_RULES,
  DEFAULT_GATE_CONFIG,
  BLOCKER_LABEL,
  BLOCKER_PRIORITIES,
  HISTORY_LIMIT,
  INDEX_KEY,
  evaluateRelease,
  computeScoreTrend,
  computeAssigneeCoverage,
  planGateActions,
  normalizeIssue,
  historyKey,
  latestKey,
  followupsKey,
  followUpDedupeKey,
  decideTransitionGate,
};
