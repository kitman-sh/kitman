---
title: SDK
description: The Steps a Loop is made of.
---

# SDK

```sh
bun add @kitman-sh/sdk
```

`kitman init --kit` does it for you.

## Steps

Import them from `@kitman-sh/sdk/loop`.

| Step               | What it does                                            |
| ------------------ | ------------------------------------------------------- |
| `agent(role)`      | An agent works, and answers in the shape you ask for    |
| `ask`              | Asks a person, with options, a pick and why             |
| `verify`           | Runs the repository's checks                            |
| `command`          | Runs one of the repository's own commands               |
| `waitFor`          | Waits for an Event, such as an approval                 |
| `first`            | Goes on with whichever comes first                      |
| `claim`            | Takes turns, such as one deploy at a time               |
| `similar`          | Finds ranked related references under the Run's actor   |
| `findingFates`     | Resolves fates for `review_finding` refs from `similar` |
| `suggestRelations` | Records duplicate or related suggestions from `similar` |
| `step`             | Makes a Step of your own, from others                   |

Everything an agent writes is on the Run's branch. A Step that gave its answer never runs again: a stopped Run goes on after it. See [Finding related work in Loop programs](/docs/finding-related-work#in-loop-programs) for `similar`, `findingFates`, and `suggestRelations`.

## Definitions

| Function           | From                        | Defines                                           |
| ------------------ | --------------------------- | ------------------------------------------------- |
| `defineLoop`       | `@kitman-sh/sdk/loop`       | A Loop                                            |
| `defineKit`        | `@kitman-sh/sdk/loop`       | A Kit                                             |
| `defineRepository` | `@kitman-sh/sdk/repository` | A [repository's settings](/docs/reference/config) |
| `testLoop`         | `@kitman-sh/sdk/loop`       | A test's Run, with every answer scripted          |

## Look it up

The types ship with the CLI, so this works offline and matches your version:

```sh
kitman docs search "ask options"
```

## Go deeper

::cards

- [Authoring Loops](https://github.com/kitman-sh/kitman/blob/master/docs/loops/authoring.md) Every part of a Loop, with examples.
- [Shipped Steps](https://github.com/kitman-sh/kitman/blob/master/docs/loops/steps.md) What each one takes and gives.

::
