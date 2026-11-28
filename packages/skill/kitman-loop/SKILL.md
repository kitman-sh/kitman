---
name: kitman-loop
description: "Run a Kitman execution loop over open Tasks: pick work in build order, build, verify, review, deliver ChangeRequests, and continue until no buildable work remains. Use when the user asks to work through a queue, drain ready Tasks, run an agent loop, coordinate build/review/MR cycles, or automate repeated Kitman Task execution."
---

# Kitman Loop Skill

## What This Skill Does

Use this skill to run or design a repeatable Kitman Loop that drains open Tasks through implementation and either review handoff or delegated completion.

Tasks live in Kitman, in Teams. A Task's status is its Workflow State in its Team; move it through Code Mode MCP.

This skill coordinates many Task-bound work sessions. It does not replace the base `kitman` skill; every Task execution inside the loop must still use Kitman Tasks, dependencies, ContextPacks, SessionUpdates, delivery artifacts, and handoffs.

## Invocation Behavior

- When this skill is invoked to run a loop, start immediately. Do not stop after loading the skill or ask for `workspaceId`/`teamId` first.
- Select the loop mode before choosing the first Task:
  - `review-ready`: default mode. Build, verify, record evidence, create delivery artifacts when useful, link them, hand each Task off for review, then continue draining open work.
  - `autopilot`: delegated ready-to-done mode. Build, verify, create or update MRs, link artifacts, run delegated review, merge when provider checks allow it, move Tasks to a completed state, then continue.
- First load the base `kitman` skill, then call `kitman.context.resolveTeam({})` through Code Mode unless the user supplied a specific Team or Workspace, so the MCP server can add the current repository identity from `cwd`.
- If resolution returns one `preferredTeamId`, use that Team and begin the loop selection algorithm.
- If resolution is ambiguous or unresolved, report the resolver warnings and candidates, then ask one focused question only for the missing choice.
- If no repository context is available, fall back to any explicit user-supplied Team hint. If there is still no resolvable Team, record or report a concrete Kitman context blocker instead of inventing local task state.

## Loop Boundaries

- Resume owned work before selecting new work. If the current run already has an active Task-bound session, continue that session directly.
- Start only from open Tasks that have acceptance criteria, context, and runtime binding, and are claimable by the acting principal.
- Delegated tools such as OpenCode acting for a human may execute a Task ad hoc through an authorized Task-bound delegated session.
- When a delegated tool can claim the Task under the human's authority, claim it by assigning the human when needed, creating a Task-bound delegated session, fetching a fresh ContextPack, and starting work.
- Build a Task only after the Tasks that block it are done or their work has landed.
- Build changes in a Task-bound delegated session or, when explicitly requested and configured, a Task-bound Run.
- Run required verification before any handoff, merge, or completion.
- Link delivery artifacts as first-class Kitman TaskLinks, not only as SessionUpdates or final prose.
- In `review-ready` mode, hand Tasks off for review when implementation, verification, evidence, and required links are ready.
- After handing one Task off, continue selecting and building the next open Task. A per-Task review handoff is not a loop-level stop unless the pending review, shared branch, or worktree state blocks safe continuation.
- In `autopilot` mode, move Tasks to a completed state only after implementation, verification, delegated review, delivery links, merge, and completion authority are satisfied. Merge ChangeRequests only when repository policy and Loop capability allow it.
- Stop only when no buildable open Tasks remain, when all remaining Tasks wait on human gates, or when a concrete blocker prevents safe continuation.

## Mode Selection

The mode is a run-level switch. Keep it stable for the loop unless the user explicitly changes it.

- Use `review-ready` for "work through the queue", "drain the queue", "implement these", "put items into review", or any request that does not explicitly grant merge and completion authority.
- Use `autopilot` for "autopilot", "ready-to-done", "review and merge", "create MR, review it and merge", "finish the queue", or equivalent delegated completion language.
- If the user changes mode mid-run, finish the current safe step, record the mode change in Kitman, then apply the new mode to subsequent Task selection and closeout.

