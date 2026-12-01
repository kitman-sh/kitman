# Start Tasks created in a pickup state, and record every pickup

- Status: Accepted, amended by ADR-0106
- Date: 2026-11-19
- Amends: ADR-0057 (pickup also fires on creation, and a pickup nobody would own tells the Team) and ADR-0086 (each pickup and release is recorded as an automatic start)

## Context

Tasks sat in Ready for agents with every blocker done and no Run, and nothing said why. Pickup ran only when a Task's state changed, so a Task created straight into a pickup state never started. A Task an agent moved there with no assignee and no human creator started nothing and told nobody. And `loops.automaticStarts` listed only Event starts, so a pickup that was held, refused or that started a Run left no trace there.

## Decision

- **Creation picks up.** A Task created in a pickup state starts its Task Type's default Loop as a move there would, owned by its human creator, else its assignee. A Task that should wait on blockers is created elsewhere, given its relations, then moved. A Task created for a Run its caller starts or already runs is not picked up: one created with a Loop, by starting a Run from words, as a ticket Plan's Implement now builds as a Child Run (`createTasks` with `builds`), or as a Firewatch alert's Task, which its Run takes. That Run is its only start.
- **Filed tickets are picked up once related.** Tickets `createTasks` files without `builds`, as the File Tasks Loop and Hillclimb's external Tasks do, skip pickup at creation and in Triage intake, and are picked up in the same transaction once their `blocks` edges exist, wherever creation or a Triage Rule put them, so a ticket with an open blocker is held instead of started.
- **Plan holds what it may still build.** Plan's File as Tasks files with `builds`, since Implement now may follow in the same Run and build those Tasks as Child Runs. Finish, the round limit, or a failure before Implement now calls `createTasks` with `releases`, which picks up the Tasks this Run made of those tickets; Implement now releases only the tickets a Refine dropped. A filed ticket can still start before Implement now builds it, when its last blocker lands while the Plan waits or after a failed Plan released it and was resumed, so Kitman refuses a Child Run on a Task that has an unsettled Run outside the child's own ancestry, and Plan reports that ticket failed with the Run it already has. So pickup and Plan never both start a Run on one Task.
- **A ticket keeps its repository.** `createTasks` gives each Task the repository its ticket names, when the Workspace has it, so its pickup builds there and not on the Team's default.
- **Creation picks up last.** A Task created in a pickup state is picked up once its Project is set, so its Run delivers where the Project does.
- **Every pickup is recorded.** Each launch, on entering a pickup state or on release, stores a `task.picked_up` or `task.unblocked` Event for the Task and records under it, in `event_loop_starts`, the Run it admitted or why it admitted none: the blockers it waits on, the unsettled Run it already has, no owner, no default Loop, or the choice it misses. The record is read by anyone in the Task's Team, so it names a blocker only in that Team or a Team that is not private, and counts the rest, whoever owns the Run. `loops.automaticStarts` lists them with the other automatic starts. A Task Type with no default Loop records `-` as the Loop.
- **No owner tells the Team.** A pickup nobody would own gives the Team's members, else the Workspace's admins, a Start Notification, as release already did.
- **The Events start nothing themselves.** They are not taken in by When Clauses, so a pickup is never started twice. The Run keeps its manual trigger, so its Questions are still treated as attended.
- **Delivery mode does not gate pickup.** A gated Team's pickup starts work too; `auto` only changes what Kitman decides once a Run is going. Runner capacity and priority order the admitted Run as any other's.

## Consequences

- A caller other than `createTasks` that creates Tasks straight into Ready for agents and adds `blocks` edges afterwards starts them before the edges exist.
- A Plan Run canceled between File as Tasks and its end leaves the filed Tasks in Ready for agents unstarted until a person moves them or their last blocker lands.
- A `releases` call replayed after a lost lease records its pickups again; the launcher still admits no second Run.
- Every pickup writes one Event and one start row, including a held Task's.
