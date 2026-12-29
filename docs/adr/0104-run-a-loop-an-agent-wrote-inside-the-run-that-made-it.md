# Run a Loop an agent wrote inside the Run that made it

- Status: Accepted
- Date: 2026-11-24
- Amends: [ADR-0058](0058-deploy-loops-and-configuration-as-packages-from-ci.md) (where a Loop may come from and where it is built), [ADR-0059](0059-run-each-loop-program-in-its-own-process-from-a-self-contained-bundle.md) (which programs run in a sandbox, where their Secrets are, and what comes before a program starts), [ADR-0061](0061-keep-secrets-in-kitman-under-an-envelope-keyring.md) (which programs get Secret values), [ADR-0081](0081-make-the-kit-the-one-unit-people-share-install-and-deploy.md) (its "Not doing: building Kits in Kitman or on Runners"), [ADR-0088](0088-keep-a-steps-agent-to-its-own-credential.md) (its "Not doing: running a personal Runner's Kit programs in srt"), [ADR-0090](0090-give-a-step-secret-references-and-swap-the-values-outside-its-sandbox.md) and [ADR-0094](0094-swap-a-docker-steps-secret-references-in-the-runners-proxy.md) (a program may hold Secret references, and has one unopened route beside their proxies), [ADR-0102](0102-keep-a-loop-as-code-built-of-steps-it-defines-and-read-its-outline-from-the-source.md) (where a Loop a model writes defines its Steps, how it is run, and when its outline is drawn)

## Context

The owner wants, later, a model that manages a Project by itself. It composes the Loops that deliver the Project's Tasks, has the engine wait on Events, and branches on how each part ends. [ADR-0102](0102-keep-a-loop-as-code-built-of-steps-it-defines-and-read-its-outline-from-the-source.md) keeps a Loop as code, so a model composes work in one of two ways:

1. **Step by step.** An orchestrating Loop asks its agent for the next move and runs it with `call` by id (KIT-429), `waitFor` or `first` (KIT-428). This works today and needs no decision.
2. **A whole workflow.** An agent Step writes a Loop module, and the Run runs it. The model gets everything a Loop has: Steps it defines, typed outcomes, and an outline before it starts.

This ADR decides the second way. ADR-0102 says such a Loop "is run the way any Loop is". The way any Loop is run rests on a person having reviewed it, and nobody reviewed this one. At `a98b38ffd`, that shows in twelve places:

