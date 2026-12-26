---
title: Connect your code
description: Bring in repositories from GitHub or GitLab, and tell Kitman how to check them.
---

# Connect your code

Kitman asks for it when you first sign in. Later it's under **Settings → Forges**.

## GitHub

Open **With an access token** and choose GitHub. **Create the token on GitHub** opens a page with the name and the boxes filled in: `repo` and `workflow`. Create it, paste it, press **Connect**. Then tick the repositories to bring in.

It has to be a classic token: GitHub's fine-grained ones can't read checks. It reaches every repository you do, and your Runner gets it to fetch and push. Kitman works only in the repositories you tick.

Kitman looks at your open pull requests every 15 minutes, so a merge you make on GitHub shows up a little later. One you make in Kitman shows at once.

> [!TIP]
> **On a server the internet can reach?** Register [a GitHub App](https://github.com/kitman-sh/kitman/blob/master/docs/operations/forge-apps.md#github-app-connect-githubcom) for your Kitman. Then **Connect GitHub** is one click, you choose the repositories on GitHub, and news arrives at once.

## GitLab

**Connect GitLab.com** is one click when your Kitman has [a GitLab application](/docs/run/self-hosting#sign-in-with-gitlab). An access token works too.

Kitman makes the webhooks itself. If GitLab can't reach your Kitman, as on `localhost`, it looks at your open merge requests every 15 minutes instead.

## Your own server

GitHub Enterprise Server or self-managed GitLab? Open **With an access token** and give its address. On GitLab, **Create the token on GitLab** opens your instance's token page with the name and scopes filled in.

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
