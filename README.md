# ReleaseLens — the release gate that acts

**ReleaseLens** is an Atlassian Forge app for Jira that answers one
question — *"is this fix version safe to ship?"* — with a deterministic,
auditable readiness score, shows how that score is **moving over time**,
and then **acts on the answer**: it creates follow-up issues for the
blockers and holds the release transition until the score recovers.

Built for **Codegeist 2026** (Atlassian × Devpost), Software Teams
category. Runs entirely on Atlassian infrastructure (Forge, nodejs24.x).

![ReleaseLens project page](docs/screenshots/project-page.png)
<!-- Screenshot placeholder: docs/screenshots/project-page.png — the
     ReleaseLens project page showing score, trend chart and gate state.
     Capture from a live install before the Devpost submission. -->

## Why ReleaseLens is different

Most release gates stop at *assess, record, simulate*. ReleaseLens is
built around the two things the field does not do:

1. **A readiness-score TREND per fixVersion.** Every evaluation is stored
   as a snapshot. The project page charts the score history with a fitted
   slope per day, so a release manager sees *"v2.4 is at 62 and falling —
   it lost 18 points in three days"*, not just a single number. A daily
   scheduled scan re-evaluates registered releases so the trend keeps
   growing even when nobody opens the page.
2. **A gate that ACTS.** When the gate fails, ReleaseLens does not just
   show a red light:
   - it **creates real follow-up Jira issues** for the failing blockers
     (deduplicated — re-evaluating never spams duplicates),
   - it posts a holding comment and links the follow-ups to the blockers,
   - it flags the blocked issues with a machine-readable
     `releaselens-gate` entity property, and
   - a **`jira:workflowValidator`** refuses the release transition while
     the stored gate is blocked (fail-open: the validator never wedges a
     workflow because of its own error).

## What the score is made of

Deterministic rules over real Jira and Confluence evidence — no LLM
anywhere near the score. Start at 100, −15 per failing rule, −5 per
warning:

| Rule | Severity | Evidence |
| --- | --- | --- |
| Open release blocker (label `release-blocker` or priority Highest/Blocker) | fail | Jira REST, fixVersion JQL |
| Open subtasks on an open issue | fail | Jira REST |
| Unassigned open issue | warn (fail if configured) | Jira REST |
| Missing Confluence release-checklist page | fail (if required) | Confluence CQL |
| **Assignee not connected to the issue in the Teamwork Graph** | warn | **Teamwork Graph** curated query `atlassianUserAssignedJiraWorkItems` |

Verdict: any fail → **NO-GO**; otherwise score ≥ 80 → **GO**, else
**GO-WITH-WARNINGS**. The gate blocks the release transition on NO-GO or
any score below the threshold (default 80).

### Teamwork Graph, used for real

The graph rule cross-checks two sources of truth: Jira says an open
issue is assigned to someone, but the Teamwork Graph's assigned-work
traversal does not connect that issue to that person — the ownership
evidence disagrees, and the release page says so, by name.

The graph is read the official way: `api.asUser().requestTeamworkGraph()`
with a curated query (no registration step), operation names in the
required `[company]_[operation]` shape, GraphQL `errors` inspected (the
API can return HTTP 200 with an error payload), connections paged at the
25-row cap. **Graceful by design:** if the graph cannot be read at all —
no user context, a transport error, a partial read — the evidence is
`available: false` and the rule stays *neutral*. An unreadable graph
never changes a score. The project page shows the coverage result
("3 of 4 open assigned issues confirmed") or the neutral note.

## How the gate holds a release — honestly

Forge gives an app no way to veto a version release directly (a
fixVersion is not a workflow object), so the hold is layered, strongest
first:

1. **`jira:workflowValidator` (real enforcement where attached).** A Jira
   admin adds the "ReleaseLens release gate" validator to a workflow
   transition. From then on Forge invokes our function on every such
   transition: if the latest stored gate for any of the issue's fix
   versions is blocked, the transition is refused with the gate's reason.
   The function **fails open** — any error, missing data or missing
   snapshot allows the transition, so ReleaseLens can never wedge a
   workflow.
2. **Follow-up issues + hold comments (automatic, no admin needed).**
   Every failing rule produces a real Jira follow-up issue (merged per
   source issue, deduplicated across evaluations) with a hold comment
   explaining the block, linked to its source issue.
3. **`releaselens-gate` issue entity property (automatic).** Each failing
   source issue is flagged with the blocked verdict, score and version,
   so the hold is visible in Jira data and readable by other tooling.

## Surfaces

