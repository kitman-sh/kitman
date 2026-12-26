---
title: Connect your code
description: Bring in repositories from GitHub or GitLab, and tell Kitman how to check them.
---

# Connect your code

In the web, press **Connect GitHub** or **Connect GitLab**. Then tick the repositories to bring in.

## GitHub

**Connect GitHub** installs Kitman's GitHub App on your account or organization. You choose which repositories it sees. Webhooks come with it.

## GitLab

**Connect GitLab** authorizes Kitman on GitLab.com. Kitman makes the webhooks itself.

## Your own server

GitHub Enterprise Server or self-managed GitLab? Open **Another forge or a self-managed one**. Later it's under **Settings → Forges**.

On GitLab, **Create the token on GitLab** opens your instance's token page with the name and scopes filled in. Create it, paste it, done.

## Checks

Kitman runs your checks before anyone reviews a change. It finds them by itself when a task is called `typecheck`, `type-check`, `lint`, `test` or `check`, in:

- `package.json`
- a justfile or a Makefile
- mise

See what it found, in your checkout:

```sh
kitman verify list
```

Run them the way Kitman does:

```sh
kitman verify run
```

Other names, a database, a longer list? Write a [`kitman.config.ts`](/docs/reference/config).

> [!TIP]
> **No checks yet?** `kitman init` offers to file a Task that adds them. An agent does the rest.
