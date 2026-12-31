---
title: Inbox guide
description: What arrives in your Inbox, acting on it in place, the review queue, commenting on a diff and the My Teams view.
---

# Inbox guide

Kitman opens on your Inbox: the work that needs you, and news about the work you care about. Each item is one Task, Run or Proposal, with every Notification about it, newest first, and what is new since you last looked.

The list shows one row per Task: a Task's own news and its Runs collapse into it, headed by the Task's key and title once, with what happened last and how many Notifications it holds. Its icon and colour say how the work stands: succeeded, failed, canceled, needs you, or news that asks nothing. A row that asks for an action leads with it and reads **Needs you**.

## What arrives

You hear when:

- a Question waits on your answer, as a Run's Delivery Owner or the assignee of its Task;
- a Run you own failed, finished with a ChangeRequest ready to review, or waits because no Runner is online;
- a Run you own, of any Loop, ended partial, as its Run page shows it, while its Task's ChangeRequest is still open, such as a Conductor that handed back or needs you: the item stays until a Run starts on that Task or ChangeRequest, or the ChangeRequest merges or closes;
- a Run could not start for a Task you moved to a state agents pick up from (see [Handing work to agents](/docs/handing-work-to-agents#when-a-run-cannot-start));
- a Question a [PM](/docs/missions-and-views) asked you or handed on to you is answered: its item asks **Was this yours to decide?**, and stays, so you can change your rating, until you mark it done;
- a Proposal waits on your decision;
- a Task is assigned to you, or someone mentions you;
- a Task you subscribe to gets a comment, changes state, has Run progress, or its ChangeRequest changes.

You subscribe to a Task by being its assignee or creator, commenting on it, being mentioned in it, or following it. Nobody is told about their own action.

Items that ask for an action (answer, review, retry, decide, start) clear themselves once the action is taken anywhere: in the Inbox, on the Task page, in the CLI or through an agent.

## Acting in place

Open an item to act on it without leaving the Inbox: answer the Question, decide the Proposal, retry the Run or start another Loop, open the ChangeRequest, triage the Task, change its state, assignee or priority, or reply.

Mark items read or unread, done, or snooze them until later today, tomorrow, next week or a date and time you pick; on a row that collapses several, each acts on all of them, and opening the row shows every Notification and action it holds. Hover or focus a row's button to see what it does and its key. A new Notification brings a done item back. Unsubscribe from a Task to stop hearing about it.

From the keyboard: **J** and **K** move between items, **Enter** opens one and **Esc** closes it, **E** marks it done, **U** read or unread, **H** snoozes, and **Z** undoes the last done or snooze. With a Task open, **C** replies, **S**, **P** and **A** change its state, priority and assignee, and **R** starts a Run. **?** lists them all with the control that does the same.

New items arrive live, and the navigation shows how many are unread.

## Review queue

The **Review queue** lists everything waiting on you, oldest first, on one page: your Teams' open ChangeRequests that wait on a person's review, plans to review, the open Run Questions you may answer, and, for Workspace owners and admins, proposed Memory. Each item shows its Task, its Run, how long it has waited and who asked: the Run's Loop and the person who started it, or whoever opened the ChangeRequest or proposed the Memory.

From the keyboard: **J** and **K** move between items, **A** approves, **R** requests changes, **O** opens the item on its own page and **S** skips it to the end of the queue for now. On a narrow screen, **Enter** opens the item in place of the queue and **Esc** goes back to it. What approve and request changes do depends on the item:

| Item          | **A**                                               | **R**                                        |
| ------------- | --------------------------------------------------- | -------------------------------------------- |
| ChangeRequest | Approve its head                                    | Request changes, in your words               |
| Plan          | Approve the plan, or take the recommended next step | Answer in your own words, or refine the plan |
| Question      | Take the recommended answer                         | Answer in your own words                     |
| Memory        | Accept it                                           | Reject it                                    |

An item leaves the queue as soon as it is resolved, here or anywhere else: on the forge, on the Run page, in the CLI or by its Run taking a default. A ChangeRequest leaves once it closes or merges, or once a person approves or requests changes on the head under review; it comes back when a new head is pushed. A review on GitHub or GitLab counts once the forge's webhook reports it, and only a person's: not a bot's, not the account Kitman reviews as, and not approval rules that pass with no approver.

## Commenting on a diff

Wherever Kitman shows a ChangeRequest's diff, select one or more lines to comment on them. The comment box names the file, the side (old or new), the lines and the head commit you read. Each comment waits in your pending review, in this browser, until you submit the review:

- **Comment** records the comments on the ChangeRequest.
- **Request changes** records the review as changes requested and sends every comment, with its file, lines and head commit, as one note to the Run working on the ChangeRequest. An agent writing that branch reads it at once in its live Session; otherwise the next Step that writes the branch reads it, in that Run or a Run it called on the branch, such as Conductor. Review and Release Steps never get it. When no Run is working on it, the Loop that wrote it starts a new Run on that ChangeRequest's branch from your review, which reads the note first. Kitman shows whether the note is queued, delivered or not delivered, and why; **Send again** sends a note that reached no agent to where the work is now.
- **Approve** approves the head you read, with your comments.

Each comment then shows where it stands: **Sent** once the agent got the note, **Addressed in** the commit the agent's Run pushed after reading it once that commit changed the comment's lines, or **Resolved** once a person resolves it. A comment is marked **Outdated** when a later head changed its lines or dropped them from the diff; a comment on a file the diff no longer shows is listed under the diff, with its status. Your pending review is kept for you alone: another person signed in to the same browser does not see it.

## My Teams

**My Teams** shows what is happening across your Teams, by Task, in four groups: **Needs you**, **Waiting on you**, **Working** and **Finished**. It is a tab of the Inbox. Use it to help where work is stuck. A Task with an open ChangeRequest never drops out of it: once nothing else places it, such as a Run that is working or a recent Closure, it is in **Waiting on you**, even when no Run of it is in view.

## In a terminal

```sh
kitman inbox
kitman inbox --progress
kitman inbox --closed --filter pm
kitman decide question:<id> <option id>
kitman decide question:<id> --reply "Why is this needed?"
kitman decide <decision> --overturn
```
