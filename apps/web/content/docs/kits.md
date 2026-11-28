---
title: Kits Guide
description: Deploying, installing, publishing and syncing Kits.
---

# Kits Guide

A Kit is what Kitman runs and what agents get: Loops, Agents and Schedules, plus a setup of skills, plugins, MCP servers and instructions. It is a repository whose `kitman.config.ts` exports `defineKit({ … })`. Kits change only at their source.

A Kit reaches the Workspace, a Team or one person in one of two ways, and a name is only ever one of them there:

- **Deployed** from its repository with `kitman deploy`, by hand or from CI through a Deploy Binding.
- **Installed** from npm with `kitman kit add <name>`. An install follows its Workspace's [release channel](#release-channel) unless pinned.

A Team's Tasks and Runs get the Kits of its Owner chain, nearest first: the Team's, then the Workspace's, then Kitman's shipped Kits.

## Starting a Kit

```sh
kitman init --kit acme-kit
```

This writes a `defineKit` project with an example Loop, its test and a GitLab pipeline that deploys the default branch. `kitman loop fork <loop>` starts a Kit that spreads a shipped Loop instead.

## Publishing to npm

Add `kitman kit build` to `prepack` in the Kit's `package.json`:

```json
{ "scripts": { "prepack": "kitman kit build" } }
```

`kitman kit build` writes the bundle, setup archives and declarations into `dist/kit` and names them in `package.json`'s `kitman` field, so `npm publish` ships the built Kit. There is no Kitman publish command. A package published without the build cannot be added.

## Listing, installing and removing

```sh
kitman kit list [--team <team>|--me]
kitman kit show <name>
kitman kit add <npm name> [--team <team>|--me]
kitman kit pin <name> <version>
kitman kit unpin <name>
kitman kit remove <name> [--yes]
```

`kitman kit list` shows each Kit with its version and how it got there: deployed from a repository, or installed from npm. `kitman kit remove` removes whichever the name is. A deployed Kit prints what removing it takes away and goes only with `--yes`, and needs the rights a deploy does.

### Release channel

An unpinned npm install follows its Workspace's release channel, the one its Runners follow:

- `stable`, the default: npm's `latest` dist-tag.
- `next`: the newer of npm's `next` and `latest` dist-tags, so a release candidate published under `next` reaches the install, and a stable release newer than it reaches it too.

A pinned version always wins on either channel. Moving back from `next` to `stable` never downgrades an install: one on a version `next` brought stays on it until npm's `latest` names a newer release. Otherwise a `stable` install follows `latest` wherever it points, back to an older release too when the publisher retags it. A Workspace admin sets the channel in Settings → General → Release channel, or with `kitman workspace channel stable|next`.

In the web, Knowledge lists a Team's Kits from its Owner chain, and Settings → Kits shows each deployed Kit's versions, the records it owns and edits made since.

## The Marketplace

The Marketplace lists references to Kits shared as git and npm packages. Adding one installs an npm Kit, or opens a merge request that extends the configuration repository with it.

## Your machine

`kitman sync` sets up this machine's Harnesses from your Kits: the Workspace's, your Teams' and your own, with the Kitman MCP server.
