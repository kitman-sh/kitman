---
title: Kitman docs
description: Short guides first, then every detail.
---

# Kitman docs

## Start

- [What is Kitman?](/docs/start/what-is-kitman): A place for your team's work, where agents do the Tasks you hand them.
- [Your first fetch](/docs/start/first-fetch): Six steps to a merged pull request. Bring Docker, a repository and a Linux or macOS machine.
- [Connect your code](/docs/start/connect): Bring in repositories from GitHub or GitLab, and tell Kitman how to check them.
- [Set up your machine](/docs/start/machine): One command turns your laptop, or a machine in the corner, into the place your agents work.

## Use it

- [Tasks](/docs/use/tasks): Write what you want. Hand it to an agent, or do it yourself.
- [Inbox](/docs/use/inbox): What needs you, and nothing else.
- [Review queue](/docs/use/review): Every pull request that waits for a yes, with what was checked and what wasn't.
- [Missions](/docs/use/missions): A Mission is work that ships together, across Teams and repositories.
- [Releases](/docs/use/releases): Tag, write the notes, deploy. On every merge, or when you say so.

## Tricks

- [Build](/docs/loops/build): Takes a Task. Writes the change, has it reviewed, fixes it, and opens a pull request with the evidence.
- [Plan](/docs/loops/plan): Turns a goal into Tasks small enough to build, in the right order.
- [Research](/docs/loops/research): Answers a question from the source, and shows you where it looked.
- [Firewatch](/docs/loops/firewatch): An alert fires. It finds the cause, and offers the fix.
- [All 23 Loops](/docs/loops): Every trick Kitman knows. Start one by hand, on a schedule, or from an event.

## Teach it

- [Your first Loop](/docs/teach/first-loop): A Loop is plain TypeScript. An agent fixes, another reviews, you say yes.
- [Agents](/docs/teach/agents): An Agent is a role. Give it house rules, a model, and someone to call when it's out.
- [Publish a Kit](/docs/teach/publish): Deploy it to your Workspace, or put it on npm for everyone.

## Choose and measure models

- [Override](/docs/choose-and-measure-models/override): Define reusable Model Profiles, validate them against Runner model lists, and apply unconditional Agent Rules.
- [Route](/docs/choose-and-measure-models/route): Route Agents by typed Facts, planned file paths, diff stats, static Classifiers, and conditional Agent Rules.
- [Dynamic tags](/docs/choose-and-measure-models/dynamic-tags): Add model stages to Classifiers with budgeted inputs, visibility caching, privacy fences, `wait auto`, and human corrections.
- [See](/docs/choose-and-measure-models/see): Inspect Choice Records, Review finding fates, Agent performance reports, and the Agents pages.
- [Compare](/docs/choose-and-measure-models/compare): Measure models with Signals, run A/A and replay, paired, or shadow Experiments, read anytime-valid verdicts, and review Proposals.
- [Roll out](/docs/choose-and-measure-models/roll-out): Run split and canary Experiments with guardrails and vetoes, inspect Runner quota windows and estimates, override model prices for `price.usd` verdicts, and route on Budgets as Facts.

## Run it

- [Runners](/docs/run/runners): The service on your machine that does the work. Give it as much of the machine as you like.
- [Kubernetes](/docs/run/kubernetes): Runners in a cluster, each an ordinary pod with virtual machines of its own.
- [Sandbox](/docs/run/sandbox): What an agent can reach on your machine, and what it can't.
- [Self-hosting](/docs/run/self-hosting): From a try on your laptop to a server for your team.

## Look it up

- [Kitman CLI](/docs/cli): Pair a machine, repair a machine or checkout, and work with Kitman from a terminal.
- [MCP](/docs/reference/mcp): Kitman inside your coding agent. It starts Runs, answers Questions and reads Tasks for you.
- [SDK](/docs/reference/sdk): The Steps a Loop is made of.
- [kitman.config.ts](/docs/reference/config): Tells Kitman how to check a repository, and what its agents may do in it.

## Every detail

- [Tasks Guide](/docs/task-composition): Teams, keys, Workflow States, Task Types, Labels, relations, sub-tasks, moving Tasks and starting Runs.
- [Scope a Task](/docs/scope-tasks): How to scope a Task, so an agent can build it in one session and a review of it ends.
- [Handing Work to Agents](/docs/handing-work-to-agents): Ready for agents, each Task Type's default Loop, the Research Loop and what to do with a Start item in the Inbox.
- [Triage](/docs/triage): How work reaches a Team's Triage, the actions on it, triage duty and Triage Rules.
- [Inbox guide](/docs/inbox): What arrives in your Inbox, acting on it in place, the review queue, commenting on a diff and the My Teams view.
- [Missions and Saved Views](/docs/missions-and-views): Plan cross-Team work in Missions with Milestones, and save the ways you look at Tasks.
- [Release Flows](/docs/release-flows): Common release flows built from Kitman's pieces, as settings and as Kit code, and how to compose your own.
- [Loop Operations Guide](/docs/loop-operations): Agent guide for Loop catalog, Run inspection, and forking a Loop.
- [Kits Guide](/docs/kits): Deploying, installing, publishing and syncing Kits.
- [Runner Operations Guide](/docs/runner-operations): Operator guide for runner setup, health, leases, capabilities, and recovery.
- [Finding related work](/docs/finding-related-work): Runner-local embedders, Workspace selection, privacy routes, Private Team opt-out, `similar()`, and duplicate suggestions.
