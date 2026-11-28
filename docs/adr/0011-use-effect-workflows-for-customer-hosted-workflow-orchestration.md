# 0011: Use Effect Workflow As The LoopRun Substrate

## Status

Superseded in part by [ADR-0050](0050-run-loops-as-effect-programs-on-runners.md): a Loop's orchestration is an Effect program run on a Runner, not a LoopRun state machine interpreting typed steps. Amended by [ADR-0073](0073-keep-a-runs-files-in-workspace-scoped-object-storage.md): Run Files are the storage policy under which Kitman keeps logs and other files a Run captures. Accepted, amended by D026-D031 in `docs/13_DECISIONS.md` to use `Loop`, `LoopStep`, `LoopChange`, and `LoopRun` as Kitman's product/domain terms.

## Context

Kitman's ChangeRequest north star needs deterministic review and delivery automation while still giving developer teams the ergonomics of custom code and Cloudflare-style codemode batching. A pure trigger/action DSL would be too limiting for developer automation, while arbitrary agent-authored code as the Loop itself would make required review steps, retries, approvals, and audit hard to enforce.

## Decision

Model `Loop`, `LoopStep`, `LoopChange`, and `LoopRun` as Kitman product/domain concepts, and use Effect v4 bundled workflow/cluster infrastructure as the durable execution substrate where it fits. A Loop is an approved automation policy with required typed steps, allowed capabilities, budgets, retry and timeout policy, and approval rules. A LoopRun is the deterministic state machine that records step state and governs transitions.

Custom code and codemode are step implementations, not replacements for the LoopRun state machine. Customer-authored or agent-authored code runs in customer-hosted AgentRunner sandboxes with explicit capabilities and returns typed step results to the Effect workflow substrate. The Kitman API/control plane does not execute arbitrary Loop code in-process.

Agent and subagent delegation is represented as explicit LoopSteps that create or command Task-bound AgentRuns. The LoopRun waits for typed AgentRun completion or review outcomes before moving forward; required review steps cannot be silently skipped.

## Consequences

- Kitman reuses the existing Effect workflow direction from ADR 0002 instead of building a bespoke scheduler, queue, lock, retry, and durable sleep system where the library substrate is appropriate.
- Loop step code can be ergonomic and expressive without making custom code the source of truth for required step ordering.
- AgentRunners need a Loop execution capability in addition to task-bound AgentRun capability.
- Loop approvals must evaluate both the durable Loop policy and the capabilities exposed to custom code steps.
- Raw source, raw diffs, raw terminal logs, provider credentials, and provider comment bodies remain outside Kitman Cloud by default unless a future explicit storage policy allows them.
