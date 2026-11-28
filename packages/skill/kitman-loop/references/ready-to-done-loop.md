# Kitman Loop Modes

## Purpose

Drain open Kitman Tasks through implementation and either review handoff or delegated completion.

Tasks live in Kitman, in Teams. A Task's status is its Workflow State in its Team; move it through Code Mode MCP.

This is a Loop over Tasks, not one long unstructured coding session. Each Task still gets its own Task-bound context, evidence, artifacts, and handoff or completion update.

## Modes

Pick one mode at startup and keep it stable unless the user explicitly changes it.

| Mode | Trigger | Per-Task closeout | Authority |
| --- | --- | --- | --- |
| `review-ready` | Default; "drain ready", "work the queue", "put items into review" | Build, verify, record evidence, link delivery artifacts when they exist, hand off for review | No merge or `done` authority |
| `autopilot` | "autopilot", "ready-to-done", "review and merge", "create MR, review it and merge" | Build, verify, create/update MR, link artifact, review, merge when checks allow, close out | Delegated merge and completion authority required |

If the user changes mode mid-run, finish the current safe step, record the mode change as a SessionUpdate, then apply the new mode to later Task selection and closeout.

## Preconditions

- A target Team is resolved. At loop startup, always attempt `kitman.context.resolveTeam({})` through Code Mode first and let MCP derive repository identity from the current working directory before asking the user for IDs.
- RepoBinding exists for code work.
- The runner or delegated harness can satisfy AgentEnvironment and AgentSandboxPolicy requirements.
- The acting principal has authority for the requested actions.
- Merge and completion behavior is permitted by Loop mode, repository policy, and delegated human instruction.

## Startup Algorithm

1. Load the base `kitman` skill.
2. Call `kitman.context.resolveTeam({})` through Code Mode unless the user supplied a specific Team or Workspace.
3. If the resolver returns one `preferredTeamId`, use that Team for queue selection.
4. If the resolver returns multiple candidates, ask the user to choose among those candidates and do not ask for raw IDs unless candidate labels are insufficient.
5. If the resolver returns no candidates or no repository identity is available, report the missing RepoBinding or context blocker and stop safely.
6. Recover the current run's active Task-bound session, if one exists, and resume it before selecting new work.
7. When there is no resumable session, begin selection immediately; do not wait for a second user command.

## MCP Fast Path

Use the known Code Mode operation shapes below before using operation search. Operation search is a fallback for unfamiliar capabilities, not the normal queue-selection path.

Resolve the Team and list its Tasks only after checking for a resumable active session:

```js
const team = await kitman.context.resolveTeam({});
const teamId = team.preferredTeamId;

if (!teamId) {
  return { blocker: 'team_unresolved', warnings: team.warnings, candidates: team.candidates };
}

const tasks = [];
let cursor;

do {
  const page = await kitman.tasks.list({ teamId, options: cursor ? { cursor } : {} });
  tasks.push(...page.items);
  cursor = page.nextCursor;
} while (cursor);

const open = tasks.filter((task) => !['done', 'closed', 'completed', 'merged', 'canceled', 'cancelled'].includes(task.status.toLowerCase()));

const inspected = await Promise.all(open.map(async (task) => ({
  task,
  builtAfter: (await kitman.taskDependencies.list({ taskId: task.id })).items
})));
```

For delegated OpenCode-style execution, claim and start the selected Task with these shapes:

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

Use this shape for SessionUpdates:

```js
await kitman.sessions.recordUpdate({
  sessionId: session.id,
  input: {
    kind: 'test_result',
    content: 'Ran bun test packages/foo; passed.',
    metadata: { command: 'bun test packages/foo', result: 'passed' }
  }
});
```

Use descriptor search only if one of these known calls fails because the MCP/API contract changed. In that case, record the discoverability or parity issue in the Task session.

## Selection Algorithm

1. If `autopilot` is active, first process Tasks already handed off for review that have implementation evidence ready for delivery/completion.
2. List the Team's open Tasks.
3. Skip Tasks whose blocking Tasks are not yet done or landed.
4. Skip Tasks without acceptance criteria, context, or a runtime that can build them, and say why.
5. For delegated tools acting under a human DelegatedToolCredential, require an authorized Task-bound delegated session. The delegating human may participate through TaskMembers, but an AgentIdentity is not a Task assignment.
6. Prefer the oldest open Task.
7. After each handoff, re-run selection. In `autopilot`, include Tasks handed off for review.
8. If no buildable Tasks remain, stop and report why: complete, waiting on build order, missing context, missing runtime, unavailable delegated claim, or awaiting review.

## Per-Task Execution

1. Claim the Task for the acting principal. For delegated OpenCode-style execution, assign the Task to the delegating human when needed and create a Task-bound delegated session; this is the claim. A Run is not required for ad-hoc execution.
2. Record a SessionUpdate when work actually starts.
3. Fetch a fresh ContextPack.
4. Implement the smallest correct change.
5. Run required verification from Task, Team, Kit, or Loop policy.
6. Record meaningful SessionUpdates: decisions, blockers, file references, and test results.
7. Follow the closeout path for the active mode.
8. Unless a stop condition applies, return to Task selection and continue draining the queue.

## Review-Ready Closeout

Use this path in the default mode.

1. Create or update a provider merge request only when delivery policy, repository convention, or the user request expects an MR before review.
2. If any branch, merge request, preview, or change request exists, create or verify a Kitman TaskLink for it. Use the Delivery Link Gate below for merge requests.
3. Record test evidence, relevant file references, delivery links, blockers, and review notes in Kitman.
4. Record a handoff once implementation, verification, evidence, and required artifact links are ready. Move the Task to its Team's review state when the human expects it.
5. Do not merge or close the Task.
6. Return to selection. Do not process unrelated Tasks awaiting review unless the user switches to `autopilot`.

