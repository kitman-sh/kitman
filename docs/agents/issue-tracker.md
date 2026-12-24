# Issue tracker

Kitman is the canonical issue tracker for this repository.

Use the Kitman Code Mode MCP `execute` tool. Use `kitman.search({ query })` to discover public operation shapes, then use `kitman.tasks.*` operations to find, create, and update work.

Don't duplicate Kitman work as forge issues.


## Branches and ChangeRequests for a Task

Work on a Task names its key, such as `KIT-47`:

- Name the branch `<user>/<KEY>-<slug>`, for example `jane/KIT-47-task-key-branches`. Kitman links a ChangeRequest to every Task whose key is in its source branch, in any case.
- Start the change request's title with the key, for example `KIT-47 Have agents name branches and titles with the Task key`.

A branch Kitman's Loops create already carries the key: a write Run on a Task is named by its Team's branch templates (`feature/<KEY>` by default; `feature/<EPIC KEY>-<KEY>` for a sub-task under epic delivery), and `kitman/<KEY>/integration` is its integration branch (`kitman/<KEY>/integration-<runId>` when an earlier Run of the Task left that one).
