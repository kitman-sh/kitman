# Release a Mission's Backlog as Runner slots allow

- Status: Accepted
- Date: 2026-12-30
- Task: KIT-1661
- Amends: [ADR-0110](0110-drive-a-vision-with-a-pm-loop-and-talk-to-it-in-a-harness.md) (a PM no longer queues all of a Mission's Tasks at once), [ADR-0106](0106-ship-merged-work-before-builds.md) (what ships merged work)

## Context

A PM moved every unblocked Backlog Task of its Mission to the pickup state in one Step. On 2026-12-28 a PM that had been dead for long started 30 Builds within ten seconds, on a Runner with 8 io slots. A Conductor whose ChangeRequest had just merged only had to see that and end, but it had let its merge turn go, so its program queued behind the Builds, and the `drain` Release waited for it.

## Decision

- **A Task is released while there is room for it.** `releaseBacklog` takes the most urgent Task first, and releases it when fewer Tasks of its priority or a more urgent one want an io slot than the online Runners that serve its Team have. Kitman reads this at each release, so no Loop holds a number.
- **A Task wants a slot** while a Run of it holds one or queues for one, or while a Run moved it to pickup and its own has not started. A Run that waits on a person, a forge or an Event wants none, so it holds nothing back.
- **Every PM of the Workspace counts the same Tasks**, one release at a time, as they share the Runners.
- **Less urgent work holds no more urgent Task back.** That Task has to be in the queue to be claimed first.
- **One Task is released even without a slot**, as when no Runner is online, so that its Run shows why nothing starts.
- **The PM looks again within 15 minutes** while Tasks wait for room. Its Mission's Events wake it before that, but none tells it that a Runner came online or that another Mission's Build ended.
- **A Conductor ships merged work** once its ChangeRequest is in its forge's merge queue, or once it merged while a `drain` Release waits for it on its repository's default branch ([ADR-0132](0132-release-when-the-line-drains.md)). Kitman records on the ChangeRequest whether a Step last found, put, or left it in the queue, as no forge tells of each.

## Consequences

- In the worst case, with each priority released after a less urgent one, a Workspace has as many Tasks in the queue as it has slots for each priority.
- Tasks that wait for room stay in the Backlog, where a person can still reorder or park them.
- A Task that a PM moved to pickup and that cannot start keeps its place until a person resolves its Start Notification.

## Considered options

- **A limit in the PM Loop or a setting.** Rejected: it is wrong as soon as a Runner is added or removed.
- **Counting only the Mission's own Tasks.** Rejected: several PMs that start together would each fill every slot.
- **Only the claim order.** Rejected: 30 started Builds are work in progress, which goes ahead of every new Run.
