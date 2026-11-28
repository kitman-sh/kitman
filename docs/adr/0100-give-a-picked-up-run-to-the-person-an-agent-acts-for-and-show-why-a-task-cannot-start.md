# Give a picked-up Run to the person an agent acts for, and show why a Task cannot start

- Status: Accepted
- Date: 2026-11-21
- Amends: ADR-0099 (who owns a pickup's Run, and where a pickup that cannot start is seen)

## Context

Thirteen Tasks agents had created went to Ready for agents and started nothing: each pickup found no assignee and no human creator to own its Run. They were moved through tools and Runs acting for a person, but pickup saw only an agent. The reason was only in `loops.automaticStarts`, so on the Task page and the board the Tasks looked queued.

## Decision

- **An agent moves for its person.** A Task Actor may name `onBehalfOf`, the person an agent acts for; a delegated tool, such as Kitman's MCP set up by a person, records its person there. Pickup gives that person the Run, as it does a person who moves the Task themselves.
- **A Run's agent moves for the Run's owner.** An agent acting as `run:<id>` moves for that Run's Delivery Owner, before the Task's assignee.
- **A held Task's Run goes to whoever moved it.** The Task records the person behind its move into the pickup state, and a release when its blockers finish starts the Run for that person, as the move would have.
- **A Task a Run made falls back to that Run's owner.** With no mover's person, assignee or human creator, the owner of the Run that created the Task owns its pickup's Run.
- **The Team names no owner.** No Team setting picks one; a pickup nobody owns still asks the Team in the Inbox.
- **The Task shows why it cannot start.** A Task in a pickup state with an unresolved Start Notification shows what its Run still needs, as `cannotStart`, on its page, board card and list row. It goes once a Run starts on the Task or the Task leaves the pickup state, as that Notification resolves.

## Consequences

- An agent with no person and no Run, on a Task with no assignee and no human or Run creator, still starts nothing, and now says so on the Task.
- Reads of Tasks also read their unresolved Start Notifications, by the Notifications' subject index.
