---
title: Tasks Guide
description: Teams, keys, Workflow States, Task Types, Labels, relations, sub-tasks, moving Tasks and starting Runs.
---

# Tasks Guide

A Task is a piece of work. Kitman is where Tasks live: people create, shape and plan them here, and agents work on them through Runs.

## Teams and keys

Every Task belongs to exactly one Team. A Team has a key, such as `ENG`, and its Tasks are numbered within it: `ENG-1`, `ENG-2`. Everyone in the Workspace can see and change every Team and every Task. Anyone can create a Team, join or leave one, and add a colleague to one.

A new Workspace starts with a first Team named after it, so you can create a Task straight away. Find every Team under **Work → Teams**, with its key and member count.

Renaming a Team's key gives its Tasks new keys. Every key a Task has had keeps working, in links, branch names and ChangeRequests.

## Workflow States

Each Team has its own ordered Workflow States, each in one of these categories: triage, backlog, unstarted, started, completed, canceled and duplicate. A new Team starts with Triage, Backlog, Todo, Ready for agents, In Progress, In Review, Blocked, Done, Canceled and Duplicate, and new Tasks land in Backlog.

In the Team's settings, the **Workflow** tab adds, renames, recolours, reorders and removes states. Removing a state asks where its Tasks go. The same tab picks the default state for new Tasks, the states agents pick work up from (see [Handing work to agents](/docs/handing-work-to-agents)), and where milestones move Tasks: a Run starting, finishing, failing or being blocked, and a ChangeRequest opening or merging. A Task in Done, Canceled or Duplicate is never moved back by a milestone.

A Team view has three tabs: Active shows unstarted and started Tasks, Backlog the backlog, and All every Task outside Triage, including completed and canceled ones.

## Creating and editing Tasks

Press **C** or use **New task** in a Team view. A title is enough; everything else is optional. Keep the form open to capture several Tasks in a row. Filing a Task in a Team you are not a member of sends it to that Team's [Triage](/docs/triage).

Open a Task beside its list, or on its own page. The description is markdown and saves as you type. If someone else changes it while you edit, Kitman tells you instead of overwriting their work. The Promise is one sentence that says what is true once the Task is done. Acceptance Criteria are an ordered list that reviews and Runs hold the work to. Out of scope lists the cases the Task does not handle: outside a private Team, a review reports a problem in one without holding the change, unless it is a blocker. All three are optional.

A Team can require agents to state a Task's scope. An owner or admin turns on **Agents must state a Task's scope** under **Settings**, **Forges**, **Edit delivery**, or a signed-in person with access to the Team runs `kitman team scope <team> required`; an agent cannot change it. A Task an agent creates without a Promise is then refused with [how to scope a Task](/docs/scope-tasks), and it creates the Task again with one. A Task from a person, an Event, an alert, launch words, a plan ticket or a Proposal a person approves needs none.

Change a Task's state, priority, assignee, Labels, repository and Task Type from the list, the board or the Task page. From the keyboard: **S** state, **P** priority, **A** assignee, **L** Labels, **T** Task Type, **M** move to another Team, **R** start a Run, **X** select. **?** lists every shortcut with the control that does the same.

Select several Tasks to change their state, priority, Task Type, assignee, Labels, repository or Team in one action.

The timeline shows comments, every change and Run milestones together, each saying who made it: a person, a Triage Rule, triage duty or a Run. Mention a colleague in a comment or description to tell them.

## Repositories

A Task may name any repository in the Workspace, or none. A repository matters when work has to happen in it: a Run that changes code works in the Task's repository, else in its Team's default repository, else in the one repository the Task's or Team's earlier Runs used.

## Task Types

Every Task has a Task Type. A Workspace starts with Feature (the default), Bug, Refactor, Docs, Migration and Investigation. Each Type has an optional Outcome and an optional default Loop: Build for code changes, and Research for Investigations.

Under **Settings → Task Types**, anyone can add, rename, recolour or remove a Type, and choose its Outcome and default Loop. Removing a Type asks which Type its Tasks get instead.

## Labels and priority

Labels are shared by every Team. Anyone can create, rename, recolour or delete one under **Settings → Labels**, and deleting a Label removes it from its Tasks.

Priority is urgent, high, medium, low or none. Tasks without a priority sort last.

## Relations and sub-tasks

A Task can block another, relate to another, or duplicate another, in any Team. Kitman refuses a blocks relation that would form a cycle. Blocks relations are the build order agents follow.

Break a Task into sub-tasks, in its own Team or others. The parent shows each sub-task's state and how many are done.

## Moving a Task to another Team

**Move to** (or **M**) shows the Task's new key and state before you confirm. The Task gets the next number in the new Team and the first state there of the same category. If you are not a member of that Team and it has Triage on, the Task goes to its Triage instead. Labels, repository, assignee, priority, relations, Project and sub-tasks stay. The old key keeps resolving.

## Starting Runs from a Task

**Start run** on the Task page, the Task pane or a list row starts the Task's Type's default Loop for it. Any other Loop is one click away in its menu. The Task page shows the current Run's live status, any Question waiting on you, earlier Runs, and links to evidence and the ChangeRequest.

From a terminal, `kitman run start <loop> <task key>` does the same, and `kitman run start <loop> "<words>"` creates a Task from the words in your Team and starts the Loop on it.

Copy a Task's branch name to name your branch: a ChangeRequest opened from it is linked to the Task and moves it through the workflow.
