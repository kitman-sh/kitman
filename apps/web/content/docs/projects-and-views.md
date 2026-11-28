---
title: Projects and Saved Views
description: Plan cross-Team work in Projects with Milestones, and save the ways you look at Tasks.
---

# Projects and Saved Views

## Projects

A Project is a deliverable that spans Teams, such as a launch or a migration. Find them under **Work → Projects**. Anyone in the Workspace can create, edit or delete one.

A Project has a name, a description, a lead, a status (planned, active, paused, completed or canceled) and a target date. Inside it, ordered Milestones mark the stages toward the deliverable, each with an optional target date.

Put a Task into a Project, and into one of its Milestones, from the Task's properties. Its progress is worked out from its Tasks' states: completed Tasks over all Tasks, leaving out canceled and duplicate ones. The Project shows it overall, per Milestone and per Team, so nobody updates progress by hand.

Deleting a Milestone or a Project takes its Tasks out of it; the Tasks stay.

### When a Project releases

By default Release runs after each merge. Under **Settings → Delivery and releases**, the Workspace sets when Release runs, and a Team can choose its own: on each merge, when a Milestone is done, or when the Project is done. A Project sets its own on its page, under **Release**, and otherwise inherits its Team's. A Shepherd or Release Run can still override it for itself, for example to release a hotfix on merge.

Name a Project by its version, such as `0.11.0`. When a Project releases per Milestone, the last Task of each Milestone to finish starts one Release: each Milestone before the last cuts the next release candidate (`0.11.0-rc.1`, `0.11.0-rc.2`, ...), and the Milestone that finishes the Project cuts `0.11.0`. When it releases per Project, one Release cuts `0.11.0` once all its Tasks are done. Canceled and duplicate Tasks do not hold a Milestone or Project open. Merges in between start no Release. A Project that releases on each merge, by its own setting or one it inherits, never cuts its version: each merge ships under the next version tag, and the Project's page says so under **Release**. The Release Run shows the Milestone or Project that started it and the Tasks it ships, and every Shepherd and Release Run shows the trigger it used and where that came from.

From a terminal, `kitman release workspace|team <team>|project <project> [merge|milestone|project|inherit]` reads or sets it; Code Mode's `workspaces.releaseTrigger`, `teams.releaseTrigger` and `projects.releaseTrigger` do the same.

### Where a Project's work lands

By default every Task's ChangeRequest targets the repository's default branch. Under **Settings → Delivery and releases**, the Workspace sets where delivery lands, and a Team can choose its own; a Project sets its own on its page, under **Delivery**, and otherwise inherits its Team's. On an epic branch, each sub-task's Build branches from its epic's branch (`feature/KIT-1` by default) on a branch of its own (`feature/KIT-1-KIT-2`), its ChangeRequest targets the epic branch, and Shepherd merges it there and keeps the epic branch up to date with the default branch. Once every sub-task is done, the epic's ChangeRequest to the default branch opens, and Release runs only after it merges. A Build, Review, Shepherd or Release Run can override it for itself with `deliveryTarget: default_branch`, for example to ship a hotfix from a sub-task straight to the default branch. Every such Run shows where it landed and where that came from.

From a terminal, `kitman land workspace|team <team>|project <project> [default|epic|inherit]` reads or sets it; Code Mode's `workspaces.deliveryTarget`, `teams.deliveryTarget` and `projects.deliveryTarget` do the same.

## Filtering and arranging Tasks

Every list of Tasks has **Filter**, **Group by** and **Order by** controls. A filter matches all or any of its conditions, and each condition can be negated. Filter on Team, state, state category, assignee (someone, nobody or you), creator, priority, Labels, repository, Project, Milestone, parent, Task Type, text, created and updated dates, and Run status: has an active Run, its latest Run needs a person, or it has no Run.

Group by state, Task Type, assignee, priority, repository, Project or Milestone, and order by your manual order, priority, creation, last update or key. **Triage** includes Triage Tasks, which are left out otherwise.

Switch between the list and board layouts. A board has a column per Workflow State: drag a card to another column, or use **Move to** on a card from the keyboard. Dragging within a column changes the manual order.

## Saved Views

**Save view** keeps a filter, grouping, ordering and layout under a name. Choose who sees it: only you, your Team, or everyone in the Workspace. Anyone can change a Team or Workspace view; only you can change your own.

Find saved views under **Work → Views**. Open one, change it, and **Update view**, or **Save as new view** to keep both.

**My tasks** lists the Tasks assigned to you, created by you, and those you subscribe to.
