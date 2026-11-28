# Have agents state a Task's Promise and what is out of scope

- Status: Accepted
- Date: 2026-11-25
- Amends: [ADR-0053](0053-manage-tasks-in-teams-with-triage.md) (what a Task holds, and what an agent must give to create one)

## Context

From November 21 to 25, 2026, Kitman Runs cost $1,642 at list prices. Five of 49 Tasks took $514 of it. An agent created all five outside Plan, where nothing asked about size.

Length doesn't predict cost. Over 40 Tasks created on November 15, the rank correlation with cost was 0.16 for the number of Acceptance Criteria and -0.11 for the length of the description. The costliest Tasks read as promises over an open-ended space, such as every path, every replay or any source code. Review traces each rule through every input it can get, so such a Task probably has no end of findings. This cause is a reading of those Tasks, not a measurement.

## Decision

- **A Task has a Promise and an Out of scope list.** Both are optional for everyone. The Promise is one sentence that says what is true once the Task is done. Out of scope lists the cases the Task does not handle.
- **A Team setting makes them required for agents.** It is off by default. With it on, an agent's `teamTasks.create` without a Promise is refused, and the refusal carries the scoping text. An open-ended Promise needs a non-empty Out of scope list. The agent judges whether it is open-ended, because a check for words such as "every" is dodged by rewording.
- **The check is at creation.** The author still has the context then. A check at a Run's start would hold a Task that nobody is left to answer for.
- **Some creators are exempt.** A person can save a bare title. A Task from an Event, from an alert or from launching a Run from words needs neither field. `PlanTicket` keeps both optional, so other Teams' Loops still build, and the software-engineering Kit's Plan requires them.
- **Build and Review read both.** A finding in an out-of-scope case is reported and does not block, unless it is a blocker. An agent therefore cannot list away a security hole or lost data.

## Consequences

- An agent that calls `teamTasks.create` in a Team with the setting on must retry with the fields.
- A filled field doesn't make a good one. Plan review checks tickets filed by Plan and by File Tasks, and nothing checks a single Task.
- An agent that creates related Tasks one by one gets past plan review.

## Not doing

- A limit on Acceptance Criteria or length, which predicts nothing.
- A size limit in Build, which comes after the money is spent.
