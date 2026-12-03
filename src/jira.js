'use strict';

/**
 * ReleaseLens — Jira / Confluence access via @forge/api (asApp).
 * All Forge-dependent HTTP lives here so rules.js stays pure and
 * index.js / evaluate.js stay readable. Every helper throws on a
 * non-OK product response EXCEPT findChecklistPage, which is graceful
 * by design: a site without Confluence (or without a checklist page)
 * must never crash an evaluation.
 */

const { asApp, route } = require('@forge/api');

const ISSUE_FIELDS = [
  'summary',
  'status',
  'priority',
  'assignee',
  'subtasks',
  'labels',
  'fixVersions',
  'project',
];

function escapeJqlValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function expectJson(res, what) {
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${what} failed: HTTP ${res.status} ${body.slice(0, 300)}`);
  }
  return res.json();
}

/** All issues in a project carrying a fixVersion (paginated, capped). */
async function fetchVersionIssues(projectKey, versionName, maxTotal = 300) {
  const jql = `project = "${escapeJqlValue(projectKey)}" AND fixVersion = "${escapeJqlValue(
    versionName,
  )}" ORDER BY created ASC`;
  const fields = ISSUE_FIELDS.join(',');
  const all = [];
  let nextPageToken = null;
  for (let page = 0; page < 10 && all.length < maxTotal; page += 1) {
    // NOTE: the path must stay a static `route` template — assembling it
    // into a string first and passing route`${path}` is rejected by the
    // product fetch API ("Disallowing path manipulation attempt"),
    // because the whole path then arrives as one interpolated value.
    const res = nextPageToken
      ? await asApp().requestJira(
          route`/rest/api/3/search/jql?jql=${jql}&fields=${fields}&maxResults=100&nextPageToken=${nextPageToken}`,
        )
      : await asApp().requestJira(
          route`/rest/api/3/search/jql?jql=${jql}&fields=${fields}&maxResults=100`,
        );
    const data = await expectJson(res, 'Jira issue search');
    all.push(...(data.issues || []));
    if (data.isLast || !data.nextPageToken) break;
    nextPageToken = data.nextPageToken;
  }
  return all.slice(0, maxTotal);
}

/** One issue by key, with the fields the engine needs. */
async function getIssue(issueKey) {
  const res = await asApp().requestJira(
    route`/rest/api/3/issue/${issueKey}?fields=${ISSUE_FIELDS.join(',')}`,
  );
  return expectJson(res, `Get issue ${issueKey}`);
}

/** Unreleased, unarchived versions of a project, earliest release first. */
async function listProjectVersions(projectKey) {
  const res = await asApp().requestJira(route`/rest/api/3/project/${projectKey}/versions`);
  const versions = await expectJson(res, `List versions for ${projectKey}`);
  return (versions || [])
    .filter((v) => !v.released && !v.archived)
    .sort((a, b) => {
      if (a.releaseDate && b.releaseDate) return a.releaseDate < b.releaseDate ? -1 : 1;
      if (a.releaseDate) return -1;
      if (b.releaseDate) return 1;
      return String(a.name).localeCompare(String(b.name));
    });
}

/** Project keys on the site (used by the daily scan when nothing is registered yet). */
async function listProjects(maxResults = 50) {
  const res = await asApp().requestJira(route`/rest/api/3/project/search?maxResults=${maxResults}`);
  const data = await expectJson(res, 'List projects');
  return (data.values || []).map((p) => ({ key: p.key, name: p.name }));
}

/** Minimal Atlassian Document Format document from plain paragraphs. */
function adfFromParagraphs(paragraphs) {
  return {
    type: 'doc',
    version: 1,
    content: paragraphs
      .filter((t) => typeof t === 'string' && t.length > 0)
      .map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
  };
}

/** Create an issue; returns the new issue key. */
async function createIssue(projectKey, summary, paragraphs, labels = []) {
  const body = {
    fields: {
      project: { key: projectKey },
      summary,
      issuetype: { name: 'Task' },
      description: adfFromParagraphs(paragraphs),
      labels,
    },
  };
  const res = await asApp().requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await expectJson(res, `Create issue in ${projectKey}`);
  return data.key;
}

/** Create the follow-up issue for one planned gate action; returns its key. */
async function createFollowUpIssue(projectKey, item, versionName, plan) {
  const paragraphs = [
    `Created automatically by the ReleaseLens acting gate for fix version ${versionName} in project ${projectKey}.`,
    // planGateActions carries the violation detail in the follow-up's
    // summary; `messages` is only present on hand-built items — guard
    // the spread (found live 2026-12-04: every gate follow-up failed
    // with "item.messages is not iterable" before this guard).
    ...(item.messages || []),
    `Rules failed: ${(item.rules || []).join(', ') || 'release gate'}.`,
  ];
  if (item.sourceIssueKey) {
    paragraphs.push(`Source issue: ${item.sourceIssueKey}. Resolve it, then re-evaluate the release.`);
  }
  if (plan && plan.gateBlocked && (plan.blockedTransitions || []).length > 0) {
    paragraphs.push(plan.blockedTransitions[0].reason);
  }
  return createIssue(projectKey, item.summary, paragraphs, ['releaselens', 'release-gate']);
}

/** Add a comment to an issue. */
async function addIssueComment(issueKey, paragraphs) {
  const res = await asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ body: adfFromParagraphs(paragraphs) }),
  });
  await expectJson(res, `Comment on ${issueKey}`);
}

/** Link two issues (best-effort semantics: outward blocks inward). */
async function linkIssues(outwardKey, inwardKey, linkTypeName) {
  const res = await asApp().requestJira(route`/rest/api/3/issueLink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      type: { name: linkTypeName },
      inwardIssue: { key: inwardKey },
      outwardIssue: { key: outwardKey },
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Issue link failed: HTTP ${res.status} ${body.slice(0, 200)}`);
  }
}

/** Set an issue entity property (machine-readable gate flag). */
async function setIssueProperty(issueKey, propertyKey, value) {
  const res = await asApp().requestJira(
    route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Set issue property failed: HTTP ${res.status} ${body.slice(0, 200)}`);
  }
}

/**
 * Look for a linked Confluence release checklist page for a version.
 * GRACEFUL: any failure (Confluence not installed on the site, no
 * permission, no match) resolves to found:false instead of throwing.
 * Returns { found, available, page: { id, title } | null }.
 */
async function findChecklistPage(projectKey, versionName) {
  try {
    const cql = 'type = page AND title ~ "checklist"';
    const res = await asApp().requestConfluence(
      route`/wiki/rest/api/content/search?cql=${cql}&limit=25`,
    );
    if (!res.ok) return { found: false, available: false, page: null };
    const data = await res.json();
    const results = (data && data.results) || [];
    const needleVersion = String(versionName).toLowerCase();
    const needleProject = String(projectKey).toLowerCase();
    const match =
      results.find((p) => String(p.title || '').toLowerCase().includes(needleVersion)) ||
      results.find((p) => String(p.title || '').toLowerCase().includes(needleProject)) ||
      null;
    return match
      ? { found: true, available: true, page: { id: match.id, title: match.title } }
      : { found: false, available: true, page: null };
  } catch (err) {
    return { found: false, available: false, page: null };
  }
}

module.exports = {
  ISSUE_FIELDS,
  fetchVersionIssues,
  getIssue,
  listProjectVersions,
  listProjects,
  createIssue,
  createFollowUpIssue,
  addIssueComment,
  linkIssues,
  setIssueProperty,
  findChecklistPage,
  adfFromParagraphs,
};
