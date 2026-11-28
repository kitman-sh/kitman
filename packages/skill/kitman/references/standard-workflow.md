# Standard Kitman Workflow

This workflow applies to delegated Agents acting for a human and autonomous AgentIdentities acting without a delegating human. Both should preserve clear Actor attribution through Kitman MCP. Use Code Mode MCP operations as the default agent interface.

## Start Work

1. Identify the target Task from the user, assignment, or Code Mode Task search operation.
2. Fetch the Task when the title, description, status, or acceptance criteria are not already known.
3. Inspect TaskDependencies to learn which Tasks block it. Do not start building until those are done or their work has landed.
4. If runtime binding is missing, inspect Workspace and Team RepoBindings and create only non-secret bindings when authorized.
5. Request a fresh ContextPack with the narrowest useful mode.
6. Read the ContextPack before changing code or making decisions.

Tasks live in Kitman, in Teams. Change a Task's content, state or blocks relations through Code Mode MCP, and resolve it by any key it has had.

If the Task cannot be identified, search within the resolved Team or Teams that own the repository first. If no repo context exists, delegated tools may use read-only discovery across accessible Teams. If search is ambiguous, ask one concise question instead of duplicating work. New work belongs in a Task in the right Team, or in a Run launched from words, which creates its Task.

If a Code Mode operation fails because MCP auth, DelegatedToolCredential or AgentCredential grants, Team resolution, or Workspace membership are missing, recover through Kitman rather than local substitutes. For local delegated MCP, refresh grants with the authenticated CLI session by rerunning `kitman mcp setup --name <tool>` or restarting `kitman mcp` after setup. If no authorized recovery path is available, record or report a grant/auth/context blocker. Do not fall back to global active Workspace defaults, local docs, raw REST calls, local shadow files, or hidden task state unless the human explicitly asks for local documentation work.

## Use Context

A ContextPack is an immutable context snapshot assembled from the Task, Team, attached Kits, accepted Memory, relevant Session information, and current orchestration context. Treat it as the working brief for this Session.

Use ContextPacks to answer:

- What is the Task trying to accomplish?
- What Team and repository constraints apply?
- Which Kits and accepted Memory should guide implementation?
- Which prior Sessions, decisions, blockers, or handoffs matter?
- What verification evidence is expected?

Request a new ContextPack only when the underlying Task, dependency, Memory, or Session context has materially changed, or when a `refresh_context` Run command asks the runtime to refetch context. Read latest or existing ContextPack snapshots only when an existing snapshot is needed for audit or review.

## Runtime Readiness

Use Kitman's runtime state instead of local guesses:

- Claimable Task operations show Tasks an AgentIdentity may claim in a Team.
- RepoBinding operations expose non-secret repository setup that local harnesses and remote Runners must satisfy.
- Run operations show Run history and pending runtime commands.
- `refresh_context` commands should cause supporting runtimes to generate a fresh ContextPack again and complete the command without embedding raw ContextPack content in the command result.

Delegated local agents may help make setup ready by adding non-secret RepoBindings and documenting missing tools such as `git`, `gh`, `glab`, harness plugins, MCP servers, service URLs, or credential references. Remote Runners should pick up work only after RepoBinding, AgentEnvironment, AgentSandboxPolicy, runner heartbeat/capabilities, sandbox setup, and delivery preflight match the same runtime contract.

Local MCP uses Agent Auth delegated or autonomous credentials. Hosted MCP uses the hosted caller's authenticated ActorContext. A2A bridges map authorized Kitman Task, thread, Run status, links, assets, and context outputs to A2A objects. The workflow is the same across these surfaces: use Kitman Tasks and ContextPacks as canonical state, preserve Actor attribution, and never persist raw source, logs, transcripts, secrets, or durable asset URLs by default.

## During Work

Record important updates only. Good SessionUpdates include:

- A finding that changes the implementation path.
- A decision and rationale a future agent needs.
- A blocker that prevents progress.
- A file reference that helps review or handoff.
- A test result or validation outcome.
- Supporting notes about a linked artifact such as a merge request.
- A status change reason.

Avoid noisy updates such as "still working", raw command output, full diffs, or copied source files. Summarize evidence instead.

## Status Boundaries

Use status cautiously:

- `in_progress`: work has started.
- `blocked`: progress is blocked by a concrete dependency, permission, missing input, failing environment, or unresolved external issue.
- `review`: implementation or investigation is ready for human or agent review and evidence is recorded.

Delegated agents may mark Tasks `done` when the delegating human or approved workflow authorizes completion. Autonomous AgentIdentities need explicit completion authority and must not use completion to bypass required review, dependency, or delivery gates.

## Memory

Propose Memory only when the information is durable and likely reusable. Prefer Team- or repository-scoped Memory for repository conventions, Kit-scoped Memory for reusable stack or brand rules, and Task-scoped Memory only when the learning is tied to that item.

Do not propose Memory for transient progress, one-off command output, uncertain claims, secrets, private data, or raw logs.

## Stop Work

Before stopping:

1. Record final test results or blockers if they are not already captured.
2. If a branch, merge request, change request, preview, or other delivery artifact exists, create or verify a Kitman TaskLink for it. Do not rely on SessionUpdates, handoff text, or MR descriptions as the only artifact record.
3. Propose any reusable Memory that emerged from the work.
4. Generate a handoff with summary, status, files or areas touched, tests run, decisions, blockers, linked artifacts, open questions, and next steps.
5. Move status to `review` only if the recorded evidence and required artifact links support review.

Handoff generation ends the Session. Do not reuse the ended `sessionId` after handoff unless a new Session is intentionally started.
