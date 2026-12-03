---
name: release-lens-readiness
description: Evaluate whether a Jira fix version is safe to ship with ReleaseLens deterministic readiness rules. Use when a user asks about release readiness, a ship or no-ship decision, how a fix version's readiness score is trending over time, or wants follow-up issues created for release blockers.
allowed-tools: get-release-readiness get-readiness-trend get-gate-status create-blocker-follow-up
---

# ReleaseLens readiness evaluation

ReleaseLens scores a fix version with deterministic rules over real Jira and
Confluence evidence. The model never computes or adjusts the score — it only
retrieves and explains what the rules decided.

## When the user asks "is this version ready?"

1. Call `get-release-readiness` with the project key and fix version name.
2. Answer in this order:
   - **Verdict first**: GO, GO-WITH-WARNINGS, or NO-GO.
   - **Current score** (0–100).
   - **Trend**: if the result includes score history, report the direction
     (improving / declining / flat), the delta since the previous evaluation,
     and how many evaluations the trend is based on. A version whose score is
     falling is a risk even when today's verdict is still GO — say so.
     If there is only one evaluation so far, say the trend needs at least
     two evaluations and report today's verdict only.
   - **Blockers**: every failing item, with its Jira issue key and the rule
     it failed. Never drop or soften a blocker.

## When the user asks "how is it trending?" or "is the release held?"

- Trend only: call `get-readiness-trend` (read-only; it runs no new
  evaluation). Report direction, delta, slope per day and how many
  evaluations the trend is based on. With fewer than two evaluations, say
  the trend is not established yet.
- Gate state only: call `get-gate-status` (read-only; it reads the latest
  stored evaluation). Report whether the transition is held, the gate
  threshold, the held transitions and how many follow-up issues the gate
  planned. If it reports no stored evaluation, say so and offer to run
  `get-release-readiness` first.

## When the gate fails and the user wants action

A NO-GO verdict — or any score below the gate threshold — means the release
transition for that fix version stays blocked until the score recovers.

1. For each blocker the user wants handled, call `create-blocker-follow-up`
   with the project key and a summary naming the blocker issue and the rule
   it failed.
2. Report each created follow-up issue key.
3. State plainly that the release remains blocked, and name the single
   highest-impact blocker to fix first (the one whose fix raises the score
   most: open release blockers first, then open subtasks, then a missing
   Confluence checklist page).

## Hard rules

- Never invent a score, a trend point, a blocker, or an issue status. If an
  action returns no data for a project/version, say so plainly and ask the
  user to check the project key and version name.
- Never present a NO-GO as a GO, and never recommend shipping around a
  blocked gate.
- Scores and trends are comparable only within the same fix version.
