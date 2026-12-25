# Project one status per entity on the server

- Status: Accepted
- Date: 2026-12-20
- Amends: [ADR-0072](0072-draw-a-run-as-the-steps-it-reached.md) (a Run's display state becomes one field of its projected status, and Runners, Tasks, Missions and Releases get one too)

## Context

ADR-0072 made the server compute one display state per Run, so the Inbox, lists and the Run page agree on it. Everything around it is still computed by each component. The 2026-12-19 UX audit found the results disagreeing: the Inbox said _mk-desktop needs attention_ while the Runners page and the sidebar said _Online_ and _All Runners online_; a _Running_ Run's subtitle said "#9 in the queue"; a _Succeeded_ Run showed "1 failed"; a red failure icon sat beside _Shepherd finished_. Each surface had its own words, its own reason and its own idea of what a person can do about it. The Decision Inbox will show the status of the work a decision holds, and must not become one more place that computes it.

## Decision

1. **Every Runner, Run, Task, Mission and Release carries a projected status, computed once on the server** and returned by every read that returns the entity: `{ entity, kind, role, word, reason?, since, action?, facts }`, defined in `packages/core/src/projected-status.ts`.
   - `entity` and `kind` say what the status is, from a closed set per entity, for a client that acts on it.
   - `role` is one of the web's status roles (`live`, `attention`, `warning`, `error`, `success`, `stopped`), from one fixed table per entity, so how a status looks follows from it alone.
   - `word` is what a person reads: _Running_, _Queued_, _Slowed_, _Succeeded_.
   - `reason`, when there is one, is a short sentence a person understands, with no identifiers, event names or raw readings: "3rd, behind 2 Builds" (shown after the word: "Queued · 3rd, behind 2 Builds"), "other processes use 89% of the CPU", "1 retry".
   - `since` is when it entered that `kind`, from recorded times, or null when Kitman does not know. It is never guessed.
   - `action`, when there is one, is the one thing a person can do about it, by a typed kind the client maps to a control (_See load_, _Resume_, _Release now_), never by its words.
   - `facts` holds the values behind the words, such as counts, so no client parses `word` or `reason`.
2. **Clients never derive a status.** The web, the CLI and MCP render the projection; a component that reads raw fields to decide a status is a bug, and the web suite fails on it.
3. **The projection's rules are the domain's, in `@kitman/core`, and ranked.** For a Run: a running Run never shows a queue position; a queued one names its place and what is ahead of it; a succeeded Run with a retried Step says so in `reason` and stays succeeded. For a Runner: a Runner whose only open Runner Problems are host pressure is _Slowed_, its own state, with the reading in words and _See load_, and it shows so in the sidebar ("1 Runner slowed"), on the Runners page and in any decision. A Runner Problem only a person can fix stays _Needs attention_, and a Runner that stopped heartbeating is _Offline_ whatever Problems it left open. What Kitman answers a Runner's own calls with carries no projection.
4. **ADR-0072's display state is the Run's `kind`.** Its values and rules stand; the projection adds the reason, the time and the action beside them.

## Consequences

- The Inbox, the sidebar, rows, headers and decisions agree because they read one value, and a rule change ships once.
- Every list read carries a few more fields per row, and the rules that compute them need the data they read (queue order, Runner Problems, retries) at read time.
- A new status needs a server release, not a component change.

## Rejected alternatives

- **A shared client composable.** It would agree within the web only, leave the CLI and MCP to their own rules, and need every raw field shipped to every client.
- **Store the status on each row.** It would go stale between writes, and a queue position or a Runner's load changes without a write to the entity.