- **A version needs a layer or an author.** A deployed version is in a Team or the Workspace. A dev version (`kitman dev`) is in no layer, and only its author starts Runs of it, on their own personal Runner. Neither fits a version a Run makes for itself.
- **A Child Run is bounded by capabilities alone.** `admitIn` (`packages/application/src/program-run/admission.ts`) limits a Child Run to its parent's grant. The child's own manifest gives its Secrets, network, Agents and checkout, and its Task may move it to another Team. That is right for a deployed Loop and gives an unreviewed one too much.
- **The sandbox exists on shared Runners only.** ADR-0059 says "The program process is not sandboxed" and defers it until "a shared Runner needs it". That happened, without an ADR, in `44dfec080`: on a shared Runner a program reads only its bundle, writes only its `TMPDIR`, and reaches only Kitman and its declared hosts ([Network](../loops/authoring.md#network)). On a personal Runner it still runs as the owner's OS user. ADR-0088 accepted that because Kit programs "run a Kit's published bundle, not code the agent wrote".
- **A program gets Secret values.** ADR-0090 keeps every value away from an agent in `srt` or `docker`. An agent that writes the program could have it read a value with `Config`, encode it past redaction, and return it.
- **What a client uploads is trusted.** ADR-0058 says "Kitman trusts the declarations the deploying client read out", since that client deploys for a person. Here the client is the agent, which holds its Step credential and can upload any bundle beside any source.
- **Settings are keyed by Loop id.** An agent can name its Loop `build`. Input Defaults, for one, would then apply to it.
- **An Agent is checked in the build alone.** `startAgentStep` (`packages/application/src/program-run/agent-steps.ts`) resolves whatever Agent id the program sends. A program can send one its Loop does not declare.
- **Delivery decisions are in Loop code.** Shepherd asks before it merges in a gated Team. The control plane checks that a Run holds `merge_change_request`, and never reads the Team's delivery mode. `recordApproval` with no Review takes the calling Run as the reviewer, and a Child Run is another Run than the parent that opened the change.
- **What a call names is checked unevenly.** `repoBindingFor` and `changeRequestOn` take any ChangeRequest of the Workspace to pick a repository and a branch. `workspaceTask` takes a Task in the Run's own Team even where the requester may no longer read it, and runs before Input Defaults can fill in another.
- **What admission finds is checked less.** A Team's default RepoBinding need only be active in the Workspace, and `usualRepoBinding` takes the one earlier Runs used, whoever owns it. `continuationFor` finds a Task's ChangeRequest whatever Team that is in. `continueOn` and `earliestRunOn` read the Runs on a branch by repository and branch alone, so another Team's Run on a shared RepoBinding gives its id, status, summary, revision or target.
- **A Step's target is checked for its Team or its Workspace, never its Run's repository.** In `forge-effects.ts`, `hostEffectTarget` and the approval lookups check the Team. `runRepository` checks a RepoBinding a Step names against the Workspace alone.
- **How an attempt ran is not kept.** A Work Unit records its lease, and no SandboxBackend. A Runner's settings can change between attempts, so today's settings do not say how an earlier one ran.

ADR-0081 renamed the Package to the Kit, and ADR-0093 left two layers, Team and Workspace. This ADR uses those words: where the Task behind it says "the Project's layer", read the Team.

## Decision

A **[Written Loop](../../CONTEXT.md#written-loop)** is a Loop that an agent Step wrote for its own Run. The Run that made it is its **parent**.

### 1. How an agent Step hands it over

- **Writing is a capability.** A Loop whose agents may write Loops declares `write_loop`. Its agent Steps then have one more Step tool, `hand_over_loop`, which takes a directory in the Step's workspace. It goes over the Step credential, as every Step tool does.
- **The agent's sandbox builds it** with the SDK's build, the one `kitman dev` uses. The build reads the outline from the source (KIT-427), runs the Loop's checks twice, and reads out what it declares. A build that fails answers the agent with the build's own error, so the agent fixes the Loop in the same session.
- **A Written Loop is small.** The directory holds one Loop in plain TypeScript modules, at most 256 KiB in all. It imports the SDK, Effect, and its own modules. It has no other dependency. It reaches a Kit's work by calling that Kit's Loops by id.
- **It declares a Loop and nothing else.** A When Clause, Schedule, offer, Agent, skill, plugin, MCP server, or `extends` is refused.
- **Kitman builds what runs from the source.** The handover records the source and the declarations read from the agent's build, and no bundle. Before the version can start, a verification Work Unit bundles the recorded source again, and reads its outline, in a fresh sandbox with no agent, no Step credential, no Secret and no network. That bundle, stored by its digest, and that outline are the version's.
  - Nothing compares it with the agent's build, so the two need not have the same Bun, SDK version or directory layout. The bundle carries the SDK and Effect of the Runner that confirms it.
  - The Work Unit goes to a Runner that reports it can confirm and whose Kitman version is at least the one the agent built with. Any such Runner's bundle will do, and the first one stored is the version's for good.
  - Confirming only bundles and parses. Install scripts, Bun macros and a `bunfig.toml` of the source are off, and no Loop code runs. Source that does not bundle is refused with the build's error.
  - The declarations stay the agent's claim. Point 3 bounds what they can ask for, and Kitman holds the Run to them at each Step.
- **The Output names it.** `hand_over_loop` returns an id. An Output field of the SDK's `WrittenLoop` type holds it, as a `RunFile` field holds a file's. Kitman refuses an Output that names a version its Run did not make.

### 2. Where the version lives

- It is in **no layer**: a fifth `kit_versions` status beside `current`, `superseded`, `dev` and `removed`, holding its parent Run. It never resolves by id, so `kitman run start`, When Clauses, Schedules, offers, `callableLoops` and the catalog never see it.
- **Only its parent calls it**, as `call(name, { written }, input)`. The Child Run is pinned to it. Every other Run is refused, including the Runs above and below the parent.
- **One level.** A Written Loop may not declare or lend `write_loop`, so no Run below one writes another.
- It lasts as long as its parent Run, so a resume replays the same bundle, and it is deleted with that Run. A Run makes at most 10.
- **It never changes.** Each handover makes a version of its own, with its own id, source and declarations. Once confirmed, its bundle and outline are fixed too. Another handover of the same source is another version, whatever its digest.
- **Its id is a label.** Nothing Kitman keys by Loop id applies to it. It takes no Input Defaults, and one named `review` is no Review that an approval can rest on.

### 3. What it may do

The bound is the parent Run. Kitman checks the declarations at the handover and again when the Child Run is admitted. A version that asks for more is refused with what it lacks named. It is never trimmed, because a Loop that silently lost a capability fails late. Declarations are a claim, so Kitman also checks each Step against them, whatever the program sends.

| What | Bound |
| --- | --- |
| Capabilities, its own and those it lends | The parent Run's grant |
| Secrets | Those the parent's Loop declares, read from the same Owner |
| Network of its program | The hosts of the parent's Loop; `open` only where the parent's Loop is `open` |
| Agents | Ids the parent's Loop names in `agents`, resolved through the parent's own Kit version |
| Checkout | No wider than the parent's Loop's |
| Repository | The parent Run's, and none when it has none; no other source of a repository applies |
| Team and requester | The parent's |
| Intent | The parent's goal and constraints, as for every Child Run |

- **An agent Step of an unbounded Agent is refused.** At each agent Step, Kitman refuses an Agent id the version does not declare. The control plane already holds these at each Step: capabilities, Secrets and checkout come from the Run and its stored declarations, and the program's network from its Work Unit. Repository and Team it does not hold at each Step today; "What its tree may work on", below, does.
- **It holds Secret references, never values.** `Config` gives its program `secret://team/<NAME>` or `secret://workspace/<NAME>`, and its agent and command Steps hold references too, since none of them runs on `host` (point 4). The Runner's proxy swaps a value in under ADR-0090's rules, in `srt` and in `docker` (ADR-0094). Revocation reaches the program as it reaches a Step. A declared Secret that names no host is refused at the handover, since nothing could be sent it.
- **Kitman's API has a route of its own, beside the proxy.** The program's RPC is a WebSocket, which the pinned srt refuses in a terminated tunnel, and the proxy would read it. So the listener a Written Loop's program reaches the network through has one exact route in front of the proxy:
  - A `CONNECT` to the host and port of the Kitman API the Runner itself uses, compared in canonical form, is tunneled unopened to that address, even where it is the Runner's own host. The program speaks to Kitman end to end, as ADR-0059 has it. Nothing is swapped there, so a reference sent there stays a reference.
  - Every other request goes to the proxy as it does for a Step, with `refuseOpaqueTunnels` on. It is off for no host: in the pinned srt, a host exempt from termination is refused too, and turning the setting off would let any non-TLS tunnel through. An `open` network, another port of Kitman's host, and SOCKS get no unopened tunnel either.
  - In `docker`, the listener is the one on the relay's socket. The container stays on its attempt's internal network behind the relay, `open` or not.
  - In `srt`, Kitman's listener is both `httpProxyPort` and `socksProxyPort`, so srt starts none of its own. It speaks no SOCKS. srt gives an external proxy no credential, so the listener asks for one that only the attempt's program holds.
- **It approves nothing itself.** A Written Loop is written by the agent whose work it may carry, so it is no independent reviewer. Kitman refuses an approval whose reviewer would be its own Run, as it would be where the request names no Review. One that rests on a Review by the deployed `review` Loop, or carries an approval, stands or falls as any such approval does.
- **A deployed Loop it calls keeps its own code.** A `call` gives that Loop its own Secrets, network and Agents, because people deployed them, and at most the capabilities the Written Loop was granted. Every call it makes takes the path of a call by id: Kitman checks the Input against the called Loop's schema, and refuses a Loop that needs a capability it lacks. The Written Loop chooses that Input and reads the Output, so the called Run is bounded by what follows.

#### What its tree may work on

A Written Loop's **tree** is its own Run and every Run below it, whichever Loop starts each. Admission of the Written Loop's Run sets the tree's **scope**, which every Run of the tree carries unchanged:

| Scope | What is in it |
| --- | --- |
| Team | The parent's Team, or no Team when it has none. Every Run of the tree is in it |
| Requester | The parent's, who must still be a member of the Workspace |
| Repositories, where the parent has one | That one alone, for every Run of the tree |
| Repositories, where the parent has none | None for the Written Loop's own Run. For a Run below it, the active RepoBindings that the scope's Team or the Workspace owns; those the Workspace owns when there is no Team |

Kitman uses a record for a Run of the tree only when the record is **in scope** as it reads it:

| Record | In scope when |
| --- | --- |
| Task | It is in the scope's Team, and the requester may read that Team. With no Team, no Task is |
| ChangeRequest | It is in the scope's Team, or in no Team when there is none; the requester may read that Team; and it is on a repository in the scope |
| Run, whose branch, revision, target, status, summary, failure, Transcript, artifacts or Review is used | The same three, of the Run |
| RepoBinding | It is one of the scope's repositories |
| Project or Milestone | The requester may read it |

"May read" is the requester's own access (`readableTeam`, `readableProject`). That the Run is in the Team does not stand in for it, as it does in `workspaceTask` today, so a requester who leaves a private Team ends what the tree can reach there. One check, made from the scope, serves every place below.

**What the tree creates is in scope too.** A record a Step of the tree creates, such as a Task, a proposal, a note, a ChangeRequest, or a release or deploy record, goes in the scope's Team and on a repository in the scope. A Step that would put one anywhere else is refused, not moved. So in a tree in no Team, where nothing is in a Team:

- plan and alert Tasks are refused, since `planHome` would choose a Team for them, and an alert reprioritises no Task it finds;
- a proposal that a Team must hold, including one that names a Team, is refused;
- where the parent's repository is one a Team owns, opening a ChangeRequest and recording a release or a deploy are refused, since each would be in that Team. The tree may read and change the code, and its parent or a Run of that Team lands it. A repository the Workspace owns delivers as usual, with its ChangeRequests in no Team.

The check is made at three times:

1. **On the Input a Run is admitted with.** Kitman checks each reference it reads from the Input: the Task, by id or key, the ChangeRequest, the RepoBinding, the epic's Task, the Project and the Milestone. It does so after Input Defaults are applied, and before any Team, repository, target, branch or epic is taken from one, whatever the called Loop's checkout. The Task a Child Run takes from its parent is checked the same way. A Default that names a record out of scope is refused as a value the caller gave is.
2. **On what admission finds by itself.**
   - A RepoBinding is checked whichever source gave it. The parent's comes first where it has one, so no other source is read. Where the parent has none, the Written Loop's own Run reads no source and has no repository, whatever its Task, ChangeRequest or Team names. For a Run below it, one out of scope that the ChangeRequest, the Task or the Team's default gives refuses the Run, since the next source would be another repository than people set. `usualRepoBinding` only suggests one, so it looks among those in scope, and with none there the Run has no repository, as today.
   - A ChangeRequest a Run would continue (`continuationFor`, as Land epic does), replace, or read its target from is checked. One out of scope refuses the Run: passing it over would open a second one from the same branch.
   - The last and the first Run on a branch (`continueOn`, `workBranchOf`) are checked, in the query. One out of scope gives nothing: no id, status, summary, revision or target.
   - The Tasks above the Run's Task, which give its epic, and its Project and Milestone, which give target branches, are checked. One out of scope gives nothing.
   - A branch another Run works is still refused, whatever Team that Run is in, since a branch has one writer. The refusal names no Run out of scope. So is a second Run on a Task (`refuseSecondRun`), which names the Run it found only when that Run is in scope.
   - The Run that opened a ChangeRequest in scope stays in that ChangeRequest's own marker. Kitman takes it for the tree, and the scope record names it, only when that Run is in scope.
3. **On each Step's target, as the Step runs**, before anything is written, on the forge or in Kitman:
   - Each lookup of a ChangeRequest checks it: `hostEffectTarget`, which serves comments, merge, pipeline status and report, review threads and a ChangeRequest's rerun; `recordApproval`, with its Review, carried and reused forms; `inheritApproval`, `inheritOnMerge` for the merged one and each open one, `carryRebased` and `recordMerged`; the one a Run supersedes; and `closeChangeRequest`, which names a number, so it takes only a number Kitman records there. An approval that one of these reads from another ChangeRequest counts only when that one is in scope too.
   - The open ChangeRequest that `branchChangeRequestTarget` finds between two branches is checked. One out of scope still answers `elsewhere`, and names no Team.
   - Each choice of a RepoBinding checks it, named or the Run's own: `branchTarget`, `branchChangeRequestTarget`, `integrationTarget`, `changeRequestTarget` with an integration, `repositoryTarget`, verification, deploys, and the repository of a plan's ticket.
   - The Run's own Task is checked again where a Step writes to it or takes a Team from it: `write_back`, `note`, recording a ChangeRequest, plan and alert Tasks. So is each Task that recording a ChangeRequest links through a Child Run's ChangeRequest (`carriedTasks`): one out of scope is not linked. So are a Project and a Task a Step names, as `callableLoops` does.
   - `propose` takes only the scope's Team. A Task it matches by key, to note or cite, is matched only in scope (`openFindings`, `postRunNote`), and one out of scope matches nothing.
   - What a Step reads of other Runs and Tasks is filtered to the scope: `read_transcripts` checks the Team or Project it names and returns only Runs in scope, with their status, failure and Transcript; `read_project` returns only the Project's Tasks and Runs in scope; an agent Step's brief takes `taskArtifacts` only of earlier Runs in scope.
   - A wait (`awaitEvent`, `waitFor`, `first`) is bounded by the Event that settles it, not only by its filter, since a filter may name no id. It holds for the wait's own Event and each of its `or`, filtered or not, both where a wait settles on an Event already received (`settledBefore`, `closedBefore`) and where a new Event wakes it, including a ChangeRequest's close. An Event counts for a wait of the tree only when each ChangeRequest, Task, Run and RepoBinding its payload names is in scope, and one that names none counts only when its Team is the scope's, or, with no Team, it has none. One that does not count leaves the wait open, and the program never reads its payload. So a `change_request.merged` with no filter, or filtered by branch or head, settles on no other repository's or Team's ChangeRequest, and in a Team's tree on no Team-less one. A filter or `or` that names a record out of scope is refused when the wait is made.
   - A Written Loop whose parent has no repository thus has every forge Step refused, with or without a RepoBinding named.

What is named and out of scope is refused as one that does not exist is. A branch has no Team: its repository bounds it, and only a record it leads to is checked. Reading a repository as a whole, as a checkout or a list of open ChangeRequests by author does, takes the repository check alone. What Kitman does itself after a Step, such as moving the Tasks a merged ChangeRequest delivers, is as for any merge.

Kitman keeps a **scope record** on each Run of the tree:

- At admission, the scope; each reference it checked, with its kind and id, the Input field or lookup it came from and whether that was the caller's value, an Input Default, the parent's or found; the Team or Owner it had then; and that the requester could read it.
- At admission, the selection that followed: repository, branch, start revision, target, and the ChangeRequest and earlier Run it continues, with the checked record each came from. A Run left out because it is out of scope is not named.
- At each Step that resolved a target, the Step, the target, and the same facts of it.

### 4. Where its program runs

- **Always in `srt`, `docker` or `vm`, on every Runner.** On a shared Runner that is the sandbox a program has today. Amended 2026-12-29: on a shared Runner set to `vm` it is an Environment of the program's own, made and deleted as for any Loop program ([ADR-0125](0125-run-every-run-in-a-microvm-of-its-own.md)). Everything out goes through Egress, which passes the program's connection to Kitman on unopened, so point 3's route beside the proxy is not needed there. On a personal Runner the same sandbox is used for a Written Loop, with the home directory unreadable. An `open` network needs `docker`, as it does today; `srt` and `vm` refuse it by name.
- **Nothing on `host` from its parent down.** A Run granted `write_loop`, and every Run below it, has no Work Unit on a Runner set to `host`: no program, agent Step, command or check. Three reasons:
  - A `host` agent or command Step gets Secret values. An agent kept from a Secret could write a Loop whose Step on `host` returns it encoded.
  - A `host` agent has its owner's stored login, which the API reads as that person (ADR-0088), so it could answer point 5's Question.
  - The owner of a `host` Runner chose it for agents and checks, and was never asked about this.

  The Run says which Runners cannot take its work and why.
- **No deploy script from its parent down.** A runDeploy runs the repository's `.kitman/deploy` on the host, with the Runner's whole environment, on any personal Runner whatever its sandbox (`deployTag`). The script is read from the base branch head, which the tree can change by a merge or a `branch` Input, so it is code the agent could have written, run as the owner, for the three reasons above. For a Run granted `write_loop`, and every Run below it, Kitman never tells a Runner it `runsScript`. A deploy that finds no script settles as today. One that finds a script fails its Step with "A Run that may write Loops runs no deploy script", and the deploy is made from a Run outside the tree. Recording a deploy (`recordDeploy`) and a release run in Kitman, with no process, and only point 3's scope bounds them.
- **Only a Runner that reports the `written_loops` capability is offered that work.** A Runner reports it once it runs a Written Loop's program in a sandbox and swaps that program's references. It checks its own sandbox setting again as it starts each Work Unit. An older Runner would do neither.
- **Each process's launch is recorded.** For every Work Unit attempt of a Run granted `write_loop`, and of every Run below it, Kitman keeps a launch record before any process of the attempt starts, for a program, agent Step, command, check and verification alike:
  - It holds the Work Unit, the attempt, the RunnerReplica, its Kitman version, and the SandboxBackend the process starts in. For a program it adds the bundle's digest and the hosts it may reach.
  - For a Written Loop's program and its Steps it also holds, for each Secret, the name, the Owner, the version delivered, and that the process got a reference. It never holds a value.
  - The Runner sends it over the lease when it has chosen the sandbox and built the environment, before the process starts, and starts the process from just that, once Kitman says it is stored. Kitman refuses a record of a value for a Written Loop, and of `host` for anything but the program of a deployed Loop or dev version, which runs where it did.
  - **What a process produced** is a journal entry, a Step request, an Output, a commit, a check's result, or evidence the process gave. From an attempt with no record Kitman takes none of it.
  - **Some attempts run no process.** The Runner's own work runs none: a base sync that pushes cleanly and needs no agent, `resolveRevisions`, `readVersions`, a deploy that finds no script, and a verification whose checks all have known results. The Runner reports that the attempt ran no process, and Kitman takes its result: what the Runner's git and Kitman's records gave, and nothing of the repository's code.
  - **A failure settles from any state.** A failure the Runner reports in setup (no sandbox, a failed checkout, Kit setup or preflight), one the API makes at claim (a brief or Secrets that fail), a Step or check failed so it is not offered again (`failedWhenUnrun`), and the crash limit that finishes a Run all settle the attempt as failed. Kitman takes the failure and its reason, and nothing a process produced unless the attempt has a record.
  - A record says what was prepared, and is no proof of a start. The Runner then reports that the process started, or that it did not and why. It says "did not start" only when no process was spawned. `program-process.ts` today reports any error after its spawn as "it did not start" too, since one catch wraps the spawn and the wait, so KIT-502 splits that catch at the spawn. The Runner sends either report over the lease. Kitman keeps that report beside the record, and with it the first thing it took from the attempt. From these an attempt has one **launch state**:

    | State | What Kitman has | What it means |
    | --- | --- | --- |
    | Preparing | No record and no report, under a live lease | Setup is not done. Kitman takes nothing from it yet but a failure |
    | No process | No record, and the Runner's report that the attempt ran none | Only the Runner's own work ran. Kitman took its result, and nothing a process produced |
    | Not launched | No record, no such report, and the attempt ended: its lease was lost or it failed before a process | No process ran as far as Kitman knows. Kitman took at most a failure |
    | Prepared | A record and no report, under a live lease | It may be starting |
    | Did not start | A record, and the Runner's report that it did not start | No process ran. After that report Kitman takes a failure and nothing a process produced |
    | Launched | A record, and the Runner's report of a start or anything a process produced that Kitman took | It ran as the record says |
    | Launch unconfirmed | A record, neither report, nothing a process produced taken, and the lease has ended | It may have run, as the record says, and Kitman took at most a failure from it |

  - What Kitman takes settles a missing report: an attempt from which Kitman took what a process produced is launched. A "did not start" or a "no process" for such an attempt is refused, and so is anything a process produced after a "no process".
  - A record is never changed. A retry or resume, which may be in another sandbox, adds its own, with its own state. It lasts as long as the parent Run.
  - It is the Runner's word, as a check's result is. It shows which launch Kitman's Runner made. It is no proof against an owner who altered their Runner.
- **On any eligible Runner.** A Written Loop is not kept to the requester's personal Runner, as a dev version is. What keeps a dev version there is that nothing else contains it.
- Other programs run where they did. A deployed Loop and a dev version on a personal Runner stay on the host.

### 5. What a person sees and approves

- **The source is a record of the Run.** Kitman keeps the module files with the version, scanned for credentials as Outputs are, and shows them on the Run page, in `kitman run show`, and through the API, SDK, and MCP. It is data, so it is not a Run File. Reading the source, or the outline, whose branch labels are the source's own text, takes what reading the Run's Transcript takes: seeing the Run, and ForgeContentAccess to its repository when it has one.
- **The outline comes before the start.** Once the version is confirmed, the parent's Run page draws its outline at the `call`, where an uncalled Loop picked at run time is one node. Beside it stand the limits of point 3, as the parent has them and as the version asks for them.
- **What ran is shown after.** The Run page, `kitman run show`, the API, SDK and MCP list each attempt's launch state and record (point 4), each Run's scope record (point 3), and the start's approval record. Reading them takes what the limits take: seeing the Run. They hold ids, names, versions and verdicts, and none of the source. A record that a scope record names is named only to a reader who may read it.
- **A gated Team is asked first, and so is a Run in no Team.** Before a version's first Child Run, Kitman asks "Run the Loop this Run's agent wrote?" and links the outline, the source, and the limits. The Question itself holds none of the source.
  - **A yes is for one version record.** The approval record names the version's id, and with it the source, the confirmed bundle's digest, the outline, and the limits it asks for: what the Question showed. It also keeps who answered, that they were signed in as themselves, and that they could read the source then. Only another `call` of that same version reuses it. Another handover asks again, even of the same source or with the same digest, since its declarations may differ. Admission refuses a version whose record is not the one approved.
  - "Don't run it" fails the Step with the person's reason, and the parent's code decides what is next.
  - **Yes covers what the version may do.** Where the version, or a Loop it lends to, may approve, merge, deploy or release, the Question says so in those words: "It can merge and release without asking again." Where it may deploy, it adds: "It records deploys, and runs no deploy script." No later approval, merge or release asks on account of the Written Loop. A deployed Loop it calls still asks what its own code asks.
  - **Only a person answers.** The Question has no time-out and no default, and Kitman puts it, so neither Loop can leave it out or answer it. Kitman takes an answer only from a person signed in as themselves. It refuses an agent and a tool acting for a person, as it does for an approval ([DeliveryReadiness](../../CONTEXT.md#deliveryreadiness)). Point 4 keeps the agents of its parent, and of every Run below that, from such a login.
  - **Saying yes takes reading the source.** Who may answer is unchanged: the eligible members, and the Workspace's admins. Of these, one who may not read the source can answer "Don't run it" and nothing else. When none of them may read it, the Run says so and waits.
- **A full-auto Team is not asked**, whether or not a person attends the Run. Kitman keeps an approval record of the same version that says full auto took it. It serves a later call only while the Team is in full auto.
- **A person's answer outranks the mode.** At each `call`, admission takes the first of these that holds, in one transaction that locks the version and the Team's delivery settings, and the Child Run keeps which it took:

  | | What Kitman has for this version | What the call does |
  | --- | --- | --- |
  | 1 | A person's "Don't run it" | Fails, unasked, with that reason, in every mode and for good. Another handover is another version |
  | 2 | A person's yes | Starts on that record, in every mode |
  | 3 | An open start Question | Waits on that Question, in every mode |
  | 4 | None of these, and the parent's Team is in full auto | Starts on a full-auto record, made now or earlier, and asks nobody |
  | 5 | None of these, and any other parent: in a gated Team, in a Team with no delivery settings, which is gated, or in no Team, which has no delivery mode and so is never full auto | Puts the Question |

  - A version has at most one start Question, however many calls wait on it, and its answer is for good.
  - **Changing the mode answers nothing.** A Question put while the Team was gated stays open when the Team goes to full auto, and only a person ends it: yes starts the version on their record, and "Don't run it" stands. Who switched the mode was not shown this version. A version with no Question yet takes row 4 from then on.
  - A full-auto record is no answer: once the Team is gated, the next call takes row 5. A Child Run admitted under full auto goes on.
  - Stopping the parent Run closes an open Question with no record, and nothing starts the version after that.

  ADR-0069 wants a gate that is on by default to name the human who asked for it. Gated is a Team's default, and the person answering for KIT-430 chose this gate on November 24, 2026: asked once at the start, with a yes that covers merges and releases. Asked again for a Run in no Team, they chose that it is asked the same way. The gate follows the Team's delivery mode and adds no setting.

### 6. What stays out

The orchestrating Loop that manages a Project is later work built on this. So are the prompts and skills that make a model write good Loops, and turning a Written Loop into one a Team keeps.

## The trust rule

**A Written Loop does nothing its parent Run could not do.** On its Run page, a person can check that: it was made by a Step of the parent, and the parent started it; Kitman built the bundle the Run is pinned to from the source shown; every capability it has or lends is in the parent's grant; every Secret it names is declared by the parent's Loop, and each launch record of its program and Steps lists references only; every host its program may reach is one the parent's Loop may reach; every Agent its Steps ran is one the parent's Loop names; its checkout is no wider than the parent's Loop's; it is the reviewer of no approval; every Loop it called is a deployed one, called with at most its capabilities and an Input that Loop's schema takes; it and every Run below it have the parent's Team and requester, or no Team where the parent has none; its repository, and that of every Run below it, is the parent's, or, where the parent has none, it has none and each below has none or one that Team or the Workspace owns; every Task, ChangeRequest, Run and RepoBinding that the scope records of it and of those Runs name, whether given, taken from an Input Default or found, and at admission or as a Step's target, was in that Team and among those repositories, and the requester could read it, when Kitman used it; every record it, its parent or a Run below it created is in that Team and on those repositories; every attempt of them that Kitman took anything a process produced from has a launch record, and every launch record of its program, and of the agent Steps, commands and checks of it, its parent and every Run below it, names `srt` or `docker`; an attempt with no record is preparing, ran no process, or was not launched, and Kitman took from it at most the Runner's own work or a failure; each attempt with a record is prepared, launched, did not start or is unconfirmed; no deploy script ran for any of them; and it started on a person's yes to that very version, from someone signed in as themselves who could read the source, with the limits shown and told if it may approve, merge, deploy or release, or on a record that full auto took it while the Team was in full auto, with no person's no and no open Question for that version then. Launch records and reports of a start are what Kitman's Runner sent. A Run for which any of this is false is a defect in Kitman.

## What this keeps and amends

- **ADR-0058 keeps** nearly all of itself:
  - a Loop is a TypeScript module built into one self-contained bundle, stored by digest;
  - the API and worker never run its code;
  - a Loop that a Team or Workspace keeps comes from a deployed or installed Kit, reviewed in its merge request;
  - deploying is activating, and Runs keep the bundle they were admitted with;
  - dev versions are as they were: a version in no layer that its author alone runs, on their personal Runner. A Written Loop is a second kind of version that no layer has.
- **ADR-0058 is amended** in these statements:
  - "Loops and Agents exist only in Packages": a Written Loop exists in its parent Run. Agents still exist only in Kits.
  - "Packages are built where they are deployed from, never on a Runner": an agent Step builds a Written Loop in its sandbox, which is on a Runner, and a Runner's sandbox bundles it again to confirm it. Kits are still not built there. Its "Not doing: building Packages on Runners or in Kitman", and ADR-0081's "Not doing", stand for Kits alone. The Runner glossary entry's "It never builds Kits" stays true, since a Written Loop is no Kit.
  - "Kitman trusts the declarations the deploying client read out": for a Written Loop, Kitman trusts none of them and takes no bundle from the agent. It builds the bundle and reads the outline from the source, bounds the declarations by the parent, and holds the Run to them.
  - The consequence "Runners spend no capacity on builds": a Written Loop's handover and confirming Work Unit spend some. Deploying still needs no Runner.
- **ADR-0059 keeps** the self-contained bundle, one process for each orchestration Work Unit, the lease-scoped credential, supervision by the RunnerReplica, and the versioned protocol. Its "Not doing: proxying the program's RPC through the Runner process" stands too: the RPC takes the unopened route beside the proxy (point 3), so the Runner's process carries its bytes and reads none of them, the program's credential included.
- **ADR-0059 is amended** in where Secrets are. It has the RunnerReplica pass the program "the Secrets the Loop declares", and "a Run's Secrets live only in its own process". A Written Loop's program is passed references. The values are in the Runner's registry and proxy, and never in the program's process. For a deployed or dev program both statements stand.
- **ADR-0059 is amended** in "The program process is not sandboxed" and the matching "Not doing: running Loop programs inside `srt` or `docker`". Three rules replace them:
  - on a shared Runner, every program runs in the Runner's SandboxBackend (built in `44dfec080`, recorded here);
  - on a personal Runner, a deployed or dev program runs on the host, and a Written Loop's runs in `srt` or `docker`;
  - "A Loop may reach any network and use any Secret it declares" holds for a Loop that people deployed. A shared Runner enforces the declared hosts, and a Written Loop is bound by its parent.
- **ADR-0059 is amended** in what comes before a program starts. "For each orchestration Work Unit, the RunnerReplica starts the bundle": for a Run granted `write_loop`, and every Run below it, the Runner first has its launch record stored, and "the control plane refuses any call outside the lease" also refuses one from an attempt with no record. A Written Loop's bundle is one Kitman built of its source, not one a Kit deployed.
- **ADR-0061 is amended** where a program's process gets Secret values: a Written Loop's gets references.
- **ADR-0088 is amended** in its "Not doing: running a personal Runner's Kit programs in srt". That still holds for Kit programs, for the reason it gives. A Written Loop is code the agent wrote.
- **ADR-0090 is amended** in two statements. "The program's `Config` is unaffected" holds for a deployed or dev program: a Written Loop's `Config` gives references under the same host rules, and a Secret with no host is refused to it. And a tunnel the filter cannot see into is open to a Written Loop's program on one route, to Kitman's API, beside the proxy. `refuseOpaqueTunnels` stays on in the proxy, and Kitman's listener stands in for srt's HTTP and SOCKS listeners there. Its rules for Steps stand.
- **ADR-0094 is amended** the same way: its proxy also serves a Written Loop's program, with that one route beside it, even where Kitman's API is on the Runner's host. Its rules for Steps stand.
- **ADR-0102 keeps** the outline read from source with nothing run, the two words, and code as the only language.
- **ADR-0102 is amended** in point 2 for Written Loops. It puts a Loop's defined Steps in its author's Kit. A Written Loop is no Kit, so its defined Steps are in its handed-over modules. It imports no Kit's Steps, and reaches a Kit's work by calling that Kit's Loops.
- **ADR-0102 is amended** in point 6. "A Loop that a model writes is run the way any Loop is" stands for what runs it: the same program host, journal and Steps. Its sandbox, Secrets, Runners and bounds are those of points 2 to 4. And "a part decided at run time shows as one node, which fills in when the Run reaches it" has an exception: the parent's page draws a Written Loop's outline at its `call` once the version is confirmed, before the Run reaches it.

## Considered and rejected

- **Only step by step.** It is simpler, and safe because every Loop called is deployed. It stays, and is right when each move depends on the last. But each turn costs an agent session, and nobody sees the plan ahead.
- **A data format for workflows that a model fills in.** ADR-0102 rejects a second language beside TypeScript. Each new need would change a schema, an interpreter and a wire format.
- **Deploying the Loop as a Kit to the Team's layer.** A merge request reviews it, which is right for a Loop a Team keeps. For a Loop made for one Run it is too slow. It would also outlive its use, and start other Runs meanwhile.
- **A dev version made by the Run.** A dev version is trusted because its author runs it on their own machine. An agent is not that author, and the version could be started outside its Run.
- **Handing over source alone, and building it only in Kitman or on a Runner.** The agent would learn of a build error after its Step, in a new session, and ADR-0058 keeps builds out of Kitman. The agent builds for its own feedback, and Kitman builds what runs.
- **Trusting the agent's build.** It needs no second Work Unit. But a person would read and approve source that nothing ties to the program.
- **Running the agent's bundle once a second build gives its digest.** It ties the two, but only where both builds have the same Bun, SDK, Effect and layout. Runners differ in these, so sound source would be refused after the agent's Step ended.
- **Running the Loop in the agent's own sandbox.** A Run outlives its Step and moves between Runners, and that sandbox holds the Step's credential.
- **Secret values, with redaction to catch them.** Redaction finds a value as written, not one the program encoded.
- **Keeping only Steps that name Secrets off `host`.** A `host` agent Step that names none still gets its Kits' MCP Secrets and its owner's login.
- **Exempting Kitman's host in the proxy.** The pinned srt refuses an exempt host while it refuses opaque tunnels, and turning that refusal off opens every other one.
- **Terminating the program's connection to Kitman.** The Runner would read its RPC, and the pinned srt refuses the WebSocket.
- **Any npm dependency.** It would let code nobody read into the program, and make the confirming build depend on the registry's answer. Reopen when Written Loops repeatedly need one.
- **Reusing a yes for the same bundle digest.** The declarations are handed over beside the source, so one digest can come with other limits.
- **Showing how an attempt ran from the Runner's settings.** They change between attempts.
- **Checking scope at admission alone.** A Step names targets of its own, and a Task, a ChangeRequest or a membership can move while a Run waits.
- **Letting Runs below a called Loop pick repositories as that Loop was deployed to.** The Written Loop chose the Input that steers the pick, and no record could tell a person where the tree may write.
- **Having full auto answer an open start Question, or lift a person's no.** The mode says how a Team delivers. An answer is about one program someone read.
- **Taking a launch record as proof of a launch, or a missing one as a breach.** A lease lost in setup leaves none, and a failed spawn leaves one.
- **Requiring a launch record of every attempt Kitman takes a result from.** A clean base sync, a resolve and a failed checkout run no process, and would never settle.
- **Running a deploy script in a sandbox.** A deploy script needs the logins and networks its owner deploys with, which is what a sandbox takes away.
- **Refusing Written Loops in a Run with no Team, or starting them unasked there.** The first takes them from Workspace Loops. The second starts an unread program that nobody chose full auto for.
- **Asking in every Team, or in none.** Asking always stops the unattended work a full-auto Team chose. Never asking lets a program nobody read start in a Team that has people decide.
- **Asking again at each approval, merge and release, or refusing them in a gated Team.** The first adds a second delivery gate beside the Loops' own, so Shepherd's merge would be asked about twice. The second leaves a person to land everything. A person who says yes has the source and is told that it may merge.
- **Letting a Written Loop only lend `approve_change_request`.** A Run's grant holds what its Loop lends, so the control plane cannot tell the two apart. Who an approval's reviewer is, it can.

## Consequences

- A model gets a Loop's full expression, and a person can see the plan before it runs.
- A Written Loop costs a handover, a confirming Work Unit and, in a gated Team, an answer. Work of one or two moves is cheaper step by step.
- An orchestrating Loop declares in `capabilities`, `lends`, `secrets`, `network`, `agents` and `checkout` all that the Loops it has written may use. That is what its own reviewers read.
- A Run that may write Loops, and all it calls, runs no repository deploy script, so a Release Loop called from the tree on a repository with one fails its deploy, and a Run outside the tree makes it.
- A Run in no Team on a repository a Team owns can write Loops that change code, and lands nothing from them; a Run of that Team lands it. Such a tree also makes no plan or alert Tasks.
- A Run that may write Loops, and all it calls, cannot use a Runner set to `host`. Codex on a personal Runner needs `docker` there, since it does not run in `srt`.
- In a gated Team, one yes can cover merges and releases. A parent that should not give that away declares neither capability.
- A Written Loop's work stays in one Team, and in one repository where its parent has one. A Loop that delivers Tasks of several Teams calls each from its own, reviewed code. One that plans over several repositories does too, or has no repository itself. A ChangeRequest in no Team cannot be named below a Team's Written Loop.
- A shared RepoBinding that another Team owns is usable below a Written Loop only as the parent's own repository.
- A requester who loses access to the Team stops the tree at its next Run or target.
- Every place that resolves a record for a Run takes the scope check, so a new one has to as well; KIT-508's tests hold the list.
- Every attempt of a Run that may write Loops, or of one below it, stores, once it is ready to launch a process, a launch record and its Runner's report, kept as long as the parent Run. One that runs no process stores that report instead.
- A Written Loop of a Run in no Team that nobody attends waits for its answer.
- A Written Loop that changes code needs a parent with a `write` checkout. Under a parent with none, it calls a deployed Loop such as Build.
- The program sandbox becomes a path personal Runners run too, so it is tested there.
- Kitman stores the source of a Loop for the first time since ADR-0058, for as long as its parent Run.
- A program that fits none of this still has its route: a merge request and a deploy.

## Follow-up Tasks

In build order. Nothing an agent wrote can start until the last one lands, when every bound is in place.

The points above decide; where a Task's text says less or differs, this list does.

1. **KIT-502: Run a Written Loop's program in srt or docker on every Runner, never on host.** Decision point 4. A personal Runner runs a Written Loop's program in `srt` or `docker`, with the home directory unreadable. No Work Unit of a Run granted `write_loop`, or of a Run below it, goes to a Runner set to `host`, and the Runner checks its setting again. Kitman offers this work only to Runners that report `written_loops`, and no Runner reports it yet. The Runner sends each attempt's launch record before the process starts, with its SandboxBackend, and for a program its digest and hosts. Kitman stores it unchanged, refuses `host` as point 4 says, and takes no work from an attempt without one. The Runner then reports that the process started or did not, splitting `program-process.ts`'s one catch at the spawn, and Kitman derives the launch state. An attempt that runs no process reports so and settles with the Runner's own result, and a failure settles an attempt from any state. Kitman never tells a Runner it `runsScript` for a Run of the tree, and a deploy that finds a script fails its Step. Tests cover a lease lost in setup, a spawn that fails after the record, an error after a spawn, a lost report on an attempt that did work, and a lease that ends with neither report; a clean base sync, a resolve, a versions read, a deploy with no script and a verification of known checks, each settling with no process; a missing sandbox, a failed checkout, Kit setup or preflight, a brief or Secrets failing at claim, `failedWhenUnrun` and the crash limit, each settling as failed; a process's result after "no process", refused; and a deploy that finds a script on a personal Runner set to `srt` and to `docker`, failed without running it, for the parent, its Written Loop and a Run below.
2. **KIT-503: Give a Written Loop's program Secret references, and swap them in the Runner's proxy.** After KIT-502. Decision point 3. `Config` gives the program `secret://` references, and Kitman never sends it a value. The exact route to Kitman's API stands beside the proxy, in `srt` and `docker`. The launch record lists each Secret's name, Owner, version and that it is a reference, and Kitman refuses one that says otherwise. Tests on both backends, with declared hosts and, in `docker`, `open`, show that the program's RPC gets through, and that these are refused: a `CONNECT` to a host outside the network, an unopened tunnel to any other host, to another port of Kitman's host or to another name for it, a non-TLS tunnel to anything but the exact route (a plain-HTTP Kitman API on that route still gets through), an Upgrade in a terminated tunnel, SOCKS, and a request without the listener's credential in `srt`. Runners report `written_loops` from here on, since both halves are then in place.
3. **KIT-504: Store a Written Loop's version in no layer, with its source, tied to its Run.** Decision point 2 and the bounds of point 3 on the declarations, as a store that starts nothing. Each handover is an immutable version of its own, whatever its digest. A declared Secret with no host is refused here too.
4. **KIT-505: An agent Step hands over a Loop it wrote, with `hand_over_loop`.** After KIT-504. Decision point 1. The `write_loop` capability, the Step tool, the build in the agent's sandbox, and the SDK's `WrittenLoop` Output type. The tool sends the source and declarations, and no bundle.
5. **KIT-506: Confirm that a Written Loop's source builds the bundle that will run.** After KIT-505. Decision point 1. A verification Work Unit bundles the recorded source and reads its outline, running none of its code, and its bundle is the version's. It compares no digests.
6. **KIT-507: Show a Written Loop's source, outline and limits on its Run before it starts.** After KIT-506, and after KIT-503 for the launch records and their Secret fields, which KIT-502 and KIT-503 produce. Decision point 5, on the Run page, in `kitman run show`, and through the API, SDK, and MCP, under the Transcript's rule for who may read. The limits say whether it may approve, merge, deploy or release. It also shows, for the parent and every Run below it, the launch state of every attempt, with its record where it has one: an attempt that is preparing, ran no process, never launched or is prepared reads as that, and not as a breach, and a failure reads as one in any state. An attempt with no record from which Kitman took anything a process produced reads as a defect.
7. **KIT-508: A Run calls the Loop its agent wrote, and a gated Team is asked first.** After KIT-503 and KIT-507. Decision points 2 to 5:
   - Admission checks every bound again, the repository included.
   - Each agent Step is refused an Agent the version does not declare.
   - An approval whose reviewer would be the Written Loop's Run is refused.
   - Its calls take the by-id path.
   - Admission sets the tree's scope, and one check made from it holds at all three times of point 3: the Input after its defaults, what admission finds, and each Step's target.
   - Admission tests cover a named, a defaulted, a keyed and an inherited Task; a ChangeRequest named, and one found by Land epic after its Task moved Team; the last and the first Run on a branch being another Team's on a shared RepoBinding; a Team's default RepoBinding and one suggested by earlier Runs that another Team owns; an epic in another Team; and a requester who lost access to a private Team, with the parent still running. Each is run with a parent in a Team, in no Team, and with no repository. With a parent in no Team they also cover a Task, ChangeRequest or Team default that names a repository for the Written Loop's own Run, which takes none.
   - Step tests cover every store function point 3 names, with a same-Team ChangeRequest on another repository, a RepoBinding named that is another Team's or not the parent's, a forge number of another Team's ChangeRequest, an approval of one, an open one of another Team between two branches, and a Written Loop with no repository. They cover each place of point 3 added for reading and writing: `propose` naming another Team, a key matching another Team's Task, `read_transcripts` and `read_project` returning only Runs and Tasks in scope, `note`, `carriedTasks` through a Child Run's ChangeRequest, waits by `awaitEvent`, `waitFor` and `first` on another repository's, another Team's and, in a Team's tree, a Team-less ChangeRequest, each with no filter, a filter by branch or head, a filter naming its id, and as an `or` alternative, both already received and arriving later, and an Event naming no record of another Team, `taskArtifacts` of an out-of-scope Run, and `refuseSecondRun` naming no Run out of scope. With a parent in no Team they cover plan and alert Tasks refused, and, on a repository a Team owns, opening a ChangeRequest and recording a release or deploy refused, while a Workspace-owned repository delivers. They cover its own Run and Runs two levels below it. One test lists the functions that resolve a target and fails for one added without the check.
   - The scope record is kept and shown as point 3 says, at admission and for each Step's target.
   - In a gated Team, and in a Run with no Team, Kitman puts the Question and says what the yes covers. In a full-auto Team it records that full auto took it.
   - It takes either answer only from a person signed in as themselves who may answer the Question. It takes a yes only from one of them who may read the source; one who may not can answer "Don't run it" alone.
   - The approval record names the version, its source, bundle, outline and limits. Only a call of that version reuses it. Another handover of the same source with other declarations asks again. The record is shown on the Run.
   - Admission follows the order of point 5's table. Tests cover a no followed by full auto, a Question open as the Team goes to full auto and as it goes back, a second call while one is open, a yes used in either mode, and a full-auto record once the Team is gated.

## Not doing

- The orchestrating Loop, and prompts or skills for writing Loops.
- Written Loops that write Loops.
- Starting a Written Loop from anything but its parent Run, or keeping one past it.
- Written Agents, skills, Kits, When Clauses or Schedules.
- npm or git dependencies in a Written Loop, or importing a Kit's Steps into one.
- Running deployed and dev programs in a sandbox on personal Runners.
- A setting for the gate apart from the Team's delivery mode.
- Enforcing a gated Team's merges and releases in the control plane, for any Loop.
