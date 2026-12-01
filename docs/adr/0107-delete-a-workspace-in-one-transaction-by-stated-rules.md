# Delete a Workspace in one transaction by stated rules

- Status: Accepted
- Date: 2026-12-01
- Amends: [ADR-0029](0029-use-transactional-data-lifecycle-cases.md) for the Workspace subject

## Context

Better Auth's organization delete removed only the `organizations` row and the few tables with a cascading key to it. Most Kitman tables hold `workspace_id` with no key at all, so their rows outlived the Workspace. ADR-0029's lifecycle cases record offboarding, but walking a Workspace through export and erasure by hand left its rows in place, and nothing in the web used the `workspace` subject.

## Decision

- Only a Workspace owner, signed in as a person, deletes a Workspace, from Settings, after typing its name again. Agents and admins cannot. Better Auth's own organization delete is disabled.
- `workspaceDataRules` in `@kitman/application` states what happens to every table. It names the tables kept: the audit trail, the `lifecycle_*` record and `storage_disposals`; and the tables that hold no Workspace's rows, such as people, sessions, agent identities and shared Kit bundles. Every other table is erased: rows with the Workspace's id in `workspace_id` or `organization_id`, and rows that cascade from an erased one. A unit test fails when a table can be neither kept nor reached, so a new table needs a rule.
- One transaction locks the Workspace's row, then its lifecycle cases, so a hold being opened on one is waited out and seen; refuses while any of its lifecycle holds is active, queues its stored objects for the disposal worker, revokes its Runners' agent identities and hosts, returns the leases its Runner replicas hold elsewhere, clears the Team from its kept lifecycle cases and the Workspace from sessions, records the deletion as a case that goes from nothing straight to `erased`, with a tombstone and residue for each queued object, and then deletes its rows in foreign-key order, the Workspace last. The disposal worker marks the case's residue known, and its tombstone's residue deleted, once the last queued object is gone.
- Every erased table whose Workspace column has no foreign key to `organizations` (`workspaceFencedColumns`) has a `BEFORE INSERT` trigger that takes a key-share lock on the Workspace's row, as a foreign key would. A write racing the deletion waits for it and then finds the Workspace gone; a write after it is refused when the Workspace has a deletion tombstone. A real-Postgres test fails when a fenced table lacks the trigger.
- The append-only tables' triggers let a row be deleted only in the transaction that erases its Workspace, which names it in the transaction-local setting `kitman.erasing_workspace`.
- Kitman keeps no billing records; a Workspace's plan lives on its `organizations` row and goes with it.

## Consequences

- Deleting a Workspace cannot be undone. Its audit events, lifecycle record and tombstone remain, keyed by its id, so its deletion can be shown later.
- Stored objects outlive the transaction until the disposal worker deletes them; their residue on the case says which are still to go.
- A request already in flight when the Workspace is deleted fails, with not found or with the fence's error; it leaves no row behind. A writer already holding a row the deletion erases can deadlock with it; Postgres aborts one and the transaction runs again.
- Each insert into a fenced table takes a key-share lock on its Workspace's row. Writers that lock that row for update block them, so other writers take `FOR NO KEY UPDATE`.
- A Runner the Workspace owns goes with it, including its attachments to other Workspaces.
