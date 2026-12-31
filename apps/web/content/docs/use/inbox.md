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
kitman inbox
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

## Decide from a terminal

```sh
kitman decide question:<id> <option id>
kitman decide question:<id> --reply "Why is this needed?"
kitman decide <decision> --overturn
```

## In progress and closed

```sh
kitman inbox --progress
kitman inbox --closed
```

More in [the full Inbox guide](/docs/inbox).
