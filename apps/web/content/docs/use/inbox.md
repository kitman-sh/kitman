---
title: Inbox
description: What needs you, and nothing else.
---

# Inbox

When the dog holds the ball, something needs you.

::ways

#web

Open **Inbox**. **J** and **K** move, **Enter** opens, **E** is done.

#terminal

```sh
kitman inbox --unread
```

#agent

> What needs me in Kitman?

::

## Answer a Question

A Loop stops only for what's yours to decide. Each Question has options, a pick, and why.

::ways

#web

Click an option, or write your own answer.

#terminal

Enter takes its pick:

```sh
kitman run wait <run> --until attention
```

#agent

Your agent waits with `wait_run`, asks you, and answers for you.

::

The Run goes on from there. Nothing it did is done again.

## What lands here

- a Question
- a Run that failed, or that's ready for review
- a Task assigned to you
- news about Tasks you follow

Items that ask for something go away once it's done, by you or anyone else.

## Finished it by hand?

Close the Run, so nothing waits for you anymore. **Close** on its page does the same:

```sh
kitman run close <run> --complete --reason "finished by hand in !412"
```

Nobody will finish it? Say `--abandoned` instead of `--complete`.

## Not now

Press **H** to snooze. It comes back when you said:

```sh
kitman inbox snooze run:<id> --until 2027-01-04T09:00
```

## Everyone's

```sh
kitman inbox my-teams
```

More in [the full Inbox guide](/docs/inbox).
