# Let the Workspace or a Team own work context, and keep private work to its members

- Status: Accepted
- Date: 2026-10-27
- Supersedes: the Codebase part of [ADR-0074](0074-call-a-deliverable-a-project-and-the-repository-boundary-a-codebase.md), and "every Workspace member can see every Team" in [ADR-0053](0053-manage-tasks-in-teams-with-triage.md)

## Context

ADR-0074 renamed Kitman's old repository boundary to Codebase: a subsection of a Workspace that held repositories, Kits, Memory, ContextPacks, Secrets and a Package layer. That subsection duplicates what Teams already do. Teams are organised the way a company is, and the repositories, knowledge and setup a group of people works with follow the group. A second grouping beside Teams makes people decide where everything goes twice, and Projects and Initiatives, which span Teams, fit neither.

Some work is sensitive: a security Team, an acquisition Project, a reorganisation Initiative. Everyone in a Workspace can read all of it today.

## Decision

- **There is no Codebase.** A Workspace and its Teams are the only owners of work context.
- **Everything that held a Codebase has an owner: the Workspace or one Team.** That covers repositories (RepoBindings) and their delivery settings, Kit attachments, Secrets, the Package layer, Memory and Decisions. The Workspace is the default. Moving a resource between the Workspace and a Team is one audited change of owner. Nothing is copied, and a Run already admitted keeps what it was admitted with.
- **Memory can also be about something narrower:** a repository, a Loop, a Kit or a Task. Its owner decides who can see it.
- **A Task's work context is its Team.** A Task may name the repository its work is in. A Run's Team is its Task's Team, else the Team of the layer its Loop resolved from, else none, which means the Workspace.
- **Loops resolve team, then workspace, then shipped.** A Run gets its Team's Secrets, else the Workspace's.
- **A Runner reaches Teams.** Its scope is `workspace` (all Teams or selected ones), `team` (one Team) or `personal` (all or selected Teams). A personal Runner serves, of those, only the Teams its owner can read, in every Workspace. Work with no Team is reached by a Runner with access to all Teams.
- **A Runner reads no more than the people behind it.** With its own credential a personal Runner reads as its owner. A Team or Workspace Runner reads Workspace-visible Teams, and a private Team or a Run only while it holds a Work Unit of it: reaching a Team lets it take the Team's work, not let whoever holds its key read the Team.
- **Only an owner or admin moves or removes a repository.** Changing a repository's Owner, removing its binding and listing its Deploy Targets take a Workspace owner or admin.
- **A Team, a Project or an Initiative can be private.** A private one is visible only to its members, who invite others. Its last member can't leave. Workspace owners and admins get no exception.
- **What a private Team owns is private with it:** its Tasks, Saved Views, repositories, Memory, Decisions, Secrets, Package layer, Runs and Transcripts. Every read applies the same rule: lists, search, the Inbox, notifications, live events, ContextPacks and MCP. An agent sees what the person it acts for sees.
- **A private Project or Initiative hides itself,** with its Updates, Milestones and the Initiatives a Project is in. Its Tasks stay visible by their Team, and a non-member sees a Task without its Project.
- **The change is clean and breaking.** Kitman is 0.x. Tables, API fields, CLI flags, MCP operations, `kitman.config.ts` layers and routes change, and a migration moves the data. No aliases are kept.

## Consequences

- Each Codebase moves to the Team that owns most of its Tasks, the oldest such Team on a tie. A Codebase with no Tasks moves to the Workspace's oldest Team, or to the Workspace when it has no Team. Everything the Codebase owned moves with it.
- Two Codebases that move to one Team share its Package layer. When their Packages declare the same Loop id, the most recently deployed one stays and the other is retired, since a Loop id belongs to one Package per layer.
- `kitman codebase` is gone, `--codebase` becomes `--team` or `--repo`, and the web has no Codebase selector. Settings shows each repository with its owner.
- Every read path takes the privacy rule from one place, so a new read can't forget it.
- Earlier ADRs keep their wording. Where they say Project or Codebase in the repository sense, read the repository's owner.

## Not doing

- Roles inside a Team, Project or Initiative. Members are equal.
- Private resources other than Teams, Projects and Initiatives. Everything else inherits privacy from its owner.
- A way for Workspace admins to read private work.
