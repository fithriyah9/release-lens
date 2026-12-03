'use strict';

/**
 * ReleaseLens — evaluation orchestration.
 * One evaluation = fetch real Jira issues for a fixVersion, check the
 * Confluence checklist, run the pure rule engine, persist a snapshot to
 * Forge Storage (history feeds the score trend), compute the trend and
 * the acting-gate plan, and — when asked — execute the plan against
 * Jira (follow-up issues, hold comments, gate flags).
 */

const { storage } = require('@forge/api');
const {
  evaluateRelease,
  computeScoreTrend,
  planGateActions,
  normalizeIssue,
  historyKey,
  latestKey,
  followupsKey,
  followUpDedupeKey,
  INDEX_KEY,
  HISTORY_LIMIT,
} = require('./rules');
const jira = require('./jira');
const graph = require('./graph');

async function loadHistory(projectKey, versionName) {
  const history = await storage.get(historyKey(projectKey, versionName));
  return Array.isArray(history) ? history : [];
}

async function loadLatest(projectKey, versionName) {
  return (await storage.get(latestKey(projectKey, versionName))) || null;
}

async function registerRelease(projectKey, versionName) {
  const index = (await storage.get(INDEX_KEY)) || [];
  if (!index.some((e) => e.projectKey === projectKey && e.versionName === versionName)) {
    index.push({ projectKey, versionName });
    await storage.set(INDEX_KEY, index);
  }
}

/**
 * Execute a gate plan against Jira. Idempotent: a follow-up that was
 * already created for the same source issue + rule set is never
 * duplicated (the created keys are remembered in Forge Storage).
 * Individual failures are collected, never thrown — one bad create
 * must not lose the rest of the plan.
 */
async function executeGatePlan(projectKey, versionName, plan) {
  const record = (await storage.get(followupsKey(projectKey, versionName))) || {};
  const created = [];
  const skipped = [];
  const errors = [];

  for (const item of plan.followUpIssues || []) {
    const dedupeKey = followUpDedupeKey(item);
    if (record[dedupeKey]) {
      skipped.push({ sourceIssueKey: item.sourceIssueKey, followUpKey: record[dedupeKey] });
      continue;
    }
    try {
      const followUpKey = await jira.createFollowUpIssue(projectKey, item, versionName, plan);
      record[dedupeKey] = followUpKey;
      created.push({ sourceIssueKey: item.sourceIssueKey, followUpKey });
      // Hold notice on the follow-up itself: the audit trail of the gate.
      await jira
        .addIssueComment(followUpKey, [
          `ReleaseLens gate hold: fix version ${versionName} in ${projectKey} is ${
            plan.gateBlocked ? 'BLOCKED' : 'open'
          } (verdict ${plan.verdict}, score ${plan.score}/${plan.threshold} threshold).`,
          'This follow-up was created automatically because the gate failed. ' +
            'The release stays held until a re-evaluation scores at or above the threshold with no failing rules.',
        ])
        .catch(() => {});
      if (item.sourceIssueKey) {
        await jira
          .linkIssues(followUpKey, item.sourceIssueKey, item.linkType || 'Blocks')
          .catch(() => {});
      }
    } catch (err) {
      errors.push({ sourceIssueKey: item.sourceIssueKey, error: String((err && err.message) || err) });
    }
  }
  await storage.set(followupsKey(projectKey, versionName), record);

  // Machine-readable gate flag on each failing source issue, so the hold
  // is visible in Jira data (and readable by other tooling) even where
  // the workflow validator is not attached to a workflow.
  if (plan.gateBlocked) {
    const sourceKeys = [
      ...new Set((plan.followUpIssues || []).map((f) => f.sourceIssueKey).filter(Boolean)),
    ];
    for (const key of sourceKeys) {
      await jira
        .setIssueProperty(key, 'releaselens-gate', {
          projectKey,
          versionName,
          gateBlocked: true,
          score: plan.score,
          verdict: plan.verdict,
          evaluatedAt: new Date().toISOString(),
        })
        .catch(() => {});
    }
  }

  return { created, skipped, errors };
}

/**
 * Evaluate one fixVersion end to end and persist the snapshot.
 * options.executeGate: also run the acting gate against Jira.
 * Returns the full latest-snapshot object (evaluation, issues, trend,
 * gate plan, checklist state) plus gateExecution when executed.
 */
async function evaluateAndStore(projectKey, versionName, options = {}) {
  const rawIssues = await jira.fetchVersionIssues(projectKey, versionName);
  const issues = rawIssues.map(normalizeIssue);
  const checklist = await jira.findChecklistPage(projectKey, versionName);
  // Teamwork Graph evidence (2026-12-04): which of these issues does the
  // graph connect to their Jira assignee? Never throws — an unreadable
  // graph yields available:false and the graph rule stays silent.
  const graphEvidence = await graph.fetchAssigneeGraph(issues);

  const evaluation = evaluateRelease(issues, {
    checklistPageFound: checklist.found,
    graphAssignees: graphEvidence.available ? graphEvidence.assignees : null,
  });
  const evaluatedAt = new Date().toISOString();
  const snapshot = {
    projectKey,
    versionName,
    evaluatedAt,
    score: evaluation.score,
    verdict: evaluation.verdict,
    fails: evaluation.fails,
    warns: evaluation.warns,
    issueCount: issues.length,
    checklistPageFound: checklist.found,
  };

  const history = await loadHistory(projectKey, versionName);
  history.push(snapshot);
  const trimmed = history.slice(-HISTORY_LIMIT);
  await storage.set(historyKey(projectKey, versionName), trimmed);

  const trend = computeScoreTrend(trimmed, projectKey, versionName);
  const plan = planGateActions({ ...evaluation, projectKey, versionName }, trend);

  const latest = {
    ...snapshot,
    evaluation,
    issues,
    trend,
    gate: plan,
    graph: {
      available: graphEvidence.available,
      note: graphEvidence.note,
      queriedAssignees: graphEvidence.queriedAssignees,
      coverage: evaluation.graphCoverage || null,
    },
    checklist: {
      found: checklist.found,
      available: checklist.available,
      title: checklist.page ? checklist.page.title : null,
    },
  };
  await storage.set(latestKey(projectKey, versionName), latest);
  await registerRelease(projectKey, versionName);

  let gateExecution = null;
  if (options.executeGate) {
    gateExecution = await executeGatePlan(projectKey, versionName, plan);
  }
  return { ...latest, gateExecution };
}

module.exports = { evaluateAndStore, executeGatePlan, loadHistory, loadLatest, registerRelease };
