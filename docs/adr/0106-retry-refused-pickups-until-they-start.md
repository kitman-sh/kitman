# Retry refused pickups until they start

- Status: Accepted
- Date: 2026-12-01
- Amends: ADR-0099 (a refused pickup is tried again, and only the retry that starts a Run is recorded)

## Context

Pickup tried a Task's start once, when the Task entered a pickup state or its last blocker finished. A start refused for something outside the Task, such as a pinned Kit whose Loops admission refused, left the Task in Ready for agents until a person started it, though a deploy minutes later would have let it start.

## Decision

- **A refusal waits as a Start Notification.** A pickup that admitted no Run for something missing or refused already leaves an unresolved Start Notification, which the Task shows as **Agents cannot start it**. That notice is what marks a start to try again; it resolves when a Run starts or the Task leaves the pickup state.
- **The worker tries again every minute.** For each Task with an unresolved Start Notification, still in a pickup state and with no open blocker, it locks the Task and launches as release does, owned by the person who moved it there, else its assignee, else its creator.
- **Only a start is recorded.** A retry that admits a Run records it under a `task.retried` Event in `event_loop_starts`, and admission resolves the notice. A retry refused for the reason the Task already shows writes nothing and notifies nobody, so `loops.automaticStarts` and the Inbox do not fill with repeats. A retry refused for a different reason resolves the notice and sends a new one, so the Task shows why it cannot start now.

## Consequences

- A Task waits at most about a minute after the fix before it starts.
- A refusal whose reason changes notifies the Run's owner again; one that stays the same does not.
- Each minute, every waiting Task's launch is planned and rolled back; a partial index on open Start Notifications keeps finding them cheap.
