---
title: Missions
description: A Mission is work that ships together, across Teams and repositories.
---

# Missions

Put Tasks in a Mission when they ship one thing. A launch. A migration. Its progress comes from its Tasks, so nobody writes status by hand.

::ways

#web

Make one under **Workspace → Missions**. Then set **Mission** on each Task.

#terminal

```sh
kitman task mission ENG-142 "Single sign-on"
```

#agent

> Put ENG-142 in the Single sign-on Mission.

::

## Start from a goal

Don't write the Tasks yourself. Give [Plan](/docs/loops/plan) the goal. It asks what it must, writes the Tasks with their order, and has them reviewed. You approve, comment or change.

```sh
kitman run start plan "single sign-on for the admin app"
```

## Milestones

Stages on the way, in order. Each can have a date, and each can [release](/docs/use/releases) when it's done.

## A PM

Turn one on and it drives the Mission for you: it starts Tasks in order, retries what stalled, narrows what won't finish, and drafts the updates.

```sh
kitman pm on "Single sign-on"
```

```sh
kitman pm show "Single sign-on"
```

It acts with your authority, never more. Turn it off any time with `kitman pm off`.

## Visions

A Vision is why you do it: a goal, with numbers that say whether it holds. It groups the Missions that get you there.

More in [every detail about Missions](/docs/missions-and-views).
