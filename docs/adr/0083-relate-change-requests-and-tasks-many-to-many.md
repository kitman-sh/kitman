# Relate ChangeRequests and Tasks many to many

- Status: Accepted
- Date: 2026-11-02
- Amends: [ADR-0039](0039-use-one-canonical-change-request-identity.md) (a ChangeRequest has one owning Task)

## Context

A ChangeRequest had exactly one owning Task, in `change_requests.task_id`. Real delivery does not fit that rule:

- One ChangeRequest can deliver several Tasks, such as a batch of fixes or an epic's branch.
- A ChangeRequest can deliver no Task at all. A scheduled Sweep's dependency batch has none, so it was never recorded, and the Shepherd it handed the ChangeRequest to could not find it.

Everything that enforced the single owner existed only for that rule:

- **AssociationConflict.** When a ChangeRequest's signals named two Tasks, it was held back from both until a person picked one.
- **The association revision, and reassign.**
- **A `role` per ChangeRequest** (primary, supporting, replacement). Nothing acted on it.

## Decision

- **A ChangeRequest relates to any number of Tasks, and a Task to any number of ChangeRequests.** The relation lives in `change_request_tasks`, with one row per pair. A ChangeRequest with no Task is a whole ChangeRequest: it is recorded, watched, reviewed, and can be shepherded and merged.
- **Every signal links.** A TaskLink, a Task key in the branch name, and the Run that opened the ChangeRequest each link their Task. Signals that name different Tasks link them all, so AssociationConflict and its table, endpoints and settings page are deleted.
- **A private Team's work links only within that Team.** A link writes the ChangeRequest's title and reviews into each linked Task's thread, so a ChangeRequest and a Task of different Teams link only when both Teams are visible to the Workspace. A signal across that line links nothing, and linking by hand is refused with `private_team_link`. Links made before a Team turned private stay.
- **Unlinking leaves a suppression.** The row stays, with `unlinked_at` set, so the same signal does not attach that Task again. Linking it again by hand clears it. This is the AssociationSuppression, now per Task.
- **Each linked Task gets the ChangeRequest's lifecycle.** When the ChangeRequest opens or merges, every linked Task gets the milestone and the notification. A ChangeRequest with no Task changes no Task. A review belongs to the ChangeRequest. It carries no Task, and each linked Task sees it through the link.
- **Readiness checks every linked Task's acceptance criteria.** With no Task, no criteria apply.
- **The API shows `taskIds`.** `ChangeRequest.taskId`, `role`, `associationStatus` and `associationRevision` are gone. A person links a Task with `POST /change-requests/:id/tasks` and unlinks one with `DELETE /change-requests/:id/tasks/:taskId`. The association preview and the conflict endpoints are gone.
- **The migration moves each existing owner into `change_request_tasks`.** An unlinked association becomes a suppressed row. Open conflicts are dropped: their ChangeRequests were never recorded, and the next webhook links every Task they name.

## Consequences

- A Task's ChangeRequests and a ChangeRequest's Tasks are both one join away.
- Merging one of a Task's several ChangeRequests still applies `merged` to the Task, as it did before. When a Task needs all of its ChangeRequests merged, the Task's workflow decides that, not the link.
- Breaking API change in 0.x: clients that read `taskId` read `taskIds`.
