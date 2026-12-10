---
title: Getting Started
description: Sign in, connect a forge, bring in repositories, pair your machine and start your first Run.
---

# Getting Started

Everything starts in the Kitman web. The one command you run is the one it shows you for your machine.

## Sign in

On the sign-in page, press **Continue with GitHub** or **Continue with GitLab**. If someone invited your email to a Workspace, you land in it. Otherwise Kitman makes you a personal Workspace named after you, with a first Team, its Task Types and an Inbox.

The web then walks you through the steps below. Each one can be skipped. Until every step is done, a **Finish setting up** checklist stays at the top of the dashboard; it reads what exists, so a step you finish anywhere else, in settings or the [CLI](/docs/cli), shows as done.

## Connect a forge

Press **Connect GitHub** to install Kitman's GitHub App on your account or organization, or **Connect GitLab** to authorize Kitman on GitLab.com. Kitman creates the webhooks itself. For GitHub Enterprise Server or self-managed GitLab, use **Other forges**, which opens **Settings → Repository connections**. For self-managed GitLab, **Create the token on GitLab** opens your instance's token page with the name and scopes filled in, so you create the token and paste it.

Skipped, Kitman cannot list your repositories, open ChangeRequests or hear about reviews, so Build has nowhere to deliver.

## Choose repositories

Tick the repositories to bring in. They belong to the Workspace, or to the one Team you pick. Each is bound on its default branch. Without a `kitman.config.ts`, its checks are the `typecheck`, `type-check`, `lint`, `test` and `check` tasks of its task runner: mise, a justfile, a Makefile or its `package.json` scripts. When you pick a Team, the first repository becomes the Team's default. A repository the Workspace has bound already stays where it is.

Skipped, Runs have no repository to work in. You can still create Tasks and run Investigations, which need no repository.

## Set up your machine

Copy the command the web shows and paste it into a terminal on a Linux or macOS machine. It installs Bun, the Kitman CLI and herdr-core, which runs your agents' terminals, where missing, signs the machine in, starts your personal Runner as a user service and syncs the Kitman MCP server into each coding agent it finds. It asks nothing and opens no browser, so it works over SSH too. The command carries a Pairing Code that works once and expires after 10 minutes; if it is refused, the web mints another.

The step is done when your Runner's first heartbeat arrives. The web then shows which of Pi, Claude Code, Codex and Antigravity it found logged in, and what the others lack. See the [Runner Operations Guide](/docs/runner-operations#your-machines-runner).

Skipped, no Runner of yours is online, so your Runs wait for one.

## Invite teammates

Type a teammate's email. When they sign in with it, they land in your Workspace. You can invite people later under **Settings → Workspace membership**.

## Start your first Run

**Start a Research Run** reads your first repository without changing it, which shows Kitman working without risk. Or type what you want built and press **Start a Build**: Build changes the repository and opens a ChangeRequest. Both need your machine's Runner. See [Handing work to agents](/docs/handing-work-to-agents).

## Create work

Open **Work → Teams**, pick your Team and press **New task**. A title is enough. Everyone in the Workspace sees every Team and can join any of them. See the [Tasks guide](/docs/task-composition).

A Task needs no repository. Name one when the work has to happen in a particular repository; otherwise Build works in its Team's default repository. An Investigation needs no repository at all.

Move a Task to **Ready for agents**, or use **Start run** on it, and its Task Type's Loop starts: Build for a Feature or Bug, Research for an Investigation. From a terminal:

```sh
kitman run start build "add SSO to the admin app"
kitman run start build ENG-142
```

Starting from words creates a Task for them in your Team. The Run infers the repository and branch from where you are. Answer its Questions in your Inbox, with `kitman run wait --until attention`, or in your harness through MCP, whose `wait_run` tool waits until the Run needs you.

## Hear back

Your [Inbox](/docs/inbox) tells you what needs you: a Question waiting on your answer, a Run that failed or is ready for review, a Task assigned to you, and news about the Tasks you follow. Items that ask for an action clear themselves once it is taken. In a terminal:

```sh
kitman inbox --unread
kitman inbox my-teams
```

Workspace notification preferences, under **Settings → Notifications**, switch two groups off: "Decisions that need you" covers Questions, failures and drift, and "Work ready for review" covers finished Runs.

## Close a Run

If a Run failed and you finished the work by hand, or nobody will finish it, close it:

```sh
kitman run close <run> --complete --reason "finished by hand in !412"
kitman run close <run> --abandoned --reason "superseded by ENG-150"
```

Closing stops a Run that is still going, along with its Child Runs, and moves it to Finished in My Teams. A closed Run refuses resume, answers and steers, so start a new Run instead. The Run page has the same Close action.
