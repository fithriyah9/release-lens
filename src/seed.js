'use strict';

/**
 * ReleaseLens — TEMPORARY demo-seed webtrigger (added 2026-12-04).
 *
 * Purpose: seed the development site (project KAN) with a realistic demo
 * release (fixVersion 1.4.0 + a mixed issue set) through the app's OWN
 * asApp permissions, trigger a real evaluation + acting-gate execution,
 * and report storage/Jira state back for verification. This module is
 * registered in the manifest ONLY for the seeding session and removed
 * again immediately afterwards (see hidden_files/demo-seed-2026-12-04.md);
 * it is not part of the shipped app.
 *
 * Invocation: POST JSON {"action": "setup" | "inspect" | "test-actions"}
 */

const { asApp, route } = require('@forge/api');
const { evaluateAndStore, loadLatest, loadHistory } = require('./evaluate');
const { readinessAction, followupAction } = require('./index');
const rules = require('./rules');

const PROJECT = 'KAN';
const VERSION = '1.4.0';
// Site owner's account (FITHRIYAH) — demo issues are assigned to the owner
// so the seeded release reads like a real team's board, not a bot dump.
const OWNER_ACCOUNT_ID = '712020:e9a4c496-1ab3-474e-ba18-6fe4e13612d6';
const SEED_LABEL = 'demo-seed';

