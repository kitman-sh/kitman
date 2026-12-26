---
title: Handing Work to Agents
description: Ready for agents, each Task Type's default Loop, the Research Loop and what to do with a Start item in the Inbox.
---

# Handing Work to Agents

People create Tasks and hand them to agents. An agent works on a Task through a Run of a Loop, and the Run's progress moves the Task through its Team's workflow.

## Ready for agents

Moving a Task to a state agents pick up from, such as **Ready for agents**, or creating it in one, starts its Task Type's default Loop for it. Creating a Task with a Loop chosen, or by starting a Run from words, starts only that Run, and the tickets Plan builds itself and a Firewatch alert's Task start only the Runs their Loops give them. Tickets filed as Tasks are picked up once their blockers are related; Plan's File as Tasks waits until the Plan Run ends without building them. You become the Run's Delivery Owner: its Questions and its handoff come to you. When a tool you set up, such as Kitman's MCP in your coding agent, moved it, you are still the Delivery Owner; when a Run's agent moved it, that Run's owner is. When another agent or a Triage Rule moved the Task, the Task's assignee is the Delivery Owner, or else its human creator, or else the owner of the Run that created it; with none of these, its Team gets a **Start** item in the Inbox. The Run queues for a Runner like any other, by the Task's priority.

Nothing new starts while the Task already has a Run that has not finished. To give a new Task blockers before it starts, create it in another state, add its relations, then move it.

Each pickup is listed by `kitman loop starts` (`loops.automaticStarts`) as a `task.picked_up` Event, and each release by a finished blocker as `task.unblocked`: the Run it started, or why it started none, such as the blockers it waits on or the Run it already has. A blocker in another private Team is listed only as a count. A start Kitman tries again after it was refused is listed as `task.retried` once it starts a Run.

Any state can hand Tasks to agents. In the Team's settings, the **Workflow** tab has a switch with a robot on each state that turns agent pickup on or off; the same robot marks those states in lists and menus. A Triage Rule can accept a Task straight into such a state, so routine work goes from intake to an agent without waiting on a person.

## What the Run does to the Task

With the default workflow, the Task follows its Run:

- the Run starts: **In Progress**;
- its ChangeRequest opens: **In Review**;
- its ChangeRequest merges: **Done**;
- the Run finishes without a ChangeRequest, as Research does, or a Build whose implementer found nothing needed changing: **In Review**, for a person to look at;
- the Run is blocked, as a full-auto Build is when findings still stand after its last rebuild, or when its Review rounds are not converging: **Blocked**. Its blocker is on the Task's timeline. Move the Task on once you have dealt with it; a new Run moves it to **In Progress**.

A ChangeRequest someone opens by hand on a branch named with the Task's key moves the Task too. The Team's Workflow tab changes where each milestone goes. Each Run or ChangeRequest moves the Task once per milestone, and never out of Done, Canceled or Duplicate.

The Task's subscribers (its assignee, creator, commenters, people mentioned in it and followers) hear in their Inbox as the Run progresses and its ChangeRequest changes.

## Choosing each Task Type's default Loop

Under **Settings → Task Types**, each Type has a **Default Loop**. Feature, Bug, Refactor, Docs and Migration start with Build, which changes code in a repository. Investigation starts with Research, and Performance starts with Hillclimb. Choose any Loop your Workspace has, including one you deployed, or **No default Loop**.

Build needs a repository: the Task's own, else its Team's default, which can be any repository in the Workspace. With neither, it uses the repository the Task's earlier Runs all used, else one the Team owns, else the repository the Team's earlier Runs all used. Runs in more than one repository suggest none, and the launch asks for one. Research and other Loops that need no repository run without one.

## The Research Loop

Research answers an Investigation Task's question. A researcher Agent investigates against primary sources, attaches a report to the Run with its citations, and posts the report's summary to the Task's timeline. The Run finishing moves the Task to In Review, so you read the report and decide what to build.

When an Investigation asks for a change to the repository, such as a research note kept there, start it with Build. Build lands the change once its checks and reviews pass, and records the conclusion and its sources in the ChangeRequest. Given an Investigation that only asks a question, Build stops after one short read of the Task and names Research.

## Waiting on other Tasks

A Task with an open blocker stays in **Ready for agents** and shows what it is waiting on, such as "Waiting on KIT-158". It starts by itself once its last blocker is done, owned by whoever would have owned it when it was moved there: you, if you or a tool or Run acting for you moved it, else its assignee, else its creator. If it has none of these, it stays there and its Team gets a **Start** item in the Inbox.

Only a Task in a completed state counts as done. A finished Run or an open ChangeRequest on a blocker starts nothing, and neither does a canceled blocker: remove its relation to release the Task.

To start it now, use **Start run** and choose **Start anyway**, or pass `--override-blockers` to `kitman run start` or `kitman task assign`. That applies to that one start: the relation stays, and the Run records who overrode and which blockers were open. A person, or an agent acting for one, can do this. A Loop's own agents cannot.

## When a Run cannot start

When Kitman cannot start a Run for the Task, the move still happens, and the person who moved it gets a **Start** item in their Inbox. It says what is missing: the Task Type has no default Loop, the Loop no longer exists, or the Loop needs something Kitman could not choose, such as a repository. The Task page, its board card and its list row say the same, as **Agents cannot start it**, until a Run starts or the Task leaves the pickup state.

Kitman tries the start again about once a minute while the Task waits there, so it starts by itself once what stopped it is fixed: a Kit deployed with a Loop that can run, a repository bound, a Secret set. A start refused again for the same reason tells nobody again; one refused for a new reason replaces the **Start** item, so the Task shows why it cannot start now.

To start it sooner, or to give what Kitman cannot choose, open the item and use **Start run** in it: pick the Loop, and give what is missing, such as the repository to work in. The item clears itself once a Run starts for the Task, or when the Task leaves the state.

## Starting a Run by hand

**Start run** on a Task starts its Type's default Loop without moving it. See [Starting Runs from a Task](/docs/task-composition#starting-runs-from-a-task).
