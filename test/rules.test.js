'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {
  evaluateRelease,
  computeScoreTrend,
  planGateActions,
  normalizeIssue,
  decideTransitionGate,
  followUpDedupeKey,
  historyKey,
  latestKey,
  followupsKey,
  INDEX_KEY,
} = require('../src/rules');

test('clean release scores 100 and GO', () => {
  const r = evaluateRelease(
    [{ key: 'REL-1', summary: 'Done thing', statusCategory: 'done', priority: 'High', assignee: 'a', subtasksOpen: 0, blocksRelease: true }],
    { checklistPageFound: true },
  );
  assert.equal(r.score, 100);
  assert.equal(r.verdict, 'GO');
});

test('open blocker + missing checklist is NO-GO', () => {
  const r = evaluateRelease(
    [{ key: 'REL-2', summary: 'Blocker', statusCategory: 'indeterminate', priority: 'Highest', assignee: 'a', subtasksOpen: 0, blocksRelease: true }],
    { checklistPageFound: false },
  );
  assert.equal(r.verdict, 'NO-GO');
  assert.equal(r.fails, 2);
  assert.equal(r.score, 70);
});

// --- Score trend per fixVersion (headline feature, 2026-12-03) ---

test('trend: improving series gives direction, delta and slope', () => {
  const history = [
    { projectKey: 'REL', versionName: 'v2.4', evaluatedAt: '2026-12-01T00:00:00.000Z', score: 55, verdict: 'NO-GO' },
    { projectKey: 'REL', versionName: 'v2.4', evaluatedAt: '2026-12-02T00:00:00.000Z', score: 70, verdict: 'NO-GO' },
    { projectKey: 'REL', versionName: 'v2.4', evaluatedAt: '2026-12-03T00:00:00.000Z', score: 85, verdict: 'GO' },
  ];
  const t = computeScoreTrend(history, 'REL', 'v2.4');
  assert.equal(t.evaluations, 3);
  assert.equal(t.current, 85);
  assert.equal(t.previous, 70);
  assert.equal(t.delta, 15);
  assert.equal(t.direction, 'improving');
  assert.equal(t.slopePerDay, 15);
});

test('trend: unsorted input is sorted; other projects/versions are ignored', () => {
  const history = [
    { projectKey: 'REL', versionName: 'v2.4', evaluatedAt: '2026-12-03T00:00:00.000Z', score: 40, verdict: 'NO-GO' },
    { projectKey: 'OTHER', versionName: 'v2.4', evaluatedAt: '2026-12-02T00:00:00.000Z', score: 99, verdict: 'GO' },
    { projectKey: 'REL', versionName: 'v9.9', evaluatedAt: '2026-12-02T00:00:00.000Z', score: 99, verdict: 'GO' },
    { projectKey: 'REL', versionName: 'v2.4', evaluatedAt: '2026-12-01T00:00:00.000Z', score: 60, verdict: 'NO-GO' },
  ];
  const t = computeScoreTrend(history, 'REL', 'v2.4');
  assert.equal(t.evaluations, 2);
  assert.equal(t.points[0].score, 60);
  assert.equal(t.points[1].score, 40);
  assert.equal(t.direction, 'declining');
  assert.equal(t.delta, -20);
});

test('trend: a single snapshot is insufficient-data', () => {
  const t = computeScoreTrend(
    [{ projectKey: 'REL', versionName: 'v2.4', evaluatedAt: '2026-12-01T00:00:00.000Z', score: 42, verdict: 'NO-GO' }],
    'REL',
    'v2.4',
  );
  assert.equal(t.direction, 'insufficient-data');
  assert.equal(t.current, 42);
  assert.equal(t.delta, null);
  assert.equal(t.slopePerDay, null);
});

// --- Acting gate (headline feature, 2026-12-03) ---

test('gate: NO-GO merges fails per issue, adds checklist follow-up, blocks transition', () => {
  const evaluation = evaluateRelease(
    [
      // one issue failing two rules (blocker + open subtasks) => ONE follow-up
      { key: 'REL-7', summary: 'Crash on export', statusCategory: 'indeterminate', priority: 'Highest', assignee: 'a', subtasksOpen: 2, blocksRelease: true },
    ],
    { checklistPageFound: false },
  );
  const plan = planGateActions({ ...evaluation, projectKey: 'REL', versionName: 'v2.4' }, null);
  assert.equal(plan.gateBlocked, true);
  assert.equal(plan.followUpIssues.length, 2); // REL-7 merged + missing-checklist
  const merged = plan.followUpIssues.find((f) => f.sourceIssueKey === 'REL-7');
  assert.deepEqual(merged.rules, ['open-blocker', 'open-subtasks']);
  const checklist = plan.followUpIssues.find((f) => f.sourceIssueKey === null);
  assert.deepEqual(checklist.rules, ['missing-checklist']);
  assert.equal(plan.blockedTransitions.length, 1);
  assert.equal(plan.blockedTransitions[0].versionName, 'v2.4');
  assert.equal(plan.blockedTransitions[0].transition, 'Release');
});

