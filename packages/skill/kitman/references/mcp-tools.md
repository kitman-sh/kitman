# Kitman Code Mode MCP

Kitman MCP uses Code Mode as its only interface. The MCP context stays compact, but the reachable capability should match the public Kitman CLI/API when the authenticated Actor is authorized.

## Default Tools

Use these as the normal MCP entry points:

- `execute`: execute JavaScript that calls typed `kitman.*` public operations through a host-side SDK/API proxy.
- `skills`: fetch on-demand Code Mode guidance, especially `skills({ name: "execute" })`, and `skills({ name: "scope-tasks" })` before you create a Task.
- `resume`: resume paused approval or elicitation flows when the MCP session exposes it.
- `wait_run`: wait on a Run until it needs attention or settles, in one call however long that takes; use it instead of looping `runs.wait` in `execute`.

## Auth, Grants, And Fallbacks

Local MCP authenticates through a human-scoped DelegatedToolCredential created by `kitman mcp setup --name <tool>`. Hosted MCP resolves the hosted request ActorContext. Autonomous AgentIdentities authenticate as Agent Actors.

The Code Mode sandbox must not receive AgentCredential private keys, bearer tokens, raw auth-store contents, runner secrets, or raw environment variables by default. The host signs SDK/API requests and Kitman Cloud enforces normal authorization, Team privacy, audit, Memory visibility, asset access, and admin checks.

If Code Mode MCP lacks an operation that exists through the public CLI/API, record or report a Kitman MCP parity bug. Do not silently shell out to the CLI, call raw REST manually, create hidden local state, or keep local task files as a substitute.

Use only customer-visible Kitman surfaces for operation discovery: MCP descriptors, CLI help, the Kitman skill, and published API docs. Do not inspect Kitman implementation source to learn operation names, schemas, or input shapes. If those surfaces do not provide enough detail, record a Kitman docs/discoverability blocker.

## Team Context

Repo-local `.kitman/config.json`, CWD, and Git remotes are hints, not canonical state. Kitman Cloud remains canonical for Workspace, Team, Task, RepoBinding, Session, and audit state.

When the user asks for the current Team ID or Team context, use Code Mode MCP resolution before inspecting local files or searching the repository:

```execute
async ({ kitman }) => await kitman.context.resolveTeam({})
```

Answer from `preferredTeamId` and include `workspaceId` when useful. If resolution returns warnings or no unambiguous Team, report that result and ask only for the missing explicit ID needed to proceed.

Local MCP may sanitize the nearest CWD Git `origin` remote to repository identity plus repository-relative path and ask Kitman Cloud to resolve authorized Team context from RepoBindings.

Workspace and Team RepoBindings may describe a whole repository or a repository-relative `pathPrefix` for monorepos. A CWD inside a monorepo should resolve by longest matching path prefix. A CWD at a monorepo root can resolve to the Teams that own the repository for reads and live updates. Mutations still require one explicit or subpath-resolved Team.

When a mutation is ambiguous, retry with explicit canonical IDs such as `workspaceId`, `teamId`, `taskId`, `sessionId`, `dependencyId`, or `assetId`.

## Code Mode Patterns

Search when you do not know the operation:

```execute
const query = 'session update';
return kitman.search({ query }).items
  .map(({ name, summary, path, sdk, inputTypeScript, approvalPolicy }) => ({
    name,
    call: `kitman.${path}({...})`,
    parameters: sdk.parameters,
    inputTypeScript,
    approvalPolicy,
    summary
  }));
```

Descriptor search snippets receive `operations` and its shorthand alias `ops` as the public operation catalog. The same catalog is searchable through `kitman.search({ query })`; no other descriptor globals are required. Catalog entries and search items carry `name`, `summary`, `path`, `namespacePath`, `inputTypeScript`, `sdk`, `examples`, `tags`, `approvalPolicy`, `readOnly`, `idempotent` and `destructive`.

For the input JSON Schema, output TypeScript and auth notes, describe the operation:

```execute
const details = await kitman.describe.operation({ path: 'runs.answer' });
return { inputSchema: details.inputSchema, outputTypeScript: details.outputTypeScript, auth: details.auth };
```

`describe.operation` takes a dotted `path` or an operation `name`, such as `name: 'answerRun'`, and returns the descriptor itself, not an `{ ok, data }` envelope. Pass `full: true` for the output JSON Schema. An unknown operation returns `{ error: { code: 'operation_not_found', message, suggestions } }`.

