'use strict';

/**
 * ReleaseLens — round-2 expansion tests (2026-12-04):
 * - Teamwork Graph assignee-coverage helper + the graph rule in
 *   evaluateRelease, including the NEUTRAL fallback contract (an
 *   unreadable graph must never change a score).
 * - Teamwork Graph client response parsing (src/graph.js pure parts).
 * - Extra rules / trend / gate edge cases.
 *
 * Plain node:test, no network, no Forge runtime: graph.js's pure
 * helpers and fetchAssigneeGraph (with an injected fake asUser) only.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  evaluateRelease,
  computeScoreTrend,
  computeAssigneeCoverage,
  planGateActions,
  decideTransitionGate,
  normalizeIssue,
  followUpDedupeKey,
} = require('../src/rules');

const { parseAssignedWorkPage, fetchAssigneeGraph, userAri } = require('../src/graph');

const CTX = { checklistPageFound: true };

function issue(overrides = {}) {
  return {
    key: 'KAN-1',
    summary: 'Ship the thing',
    status: 'In Progress',
    statusCategory: 'indeterminate',
    priority: 'High',
    assignee: 'Ada',
    assigneeAccountId: 'acc-ada',
    subtasksOpen: 0,
    blocksRelease: false,
    fixVersions: ['1.0'],
    ...overrides,
  };
}

// ------------------------------------------------- computeAssigneeCoverage

test('coverage: null graph data is unavailable (neutral)', () => {
  const cov = computeAssigneeCoverage([issue()], null);
  assert.equal(cov.available, false);
  assert.equal(cov.checked, 0);
  assert.deepEqual(cov.uncovered, []);
});

test('coverage: undefined graph data is unavailable (neutral)', () => {
  const cov = computeAssigneeCoverage([issue()], undefined);
  assert.equal(cov.available, false);
});

test('coverage: empty assignee list is unavailable (neutral)', () => {
  const cov = computeAssigneeCoverage([issue()], []);
  assert.equal(cov.available, false);
});

test('coverage: issue present in graph work items is covered', () => {
  const cov = computeAssigneeCoverage([issue()], [
    { accountId: 'acc-ada', name: 'Ada', workItemKeys: ['KAN-1', 'KAN-9'] },
  ]);
  assert.equal(cov.available, true);
  assert.equal(cov.checked, 1);
  assert.deepEqual(cov.covered, ['KAN-1']);
  assert.deepEqual(cov.uncovered, []);
});

test('coverage: assigned issue missing from graph is uncovered', () => {
  const cov = computeAssigneeCoverage([issue()], [
    { accountId: 'acc-ada', name: 'Ada', workItemKeys: ['KAN-9'] },
  ]);
  assert.equal(cov.available, true);
  assert.deepEqual(cov.covered, []);
  assert.deepEqual(cov.uncovered, ['KAN-1']);
});

test('coverage: done issues are not checked', () => {
  const cov = computeAssigneeCoverage(
    [issue({ statusCategory: 'done', status: 'Done' })],
    [{ accountId: 'acc-ada', name: 'Ada', workItemKeys: [] }],
  );
  assert.equal(cov.available, true);
  assert.equal(cov.checked, 0);
  assert.deepEqual(cov.uncovered, []);
});

test('coverage: unassigned issues are not checked (separate rule covers them)', () => {
  const cov = computeAssigneeCoverage(
    [issue({ assignee: null, assigneeAccountId: null })],
    [{ accountId: 'acc-ada', name: 'Ada', workItemKeys: [] }],
  );
  assert.equal(cov.checked, 0);
  assert.deepEqual(cov.uncovered, []);
});

test('coverage: keys merge across multiple assignees', () => {
  const cov = computeAssigneeCoverage(
    [
      issue({ key: 'KAN-1' }),
      issue({ key: 'KAN-2', assignee: 'Bo', assigneeAccountId: 'acc-bo' }),
      issue({ key: 'KAN-3', assignee: 'Cy', assigneeAccountId: 'acc-cy' }),
    ],
    [
      { accountId: 'acc-ada', name: 'Ada', workItemKeys: ['KAN-1'] },
      { accountId: 'acc-bo', name: 'Bo', workItemKeys: ['KAN-2'] },
      { accountId: 'acc-cy', name: 'Cy', workItemKeys: [] },
    ],
  );
  assert.equal(cov.checked, 3);
  assert.deepEqual(cov.covered, ['KAN-1', 'KAN-2']);
  assert.deepEqual(cov.uncovered, ['KAN-3']);
});

// ------------------------------------------------- graph rule in the engine

test('graph rule: uncovered assigned issue warns (-5) and is named', () => {
  const r = evaluateRelease([issue()], {
    ...CTX,
    graphAssignees: [{ accountId: 'acc-ada', name: 'Ada', workItemKeys: [] }],
  });
  assert.equal(r.score, 95);
  assert.equal(r.verdict, 'GO');
  assert.equal(r.warnings ?? r.warns, 1);
  const v = r.violations.find((x) => x.rule === 'graph-assignee-uncovered');
  assert.ok(v, 'graph violation present');
  assert.equal(v.issueKey, 'KAN-1');
  assert.match(v.message, /Teamwork Graph/);
});

test('graph rule: covered issue produces no graph violation', () => {
  const r = evaluateRelease([issue()], {
    ...CTX,
    graphAssignees: [{ accountId: 'acc-ada', name: 'Ada', workItemKeys: ['KAN-1'] }],
  });
  assert.equal(r.score, 100);
  assert.equal(r.violations.length, 0);
  assert.equal(r.graphCoverage.available, true);
});

test('graph rule fallback: graphAssignees null keeps the score identical', () => {
  const withNull = evaluateRelease([issue()], { ...CTX, graphAssignees: null });
  const without = evaluateRelease([issue()], CTX);
  assert.equal(withNull.score, without.score);
  assert.equal(withNull.violations.length, without.violations.length);
  assert.equal(withNull.graphCoverage.available, false);
});

test('graph rule fallback: graphAssignees absent keeps the score identical', () => {
  const r = evaluateRelease([issue({ blocksRelease: true })], CTX);
  assert.equal(r.score, 85);
  assert.equal(r.graphCoverage.available, false);
  assert.equal(r.violations.some((x) => x.rule === 'graph-assignee-uncovered'), false);
});

test('graph rule: two uncovered issues cost 10 points total', () => {
  const r = evaluateRelease(
    [issue({ key: 'KAN-1' }), issue({ key: 'KAN-2' })],
    { ...CTX, graphAssignees: [{ accountId: 'acc-ada', name: 'Ada', workItemKeys: [] }] },
  );
  assert.equal(r.score, 90);
  assert.equal(r.violations.filter((x) => x.rule === 'graph-assignee-uncovered').length, 2);
});

test('graph rule: uncovered done issue is ignored', () => {
  const r = evaluateRelease(
    [issue({ statusCategory: 'done', status: 'Done' })],
    { ...CTX, graphAssignees: [{ accountId: 'acc-ada', name: 'Ada', workItemKeys: [] }] },
  );
  assert.equal(r.score, 100);
  assert.equal(r.violations.length, 0);
});

// ------------------------------------------------- graph client parsing

test('userAri builds the identity ARI', () => {
  assert.equal(userAri('712020:abc'), 'ari:cloud:identity::user/712020:abc');
});

test('parseAssignedWorkPage: extracts keys and completion', () => {
  const p = parseAssignedWorkPage({
    data: {
      atlassianUserAssignedJiraWorkItems: {
        edges: [
          { node: { key: 'KAN-1' } },
          { node: { key: 'KAN-2' } },
          { node: {} },
          { node: null },
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
  });
  assert.equal(p.ok, true);
  assert.deepEqual(p.keys, ['KAN-1', 'KAN-2']);
  assert.equal(p.complete, true);
});

test('parseAssignedWorkPage: hasNextPage keeps paging state', () => {
  const p = parseAssignedWorkPage({
    data: {
      atlassianUserAssignedJiraWorkItems: {
        edges: [{ node: { key: 'KAN-1' } }],
        pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
      },
    },
  });
  assert.equal(p.ok, true);
  assert.equal(p.complete, false);
  assert.equal(p.endCursor, 'cursor-1');
});

test('parseAssignedWorkPage: GraphQL errors with no data are not ok', () => {
  const p = parseAssignedWorkPage({
    errors: [{ message: 'DataFetchingException: operation name invalid' }],
  });
  assert.equal(p.ok, false);
  assert.match(p.note, /DataFetchingException/);
});

test('parseAssignedWorkPage: null payload is not ok', () => {
  const p = parseAssignedWorkPage(null);
  assert.equal(p.ok, false);
  assert.deepEqual(p.keys, []);
});

test('parseAssignedWorkPage: empty connection is ok with zero keys', () => {
  const p = parseAssignedWorkPage({
    data: {
      atlassianUserAssignedJiraWorkItems: {
        edges: [],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
  });
  assert.equal(p.ok, true);
  assert.deepEqual(p.keys, []);
  assert.equal(p.complete, true);
});

// ------------------------------------------------- fetchAssigneeGraph

function fakeAsUser(handler) {
  return () => ({
    requestTeamworkGraph: async (query, variables) => {
      const body = await handler(variables);
      return { json: async () => body };
    },
  });
}

function pageBody(keys, hasNextPage = false, endCursor = null) {
  return {
    data: {
      atlassianUserAssignedJiraWorkItems: {
        edges: keys.map((key) => ({ node: { key } })),
        pageInfo: { hasNextPage, endCursor },
      },
    },
  };
}

test('fetchAssigneeGraph: returns per-assignee work item keys', async () => {
  const asUserFn = fakeAsUser(async () => pageBody(['KAN-1', 'KAN-7']));
  const r = await fetchAssigneeGraph([issue()], { asUserFn });
  assert.equal(r.available, true);
  assert.equal(r.queriedAssignees, 1);
  assert.deepEqual(r.assignees[0].workItemKeys, ['KAN-1', 'KAN-7']);
});

test('fetchAssigneeGraph: transport failure degrades to unavailable', async () => {
  const asUserFn = () => ({
    requestTeamworkGraph: async () => {
      throw new Error('network down');
    },
  });
  const r = await fetchAssigneeGraph([issue()], { asUserFn });
  assert.equal(r.available, false);
  assert.deepEqual(r.assignees, []);
});

test('fetchAssigneeGraph: GraphQL error page degrades to unavailable', async () => {
  const asUserFn = fakeAsUser(async () => ({ errors: [{ message: 'boom' }] }));
  const r = await fetchAssigneeGraph([issue()], { asUserFn });
  assert.equal(r.available, false);
});

test('fetchAssigneeGraph: no assigned open issues skips the graph', async () => {
  let called = false;
  const asUserFn = () => ({
    requestTeamworkGraph: async () => {
      called = true;
      return { json: async () => pageBody([]) };
    },
  });
  const r = await fetchAssigneeGraph([issue({ assignee: null, assigneeAccountId: null })], {
    asUserFn,
  });
  assert.equal(r.available, false);
  assert.equal(called, false);
});

test('fetchAssigneeGraph: follows pagination cursors', async () => {
  const asUserFn = fakeAsUser(async (variables) => {
    if (!variables.after) return pageBody(['KAN-1'], true, 'c1');
    return pageBody(['KAN-2'], false, null);
  });
  const r = await fetchAssigneeGraph([issue()], { asUserFn });
  assert.equal(r.available, true);
  assert.deepEqual(r.assignees[0].workItemKeys, ['KAN-1', 'KAN-2']);
});

test('fetchAssigneeGraph: one failing assignee poisons the whole read (no partial evidence)', async () => {
  const asUserFn = fakeAsUser(async (variables) => {
    if (variables.userId.endsWith('acc-bo')) return { errors: [{ message: 'denied' }] };
    return pageBody(['KAN-1']);
  });
  const r = await fetchAssigneeGraph(
    [issue(), issue({ key: 'KAN-2', assignee: 'Bo', assigneeAccountId: 'acc-bo' })],
    { asUserFn },
  );
  assert.equal(r.available, false);
});

// ------------------------------------------------- extra rules/trend/gate

test('rules: normalizeIssue exposes id and assigneeAccountId', () => {
  const n = normalizeIssue({
    key: 'KAN-5',
    id: 10042,
    fields: {
      summary: 'X',
      status: { name: 'To Do', statusCategory: { key: 'new' } },
      priority: { name: 'High' },
      assignee: { accountId: 'acc-9', displayName: 'Dee' },
      subtasks: [],
      labels: [],
      fixVersions: [{ name: '1.0' }],
    },
  });
  assert.equal(n.id, '10042');
  assert.equal(n.assigneeAccountId, 'acc-9');
  assert.equal(n.assignee, 'Dee');
});

test('rules: score never goes below zero', () => {
  const many = Array.from({ length: 10 }, (_, i) =>
    issue({ key: `KAN-${i}`, blocksRelease: true, subtasksOpen: 1 }),
  );
  const r = evaluateRelease(many, CTX);
  assert.equal(r.score, 0);
  assert.equal(r.verdict, 'NO-GO');
});

test('rules: failOnUnassigned escalates unassigned to a fail', () => {
  const r = evaluateRelease([issue({ assignee: null, assigneeAccountId: null })], CTX, {
    failOnOpenBlocker: true,
    failOnUnassigned: true,
    requireChecklistPage: true,
    warnThreshold: 80,
  });
  assert.equal(r.verdict, 'NO-GO');
  assert.equal(r.fails, 1);
});

test('trend: points from other versions are ignored', () => {
  const t = computeScoreTrend(
    [
      { projectKey: 'KAN', versionName: '2.0', evaluatedAt: 1000, score: 10, verdict: 'NO-GO' },
      { projectKey: 'KAN', versionName: '1.0', evaluatedAt: 1000, score: 90, verdict: 'GO' },
      { projectKey: 'KAN', versionName: '1.0', evaluatedAt: 2000, score: 95, verdict: 'GO' },
    ],
    'KAN',
    '1.0',
  );
  assert.equal(t.evaluations, 2);
  assert.equal(t.current, 95);
  assert.equal(t.direction, 'improving');
});

test('trend: flat slope within noise reads flat', () => {
  const day = 24 * 60 * 60 * 1000;
  const t = computeScoreTrend(
    [
      { projectKey: 'KAN', versionName: '1.0', evaluatedAt: 0, score: 90, verdict: 'GO' },
      { projectKey: 'KAN', versionName: '1.0', evaluatedAt: day, score: 90, verdict: 'GO' },
    ],
    'KAN',
    '1.0',
  );
  assert.equal(t.slopePerDay, 0);
  assert.equal(t.direction, 'flat');
});

test('gate: checklist follow-up dedupe key is the release-level key', () => {
  assert.equal(followUpDedupeKey({ issueKey: null, rules: ['missing-checklist'] }), '__release__|missing-checklist');
});

test('gate: decideTransitionGate ignores versions without snapshots', () => {
  const d = decideTransitionGate(['1.0', '2.0'], { '1.0': null, '2.0': null });
  assert.equal(d.blocked, false);
});

test('gate: planGateActions merges multi-rule follow-ups for one issue', () => {
  const evaluation = evaluateRelease(
    [issue({ blocksRelease: true, subtasksOpen: 2 })],
    CTX,
  );
  const plan = planGateActions(evaluation, { direction: 'flat' });
  assert.equal(plan.followUpIssues.length, 1);
  assert.deepEqual(plan.followUpIssues[0].rules.sort(), ['open-blocker', 'open-subtasks']);
});
