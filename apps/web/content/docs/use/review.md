---
title: Review queue
description: Every pull request that waits for a yes, with what was checked and what wasn't.
---

# Review queue

Open **Review queue**. Read. Press **A**.

| Key     | Does                        |
| ------- | --------------------------- |
| `J` `K` | Next, previous              |
| `A`     | Approve                     |
| `R`     | Request changes             |
| `O`     | Open it on GitHub or GitLab |
| `S`     | Skip for now                |

## What you see

A pull request from a Build says:

- each acceptance criterion: met or not, and what shows it
- the checks that passed, and the tests it couldn't run
- what the reviewers still disagree about
- what it left for later

You read the evidence first, and the diff if you want to.

## Say no

Select the lines, write what's wrong, and request changes. The agent gets your notes and fixes them on the same branch. If its Run is over, a new one starts from your review.

```sh
kitman cr request-changes <url> --summary "Keep the old login too"
```

## Say yes

```sh
kitman cr approve <url>
```

Only a person can. Kitman refuses an approval from your coding agent.

## Merge

A Build stays with its pull request. Once that's approved and green, your Inbox asks: **Merge now?** Press **Merge**. After an hour without an answer it's yours, to merge where you always do.

Is the Run over? Press **Conductor it to merge** on it. [Conductor](/docs/loops/conductor) catches the branch up, fixes a red pipeline, and asks you the same.

## Let it merge without you

A Team can deliver in full auto: Kitman merges a change once its reviewers agree and its checks pass. Only an owner or admin can turn it on.

```sh
kitman team delivery <team> auto
```
