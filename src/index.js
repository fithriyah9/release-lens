'use strict';

// ReleaseLens backend entrypoints (Fase 2 — REAL implementation).
// Wiring lives in manifest.yml:
//   function `resolver`           -> handler (project page + issue panel)
//   function `daily-scan`         -> dailyScan (scheduledTrigger)
//   function `readiness-action`   -> readinessAction (Rovo/MCP: get-release-readiness)
//   function `followup-action`    -> followupAction (Rovo/MCP: create-blocker-follow-up)
//   function `release-gate-validator` -> releaseGateValidator (jira:workflowValidator)
// All scoring is done by the pure engine in ./rules.js; this file only
// connects it to Jira, Confluence and Forge Storage (see ./jira.js and
// ./evaluate.js).

const ResolverModule = require('@forge/resolver');
// @forge/resolver 1.8 exposes the Resolver class as the default export
// (its named exports are makeResolver + default); the class itself was
// the module export in older 1.x builds. Accept either shape.
const Resolver = ResolverModule.default || ResolverModule;
const { storage } = require('@forge/api');
const {
  evaluateRelease,
  computeScoreTrend,
  normalizeIssue,
  decideTransitionGate,
  INDEX_KEY,
} = require('./rules');
const { evaluateAndStore, loadHistory, loadLatest } = require('./evaluate');
const jira = require('./jira');

// ---------------------------------------------------------------- UI data

function serializeForUi(result, versionNames) {
  return {
    projectKey: result.projectKey,
    versionName: result.versionName,
    versions: versionNames,
    evaluatedAt: result.evaluatedAt,
    score: result.score,
    verdict: result.verdict,
    fails: result.fails,
    warns: result.warns,
    issueCount: result.issueCount,
    checklist: result.checklist,
    issues: result.issues,
    violations: result.evaluation.violations,
    graph: result.graph || null,
    trend: {
      points: result.trend.points,
      current: result.trend.current,
      previous: result.trend.previous,
      delta: result.trend.delta,
      direction: result.trend.direction,
      slopePerDay: result.trend.slopePerDay,
      evaluations: result.trend.evaluations,
    },
    gate: {
      gateBlocked: result.gate.gateBlocked,
      threshold: result.gate.threshold,
      followUpIssues: result.gate.followUpIssues,
      blockedTransitions: result.gate.blockedTransitions,
    },
    gateExecution: result.gateExecution,
  };
}

const resolver = new Resolver();

// Project page: evaluate the requested (or next upcoming) fixVersion of
// the project the page belongs to, persist the snapshot, run the acting
// gate (deduplicated) and return everything the UI renders.
resolver.define('getProjectPageData', async (req) => {
  const projectKey = req.context.extension.project.key;
  let versions;
  try {
    versions = await jira.listProjectVersions(projectKey);
  } catch (err) {
    return { projectKey, error: `Could not list versions: ${String((err && err.message) || err)}` };
  }
  const versionNames = versions.map((v) => v.name);
  const requested = req.payload && req.payload.versionName;
  const versionName =
    requested && versionNames.includes(requested) ? requested : versionNames[0];
  if (!versionName) {
    return {
      projectKey,
      versions: [],
      message:
        'No unreleased fix versions found in this project. Create a fix version and assign issues to it, then reload this page.',
    };
  }
  const result = await evaluateAndStore(projectKey, versionName, { executeGate: true });
  return serializeForUi(result, versionNames);
});