- **Jira project page** — score + verdict, SVG trend chart with the gate
  threshold line, blocker table, acting-gate results, Confluence
  checklist state, Teamwork Graph evidence, full issue table.
- **Jira issue panel** — per-fixVersion readiness and exactly how this
  issue contributes to the verdict.
- **Rovo agent + skill** (`release-lens-readiness`) — verdict-first
  answers with the trend, and follow-up creation on request.
- **Rovo MCP server — 4 tools**, also exposed as Rovo actions:
  - `getReleaseReadiness` (GET) — fresh deterministic evaluation.
  - `getReadinessTrend` (GET) — stored trend, read-only.
  - `getGateStatus` (GET) — the gate's stored decision, read-only.
  - `createBlockerFollowUp` (CREATE) — **an acting, writing tool**: it
    creates a real Jira issue. Most MCP surfaces in this space only read;
    this one does the work.
- **Workflow validator** — the enforcement end of the gate.
- **Daily scheduled trigger** — re-evaluates registered releases.

`app.rovo` metadata (tag `rlens`) is applied, ahead of Atlassian's
5 Jan 2027 requirement for `rovo:skill` / `rovo:mcp` apps.

![Trend chart](docs/screenshots/trend-chart.png)
<!-- Screenshot placeholder: docs/screenshots/trend-chart.png -->
![Issue panel](docs/screenshots/issue-panel.png)
<!-- Screenshot placeholder: docs/screenshots/issue-panel.png -->
![Rovo agent answering a readiness question](docs/screenshots/rovo-agent.png)
<!-- Screenshot placeholder: docs/screenshots/rovo-agent.png -->

## For judges

See **[JUDGE_SETUP.md](JUDGE_SETUP.md)** — install the app on a clean
site and walk the full story (score falls → gate holds the transition →
follow-up created → score recovers → GO) in about ten minutes.

## Development

```bash
npm install
npm test          # 64 unit tests: rules, trend, gate, Teamwork Graph parsing + fallback, frontend load path
npm run build     # bundle the Custom UI (esbuild: entry.js + app.js + @forge/bridge -> src/frontend/app.bundle.js)
forge lint        # 0 errors, 0 warnings
forge deploy -e development
forge install --upgrade -e development -s <your-site>.atlassian.net -p jira
```

`npm run build` is required before every deploy: the Forge resource
serves the built bundle, which is a git-ignored build artifact.

Layout:

- `manifest.yml` — Forge modules, actions, scopes.
- `src/rules.js` — the pure deterministic engine (no Forge imports;
  fully unit-tested), including the graph-coverage helper.
- `src/graph.js` — Teamwork Graph client (curated query, graceful
  fallback contract).
- `src/jira.js` — Jira/Confluence REST as the app.
- `src/evaluate.js` — evaluation pipeline + Forge Storage snapshots.
- `src/index.js` — resolver, daily scan, workflow validator, actions.
- `src/frontend/` — Custom UI: `entry.js` + `app.js` (plain JS) bundled
  with the official `@forge/bridge` package by esbuild into
  `app.bundle.js`; `index.html` loads `global-bridge.js` (the host
  transport) and then the bundle.
- `skills/release-lens-readiness/` — the Rovo skill.
- `prompts/rovo-agent-prompt.txt` — the Rovo agent prompt.

## Honest limitations

- **The graph rule needs a user context.** Teamwork Graph calls are made
  as the invoking user (`asUser`), and results are permission-filtered
  for that user. In contexts with no user (the daily scheduled scan), the
  graph step is skipped and the rule is neutral — the score then rests on
  Jira/Confluence evidence alone.
- **Graph scopes are admin-controlled.** If an org admin disables a
  `read:graph:*` scope, the graph silently returns less (that is
  Atlassian's design); ReleaseLens treats a fully unreadable graph as
  neutral, but a *partially* scoped graph can legitimately report an
  assignee as uncovered. The warning names the evidence so a human can
  judge it.
- **No external integrations.** ReleaseLens reads Jira + Confluence + the
  Teamwork Graph only. It does not consume CI, deployment or
  vulnerability feeds; on a stock Jira site everything it shows is real,
  and nothing degrades to demo data.
- **The validator must be attached by an admin.** Forge cannot attach a
  workflow validator to a workflow by itself; JUDGE_SETUP.md shows the
  two-minute attach step. Until attached, the gate still acts (follow-up
  issues, comments, flags) but does not refuse transitions.
- **Confluence is optional.** Sites without Confluence get
  `checklist: unavailable`, and the checklist rule then treats the page
  as missing only when the rule requires it.

## License

MIT — see [LICENSE](LICENSE).
