# Call a goal a Vision and a deliverable a Mission

- Status: Proposed
- Date: 2026-12-06
- Supersedes: the names of the goal and the deliverable in [ADR-0074](0074-call-a-deliverable-a-project-and-the-repository-boundary-a-codebase.md), and its rule that a deliverable may serve several goals; its two levels and Milestones on the deliverable stand. Who owns repository context is unchanged: the Workspace or a Team, as [ADR-0076](0076-let-the-workspace-or-a-team-own-work-context-and-keep-private-work-to-its-members.md) decided.

## Context

Kitman is getting a project manager that drives work to production on its own: it proposes the deliverables that serve a goal, plans them once a person accepts, and drives each to its done-when. "Initiative" and "Project" name containers that people manage. They say nothing about a goal that something is driving toward, and "Project" was chosen in ADR-0074 for familiarity with Linear, not for meaning.

## Decision

- **An Initiative is now a Vision**: an outcome that should hold for the people a Workspace's work serves, its own users or its customers, with the measures that show it holds. It never names a version; the Release that achieves it gets whatever its Version Scheme picks.
- **A Project is now a Mission**: a deliverable whose Tasks may come from any Team.
- **A Mission serves at most one Vision**, not several as Projects could. One Vision's project manager decides a Mission's priority and spends its Runner slots; two would compete. Shared work is split into one Mission per Vision.
- **A Mission's name never states a version either.** A Mission may have a planned version, apart from its name. This changes decision 2 of [ADR-0101](0101-give-teams-the-pieces-for-release-flows-and-let-each-compose-its-own.md): the `project-name` Version Scheme becomes `mission-version`, which reads the planned version where it read the name, and `auto` becomes `mission-version` then `semver-tags`. The migration moves the version each Project's name gives that scheme today into its planned version, so every Mission releases as its Project did and every Mission keeps a valid name; the rename's Task states the exact rules.
- **The rename is clean and breaking**, as ADR-0074's was: tables, API fields, CLI flags, MCP operations, routes, `releaseWhen: 'project'` (now `'mission'`) and `release.due`'s fields are renamed, a migration moves the data, and no aliases are kept.

## Consequences

- This is the second rename of "Project" in six weeks. Docs, the marketing site and Kit Loops that read `project` fields change with it.
- People coming from Linear no longer find "Projects" and "Initiatives"; the docs say what each became.
- An existing Project under several Initiatives must lose all but one in the migration. The migration keeps the first and keeps each other link as a removed Vision link, which shows only to someone who can see both the Mission and that Vision, so a private Vision or Mission stays hidden from non-members; nothing is written into the Mission's description.

## Considered options

- **Keep Project and Initiative, and add the project manager on top.** Cheaper, and familiar to Linear users, but the product's promise is that a goal gets driven, and the nouns should say so while Kitman is 0.x and a rename is cheapest.
- **Let a Mission serve several Visions.** Rejected: the project manager's authority over a Mission would be ambiguous.
