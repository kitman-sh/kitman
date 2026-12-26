---
title: Releases
description: Tag, write the notes, deploy. On every merge, or when you say so.
---

# Releases

```sh
kitman run start release
```

The [Release](/docs/loops/release) Loop runs your checks, picks the version, writes the notes from what merged, and asks. Say yes and it tags and publishes.

## When

By default, after every merge. Change it under **Settings → Delivery and releases**, or here:

```sh
kitman release team <team> mission
```

| Choice      | Releases                                 |
| ----------- | ---------------------------------------- |
| `merge`     | on every merge                           |
| `milestone` | when a Milestone is done                 |
| `mission`   | when the Mission is done                 |
| `drain`     | once the merges stop coming              |
| `manual`    | when you, a Schedule or a Loop starts it |

## Which version

It reads your tags and bumps by what changed: minor for a feature, patch for the rest. Calendar versions, conventional commits and release candidates are [one setting away](/docs/release-flows).

## Deploy

Name a `deploy` command in your [`kitman.config.ts`](/docs/reference/config), and Release calls [Deploy](/docs/loops/deploy) after the tag.

If a deploy would take live work away, such as a hotfix the tag lacks, it asks first.

## What's out there

```sh
kitman release list
```

```sh
kitman release targets
```

Each Task says where it is: merged, released, live.
