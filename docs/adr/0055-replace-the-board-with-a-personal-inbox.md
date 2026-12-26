# Replace the Board with a personal Inbox

- Status: Superseded by [ADR-0120](0120-replace-the-personal-inbox-with-a-decision-inbox.md)
- Date: 2026-10-12
- Supersedes: ADR-0049 where it makes the Board the surface for what needs a human and stores no items or acknowledgements
- Amends: ADR-0046 (Inbox returns to the vocabulary, as a person's Notifications)

## Context

The Board (ADR-0049) replaced Today and the old Inbox, whose stored occurrences needed grooming. It derives its cards on every read and stores nothing. But it is not personal: it shows every Run that needs a human, in every Project. It also says nothing about the work people do on Tasks, such as assignments, mentions, comments and state changes, which ADR-0053 brings back.

People need one place that keeps them in the loop on the work they are part of and lets them act on it, so that they could almost live there.

## Decision

- **The Board becomes the Inbox.** It is the first item in the navigation and the page Kitman opens on.
- **The Inbox is personal and built from stored Notifications.** A Notification has a recipient, a kind, a subject (a Task, a Run or a Proposal), the actor, a short summary of what happened, and its read, done, snoozed and resolved times.
- **Who is notified:**
  - when a Question opens: the Run's Delivery Owner, and the Task's assignee when that is someone else;
  - when a Run fails, is canceled or expires, has a ChangeRequest ready to review, or waits with no eligible Runner online: its Delivery Owner;
  - when a Proposal opens: the people who may decide it;
  - when a Task is assigned: the assignee;
  - when someone is mentioned in a Task's description or comments: that person;
  - when a Task gets a comment, changes state, or one of its Runs starts, reaches a milestone or finishes: the Task's subscribers. Those are its assignee, its creator, people who commented on it or were mentioned in it, and its followers (ADR-0033).

  Nobody is notified of their own action.
- **Notifications are written in the same transaction as the change that causes them.** A notification is never lost, and one is never sent for a change that did not happen.
- **A Notification that asks for an action resolves itself** when the action is taken anywhere: the Question is answered, the Run is retried or succeeds, the ChangeRequest merges or closes, or the Proposal is decided. Nobody grooms the Inbox.
- **An item is everything one person was notified of about one subject.** The person marks it read or unread, marks it done, snoozes it until a time, or unsubscribes from the Task. A new Notification brings back a done item.
- **Acting happens in place.** Opening an item shows its subject, such as the Task pane, the Run or the Proposal, with the action the item asks for at hand.
- **The My Teams view** keeps what the Board showed: what needs a human and what is moving, across the person's Teams. It is derived on every read from Runs, Questions, ChangeRequests, Proposals and Runner health.
- **Notifications reach the browser live** on a personal live scope.

## Consequences

- Each change writes one row per recipient, and the rows grow with use.
- "Board" leaves the vocabulary, and the `kitman board` command and the MCP Board operation become their Inbox equivalents.
- The Inbox depends on the Task model of ADR-0053 for assignments, mentions, subscriptions and Task history.

## Not doing

- Email, push or chat delivery, digests, and per-kind notification preferences.
- A retention policy for done Notifications. Add one when their volume matters.
