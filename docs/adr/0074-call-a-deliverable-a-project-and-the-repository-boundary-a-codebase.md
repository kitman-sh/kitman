# Call a deliverable a Project and the repository boundary a Codebase

- Status: Accepted; Codebase superseded by [ADR-0076](0076-let-the-workspace-or-a-team-own-work-context-and-keep-private-work-to-its-members.md)
- Date: 2026-10-25
- Supersedes: the Initiatives part of [ADR-0053](0053-manage-tasks-in-teams-with-triage.md), where one Initiative level stood for both Linear's projects and its initiatives

## Context

ADR-0053 used a single Initiative level for cross-Team deliverables, because "Project" already named Kitman's repository and context boundary. People coming from Linear look for Projects, find Initiatives, and expect a level under them that isn't there.

Larger organisations also read work at three heights. Executives follow a few goals. Managers run deliverables that draw Tasks from several Teams. Everyone else works on Tasks. A single level can't serve both the goal and the deliverable.

## Decision

- **A Project is a deliverable.** Its Tasks may come from any Team. It has a lead, a status, a target date and ordered Milestones, and a Task belongs to at most one Project.
- **An Initiative groups Projects.** It is the high-level view, with an owner, a status and a target date. A Project may belong to several Initiatives. A Task reaches an Initiative only through its Project.
- **Milestones belong to Projects**, not to Initiatives.
- **What was called a Project is now a Codebase**: the repositories, Kits, Memory, ContextPacks and Secrets that Runs work in. Every derived name follows: ProjectKit becomes CodebaseKit, RunnerProjectGrant becomes RunnerCodebaseGrant, the `project` Runner scope and Package layer become `codebase`.
- **The rename is clean and breaking.** Kitman is 0.x. Tables, API fields, CLI flags, MCP operations, `kitman.config.ts` keys and routes are renamed, and a migration moves the data. No aliases are kept.

## Consequences

- Each existing Project row becomes a Codebase. Each existing Initiative becomes a Project with its Milestones and Tasks. No Initiatives exist until someone groups Projects.
- In GitLab, a "project" is a repository, which is what a Kitman Codebase holds. The UI never puts "Project" next to a repository name. Repositories always appear under Codebase.
- Earlier ADRs keep their wording. Where they say Project in the repository sense, read Codebase.

## Not doing

- Kinds of Codebase. A later kind, such as one for design work, can be added when there is a second kind to build.
- Nested Initiatives.
- Linking Tasks to Initiatives directly.
