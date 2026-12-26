---
title: Your first fetch
description: Six steps to a merged pull request. Bring Docker, a repository and a Linux or macOS machine.
steps: true
---

# Your first fetch

## Run Kitman

It runs on your own machine, for free. We'll host it for you too: coming soon.

You sign in through a GitHub app of your own. [Register an OAuth app](https://github.com/settings/applications/new) with these two addresses, and make a client secret:

| Field                      | Value                                           |
| -------------------------- | ----------------------------------------------- |
| Homepage URL               | `http://localhost:3010`                         |
| Authorization callback URL | `http://localhost:3002/v1/auth/callback/github` |

On GitLab? [Register it there](/docs/run/self-hosting#sign-in-with-gitlab) instead.

Then get Kitman, in a folder of its own:

```sh
mkdir kitman && cd kitman
```

```sh
curl -fsSLO https://kitman.sh/compose.yml
```

Put the app's id and secret in a file beside it:

```ini [.env]
GITHUB_CLIENT_ID=<client id>
GITHUB_CLIENT_SECRET=<client secret>
```

```sh
docker compose up -d
```

## Connect your code

Open `http://localhost:3010` and press **Continue with GitHub**. You get a Workspace, a Team and an Inbox.

Under **With an access token**, choose GitHub. **Create the token on GitHub** opens a page with the right boxes ticked. Paste the token, press **Connect**, and tick your repositories. More in [Connect your code](/docs/start/connect).

## Set up your machine

Copy the command Kitman shows you. Paste it into a terminal on the same machine. Got the CLI already? Then this is all of it:

```sh
kitman pair <pairing code> --api-url http://localhost:3002
```

The code works once, for 10 minutes. Then give it what [Linux](/docs/start/machine#on-linux) or [a Mac](/docs/start/machine#on-a-mac) needs for the sandbox.

## Throw a task

::ways

#web

Press **New task** and type a title. Move it to **Ready for agents**. That's the throw.

#terminal

Say what you want, or name a Task that's already there:

```sh
kitman run start build "add SSO to the admin app"
```

```sh
kitman run start build ENG-142
```

#agent

Kitman is in your coding agent now, over MCP. Just ask it:

> Start a Kitman Build: add SSO to the admin app.

::

> [!TIP]
> **Not ready to change code?** Start a [Research](/docs/loops/research) Run. It reads your repository and changes nothing.

## Answer when it asks

::ways

#web

Your [Inbox](/docs/use/inbox) shows what needs you. Each Question has options, its pick, and why.

#terminal

Wait for it. Enter takes its pick:

```sh
kitman run wait <run> --until attention
```

Or answer in one line:

```sh
kitman run answer <run> "Postgres"
```

#agent

Your agent waits with `wait_run`, and asks you right in the chat.

::

## Merge

Other agents reviewed it, and your checks are green. Now it asks you: **Merge now?** Read the pull request first. It says what was checked, and what wasn't.

::ways

#web

Press **Merge** in your [Inbox](/docs/use/inbox).

#terminal

```sh
kitman run answer <run> "Merge"
```

#agent

Your agent asks you in the chat. Say merge.

::

No answer for an hour? Then it leaves the pull request to you. Merge it where you always do. Kitman sees it within 15 minutes, and the Task is done.

Good throw. Now do it with something bigger:

::cards

- [Plan](/docs/loops/plan) Turns a goal into Tasks, and builds them.
- [Missions](/docs/use/missions) Work that ships together.

::