## Governance

The safe default is `review-ready`, not auto-merge-and-close. Delegated agents may run `autopilot` when the delegating human authorizes completion.

- Agents may create branches or merge requests when delivery policy permits.
- In `review-ready`, agents do not merge or close Tasks; they hand each Task off for review with evidence and links.
- In `autopilot`, delegated agents should review Tasks handed off for review, create or update merge requests, merge through the provider path when repository protections and checks allow it, and move Tasks to a completed state after acceptance criteria, verification, review, delivery-link, and merge gates are satisfied.
- Agents may request review and record ChangeRequestReview outcomes. Autonomous AgentIdentities must not approve their own work; delegated agents may perform the review and completion actions expressly authorized by the delegating human.
- Agents must not approve their own work, bypass branch protections, or merge without policy authority.
- Delegated agents may close Tasks after implementation, verification, review requirements, and delivery requirements are satisfied.
- Autonomous AgentIdentities may close Tasks only with explicit completion authority.

## Drain Semantics

When the user asks to run the loop, drain the queue by default. In `review-ready`, do not stop merely because one Task was handed off for review; that is expected progress. Continue to the next open Task unless doing so would mix incompatible changes in the same files, require unavailable credentials/runtime, or require a human decision before any further Task can be safely built.

In `autopilot`, include Tasks handed off for review before selecting new work. For each, verify the recorded evidence, run or confirm required checks, create or update the merge request, merge only through the configured provider without bypassing protections, link delivery artifacts, and move the Task to a completed state only after all gates are satisfied.

After a merge succeeds in `autopilot`, return to the repository default branch (`master` or `main`), pull or fetch the latest remote state, and start the next Task from a fresh branch based on that updated default branch. Never start the next Task from the just-merged feature branch or from a stale local default branch.

## Autopilot Delivery Requirement

In `autopilot`, implementation is not complete at the review handoff. After verification passes, always do the delivery closeout before selecting the next Task:

- create or update a provider merge request for the Task branch,
- create or verify a Kitman `TaskLink` for that merge request,
- review the merge request diff against the Task acceptance criteria,
- fix or record any review findings,
- merge through the provider path when checks and branch protections allow it,
- record the merge request, TaskLink, review, merge, and test evidence in Kitman,
- move the Task to a completed state after all gates pass.

Stop instead of merging only when provider auth, branch protections, required checks, unresolved review findings, or repository policy block the merge. Record that concrete blocker and then continue only with independent work.

## Fast MCP Path

Use these Code Mode calls directly before falling back to descriptor search. Do not probe task-list shapes during normal loop startup. First recover any active Task-bound session owned by the current run; only run this selection path when there is no such resumable session.

```js
const team = await kitman.context.resolveTeam({});
const teamId = team.preferredTeamId;

const tasks = [];
let cursor;

do {
  const page = await kitman.tasks.list({ teamId, options: cursor ? { cursor } : {} });
  tasks.push(...page.items);
  cursor = page.nextCursor;
} while (cursor);

const open = tasks.filter((task) => !['done', 'closed', 'completed', 'merged', 'canceled', 'cancelled'].includes(task.status.toLowerCase()));

const withBuildOrder = await Promise.all(open.map(async (task) => ({
  task,
  builtAfter: (await kitman.taskDependencies.list({ taskId: task.id })).items
})));
```

For a delegated OpenCode-style run, claim and start the selected Task with the known call shapes:

```js
const session = await kitman.sessions.create({
  taskId: task.id,
  input: { summary: `Starting task-bound work on ${task.title}.` }
});

const contextPack = await kitman.contextPacks.generate({
  taskId: task.id,
  input: { mode: 'implementation' }
});
```

Record updates with `kind`, not `type`:

```js
await kitman.sessions.recordUpdate({
  sessionId: session.id,
  input: { kind: 'finding', content: 'Concise finding without raw logs, source dumps, secrets, or diffs.' }
});
```

## Workflow

See `references/ready-to-done-loop.md` for the full loop algorithm, policy checks, and stop conditions.