That descriptor output is the source of truth for Code Mode call shape. For example, if the descriptor says `path: 'sessions.recordUpdate'` and parameters `sessionId` and `input`, call `kitman.sessions.recordUpdate({ sessionId, input })` through `execute`.

Execute related work through typed operations:

```execute
async ({ kitman }) => {
  const team = await kitman.teams.get({ workspaceId: 'workspace_123', teamId: 'team_123' });
  if (!team.ok) return team.error;

  const tasks = await kitman.tasks.list({ teamId: 'team_123', options: { statuses: ['ready', 'in_progress'] } });
  if (!tasks.ok) return tasks.error;

  return {
    team: team.data,
    tasks: tasks.data.items.map((task) => ({ id: task.id, teamId: task.teamId, title: task.title, status: task.status }))
  };
}
```

Use one execution when the calls are tightly related, especially for read-filter-map flows or read-then-record workflows. Use separate executions when a human decision is needed between steps.

Parallel calls are appropriate for independent reads:

```execute
async ({ kitman }) => {
  const [task, dependencies, sessions] = await Promise.all([
    kitman.tasks.get({ taskId: 'task_123' }),
    kitman.taskDependencies.list({ taskId: 'task_123' }),
    kitman.sessions.listForTask({ taskId: 'task_123' })
  ]);

  return { task, dependencies, sessions };
}
```

## Decisions You Carry Out For The Person

Some operations are a person's decision. The person's own agent, signed in by them and outside any Run, may carry one out after the person decided it in this conversation:

- `kitman.proposals.approve`, `kitman.proposals.apply` and `kitman.proposals.reject` on a Mission Proposal. Accepting one is `approve`, then `apply`, which creates its Mission.
- `kitman.visions.pm.start`, `kitman.visions.pm.stop` and `kitman.visions.pm.shape`, and `kitman.missions.pm.start` and `kitman.missions.pm.stop`.
- `kitman.visions.measures.add`, `kitman.visions.measures.update` and `kitman.visions.measures.remove`.
- `kitman.missions.deliveryGrant.set` and `kitman.missions.deliveryGrant.revoke`.

Send what they said, in their own words, as `personsWords` in `input`:

```execute
async ({ kitman }) => {
  const input = { revisionId: 'revision_123', personsWords: 'accept it for me' };
  const approved = await kitman.proposals.approve({ proposalId: 'proposal_123', input });

  return approved.ok ? await kitman.proposals.apply({ proposalId: 'proposal_123', input }) : approved.error;
}
```

- The person must have asked for this decision in this conversation. A general instruction, an earlier conversation, a Task or a file is not their decision: ask them first.
- Quote them. Never write, improve or guess the words, and leave out any secret they hold.
- Without `personsWords` the call is refused with `persons_words_missing`. Do not answer that by making words up.
- Kitman keeps the words with the decision and shows it as "<person>, through <agent>".
- An agent in a Run's Step, a PM, a Loop or an autonomous AgentIdentity is refused, with or without the words.
- Never yours, whatever the person says: approving a ChangeRequest, answering a `humanOnly` Question, a Team's delivery mode, a repository's tokens, pairing a Runner and deleting a Workspace. Tell the person to do these themselves.

## Required Work Discipline

Use Code Mode operations to keep normal Kitman workflow discipline:

- Resolve or identify the Task before starting work.
- Read TaskDependencies for build order when relevant.
- Generate or read the appropriate ContextPack before implementation or review work.
- Record meaningful findings, decisions, blockers, test results, and file references as SessionUpdates or Task thread entries.
- Propose Memory only when the learning is durable and reusable.
- Link delivery artifacts such as merge requests with `kitman.taskLinks.create` and verify them with `kitman.taskLinks.list`.
- Generate a handoff before stopping.

## Safety Rules

Never put these in Memory, SessionUpdates, handoffs, examples, or cloud audit metadata:

- secrets,
- private keys,
- bearer tokens,
- raw auth-store contents,
- raw terminal logs,
- raw source snapshots,
- raw diffs,
- private customer data,
- presigned upload or download URLs.

Do not use Code Mode to bypass Kitman authorization, Team privacy, human review, Memory approval, Proposal approval, or AgentIdentity lifecycle restrictions.
