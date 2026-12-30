# Sync the web with Effect Atom and invalidation keys

- Status: Accepted
- Date: 2026-10-12

## Context

The removed tracker kept the web in sync with about 5,000 lines of per-screen code. That code patched TanStack DB collections in place, locked mutations, and reconciled placements. It was hard to get right, and every new screen needed its own sync code.

ADR-0052 already streams live events from the durable outbox and resumes from its cursor after a reconnect. Effect 4 ships Atom: reactive state whose reads can be tagged with `Reactivity` keys, whose mutations invalidate those keys, and whose optimistic atoms show a pending value until a mutation settles. `@effect/atom-vue` binds it to Vue.

## Decision

- **The server is the only source of truth.** The browser keeps no database and never merges state.
- **Every live event carries the keys it invalidates**, such as `task:<id>`, `team:<id>:tasks` or `inbox:<userId>`. The server computes them next to the event.
- **Reads are atoms tagged with keys.** One module connects the live channel to Effect's `Reactivity`: an event invalidates its keys, and the atoms that read them fetch again. Lists are never patched in place.
- **A read is never started over for an event.** An event that arrives during a read leads to one more read after it, however many arrive. Otherwise a list whose events come faster than its read would never show any of them.
- **Writes are atom functions that invalidate their keys when they succeed.** An optimistic edit shows its pending value until the write settles. Then the fetched server value replaces it, or a failure drops it and shows the typed error.
- **A reconnect resumes from the outbox cursor.** When the cursor can no longer be resumed, the client invalidates every key of that scope. It does the same when it passes over an event that it can't read, so one such event never ends the subscription.
- **Screens write no sync code.** They read atoms and call atom functions.
- `effect` and `@effect/atom-vue` are pinned to matching versions, as Effect RPC already is (ADR-0052).
- Task management and Inbox screens use this from the start. Other pages move to it when they are next changed, and the unused TanStack DB dependency is removed.

## Consequences

- Sync is one small, generic module, tested once.
- A change makes affected lists fetch again rather than patching them. That costs requests; invalidations are coalesced so a burst of events triggers one fetch per key.
- Effect marks its reactivity modules unstable, so upgrades are deliberate.
- The web runs two query layers until its older pages move off TanStack Query.

## Not doing

- A client-side database, or offline use.
- A replication engine such as Electric or Zero, which would sync tables to the browser past the application layer.
- Event-sourced local-first sync such as LiveStore or Effect's EventLog, which would require event-sourcing the Task model (ADR-0054 rules that out).
