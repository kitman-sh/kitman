---
title: Triage
description: How work reaches a Team's Triage, the actions on it, triage duty and Triage Rules.
---

# Triage

Triage is where a Team reviews work before it joins the Team's workflow. Turn it on or off in the Team's settings, on the **Triage** tab. It is on for a new Team.

## What lands in Triage

With Triage on, a new Task goes to the Team's Triage when:

- its creator is not a member of the Team;
- an Event made it, or a Run nobody started by hand;
- someone created it from the Triage view;
- someone who is not a member moves it in from another Team.

Two kinds of Task a Run files skip Triage: a follow-up to the Run's own Task, and a ticket a Loop files with `hold`, which waits in the Team's first Backlog state with agent pickup off.

Every other Task goes to the state its creator chose, or the Team's default state. A Task in Triage shows why it is there. Team views leave Triage Tasks out unless a view asks for them, and the navigation shows how many are waiting.

## Working the queue

**Work → Triage** lists each Team's Triage Tasks, oldest first, with the open Task's content beside the list. For each Task:

- **Accept** (**1**) takes it into the Team's default state, or a state you choose.
- **Decline** (**2**) cancels it, with a reason its creator can read.
- **Duplicate** (**3**) marks it a duplicate of a Task you search for.
- **Snooze** (**H**) hides it until a time. New activity on it brings it back early.
- **Move** (**M**) hands it to the Team that should own it.

**J** and **K** go to the next and previous Task, and focus moves on to the next Task after each decision. **Z** undoes the last accept, decline or snooze. Every shortcut has a visible button.

## Triage duty

On the **Triage** tab, choose the members who share triage duty and their order. A Task that enters Triage with nobody assigned goes to the member whose turn it is, and the turn passes down the list. The Triage view shows who is next. A member who leaves the Team leaves the rotation.

## Triage Rules

Triage Rules sort incoming work before triage duty assigns it. A rule matches when all, or any, of its conditions hold:

- the creator is one of some people;
- the creator is, or is not, a member of the Team;
- how the Task was made: by hand, from a plan, from a launch, by an Event, by an alert, as a Run’s follow-up, or migrated;
- it has any or all of some Labels;
- its priority is one of some priorities;
- its repository is one of some repositories, or none;
- its title or description contains some text, ignoring case.

Each condition can be negated. A matching rule can set the Team, Task Type, assignee or repository, add Labels, set the priority, or accept the Task into a state, including one agents pick up from.

Rules run in order on each Task entering Triage, and turn on and off one by one. A rule that moves the Task to another Team hands it to that Team's rules next; no Team's rules run twice for one Task. The Task's timeline names the rule behind each change.

A rule that cannot apply, such as one naming a Label that was deleted, is skipped whole.
