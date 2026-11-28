# Put the execute envelope and the common calls in its tool description

- Status: Accepted
- Date: 2026-11-14
- Amends: [ADR-0027](0027-use-execute-skills-resume-for-code-mode-mcp.md) (guidance lives in `skills` so the always-loaded `execute` description stays short)

## Context

ADR-0027 kept the `execute` description short and put the Code Mode workflow in `skills({ name: "execute" })`, to be fetched before writing code. Seven days of transcripts showed agents rediscovering the same calls in most sessions: 157 `execute` calls (329k characters, 13% of `execute` traffic) in 28 of 44 sessions did nothing but `kitman.search` or `kitman.describe.operation`, `skills("execute")` was fetched 42 times, and most of the 49 failed executions guessed the result shape wrong (`result.items` for `result.data.items`). The same few operations recurred: `runs.list/show/start`, `teamTasks.get/create/changeState`, `changeRequests.list` and `taskThread.createEntry`.

## Decision

- **The `execute` description carries the envelope and the common calls.** It states that every operation call returns `{ ok: true, data }` or `{ ok: false, error }`, and lists one line per common operation: its callable path and parameters, with optional ones marked.
- **The lines are generated from the operation descriptors**, from a fixed list of operation names kept next to the description, so they cannot drift from the operations they describe. A name that no longer resolves to an operation fails a test.
- **The list stays small**, about a dozen operations and about 1.5k characters. Everything else is still found with `kitman.search` and `kitman.describe.operation`, and the workflow detail stays in the `execute` skill.

## Consequences

- An agent calls a common operation without a discovery round trip or a skill fetch.
- Every Code Mode session's tool list grows by about 1.5k characters. Harnesses cache the tool list, so this costs less than one discovery call per session.
- Adding an operation to the list is a deliberate change to the always-loaded surface, reviewed like any other.