## Autopilot Closeout

Use this path only when `autopilot` mode is active.

When that authority is active, the loop must perform delivery closeout for each Task before selecting unrelated new work:

1. Ensure the Task branch contains only the intended Task changes.
2. Push the branch and create or update a provider merge request.
3. Review the merge request diff and acceptance criteria. Delegated agents may perform this review because the human authorized it for the loop run; autonomous AgentIdentities may not approve their own work.
4. Run or confirm required checks. If checks are stale, rerun them before merge.
5. Merge only through the provider path when branch protections and required checks allow it.
6. Record the merge request URL, review outcome, merge result, and verification evidence in Kitman. The merge request URL must exist as a TaskLink; a SessionUpdate alone is not delivery evidence.
7. Move the Task to a completed state after acceptance criteria, verification, review, delivery, and merge/completion authority are all satisfied.
8. Return to the default branch, update it from remote, and start the next Task from the updated default branch.

If any delivery gate is blocked, record the concrete blocker. Continue only if the next eligible Task can be built independently without mixing files or depending on the blocked merge.

## Review-To-Done Execution

For a Task already handed off for review when `autopilot` mode is active:

1. Fetch the Task, latest ContextPack or handoff, recorded test evidence, and linked delivery artifacts.
2. Inspect the local diff or merge request diff for the Task scope.
3. Run or confirm required verification. If evidence is stale or missing, rerun checks before delivery.
4. Create or update the merge request when delivery policy permits and link it as a Task artifact. Verify the TaskLink before merging or closing the Task.
5. Merge only through the configured provider path when required checks and branch protections allow it.
6. After merge succeeds, switch back to the repository default branch (`master` or `main`) and update it from the remote before starting any new Task branch.
7. Move the Task to a completed state only after acceptance criteria, verification, review, delivery, and merge/completion authority are all satisfied.
8. If any gate is unavailable, record the specific blocker and continue other eligible work that is not blocked by that gate.

## Branch Hygiene Between Tasks

Each Task starts from a fresh branch based on the latest remote default branch. After merging one Task, checkout the default branch, update it from the remote, then create the next Task branch. Do not stack unrelated Tasks on top of each other unless the dependency graph explicitly requires a stacked branch and the handoff records that choice.

## Completion Authority

Delegated agents may close Tasks when the delegating human or approved workflow authorizes completion and all required gates pass.

Autonomous AgentIdentities may close Tasks only when the Loop grants explicit completion authority. Autonomous agents must not approve their own Proposals, expand their own grants, bypass required review, or treat merge success alone as Task completion when acceptance criteria require more.

## Merge Authority

Merge requires all of the following:

- A linked ChangeRequest or provider-hosted merge request represented by a Kitman TaskLink.
- Passing required verification and provider checks.
- Repository policy allowing the acting principal to merge.
- Loop policy granting merge authority for the Team or repository.
- No unresolved required review outcome.

Never force-push, bypass branch protections, or merge through local git when provider policy requires a merge request.

## Stop Conditions

Stop the loop when:

- No buildable open Tasks remain.
- Build order holds back all remaining open Tasks.
- Runtime, RepoBinding, AgentEnvironment, provider auth, or merge capability is missing.
- Delegated assignment or delegated session creation fails for all otherwise-ready delegated work.
- Required review or human approval is pending and blocks all remaining eligible work. This does not apply when `autopilot` is active and repository policy permits delegated review, merge, and completion.
- Verification fails and the fix is not clear within the current Task scope.
- A provider merge request exists but cannot be recorded as a Kitman TaskLink.
- A concrete conflict or unexpected worktree change could cause unsafe edits. Pending reviewed changes alone are not a stop condition; stop only when the next Task would touch overlapping files, require the reviewed change to be accepted first, or otherwise make attribution/review unsafe.

## Delivery Link Gate

Delivery is not complete until Kitman has a durable TaskLink for the provider artifact. SessionUpdates are supporting evidence; they do not replace TaskLinks because boards, A2A bridges, audits, and future agents read Task links directly.

For GitLab merge requests, use this shape and verify the result:

```js
const url = `https://gitlab.com/${projectPath}/-/merge_requests/${mergeRequestIid}`;

const existing = await kitman.taskLinks.list({ taskId });
const link = existing.items.find((item) =>
  item.url === url || (item.provider === 'gitlab' && item.externalId === String(mergeRequestIid))
) ?? await kitman.taskLinks.create({
  taskId,
  input: {
    kind: 'merge_request',
    url,
    title: `MR !${mergeRequestIid} ${task.title}`,
    provider: 'gitlab',
    externalId: String(mergeRequestIid),
    metadata: { projectPath }
  }
});

const linked = await kitman.taskLinks.list({ taskId });
if (!linked.items.some((item) => item.id === link.id || item.url === url)) {
  throw new Error('merge_request TaskLink was not recorded');
}
```

If one provider artifact covers multiple Tasks, create one TaskLink per Task. Use the same URL and external id, but a Task-specific title when useful.

## Worktree Discipline While Draining

Multiple Tasks may be built in one loop run when their changes can be kept understandable and attributable. Before starting the next Task, inspect the current diff and the next Task scope. Continue when the next Task is independent or clearly builds on accepted in-session changes. Stop and report the specific conflict when the next Task would mix unrelated changes in the same files or depend on a human review decision.

## Loop Summary

At the end of each loop run, report:

- Tasks completed.
- Tasks handed off for review.
- Merge requests created, updated, merged, or blocked.
- TaskLinks created or verified for each delivery artifact.
- Verification evidence.
- Remaining open Tasks and why they were or were not built.
- Any blockers, or follow-up work to capture as Tasks.