test('gate: clean GO evaluation produces no actions', () => {
  const evaluation = evaluateRelease(
    [{ key: 'REL-1', summary: 'Done thing', statusCategory: 'done', priority: 'High', assignee: 'a', subtasksOpen: 0, blocksRelease: true }],
    { checklistPageFound: true },
  );
  const plan = planGateActions({ ...evaluation, projectKey: 'REL', versionName: 'v2.4' }, null);
  assert.equal(plan.gateBlocked, false);
  assert.deepEqual(plan.followUpIssues, []);
  assert.deepEqual(plan.blockedTransitions, []);
});

test('gate: warnings-only score below threshold blocks transition but creates no follow-ups', () => {
  const issues = [1, 2, 3, 4, 5].map((n) => ({
    key: `REL-${n}`, summary: 'Unassigned work', statusCategory: 'indeterminate', priority: 'Medium', assignee: null, subtasksOpen: 0, blocksRelease: false,
  }));
  const evaluation = evaluateRelease(issues, { checklistPageFound: true });
  assert.equal(evaluation.verdict, 'GO-WITH-WARNINGS');
  assert.equal(evaluation.score, 75);
  const plan = planGateActions({ ...evaluation, projectKey: 'REL', versionName: 'v2.4' }, null);
  assert.equal(plan.gateBlocked, true); // 75 < threshold 80
  assert.deepEqual(plan.followUpIssues, []); // warnings never spawn follow-ups
  assert.equal(plan.blockedTransitions.length, 1);
});

test('gate: declining trend is cited in the block reason', () => {
  const evaluation = evaluateRelease(
    [{ key: 'REL-9', summary: 'Blocker', statusCategory: 'new', priority: 'Highest', assignee: 'a', subtasksOpen: 0, blocksRelease: true }],
    { checklistPageFound: true },
  );
  const trend = computeScoreTrend(
    [
      { projectKey: 'REL', versionName: 'v2.4', evaluatedAt: '2026-12-01T00:00:00.000Z', score: 90, verdict: 'GO' },
      { projectKey: 'REL', versionName: 'v2.4', evaluatedAt: '2026-12-02T00:00:00.000Z', score: 85, verdict: 'NO-GO' },
    ],
    'REL',
    'v2.4',
  );
  const plan = planGateActions({ ...evaluation, projectKey: 'REL', versionName: 'v2.4' }, trend);
  assert.equal(plan.trendDirection, 'declining');
  assert.match(plan.blockedTransitions[0].reason, /declining/);
});

// --- Fase 2: Jira issue normalization (pure) ---

test('normalizeIssue: maps a raw Jira REST issue into the engine shape', () => {
  const raw = {
    key: 'KAN-12',
    fields: {
      summary: 'Export crashes on large files',
      status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
      priority: { name: 'Highest' },
      assignee: { accountId: 'abc', displayName: 'Fith R' },
      labels: ['backend'],
      fixVersions: [{ name: '1.0' }],
      subtasks: [
        { fields: { status: { statusCategory: { key: 'done' } } } },
        { fields: { status: { statusCategory: { key: 'new' } } } },
        { fields: { status: { statusCategory: { key: 'indeterminate' } } } },
      ],
    },
  };
  const n = normalizeIssue(raw);
  assert.equal(n.key, 'KAN-12');
  assert.equal(n.statusCategory, 'indeterminate');
  assert.equal(n.assignee, 'Fith R');
  assert.equal(n.subtasksOpen, 2); // done subtask excluded
  assert.equal(n.blocksRelease, true); // Highest priority is a blocker signal
  assert.deepEqual(n.fixVersions, ['1.0']);
});

test('normalizeIssue: release-blocker label marks a blocker; plain issue does not block', () => {
  const base = {
    fields: {
      summary: 'x',
      status: { name: 'To Do', statusCategory: { key: 'new' } },
      priority: { name: 'Medium' },
      assignee: null,
      subtasks: [],
      fixVersions: [],
    },
  };
  const labelled = normalizeIssue({ key: 'KAN-1', fields: { ...base.fields, labels: ['Release-Blocker'] } });
  assert.equal(labelled.blocksRelease, true); // case-insensitive label match
  const plain = normalizeIssue({ key: 'KAN-2', fields: { ...base.fields, labels: ['ui'] } });
  assert.equal(plain.blocksRelease, false);
  assert.equal(plain.assignee, null);
  assert.equal(plain.subtasksOpen, 0);
});