// Issue panel: what does THIS issue contribute to the gate of each fix
// version it belongs to? Uses the latest stored snapshot when present;
// otherwise evaluates fresh (read-only: no snapshot, no gate actions).
resolver.define('getIssuePanelData', async (req) => {
  const issueKey = req.context.extension.issue.key;
  const raw = await jira.getIssue(issueKey);
  const issue = normalizeIssue(raw);
  const projectKey =
    (raw.fields && raw.fields.project && raw.fields.project.key) || issueKey.split('-')[0];
  const versions = [];
  for (const versionName of issue.fixVersions) {
    let snap = await loadLatest(projectKey, versionName);
    if (!snap) {
      const all = (await jira.fetchVersionIssues(projectKey, versionName)).map(normalizeIssue);
      const checklist = await jira.findChecklistPage(projectKey, versionName);
      const evaluation = evaluateRelease(all, { checklistPageFound: checklist.found });
      snap = { score: evaluation.score, verdict: evaluation.verdict, evaluation, evaluatedAt: null };
    }
    versions.push({
      versionName,
      score: snap.score,
      verdict: snap.verdict,
      evaluatedAt: snap.evaluatedAt || null,
      contributions: (snap.evaluation.violations || []).filter((v) => v.issueKey === issueKey),
    });
  }
  return { issueKey, issue, versions };
});

const handler = resolver.getDefinitions();

// ------------------------------------------------------- scheduled trigger

// Daily scan: re-evaluate every registered release (plus, on a fresh
// install, discover unreleased versions across the site's projects) so
// the trend history grows even when nobody opens the project page.
async function dailyScan() {
  const index = (await storage.get(INDEX_KEY)) || [];
  const targets = new Map();
  for (const entry of index) {
    targets.set(`${entry.projectKey}|${entry.versionName}`, entry);
  }
  if (targets.size === 0) {
    const projects = await jira.listProjects().catch(() => []);
    for (const project of projects.slice(0, 10)) {
      const versions = await jira.listProjectVersions(project.key).catch(() => []);
      for (const version of versions.slice(0, 3)) {
        targets.set(`${project.key}|${version.name}`, {
          projectKey: project.key,
          versionName: version.name,
        });
      }
    }
  }
  const results = [];
  for (const target of [...targets.values()].slice(0, 20)) {
    try {
      const r = await evaluateAndStore(target.projectKey, target.versionName, {
        executeGate: true,
      });
      results.push({ ...target, score: r.score, verdict: r.verdict });
    } catch (err) {
      results.push({ ...target, error: String((err && err.message) || err) });
    }
  }
  console.log(`ReleaseLens daily scan: ${results.length} release(s) evaluated`);
  return { scanned: results.length, results };
}

// ------------------------------------------------------------ Rovo actions

// getReleaseReadiness: the same deterministic evaluation the UI shows —
// never an invented score. Read-only (no gate execution from chat).
async function readinessAction(payload) {
  const projectKey = payload && payload.projectKey;
  const versionName = payload && payload.versionName;
  if (!projectKey || !versionName) {
    return { error: 'Both projectKey and versionName inputs are required.' };
  }
  const r = await evaluateAndStore(projectKey, versionName, { executeGate: false });
  return {
    projectKey,
    versionName,
    score: r.score,
    verdict: r.verdict,
    fails: r.fails,
    warns: r.warns,
    issueCount: r.issueCount,
    checklistPageFound: r.checklist.found,
    violations: r.evaluation.violations,
    trend: {
      current: r.trend.current,
      previous: r.trend.previous,
      delta: r.trend.delta,
      direction: r.trend.direction,
      slopePerDay: r.trend.slopePerDay,
      evaluations: r.trend.evaluations,
    },
    gateBlocked: r.gate.gateBlocked,
    evaluatedAt: r.evaluatedAt,
  };
}

// createBlockerFollowUp: create one real Jira follow-up issue.
async function followupAction(payload) {
  const projectKey = payload && payload.projectKey;
  const summary = payload && payload.summary;
  if (!projectKey || !summary) {
    return { error: 'Both projectKey and summary inputs are required.' };
  }
  const issueKey = await jira.createIssue(
    projectKey,
    summary,
    ['Created from Rovo via the ReleaseLens createBlockerFollowUp action.'],
    ['releaselens'],
  );
  return { created: true, issueKey, projectKey };
}

// ------------------------------------------------------- workflow validator

