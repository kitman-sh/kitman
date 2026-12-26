---
title: What is Kitman?
description: A place for your team's work, where agents do the Tasks you hand them.
---

# What is Kitman?

You write a Task. An agent on your machine does it. You get a pull request to say yes or no to.

People and agents share the same Tasks, the same Inbox and the same history. Kitman keeps the order.

## What happens to a Task

1. You move it to **Ready for agents**.
2. A **Loop** starts. For a Feature or a Bug that is [Build](/docs/loops/build).
3. An agent writes the change on a branch, on your own machine.
4. Your checks run. Other agents review it.
5. If something is yours to decide, it asks you.
6. A pull request opens, saying what was checked and what wasn't.
7. It asks if it should merge. You say so, and it does.

## The words

Only a few words are Kitman's own.

| Word          | What it is                                                          |
| ------------- | ------------------------------------------------------------------- |
| Task          | A piece of work, with a key such as `ENG-142`                       |
| Loop          | A program that gets a kind of work done, such as Build or Research  |
| Run           | One time a Loop runs                                                |
| Agent         | Who does a step: Claude Code, Codex, Pi or Antigravity, with a role |
| Runner        | The service on your machine that runs the agents                    |
| Kit           | A package of Loops, Agents and skills                               |
| Mission       | Tasks that ship something together                                  |
| ChangeRequest | A pull request on GitHub, a merge request on GitLab                 |

## What runs where

Kitman keeps the Tasks, the Questions and the history. Your code is checked out on your Runner, and your agents run there, with your own logins.

It works with GitHub and GitLab, and with Linux and macOS machines. Kitman itself runs [where you put it](/docs/run/self-hosting): your laptop or a server.

## Then what?

::cards

- [Your first fetch](/docs/start/first-fetch) Six steps to a merged pull request.
- [All its Loops](/docs/loops) Everything it already knows.

::