test('normalizeIssue: missing fields degrade safely', () => {
  const n = normalizeIssue({ key: 'KAN-9', fields: {} });
  assert.equal(n.statusCategory, 'new');
  assert.equal(n.priority, 'None');
  assert.equal(n.blocksRelease, false);
  assert.deepEqual(n.fixVersions, []);
});

// --- Fase 2: transition gate decision (pure, fail-open) ---

function blockedSnapshot() {
  const evaluation = evaluateRelease(
    [{ key: 'KAN-1', summary: 'B', statusCategory: 'new', priority: 'Highest', assignee: 'a', subtasksOpen: 0, blocksRelease: true }],
    { checklistPageFound: true },
  );
  const gate = planGateActions({ ...evaluation, projectKey: 'KAN', versionName: '1.0' }, null);
  return { score: evaluation.score, verdict: evaluation.verdict, gate };
}

test('transition gate: a stored blocked gate blocks, with the plan reason', () => {
  const d = decideTransitionGate(['1.0'], { '1.0': blockedSnapshot() });
  assert.equal(d.blocked, true);
  assert.equal(d.reasons.length, 1);
  assert.match(d.reasons[0], /Release gate blocked/);
});

test('transition gate: no snapshot or an open gate allows the transition (fail-open)', () => {
  assert.deepEqual(decideTransitionGate(['1.0'], {}), { blocked: false, reasons: [] });
  assert.deepEqual(decideTransitionGate(['1.0'], { '1.0': null }), { blocked: false, reasons: [] });
  const openSnap = blockedSnapshot();
  openSnap.gate = { ...openSnap.gate, gateBlocked: false, blockedTransitions: [] };
  assert.equal(decideTransitionGate(['1.0'], { '1.0': openSnap }).blocked, false);
  assert.deepEqual(decideTransitionGate([], { '1.0': blockedSnapshot() }), { blocked: false, reasons: [] });
});

test('transition gate: any blocked version among several blocks', () => {
  const d = decideTransitionGate(['2.0', '1.0'], { '1.0': blockedSnapshot(), '2.0': null });
  assert.equal(d.blocked, true);
});

// --- Fase 2: storage keys + follow-up dedupe (pure) ---

test('storage keys: parts are encoded, prefixes are distinct', () => {
  assert.equal(historyKey('KAN', '1.0 beta'), 'history:KAN:1.0#20beta');
  assert.equal(latestKey('KAN', '1.0'), 'latest:KAN:1.0');
  assert.notEqual(historyKey('KAN', '1.0'), latestKey('KAN', '1.0'));
  assert.equal(INDEX_KEY, 'releases:index');
});

// Regression (live 2026-12-20): fix version "Billing v2.0" killed the
// panel — encodeURIComponent emitted %20 and Forge KVS rejected the
// key ("Field 'key' must match pattern ..."). Every key builder must
// satisfy the documented KVS pattern for arbitrary version names.
test('storage keys: match Forge KVS key pattern for any version name', () => {
  const KVS_KEY = /^(?!\s+$)[a-zA-Z0-9:._\s-#]+$/;
  const names = [
    'Billing v2.0',
    '1.0 beta',
    'release/2026 (final)',
    'v2: hotfix #3',
    '100% done!',
    'ünïcödé ✨',
    'a:b',
    'a#3Ab',
  ];
  for (const name of names) {
    for (const key of [historyKey('SAM1', name), latestKey('SAM1', name), followupsKey('SAM1', name)]) {
      assert.match(key, KVS_KEY, key);
      assert.ok(key.length <= 500, key);
    }
  }
  assert.equal(historyKey('SAM1', 'Billing v2.0'), 'history:SAM1:Billing#20v2.0');
  // Injective: escaping must not merge distinct version names.
  assert.notEqual(historyKey('SAM1', 'a b'), historyKey('SAM1', 'a#20b'));
  assert.notEqual(historyKey('SAM1', 'a:b'), historyKey('SAM1', 'a#3Ab'));
});

test('followUpDedupeKey: stable per issue+rules, differs when rules differ', () => {
  const a = followUpDedupeKey({ sourceIssueKey: 'KAN-1', rules: ['open-subtasks', 'open-blocker'] });
  const b = followUpDedupeKey({ sourceIssueKey: 'KAN-1', rules: ['open-blocker', 'open-subtasks'] });
  assert.equal(a, b); // rule order does not matter
  const c = followUpDedupeKey({ sourceIssueKey: 'KAN-1', rules: ['open-blocker'] });
  assert.notEqual(a, c);
  const releaseLevel = followUpDedupeKey({ sourceIssueKey: null, rules: ['missing-checklist'] });
  assert.match(releaseLevel, /^__release__\|/);
});