async function reqJson(method, path, body) {
  const options = { method, headers: { Accept: 'application/json' } };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const res = await asApp().requestJira(route`${path}`, options);
  const text = await res.text().catch(() => '');
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (e) {
    data = { raw: text.slice(0, 300) };
  }
  if (!res.ok) {
    const err = new Error(`${method} ${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function adf(text) {
  return {
    type: 'doc',
    version: 1,
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}

async function searchKeys(jql) {
  const data = await reqJson(
    'GET',
    `/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=summary&maxResults=100`,
  );
  return (data.issues || []).map((i) => i.key);
}

async function ensureVersion(report) {
  const versions = await reqJson('GET', `/rest/api/3/project/${PROJECT}/versions`);
  const existing = (versions || []).find((v) => v.name === VERSION);
  if (existing) {
    report.version = { state: 'existing', id: existing.id };
    return existing;
  }
  const created = await reqJson('POST', '/rest/api/3/version', {
    name: VERSION,
    project: PROJECT,
    description: 'ReleaseLens demo release — seeded demo data (label: demo-seed).',
    releaseDate: '2026-12-19',
  });
  report.version = { state: 'created', id: created.id };
  return created;
}

async function createDemoIssue(fields) {
  const data = await reqJson('POST', '/rest/api/3/issue', {
    fields: {
      project: { key: PROJECT },
      issuetype: { name: 'Task' },
      fixVersions: [{ name: VERSION }],
      description: adf(fields.description),
      ...fields.extra,
      summary: fields.summary,
      labels: fields.labels,
    },
  });
  return data.key;
}

async function transitionToDone(issueKey) {
  const data = await reqJson('GET', `/rest/api/3/issue/${issueKey}/transitions`);
  const t = (data.transitions || []).find(
    (tr) => tr.to && tr.to.statusCategory && tr.to.statusCategory.key === 'done',
  );
  if (!t) throw new Error(`No transition to a done-category status for ${issueKey}`);
  await reqJson('POST', `/rest/api/3/issue/${issueKey}/transitions`, {
    transition: { id: t.id },
  });
  return t.name;
}

async function createSubtask(parentKey, summary) {
  const typeNames = ['Subtask', 'Sub-task'];
  let lastErr = null;
  for (const name of typeNames) {
    try {
      const data = await reqJson('POST', '/rest/api/3/issue', {
        fields: {
          project: { key: PROJECT },
          parent: { key: parentKey },
          issuetype: { name },
          summary,
          labels: [SEED_LABEL],
          assignee: { accountId: OWNER_ACCOUNT_ID },
        },
      });
      return { key: data.key, issueType: name };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

async function setup() {
  const report = { project: PROJECT, versionName: VERSION, steps: [] };

  const project = await reqJson('GET', `/rest/api/3/project/${PROJECT}`);
  report.projectStyle = project.style || null; // 'classic' = company-managed, 'next-gen' = team-managed
  report.projectName = project.name || null;

  await ensureVersion(report);
  report.steps.push(`version ${report.version.state}`);

  const already = await searchKeys(
    `project = ${PROJECT} AND fixVersion = "${VERSION}" AND labels = ${SEED_LABEL}`,
  );
  if (already.length > 0) {
    report.seeded = { state: 'already-present', issueKeys: already };
  } else {
    const created = {};
    const assigned = { assignee: { accountId: OWNER_ACCOUNT_ID } };

    // A — open release blocker (Highest priority + label) -> FAIL open-blocker
    created.blocker = await createDemoIssue({
      summary: 'Checkout webhook retries can storm the billing queue',
      description:
        'Under a downstream outage the checkout webhook retries with no backoff cap; ' +
        'the billing queue flooded twice in staging. Must be fixed before 1.4.0 ships.',
      labels: [SEED_LABEL, 'release-blocker'],
      extra: { priority: { name: 'Highest' }, ...assigned },
    });
    // B — parent with open subtasks -> FAIL open-subtasks
    created.subtaskParent = await createDemoIssue({
      summary: 'Migrate session store to the Redis cluster',
      description: 'Move sessions off the single-node store before the holiday traffic peak.',
      labels: [SEED_LABEL],
      extra: { priority: { name: 'High' }, ...assigned },
    });
    created.subtasks = [];
    let subtaskError = null;
    try {
      created.subtasks.push(
        await createSubtask(created.subtaskParent, 'Provision the Redis cluster in staging'),
      );
      created.subtasks.push(
        await createSubtask(created.subtaskParent, 'Dual-write sessions during the migration window'),
      );
    } catch (err) {
      subtaskError = String((err && err.message) || err);
    }
    report.subtaskError = subtaskError;
    // C — unassigned open issue -> WARN unassigned
    created.unassigned = await createDemoIssue({
      summary: 'Refresh onboarding email copy for the winter campaign',
      description: 'Copy deck is approved; the issue still needs an owner.',
      labels: [SEED_LABEL],
      extra: { priority: { name: 'Medium' } },
    });
    // D — clean open issue, assigned (no violations)
    created.cleanOpen = await createDemoIssue({
      summary: 'Add rate limiting to the public status API',
      description: 'Token-bucket limiter on the status endpoints; configuration already reviewed.',
      labels: [SEED_LABEL],
      extra: { priority: { name: 'High' }, ...assigned },
    });
    if (subtaskError) {
      // Fallback: keep the same fail count by flagging issue D as a blocker.
      await reqJson('PUT', `/rest/api/3/issue/${created.cleanOpen}`, {
        fields: { labels: [SEED_LABEL, 'release-blocker'] },
      }).catch(() => {});
      report.steps.push('subtask creation failed; fallback applied (see subtaskError)');
    }
    // E/F/G — completed work so the version reads like a real release
    created.done = [];
    for (const summary of [
      'Fix timezone drift in usage reports',
      'Upgrade the Postgres driver to 42.7',
      'Dark mode for account settings',
    ]) {
      const key = await createDemoIssue({
        summary,
        description: 'Completed as part of the 1.4.0 release train.',
        labels: [SEED_LABEL],
        extra: { priority: { name: 'Medium' }, ...assigned },
      });
      const transition = await transitionToDone(key);
      created.done.push({ key, transition });
    }
    report.seeded = { state: 'created', issues: created };
    report.steps.push('demo issues created');
  }

  // Real evaluation + acting gate over the seeded data.
  const result = await evaluateAndStore(PROJECT, VERSION, { executeGate: true });
  report.evaluation = {
    evaluatedAt: result.evaluatedAt,
    score: result.score,
    verdict: result.verdict,
    fails: result.fails,
    warns: result.warns,
    issueCount: result.issueCount,
    checklistPageFound: result.checklist.found,
    checklistAvailable: result.checklist.available,
    violations: result.evaluation.violations,
    trend: {
      evaluations: result.trend.evaluations,
      current: result.trend.current,
      direction: result.trend.direction,
    },
    gate: {
      gateBlocked: result.gate.gateBlocked,
      threshold: result.gate.threshold,
      plannedFollowUps: (result.gate.followUpIssues || []).map((f) => ({
        sourceIssueKey: f.sourceIssueKey,
        rules: f.rules,
      })),
      blockedTransitions: result.gate.blockedTransitions,
    },
    gateExecution: result.gateExecution,
  };
  report.steps.push('evaluation + gate executed');
  return report;
}

async function inspect() {
  const report = { project: PROJECT, versionName: VERSION };
  const project = await reqJson('GET', `/rest/api/3/project/${PROJECT}`);
  report.projectStyle = project.style || null;
  report.projectName = project.name || null;

  const versions = await reqJson('GET', `/rest/api/3/project/${PROJECT}/versions`);
  report.versions = (versions || []).map((v) => ({
    name: v.name,
    released: !!v.released,
    releaseDate: v.releaseDate || null,
  }));

  const latest = await loadLatest(PROJECT, VERSION);
  const history = await loadHistory(PROJECT, VERSION);
  report.historyPoints = history.length;
  report.historyScores = history.map((h) => ({ at: h.evaluatedAt, score: h.score, verdict: h.verdict }));
  report.latest = latest
    ? {
        evaluatedAt: latest.evaluatedAt,
        score: latest.score,
        verdict: latest.verdict,
        fails: latest.fails,
        warns: latest.warns,
        issueCount: latest.issueCount,
        gateBlocked: latest.gate ? latest.gate.gateBlocked : null,
        trendDirection: latest.trend ? latest.trend.direction : null,
        trendEvaluations: latest.trend ? latest.trend.evaluations : null,
      }
    : null;

  report.followUpIssueKeys = await searchKeys(
    `project = ${PROJECT} AND labels = releaselens ORDER BY created ASC`,
  ).catch(() => []);
  report.seedIssueKeys = await searchKeys(
    `project = ${PROJECT} AND fixVersion = "${VERSION}" AND labels = ${SEED_LABEL} ORDER BY created ASC`,
  ).catch(() => []);

  // Prove the machine-readable gate flag (fallback hold) on the blocker issue.
  const blockerKeys = await searchKeys(
    `project = ${PROJECT} AND fixVersion = "${VERSION}" AND labels = release-blocker`,
  ).catch(() => []);
  report.gateFlag = null;
  if (blockerKeys.length > 0) {
    try {
      const prop = await reqJson(
        'GET',
        `/rest/api/3/issue/${blockerKeys[0]}/properties/releaselens-gate`,
      );
      report.gateFlag = { issueKey: blockerKeys[0], value: prop.value };
    } catch (err) {
      report.gateFlag = { issueKey: blockerKeys[0], error: String((err && err.message) || err) };
    }
  }
  return report;
}

async function testActions() {
  const readiness = await readinessAction({ projectKey: PROJECT, versionName: VERSION });
  const followUp = await followupAction({
    projectKey: PROJECT,
    summary: 'Release blocker follow-up (live action test): confirm the Redis migration rollback plan',
  });
  return { readiness, followUp };
}

async function handle(request) {
  let action = null;
  try {
    const body = request && request.body ? JSON.parse(request.body) : {};
    action = body.action || (request.queryParameters && request.queryParameters.action) || null;
  } catch (e) {
    action = null;
  }
  try {
    let result;
    if (action === 'setup') result = await setup();
    else if (action === 'inspect') result = await inspect();
    else if (action === 'test-actions') result = await testActions();
    else {
      return {
        statusCode: 400,
        headers: { 'Content-Type': ['application/json'] },
        body: JSON.stringify({ error: 'Unknown action', action }),
      };
    }
    return {
      statusCode: 200,
      headers: { 'Content-Type': ['application/json'] },
      body: JSON.stringify({ ok: true, action, result }, null, 2),
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers: { 'Content-Type': ['application/json'] },
      body: JSON.stringify({
        ok: false,
        action,
        error: String((err && err.message) || err),
        status: err && err.status ? err.status : null,
      }),
    };
  }
}

module.exports = { handle };
// Referenced so bundlers keep the shared modules in this function's graph.
void rules;
