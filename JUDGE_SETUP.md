# Judge setup — ReleaseLens on a clean site

Everything below works on a stock Atlassian Cloud site with Jira
(Confluence optional). Total time: about 10 minutes, most of it clicking
through the guided demo arc in step 4.

## 1. Install the app

1. Open the **installation link** from the Devpost submission (generated
   from the app's Developer Console → Distribution → Sharing, production
   environment).
2. Choose your site, review the requested scopes, and install.
   - Jira scopes (`read:jira-work`, `write:jira-work`) power the
     evaluation and the acting gate.
   - The `read:graph:*` scopes power the Teamwork Graph evidence rule.
     They are per-object and read-only; an admin can toggle them later
     under the app's permissions — with them off, the graph rule simply
     stays neutral (see README → Honest limitations).
3. No further configuration is needed. ReleaseLens has no settings page
   and no external services to connect.

## 2. Create a demo release (2 minutes)

In any Jira project (a fresh **company-managed** project works best —
you will need its workflow editor in step 5):

1. Project settings → Versions → create version **`1.0`**.
2. Create these issues and set their **Fix version** to `1.0`:
   - `Login crash on Safari` — priority **Highest**, label
     `release-blocker`, status *In Progress*, assigned to you.
   - `Payment retry flow` — status *In Progress*, with **one open
     subtask**.
   - `Docs refresh` — status *To Do*, **no assignee**.
   - `Minor copy fix` — status *Done*.
3. (Optional, only if the site has Confluence) Create a Confluence page
   whose title contains `checklist` and `1.0` — ReleaseLens will find it
   and the checklist rule will pass. Without it, the checklist rule
   fails, which is also a fine demo.

## 3. See the verdict and the trend

1. Open the project → **Apps → ReleaseLens — Release Readiness** (project
   page).
2. You should see: verdict **NO-GO**, a score well below 100, the blocker
   table naming each failing issue and rule, the checklist state, and a
   **Teamwork Graph evidence** section (coverage of the open assigned
   issues, or a neutral note if the graph is not readable for your user).
3. The acting-gate card shows the follow-up issues ReleaseLens just
   created for the blockers — open one: it carries a hold comment and a
   *Blocks* link to its source issue.
4. Reload the page: a second evaluation is stored, and the **trend
   chart** now has two points. (The daily scheduled scan keeps adding
   points on its own.)

## 4. Watch the gate act, then recover

1. Try to move `Login crash on Safari` through its workflow — if you
   attached the validator (step 5), the transition is **refused** with
   the gate's reason.
2. Fix the release: remove the `release-blocker` label (or close the
   issue), complete the open subtask, assign `Docs refresh`.
3. Reload the project page: the score climbs, the trend line turns up,
   the verdict becomes **GO**, and the transition is allowed again.
   Re-evaluating never creates duplicate follow-ups.

## 5. Attach the workflow validator (2 minutes, optional but recommended)

Forge cannot attach validators by itself — this is the one manual step,
by Atlassian's design:

1. Jira settings → Issues → Workflows → edit the workflow used by your
   demo project (company-managed), or open the project workflow in the
   new workflow editor (team-managed).
2. Select the transition that represents releasing (for example
   *In Progress → Done*), add a **validator**, and choose
   **"ReleaseLens release gate"**.
3. Publish the workflow. From now on the transition is refused while the
   stored ReleaseLens gate for any of the issue's fix versions is
   blocked. The validator **fails open**: any error on our side allows
   the transition, so it can never wedge your workflow.

## 6. Talk to it (Rovo + MCP)

- **Rovo Chat:** ask *"Is version 1.0 of project <KEY> ready to ship?"*
  The ReleaseLens agent answers verdict-first, with the trend, and
  offers to create follow-up issues for the blockers.
- Trend only: *"How is the readiness of 1.0 trending?"* → answered from
  the read-only `getReadinessTrend` tool.
- Gate only: *"Is the release gate holding 1.0?"* → `getGateStatus`.
- **MCP clients:** the same four tools are exposed by the ReleaseLens
  MCP server (`getReleaseReadiness`, `getReadinessTrend`,
  `getGateStatus`, `createBlockerFollowUp`). Note that
  `createBlockerFollowUp` **writes** — it creates a real Jira issue.

## What to check if something looks off

- **Trend chart has one point:** normal on a fresh install — evaluate
  twice (reload the project page) or wait for the daily scan.
- **Graph section says "not available":** the graph could not be read
  for the current user (scopes toggled off, or no graph data yet). The
  rule is neutral by design; the rest of the score is unaffected.
- **Checklist shows "not available":** the site has no Confluence
  product. Expected on Jira-only sites.
- **No follow-ups created:** the gate only creates follow-ups for
  *failing* rules, and deduplicates across evaluations — check the
  acting-gate card on the project page for created/skipped counts.