// The enforcement end of the acting gate. When a Jira admin attaches
// this validator to a workflow transition, the transition is refused
// while the latest stored ReleaseLens gate for any of the issue's fix
// versions is blocked. FAIL-OPEN by design: any error, missing issue
// data or missing snapshot allows the transition — a gate app must
// never wedge a workflow because of its own failure.
async function releaseGateValidator(event) {
  try {
    const issueKey = event && event.issue && event.issue.key;
    if (!issueKey) return { result: true };
    const raw = await jira.getIssue(issueKey);
    const issue = normalizeIssue(raw);
    if (!issue.fixVersions || issue.fixVersions.length === 0) return { result: true };
    const projectKey =
      (raw.fields && raw.fields.project && raw.fields.project.key) || issueKey.split('-')[0];
    const latestByVersion = {};
    for (const versionName of issue.fixVersions) {
      latestByVersion[versionName] = await loadLatest(projectKey, versionName);
    }
    const decision = decideTransitionGate(issue.fixVersions, latestByVersion);
    if (decision.blocked) {
      return { result: false, errorMessage: decision.reasons[0] };
    }
    return { result: true };
  } catch (err) {
    return { result: true };
  }
}

function requireProjectVersion(payload) {
  const projectKey = payload && payload.projectKey;
  const versionName = payload && payload.versionName;
  if (!projectKey || !versionName) {
    return { error: 'Both projectKey and versionName inputs are required.' };
  }
  return { projectKey, versionName };
}

/**
 * getReadinessTrend action (rovo:action + rovo:mcp tool, added
 * 2026-12-04). Read-only: reports the stored readiness-score trend for
 * a fixVersion WITHOUT running a new evaluation, so trend questions do
 * not mutate history.
 */
async function trendAction(payload) {
  const input = requireProjectVersion(payload);
  if (input.error) return { error: input.error };
  const { projectKey, versionName } = input;
  const history = await loadHistory(projectKey, versionName);
  const trend = computeScoreTrend(history, projectKey, versionName);
  return {
    projectKey,
    versionName,
    evaluations: trend.evaluations,
    current: trend.current,
    previous: trend.previous,
    delta: trend.delta,
    direction: trend.direction,
    slopePerDay: trend.slopePerDay,
    points: trend.points.map((p) => ({
      evaluatedAt: new Date(p.evaluatedAt).toISOString(),
      score: p.score,
      verdict: p.verdict,
    })),
  };
}

/**
 * getGateStatus action (rovo:action + rovo:mcp tool, added 2026-12-04).
 * Read-only: reports the acting gate's decision from the latest STORED
 * evaluation — whether the release transition is held, why, and what
 * follow-up work the gate planned. Does not evaluate or mutate.
 */
async function gateStatusAction(payload) {
  const input = requireProjectVersion(payload);
  if (input.error) return { error: input.error };
  const { projectKey, versionName } = input;
  const latest = await loadLatest(projectKey, versionName);
  if (!latest) {
    return {
      projectKey,
      versionName,
      evaluated: false,
      gateBlocked: false,
      note: 'No stored evaluation yet — call getReleaseReadiness or open the ReleaseLens project page first.',
    };
  }
  return {
    projectKey,
    versionName,
    evaluated: true,
    evaluatedAt: latest.evaluatedAt,
    score: latest.evaluation.score,
    verdict: latest.evaluation.verdict,
    gateBlocked: Boolean(latest.gate && latest.gate.gateBlocked),
    threshold: latest.gate ? latest.gate.threshold : null,
    blockedTransitions: latest.gate ? latest.gate.blockedTransitions : [],
    followUpsPlanned: latest.gate ? latest.gate.followUpIssues.length : 0,
    graphCoverage: latest.graph ? latest.graph.coverage : null,
  };
}

module.exports = {
  handler,
  dailyScan,
  readinessAction,
  trendAction,
  gateStatusAction,
  followupAction,
  releaseGateValidator,
};
