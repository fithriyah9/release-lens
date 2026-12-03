# Privacy Policy — ReleaseLens

**Effective date:** 4 December 2026
**Developer:** FITHRIYAH
**Application:** ReleaseLens, an Atlassian Forge app for Jira

## What ReleaseLens does

ReleaseLens evaluates release readiness for a Jira project. For each fixVersion it reads issues in that version, applies a deterministic ruleset, and produces a readiness score, a score trend history, and — when the gate is enabled — gate decisions with automatic follow-ups.

## Data the app accesses

ReleaseLens accesses only data on the Jira site where it is installed:

- **Jira issues** in the evaluated fixVersions: issue key, status, priority, labels, fixVersion, subtasks, and assignee (display name and Atlassian account ID).
- **Teamwork Graph evidence**: connections between assignees and their assigned work items, used by the assignee-coverage rule. Rule findings may reference an assignee's display name or account ID (for example, the `graph-assignee-uncovered` finding).

The app does not access issue content beyond the fields above, and it does not access data from any other site or product.

## Data the app stores

Evaluation artifacts are stored in the app's own Forge key-value storage on the Atlassian platform:

- Readiness score snapshots and gate decisions per fixVersion.
- Score trend history built from those snapshots.
- Rule findings, which may include assignee display names or account IDs as described above.

When the gate is active, the app also writes back into the same Jira site: it creates follow-up issues and posts gate comments on issues, acting as the app.

## Where processing happens

All processing runs inside the Atlassian platform (Forge) on the site where the app is installed. ReleaseLens has **no external servers**, sends **no data to any third party**, and contains **no analytics, advertising, or tracking**. Data processed by the app never leaves Atlassian.

## Legal basis

The app processes site data solely to provide its release-readiness function, at the direction of the site's users and administrators who install and use it.

## Retention and deletion

Stored evaluation artifacts are retained for as long as the app is installed on the site. Uninstalling the app removes the app's stored data in accordance with Atlassian's Forge data policies. A site administrator may also request deletion of app data at any time through the support channel below.

## Your rights and contact

Site administrators control installation, use, and removal of the app on their site. Questions about this policy, or requests regarding app data, can be raised via GitHub Issues on this repository:

https://github.com/fithriyah9/release-lens/issues

## Changes to this policy

If this policy changes, the updated version will be published in this repository with a new effective date.
