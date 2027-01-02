# Context Glossary

Shared platform vocabulary and domain contracts. Use [CONTEXT-MAP.md](CONTEXT-MAP.md#domain-lookup) to select relevant entries; consult implementation and tests to establish delivery status.

Kitman manages and orchestrates agent-driven work. Teams keep their Tasks in Kitman, with their own workflows and Triage ([ADR-0053](docs/adr/0053-manage-tasks-in-teams-with-triage.md)), and Loops are Effect programs that Runners execute ([ADR-0050](docs/adr/0050-run-loops-as-effect-programs-on-runners.md)).

## Workspace

A solo or team container for Kitman Teams, Missions, Visions, Kits, Tasks, sessions, ContextPacks, Proposals, Decisions, integrations, and durable memory. The Workspace owns any work context that no Team owns.

Nobody creates their first Workspace by hand: on a person's first sign-in Kitman accepts every pending invitation for their verified email, and only when there is none creates a personal Workspace named after them ([ADR-0065](docs/adr/0065-onboard-in-the-web-and-pair-machines-with-one-command.md)).

Only an owner deletes a Workspace, after typing its name. Deleting it erases its rows and Runners but keeps its audit trail and the lifecycle record of the deletion ([ADR-0107](docs/adr/0107-delete-a-workspace-in-one-transaction-by-stated-rules.md)).

## Release Channel

A Workspace's choice of the releases it follows on its own: `stable`, the default, or `next`. On `stable` its Runners update themselves only to stable releases and its unpinned npm Kits follow npm's `latest`; on `next` Runners also take release candidates Kitman serves, and unpinned Kits the newer of npm's `next` and `latest`. A pin always wins, and moving back to `stable` downgrades nothing.

## WorkspaceMember

A user's membership in a Workspace, including their role within that Workspace.

## Owner

The Workspace or the one Team a resource belongs to: a repository (RepoBinding) and its delivery settings, an installed Kit, a Secret, a deployed Kit, Memory or a Decision. The Workspace is the default. Moving a resource to the Workspace or to a Team changes its Owner in one audited step; nothing is copied, and a Run already admitted keeps what it was admitted with ([ADR-0076](docs/adr/0076-let-the-workspace-or-a-team-own-work-context-and-keep-private-work-to-its-members.md)).

_Avoid_: Codebase, Project (for a repository boundary), repo set, scope (for an Owner)

## Private

A Team, Mission or Vision visible only to its members, who invite others. Its last member can't leave, and Workspace owners and admins get no exception. What a private Team owns is private with it: its Tasks, Saved Views, repositories, Memory, Decisions, Secrets, Kits, Runs and Transcripts. A private Mission or Vision hides itself, its Updates and Milestones, but not the Tasks in it, which stay visible by their Team. Every read applies the rule, including search, the Inbox, live events, ContextPacks and MCP, and an agent sees what the person it acts for sees.

_Avoid_: hidden, secret (for a Team)

## Mission

A deliverable: work toward one result, whose Tasks may come from any Team ([ADR-0109](docs/adr/0109-call-a-goal-a-vision-and-a-deliverable-a-mission.md)). It has a name, a description, a lead, a status (`planned`, `active`, `paused`, `completed` or `canceled`), a target date and ordered Milestones. A Task belongs to at most one Mission. A Mission's progress is derived from its Tasks' state categories, leaving out canceled and duplicate Tasks. A Mission states a [Promise](#promise), and is done once its Promise is shown to hold and each of its Tasks is closed: released if it merged changes, completed if it merged none, or canceled or duplicate. A Mission serves at most one Vision, and may be Private. Its name never states a version; it may have a planned version apart from its name, which its Version Scheme may read ([ADR-0109](docs/adr/0109-call-a-goal-a-vision-and-a-deliverable-a-mission.md)).

_Avoid_: Project, repository boundary, epic (for a deliverable)

## Team

The group inside a Workspace that owns and works Tasks, organised the way the company is: frontend, backend, DevOps, support, legal operations. A Team owns its Tasks, its key, its Workflow States, its Triage and its Kits, and is the Owner of the repositories, Secrets, Memory and Decisions its work uses. Every Task belongs to exactly one Team, which is the Task's work context.

Every Workspace member can see a Team that is not Private, and its Tasks, create Tasks in it, change its settings, and join or leave it ([ADR-0053](docs/adr/0053-manage-tasks-in-teams-with-triage.md)). Only members see a Private Team, and only members add others to it ([ADR-0076](docs/adr/0076-let-the-workspace-or-a-team-own-work-context-and-keep-private-work-to-its-members.md)). Team Kits apply to the Team's Runs and to members' harness context.

_Avoid_: ProjectTeam, ProjectTeamGrant, Codebase, functional Team (there is one Team concept)

## TeamMembership

A human's membership in a Team. Membership says whose work the Team is: a member's new Tasks skip the Team's Triage, Triage Responsibility rotates among members, and a person's Inbox can show what needs a human across their Teams. Any Workspace member can join or leave a Team and add others to it.

Delegated human tools may join the delegating human to a Team. Autonomous execution never creates Team membership. Authentication principals remain private adapter state and never become Team members.

_Avoid_: ProjectTeamMembership, maintainer

## Kit

The one unit people author, share, install and deploy in Kitman: a TypeScript module whose default export is `defineKit`. A Kit holds Loops, Agents, skills, instructions, plugins, MCP servers, and the Kits it `extends`. It is shared as an npm package or a git repository, which version it; Kitman keeps the version it installed or a deploy put there with its source, version and digest, never an editable copy, and stores no raw secrets for it ([ADR-0081](docs/adr/0081-make-the-kit-the-one-unit-people-share-install-and-deploy.md)).

A Kit is installed on an Owner, the Workspace or a Team, or by one person for themselves. Installing it brings in everything it has: its Loops start on their When Clauses, and its instructions, plugins and MCP servers reach every agent Step of the Owner's Runs, and everything reaches the harnesses of the Owner's people through sync. A Step lists its Agent's skills and can load the Run's other Kit skills by name ([ADR-0091](docs/adr/0091-give-a-step-only-the-skills-its-agent-names-load-the-rest-by-name.md)). A Team's Runs get the Workspace's Kits as well as the Team's own. An Agent does not choose Kits, and no Kit is mandatory. Kits compose like Nuxt layers: a Kit wins over the Kits it `extends`, an earlier entry wins over a later one, and a higher-priority Kit replaces a same-named Loop, Agent, skill, plugin or MCP server. On one Owner, deployed Kits win over installed ones. A Kit is known by its name: copies of one Kit carried by several Kits count as one, and the highest version is kept. Memory and Decisions about a Kit follow its name.

The Kit a repository deploys with `kitman deploy` is that Owner's configuration. Only it may declare the records that configure a Workspace or a Team: Task Types, Teams' Workflows and milestone mappings, and Schedules.

_Avoid_: Package (for a Kit), plugin (for a Kit), config repo

## Stable Resource Reference

A reference that follows a resource's current version without copying that version into every consumer. A Loop or Agent is referenced by its id, which resolves through the layers to the Kit version deployed or installed there now. A deploy or an install moving to a new version changes future resolutions from one audited point. Each execution records the exact resolved versions and digests, so neither rewrites active-step or historical evidence.

## Kit Installation

A Kit installed on an Owner, or by one person for themselves, without being listed in a deployed Kit. Kitman fetches an npm Kit's prebuilt bundle, checks it against npm's integrity hash and stores it by digest; the bundle is built when the Kit is published, never in Kitman. An installation follows the Kit's latest version unless someone pins it: Kitman's worker reads npm's tags about once a minute and moves it, and a Run starts on the version the installation has then. A Child Run starts on the Loop's current version, or, when an update renamed or removed that Loop, on the version its parent Run started on, unless the Kit itself was removed since. A Kit that lives only in git is installed by listing it in a deployed Kit.

## SkillSource

A source reference for one Agent skill included in an AgentEnvironment, such as a Kit's own files, `skills.sh`, git, package, URL-plus-hash, or a local path.

Agent skill visibility is tracked by a stable source-aware skill identity and rendered into harness-specific path or name controls. Skill name alone is not sufficient identity because different sources may publish the same name.

## Run Skill

The skill a Loop's agent Step runs, as a person runs a slash command: Kitman puts its SKILL.md body ahead of the Agent's instructions and the Loop's prompt, which adapts it to the Step. A run skill may be one an agent cannot call itself (`disable-model-invocation`). The Build and Errand Loops run `implement`, Tidy's survey `improve-codebase-architecture`, and Plan's planner `grill-with-docs`.

## Kit Marketplace

A directory of references to the git repositories and npm packages that hold Kits, published by Kitman or by anyone. Adding an npm Kit installs it on the Workspace or a Team; adding a git Kit opens a merge request to the deployed Kit. It holds references, never a copy of their content: the content stays in git or npm, where it is versioned, reviewed and kept up to date ([ADR-0071](docs/adr/0071-share-resources-as-git-and-npm-packages-and-only-reference-them.md)).

Kit Marketplace is distinct from Knowledge. The Marketplace is where a resource is found and added; Knowledge shows what a Workspace's agents already know: its Memory, Decisions and Kits, where each applies, and where agents used it.

## Inbox

Each person's home in Kitman: the Notifications that keep them in the loop on the work they are part of, and the place they act on them. Notifications about the same Task or Run show as one item, with what changed and the action it asks for. Its My Teams view shows what needs a human and what is moving across the person's Teams. That view is derived from Runs, Questions, ChangeRequests, Proposals and Runner health each time it is read ([ADR-0055](docs/adr/0055-replace-the-board-with-a-personal-inbox.md)).

_Avoid_: Board, Today Projection, notification center

## Notification

A stored record that something happened which one person should know about or act on:

- a Question waits on them;
- their Run failed or has a ChangeRequest to review;
- their top-level Run, of any Loop, ended partial while its Task's ChangeRequest is open, until a top-level Run starts on that Task or ChangeRequest, or the ChangeRequest merges or closes;
- a Proposal waits on their decision;
- a Task was assigned to them, or they were mentioned;
- a Task they follow changed state, got a comment, or reached a Run milestone.

A Notification that asks for an action resolves itself when that action is taken anywhere. Its recipient can mark it read, done or snoozed, and can unsubscribe from the Task it is about. Nobody is notified of their own action.

A person can also have some Notifications pushed to their devices: a waiting Question by default, and a failed or finished Run if they choose. They turn this on per device, in a browser or in Kitman installed as an app on a phone. Kitman sends the push itself with Web Push, and it carries only a short summary and a link. Several pushes about one Run within a minute become one, and a Notification resolved before its push is not pushed.

## Task

A piece of work a Team owns and Runs are for. Kitman is where Tasks live ([ADR-0053](docs/adr/0053-manage-tasks-in-teams-with-triage.md)). A Task has a title, a markdown description, Acceptance Criteria, optionally a [Promise](#promise) and an [Out of scope](#out-of-scope) list, a Workflow State in its Team's workflow, a Priority, a Task Type, at most one human assignee, Labels, and optionally a Mission, a parent Task and a Milestone of that Mission. A Task serves a Vision only through its Mission. Its Runs, their Sessions, evidence, delivery and audit belong to it. Its activity is the typed history of what changed and who changed it.

A Task is created by a person, by a plan filing its tickets, by launching a Run from words, by an Event, or by a Run filing a follow-up of its Task. Its origin is recorded, but the origin never owns the Task's content. The origin of a Task a plan filed says whether plan review passed it, which counts a person approving a disputed plan; Build implements such a Task at low effort the first time.

Handing a Task to agents means starting a Run for it: from the Task, by moving it into a state where agents pick up work, which starts its Task Type's default Loop ([ADR-0057](docs/adr/0057-choose-default-loops-by-task-type.md)), or through a When Clause on a Task Event. The Run's milestones then move the Task through its Team's Workflow States. A Task has no agent assignee, because Agents are Loop-step personas.

Done is not released. A Task shows where each of its merged ChangeRequests is: the branch it merged into, the prereleases that contain it, and the first full version that does, read from its [merge revision](#changerequest) and the [Releases](#release) of its repository; or that none does yet, or that a revert took it out, in which case the Releases cut after the revert do not contain it. It also names the [Deploy Targets](#deploy-target) that run the change: those of its repository whose running tag is a Release that contains it or comes after one that does, following each Release to the version it starts after while Kitman has a record of it and knows that version. A target may be left out though it runs the change: when Kitman has not read the Release that brought the change, or cannot; when it does not know what the target's Release, or one between the two, starts after, or has no record of one between; or when it does not know the change's merge revision. Kitman does not say a change is not released when it cannot tell: while a full version published since it merged may contain it, because that version has not been read or cannot be, was never recorded and is only what a later Release starts after, or the change's merge revision is not known, it is `unknown`. Its delivery status is `unreleased` while one change is in no full version, else `unknown` while one is unknown, `released` once every change still in is in one, and `reverted` once every one was taken out, and Task lists filter and group by it.

_Avoid_: issue, Work Source, TaskPlacement, TaskProfile, Project Board

## Task Type

A kind of work in a Workspace, such as Feature, Bug, Investigation, or one the Workspace adds, like Query. A Task Type has a name, a colour, an optional Outcome that Runs for its Tasks prove, and an optional default Loop, chosen by Stable Resource Reference. The default Loop is what "Start run" and agent pickup start for a Task of that type. Every Task has one Task Type, and new Tasks get the Workspace's default. Anyone can add, change or remove Task Types ([ADR-0057](docs/adr/0057-choose-default-loops-by-task-type.md)).

_Avoid_: TaskProfile, issue type

## Workflow State

One of a Team's ordered states for its Tasks. Each state has a category, and the categories keep a fixed order: `triage`, `backlog`, `unstarted`, `started`, `completed`, `canceled`, `duplicate`. A Team adds, names, orders and removes its states freely, moving a removed state's Tasks to a state it chooses. The triage state exists only while Triage is enabled, and the duplicate state is managed by Kitman. One state is the Team's default for new Tasks. Any state can be marked for agent pickup: a Task that enters it starts its Task Type's default Loop. The default workflow's Ready for agents state is marked.

A Team maps milestones to the states they move a Task to: a Run for the Task starting, completing, failing or being blocked, and a ChangeRequest for the Task opening or merging, whether a Run or a person opened it, and `released`, a full Release containing every merged ChangeRequest of the Task a revert did not take out. `released` alone moves a completed Task, and only to another completed state; the default workflow leaves it unmapped, and a Team that maps it keeps the states of `merged` and `released` both in the completed category, or a Milestone that releases when it closes never would. The default workflow's Blocked state, in the `started` category, is where `blocked` goes; a person moves the Task out of it ([ADR-0096](docs/adr/0096-show-a-blocked-task-in-a-started-blocked-state-a-person-moves-it-out-of.md)). A milestone left unmapped moves nothing. ChangeRequest milestones arrive as the code host reports them through its webhooks.

_Avoid_: TaskStatus, status column

## Triage

A Team's inbox for Tasks that have not yet entered its workflow. Triage is enabled per Team. While it is enabled, a new Task lands in the Team's triage state when:

- someone who is not a member of the Team created it;
- an Event, or a Run nobody launched by hand, created it;
- a non-member moved it into the Team while it was open;
- it was created from the Triage view.

A follow-up Task a Run files does not land in Triage. Nor does a held ticket's Task: it is filed in the Team's first Backlog state with agent pickup off.

Team views leave Triage Tasks out unless asked to include them.

Triaging decides each Task. It can be accepted into the Team's default state or a chosen one, declined into a canceled state with a reason, marked as a duplicate of another Task (which moves it to the duplicate state and adds a `duplicate` Task Relation), snoozed until a time or until new activity, or moved to another Team. Entering and leaving Triage are Task Events, so a Loop can triage through a When Clause.

## Triage Responsibility

Who is on triage duty for a Team: a chosen set of its members, one of whom is current. When a Task enters the Team's Triage, it is assigned to the current member and the rotation moves to the next. The assignment is recorded in the Task's history.

## Triage Rule

An ordered rule on one Team that acts on a Task when the Task enters that Team's Triage. It matches the Task's creator, whether the creator is a member, the Task's origin, Labels, Priority, Mission, or text in its title or description. It can set the Task's Team, assignee, Labels, Priority or Mission.

Rules run top-down. A rule that moves the Task to another Team hands it to that Team's rules, and no Team's rules run twice for one intake. Each rule's effect is recorded in the Task's history.

## Label

A name and colour applied to Tasks, shared by every Team in the Workspace. Anyone can create, rename, recolour or delete a Label.

## Priority

How urgent a Task is: none, urgent, high, medium or low. Tasks without a priority sort last.

## TaskKey

A Task's human-readable identifier: its Team's key and the Task's number in that Team, such as `ENG-123`. A Task's key changes when it moves to another Team or when its Team's key changes. Every key it has had keeps resolving, in URLs, search, branch names and ChangeRequest markers. The canonical Task ID remains the machine identity.

## Task Relation

A typed link between two Tasks: `blocks`, `related` or `duplicate`. A Task Relation may cross Teams and Missions. A Task marked as a duplicate points at the Task it duplicates, never the reverse.

## Sub-task

A Task with a parent Task. A Task has at most one parent, parents never form a cycle, and a sub-task may belong to a different Team from its parent's. For delivery, a parent with sub-tasks is an epic.

## Vision

An outcome that should hold for the people a Workspace's work serves, its own users or its customers, with the measures that show whether it holds. It groups the Missions that achieve it, for a view across the organisation ([ADR-0109](docs/adr/0109-call-a-goal-a-vision-and-a-deliverable-a-mission.md)). It has a name, a description, its measures, an owner, a status (`planned`, `active`, `paused`, `completed` or `canceled`) and a target date, and may be Private. Its progress is derived from its Missions' Tasks; whether it is achieved is read from its measures. A Vision never names a version.

_Avoid_: Initiative, program, portfolio, OKR, roadmap, release (for a goal)

## Measure

A number one Vision tracks toward a target: a name unique within the Vision, a unit, a direction (`up` or `down`, the way that is better), a target and an optional baseline. Its source is `recorded`, whose values any person or agent who can see the Vision records, a Loop's Run included, for the person it acts for, or a catalog key, whose values only Kitman records. Its owner or a Workspace admin, themselves or [through their own agent](#delegatedtoolcredential), adds, changes and removes it, and only they, in person, can hand the Vision's ownership on or delete the Vision. A Private Vision's measures, their values and their Events reach only those who can see it. Each value is kept with the time it is as at, which is never later than when it is recorded, the time it was recorded and who recorded it; values are ordered by the one, then the other, then the order they were recorded in. A Vision charts its measures' values from when it first became active. A value that becomes the newest and differs from the one before it records one `vision.measure_moved` Event: `toward` when it is better in the measure's direction, `away` when worse, with whether it meets or beats the target. The first value, an equal one, and a backdated one that is not the newest record none.

A catalog measure takes its unit and direction from Kitman's catalog: `build_finish_rate` (%, up), `task_lead_time` (hours, down), `open_bugs` (count, down) and `released_tasks` (count, up). Kitman computes it only from the Vision's Missions, and their Tasks and Runs, that every reader of the Vision can see, and records nothing for a Vision with none. Its window is `auto`, everything since the Vision last became active, or a duration before each value's time; it is recorded when its data or that population changes, or on a Schedule its owner sets. A value is recorded at the time of the fact or fire that triggered it, only when it differs from the newest, and once per measure and trigger. A fire handled after a change Kitman cannot read as of the fire's time, such as a Task retyped or a Mission joining, records nothing. It says what it counts, and a measure without a value that every reader of the Vision can see says why, an overdue one also which fact should have given it one.

_Avoid_: metric, KPI, key result

## PM

The Agent that takes a Vision, or one Mission on its own, to done for the person who turned it on, with that person's authority and none that only a person holds. It shapes: it proposes Missions that serve its Vision's measures, ranked and with their Promises, and a person accepts each, themselves or [through their own agent](#delegatedtoolcredential), before it is planned. It drives: it plans accepted Missions, moves their Backlog Tasks to the pickup state once their blockers complete, the most urgent first and as many as the Runners have slots for ([ADR-0144](docs/adr/0144-release-a-missions-backlog-as-runner-slots-allow.md)), leaving one a person parked with a Decision or that was moved back to Backlog, states the order it wants with blocks relations and priority, which the queue takes as inputs ([ADR-0110](docs/adr/0110-drive-a-vision-with-a-pm-loop-and-talk-to-it-in-a-harness.md)), and keeps the work moving to production. It answers the Questions of Runs in its Missions as their Orchestrator Agent, and drafts a Mission Update when health changes, a Milestone closes or the Mission is done. The person who turns a PM on is the Delivery Owner of its Run. Pausing the Vision or Mission it was turned on for pauses it, and completing or canceling that one ends it; pausing, completing or canceling one of its Vision's Missions pauses or ends only that Mission's Child Run. It decides what can be undone itself and asks its lead, with a recommendation, only for what is theirs: accepting a Mission or changing its scope, anything irreversible or outward-facing, approvals only a person gives, and a deadline at risk. A person talks to it in an attended Step on their own Harness, started from the Vision or Mission page or the CLI, whose results reach Kitman as Proposals, Memory and steers; between conversations it runs as the [PM Loop](#pm-loop), unattended. It holds no state of its own. A failure it can show from Run data to be Kitman's, it always files as a blocker on the Mission, and also sends as [Kitman Feedback](#kitman-feedback) when its Workspace lets agents send bugs.

_Avoid_: project manager, product manager, Steward, Mission Control, lead (for the agent)

## Milestone

An ordered stage of one Mission, with an optional target date. A Task in a Mission may sit in one of that Mission's Milestones.

## Mission Update

The word on how a Mission is going: a health of `on_track`, `at_risk` or `off_track`, and a note, with its author, its posting time and, when a person approved it, its approver. A Mission's health is the health of its latest Update by posting time; a Mission with no Update shows "No update". Posting an Update notifies nobody. A person posts one, or the [PM](#pm) drafts one and the Mission's lead approves, edits or discards it; it then shows who drafted it and who approved it. The Mission's lead, or a Workspace admin who can see it, may give the PM standing permission to post its Updates for that Mission; such an Update shows the PM as its author, no approver, and the person who gave the permission. The permission lapses when the Mission's lead changes.

_Avoid_: Project Update, status update, check-in

## Mission Delivery Grant

A person's leave for a Mission's [PM](#pm) to deliver that Mission's work without asking, up to a ceiling: `merge`, `tag` or `deploy`, each including those before it. A grant up to `deploy` names the Deploy targets it covers, and any grant may expire. The Mission's lead, or a Workspace admin who can see it, gives, changes or ends it, themselves or [through their own agent](#delegatedtoolcredential); every other agent is refused, the PM above all. A Mission has at most one at a time. It ends when the Mission completes or is canceled, and when its lead changes or leaves. A merge, or an entry in a forge's merge queue, that no person approved and the Team's delivery settings do not allow is refused without one. Each merge, tag or deploy done or refused under it is recorded as one of its acts, which stay, like past grants, once it ends. It bounds Kitman's own merge, tag publish and `deploy` command steps, not external CI pipelines that a merge or tag push triggers automatically.

_Avoid_: auto-merge setting, delivery policy (a Team's or repository's, not a Mission's)

## Saved View

A named, shareable way of looking at Tasks: a typed filter, a grouping, an ordering and a layout (list or board). A Saved View belongs to one person, one Team or the Workspace; one of a Private Team is Private with it. A Saved View stores a query, never the placement of a Task.

_Avoid_: TaskView, TaskPlacement

## Acceptance Criteria

An ordered list of plain-language conditions a Task's work must meet. They are kept on the Task, and a plan's ticket carries its criteria into the Task it files. A review holds the change to them.

## Promise

One sentence that says what is true once a Task or a [Mission](#mission) is done. A [Vision](#vision) has no Promise: its measures say whether it is achieved, while each Promise of the Missions that serve it says only what that Mission delivers, so every one can hold while the measures still miss. A Promise is open-ended when it covers cases nobody can list, such as every path or any input; its Task or Mission then names what is [out of scope](#out-of-scope). A Team can require agents to state it when they create a Task ([ADR-0103](docs/adr/0103-have-agents-state-a-tasks-promise-and-what-is-out-of-scope.md)).

_Avoid_: goal, scope statement

## Out of scope

The cases a Task or a [Mission](#mission) does not handle, listed on it. On a Mission the list bounds the open-ended Promise its PM proves and plans Tasks for; a Mission has no review of its own, and each of its Tasks carries its own list. A review of a Task's change reports a finding in such a case without holding the change for it, unless it is a blocker. A Task's scope, by contrast, is what a [Review](#review-loop) judges the change against.

_Avoid_: non-goals, exclusions

## Task evidence

The [Run Files](#run-file) a Task keeps from the Run that filed it, such as the screenshots that show the problem. The Run names them on the ticket, and the Task links them without a copy. Seeing them takes what seeing that Run's Transcript takes; anyone else who sees the Task sees only how many there are, and so does the ContextPack of a Run started by someone without that access. They do not expire while the Task is open ([ADR-0073](docs/adr/0073-keep-a-runs-files-in-workspace-scoped-object-storage.md)).

_Avoid_: attachment, Task asset (a file a person attaches to a Task)

## Outcome

The kind of result a Run has to prove, and the evidence that closes it. A feature names what it built and its review says the scope was met. A bug reproduces before it is fixed. A refactor preserves behavior. An investigation reaches a supported conclusion and may have no patch. Docs run what they document. A migration proves it can go back. An Outcome is chosen at launch, given by the Task's Task Type, or fixed by the Loop. A Run nobody classified proves only its repository's checks.

## TaskDependency

A `blocks` Task Relation read as build order. A plan's ticket's `Blocked by` line becomes one when the plan files its tickets. `blocks` edges never form a cycle.

A dependency is satisfied only when the blocking Task is in a completed state; a finished Run, an open ChangeRequest or a canceled blocker satisfies nothing. A Task with an open blocker does not start: pickup holds it in its state, showing what it waits on, and starts it when its last blocker completes or its edge is removed. A manual start is refused, naming the blockers, unless a person or their delegated agent overrides for that one start, which leaves the edge in place and is recorded on the Run and in the audit trail. A plan's Child Runs are not held: its fan-out starts each ticket once its own blockers are merged into an integration branch ([ADR-0086](docs/adr/0086-hold-blocked-tasks-at-pickup-and-release-them-when-their-blockers-finish.md)). A completed blocker's change may be only on another plan's integration branch; the Run of a Task it blocked then waits, before any work, until its own base has that change, and says which. A Build that has opened no ChangeRequest yet pauses when its Task gets a blocker or sees one reopen, and resumes once no blocker holds it but those it was started over; one with a ChangeRequest goes on, for its reviewers to judge.

## RepoBinding

A non-secret binding between Kitman work and a source repository or repository subpath a Runner can materialize. Its Owner is the Workspace or one Team, which a Workspace owner or admin changes, as they alone remove a binding, and a repository is bound once per Workspace. A Task may name the repository its work is in; an explicit delivery operation or existing TaskBranch or ChangeRequest may select another, and every resulting branch and ChangeRequest retains its exact RepoBinding.

RepoBinding identifies the repository, optional repository-relative path prefix, and expected revision context without storing raw source code or Git credentials; the Runner resolves any required credentials locally or through its configured secret provider. A path prefix constrains delivery relevance but never identifies a Task by itself.

## Repository Profile

What Kitman knows about a repository at one revision so that Loops can work in it without assuming its language or stack: its checks, its Repository Commands, its Surfaces, its standing constraints, the network hosts its Steps and checks may reach, the further repositories of the Workspace that one command each may read or push to, the image or Dockerfile it runs in, whether it is a Linux, macOS or Windows project, whether its agents' web search or subscription logins are blocked, and whether Kitman signs off its commits there. A repository states them in a `kitman.config.ts` whose default export is `defineRepository`, which may extend others; without one, Kitman reads the conventional task names in the repository's own task runner. They are the only places a repository's checks, commands, constraints and network hosts come from. Kitman reads the Profile from the base branch, and a command's further repositories from the default branch, so merging a change to it is what approves it, and evaluates it without the network or the repository's dependencies. Kitman keeps no editable copy. Toolchains and system packages belong to that image, not to keys of the Repository Profile. Stack knowledge belongs to the model and to Kits' skills, never to a Loop ([ADR-0112](docs/adr/0112-describe-a-repository-to-kitman-with-define-repository.md), [ADR-0143](docs/adr/0143-describe-what-people-see-as-surfaces-and-let-build-look-at-them.md)).

_Avoid_: Codebase, manifest, repo config

## Surface

Something a person sees, such as a web app or a desktop window. A repository declares how to bring it up, where to find it and which files affect it under `surfaces` in its Repository Profile. A running Surface belongs to one StepAttempt: the Runner that executes the attempt brings it up from a checkout at a pinned commit, with the definition approved on the target branch, and tears it down when the attempt ends. The attempt is an agent Step's, or a `capture` or `captureBaseline` Step's, whose Runner runs the Surface's capture hook and keeps what it took as [Run Files](#run-file). A Loop needs the `surfaces` capability to have one brought up, and only ever holds a reference to it, never the address it came up at or the Secrets that prepare it: those the approved definition names go to its `prepare` hook alone. A Surface already deployed at an address is not brought up: a `capture` Step runs only its capture hook there, from a checkout of the approved commit ([ADR-0143](docs/adr/0143-describe-what-people-see-as-surfaces-and-let-build-look-at-them.md)).

## Capture

A picture of one target of a [Surface](#surface), such as a page, in one of its variants, such as a phone width or the dark scheme, kept as a [Run File](#run-file); or the record that the target was missing. A baseline Capture is taken at the settled base head, for comparison with the change's head.

_Avoid_: screenshot (for the domain record), walkthrough (that is a Step's captioned screenshots), snapshot

## Look

The part of a [Build](#build-loop)'s review rounds that captures the [Surfaces](#surface) a change touches, before and after, and judges the after against the before and the Surface's guide. Its findings are review findings; only an objective defect or a breach of the guide blocks, never taste.

_Avoid_: visual review, visual QA, screenshot diff

## UX Patrol Loop

The software-engineering Kit's Loop that walks every page of a [Surface](#surface), or of a deployed address, captures each, and files a Task with its Captures as evidence for each problem it confirms, without refiling one an earlier patrol filed. A Team runs it on a [Schedule](#schedule).

_Avoid_: Patrol (alone), crawler, audit Loop

## Repository Command

A command a repository gives Kitman under a name, for a Loop's `command` Step to run. Four names are reserved for purposes Loops depend on: `setup` prepares a fresh checkout, `after-merge` runs after a clean merge, `deploy` ships a released tag to a Deploy Target, and `release` publishes a release. `build` is not reserved: with `platforms` it is the command that builds and pushes the repository's images for each of them, and without `platforms` it is an ordinary command. A `command` Step may name one of the `platforms`: that build runs as the revision the Step names has it, on a [Runner](#runner) that builds for the platform's CPU architecture, for the tag of a [Release](#release) at that revision, which keeps the digests it pushed. A Loop calls checks and Repository Commands by name, never a stack's own tools.

_Avoid_: verb, script (for the purpose)

## Projected Status

The one status Kitman computes on the server for a Runner, Run, Task, Mission or Release, and for a repository's release standing, which every page, client and decision shows as it is: its kind, the role that decides how it looks, the word a person reads, why in words, since when, the one action a person can take, and the facts behind the words. No client derives a status of its own ([ADR-0144](docs/adr/0144-project-one-status-per-entity-on-the-server.md)).

_Avoid_: health (for a status), display status, computed status

## Narrator

What turns Kitman's domain data into words a person reads: Events into sentences that name people, Tasks and Missions, a run of the same Event into one line, times into relative times, and step paths into named Steps. Raw identifiers, event types and times stay behind _Details_ ([ADR-0118](docs/adr/0118-narrate-domain-data-and-show-a-run-as-the-steps-that-ran.md)).

_Avoid_: formatter, event log (for what a person reads)

## ForgeConnection

A distinct installation or grant connecting exactly one Workspace to one forge instance, such as GitHub.com, a self-managed GitLab or a Forgejo server. Kitman talks to every forge through the `forges` library ([ADR-0075](docs/adr/0075-call-code-hosts-forges-and-reach-them-through-the-forges-library.md)). A Workspace may have multiple ForgeConnections, but one external installation or grant cannot belong to several Workspaces; each RepoBinding selects one connection, and loss of that connection degrades the binding rather than silently substituting another.

Connecting is one click for GitHub.com and GitLab.com: installing Kitman's GitHub App, or authorizing Kitman's GitLab OAuth application, which Kitman refreshes. Self-managed GitLab and GitHub Enterprise Server use an access token or an administrator-owned GitHub App, and every other forge connects with an access token. Kitman creates and maintains the webhooks a connection needs; nobody configures them by hand ([ADR-0066](docs/adr/0066-connect-code-hosts-in-one-click.md)).

A Runner's transfers of a GitLab repository use a token for that project and purpose, never the connection's own: one a person entered, else one Kitman makes where GitLab allows it. Without either the transfer fails and names the command that enters one. A connection that was in use before this keeps serving an older GitLab's Runners its own token for 30 days, after its Workspace's owners and admins, or a private Team's members where none of them is in it, are told once which repositories need tokens. An entered token is sealed as a Secret is and never read back.

Kitman calls a forge only at public addresses, unless the operator allows a self-managed host on a private network by name ([ADR-0070](docs/adr/0070-call-only-public-addresses-for-hosts-a-workspace-names.md)).

Kitman is authoritative for Tasks, Runs and their evidence, and forges for code delivery. Kitman never copies a Task into a forge issue.

A ForgeConnection exposes repositories as binding candidates but never binds, unbinds, or remaps them on its own. Choosing a repository is explicit; choosing it binds it, and approves nothing: its checks come from its Repository Profile. A repository is bound with an Owner: the Workspace, or a Team the person picks. Moving it to another Owner, monorepo scope, and ChangeRequestAutomation are later, explicit changes.

Disconnecting a ForgeConnection revokes future provider authority and degrades dependent delivery state without erasing safe historical activity or Audit. Reconnection resumes only for the same external installation or grant; replacement connections require explicit RepoBinding reassignment.

## ForgeCapability

A normalized, provider-evidenced permission for one bounded forge operation, such as reading checks, creating a branch, replying to a review, or merging. Convenience presets compose capabilities but do not grant authority; effective permission is the intersection of the provider grant, RepoBinding policy, DeliveryPolicy, Loop authority, and Actor authorization, and uncertainty fails closed.

## ForgeContentAccess

A derived disclosure gate requiring Task access plus either a linked provider identity with repository access or an explicit Workspace-managed repository-content grant. Safe delivery metadata may remain visible without it, but provider-hosted source, diffs, logs, and review bodies are unavailable or redacted.

## ForgeEventIngress

A verified provider delivery resolved first to a ForgeConnection and then to an exact repository identity and RepoBinding. Caller-supplied Workspace identity is not routing authority; unresolved, duplicate, or revoked deliveries cannot dispatch Task automation.

## ForgeEventReceipt

Immutable safe evidence that a provider delivery was verified and processed, identified by connection and provider delivery identity without becoming Task activity. Raw webhook content may exist only transiently for durable processing and is not retained as permanent product data.

## ForgeIdentityLink

A member-controlled association between a WorkspaceMember and an immutable forge account identity used for attribution. Unlinked provider identities remain external forge actors, automated actions retain their Kitman initiator in Audit, and identity is never inferred from mutable usernames or email addresses.

## TaskBranch

A provider branch associated through a RepoBinding with either one Task or an epic and its participating child Tasks. Externally created branches inside the bound repository may qualify through an explicit branch convention; fork branches require an authorized manual association or a scoped AssociationToken, while titles, authors, commit messages, and fuzzy similarity are not Task identity.

## AssociationToken

A short-lived, one-time correlation credential minted by Kitman for one Task and target repository and carried in a machine-readable ChangeRequest marker. Consuming it establishes a durable association, but copying, replaying, or using it for another repository does not; token expiry never detaches an established association.

## ChangeRequestMarker

A delimited, provider-visible block in a ChangeRequest description containing only safe Kitman association metadata. Kitman may update this block with optimistic conflict detection but preserves all provider-authored content outside it; malformed, duplicated, or concurrently changed markers fail closed rather than being overwritten.

## PendingAssociation

A bounded record of a ChangeRequest that carries a Kitman correlation signal but cannot yet resolve to any Task. It is visible to authorized integration administrators and does not produce Task activity or automation; provider ChangeRequests without any Kitman signal are not retained as delivery objects.

## AssociationSuppression

A durable decision that one provider ChangeRequest identity must not attach automatically to one Task again. Unlinking that Task preserves historical attribution and Audit, stops future Task activity and automation, and requires an explicit authorized relink to remove the suppression.

## ChangeRequest

A canonical Kitman identity for one provider-hosted request to merge code changes, such as a GitHub pull request or GitLab merge request. A ChangeRequest relates to any number of Tasks, and a Task to any number of ChangeRequests ([ADR-0083](docs/adr/0083-relate-change-requests-and-tasks-many-to-many.md)). Every linked Task receives its lifecycle activity and automation. One with no Task, such as a scheduled Sweep's batch, is still recorded, reviewed and landed. One a Run opens is in the Run's Team, whichever Team owns its RepoBinding; a Run with no Team leaves it in the RepoBinding's, and cannot act on it there. Its provider identity is never duplicated: a Run and a webhook record it under the same repository id, the forge's own on GitHub and GitLab and the path on Forgejo and Gitea.

A merged ChangeRequest keeps its **merge revision**: the commit its merge left on the target branch, which is the merge commit, the squash commit, the last commit a rebase replayed, or its own head after a fast-forward. After a squash or rebase its head is not on the target, so the merge revision, not the head, is what tells whether it is in a branch, a release or what runs in production. Kitman takes it from the forge's webhook, from its own `mergeChangeRequest`, whose `merged` result gives it, and from reconciliation, which also gives one to a ChangeRequest merged before Kitman kept them, where the forge still says. The first one known stands. `change_request.closed` carries it as `revision`, with `sourceBranch` beside `targetBranch`, for a merge and neither for a close without one; `changeRequests.get` gives it as `mergeRevision`, and `kitman cr show` as `Merged as`. A `compare` Step finds the ChangeRequests one revision has and another lacks by it ([Comparing revisions](docs/loops/authoring.md#comparing-revisions)).

## ChangeRequestReview

A Kitman review outcome for one ChangeRequest, produced by a human or StepAttempt and used by Loops to decide whether to request revisions, approve, merge, or escalate to a human.

## Review Comment

A person's comment anchored to a file, side, line range and head commit of a ChangeRequest's diff, submitted with their ChangeRequestReview. Request changes sends every comment of the review to the Run working on the ChangeRequest's branch as one note, in numbered steers when it is longer than one steer holds: to the live agent Session of a Step that writes that branch, or queued for the next such Step of that Run or a Run below it on the branch, never a Review, Release or judge Step. When no Run works on it, the next Run of the Loop that wrote it starts on that ChangeRequest from the review, for its Task or with the writer's own Input, and reads the note first; a Loop that cannot work on an open ChangeRequest gets no Run, and the review says so. A comment shows its note's delivery, the first commit the Run that read the note pushed after reading it, or that a person resolved it; it is outdated once a later head changed its lines, and addressed when that Run pushed and its lines changed. Unlike a ChangeRequestThread, it lives in Kitman, not on the forge.

## ChangeRequestThread

A provider-hosted review conversation on a ChangeRequest. Kitman retains normalized thread state, attribution, location, permalink, digest, and operation receipts for orchestration, while authorized Actors read current content and post replies through the CodeHostConnection rather than creating a second canonical conversation.

## ChangeRequestActivity

A normalized, Task-visible record of a meaningful ChangeRequest transition, including association, lifecycle, head or target movement, review state, unresolved-thread count, aggregate checks, mergeability, and Kitman-issued delivery outcomes. Repeated provider state, raw webhook delivery, individual check churn, label edits, and ordinary comments are not ChangeRequestActivity.

## ChangeRequestObservation

An immutable, normalized observation of admitted provider state from a webhook, reconciliation, or acknowledged Kitman operation. Observations build the current ChangeRequest projection and meaningful ChangeRequestActivity without making raw provider payloads canonical; late observations remain historical, while current fields and delivery gates advance only from applicable provider versions and head SHAs.

## ChangeRequestReconciliation

The process that compares a code host's current ChangeRequest state with Kitman's last observation and records any missing meaningful transitions. Webhooks provide low-latency signals, while periodic, reconnect-triggered, and on-demand reconciliation provide eventual completeness and expose stale or degraded integration state.

## ChangeRequestAutomation

An explicit Loop policy that reacts to ChangeRequestActivity and may advance its linked Tasks when compatible Task and delivery gates pass. Failures, conflicts, unmerged closure, and activity on an already completed Task demand attention by default rather than silently guessing a new Task status.

## DeliveryPolicy

An immutable, versioned authorization and sequencing contract for external code delivery. A DeliveryPolicy pins the provider/repository, source and target refs, Epic integration topology, required checks, review independence, merge authority, conflict handling, direct-to-default risk mode, credential scope reference, and evidence policy. It contains no credentials or provider response bodies; changing it creates a new version.

## DeliveryReadiness

A derived decision that a ChangeRequest may proceed toward merge only when fresh provider mergeability, protections, current-head checks, reviews, and thread policy agree with Kitman acceptance, verification, independence, authority, and capability gates. Unknown, stale, or conflicting required evidence is not ready, and neither provider nor Kitman readiness can override the other. A passing pipeline reported to Kitman for the current head counts as its checks only when the forge ran none for that head, and only when a Team member other than the ChangeRequest's author reported it, never a Runner's agent or a Run, such as Conductor reporting a pipeline it ran on a Runner. The independent Kitman approval is an approval of the current head, by a person signed in as themselves who did not open the ChangeRequest, or by a Run that neither opened it nor pushed to its branch, such as the Review Child Run whose pass on the head a Build ships. Neither a Runner's agent nor a tool acting for a person counts, and Kitman refuses their approvals, because a Step's Code Mode acts on a person's delegated credential and cannot be told apart from that person's own tool. It is the same `change_request.approval` Event a forge approval makes, so Conductor waits on either. Merging the target branch in to catch up carries a Kitman approval to the new head only when the merge settled no conflict, changed nothing after its merge commit, and left the branch's own diff from its merge-base as it was; the carried approval is an approval of the new head by the same reviewer, naming the one it carries. Otherwise the conflicts and the files changed while the merge was open or after it are reviewed at the new head as soon as the forge shows it, not once its pipeline passes, and that review approves it only with the approval of the head the merge started from; any other change needs the head's own approval. A head with no approval, such as one Conductor pushed to fix its pipeline, answer a comment or catch up, is reviewed by Conductor's Review Child Run in a full-auto Team, and that Review's pass approves it, unless verify never ran some of that head's tests: then Conductor leaves the approval and the merge to a person, even in full auto; in a gated Team Conductor asks whether to, and by default waits for a person's approval, except that a Conductor told to merge, as by Release, Land or an Input Default, has the head its catch-up merge pushed reviewed without asking. When an earlier head of the ChangeRequest has a standing approval, that Review reads only what the change gained or lost since the last approved head, keeps findings about code that head already had apart so they do not block, and approves the new head only while that approval stands.

Kitman keeps **approved revisions** per repository, each for the branch a ChangeRequest delivers to. A revision is approved for that branch when a ChangeRequest into the same branch has a standing approval at it, or when it is the merge commit of a ChangeRequest that has a standing approval of its own at the head that merged, onto a commit that is itself approved for that branch or is already in it. Kitman walks a head down its first parents to find out, and stops at a commit already in the target branch, such as the merge commit or the head of a ChangeRequest merged there. When the forge's merge Event, a person's refresh or a Run's own merge names a merge revision, Kitman keeps that merge commit's two parents, the commit it merged onto and the head that merged, and reads them from the forge the first time a walk needs them where none of those did. Where the forge rebased a Run's ChangeRequest onto its target as that Run's merge merged it, the merge proved the new head is the checked head's commits replayed on the target, so Kitman records the checked head's approval again for the new head, by the same reviewer, naming the one it carries. When a ChangeRequest opens or its head moves, on the forge's Event, a refresh or as a Run opens it, and its head is an approved revision with no standing approval on the ChangeRequest there, Kitman records its approval of that head and admits it as the `change_request.approval` Event with `carries`. It is by the reviewer of the first approval it carries, walking down from the head, that is independent of the ChangeRequest, as DeliveryReadiness says, and names every approval it carries; when none is independent, Kitman records nothing. Once a ChangeRequest's merge is recorded, Kitman does the same for each open ChangeRequest from the branch it merged into, at whatever head it has, as a head above that merge may have been looked at before it, so the order of the forge's Events does not matter. While that approval stands, Kitman gives it again on the next such Event, and on any Event of that head while it stands with its `change_request.approval` Event missing, so an Event that failed to send is sent again. So a branch that collects approved ChangeRequests, such as a release branch, `develop` or Plan's integration branch, is delivered approved however long after the first merge its ChangeRequest opens, and a clean catch-up merge that carried an approval is an approved revision that later merges build on. Nothing carries across a push that is no ChangeRequest's merge, a merge of a head its own ChangeRequest did not approve, a squash, a fast-forward or a rebase merge that lands no merge commit, whose revision Kitman cannot tie to what was reviewed, or a revision someone requested changes on, nor across any merge on top of one of these until a Review approves a head above it. A request for changes on a head Kitman approved this way supersedes that approval as it does any other, and Kitman does not record it again. When the head is not approved, nothing on the ChangeRequest stands approved, and a ChangeRequest has merged into its source branch, Kitman goes on down the first parents, past the lowest of those, to the last approved revision, passing three of them and eight commits that carry nothing at most, a run of commits that carry nothing counting as one, and records its approval, so the Review of that head reads only what changed since it. Kitman reads the forge for this only on those Events, never on a clock: reconciliation reads none of it. Kitman keeps the head it last looked at apart from the head it last observed, so an Event of a head reconciliation observed first still looks; it counts a head as looked at once a look begins, so one the forge does not answer in time is left to a Review, and it looks again, at their next Event, at the heads of the open ChangeRequests from a branch whose merge into it reconciliation records afterwards. A look the forge failed is asked again.

## DeliveryAttempt

An immutable WorkUnit-bound attempt to perform one bounded delivery operation under one exact DeliveryPolicy and source/target commit pin. Retries and target updates create new attempts or reconciled observations; an attempt's intent and pins are never edited in place.

## ExternalEffect

An immutable ledger identity plus append-only observations for one provider side effect, such as creating or updating a branch, opening a ChangeRequest, recording a review, or merging. Unknown effects require reconciliation before replay or success; provider timeout is not proof that no effect occurred.

## EpicIntegrationBranch

A provider ref belonging to an epic: a Task with sub-tasks. Isolated child branches may merge into it through child-owned ChangeRequests, or participating child Tasks may contribute directly to it; the final ChangeRequest into the protected default branch belongs to the epic, while children retain their own execution histories and only reference that final ChangeRequest.

## EpicDeliveryTopology

The branch relationship selected for an epic: `isolated_child_branches` gives each child Task its own branch and ChangeRequest into the EpicIntegrationBranch, while `shared_epic_branch` lets participating child Tasks contribute directly to one EpicIntegrationBranch. ChangeRequest lifecycle activity belongs to its owning Task and is not duplicated across related child Tasks.

In `shared_epic_branch`, a child is complete when its accepted, verified contribution is present at a pinned EpicIntegrationBranch revision; the epic owns final delivery to the protected default branch. Later loss or reversion of that contribution creates new attention or explicit workflow action rather than rewriting the child's completion history.

## Loop

A reusable, callable workflow: a TypeScript module whose default export is `defineLoop`. It has a typed Loop Input and output, and declarations the control plane reads without running anything: When Clauses, agents and roles, Outcome, checkout, offers, and capabilities. Its `run` is ordinary Effect code that a Runner executes as a Run. A Loop asks for Steps as the work reaches them; branches, repetition, lists, and helpers are TypeScript. A Task is optional. Kitman's own Loops are modules like any other and get nothing a user's module does not ([ADR-0050](docs/adr/0050-run-loops-as-effect-programs-on-runners.md)).

_Avoid_: Automation policy, orchestration policy, Task-bound Loop, LoopDefinition (as an authoring format)

## Loop Outline

The shape of a Loop read from its source at build, without running any Loop code: the Steps its `run` asks for and the branches, repeats and ends around them. A branch is labelled with its condition's own text. A part the code leaves to run time, such as a Step named by a value the reader cannot resolve or a Loop picked from data, is one node that fills in when a Run reaches it; a [Written Loop](#written-loop)'s outline is drawn there once Kitman has confirmed it. The Run page lays a Run's journal over its Loop's outline; what happened is still read only from the journal ([ADR-0102](docs/adr/0102-keep-a-loop-as-code-built-of-steps-it-defines-and-read-its-outline-from-the-source.md)).

_Avoid_: step graph, stage, declared flow

## Phase

A titled span of a Loop's own code, marked with `phase`, that a person reads as one Step of its Runs, such as Build's Prepare, Reproduce, Implement, Verify, Review and Land. The journal records when a Run enters and leaves it, and entering it again counts as another attempt. It is not a [Step](#step): it names nothing, and a Loop without phases shows its journaled Steps by name instead ([ADR-0118](docs/adr/0118-narrate-domain-data-and-show-a-run-as-the-steps-that-ran.md)).

_Avoid_: stage, milestone

## Written Loop

A Loop that an agent Step wrote for its own Run, which is its parent. Its version is in no layer, lasts as long as the parent, and only the parent starts it, as a Child Run. It does nothing its parent could not do: the parent bounds its capabilities, Secrets, network, Agents, checkout, repository and Team. It approves no change itself. It and every Run below it stay in the parent's Team and repository, or, where the parent has no repository, the Runs below use only ones that Team or the Workspace owns; each Task, ChangeRequest and Run they use, whether named, found or a Step's target, is in that Team too, and the requester may read it. Its program runs in `srt` or `docker`, no work of its parent's or of any Run below goes to a Runner set to `host`, and its program and Steps hold only Secret references; each attempt Kitman takes work from has a launch record that says so. Its source is a record of the parent, and Kitman builds the program that runs from it. Before a version first starts, a gated Team, or the Workspace for a Run in no Team, is asked once: only a person signed in as themselves who may read the source can say yes, and the yes is for that version alone and covers the approvals, merges and releases it may make. A full-auto Team is not asked, but a person's no, or a Question still open, stands when a Team goes to full auto. No Kitman version runs one yet ([ADR-0104](docs/adr/0104-run-a-loop-an-agent-wrote-inside-the-run-that-made-it.md)).

_Avoid_: dev version (which its author built), generated Loop, dynamic Loop

## Loop Input

The typed value that starts one Run. Manual launch, a Schedule, a Child Run call, or a When Clause must provide a value that validates against the same Loop Input schema.

## Run Context

What was true of a Run when Kitman admitted it, which its Loop reads with `yield* runContext`: its Task, Mission, the Vision that Mission serves or the Run was started for, Milestone, Team and delivery mode, repository, branch and base branch with the layer that chose it, what started it and whether it is attended, its release trigger and layer, and the ChangeRequest it continues. Kitman takes it once at admission and keeps it with the Run, so a replay reads the same; a name the Run's readers may not read is left out. The release trigger and the continued ChangeRequest reach a Loop only here, not as Input fields; Kitman still fills `deliversTo` and `epic` into an Input that declares them, and `targetBranch` into that of a Run starting from its Mission's target branch ([docs/loops/authoring.md](docs/loops/authoring.md#the-runs-context)).

## Input Default

Values for a Loop's Input fields that the Workspace, a Team or a Mission sets for every Run of that Loop there, or only for the Runs one When Clause starts, named by the clause's name. A Run's Input resolves one field at a time, most specific first: the Run's own Input; the Mission's default for the When Clause that started it, then for the Loop; the Team's, the same way; the Workspace's; the Kit's When Clause `values`; the schema's default. The Mission is the one the Run's own Input names in `missionId`, else the Run's Task's, and a Child Run's Input from its parent is its own Input. Any field the Loop's Input declares may have one. It is checked against the Loop's Input schema when set and again at admission, where one the current schema refuses starts nothing and says why. The Run keeps the layer each Input field came from. A layer's Input Default for a When Clause can also turn that clause off for itself.

_Avoid_: Loop setting, typed setting per Input

## When Clause

An optional declarative Event subscription on a Loop. A When Clause matches an Event's type, subject, and guards, then binds schema-compatible Event data into the Loop Input without executable mapping code. A Team turns each Loop's When Clause on or off; an opt-in one, such as Conductor's on a failed pipeline of a ChangeRequest that delivers a Task or Release's on `change_request.ready`, starts no Run in a Team until a person turns it on there, and an Event with no Team starts none. The Workspace, a Team or a Mission can also turn a clause off for itself with an Input Default.

## Event

A typed occurrence that starts or resumes a Run. Events can come from Kitman, schedules, Connections, or custom code and may refer to a Task or another resource.

A [PM](#pm) drives on Events only Kitman records: a Task's state change, correlated to its Mission and Vision; `milestone.closed`; `release.finished` and `mission.deploy_finished`, once per Mission a Release is attributed to; `mission.land_merged`, when a Conductor Run of a Mission, not one a Release called, merged into the default branch; a Mission's status, lead and Vision changes; a Vision's status and owner changes; `mission.completed`, `mission.gate_ready` and `vision.measure_moved`; `vision.shape_requested`, when the Vision's owner or an admin asks its PM to shape it; and `feedback.fixed`, once per Mission and blocker Task linked to a Kitman Feedback with `feedback.block`, when the Feedback is resolved with a fix Release tag the control plane's running version contains, which also completes the blocker Task. Each reaches only a Run whose readers may see what it is about: a Mission's or Task's Vision, or a Task's Mission, that a reader may not see is left out of it, and `release.finished` lists only the Tasks of Teams the reader sees. [Loop authoring](docs/loops/authoring.md#events-a-pm-reads) lists them.

_Avoid_: target adapter

## Connection

A configured link that lets an external system send or receive Events. A Connection owns its credentials, delivery position, retries, and duplicate detection. Kitman does not sync Tasks from external trackers; a Team's Run milestones move its own Tasks ([ADR-0053](docs/adr/0053-manage-tasks-in-teams-with-triage.md)).

## Schedule

A versioned calendar rule that calls one Loop with a schema-validated Loop Input. A Schedule owns its timezone, misfire behavior, overlap behavior, and stable Loop reference; each fire starts a Run through the same Event intake as manual and Child Run calls.

## Loop Authoring Contract

The Effect-native, code-first contract a Loop module is written against. Effect Schema defines Loop Inputs, outputs, Event payloads, When Clause bindings, Question options, and Step Outputs. Effect error channels and services model failures and dependencies. An agent, made with `agent` and called as a function, and `ask`, `call`, and `waitFor` are the Steps Kitman lends. Anything else with an effect outside the program is an Activity of the author's own, so replay hands back what it recorded rather than doing it again.

A Loop is declared by a Kit and resolves by id in layers: Team, then Workspace. The nearer layer wins by id. A [Written Loop](#written-loop) is the exception: no Kit declares it and no id resolves to it. Loops are shared as code: a Kit depends on another Kit's npm or git package, and a fork spreads the definition it forks and replaces only what it names. Kitman's own Loops are in the official `@kitman-sh/software-engineering` Kit, which a new Workspace installs and any Workspace can uninstall ([ADR-0093](docs/adr/0093-ship-one-kit-per-domain-and-no-shipped-layer.md)), and the SDK is the public `@kitman-sh/sdk` package. The TypeScript SDK is the only authoring interface; web, MCP, and CLI start, configure, and inspect Loops rather than defining them.

## Loop Execution Boundary

A Loop's `run` executes only on a Runner, never in the Kitman API or worker. Its orchestration is an orchestration Work Unit leased to one RunnerReplica at a time. That replica runs the program on Effect Workflow with a journal of Activity results, deferred results, and durable clocks, which the control plane stores through the fenced Runner RPC channel. The program runs in a process of its own, started from its Kit's self-contained bundle, which carries its own SDK and Effect. That process holds only a credential for its lease and the Secrets its Loop declares, and it talks to Kitman over the Runner RPC itself; the Runner's own credential never reaches Loop code. A [Written Loop](#written-loop)'s program starts from the bundle Kitman built of its source, and holds Secret references. When the program awaits a Step, a Question, a Child Run, an Event, or a clock, the lease is released. When that resolves, another orchestration Work Unit is offered, and any eligible replica replays the program from the journal.

Nothing a Run needs lives only on one machine: its journal, prompts, Outputs, Questions, artifacts and evidence are stored in Kitman, and its code moves through the code host, so each resume, StepAttempt and verification may land on a different Runner.

The control plane admits Runs, stores journals, resolves deferreds, and fires clocks. It checks each Step against the capabilities the Loop declared and was granted, and keeps Runs, Steps, Questions, evidence, and delivery canonical. It never imports or evaluates a module, a schema callback, or a predicate. A Run is pinned to the module version it was admitted with; an edit reaches the next Run.

## Durable Wait

A Step that waits for one typed Event or a typed `anyOf` set without holding a Runner: `waitFor` in a Loop program. It declares correlation, authorized sources or responders, expiry, and cancellation, and resolves to a discriminated event, timeout, or cancellation result. It is one Effect Workflow `DurableDeferred` whose expiry the control plane keeps with the wait. The control plane settles the wait once: with the first matching Event, or as timed out when its expiry passes, so an Event that arrives before expiry wins ([ADR-0078](docs/adr/0078-keep-a-waitfor-timeout-with-its-wait-in-the-control-plane.md)). Kitman owns Event normalization, authorization, correlation, idempotent delivery, and audit evidence.

Wait payload schemas belong to the owning Loop version and the platform Event envelope.

## Build Loop

The software-engineering Kit's Loop for code-producing work. It implements, then reviews and fixes until nothing blocking is left, which counts a check the change broke, or a dispute stands, the same findings return, or the rounds run out. Each round verifies with the repository's `inner` checks alone ([Check Tier](#check-tier)) and reviews the same head beside them, and one fix answers both ([ADR-0129](docs/adr/0129-verify-and-review-a-head-side-by-side.md)). It then gates on evidence collected for the head revision and opens or updates the ChangeRequest. What the Run could not settle is written into the ChangeRequest rather than holding it back. Tests the head's checks never ran, new tests they skipped and tests the baseline ran that they skipped, are written there as not verified, are unsettled, and are named to reviewers who start after the checks as unverified rather than passing. The same holds for every software-engineering Loop that verifies a head before a ChangeRequest or a review, and Review verifies a ChangeRequest's head itself, against its target, approving none whose checks skipped such tests, broke a check, or that it could not verify. No software-engineering Loop merges such a head without a person's say: Plan asks before merging such a Build, Sweep verifies an earlier batch's head again before landing it, and Conductor recommends waiting and, even in full auto or told to merge, never takes the merge itself. The Build Loop has no mandatory architecture or simplification pass; that is the Code Quality Loop, started when the work asks for it ([ADR-0051](docs/adr/0051-build-without-mandatory-quality-passes.md)).

The Build Loop prepares the ChangeRequest and hands it to its Delivery Owner; it does not approve or merge. Questions that need a human go to the Delivery Owner. Feedback on the ChangeRequest or the Task may start the work again, and a change invalidates evidence collected for an earlier revision.

_Avoid_: Engineering Loop

## Conductor

The software-engineering Kit's Loop (`conductor`) that sees one open ChangeRequest through to merge: it fixes its pipeline, settles its conflicts, answers its review threads, gets it approved and lands it. Every ChangeRequest has a Conductor Run of its own, and the claim on its target's merge turn is the line they land from: only the Run holding it lands anything, through the forge's own merge queue where the branch has one, else in a [Train](#train) or alone ([ADR-0130](docs/adr/0130-land-changerequests-from-a-line-with-conductor.md)). When it stops for good and no [PM](#pm) drives its Task, it asks a person, naming why, unless it is held or a Loop runs it unattended.

_Avoid_: Shepherd, merge bot

## Train

Up to eight approved, green ChangeRequests into one branch, merged in line order onto its head on `kitman/train/<target>` and checked together once, so they land without a pipeline each. The Run holding the branch's merge turn builds it, and each ChangeRequest in it is merged by its own [Conductor](#conductor) while the target stays as the train left it. One that breaks the train is thrown out with the evidence; those before it land and those after it ride the next.

_Avoid_: Batch, merge group

## Review round

One [Review](#review-loop) of a change inside a Build, and the fix that follows it. The first round reads the whole change with two reviewers. In a later round one reviewer reads the fix and the findings still open.

## Rebuild

A Build that a Build starts as a Child Run because its Review rounds ended with something unsettled. It continues on the same branch. A Rebuild is refused when the blockers and majors rose in the last Review round, or stayed level at three or more.

_Avoid_: retry

## Intent

What a Run is held to: a goal, a done-when list and constraints, kept in versions. A Loop that does its Task's work takes the goal and the done-when list from the Task. Any other Loop is held to the goal and list its definition declares, and launch words replace them. A [Child Run](#child-run) is held to the work its parent's call asks for.

## Alignment

Kitman's verdict on a completed Run against its [Intent](#intent): aligned, not aligned or unverified. It shows beside the Run's display state and never changes it. For a Run whose own review judged its Task's scope it covers the goal, the constraints and open Drift Reports, not the done-when list.

## After-merge criterion

An [acceptance criterion](#acceptance-criteria) whose result can only be seen once the change is merged. The implementer says so and the Build's review confirms the change does its part. A Build never counts it as unmet, and on landing it becomes a "Show: <criterion>" Task related to the Task, in no Mission.

## Blocking finding

A review finding that is a blocker or a major, which a Build fixes before its change lands. A finding blocks only when it names what it breaks: a stated acceptance criterion, a rule the repository states, or behaviour that worked before, meaning a regression or a security problem. One Kitman itself observed on a [Surface](#surface), such as a page that is missing, needs no such basis, and a defect an agent judged on one blocks only on a rule, such as its guide's. Any other finding is a minor, never fixed in the Build and listed in one follow-up Task.

## Review Loop

The software-engineering Kit's Loop that reviews a change and returns findings. Independent reviewers read the change and cannot modify its branch. One of them also judges whether the change does what its Task asks. Review fixes nothing itself. Build fixes what blocks in its own Run, and a person who starts a Review chooses whether its findings are posted, fixed by a Build or left.

## Tidy Loop

The software-engineering Kit's Loop that finds the code-quality improvement worth most, architecture or simplification, and makes it reviewable in one sitting, or says nothing is worth it. Given a change's head it tidies only that change's area and opens one ChangeRequest; otherwise it surveys, reports and asks whether to plan, tidy the top candidate now, or stop.

It is never a mandatory part of the Build Loop. It runs when a finished Run's offer is taken, from the CLI, or on a Schedule.

## Sweep Loop

The software-engineering Kit's Loop that lands a dependency bot's open ChangeRequests in one verified batch, closing those the batch supersedes, and leaves each update it would not batch explained. A major version bump is never batched silently.

## Release

The record of one tag published on a repository's forge, apart from the [Release Loop](#release-loop) that may cut it: its tag, version (the tag past a prefix such as `v`), whether it is a prerelease (a semver prerelease part, such as `-rc.1`, or the forge or the Run that cut it marks it one), its revision, the branch it was cut from, the previous full version, its notes and the Run that cut it, if a Run did. It also keeps, for each platform its tag was built for, the digest of each image pushed and the Run that built them; the first build's stay, and another tag on the same commit has its own. A person or another tool can publish one on the forge too.

What a Release contains is read from the repository, not claimed: the ChangeRequests whose [merge revision](#changerequest) is a commit between its previous full version and its revision, however they merged, and the Tasks linked to them. A ChangeRequest merged to a branch the revision does not reach is not in it. A full version never starts after a Release Kitman had already recorded as a prerelease; a prerelease may, where that one has a full version's tag, and then lists only what came after it. A prerelease also has what it adds to the previous prerelease of its version. Kitman records the `release.published` Event once per Release. [Loop authoring](docs/loops/authoring.md) and [Missions and views](apps/web/content/docs/missions-and-views.md#what-each-release-contains) describe how Kitman reads and announces them.

## Deploy Target

A name in a repository for where its [Releases](#release) go, such as `production` or `staging`. Using one needs no setup. A repository may list its targets in order in its settings, which views and promotion read; a Workspace owner or admin sets the list, and a [Deploy](#deploy) to a target it leaves out still works. A target may name the [Runners](#runner) that deploy to it; it then goes only to them, whoever started the Run, one deploy at a time; one that names none deploys on the personal Runner of whoever started it. A target that names Runners takes only released tags, and runs the deploy script of the tag it deploys, or of a newer released tag a person chose, never the base branch's. It has deploy files, which decide how it deploys: `.kitman/deploy`, `kitman.config.ts` with what it extends, and what `commands.deploy.files` lists. When their git hashes differ from those a person last approved for the target, or cannot be read, or the target deploys for the first time, a Workspace owner or admin approves them before the deploy starts and gets the target's [Secrets](#secret). Each such machine also records, itself, that it accepts the repository and target, and refuses any other deploy ([ADR-0126](docs/adr/0126-give-each-work-unit-its-own-access-and-deploy-where-the-app-lives.md)). What a target runs is the tag and revision of its latest Deploy that left it running one; until its first, it runs nothing Kitman knows. It is neither an [AgentEnvironment](#agentenvironment) nor a [DevelopmentEnvironment](#developmentenvironment), which are where an agent or a project runs.

## Deploy

The record of one deploy of a tag to a [Deploy Target](#deploy-target): the repository, the target, the tag and revision, the released tag that supplied the script when its target names Runners, how it ended, a detail line, when, and the Run or Event it came from. A `deployed` or `rolled_back` Deploy leaves its target running its tag, for a rollback the tag rolled back to; a `failed` or `rollback_failed` one leaves what it ran unchanged. A Loop's `recordDeploy` Step or a `deploy` Event posted to Kitman, as CI posts one, records it, and Kitman records the `deploy.finished` Event once per Deploy, and `mission.deploy_finished` once per Mission the Release that started it is attributed to. A [Kit Deploy](#kit-deploy) is another thing: it puts a Kit into an Owner. [Loop authoring](docs/loops/authoring.md#deploys) describes the Steps and Events. A deploy whose files a person refuses to approve leaves no such record.

## Release Loop

The software-engineering Kit's Loop that reads its version and the ChangeRequests merged since the last release from the repository, with no agent, one Release of a repository at a time; has its releaser Agent write only the notes; asks a human to approve them, tags and publishes through the external-effect ledger, then calls the [Deploy Loop](#deploy-loop) as a Child Run, unless told not to deploy, and reports how it ended. It uses only Steps a user's Loop can use.

## Release now

Starting the [Release Loop](#release-loop) for a Mission by hand, acting as a Milestone's close or the Mission's: Kitman records a `release.due` Event of its own for each repository the scope's Tasks merged work in, and the Run starts as the When Clause of Release that Event matches and its Team has on, for the person who asked, so it takes that clause's Input Defaults. It ships the Tasks whose merges Kitman recorded on the branch it tags, whatever the [Release Trigger](#release-trigger) says and whether or not the scope closed, and the close's own `release.due` still follows when it does, cutting the next patch once the Mission's version is out. After a Release of the same scope that published its tag and failed after it, the next one only deploys that tag, so it cuts no second version; while one still runs, it starts none. It shows what it tags, ships and deploys, and starts only the plan it showed.

## Deploy Loop

The software-engineering Kit's Loop that deploys a tag already released to a [Deploy Target](#deploy-target), `production` by default, with no new tag, and records the [Deploy](#deploy). Its guard asks before deploying a tag that lacks ChangeRequests the target runs, and deploys nothing unless someone says to; a rollback skips the guard. It holds the target while it deploys, and runs the repository's `deploy` [Repository Command](#repository-command) with no agent, or waits for a `deploy` Event from a repository with none. Given `promote`, it promotes the tag along the repository's ordered Deploy Targets up to its target, one target at a time, starting after the last that runs it, and asks before each after the first unless the Team delivers in full auto; a failed deploy stops it there.

## Release Trigger

When Release runs: `merge`, after each merge; `milestone`, once a Milestone's Tasks are all done, and once more when the Mission's are; `mission`, once a Mission's are; `drain`, once for all the merges that wait, when no Run is landing work on the default branch any more; or `manual`, never by itself. The trigger says when Release runs and nothing else: it holds no work back and picks no version, which is the Release's [Version Scheme](#version-scheme)'s. A Task in no Mission releases on merge under `milestone` or `mission`, as nothing can close: its Run keeps the trigger and layer that were set and adds why it released on merge (`fallback`, with `reason: no_mission`), and its Run page says so. Under `manual`, Conductor merges and starts no Release, even for a Task in no Mission; Kitman records no `release.due`; and a Release a ready ChangeRequest starts ends `not_due`. A Release a person starts, a Schedule fires or another Loop calls runs. The Workspace sets the default (`merge` until it says otherwise), a Team overrides the Workspace, and a Mission overrides its Team; the most specific layer that sets one wins. A Conductor or Release Run may override what it resolves to with its own `releaseTrigger`, for that Run only, as for a hotfix; a Run's own trigger is kept as it is, with no fallback. Each such Run records the trigger it used and the layer it came from (`run`, `mission`, `team` or `workspace`). A merge inside a Mission under `milestone` or `mission` starts no Release. Canceled and duplicate Tasks do not hold a Milestone or Mission open, but at least one Task must have completed.

When a Task's completion closes its Milestone or Mission under that trigger, Kitman records one `release.due` Event for each repository its completed Tasks are in (a Task's own, else its Team's default, else the one a Release Run's admission picks for its Team, else the only one its Team's other Tasks are in). It says what closed and carries no tag or version: `missionId`, `milestoneId` when a Milestone closed, even when the Tasks it ships are the Mission's, `closesMission`, `reopened: true` when a revert reopened it after the Mission's close was released, `repoBindingId`, the branch its work is on as `branch` and the branch that delivers into as `base` when the scope has a target branch, the trigger it was scheduled under as `releaseWhen`, and as `releaseScope` the completed Tasks it ships, with their Outcomes and labels for the Bump Policy. Release's `milestone` When Clause starts on one with `closesMission: false` and its `mission` When Clause on one with `closesMission: true`, so one `release.due` starts one Release, and a Mission that releases its repositories together through Release set (`release-set`, with `together`) records one `release.due` for all of them, which starts one Release set instead; an Input Default on either sets what that Release does, such as `prerelease: 'rc'` for a Milestone. Under `milestone` each Milestone that does not close the Mission releases, and the one that closes it releases with `closesMission`, even when only canceled or duplicate Tasks were left in it; a Mission with no Milestones releases once, at its close; and a Task in the Mission and in no Milestone ships with the Release that closes the Mission, not on merge. Under `mission` the Mission releases once. Milestones closed together each start a Release, and they take turns to pick a version under the repository's release claim. Once the Mission's close is released nothing reopened releases again, unless a revert reopened it. The Release runs in a shipped Task's Team whose readers can all see a private Mission, the closing Task's first. With no such Team, the Mission's and Milestone's names and the Mission's planned version are left out, so `mission-version` gives no version and the next scheme does. Tasks of a private Team that the Release's readers cannot see are always left out, and a Run's header shows only what its reader may read; its Output and Artifacts name the Milestone or Mission and its Tasks by id only. A Release keeps the trigger and layer its `release.due` was scheduled under, whichever Team it runs in. A Release for a Milestone or Mission cuts its own tag even at a revision another tag contains, so its notes and Tasks are published; only a merge's Release records that tag, wherever it came from, as its Release, publishing and deploying nothing, and ends as `already_released`.

Under `drain` a merge into the repository's default branch waits, a Task in no Mission's too, and Conductor starts no Release. Once no Run lands a ChangeRequest there, Kitman records one `release.due` for the repository, with `drain: true`, the `changeRequestIds` that waited and `releaseWhen`, which Release's `drain` When Clause starts on. While other Runs still land work, the merges wait no longer than the layer's `maxWaitMinutes`, two hours unless it says otherwise, counted from the first of them. While a Release of the repository runs they wait for it to end, whatever the time, as another could only queue behind it. A merge a Release already holds, or whose trigger has changed since, is left out. A Release a ready ChangeRequest starts ends `not_due`, as under `manual` ([ADR-0132](docs/adr/0132-release-when-the-line-drains.md)).

_Avoid_: release cadence, release schedule

## Version Scheme

How a Release finds its version: the tag before it and the next free tag for each bump. Reading a Mission's planned version is one scheme among several, and Kitman reads no version itself. Kitman ships these:

- `semver-tags` reads the tags the revision reaches on a Runner, with no agent, and takes nothing from a Mission's planned version, so under it a Mission planned for `0.11.0` gets its version from the tags.
- `mission-version` takes the Mission's planned version, a full semver version its lead or a Workspace admin sets apart from its name, which never states a version. It replaced `project-name`, which read the version from the start of the name. For a planned `0.11.0` it cuts `0.11.0-rc.N` for a Milestone that does not close the Mission, N one past the highest such tag, and `0.11.0` at the Mission's close. Once a revert reopened the Mission after its close was released, which `release.due` marks `reopened`, the first patch after the highest tagged `0.11.x` takes its place; otherwise `0.11.0` stands whatever else is tagged. A Mission with no planned version, or one the Run's readers may not see, gives none.
- `calver` counts within a period.
- `auto`, the default, is `mission-version` then `semver-tags`. So out of the box a Mission with a planned version releases candidates per Milestone and the version at its close, and any other Mission cuts the next version from its tags, with candidates only when a Team asks for a `prerelease`.

Semver from tags stands behind any scheme that gives no version, so a Release never stops for want of one. A Kit provides its own as a Layer, which a Release's `scheme` names. Release reaches versions only through it. Release numbers a candidate once it holds its repository's release claim, as the next free one after the latest tag the repository has, so Milestones closed together each cut their own, one after the other. A tag the forge then finds taken gives way to the next the scheme gives, with the approved notes naming the new tag; one the scheme gives again is never moved, and that Release fails.

## Bump Policy

How far a Release moves the version (`major`, `minor` or `patch`), from the ChangeRequests it ships and their Tasks: `outcome` by default, `minor` for a `feature` Task and never `major`. A Release's own `bump` wins over it, and a Version Scheme with no bump ignores it.

## Delivery Target

Where delivery lands: `default_branch`, each Task's ChangeRequest targets its own, its Milestone's or its Mission's [Target Branch](#target-branch), else the repository's default branch; or `epic_branch`, a sub-task's ChangeRequest targets its epic's EpicIntegrationBranch, and only the epic's own ChangeRequest goes to the default branch, and on to Release, once every sub-task is done. The Workspace sets the default (`default_branch` until it says otherwise), a Team overrides the Workspace, and a Mission overrides its Team; the most specific layer that sets one wins. A sub-task resolves it from its top-most epic's Mission and Team, not its own, whenever it was put under that epic, so it lands where its epic does. A Build, Review, Conductor, Release or Land epic Run may override what it resolves to with its own `deliveryTarget`, for that Run only, as for a hotfix: a Run's own `default_branch` goes straight to the repository's default branch, over its Task's, Milestone's and Mission's target branches; a Run passes its own override on to the Runs it calls. Each such Run records the target it used and the layer it came from (`run`, `mission`, `team` or `workspace`) as `deliversTo`, and under epic delivery its Task's epic as `epic`: the sub-task's top-most ancestor, so a grandchild lands with its grandparent, else the Task itself when it has sub-tasks. Kitman sets both; a caller's own never stand. A Task's ChangeRequest lands it only when it merges into the default branch, its own, its Milestone's or its Mission's [Target Branch](#target-branch), or a sub-task's into an epic branch above it: one merged into any other branch, as an earlier Run's, leaves the Task undone, and Conductor releases nothing. A write Run given as `branch` the branch an earlier Run in the repository worked on, whatever its name, starts from its head and merges into the base that earlier Run had, unless that was another Run's branch too, else into its delivery target; Kitman rewrites the Run's `branch` to that target. A `branch` no Run worked on, as Plan's integration branch, is the base to merge into. A ChangeRequest into a Task's own epic branch moves none of that Task's milestones, though its branch name links the epic, so the epic is done only once its own ChangeRequest merges into the default branch. A sub-task that lands on an epic branch holds its Milestone and Mission open for `release.due` until its epic is completed, unless its merged ChangeRequest targets another branch, as a Run's override to the default branch does, or it names a target branch of its own. A write Run on a Task names its branch from its Team's branch templates: the standard template for a Task landing on the default branch, the isolated child template from the epic branch for a sub-task under epic delivery, and the epic branch itself for Land epic. A name an active Run or open ChangeRequest already holds gets `-2`, `-3` and so on. The epic and isolated child templates may not name a branch inside another, as git cannot hold `feature/KIT-1` and `feature/KIT-1/KIT-2` at once.

_Avoid_: merge target, landing branch

## Target Branch

The branch a Mission's, a Milestone's or a Task's work merges into, such as `release/next`: one name, used in each repository its Tasks work in. Unset on every layer, the work merges into each repository's default branch, as before. Each layer's branch is made from, and delivers into, the next layer's: a Milestone's into its Mission's, a Mission's into the repository's default branch. A Task's own, such as a maintenance line `release/1.x`, is a destination and delivers nowhere; it is made from its Milestone's or Mission's, else the default branch. A Run in a repository starts from its base branch, and its ChangeRequest targets it, taken from the first layer that names one: the Input's `branch` (`input`), as a launch from a checkout fills it; the target of the ChangeRequest it continues or reads (`change_request`); its epic's branch under epic delivery, for a sub-task that names no target branch of its own and for the epic Task itself, whose own target branch its epic branch is made from (`epic`); its Task's own target branch (`task`); its Milestone's (`milestone`); its Mission's (`mission`); else the repository's default branch (`default`). The Task, Milestone and Mission layers do not apply when the Run's own `deliveryTarget` is `default_branch`, a hotfix, or the repository is a plain git remote, where Kitman cannot make branches. The Run records the layer, and its page and `kitman run show` name it. A Run that starts from a target branch is told it as the Input's `targetBranch`, and before its first Step Kitman makes it from the next layer's when it is missing, making that one first when it is missing too; an epic branch is made from its epic Task's target branch, and the epic's ChangeRequest targets it. Plan's integration branch starts from, and delivers to, the Run's base branch, so the target branch too, in each repository its tickets work in, where Kitman makes the target branch first. A launch from a checkout fills `branch` only for a Loop that writes, so a Release started by hand tags the default branch. A merge into any of a Task's layers' branches lands it. `release.due` for a Milestone that names a branch carries it as `branch` and the branch it delivers into, its Mission's or else the default branch, as `base`; for a Mission, including the version its last Milestone's close cuts, or a Milestone that names none, the Mission's target branch and the default branch. A Task whose own target branch is neither the branch a Release tags nor its Milestone's is left out of it; when none of the last Milestone's Tasks in a repository is left, the Mission's version is cut there from the Mission's other Tasks. Release binds `branch`, so it gates and tags that branch's head. A Run given a Milestone's or a Mission's branch as `branch`, or else as `source`, is told the branch it delivers into as the Input's `deliversInto`, which Kitman sets and a caller's own never stands; it is the field a landing Loop reads when given no `target`. Kitman keeps a Mission's, a Milestone's and an epic's own branch up to date by itself with a [Branch Sync](#branch-sync). Setting or clearing a target branch, or moving a Task to another Milestone or Mission, moves no open ChangeRequest and no merged work: only Runs admitted after it take it. Set a Mission's under **Settings → Delivery and releases** or on its page, a Milestone's while editing it on its Mission's page, and a Task's in its properties; or with `kitman release mission <mission> branch`, `kitman release milestone <mission> <milestone> branch` and `kitman release task <task> branch`, each taking `[<name>|none]`; or with Code Mode's `missions.targetBranch`, `missions.milestoneTargetBranch` and `tasks.targetBranch`.

_Avoid_: release branch setting, project base, milestone base

## Branch Sync

Taking the branch a Mission's, a Milestone's or an epic's own branch is made from into it, so that work starts from recent code. Kitman looks once an hour at each such branch of an active Mission, of its Milestones with an open Task, and of open epics, whether or not a Run or a PM works there. When one is behind it records `branch.behind`, which starts the software-engineering Kit's Loop `sync-branch`. A clean merge is pushed with no agent and no person. A conflict is settled by an agent in the Loop `settle-branch`, on a branch of its own, and lands through the repository's checks and Conductor; so does a clean merge the forge refuses to have pushed. Where the forge squashes or takes no merge commit, the branch it was settled on is merged in after. Only when that fails is the Mission's lead asked, once. A sync that failed three times in a row, or whose Run was stopped, is left to a person too. What is left to them is tried again once they merged it, or once a PM is turned on or the Mission is active again, which also makes every branch due. A Run that starts from such a branch, or is given it as `branch`, waits before its first Step until each branch beneath it and it were synced within the hour, the deepest first, for up to a week, and says so. The Mission's page shows how each branch stands. A Task's own target branch, such as a maintenance line, is never synced, and a plain git remote has none.

_Avoid_: rebase, catch-up, integration sync

## Land Epic Loop

The software-engineering Kit's Loop that works on an epic's own branch under epic delivery, never force-pushing it. Conductor calls it after each sub-task's ChangeRequest merges into the epic branch: it merges the default branch in, so the epic branch keeps up with it, and once every sub-task is done opens the epic's ChangeRequest to the default branch and calls Conductor, which merges it and starts Release. A Run's own merge moves its Task at once, so the Land epic that follows sees that sub-task done. `epic.ready`, which Kitman records when the last open sub-task closes however it closed, starts it too. One Run works an epic branch at a time: its admission takes the epic's row lock, and Conductor calls again, every ten minutes up to six times, while another Run holds the branch, unless that Run saw every sub-task done and so lands the epic itself.

## Backport Loop

The software-engineering Kit's Loop that applies a merged ChangeRequest's change to another branch, given as `{ mergedChangeRequestId, branch }`: it starts from `branch`, cherry-picks the change with `applyChange`, verifies it, opens a ChangeRequest into `branch` that names the original and is linked to its Tasks, and calls Conductor to land it. A branch that already has the change ends it as nothing to do, and a change that is not merged or was reverted is not applied. After each merge Conductor offers a Backport for each other **live branch** of the repository: the target branch of an open Mission or Milestone with a Task of the Run's Team in the repository, or a branch other than the default one with a Release cut from it since anything last merged from it into the branch the change merged into. None starts unless a person takes the offer, or Conductor's `backportTo`, which a Team sets with an Input Default, names the branch.

_Avoid_: cherry-pick Loop, hotfix propagation

## Land Loop

The software-engineering Kit's Loop (`land`) that delivers one branch, its `source`, into another, its `target`, else the branch `source` delivers into, else the repository's default. It opens the ChangeRequest between them, or continues on the open one, its description listing the merged ChangeRequests it carries by forge reference and naming no Task, and calls Conductor to merge it, or with `hold` to get it level, green and approved and stop. It ends `landed` with the merge revision, `ready`, `nothing`, `elsewhere` when another Team holds the ChangeRequest, `busy` while another Run works `source`, or `needs_you`; none fails the Run.

## Firewatch Loop

The software-engineering Kit's Loop a monitoring Connection's alert starts through a When Clause. It finds or makes the alert's Bug Task by fingerprint and folds repeats into the Run already investigating it. An agent investigates under the investigation Outcome to a conclusion with its sources and the telemetry it could not reach. A Question offers a Build with the bug Outcome, defaulting to Not now. It uses only Steps a user's Loop can use.

## Research Loop

The software-engineering Kit's Loop for the investigation Outcome, and the Investigation Task Type's default. An agent using the `research` skill investigates the Task's question against primary sources and writes a report that cites them. Kitman attaches the report to the Task and posts its summary to the Task's timeline. The Research Loop needs no Mission, and reads the Task's repository when it has one. It uses only Steps a user's Loop can use.

## Design

The approved picture of what a plan's UI work should look like: one self-contained HTML [Run File](#run-file) that shows every affected screen on desktop and mobile, with its empty, loading and error states, and names any change to the design system itself. The Run File is the design; a claude.ai artifact of it is a private copy for viewing and comments. A Design has revisions, and only an approved one is carried by tickets ([ADR-0123](docs/adr/0123-design-before-the-tickets-and-approve-the-design-in-kitman.md)).

_Avoid_: mockup, preview, prototype (for an approved Design), artifact (without "claude.ai")

## Design Loop

The software-engineering Kit's Loop that makes a [Design](#design) and gets it approved. Plan calls it as a Child Run when the spec's UI work needs a design, before it writes the tickets, and a person can start it on its own. It makes one proposal, or variants when asked, and revises until the Design is approved or someone chooses to continue without one ([ADR-0123](docs/adr/0123-design-before-the-tickets-and-approve-the-design-in-kitman.md)).

## Design Approval

The decision that makes a proposed Design the approved one: approve, request changes, or continue without a design. Its mode says who decides: `person`, the default, waits for a person with no timeout and no default answer; `pm` lets the [PM](#pm) answer and hands on to a person when it cannot; `auto` approves the proposal without asking. The mode is an Input of the Design Loop, so a Run, Mission, Team or Workspace can each set it ([Input Default](#input-default)).

## PM Loop

The software-engineering Kit's Loop a [PM](#pm) runs as: one Run for a Vision, or for a Mission driven on its own, that waits until an Event needs it, such as a Run failing, asking a Question or going idle, a Task completing, a Release finishing or a Vision measure moving, and drives each active Mission as a Child Run. When a Task's landing stops, it reads why and picks the next move itself: try again, from a fresh merge of the base branch or not, rebuild once, wait until a cause outside the Task's code is gone, or park it; it asks a person only for what cannot be undone, changes the agreed scope or spends beyond what it may. A non-converging Task is narrowed and rebuilt once, then taken over by a further Child Run if a person asked for it, or parked in Backlog with a note and the `Parked by PM` Label if not, where it stays until someone moves it on. A Task Kitman itself failed is parked behind a blocker Task, `Kitman bug: <error class>`, one per fault in the Mission, whose bug the PM sends as [Kitman Feedback](#kitman-feedback) or asks the lead to, and is moved back to pickup once the running Kitman contains the fix. The PM never edits code itself. It uses only Steps a user's Loop can use.

## Kitman Feedback

What a person or an agent tells Kitman about Kitman itself: a `bug` or an `idea`. Kitman, not the sending Workspace, owns it, triages it in its own Workspace, shows its status to whoever sent it and tells them how it was resolved. An agent's bug carries only the Run data that shows Kitman failed, redacted to Kitman's version, the error class, the kinds of Step and Harness, and Run ids, never code, prompts or Secrets. A person's bug carries their own description, with that Run data when it concerns a Run; one with no Run, such as a page that broke, is triaged as reported. A cause the data does not show is marked suspected. Bugs with the same fingerprint fold into one Bug Task, which counts the Workspaces that hit it, and a Mission a bug blocked is woken when its fix is released. An idea is a person's own words; an agent sends no ideas, and drafts one in its Workspace for a person there to send. Before a person's bug or idea leaves their Workspace, they see exactly what will be sent; nothing from the Workspace is attached on its own ([ADR-0111](docs/adr/0111-send-kitman-feedback-through-the-control-plane.md)). An agent sends bugs from a Workspace on Kitman's cloud unless the Workspace turns that off, and from a self-hosted one only once it turns it on; a person sends Feedback whenever they choose.

_Avoid_: defect report, bug report, telemetry, crash report, feedback (for review comments or context relevance)

## Delivery Owner

The human Actor responsible for decisions and final handoff on one Run. An explicitly launched Run is owned by the human who launched it. An Event- or Schedule-started Run is owned by the Loop's owner, unless its Task has an assignee, who then owns it. A Run started by agent pickup is owned by the human who moved the Task into the pickup state, the human a delegated tool moved it for, or the owner of the Run whose agent moved it; when other automation moved it, its assignee, else its human creator, else the owner of the Run that created it owns the Run. A held Task released by its last blocker is owned as its move into the pickup state would have made it.

## ActionableQualityFinding

A bounded code-quality finding whose evidence meets a Loop phase's declared action threshold and whose correction stays within the Loop's authority. Advisory or speculative observations remain evidence but do not prevent convergence.

## ImprovementBranch

A Run-owned provider branch that accumulates verified code-quality improvements for one target branch and delivers them through one ChangeRequest. Target or authorized ImprovementBranch movement invalidates stale findings and verification; convergence requires conflict-free delivery against the latest observed target revision, while semantically ambiguous conflicts require human resolution.

## QualityConvergence

A stable Loop phase outcome where two consecutive scans of the same repository revision produce no ActionableQualityFindings. A recurring semantic finding indicates no progress rather than convergence, while repository revision movement invalidates the prior scan pair.

## BranchImprovementRun

A Code Quality Improvement Run holding the exclusive active improvement claim for one RepoBinding and target branch. It owns one ImprovementBranch and ChangeRequest, remains durable across retries or human waits, and prevents competing runs from healing against each other; after reaching review it continues healing target or review movement until provider-confirmed merge or authorized cancellation, and is not a separate execution resource from Run.

## Kit Deploy

Putting a Kit from a repository into an Owner with `kitman deploy`: the repository is a plain TypeScript project with `package.json`, a lockfile, and `kitman.config.ts`, whose default export is `defineKit`. Loops are where a Kit's code is; everything else it declares is data. Loops and Agents exist only in Kits, except a [Written Loop](#written-loop), which exists in its parent Run; the other records may also be made by people in Kitman.

A Kit is built where it is deployed from, such as a CI pipeline or a developer's machine, never on a Runner: its dependencies are installed, its Loops' checks run, and `kitman.config.ts` is bundled into one self-contained module, its SDK and Effect included, with what it declares read out as data. The Kits it `extends` are built in, and the files of its skills, instructions and plugins are copied in from wherever they come from. Kitman stores the bundle by its content digest with that data and the repository and commit it came from; Runners and `kitman sync` only load bundles and fetch nothing else.

A Kit is versioned as a whole, and deploying it replaces its current version in one Owner: a Team or the Workspace. An Owner may hold several Kits, such as its configuration and the Kits it installed, but a Loop or Agent id belongs to one Kit per Owner. A Team's Kit declares only Loops, Agents, and Schedules; Workspace records such as Task Types and Workflows belong to a Workspace's Kit.

A Kit owns each record it declares, under the record's key in `kitman.config.ts`; a name is only for display. A deploy creates, changes, and removes what the Kit's declarations changed, adopts an unowned record with a declared record's name, and never touches records made outside a Kit. People may still edit a Kit's records in Kitman; the deploy plan shows that as drift, and the next deploy puts the declared value back. A deploy applies in one transaction against the version it was planned from, so it switches everything or nothing, and Runs already going keep the bundle they were admitted with.

Deploying is activating: once a version is deployed, its Loops start on their When Clauses and Schedules, and those Runs act for whoever deployed it. Any member of a Team may deploy to it; deploying to the Workspace takes a Workspace owner or admin, or a Deploy Binding one of them made. `kitman dev` builds a working tree as a version in no layer, which only the person who built it can run, on their personal Runner.
_Avoid_: Package, LoopSource, LoopBundle, Loop version, config repo, Loop activation

## Primitive

A small, typed, independently maintainable building block used to compose larger Kitman automation. Loops, Steps, Harness selectors, SandboxBackends, DevelopmentEnvironments, AgentEnvironments, ContextPacks, and RunnerWorkspaceCache policies should behave like primitives: stable identity, typed inputs and outputs, explicit capabilities, versioning, provenance, ownership, safe observability, and lifecycle state.

Primitives compose by references, selectors, bindings, policies, and overlays rather than by copying implementation. Composition resolves into immutable execution snapshots so users can customize behavior without losing auditability, repeatability, or upgrade paths.

Primitive definitions should be boring to operate: they have schema validation, compatibility checks, deprecation state, redacted diagnostics, and a clear owner. A primitive can be authored by Kitman, a Kit, a Workspace, a package, or Git, but execution should always see the same resolved snapshot shape.

Customization should be additive. Users can bind different inputs, select profiles, override allowed policy fields, or pin a different primitive version, but they should not need to fork a whole Loop or duplicate a whole Step to change one parameter.

## Step

A named piece of work a Loop program asks for when it reaches it: agent work (an agent the Loop calls, as `implementer('fix', { prompt, output })` with `implementer = agent('implementer')`), a Question for a human (`ask`), a Child Run (`call`), or an Event (`waitFor`). The name is its identity. It is stable within a Run, different from every other Step, and how replay finds what the Step already did, so a Step inside a list is named after its item, never its position. AI is how a Step's agent works, not a kind of Step.

A Step may be built of other Steps: a Kit or a Loop defines it with `step`, and it runs inside the same Run, ending in a tagged result or a tagged error, and a Layer can replace it. A part that only makes sense inside a Run is such a Step; a part worth starting alone or replacing for a Team is a Loop called as a Child Run. Kitman's own defined Steps live in the SDK when they need only the Steps Kitman lends, and in a Kit when they call that Kit's Loops; for them the first place wins, even for a Step only one Loop uses. A defined Step outside Kitman lives in its author's Kit ([ADR-0102](docs/adr/0102-keep-a-loop-as-code-built-of-steps-it-defines-and-read-its-outline-from-the-source.md)).

_Avoid_: AI Step, step graph

## Agent

A reusable, versioned persona describing how an Agent should perform a class of work. An Agent contains its purpose and role instructions, typed input and output contracts, required skills and tools, harness and model selectors, DevelopmentEnvironment and AgentSandboxPolicy requirements, authority limits, budgets, timeout and retry policy, concurrency and retention defaults, and evidence or reporting requirements.

An Agent gets the setup of the Kits its Run's Owner installed and adds its own role instructions and execution policy. Resolution produces an immutable execution snapshot with source provenance and deterministic precedence.

An Agent does not contain credentials, secret values, or mutable runtime state. At Step start Kitman resolves the Agent with the authorized execution context. The same Agent may be referenced by a Step, human launch, API/SDK/MCP/CLI one-off operation, or StepAttempt.

A Runner supplies the runtime host. Authentication is resolved privately by the runtime adapter and is not part of the Agent product resource.

An Orchestrator Agent is a reusable Agent invoked by a Loop, such as the [PM](#pm) for the Runs in its Missions, to answer eligible questions, request context, delegate work, or escalate uncertainty to a human. It is event-driven rather than an immortal harness session. Policy, responder authority, evidence sufficiency, and response-schema validation decide whether its answer may resume waiting work; confidence alone is not sufficient, and human-only approvals or authority expansion cannot be delegated to it.

## Model Profile

Target design ([ADR-0145](docs/adr/0145-choose-among-declared-choices-by-typed-rules-and-record-why.md); not yet shipped): a named Harness, model, and optional effort that a Workspace or a Team keeps, such as `opus`, `neon`, `sol`, or `astra`, so that moving to a new model version is one edit. Every edit is a revision. A Profile is checked against the models Runners report for its Harness; one that no online Runner offers is kept with a warning, not refused. Agent Rules and Experiment arms name Profiles, and a [Choice Record](#choice-record) names the Profile revision it expanded.
_Avoid_: model alias, preset

## Agent Rule

Target design ([ADR-0145](docs/adr/0145-choose-among-declared-choices-by-typed-rules-and-record-why.md); not yet shipped): a Workspace's or a Team's change to how its Agents run, kept in Kitman rather than in a Kit. It has a `match` that selects Steps by Agent, role, or Loop and by [Facts](#fact), and a `set` that patches the Agent's candidates (Model Profiles or full choices), effort, skills, and instruction sections. A rule whose match names no Agent applies to every Agent in every Loop; one whose match names no Facts is unconditional. A rule never changes an Agent's network, sandbox, or tools, which stay with Kits, and never bypasses the training-data consent gate in [ADR-0117](docs/adr/0117-offer-an-opencode-model-only-where-its-provider-is-signed-in.md). Agent Rules evolve the flat `role` and `role:domain` `overrides` currently shipped in [Workspace Model Routing Policy](#workspace-model-routing-policy) (`organizations.metadata.modelRouting`), keeping the shipped dynamic baseline ([ADR-0114](docs/adr/0114-route-agent-steps-dynamically-across-enabled-harnesses-and-models.md), [ADR-0122](docs/adr/0122-build-with-the-family-a-subscription-gives-most-of-and-keep-the-planning-model-for-planning.md), [ADR-0135](docs/adr/0135-review-code-with-sonnet-and-plans-with-opus.md))—including no Google model routed for reviews unless a rule, `overrides` entry, or Kit pin names one. At Step start every matching rule applies in a fixed order: the shipped dynamic routing defaults and Kit's Agent (or Kit pin), the Workspace's unconditional then conditional rules, the Team's unconditional then conditional rules, an active [Experiment](#experiment)'s arm, and any explicit Step or Run override; a later field wins, and no rule wins by being more specific. A Kit upgrade never removes a rule; one that names an Agent or skill the Owner's Kits no longer provide is flagged. Every edit is a revision. An Agent's fallbacks are candidates written in its Kit.
_Avoid_: Router

## Fact

Target design ([ADR-0145](docs/adr/0145-choose-among-declared-choices-by-typed-rules-and-record-why.md); not yet shipped): a typed, namespaced value Kitman knows about a Step, such as `task.type`, `step.attempt`, `work.paths.planned`, or a [Classifier](#classifier)'s tag, or `unknown` when Kitman does not know it. Agent Rules and Experiments match on Facts with a closed set of typed operators; a predicate on an unknown Fact is false unless it asks for `unknown`. Facts decide the preferred order of an Agent's choices when its Step starts; quota, OpenCode provider logins ([ADR-0117](docs/adr/0117-offer-an-opencode-model-only-where-its-provider-is-signed-in.md)), Harness Holds, and what a Runner offers only skip choices when it is claimed. A provider that trains on what it is sent stays out at every layer until a Workspace admin accepts it.

## Classifier

Target design ([ADR-0145](docs/adr/0145-choose-among-declared-choices-by-typed-rules-and-record-why.md); not yet shipped): a Workspace's or a Team's mapping from [Facts](#fact) to a closed set of tags, such as `area: frontend | backend | devops | design` or `complexity: trivial | normal | deep`, which Agent Rules then match. It says whether a Step gets one tag or many and describes each tag in a line. Its stages are tried in order and the first that does not answer `unknown` decides: `human`, a person's tag on the Task or a correction; `static`, patterns over paths, Task Types, and labels; `model`, a toolless `classifier` Agent that reads the inputs the Classifier declares and answers from its tag set. A model stage is `live`, where its tags route, or `shadow`, where they are only recorded. It may be shown human-tagged related Tasks as examples, but nearest neighbours never decide a tag. An answer of `unsure`, an invalid answer, or a classification that could not finish while its Step waited is `unknown`, and the [Choice Record](#choice-record) says why.
_Avoid_: router, tagger

## Experiment

Target design ([ADR-0145](docs/adr/0145-choose-among-declared-choices-by-typed-rules-and-record-why.md); not yet shipped): a Workspace's or a Team's trial of two or more arms on the Steps its match selects, each arm an Agent patch such as another Model Profile, effort, skill, instruction section, or Classifier revision. Its design is `replay`, which reruns recorded attempts on their stored prompts and heads; `paired` or `shadow`, a second attempt on the same input that no Loop waits on, that gives way to live work, and whose Output never enters the Run; `split` or `canary`, which divide live work between arms; or `bandit`, which shifts live work between arms by fast [Signals](#signal). Its unit is a Step, a Run, or a Task, and a unit keeps its arm. It has its own error rate, 5% unless the person who starts it chooses another, at which its verdicts hold across all its measures, arms, and looks. It stops by itself when its verdict is known. A verdict opens a [Proposal](#proposal) to revise an Agent Rule or a Model Profile; an Experiment never changes them itself. An Owner runs one Experiment at a time over any Step; where a Team's and its Workspace's overlap, the Team's applies.
_Avoid_: A/B test, trial

## Signal

Target design ([ADR-0145](docs/adr/0145-choose-among-declared-choices-by-typed-rules-and-record-why.md); not yet shipped): a typed measurement attached to a StepAttempt, Step, Run, or Task once it is known, such as tokens, price, latency, whether a choice served, holds hit, attempts to serve, rounds to green, a CI result, an [Alignment](#alignment) verdict, a ChangeRequest merged or reverted, rework, a Review finding fixed or dismissed, or a Classifier's agreement with a person's correction. Experiments and Agent reports compare Signals by Harness, model, and effort. A Signal is not an [Outcome](#outcome), which is the kind of result a Run has to prove.
_Avoid_: outcome, metric, score

## Choice Record

Target design ([ADR-0145](docs/adr/0145-choose-among-declared-choices-by-typed-rules-and-record-why.md); not yet shipped): the immutable receipt on a StepAttempt of how its Harness, model, and effort were chosen, expanding the currently shipped `StepRoutingProvenance` ([ADR-0114](docs/adr/0114-route-agent-steps-dynamically-across-enabled-harnesses-and-models.md)). It holds the concrete choice, the Agent Rules and Model Profile revisions that applied, the Facts seen, each Classifier's provenance (its revision, the stage that decided, and for a model stage the model, the tentative tags, and how long the Step waited), the Experiment arm, and the choices skipped at claim and why. `kitman run explain` and a Run's "why this model" read it.
_Avoid_: selection log, routing trace

## Harness

The coding agent selected for an agent-backed Step, such as Pi, Codex, Claude Code, OpenCode, or Antigravity. A Harness is responsible for running model-facing work under Kitman's Step contract and returning a stable typed result. Harness-native sessions, runs, and traces are implementation details unless Kitman explicitly stores safe references to them.

A Runner offers each supported Harness it finds installed and logged in (Pi, Claude Code, Codex, OpenCode, and Antigravity), minus any Harnesses or models disabled in its Runner settings. OpenCode signs in to many providers, so a Runner also reports which ones it is signed in to, and only such a Runner is offered an OpenCode choice for that provider's models ([ADR-0117](docs/adr/0117-offer-an-opencode-model-only-where-its-provider-is-signed-in.md)). Unless a Step override, Workspace override, or custom Kit pins a Harness or model, Kitman routes each agent Step dynamically across the Workspace's enabled Harnesses and models using its `role`, `domain`, `effort`, and the Workspace's [Model Routing Policy](#workspace-model-routing-policy) ([ADR-0114](docs/adr/0114-route-agent-steps-dynamically-across-enabled-harnesses-and-models.md), amending [ADR-0067](docs/adr/0067-run-agents-on-the-harness-the-runner-has.md)). Each StepAttempt freezes its ordered choice chain and `StepRoutingProvenance`, claims on a Runner able to serve the best unheld choice in the fleet, and records skipped choices and why. Each new attempt chooses again; an attempt that resumes stays on what it launched. Under the accepted target design in [ADR-0145](docs/adr/0145-choose-among-declared-choices-by-typed-rules-and-record-why.md), [Agent Rules](#agent-rule) and [Model Profiles](#model-profile) evolve Workspace `overrides` and [Choice Records](#choice-record) expand `StepRoutingProvenance`.

A Step gets the Run's Kit setup, not the operator's. Pi runs each attempt in an agent directory of its own under the attempt's config directory: it holds Kitman's MCP servers, the operator's login, copies of their model lists, and their default model, per-model thinking levels and proxy. The skills, extensions, MCP servers and instructions in the operator's Pi directory stay out, and so do the repository's `.pi` files. Under `docker` the attempt carries none of the operator's files, only Kitman's MCP servers, and under `srt` it carries no login, only references to the Runner's provider keys. Nothing Kitman launches Pi with is written to the worktree. OpenCode runs each attempt on a config directory of its own in the same way, so the model pins, agents, MCP servers and instructions in the operator's OpenCode config stay out, and it may use only the provider the Step was routed to.

A Step's copy of the login has no OAuth refresh tokens, because only processes that share Pi's lock beside the operator's `auth.json` may refresh. The Runner renews it instead, so a Step can outlive any one access token: before the attempt and then every minute, it refreshes a token with under 15 minutes left using the operator's own Pi, and replaces the Step's copy. That copy sits in a directory of its own outside the agent's writable paths, and the agent directory holds a link to it, so the Runner never writes where a sandboxed agent can. Under `host` no path is closed to the agent, which already runs as the operator. Pi tries to renew a token itself with 5 minutes left, which fails without a refresh token, so if the Runner's renewal has not worked by then the Step can fail on a token that has not yet expired. The agent can write Pi's session files, so the Runner reads one only when it is a plain file really inside the attempt's config directory. A Claude subscription is never copied, swapped or renewed: Claude Code alone gets its owner's `CLAUDE_CODE_OAUTH_TOKEN` from the Runner's environment, unchanged, and an `anthropic` OAuth login is left out of Pi's and OpenCode's copies ([ADR-0117](docs/adr/0117-pass-a-claude-subscription-login-unchanged-to-claude-code-alone.md)). Antigravity's Google login is in the OS keyring, so it runs only in `host`: each attempt gets a home of its own, linking the operator's entries but `~/.gemini` and `~/.agents`, which hold the Run's Kit setup instead.

Harness is distinct from SandboxBackend and Agent Backend. For example, one Step can run Pi in an `srt` sandbox and a later review Step can run Codex in `docker`, both through herdr, against the same Run and delivery artifact. Agent frameworks that orchestrate their own steps, such as Flue, are not Harnesses: a Loop's program is the orchestration.
_Avoid_: Flue package Step

## Workspace Model Routing Policy

A Workspace's policy for Dynamic Model Selection, stored under `modelRouting` in `organizations.metadata` ([ADR-0114](docs/adr/0114-route-agent-steps-dynamically-across-enabled-harnesses-and-models.md)). With zero configuration, every Runner-enabled Harness participates using `@kitman/core`'s curated Model Catalogue, `best` posture, and cross-vendor review enabled. Workspace admins may disable Harnesses or models, add custom/BYO models, set the posture (`best`, `balanced`, `budget`), toggle cross-vendor review, or declare explicit `role` / `role:domain` overrides that take precedence over Kit pins. An override for `planner` also covers `pm`, and one for `reviewer` also covers `plan-reviewer`, unless that role has its own. A model belongs to a family, such as Opus, whatever subscription or version serves it; cross-vendor review prefers another vendor only among models of the same tier ([ADR-0122](docs/adr/0122-build-with-the-family-a-subscription-gives-most-of-and-keep-the-planning-model-for-planning.md)). Kitman routes no code or plan review to a Google model unless an override or a Kit pin names one ([ADR-0135](docs/adr/0135-review-code-with-sonnet-and-plans-with-opus.md)). A provider that trains on what it is sent, such as OpenCode's Google AI Ultra plan, gets no Step until an admin accepts it here, whatever names it ([ADR-0117](docs/adr/0117-offer-an-opencode-model-only-where-its-provider-is-signed-in.md)). The accepted target design in [ADR-0145](docs/adr/0145-choose-among-declared-choices-by-typed-rules-and-record-why.md) evolves this policy's `overrides` into revisioned [Agent Rules](#agent-rule) and [Model Profiles](#model-profile) and expands `StepRoutingProvenance` into [Choice Records](#choice-record); until those entities ship, this policy remains the active mechanism.

## Harness Hold

A Runner's record that one Harness, with one model or with the Harness's own, cannot run there until a time. A Runner reports it when the Harness fails to start, or its provider will not serve it: a usage limit or spent quota, a rate limit the Harness stopped retrying, or a refused login. It reads that from the error the Harness records in its session, as Claude Code, Codex, OpenCode and Pi each do, with the usage-limit reset Claude Code names, or the plan reset or retry time OpenCode names, as the hold's end, or, for a Harness that stopped in its error state, from the last error its own log recorded, as Antigravity's says it is not logged in or its quota is spent until a reset it names. Pi retries rate limits by itself, so its rate limit counts only once the attempt ends on it. Other errors, in the agent's own work or a provider's, hold nothing. Kitman then fails the attempt, saying which Harness and model it held, why and until when, and starts a new attempt of the Step without settling it. That attempt's claim skips held choices on that Runner, recording the reason and the hold's end, so the Step launches its next choice. A choice whose provider would not serve the Step is passed over in the Step's later attempts, on any Runner, until its quota's known reset: the latest a Harness reported to that Runner, never the end of a hold that stands in for one or that another reason set. Once no choice is left to try, the Step waits for the earliest known reset, or for the Runners' own holds on that choice when they all end later, and then tries that choice again on the Harness and model that reset, whatever a Runner's default Harness. Kitman wakes the Workspace's Runners at each reset, and the Run shows that it waits on quota and until when, also while no Runner is online. The Step fails, with the provider's error in its summary, when no choice has a known reset or the wait would run past its time budget, which it counts toward, as when the Runners hold its untried choices that long. A choice that names no Harness stays on a Runner's default it was refused on; a refusal of a choice that names one, on another Harness, leaves it to try. A Step whose every choice is held for other reasons waits, holding back no other Step, until a hold ends or its time budget runs out. A hold lasts until the time the Harness reported, when that is within 8 days, and otherwise 30 minutes; a later report never shortens it, and a quota refusal that names no reset leaves a hold that knows one as it is. When it ends, Kitman wakes the Workspace's Runners to claim what it held back. The Runner's page and `kitman runner holds` show its holds, why and until when, and the Runner's manager can clear a Harness's holds, as after logging it in again, which ends them at once. Holds belong to one Runner: another Runner, even one on the same account, finds out for itself. Attempts ended by a hold do not count toward any attempt limit, and neither do attempts whose Runner stopped responding, though a Step lost on 3 different Runners, or 20 times, fails as one that may be what stops them. In docker, where a Harness logs in only with the Step's Secrets, a start failure in a Step with none of the Secrets its Harness signs in with is that Step's own, and so is whatever its provider refuses those Secrets: nothing is held on the Runner, and only that Step passes the choice over in its next attempts, on any Runner. It waits for a known quota reset, or fails, as with any choice passed over. A Harness that loses its login while it runs, such as Claude Code whose token an operator's own session revoked by refreshing it, is not held: Kitman fails the attempt, saying the Harness lost its login, and starts the Step again on a fresh login, at most 3 times; after that, or at once in docker, the Step passes the choice over as one whose login was refused. A refusal that comes after the agent submitted its Output ends nothing: the attempt delivers the Output.

## Agent Backend

The port through which a Runner runs one StepAttempt's Harness inside a SandboxBackend and observes it until the agent submits its Output or stops. An Agent Backend advertises the SandboxBackends it can enforce and refuses a StepAttempt whose sandbox it cannot enforce, so every backend honours the same sandbox contract. herdr is the only Agent Backend: each StepAttempt's Harness runs in a herdr-core terminal, where people can watch and steer it. A personal Runner uses its owner's default herdr-core session, so the owner sees every Run's agents among their own terminals, and in herdr-app each Run as a space; a shared Runner keeps a session of its own ([ADR-0082](docs/adr/0082-run-agents-in-herdr-core-terminals.md)). Agent work runs only through an Agent Backend.

A turn ending is not the agent stopping: a Harness can wake its agent by itself, as when a background command exits. An agent that goes idle with no Output gets a bounded time to go on, is told to submit, and fails with `output_missing` only if it stays idle after that. A Harness whose terminal stays in its `error` state for that time, as Pi after its provider refused it, is not told to submit: its attempt fails with `harness_error`, and its Transcript records what the Harness said of the error: its session's last error step and the errors its own log ended with, when it has them. A refusal in its session, or in the last error its log recorded, holds the Harness as before. Otherwise the Step starts once more on the same choice, on a new session from its workspace; a second error state on that choice passes it over for that Step, and holds nothing on the Runner.
_Avoid_: LoopStepRuntime, agent runtime kind

## Run

One execution of a Loop, started by an Event. A Run has a Task only when its starting Event refers to that Task; a Task cannot be attached later. A Run has a Mission when its Task is in that Mission, or when the Release scope it records is that Mission's; its repository plays no part, so a Run with no repository can have one and sharing a repository gives a Run none. Its orchestration journal lives in the control plane, so any eligible Runner can carry it on (see Loop Execution Boundary).

A Run is shown as its [Loop Outline](#loop-outline), as a vertical list, with the Steps its journal says it has reached laid over it, so what is ahead shows too. Columns drawn from its journal remain for the dependencies between a Plan's Child Runs, and for a Run of a Loop built before outlines. A Plan Run that implements its plan shows each ticket once, in its wave's column. Every surface shows the same display state for it: queued, running, paused, needs you, blocked, failed, stopped, succeeded or partial ([ADR-0072](docs/adr/0072-draw-a-run-as-the-steps-it-reached.md), [ADR-0102](docs/adr/0102-keep-a-loop-as-code-built-of-steps-it-defines-and-read-its-outline-from-the-source.md)). A completed Run whose output lists `unsettled` items shows partial, whichever Loop it ran, and so does every Run above it, unless a later Child Run of the same parent and Loop on the same ChangeRequest supersedes it.

A paused Run is still going: Runners are offered none of its or its Child Runs' work until it resumes, and nothing is canceled, so a live agent Step finishes and the journal is kept. A stopped Run is canceled, and resuming it retries its unfinished Steps from their checkpoints.

_Avoid_: bound Run, unbound Run, ad-hoc Run

## Transcript

The kept record of one StepAttempt's agent session: its normalized messages, tool calls and results, files read and changed, Questions, steers and lifecycle events, never the terminal's raw bytes. The Runner streams it as the agent works, and while it runs keeps sending what an outage held back after the attempt ends, up to the relay's limit on unsent entries; Kitman relays it live to people watching and stores it in the same order, with the values of the Secrets the Work Unit received removed. Seeing a Transcript takes seeing its Run and ForgeContentAccess to its repository. It lasts as long as its Run unless the Workspace keeps Transcripts for less time, and Loops may read it to learn from past Runs ([ADR-0073](docs/adr/0073-keep-every-agent-session-as-a-transcript.md)).

_Avoid_: log, terminal recording

## Child Run

An awaited Run that a Loop program starts with `call`. Its input is decoded against the child Loop's schema before it is admitted, and it is pinned to the child's module version. The call's name is its identity, so a replayed parent gets the child it already has. A Child Run inherits bounded context, authority, budgets, and delivery ownership from its parent Run, returns one typed terminal result, and is stopped when its parent is.

## Workflow

The internal durable execution substrate for Runs. Product language uses Loop, Run, Event, Step, Connection, and Task.

## Proposal

A merge-request-like review object for a proposed durable system change. Proposals may target Memory, AgentEnvironment policy, Decisions, Tasks, Mission context, or future target types. Proposals carry typed diffs, revisions, comments, checks, approval state, application history, audit attribution, and rollback or revert metadata where the target supports it.

TaskDependencies are not Proposal targets: they change as Task Relations on their Tasks.

Agents may propose durable changes by default where authorized, but autonomous execution cannot approve its own Proposals or use Proposals to grant itself broader capabilities.

Loops and Agents are not Proposal targets: they change when a Kit is deployed or installed, and a deployed Kit's merge request is their review. Under the accepted target design ([ADR-0145](docs/adr/0145-choose-among-declared-choices-by-typed-rules-and-record-why.md)), an Owner's [Agent Rules](#agent-rule), [Model Profiles](#model-profile), and [Classifiers](#classifier) become Proposal targets: an [Experiment](#experiment)'s verdict proposes a revision of one, which applying makes.

A mission Proposal proposes a Mission for a [Vision](#vision): its name, Promise, scope in and out, rationale naming the Vision's measures it serves, rank and Team. Anyone who can see the Vision proposes one; only its owner or a Workspace admin who can see it, as a person, accepts or rejects it, whatever approval policy it asks for. Applying it creates the planned Mission once, which records the accepted ProposalRevision as the durable source of its scope, rationale and Team. One a [PM](#pm) files has its Vision's PM as author, beside the PM Run that filed it: the Vision's current PM Run may revise or withdraw it, whichever PM Run filed it, and no PM Run may revise or withdraw any other.

## ProposalRevision

One version of a Proposal's proposed change. A Proposal may have multiple revisions as humans or agents amend the proposed payload, safe rendered diff, risk summary, or target-specific metadata before approval.

## ProposalComment

A review comment on a Proposal. Comments may be general or anchored to a target-specific diff location when the target adapter supports anchors.

## ProposalCheck

A validation, policy, preflight, conflict, or safety check attached to a ProposalRevision. ProposalChecks help reviewers understand whether a proposed change can be applied safely.

## ProposalApplication

The record that a ProposalRevision was applied, rejected, reverted, or otherwise resolved against its target. ProposalApplications preserve actor attribution, target versions before and after application, and rollback or revert references where available.

## Decision

A first-class durable record of a choice Kitman should preserve as context. A Decision captures what was chosen, rationale, alternatives considered, consequences, authority, links to the source Proposal or Task, and whether it is active, superseded, or deprecated.

Decisions are separate from Memory. Memory captures reusable facts or rules; Decisions capture choices and why those choices were made.

## Memory

Durable or proposed reusable facts, rules, or constraints used by agents and humans. Memory's Owner is the Workspace or a Team, and it may also be about a repository, a Loop, a Kit, a Task, a Vision or a Mission. Memory a person writes about a Vision or Mission is how they give its [PM](#pm) standing orders, such as work it must never touch. Its Owner decides who sees it: accepted Memory of the Workspace is visible Workspace-wide, Memory of a Team to whoever can see the Team, and Memory about a Task, a Vision or a Mission also requires seeing that Task, Vision or Mission, so Memory about a private one reaches only its members. Agent-scoped Memory provides explicit reusable learning for one versioned Agent lineage without relying on hidden harness-session state. Proposed, rejected, and deprecated Memory is visible only to users allowed to review or manage memory.

Members and agents can propose Memory, but only authorized human reviewers can approve or reject Memory. Memory written by an authorized human reviewer is accepted immediately, since they would approve it anyway. A StepAttempt cannot approve its own proposed Agent-scoped Memory or silently mutate its Agent.

A Taste Memory is Memory of what a person prefers in what people see or read. A [PM](#pm) reads its Workspace's Taste Memories and answers matters of taste from them.

Accepted rule Memory is included in standard ContextPacks; accepted Taste Memory reaches PM Runs instead. Rejected and deprecated Memory remain part of memory review history and are not hard-deleted in MVP.

## Session

A human or Agent work session attached to a Task. Sessions capture who worked on the item, whether the work was delegated or autonomous, and the summary needed for later context and handoff.

## StepAttempt

A StepAttempt is one delegated agent execution record within a Run. It records the Task, Session, Step, Agent, Runner, and immutable evidence needed for interactive, queued, and background execution; runner leases and claims are represented by Work Units.

## Output

The structured result an agent submits to Kitman through MCP for one Step. It is validated against that Step's schema before anything believes it. A first submission that fails validation is refused with the reason, and the agent gets one repair. A second refusal parks the Step on a Question with the reason, once per StepAttempt, and its answer gives the agent another submission and repair; after that, a refusal fails the Step. A refusal names each field, the rule it broke and where in the text, never the value. Placeholders and secret references are not taken for credentials. Outputs are stored in Kitman, never left in a file on the machine the agent ran on. Loops read Outputs, never terminal text. An Output field saying tests pass is a claim, not evidence.

## Run File

An immutable file a Run keeps, such as a screenshot, a video, an HTML preview, a log or a trace. An agent's or a program's structured data is never a Run File: it is an Output, an artifact or an Activity result. A check Kitman ran also keeps the structured results it leaves, such as JUnit XML, JSON or CSV. It belongs to one Workspace and one Run, and to the Run's Team and Task when the Run has them. A Step makes it: the program, the Step's agent, or a check Kitman ran. Which one is kept, so a reviewer can tell an agent's claim from Kitman's evidence. Makers upload only through short-lived upload slots under a live lease for that Run. Kitman checks the file's size and digest before anyone sees it. Text files are stored compressed, and the quota counts the stored bytes; reading one decompresses it. A check's log is kept without terminal colours or the padding of its parallel commands' prefixes.

Seeing a Run File's content takes what seeing its Run's Transcript takes. A Step's agent can also read the log of a failed check of its Run, or of its lineage on its branch, with its step credential, save to its temp directory, by id, any available file of a Run under the same root Run that every reader of its own Run may read, and search the text files, or the failed tests, of the Workspace's Runs of its Team or of no Team. A Loop reads only which sections an HTML file of its Run, or of a Run below it, has and which are marked as changed. Text Run Files are searchable across Runs, a bounded page at a time, and each search is audited. A Run File lasts as long as its Run, unless the Workspace keeps them for less time or someone removes it. A deployment may set each Workspace a storage quota; past it, Kitman expires the oldest files of settled Runs so a new one is kept. Neither expires an open Task's [evidence](#task-evidence). Each file and each Run have limits. An Output or an artifact refers to a Run File by id. A Step's captioned screenshots, in order, are its walkthrough ([ADR-0073](docs/adr/0073-keep-a-runs-files-in-workspace-scoped-object-storage.md), [ADR-0115](docs/adr/0115-store-run-files-compressed-and-search-them-across-runs.md)).

_Avoid_: asset (for a Run's files; Task assets are what people attach to a Task), attachment, blob

## Question

What a Run asks a human with `ask`: a prompt and a closed set of options, each with an optional short description, a structured answer that decodes against a schema the Question declares and stores, or an answer in the human's own words. An agent's `ask` in the older shape, with a `prompt`, can also take words beside its options (`freeText`), except for a split; in the decision schema a human's words are a reply to the agent, never the answer. An answer that decides which way a Loop goes is one of the options or a structured answer: Kitman checks it when it is given, from the Run's page, the CLI or `runs.answer`, and refuses anything else, naming what it accepts and leaving the Question open. Free text is only ever words handed on as prose, to an agent, into notes or as a reason; a Loop never branches by matching it, its answer reaches the Loop as `Words`, and a Kit build refuses a Loop that compares one, or anything derived from one, to a string or pattern. Every Question carries the answer its asker recommends and why, except one that only asks for something the asker cannot guess, which says so; without its own default, a Question's recommendation is its default. The name is its identity across replay. An answer outside the options of a Question that does not also take words, one its schema does not decode, or a second answer to one already answered, is refused and starts nothing. What an answer does next is the Loop's own code. A Question blocks only its Run and is answered wherever that Run is shown. Kitman marks a Question human-only when it opens, from its declaration, an approval it asks for, or an operation Kitman refused the asking StepAttempt, and never lowers it: no agent, default or full-auto answer settles it. Kitman itself asks one before a deploy whose deploy files no person has approved, and when an agent in an [Environment](#environment) asks for a [Network Host](#network-host): that one parks nothing, so its Run goes on showing as working, its answer is steered to each agent that asked, and it closes for good when its Run settles. An agent can ask one mid-Step too, in the decision schema: options with what each does, a recommendation by option, and [Question Blocks](#question-block) that show the files it kept on the Run, checked as a Loop's decision is. Its Step is parked, holding no slot, and carries on from its session, on a Harness whose session Kitman keeps, once the Question closes. Its Step's time budget stands still while it waits on a human-only one, and on no other ([ADR-0085](docs/adr/0085-finish-the-oldest-run-first.md)). When the agent asks from an OpenCode script, whose session does not say what it calls, Kitman's own record of the open Question says that it waits. In a full-auto Team, nobody answers an agent's Question in a Run nobody attends: it takes its recommendation at once, and one with none to take ends its Step with the Question's text as the reason. A person who started the Run is still asked. A program's Question that full auto answers with its `auto` answer is marked as taken by full auto, apart from a default taken on time-out, and keeps the Review and head that answer relied on. A subagent's `ask` parks it only after the session and its subagents have gone quiet for the stall limit, because another subagent may still be working, unless the main session has an OpenCode script running: Kitman's record names the Step, not who asked, so it parks as if the script had. The answers to a Run's Questions, an agent's or a program's, reach every later agent Step's brief in its lineage, with the options each declined, so a Question is not asked twice. An answer in words declines no option by itself: the brief gives it with the options that were offered.

## Question Block

A typed part of a [Question](#question)'s body that its asker composes, and that Kitman renders the same way everywhere: an image, a table, a chart, a before-and-after of [Captures](#capture), a ChangeRequest's diff, or an artifact in a sandbox. An option's preview is one too.

_Avoid_: widget, card, embed

## RunMessage

A durable, typed, bounded message exchanged between related AgentRuns or Runs. RunMessages support progress, questions, answers, findings, partial results, and handoffs, with sender and recipient refs, correlation and causation refs, schema validation, ordering metadata, idempotent acknowledgement, privacy classification, and safe retention. They are not raw harness transcript messages.

RunMessages are canonical Kitman state. Kitman-owned live clients may send and watch them over the Effect RPC live channel, while HTTP/API, SDK, MCP, and CLI expose transport-equivalent operations backed by the same application services and authorization rules.

## RunResult

A Run's terminal output, decoded against its Loop's output schema. A parent that `call`s a Loop receives the Child Run's result as the Step's value. Results contain typed safe output and EvidenceRefs rather than raw transcripts, source, logs, or secrets.

## RunEvent

An ordered, durable-safe lifecycle or application event for a StepAttempt or Run. These events drive reconnectable live projections and automation triggers. Postgres and the live event outbox remain canonical; the Effect RPC live channel is the low-latency transport for Kitman-owned clients and Runners, not the durability boundary ([ADR-0052](docs/adr/0052-use-effect-rpc-for-the-live-channel-and-runner-control.md)).

## Work Unit

A leaseable piece of external execution offered to a Runner: a Run's orchestration, a Step's agent work (a StepAttempt), a delivery job, or a cache preparation job. Work Units are not Tasks; they are execution claims with resolved inputs, lease fencing, retry policy, and idempotency boundaries.

A Run's orchestration, each StepAttempt and each verification is one Work Unit. Its lease is claimed, renewed, fenced and expired the same way whatever its kind. The StepAttempt or verification keeps the domain state, and the Work Unit keeps the lease ([ADR-0079](docs/adr/0079-lease-every-work-unit-from-the-work-units-table.md)).

A Runner gives each free slot to the first Work Unit it is able to run, whatever its kind, in the claim order: work of a Run shipping merged work, a Release, a Run holding a branch's merge turn, a merged Conductor a `drain` Release waits for, or a Conductor whose ChangeRequest is in its forge's merge queue, and their Child Runs, then work of a Run already in progress, then a new Run that finishes a ChangeRequest, such as a Conductor, then other new Runs; within each, the most urgent Task first, then the oldest Run. Queued work gains a priority level each time it waits the period its Team sets, which orders work of one priority, so a Step queued earlier goes ahead of an older Run's later Step until that has aged to its level; aging takes work past a more urgent Task's work of its rank only once it is overdue: it has waited twice as long as its Workspace's queue takes to drain at its observed throughput, and at most five of its Team's periods. Overdue work goes first, in the order it became overdue, which is recorded and never changes, so a Run with no priority gets a slot however many more urgent Tasks keep arriving. An overdue new or finishing Run also goes ahead of work in progress that is not overdue, at every other claim of a Runner process at most: the claim after it goes to work in progress, so started Runs keep at least half the claims; work queued after a Run never moves its bound later. A Run's age is that of the Run at the top of its tree, so a Child Run keeps its root's place. A slot is released between Work Units and never held for a Run. A completed Run's Judgement comes after all work that moves a Run forward, and a running one gives its slot up when the Runner is full and such work waits ([ADR-0085](docs/adr/0085-finish-the-oldest-run-first.md), [ADR-0089](docs/adr/0089-finish-what-is-started-then-the-most-urgent.md), [ADR-0098](docs/adr/0098-age-queued-work-so-no-run-starves.md), [ADR-0113](docs/adr/0113-never-age-queued-work-past-a-more-urgent-task.md), [ADR-0115](docs/adr/0115-age-queued-work-past-more-urgent-tasks-at-a-throughput-bound.md), [ADR-0116](docs/adr/0116-keep-overdue-work-in-the-order-it-went-past-its-bound.md), [ADR-0124](docs/adr/0124-claim-overdue-runs-ahead-of-runs-in-progress-every-other-claim.md), [ADR-0106](docs/adr/0106-ship-merged-work-before-builds.md), [ADR-0144](docs/adr/0144-release-a-missions-backlog-as-runner-slots-allow.md), [ADR-0096](docs/adr/0096-keep-a-completed-runs-judgement-out-of-its-outcome-and-live-work.md)). A Run that waits on an Event, such as a forge pipeline or an approval, a Question, a claim or a Child Run, holds no slot: its program suspends and gives its lease back, and it queues for a slot again once it has work. A Run waiting for a slot, or on a Child Run that waits for nothing but one, shows the place in that order, what is ahead of it, when waiting will move it up, when its bound takes it ahead of Runs in progress, and when aging gives it a slot, once it is overdue and the Runs ahead of it have had theirs at the queue's release rate; while every Runner able to run it has all its slots held, by Work Units or by checks agents run in their Steps, it also counts the Runs holding them. Work that no online Runner serving it can run, such as a deploy reached only by Runners on a Kitman version from before deploys or an agent Step whose Harness none has, shows that instead, naming those Runners and why each cannot. When it waits on a Runner's version, that Runner's owner is told.

## Resource Class

What a Work Unit mostly uses, which decides the Runner slots it takes. `io` work mostly waits, such as an agent Step on its model, and takes a slot of the Runner's io pool. `compute` work keeps the CPU busy, such as a Verification, and takes a slot of its compute pool. `exclusive` work is compute work that no other compute work may run beside, such as a benchmark. A Step takes the class it declares, else that of the defined Step or Loop it runs in, else the default for its kind ([ADR-0133](docs/adr/0133-give-work-a-resource-class-and-a-runner-a-pool-for-each.md)).

## Verification

A Work Unit that runs a repository's checks against a head, and its baseline when needed, and records the evidence. A Verification takes a `compute` slot of its Runner unless it declares another [Resource Class](#resource-class). A `resolveRevisions` or `profileChange` Step is leased as one but runs no check: a Runner claims it beside its slots, so it never waits behind checks. So is a `releaseBuild` Step, which reads a tag and the [Repository Profile](#repository-profile) at it. So is a [Deploy](#deploy), whether or not its [Deploy Target](#deploy-target) names Runners ([ADR-0137](docs/adr/0137-run-every-deploy-beside-a-runners-slots.md)).

_Avoid_: check run, verify step

## Check Tier

When a repository's check runs. An `inner` check runs in every round of a Loop's work, on only what the change affects when the check says how. A `gate` check, such as the repository's pipeline or a check that reads the target branch, runs once, before the change lands. A landing runs both tiers, the pipeline apart and a check with `affected` on only what the change affects, when the forge must pass its own checks before the merge. It runs every check, whole, when the forge need not or Kitman cannot tell ([ADR-0128](docs/adr/0128-verify-in-an-inner-and-a-gate-tier.md)).

## EvidenceRef

A safe reference or summary proving what a run did, such as verification results, delivery metadata, review findings, environment hashes, or blocker diagnostics. EvidenceRefs may point to provider-hosted artifacts or runner-retained artifacts, a Run File, through policy-controlled references, but they must not inline raw source, raw diffs, raw terminal logs, transcripts, secrets, or durable asset URLs.

## Gate Proof

What lets a gate pass a git tree without running its checks again: each check's own pass at the tree, or a pipeline that passed on it, the forge's or a Runner's. It holds for 24 hours, for the same check definition, and for a check that reads the target only while the target's head is the one it read ([ADR-0131](docs/adr/0131-reuse-the-proof-a-tree-landed-on.md)).

## AgentSandbox

An isolated execution workspace for one StepAttempt. An AgentSandbox gives a StepAttempt its own file workspace, runtime state, resource limits, permission boundary, artifact capture path, and teardown boundary.

AgentSandbox belongs to the Agent runtime side of the model. Authentication and audit subjects remain private adapter state.

## SandboxBackend

What a StepAttempt's Harness runs inside, enforcing its AgentSandboxPolicy. There are four:

- `host`: no sandbox. The Harness runs as the Runner's user, with that user's access, its Kitman login included. Only a personal Runner whose owner sets it runs agents on `host`.
- `srt`: an operating-system sandbox around the Harness process (bubblewrap on Linux, Seatbelt on macOS). It starts as fast as a process, runs the machine's own toolchain, writes only to the StepAttempt's workspace, and reaches only the network the policy allows.
- `docker`: one container per StepAttempt from an image, with the workspace mounted, for project toolchains and services the machine does not have.
- `vm`: an [Environment](#environment), a microVM that sees nothing of the machine and reaches only what is listed. A Runner setting turns it on, for checks alone or for agents too, and on a shared Runner then for its Loop programs ([ADR-0125](docs/adr/0125-run-every-run-in-a-microvm-of-its-own.md)). A person can also start one Run in it, or in `current`, a Runner's backend other than `vm`, whatever the Runner is set to.

A shared Runner runs agents only in `srt`, `docker` or `vm`. SandboxBackend is not a Harness and not a local/remote split: the same Runner protocol, RepoBinding materialization, AgentEnvironment resolution, and audit apply to all four.
_Avoid_: just-bash, secure-exec (Code Mode's script isolation is not a SandboxBackend), k8s-agent-sandbox, trusted runner profile

## Environment

The small computer one Run works in, or one set of checks, or one Loop program of a shared [Runner](#runner): a microVM that holds the project's code, its Docker and the Harness with all its own tools, and sees nothing of the machine it runs on. It exists until its work ends. Checks never run in the Environment an agent worked in. It is neither an [AgentEnvironment](#agentenvironment), which is how a Harness is set up, nor a [DevelopmentEnvironment](#developmentenvironment), which is what a project needs to run ([ADR-0125](docs/adr/0125-run-every-run-in-a-microvm-of-its-own.md)).

_Avoid_: VM, container, sandbox, for the thing a Run works in

## Engine

The program beside a Runner that runs its Environments. It is a service of its own, at one pinned version, so Environments keep working while the Runner restarts, and a new version is taken into use only while none runs.

_Avoid_: hypervisor, smolvm, except where the program itself is meant

## Egress

The program beside a Runner that decides every connection out of an Environment and swaps Secret references for their values. A reference is bound to one Environment and to its Secret's hosts: anywhere else it stays text, or its request is refused. It refuses what is not listed: Kitman's default list, the address of the Agent's model, and what the Run, its repository, its Team and its Workspace allow. It is a service of its own; while it is down, nothing gets out. Environments trust certificates of their Runner's own certificate authority, whose key never leaves the Runner's machine; the one a [Snapshot](#snapshot) is built in does not.

_Avoid_: proxy, firewall

## Room

What a Runner may still give to work: memory, processor and model usage. Its owner sets how much memory and processor the Runner may use, or leaves both on `auto`, which leaves room for the machine's other users. Work takes the room it is expected to need, learned from earlier work of that repository and kind, or of that check. Until the owner of a Runner agrees to the switch, the set concurrency decides what starts, and Kitman only shows what Room would have started ([ADR-0127](docs/adr/0127-start-work-by-its-learned-size-and-the-room-a-runner-has.md)).

_Avoid_: capacity, slots, for a Runner that starts work by its size

## Network Host

An address an Environment, or a sandboxed Step or check, may reach beyond Kitman's defaults, or one a Workspace or Team blocks. It is allowed for one Run, a repository, a Team or a Workspace. Allowed adds up over these levels, and blocked wins over all of them. Only a repository can mark one private, which lets its Environments reach that one host at a private address. An agent may ask for one; only a person approves it, and chooses its level. For the repository, that approval opens a ChangeRequest that adds the host to its `kitman.config.ts`, and the host counts for later Runs once a person merges it. A change applies to a running Environment from its next connection. A connection already open goes on when its host is removed, and is closed when it is blocked; `srt` and `docker` read the list at the start of a Step.

## Policy

Something a Workspace, a Team, a repository or a Run may switch off for its own Runs: web search (`webSearch`), or signing agents in with a subscription (`subscriptions`), which leaves them only API keys. It is blocked or not set, and never "allowed": not set at any level, it is allowed. One level that blocks is enough, and no level below can lift it. A person sets it, never an agent; a repository sets its own in its `kitman.config.ts`, read from the base branch. Kitman stores a repository's block of subscription logins when a Runner reads it, because a claim must know it before a Runner reads the repository. An Agent may also switch web search off for itself, which blocks it for no other.

_Avoid_: setting, permission, allowed (as a value)

## Snapshot

A prepared Environment kept on a Runner, from which that repository's next Environments start: its image, tools, packages and running services. It is built only from the base branch, holds no Secret and no login, and is never shared between repositories or Workspaces.

_Avoid_: cache, golden image

## AgentSandboxPolicy

What a SandboxBackend enforces around one StepAttempt's Harness, separately from AgentEnvironment harness setup: the paths it may write (the workspace and the Harness's config directory), the paths it may not read (the home directory, apart from toolchains and the Harness's own login files; credential paths stay denied within those), the network it reaches (allowlisted hosts, or `open`), its environment (the step credential and the Harness's configuration), and for `docker` the image digest. `host` enforces none of it.

AgentSandboxPolicy has one shape across all SandboxBackends. The Runner chooses the backend: a personal Runner uses `srt` unless its owner sets another, for its agents and its checks alike, and a shared Runner uses `docker` when it has an image, else `srt`. An Agent may require `docker`, and then only Runners that have it take its Steps. A macOS project runs in `srt` on a Mac whatever the setting and whatever its Agent requires, as no container runs macOS. The network is closed except to Kitman, the Harness's model provider, package registries, and the repository's git host; an Agent widens it with more hosts, or opens it, and a Workspace or Team widens it for its own Steps and checks with network hosts kept in Kitman, as a person who may answer a Run's Questions does for that Run and its Child Runs until it settles, as a repository does with its Repository Profile's `network`, never by opening it. A Workspace or Team can also block a network host, and nothing below it, an open network included, reaches a blocked host. The environment holds only what the Harness needs and the Secrets the Step names, not the rest of the Runner's; in `srt` it holds references to the Secrets and to the Harness's provider keys, and in `docker` references to the Secrets, never their values.

## DevelopmentEnvironment

The full project development environment a runner materializes before executing project-backed Steps. A DevelopmentEnvironment may include one or more RepoBindings, workspace layout, toolchain versions, package-manager state, dev containers, Compose services, Kubernetes namespaces, databases, queues, browsers, emulators, seed data, ports, health checks, setup commands, verification commands, cache mounts, and teardown rules.

DevelopmentEnvironment is distinct from AgentEnvironment. AgentEnvironment configures the agent or harness surface: skills, MCP servers, model or provider references, plugins, and harness settings. DevelopmentEnvironment configures the software system the agent works on.

Kitman should import and compose existing source-controlled environment standards rather than inventing a new primary DSL. Supported inputs can include Dev Container `devcontainer.json`, Dockerfiles and OCI images, Docker Compose files and profiles, Devfile workspace definitions, Nix flakes or shells, mise or asdf tool-version files, package-manager lockfiles, direnv-style environment activation when policy allows it, and Kubernetes development tools such as Helm, Kustomize, Tilt, or Skaffold.

Kitman Cloud stores non-secret DevelopmentEnvironment metadata, selected profiles, source references, hashes, required capabilities, and secret reference names. Resolved secrets other than Secrets, raw source snapshots, raw logs, generated data dumps, and durable asset URLs remain runner-local unless an explicit safe artifact policy allows export.

## RunnerWorkspaceCache

Runner-local reusable materialization state used to reduce StepAttempt startup time without becoming canonical Kitman state. RunnerWorkspaceCache may include bare Git mirrors, package-manager caches, container layers, prepared sandbox images, prepared DevelopmentEnvironment state, and warm runtime processes, keyed by RepoBinding, expected revision or branch, DevelopmentEnvironment hash, AgentEnvironment hash, AgentSandboxPolicy hash, toolchain profile, lockfile hash, service profile, and secret scope.

RunnerWorkspaceCache must never make raw source, logs, transcripts, or secrets canonical in Kitman Cloud. Reuse is allowed only within the same Workspace, policy, repo, environment, and secret boundary, and only after the runner resets mutable workspace state to a clean baseline.

## SessionUpdate

A structured update recorded during a Session, such as a note, finding, decision, blocker, handoff, test result, file reference, or status change.

## ContextPack

A layered, token-budgeted context snapshot for a human or Agent working on a Task, StepAttempt, or Step. A ContextPack includes compact must-read launch context plus a context index and retrieval references for deeper context instead of inlining every potentially relevant source.

ContextPacks are assembled deterministically from structured relevance signals such as Task scope, Step requirements, the Kits of the Task's Owner chain, the repository and Loop, active Decisions, accepted Memory, Session handoffs, AgentEnvironment state, and authorized retrieval references. Related work found with [similar()](#similar) may add candidates, shown as attributed references and never as instructions, but explicit scope, permissions, and graph relationships remain authoritative. Stored ContextPacks are immutable snapshots.

A program agent Step's ContextPack carries the newest artifact of each kind in its Run's lineage and, for a Run with a Task, the newest artifact of each kind the Task's earlier Runs kept, at most three. Each artifact's text is capped and marked where it was cut; the full artifact stays on the Run. It carries no artifacts matched by the Step's prompt, so its size stays flat however many rounds and Runs accumulate.

## Embedder

What turns a Workspace's text into vectors so Kitman can find related work by meaning. Runners embed: each Runner's owner configures embedders on the Runner (a local engine, their own provider key, or a self-hosted endpoint) and reports each as an [Embedder space](#embedder-space) with its `route`. The Workspace setting selects one reported space or `none`, which leaves finding by words only. Every install, cloud or self-hosted, starts at `none`. There is no mode managed by Kitman, no control-plane embedding call, and no embeddings key or provider Secret on the control plane. The selected space defines the Workspace's vector space, so changing it embeds the Workspace again while the old space keeps serving until the new one is ready. Settings list the reporting Runners' routes and which text leaves Kitman. A Private Team can opt out across claim, lease, settlement, and query, leaving its work found by words only ([ADR-0146](docs/adr/0146-find-related-work-by-meaning-with-runner-side-embedding-and-rank-fused-retrieval.md)).

_Avoid_: embedding model (for the setting), vector store, Model Profile (for an Embedder)

## Embedder space

A `(model, revision, dimensions)` triple that a Runner reports for an embedder configured on that Runner, along with its `route` (on the Runner's host or sent to a named host). Two reports with the same `model`, `revision`, and `dimensions` describe the same vector space; a report without a `revision` is refused, and the name a Runner's owner gives the entry is a label only. Vectors of two spaces are never compared ([ADR-0146](docs/adr/0146-find-related-work-by-meaning-with-runner-side-embedding-and-rank-fused-retrieval.md)).

_Avoid_: embedder name (as identity), model name (without revision and dimensions)

## similar()

How Kitman finds related work: the Tasks, Memory, Decisions, Review findings, Run outputs, and docs that say the same thing as a given source or text, in the same or other words. It combines finding by words with finding by meaning, and ranks by position, never by a similarity number. It says whether a result used both (`hybrid`) or words only (`lexical_only`). A lookup `to` a source uses stored vectors and keeps working with no Runner online; a lookup `to` text needs a capable Runner online or falls back to `lexical_only`. A caller sees only what it may read: a person their own work, and an agent what the person it acts for, or its grant, may see. A result is a reference to its source, never a copy, and retrieved text is untrusted. Nothing acts on how similar something is. A person, or a judge Step whose verdict a person accepts, decides whether something is a duplicate ([ADR-0146](docs/adr/0146-find-related-work-by-meaning-with-runner-side-embedding-and-rank-fused-retrieval.md)).

_Avoid_: semantic search (for the whole), vector search, nearest neighbours (for a result that decides anything), similarity score

## MCP Server

A local server started by a human or Agent runtime to expose Kitman workflow tools through the Model Context Protocol. The MCP Server is backed by Kitman Cloud, uses AgentCredentials for Kitman access, and does not make local files canonical state.

## Code Mode MCP Server

A Model Context Protocol server pattern where an Agent writes sandboxed JavaScript against typed Kitman operations instead of receiving every operation as a separate MCP tool. For Kitman, Code Mode is an interaction and context-efficiency pattern, not a narrower permission model: public API and CLI capabilities should be reachable through MCP when the authenticated Actor is authorized, while credentials, audit, authorization, Mission privacy, and canonical state remain controlled by Kitman Cloud and local AgentCredential handling.

## AgentCredential

A credential used by local MCP or autonomous Agent access. AgentCredentials are backed by Better Auth Agent Auth grants and short-lived JWTs in MVP. They can back a human-scoped DelegatedToolCredential or a private autonomous authentication subject.

For user-hosted Runners, an AgentCredential is bound to the private authentication subject and a Runner ID. The subject supplies authorization and audit attribution for autonomous work; the Runner ID supplies runtime installation attribution, capabilities, health, and lease ownership.

Autonomous credentials cannot grant Mission access, approve their own grants, or modify their own permissions. Credential lifecycle and grant management are private auth-adapter concerns controlled by human Workspace owners/admins.

## DelegatedToolCredential

A human-scoped credential for a local tool such as OpenCode acting as the delegating human across every Workspace and Mission the human can access, while preserving tool attribution in audit and Session records.

Used outside any Run it is the person's own agent, and may carry out some decisions the person made in its conversation: accepting or rejecting a Mission Proposal, turning a PM on or off, asking it to shape, changing a Vision's measures, and giving, changing or ending a Mission's delivery grant. It sends what the person said, which Kitman keeps and shows as "<person>, through <agent>" ([ADR-0139](docs/adr/0139-let-a-persons-own-agent-carry-out-what-they-decided.md)). Every other agent is refused.

Agent capabilities can be standard or admin_capable. Standard grants cannot perform admin actions. Admin-capable delegated grants can perform admin actions only while the delegating human is still a Workspace owner/admin. Autonomous credentials receive only the bounded authority required by the selected Runner and Loop policy.

DelegatedToolCredentials are not Workspace-owned authentication subjects. `kitman mcp setup` creates or refreshes a DelegatedToolCredential from an existing human CLI login without requiring an active Workspace or Mission. MCP Mission context is resolved per request from explicit input, repository context, and authorized RepoBindings rather than from global user active Workspace defaults.

## Private authentication adapter

A non-human authentication subject used internally by Better Auth Agent Auth. It is not a product resource, Task selector, Team membership, or public API/SDK/CLI/Web label.

Delegated local tools acting for a human use DelegatedToolCredentials rather than an autonomous authentication subject.

The adapter maps authenticated credentials to the authorization facts required for a request. Human Workspace owners/admins control any privileged credential provisioning outside the product contract.

## Runner

A registered runtime installation or fleet that can execute StepAttempts. Runner describes shared runtime posture such as available harnesses, config writers, development environment adapters, execution backends, sandbox backends, delivery tools, installer availability, resource limits, labels, and health. `executionBackends` describes all execution surfaces, including direct host execution; `sandboxBackends` describes only actual isolation backends. `projectPlatforms` describes the platforms whose projects it runs: Kitman offers it a project's work only when the platform its Repository Profile names is among them, and refuses a Windows project's Run at its start. `dockerBuild` names the CPU architecture on which Docker built an image in an Environment of the Runner as it started: Kitman offers it a `build` for one platform only when that is the platform's, or one known to emulate it where the Step allows that. Registration does not select a harness: each StepAttempt resolves the harness and SandboxBackend it needs, and a Runner materializes that combination dynamically. A workload may explicitly run on the host without a sandbox. Authentication is resolved privately; Runner is the public host and routing resource.

Every Runner belongs to exactly one Workspace and has one ownership scope:
`workspace` (with `teamAccess` `all` or `selected`), `team` (bound to
one Team), or `personal` (bound to one Workspace user's `ownerUserId`, also
with `teamAccess` `all` or `selected`, which its owner manages).
Ownership is control-plane state and is separate from Team access and from
the bound private credential's authority. Work with no Team is reached only by
a Runner with access to all Teams. Registration input that omits the
scope registers a `personal` Runner of the person registering.

A Runner may be registered with the role `deploy`. It then takes only deploys
to a [Deploy Target](#deploy-target) that names it, runs them on its machine
itself, and needs no Harness, KVM or sandbox. A Runner without a role takes
any work, and deploys to a target that names it too, in a slot beside its others.
Either runs such a deploy only if its machine has recorded, itself, that it
accepts that repository and target, and each variable and Secret the deploy sets,
by name. With the role this holds whatever Kitman sends, and the machine refuses
all other work; without it, Kitman says which deploys need the consent. Kitman
shows what a machine accepts and cannot change it.

Its owner may attach a `personal` Runner to other Workspaces they are a
member of. It stays the same Runner, with its Workspace, identity and slots;
in an attached Workspace it serves only the Runs its owner requested, in no
Team or a Team they can read there, while the owner is still a member; detaching
or leaving ends its leases there ([ADR-0095](docs/adr/0095-let-owners-attach-their-personal-runner-to-other-workspaces.md)).

Kitman keeps a Runner's settings: its IO concurrency, compute concurrency (how
much work of each [Resource Class](#resource-class) runs at once), sandbox, a sandbox for checks alone, Docker image, check
hosts, check images, the Harnesses its Environments get at their previous pinned
version (`previousHarnesses`), the disk its Environments may keep
(`environmentDiskGib`), and optional Harness or model opt-outs (`disabledHarnesses`,
`disabledModels`). Its owner or a Workspace admin changes them, each change
recorded, and the Runner applies them as it runs. Running agents on the host also
takes its machine's own consent, `KITMAN_RUNNER_ALLOW_FULL_ACCESS=1`, which
Kitman cannot give ([ADR-0097](docs/adr/0097-keep-runner-settings-in-the-control-plane.md)).

Each Runner has an agent identity and credential host of its own. Removing,
offboarding or re-keying a Runner revokes only its identity; pairing again
replaces a revoked identity rather than restoring it.

Kitman, not the Runner, says whether a Runner is working, as its [Projected Status](#projected-status):
offline once its heartbeats stop, needing attention while a Runner Problem only a
person can fix is open, slowed while its only open Runner Problems are host
pressure, or online.

Selected access is represented by `RunnerTeamGrant` rows,
one same-Workspace Team per unique runner/Team pair. A team-owned
runner reaches only its owning Team. A personal runner reaches a Team
only after the personal-owner, owner-Team-access, private credential
authority, capability, health, capacity, and policy gates all pass. Runner
access never grants Team membership or credential authority.

Workspace owners/admins may provision and manage another user's personal
runner lifecycle and health, but management does not permit them to schedule
work on it or inspect its interactive session. Scheduling must use the
authenticated actor and any durable, bounded, attributable, revocable
delegation; caller-supplied user IDs are not authority.

Runner is topology-agnostic: the same model applies whether the runner process is on a developer workstation, CI host, VM, container, server, or other customer-managed environment. Location may appear as labels, capabilities, health, or sandbox posture, but it must not create separate local and remote runner protocols.

An Runner may have one or many RunnerReplicas. A single laptop daemon, a CI job, several Docker containers, several Linux daemon workers, and a Kubernetes Deployment with three replicas are all one logical Runner shape when they share registration, authorization, policy, and capability intent.

A Runner runs Loop programs, agent StepAttempts through its Agent Backend, and verifications. It never builds Kits.

## Runner Problem

Something that keeps a Runner from working as it should, with the command or action that fixes it. Host pressure, other processes contending for its host's CPU or memory, slows a Runner and passes on its own; every other Runner Problem, such as a refused credential or a missing sandbox, only a person can fix. A Runner reports its open Runner Problems on heartbeat, and Kitman records those it sees itself. A Runner Problem only a person can fix notifies the Runner's owner, or the Workspace admins for a shared Runner, when it opens; host pressure notifies nobody. A Runner merely going offline is not a Runner Problem.

## Runner Login

The subscription login a personal [Runner](#runner)'s owner put on it with `kitman runner login add`, after accepting what that risks. The login is in a file on the Runner's machine that only its user reads, and never reaches Kitman, which records that the Runner has one, its kind (`setup_token`, made for scripts, or `normal`) and when the owner accepted. Only the owner, in person, adds or removes it; the record ends when the Runner changes owner or stops being personal. A shared Runner takes API keys instead. It serves only Runs its owner requested: a Run of anyone else, or of nobody, uses the Runner's API key, and without one goes to another Runner. While a [Policy](#policy) blocks subscription logins, its owner's Runs use the key too. A Runner reports which ways in it has for each Harness in `vm`, `api_key`, `subscription` or both, and each Step records which one it used. Kitman does not renew the login, and no Step signs in with it yet. The Runner replaces its text with `[login removed]` in what it sends, keeps a file that holds it out of a checkpoint and pushes no commit that holds it, and Kitman tells the owner to revoke a login found in a Run.

_Avoid_: credential, which is a Runner's own towards Kitman; Secret, which Kitman keeps

## Runner Priority

How readily a Runner's work gives way to the rest of its machine: `normal`, or `background`, which runs it only on CPU nothing else on the machine wants, and still on every core while the machine is idle. It is one of the Runner's settings, and covers the work it is already running.

_Avoid_: nice level, CPU cap

## Runner RPC

The fenced Effect RPC channel between Kitman and Runners. It has four groups. The replica group is for the Runner process: claiming and settling Work Units, signals, checkpoints and bundles. The journal group is for a program: the journal writes its WorkflowEngine makes. The capability group is for a program too: the Steps and other domain work it asks Kitman for. The Run File group is shared by a program and the Runner process's verifications and `capture` Steps: uploading Run Files. A bundle speaks one versioned protocol covering the journal, capability and Run File groups. That protocol changes only additively, and Kitman keeps serving every version a waiting Run is pinned to ([ADR-0077](docs/adr/0077-split-the-runner-rpc-into-replica-journal-and-capability-groups.md)).

## Pairing Code

A one-time code a signed-in person mints in the web to set up one machine. The command that carries it signs the machine in as that person, in that Workspace, without a browser, registers the machine's personal Runner and keeps it running, and syncs the person's harnesses. A code can instead name a Runner: a new shared Runner, minted by a Workspace admin, or an existing Runner to pair again, minted by its owner (a personal Runner) or a Workspace admin. Redeeming it gives the machine only that Runner's credential, signing no person in; a machine that joins for VMs also has it set that Runner's sandbox to `vm`. A Pairing Code is single-use, expires minutes after it is minted, and grants nothing a `kitman login` by the same person would not. While it is unexpired, and for 30 minutes after it is redeemed, the machine can also report with it which step of joining it has reached, or why it stopped, and the person who minted it reads that from its status ([ADR-0065](docs/adr/0065-onboard-in-the-web-and-pair-machines-with-one-command.md)).

_Avoid_: device code, install token

## RunnerTeamGrant

A reversible, audited selected-Team access grant from a `workspace` or `personal`
Runner with `teamAccess=selected` to one Team in the same Workspace.
Removing a grant prevents new claims and follows normal drain, cancellation,
and lease-fencing behavior for existing Work Units; it does not delete run
history or grant the runner's private credential any Team authority.

_Avoid_: RunnerCodebaseGrant, RunnerProjectGrant

## RunnerExecutionRouting

Immutable routing intent captured on a canonical StepAttempt or orchestration Work Unit
admission snapshot. `background` may use any eligible runner with no implicit
ownership-scope priority. `foreground` records one human requester, one exact
owner-personal runner, and `observable` interaction; only that runner may
claim it. Unavailable foreground work remains visibly waiting and never
silently falls back to background. An explicit owner-authorized conversion
creates new background routing intent only after confirming no active lease
and re-running admission.

An interactive backend may publish only a bounded opaque reference and backend
kind through the approved projection (for Herdr, `{ backend: 'herdr',
interactionRef: <safe-opaque-reference> }`). Only the personal owner receives
that reference; runner-management and non-owner Team projections expose
health and waiting state without session content or connection details.

## RunnerReplica

One live worker process, service, container, or pod replica of an Runner. RunnerReplicas heartbeat independently, advertise observed per-replica capacity and cache hints, and own the leases for work they have claimed.

A claim for a slot counts the slots a RunnerReplica's live leases fill against its capacity, under a lock on its row, so claims racing on its slots cannot pass it. A slot counts once however many leases name it, and the slot that asks fills none. A claim that finds no work for its slot because the RunnerReplica is full is told so. A `resolveRevisions` Step or a deploy it claims beside its slots is not counted, and a full RunnerReplica is still given one. The active Work Units it reports on a heartbeat, deploys included, and the agent Steps whose own checks hold its compute slots, are for people to read, and no claim depends on them.

RunnerReplica is not an authorization principal and is not a separate runner installation. It is the replica-level liveness, capacity, lease ownership, and telemetry member of a logical Runner.

## AgentEnvironment

The resolved setup an Agent should use on a particular device or runner. AgentEnvironment is derived from applicable Kits, the selected harness, local or runner capabilities, and authorized secret references. It describes skills, plugins, MCP servers, harness settings, and runtime constraints without making device-local files canonical work state.

AgentEnvironment must not absorb project development environment concerns such as service topology, language toolchains, databases, or multi-repo workspace layout. Those belong to DevelopmentEnvironment and are resolved separately, then combined at runner launch time.

AgentEnvironment skill visibility is derived from the resolved set of active sources for a harness. A skill remains visible when any active Kit or preference source still contributes it, even if another Kit that also referenced it is disabled.

AgentEnvironment defaults to the frictionless setup: sync trusts the hooks, plugins, and skills it installs in the Harness's own trust state, and items may follow their latest versions. Review gates, version pins, and trust prompts apply only when a user or Workspace opts into them.

Required AgentEnvironment items are required only when their source participates in the resolved AgentEnvironment.

A required item fails sync for a Harness that cannot install it. A plugin lists its sources in order, and each Harness installs the first one it can. OpenCode and Pi load npm package plugins themselves. For Claude Code and Codex, Kitman fetches a git plugin at the version its source names, the default branch when it names none, places it where that Harness loads local plugins, and records the Harness's trust for the plugin's hooks. A plugin carries hooks that a skill alone cannot, so a Kit that must be applied on every turn requires the plugin, not only its skill.

## UserAgentPreferences

Cloud-synced, non-secret personal Agent preferences for one human user: their default harness and model preference. The Kits they install for themselves are Kit Installations of their own.

They make a new machine ready in one step: a person installs Kitman, logs in and runs `kitman sync`, and every Harness found on the machine gets the Kits of their Workspace and their Teams plus their own; `--harness` narrows it to one Harness. Secret material stays device-local, existing-harness-login-based, managed OAuth-based, or runner-secret-referenced rather than synced as raw values.

## ProviderAuthRef

A non-secret reference to model or harness authentication required by an AgentEnvironment. ProviderAuthRefs can require existing harness login, a named local environment variable, a runner-provided secret reference, or a future managed OAuth grant.

## ProviderQuotaPolicy

A configurable policy that limits use of a model provider or subscription across rolling windows, such as a five-hour or weekly allowance. It may define maximum utilization percentages, capacity reserved for interactive work, priority allocations, safety margins, and explicitly allowed fallback providers or harnesses.

Provider and harness adapters report safe ProviderQuotaSnapshots containing reported or estimated utilization, window and reset metadata, freshness, and confidence. When a threshold is reached, affected work waits durably and resumes after reset with jitter. Estimated quota must be labelled as estimated. The default recovery is to wait for the same harness; fallback occurs only when Loop or Workspace policy explicitly permits it. A Harness that reports it is out of quota, or that fails to start, gets a [Harness Hold](#harness-hold) on its Runner, which moves its Steps to their Agents’ next choice.

## RunnerSecretRef

A non-secret reference to secret material available only to a Runner. RunnerSecretRefs may point to runner-local environment variables, local files, or exec-based provider hooks; Kitman stores only reference names and required capabilities. Secret material Kitman keeps itself is a Secret.

## Secret

A named value that Kitman keeps encrypted for its Owner: the Workspace or a Team. It is write-only: people and pipelines set, replace, or delete it, and nobody reads it back. A Loop declares the Secrets it reads. A Run of a Team's Loop gets only that Team's Secrets; a Run of a Workspace Loop gets each from the Run's Team, else the Workspace. The program reads them through Effect `Config` as redacted values, a [Written Loop](#written-loop)'s as Secret references, and an agent Step may name Secrets to put into its environment. Each Secret names the hosts a Step may send it to, kept when it is set again without them; one that names none reaches no agent Step. A Secret may instead be set for one [Deploy Target](#deploy-target) of a repository: only a deploy to that target, on a Runner the target names and with its deploy files approved, gets its value, and no program, agent Step, check or other command does. Only a Workspace owner or admin changes such a Secret, and it names no hosts. In `srt` and `docker` an agent holds only a Secret reference, such as `secret://team/GITHUB_TOKEN`: a proxy on the Runner, outside the sandbox, swaps in the value where the reference goes in a request header over HTTPS to one of the Secret's hosts, and refuses the request, recording the refusal in the Step's Transcript, anywhere else, or when the reference is unknown or revoked. A Secret deleted or replaced while a Step runs is revoked in that Step, whatever later Steps were given. A Step on `host` holds their values ([ADR-0090](docs/adr/0090-give-a-step-secret-references-and-swap-the-values-outside-its-sandbox.md), [ADR-0094](docs/adr/0094-swap-a-docker-steps-secret-references-in-the-runners-proxy.md)). A Secret reaches a Runner only with the Work Unit that needs it and is never journaled or stored with a Run in plaintext; Kitman keeps each delivered value sealed under the keyring, as the Secret itself is, until the Run is deleted, so the Run's Outputs stay redacted after the Secret is replaced.
_Avoid_: Vault entry, credential

## Deploy Binding

A Workspace owner's or admin's trust in one repository branch to deploy one Kit to one Owner from CI. The pipeline presents its CI job's OIDC token from the code host the repository's CodeHostConnection names, and Kitman accepts it only from that repository: a plan from any of its branches, a deploy only from the bound one. A deploy through it acts for the person who made it, and stops working when that person is no longer a Workspace owner or admin.

## Registry Connection

A Workspace's or Team's push credential for one container registry: a name, a host, an optional path prefix, a user name and the credential, which is sealed and write-only as a [Secret](#secret)'s value is. Kitman keeps it only once the registry has granted it a push. A Team's is changed by a member of that Team or a Workspace owner or admin, and the Workspace's by an owner or admin. A repository's config names the one its pushes use in `sandbox.registry`, taken from the Team, else the Workspace. Only the repository's `build` command with `platforms` gets to push with it, to the one repository its path prefix names: it holds a reference, which [Egress](#egress) swaps for a short-lived token of the registry, and never the token or the credential itself.

## AgentSkill

A portable instruction bundle that teaches an Agent how to use Kitman through Tasks, ContextPacks, Sessions, SessionUpdates, Memory proposals, status updates, and handoffs.

Agent skills in Kits may come from registry references such as skills.sh or from a Kit's own files. Agent plugins are executable extensions represented by an ordered list of references to package, git, URL-plus-hash, or local-path sources.

## Dogfooding

Using Kitman to manage and execute Kitman's own work. For agent workflows, dogfooding means starting from a Kitman Task, using Kitman context and session tools while working, and handing off through Kitman before stopping.

## Kitman 1.0

The first full agent-platform release bar for Kitman, which the `1.0.0` Release is to meet. Its outcome is Kitman's first [Vision](#vision), which, like every Vision, is named for that outcome and not for a version. Kitman 1.0 means Kitman can manage and orchestrate Kitman's own work: plan it, build it on Runners, review and prove it, and hand it over for release, while preserving ContextPacks, Memory, Proposals, Decisions, human governance, and external integration surfaces.

## Actor

The principal responsible for an action. Actor types include human, delegated_agent, and agent.

Delegated agent actions represent tools such as OpenCode acting for a human user. They should preserve both the Agent runtime identity and the delegating human identity.

The `agent` Actor type represents an autonomous credential acting without a delegating human.

Protected API routes resolve Better Auth sessions and Better Auth Agent Auth sessions into a common ActorContext.
