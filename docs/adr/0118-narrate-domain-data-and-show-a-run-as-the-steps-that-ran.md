# Narrate domain data, and show a Run as the Steps that ran

- Status: Accepted
- Date: 2026-12-20
- Amends: [ADR-0072](0072-draw-a-run-as-the-steps-it-reached.md) (a Loop may declare the phases a Run is shown as) and [ADR-0102](0102-keep-a-loop-as-code-built-of-steps-it-defines-and-read-its-outline-from-the-source.md) (the Run page no longer opens on the Loop's outline with the journal laid over it)
- Amended: 2026-12-23 (a Loop declares its phases, and every read of a Run or Loop gives its Steps by title)

## Context

The 2026-12-19 UX audit found internals in the main content of most pages: the Mission page opened with about 50 lines of raw event log (ISO timestamps, `task.state_changed`, UUIDs for states), a Run's _Steps_ tab opened on the Loop's source outline (`on failure src/build.ts:876`, raw branch conditions, branches _Not taken_), Run rows showed step paths such as `implemented/reproducing`, and browser tabs were titled with UUIDs. No single place turns domain data into words, so each component prints what it was given.

ADR-0102 had the Run page lay a Run's journal over its Loop's outline, so what is ahead shows too. For a person following a Build, that outline is mostly error handling and branches that never ran.

## Decision

1. **One Narrator turns domain data into words.** In the web, `useNarrator` turns Events, ids, times and step paths into sentences that name people, Tasks, Missions and Runners: "PM released 6 Tasks from Backlog to Ready: nothing blocks them · 5h ago". A run of the same Event groups into one line. Times render relative, with the exact time in a tooltip. Browser tab titles use names. Where the server composes text a person reads, it uses the server counterpart with the same rules.
2. **Reads carry names, not just ids.** What the Narrator needs to name a subject (a person's name, a Task's key and title, a Workflow State's name) comes with the read, resolved by the server, so the web never shows an id because it could not resolve it.
3. **Raw values move behind a control, never away.** An Event's type, ids, ISO times and step paths stay one click away under _Details_, and a Loop's outline under _Show Loop outline_.
4. **A Run page opens on the Steps that ran.** Its _Steps_ tab lists the Steps the journal reached, as named Steps (Prepare, Reproduce, Implement, Verify, Review, Land), each with a sub-line in words and the time it took, the current one live and the next waiting. Error-handling wrappers, branches not taken and source locations are not in that list. The Loop's outline with the journal laid over it stays, behind _Show Loop outline_. What happened is still read only from the journal.

## Amendment, 2026-12-23: a Loop declares its phases

The named Steps of point 4 are not in any journal: Build's top-level Steps are `reproduced`, `implemented`, `rallied` and `landed`, with verify and review nested in `rallied`.

5. **A Loop marks them with `phase(title, effect)`.** A phase is a span of the Loop's own code. The outline, still read from source, holds it with its title, and the journal records when it is entered and left. It names no Step, so no journal key changes. A phase inside another is part of it, and one inside a shared defined Step counts only in a Loop whose own `run` declares phases, so Hillclimb keeps the rally it shares with Build unphased. ADR-0072 ruled out Loop-declared stages because they would go stale beside the code; a phase is part of the code that runs, so it cannot.
6. **The Run graph read returns `steps`.** One row for each phase, in outline order: `done`, `running`, `failed`, `waiting` (the first one not entered yet that the Run may still enter) or `upcoming`. A phase on a branch not taken is left out. One entered again, as a review round is, stays one row with its `attempts`. Its sub-line is typed, so a client composes the words.
7. **Without phases, the journal's top-level Steps stand in**, by declared name, and the read says so in `stepsSource`. A Build pinned to a bundle from before phases reads this way. A Loop's own read does the same from its outline.
8. **The current Step is that title everywhere**: in the Runs list and in what each Runner works on. A step path stays only as a key for links.

Only Build declares phases for now.

## Consequences

- A component never formats an Event, id, time or step path itself; the web suite fails when visible text holds one.
- Reads that list Events or Steps return a little more: the names of what they refer to.
- The outline remains the place to debug a Loop, one click away.

## Rejected alternatives

- **A stepper of phases at the top of a Run.** It hides each Step's detail and time, and a Loop's phases differ from Loop to Loop.
- **A table from journal names to titles, kept in the web.** It breaks when a Loop renames a Step, and says nothing for a Loop someone else wrote.
- **Renaming Build's defined Steps to the phases.** Verify and Review are parts of one Step, and forks replace the Steps by name.
- **Narration composed only on the server.** Grouping, relative times and tooltips depend on the reader's clock and the page; the server supplies names, the web composes.
