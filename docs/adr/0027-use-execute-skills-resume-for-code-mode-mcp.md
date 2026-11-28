# 0027: Use Execute, Skills, And Resume For Code Mode MCP

## Status

Accepted. Amended by [ADR-0105](0105-put-the-execute-envelope-and-common-calls-in-its-tool-description.md): the `execute` description carries the result envelope and the common calls.

## Context

ADR 0013 established Code Mode MCP as the way Kitman exposes public SDK/API parity without flooding agent context with a large named-tool catalog. Its wording rejected named workflow tools because the old direction used hand-picked workflow tools as a smaller capability surface.

The Executor alignment work clarified that a tiny set of named **Code Mode interface** tools is different from a curated domain-tool subset. `execute`, `skills`, and `resume` keep the MCP context small while preserving public operation parity inside the sandbox.

Kitman is not in production, so there is no compatibility requirement for the old `kitman_code_search` and `kitman_code_execute` names.

## Decision

Kitman MCP uses these canonical tools:

- `execute`: runs sandboxed Code Mode JavaScript against the host-side `kitman` operation proxy.
- `skills`: serves on-demand guidance such as the `execute` workflow so long instructions do not bloat the always-loaded tool description.
- `resume`: resumes paused executions for native MCP elicitation, browser approval, or model-side approval flows.
- `wait_run`: waits on a Run until it needs attention or settles. `execute` is capped at 60 seconds and Kitman holds a `runs.wait` request at most 8, so a wait inside `execute` costs a tool call a minute; `wait_run` repeats the short wait host-side and costs one call per state change (KIT-226).

The old `kitman_code_search` and `kitman_code_execute` tool names are removed immediately.

Local stdio MCP and hosted Streamable HTTP MCP must expose the same Code Mode semantics. Hosted server-side execution is in scope when constrained by the same sandbox, authorization, approval, and telemetry rules.

## Consequences

- ADR 0013 remains correct that MCP must not expose a narrower Kitman capability subset than public SDK/API operations.
- The phrase "named MCP workflow tools are removed" in ADR 0013 is superseded only for the compact Code Mode interface tools named above.
- Agents discover operation call shapes through generated descriptors inside `execute`, especially `kitman.search(...)` and `kitman.describe.operation(...)`.
- Sandbox operation calls return `{ ok, data/error }` envelopes so agents can branch on expected failures.
- Descriptor schemas and TypeScript shape strings are generated from public TypeBox/API/SDK contracts and committed for reviewability.
