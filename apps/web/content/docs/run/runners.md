---
title: Runners
description: The service on your machine that does the work. Give it as much of the machine as you like.
---

# Runners

A Runner is a small service on your machine. It takes work from Kitman, starts agents, runs your checks and pushes branches. [One command](/docs/start/machine) sets it up.

## How is it?

```sh
kitman runner doctor
```

```sh
kitman runner logs <runner> --follow
```

## It's offline

The Runner's page says since when. On its machine, this brings it back:

```sh
kitman runner restart <runner>
```

Your Runs wait until it's back.

## Keep your desktop fast

On Linux, a Runner in the background only uses CPU nobody else wants:

```sh
kitman runner settings <runner> --priority background
```

## Embedders

To let a Runner compute embeddings for [finding related work](/docs/finding-related-work), configure `KITMAN_RUNNER_EMBEDDERS_FILE` on the Runner and inspect what each replica reports:

```sh
kitman runner embedders my-runner
```

## How much at once

Agents mostly wait for their model. Checks keep the CPU busy. So there are two numbers, and both start at `auto`:

```sh
kitman runner settings <runner> --io-concurrency 4 --compute-concurrency 2
```

The same settings are on the Runner's page in the web, with a history of who changed what.

## One for the team

A Workspace admin can pair a shared Runner, on a server or in a cluster: **Runners → Shared Runner**. On Kubernetes, [each pod is one](/docs/run/kubernetes). In a container of your own, keep its credential in a file:

```sh
kitman pair <code> --credential-file /run/kitman/runner.json
```

```sh
kitman runner start --credential-file /run/kitman/runner.json
```

## Take it away

```sh
kitman runner remove <runner>
```

This removes the Runner from Kitman and everything it made from the machine: its services, its Environments and its data. The `kitman` program goes too, unless another Runner there uses it. It asks before it ends running work; `--force` does not. At the end it lists what it deleted. If something interrupts it, run it again to finish.

More in [every detail about Runners](/docs/runner-operations).
