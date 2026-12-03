'use strict';

/**
 * ReleaseLens — Teamwork Graph client (added 2026-12-04, closing the
 * round-2 field-research gap: the manifest declared read:graph:* scopes
 * but no code ever queried the graph).
 *
 * Official pattern (developer.atlassian.com/platform/forge/
 * call-the-teamwork-graph-api + /platform/teamwork-graph/curated-queries):
 *   - Backend calls go through `api.asUser().requestTeamworkGraph(query,
 *     variables, operationName)` from @forge/api. There is NO asApp()
 *     variant — the graph is always read as a user, and every row is
 *     permission-filtered for that user.
 *   - We use a CURATED query (typed root field, no registration step):
 *     `atlassianUserAssignedJiraWorkItems` — the Jira work items the
 *     graph connects to a user as assignee. It starts from AtlassianUser
 *     and returns JiraWorkItem, so it reads exactly the object types our
 *     manifest scopes declare (read:graph:user:atlassian +
 *     read:graph:issue:jira).
 *   - Every operation needs a name shaped `[company]_[operation]`
 *     (company >= 3 chars, operation >= 4). Without it the API answers
 *     HTTP 200 with a DataFetchingException, so `res.ok` alone is NOT a
 *     success check — GraphQL `errors` must be inspected.
 *   - Connections cap `first` at 25 and page with `after`.
 *   - A missing/disabled scope does NOT error: rows silently vanish.
 *
 * GRACEFUL BY DESIGN (same contract as the Confluence checklist check):
 * this module NEVER throws. Any failure — no user context, transport
 * error, GraphQL errors, malformed payload — resolves to
 * { available: false, assignees: [], note } and the deterministic rule
 * that consumes the data stays silent. An unreadable graph can never
 * fail a release evaluation.
 */

const api = require('@forge/api');

const OP_PREFIX = 'releaselens_';
const PAGE_SIZE = 25;
const MAX_ASSIGNEES = 10; // distinct assignees queried per evaluation
const MAX_PAGES = 4; // per assignee: at most 100 graph work items

const ASSIGNED_WORK_QUERY = `
query releaselens_assignedWorkItems($userId: ID!, $first: Int, $after: String) {
  atlassianUserAssignedJiraWorkItems(userId: $userId, first: $first, after: $after) {
    edges {
      node {
        ... on JiraWorkItem {
          key
        }
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}`;

function userAri(accountId) {
  return `ari:cloud:identity::user/${accountId}`;
}

/**
 * One Teamwork Graph call as the given user. Resolves to the parsed
 * JSON body, or null on any transport/parse failure. Never throws.
 */
async function callGraph(query, variables, operationName, asUserFn) {
  try {
    const caller = typeof asUserFn === 'function' ? asUserFn : api.asUser;
    const res = await caller().requestTeamworkGraph(query, variables, operationName);
    if (!res || typeof res.json !== 'function') return null;
    return await res.json().catch(() => null);
  } catch (err) {
    return null;
  }
}

/**
 * Extract { ok, keys, complete, note } from one GraphQL response page
 * of the assigned-work connection. PURE — unit-tested.
 * ok=false means the page carried GraphQL errors or no usable data:
 * callers must treat that as "could not read", never as "nothing there".
 */
function parseAssignedWorkPage(json) {
  const errors = json && Array.isArray(json.errors) ? json.errors : [];
  const conn = json && json.data ? json.data.atlassianUserAssignedJiraWorkItems : null;
  if (!conn || !Array.isArray(conn.edges)) {
    const first = errors[0];
    return {
      ok: false,
      keys: [],
      complete: false,
      note: first
        ? `Teamwork Graph error: ${String(first.message || first).slice(0, 200)}`
        : 'Teamwork Graph returned no data',
    };
  }
  const keys = [];
  for (const edge of conn.edges) {
    const node = edge && edge.node;
    if (node && typeof node.key === 'string' && node.key) keys.push(node.key);
  }
  return {
    ok: true,
    keys,
    complete: !(conn.pageInfo && conn.pageInfo.hasNextPage),
    endCursor: conn.pageInfo ? conn.pageInfo.endCursor : null,
    note: errors.length ? 'Teamwork Graph returned partial data with errors' : null,
  };
}

/** All graph work-item keys for one assignee (paged, capped). */
async function fetchAssignedKeys(accountId, asUserFn) {
  const keys = [];
  let after = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const json = await callGraph(
      ASSIGNED_WORK_QUERY,
      { userId: userAri(accountId), first: PAGE_SIZE, after },
      `${OP_PREFIX}assignedWorkItems`,
      asUserFn,
    );
    const parsed = parseAssignedWorkPage(json);
    if (!parsed.ok) return { ok: false, keys, note: parsed.note };
    keys.push(...parsed.keys);
    if (parsed.complete || !parsed.endCursor) return { ok: true, keys, note: parsed.note };
    after = parsed.endCursor;
  }
  return { ok: true, keys, note: 'Assigned-work list truncated at the page cap' };
}

/**
 * The evaluation-facing entry point. Given the normalized issues of a
 * fixVersion, query the graph for each distinct assignee and return
 *   { available, assignees: [{ accountId, name, workItemKeys }],
 *     queriedAssignees, note }
 * available=false (with an explanatory note) whenever the graph could
 * not be read for ANY assignee — partial evidence is not used, so the
 * downstream rule never fires on a half-read graph.
 *
 * `options.asUserFn` exists for tests; production uses api.asUser.
 */
async function fetchAssigneeGraph(issues, options = {}) {
  const unavailable = (note) => ({ available: false, assignees: [], queriedAssignees: 0, note });
  try {
    const byAccount = new Map();
    for (const issue of issues || []) {
      if (!issue || issue.statusCategory === 'done') continue;
      if (!issue.assigneeAccountId) continue;
      if (!byAccount.has(issue.assigneeAccountId)) {
        byAccount.set(issue.assigneeAccountId, issue.assignee || issue.assigneeAccountId);
      }
    }
    if (byAccount.size === 0) {
      return unavailable('No assigned open issues — Teamwork Graph not queried');
    }
    const accountIds = [...byAccount.keys()].slice(0, MAX_ASSIGNEES);
    const assignees = [];
    for (const accountId of accountIds) {
      const r = await fetchAssignedKeys(accountId, options.asUserFn);
      if (!r.ok) {
        return unavailable(r.note || 'Teamwork Graph could not be read');
      }
      assignees.push({
        accountId,
        name: byAccount.get(accountId),
        workItemKeys: [...new Set(r.keys)],
      });
    }
    return {
      available: true,
      assignees,
      queriedAssignees: accountIds.length,
      note:
        byAccount.size > accountIds.length
          ? `Queried the first ${accountIds.length} of ${byAccount.size} assignees (cap)`
          : null,
    };
  } catch (err) {
    return unavailable(`Teamwork Graph unavailable: ${String((err && err.message) || err).slice(0, 200)}`);
  }
}

module.exports = {
  ASSIGNED_WORK_QUERY,
  OP_PREFIX,
  PAGE_SIZE,
  userAri,
  parseAssignedWorkPage,
  fetchAssigneeGraph,
};
