---
name: kitman
description: Use Kitman as the Task graph, dependency-aware execution, context, Run, SessionUpdate, Memory proposal, and handoff surface for agent work. Use when working on a Kitman Task, using Kitman MCP tools, inspecting dependencies or eligibility, generating ContextPacks, recording SessionUpdates, proposing Memory, or handing off work.
---

# Kitman Skill

## What Kitman Is

Kitman is the shared work system for Tasks, TaskDependencies, ContextPacks, Runs, Sessions, SessionUpdates, Memory proposals, delivery artifacts, and handoffs. It keeps agent work tied to a Workspace and Team instead of scattering state across local notes, chat history, or ad hoc task files.

This applies to delegated tools acting through human-scoped DelegatedToolCredentials and autonomous AgentIdentities; preserve Actor attribution through Kitman.

Use this skill when you are assigned a Kitman Task, have access to the Kitman MCP server, need to inspect dependencies or eligibility, need a ContextPack, need to record SessionUpdates, need to propose durable Memory, need to coordinate a Run, or need to hand off work.

For repeated queue-draining orchestration across many ready Tasks, use the separate `kitman-loop` skill. This skill remains the base workflow for each individual Task.

## Quick Start

1. Identify the Task from the user, assignment, Code Mode MCP operations, or claimable Task operations.
2. When the user asks for the current Team ID or Team context, call Code Mode MCP `kitman.context.resolveTeam({})` first and answer from its canonical result. Do not infer Team context from local repository search, environment variables, or local config unless MCP resolution is unavailable and you report that limitation.
3. Use Code Mode MCP operation search when you do not know the exact SDK/API operation. MCP should have public API/CLI parity; missing parity is a Kitman bug to record or report.
   To learn how Kitman works, such as Kits, Agents and their layers (`extends`, `harness`, `fallbacks`), Loops, Runners or a CLI command, search its docs with `kitman.docs.search({ query })` in Code Mode or `kitman docs search "<query>"`, and read a section with `kitman.docs.read({ path })` or `kitman docs read <path>`. Do this before reading the SDK's `.d.ts` files or guessing CLI syntax.
4. If runtime binding is missing, inspect Workspace and Team RepoBindings and create only non-secret RepoBindings when authorized.
5. If blocked by dependencies or missing context, record the blocker or propose a graph change instead of forcing execution.
6. Move status to `in_progress` only when work actually starts.
7. Fetch a fresh ContextPack and work from the ContextPack, Team rules, Kits, and accepted Memory.
8. Record only meaningful findings, decisions, blockers, file references, test results, artifact links, and status changes.
9. Propose Memory only when the learning is durable and reusable.
10. Move status to `review` only when evidence supports review.
11. Generate a handoff before stopping.

## Core Rules

- Reuse the `sessionId` returned by update, decision, blocker, and handoff operations until handoff ends the Session.
- Resolve Team context through Code Mode MCP before using local hints: CWD, Git remote identity, repository-relative path, environment variables, and repo-local `.kitman/config.json` are non-secret hints, not canonical state.
- Treat fresh ContextPack generation as creating a new immutable ContextPack snapshot.
- Read latest or existing ContextPack snapshots only when you need an existing snapshot; generate a fresh ContextPack when you need refreshed launch context.
- Read a Task's TaskDependencies before claiming or launching work. Do not start building a Task until the Tasks that block it are done or their work has landed.
- Treat runtime readiness as a full contract: RepoBinding, shared config, skills, plugins, MCP/service endpoints, provider tools such as `gh` or `glab`, credential references, and runtime health/capabilities must align for the selected local or remote runtime.
- Use RepoBinding list/create operations for non-secret Team repository setup, including monorepo path prefixes when available; never store raw credentials or source snapshots.
- Tasks live in Kitman, in Teams. Read and change a Task, its state and its blocks relations through Code Mode MCP; resolve it by any key it has had.
- Capture new work as a Task in the right Team, or launch a Run from words; search Kitman first so you do not duplicate an existing Task. Before you create one, read how to scope it: `skills({ name: 'scope-tasks' })`, or `kitman docs read scope-tasks` in a terminal.
- If MCP auth, DelegatedToolCredential, capability grant, Team resolution, Workspace membership, or runtime readiness is missing, use the documented recovery path or stop and report a blocker. Do not bypass Kitman with shell fallbacks, raw REST calls, global active Workspace fallbacks, local task docs, hidden files, or shadow state.
- Do not create duplicate work outside Kitman when a Task already exists.
- Carry out a decision that is the person's only when they made it in this conversation, and send what they said, in their own words, as `personsWords`. As the agent they signed in, outside any Run, you may do so for a Mission Proposal, a PM, a Vision's measures and a Mission's delivery grant; `references/mcp-tools.md` says how. Never write the words for them: when they have not decided, ask.
- Do not approve Memory; agents can only propose Memory for human review.
- Do not store secrets, private customer data, raw terminal logs, or source file contents in Memory, SessionUpdates, handoffs, or examples.
- Do not store AgentCredential private keys, DelegatedToolCredential private keys, tokens, provider auth, or runner secrets in `.kitman/config.json`; it is for non-secret local hints such as `apiUrl`, `teamId`, repository path context, and `mcpCredentialName`.
- Delegated agents may mark Tasks `done` when the delegating human or approved workflow authorizes completion. Autonomous AgentIdentities need explicit completion authority and must not use completion to bypass required review or dependency gates.
- Do not treat local `.kitman` files as canonical Kitman Cloud state.
- Local MCP, hosted MCP, and A2A bridges expose the same workflow semantics, but their transports and auth context differ; follow Code Mode operation/resource contracts rather than transport internals.
- Remote Runners must satisfy RepoBinding, AgentEnvironment, AgentSandboxPolicy, heartbeat, and delivery preflight before claiming or delivering work.

## In a Kitman Step

A Loop's agent Step runs with the Agent its role resolves to. It receives its brief, the tools its Agent declares, and only the skills its Agent lists. Its Kitman MCP serves the step tools, not Code Mode: `step_brief`, `submit_output`, `session_update`, `ask`, `check_output`, `run_file`, `attach_file` and `skills`. In a virtual machine it also serves `request_network_host({ host, reason })`, which asks a person to open a host Kitman refused and answers at once: go on with other work, and a note tells you the answer. `check_output` lists the checks that failed for the Run, or the Run it continues, and reads one's full output. `run_file({ id })` saves a Run File of any Run under the same root Run to the Step's temp directory and answers with its path. `skills` lists the Run's other Kit skills, those that fit the repository first, and `skills({ name })` loads one; the brief's last line names the ones that fit, by the `appliesTo` their Kit declares. It also serves Kitman's `scope-tasks`. A loaded skill stays in context, so load it again only with `reload: true` after compaction.

## References

- `references/standard-workflow.md` covers the start-work, context, during-work, status, and stop-work loop.
- `references/mcp-tools.md` explains Code Mode MCP operation search, execution, auth, Team context, and safety rules.
- `references/sessions-memory-handoffs.md` explains high-quality SessionUpdates, Memory proposals, and handoffs.
- `references/privacy-and-safety.md` covers secrets, source code, raw logs, duplicate work, and status boundaries.

## Examples

- `examples/code-mode-workflow.md` shows the default Code Mode MCP workflow.
