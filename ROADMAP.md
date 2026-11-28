# Engineering Loop dogfood roadmap

This roadmap delivers Task lifecycle safety through one shared epic branch and
one GitLab merge request. The merge request stops for human review and merge.

## Execution order

1. Persist this roadmap and verify the shared-branch delivery contract.
2. Make paused MCP approvals resumable and make new Tasks actionable by
   default.
3. Return bounded committed-write results from Code Mode.
4. Prove Task graph invariants with real PostgreSQL concurrency tests.
5. Bound Task-detail authorization, govern TaskProfile updates and retirement,
   retire legacy project-scoped Task creation, and govern permanent deletion
   behind archival.

Blocked work remains blocked until its declared dependency is resolved; it
does not receive an independent branch or merge request.

## Required gates

Before planning and before each implementation Task, generate and inspect the
Task ContextPack. Run the TaskProfile's bounded verification commands and add
the resulting evidence to the shared epic merge request. Before handoff, run
the epic checks: `bun run lint`, `bun run typecheck`, `bun run test`, and
`bun --filter @kitman/web build`.

## Engineering Loop routing

The Engineering Loop uses Terra for implementation and Luna for review. The
orchestrator coordinates ContextPacks, descendant Task evidence, and the
single merge request; it does not implement or review work itself.

## Status and learning

Move a Task from ready only when work begins, record blocked dependencies as
blocked, and mark it review-ready only when its evidence is in the epic merge
request. A human alone merges the merge request. After merge, capture useful
verification results, review feedback, and follow-up work in Kitman so later
Loops can reuse the evidence.
