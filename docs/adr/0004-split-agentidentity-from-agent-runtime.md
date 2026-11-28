# 0004: Split AgentIdentity from Agent Runtime

## Status

Accepted

## Context

Milestone 5 used `Agent` as the Kitman Cloud non-human principal: a Workspace-owned identity with grants, TeamMembership, sessions, memory proposals, and audit attribution. Milestone 6 introduces a local terminal runtime that can launch and supervise coding tools, and future milestones may add headless VM/container runtimes similar to GitLab runners.

Using `Agent` for both the Cloud principal and the execution runtime would make permissions, audit, revocation, and operational lifecycle ambiguous. One runtime may host multiple principals, one principal may run on different runtimes over time, and disconnecting a compromised runtime is different from revoking a principal's grants.

## Decision

Rename the Cloud principal concept to `AgentIdentity` and reserve `Agent` for the local or remote runtime/executor.

An `AgentIdentity` owns Workspace role, capability grants, TeamMembership, audit attribution, sessions, and memory proposals. An `Agent` is the runtime environment that executes work through tools such as the Milestone 6 TUI, a local daemon, or a future VM/container runner.

Milestone 6 includes a Phase 0 rename of product-facing API, SDK, CLI, docs, and tests from Agent-principal language to AgentIdentity language. No backwards-compatible aliases are added unless an external consumer need is identified before implementation.

## Consequences

- Future headless runner work has a clear place to model runtime lifecycle, heartbeats, assignment, and process supervision without overloading the authorization principal.
- Audit remains principal-based: `agent` Actor attribution means an AgentIdentity acted without a delegating human.
- Delegated local tools can remain separate from autonomous AgentIdentity actions.
- The rename creates short-term route, SDK, CLI, and documentation churn before Milestone 6 TUI work begins.
