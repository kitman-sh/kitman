---
title: Release Flows
description: Common release flows built from Kitman's pieces, as settings and as Kit code, and how to compose your own.
---

# Release Flows

Kitman picks no release flow for you. A Team composes its own from three settings and the Release Loop's Inputs:

- **Where work merges**: the repository's default branch, or the [target branch](/docs/missions-and-views#the-branch-a-missions-a-milestones-or-a-tasks-work-merges-into) a Mission, a Milestone or a Task names.
- **When Release runs**: the [Release Trigger](/docs/missions-and-views#when-a-mission-releases): on each merge (`merge`), when a Milestone is done (`milestone`), when the Mission is done (`mission`), once the line of merges drains (`drain`), or only when a person, a Schedule or a Loop starts it (`manual`). It holds no work back and picks no branch or version.
- **What a Release does**: its Inputs, which a Workspace, Team or Mission sets as [Input Defaults](/docs/loop-operations#input-defaults), for every Release or for one When Clause: `milestone` for a Milestone that does not finish its Mission, `mission` for the Mission's close, `drain` for a line of merges that drained. The ones the flows below use are `scheme`, the Version Scheme (`auto`, `mission-version`, `semver-tags` or `calver`); `bumpPolicy` (`outcome`, `conventional-commits`, `labels` or `fixed`); `prerelease`, such as `rc`; `land`, the branch to merge into before tagging; and `deploy` and `deployTarget`.

Each flow below shows the settings first, then the Kit code that does the same. The trigger and target branches are settings in both: Kit code replaces the Input Defaults, with a fork of Release whose When Clauses carry `values`, a Layer, or a Schedule. A When Clause's `values` sit below every Input Default, so a Mission's own default still wins. Deploy a Team's Kit with `kitman deploy --team <team>`: its Release replaces the Workspace's for that Team, and its Agents and every other Loop still come from the Workspace's Kits. `kitman loop show release` lists every Input with its description and default.

Two things hold in every flow:

- **Several repositories.** By default each repository releases by itself. A finished Milestone or Mission records one `release.due` for each repository its Tasks are in, and each starts its own Release, which gates, versions and tags that repository alone. A version read from the Mission's planned version is the same in each; one read from tags is each repository's own. To release them as one, set [Release set](/docs/missions-and-views#releasing-a-missions-repositories-together)'s `together`: one `release.due` then starts one Release set, which tags no repository while another's gate fails, though its tags are never atomic.
- **A Mission that gets a target branch after its work merged.** Nothing moves. Work already merged into the default branch stays there and ships with that branch's next Release, open ChangeRequests keep the target they have, and only Runs that start afterwards take the new branch.

## Flow 0: Versioned Missions, release candidates per Milestone, on trunk

Give each Mission a planned version, such as `0.14.0` with `kitman mission update <mission> --planned-version 0.14.0`, name it by a title, such as `Release flows`, and work on the default branch.

**Settings.**

```sh
kitman release team KIT milestone
kitman loop input release --team KIT --when milestone scheme=mission-version
kitman loop input release --team KIT --when mission scheme=mission-version
```

The two Input Defaults are optional: `auto`, the default scheme, already reads a Mission's planned version, and falls back to semver from tags for a Mission that has none.

**Kit code.** None: the shipped Kit does this as it is.

**What ships when.** Each Milestone that does not finish the Mission cuts the next release candidate, `0.14.0-rc.1`, then `0.14.0-rc.2`, from the head of the default branch, and the Milestone that finishes the Mission cuts `0.14.0`. A Task in no Mission releases on its merge, as the next version from the tags. Every Release tags the default branch, so it ships everything merged there so far, other Missions' work included: the trigger says when, not what. Hold a Mission's work on its own branch, as in flow 1, when that matters.

**A hotfix** is a Task in no Mission: it releases on merge as the next version from the tags, a patch for a bug. A Release a person starts can also release on merge for itself with `releaseTrigger=merge`.

**Several repositories.** Each repository the Milestone's Tasks are in cuts its own candidate of the same version from its own default branch, numbered from its own `-rc.N` tags.

## Flow 1: A release branch per Mission, with candidates

Keep the Mission's work on a branch of its own, cut candidates from it, and land it at the Mission's close.

**Settings.**

```sh
kitman release team KIT milestone
kitman release mission 'Checkout redesign' branch release/checkout
kitman loop input release --mission 'Checkout redesign' --when milestone prerelease=rc deploy=false
kitman loop input release --mission 'Checkout redesign' --when mission land=true
```

To try each candidate on staging instead, set `deployTarget=staging` for the `milestone` clause in place of `deploy=false`.

**Kit code.** A fork of Release whose When Clauses carry the same values, deployed to the Team:

```ts
import { loops } from '@kitman-sh/software-engineering'
import { defineKit, defineLoop } from '@kitman-sh/sdk/loop'

const release = defineLoop({
  ...loops.release,
  when: (loops.release.when ?? []).map(clause => {
    if (clause.name === 'milestone') return { ...clause, values: { prerelease: 'rc', deploy: false } }

    if (clause.name === 'mission') return { ...clause, values: { land: true } }

    return clause
  })
})

export default defineKit({ loops: [release] })
```

**What ships when.** Each Task's ChangeRequest targets `release/checkout`, and Conductor merges it there. Each Milestone that does not finish the Mission gates and tags the head of `release/checkout` as the next candidate, such as `0.15.0-rc.1` for a Mission planned for `0.15.0`, or the next version from the tags with `-rc.N` for one with no planned version, and deploys nothing. The Mission's close gates the branch, asks once to release the notes, lands `release/checkout` into the default branch with the Land Loop, and tags that merge with the full version, which deploys to production. Nothing on the default branch ships the Mission's work before that.

The shipped Kit keeps the branch's ChangeRequest open and mergeable: the first merge into `release/checkout` opens its ChangeRequest into the default branch, and when that ChangeRequest conflicts, Land merges the default branch in and settles it, held, so it merges only at the close. A conflict Land cannot settle reaches the Mission lead's Inbox.

**A hotfix** is a Task in no Mission: its ChangeRequest targets the default branch, and it releases on merge. Conductor then offers a Backport to `release/checkout`, the open Mission's target branch, so the Mission ships the fix too; `kitman loop input conductor --team KIT 'backportTo=["release/checkout"]'` backports there without asking.

**Several repositories.** The target branch is one name, used in each repository the Mission's Tasks work in. Each repository's Milestone Release tags its own `release/checkout`, and the close lands and tags each repository's branch by itself.

**A Mission that gets its branch late.** Work it merged into the default branch before `release/checkout` was set stays there and ships with the default branch's next Release, and its open ChangeRequests keep targeting the default branch. Only Builds that start afterwards work on `release/checkout`.

## Flow 2: git-flow

Work merges into `develop`, releases land `develop` into `main`, and a hotfix goes to `main` first.

**Settings.** Make `develop` the repository's default branch in Kitman (**Default branch** when you connect it, or `--default-branch develop` with `kitman repo add`), then:

```sh
kitman release team KIT manual
kitman run start release --input land=main
```

Start that Release by hand. A Schedule comes from a Kit, not from settings: to start it on a calendar, deploy the Schedule in the Kit code below, bound to Release with the Input `{ "land": "main" }`.

**Kit code.** A Team Kit's Schedule:

```ts
import { defineKit } from '@kitman-sh/sdk/loop'

export default defineKit({
  loops: [],
  schedules: {
    'weekly-release': {
      name: 'Weekly release',
      loop: 'release',
      input: { land: 'main' },
      rule: { frequency: 'weekly', daysOfWeek: [1], hour: 10, minute: 0 },
      timezone: 'Europe/Copenhagen'
    }
  }
})
```

**What ships when.** Merges into `develop` start no Release. A Release gates the head of `develop`, reads the previous version on `main`, asks once, lands `develop` into `main`, with a merge commit where the forge allows one, and tags what landed.

**A hotfix** is a Task whose own target branch is `main`: `kitman release task KIT-12 branch main`. Its Build starts from `main`, and its ChangeRequest merges there. Release it with `kitman run start release --input branch=main`, which tags the head of `main`, then apply it to `develop` with `kitman run start backport !123 --input branch=develop`. Conductor does not offer that Backport itself, because `develop` is the default branch.

**Several repositories.** Each is released by its own start: a Release started without `repoBindingId` releases its Task's repository, else its Team's default one, so give each repository a Schedule of its own with its `repoBindingId` in the Input.

## Flow 3: Trunk, releasing per Milestone

Work on the default branch, release when a Milestone is done, and take versions from tags whatever a Mission is called.

**Settings.**

```sh
kitman release team KIT milestone
kitman loop input release --team KIT scheme=semver-tags
```

Add `--when milestone prerelease=rc` for a candidate per Milestone and a full version at the Mission's close.

**Kit code.**

```ts
import { loops } from '@kitman-sh/software-engineering'
import { defineKit, defineLoop } from '@kitman-sh/sdk/loop'

const release = defineLoop({
  ...loops.release,
  when: (loops.release.when ?? []).map(clause =>
    clause.event === 'release.due' ? { ...clause, values: { scheme: 'semver-tags' } } : clause
  )
})

export default defineKit({ loops: [release] })
```

**What ships when.** Each finished Milestone tags the head of the default branch with the next version the tags give, bumped by the Bump Policy (`outcome` by default: minor when a Task is a feature, else patch). A Mission with no Milestones releases once, at its close. A Task in no Mission releases on merge. As in flow 0, each Release ships everything merged to the default branch so far.

**A hotfix** is a Task in no Mission, released on merge, or any Release a person starts with `releaseTrigger=merge`.

**Several repositories.** Each repository the Milestone's Tasks are in takes the next version of its own tags, so their numbers differ.

## Flow 4: Continuous delivery

Every merge releases and deploys.

**Settings.**

```sh
kitman release team KIT merge
kitman loop input release --team KIT scheme=semver-tags bumpPolicy=conventional-commits
```

`bumpPolicy=outcome`, the default, bumps by each Task's Outcome instead of the commit messages.

**Kit code.** A fork that provides the shipped scheme and policy under the names Release uses when no Input names one:

```ts
import { loops } from '@kitman-sh/software-engineering'
import {
  bumpPolicy,
  bumpPolicyLayer,
  defineKit,
  defineLoop,
  versionScheme,
  versionSchemeLayer
} from '@kitman-sh/sdk/loop'

const release = defineLoop({
  ...loops.release,
  provide: [
    versionSchemeLayer({ ...versionScheme('semver-tags'), name: 'auto' }),
    bumpPolicyLayer({ ...bumpPolicy('conventional-commits'), name: 'outcome' })
  ]
})

export default defineKit({ loops: [release] })
```

**What ships when.** After each merge Conductor starts Release, which tags the next version, `feat` a minor, `fix` a patch and `!` or `BREAKING CHANGE` a major, and deploys it to production. A gated Team approves each Release's notes; a full-auto Team does not.

**In batches.** Where merges come in bursts, as when Conductor lands a train, release them together:

```sh
kitman release team KIT drain --max-wait 60
```

Release then runs once, when no Run is landing work on the default branch any more, and an hour after the first waiting merge at the latest.

**A hotfix** is any other merge. Under `drain`, a Conductor started with `releaseTrigger=merge` releases its own at once.

**Several repositories.** Each merge releases the repository it merged in, with that repository's next version.

## Flow 5: Calendar releases

Release on a calendar, with a CalVer version such as `2026.11.0`.

**Settings.**

```sh
kitman release team KIT manual
kitman loop input release --team KIT scheme=calver calverFormat=YYYY.0M.MICRO
```

A Schedule comes from a Kit, not from settings, so deploy one bound to Release, such as the every-Monday-at-10:00 Schedule in the Kit code below. Its Runs take the Team's Input Defaults.

**Kit code.** A fork whose default scheme is CalVer, and the Schedule from flow 2 with no Input:

```ts
import { loops } from '@kitman-sh/software-engineering'
import { defineKit, defineLoop, versionScheme, versionSchemeLayer } from '@kitman-sh/sdk/loop'

const release = defineLoop({
  ...loops.release,
  provide: versionSchemeLayer({ ...versionScheme('calver', { calverFormat: 'YYYY.0M.MICRO' }), name: 'auto' })
})

export default defineKit({
  loops: [release],
  schedules: {
    'weekly-release': {
      name: 'Weekly release',
      loop: 'release',
      input: {},
      rule: { frequency: 'weekly', daysOfWeek: [1], hour: 10, minute: 0 },
      timezone: 'Europe/Copenhagen'
    }
  }
})
```

**What ships when.** Merges start no Release. Each scheduled Release tags the head of the default branch with the period's next version: `2026.11.0`, then `2026.11.1`, then `2026.12.0` in a new month. A Schedule's run when nothing merged since the last tag ends `nothing_to_release`.

**A hotfix** is a Release a person starts with `kitman run start release`, which cuts the period's next version.

**Several repositories.** Give each repository a Schedule of its own with its `repoBindingId`, as in flow 2; each counts MICRO from its own tags.

## What protects production

A deploy that would take live work away asks first. Before each deploy the Deploy Loop compares what the Deploy Target runs with the tag. When the target runs ChangeRequests the tag lacks, a Question lists them and their Tasks and asks whether to deploy over them. It recommends not to, takes that answer when nobody answers within a day, and has no full-auto answer, so a full-auto Team's unattended Release deploys nothing. A tag that holds everything the target runs deploys with no Question.

That is a rule about what the tag holds, not what it is called, and it covers both ways a side branch can hurt:

- **A tag cut from a side branch.** Production runs `0.14.2` from the default branch. A candidate `0.15.0-rc.1` cut from `release/checkout` lacks the hotfixes merged to the default branch since the branch was made, so deploying it to production asks first, naming them.
- **A later Release of the base branch.** Production runs that candidate. The next `0.14.3` from the default branch lacks the Mission's work, so deploying it asks first too, rather than quietly removing it.

This is why flow 1 cuts candidates with `deploy: false` or a staging Deploy Target. A Deploy started with the Deploy Loop's `rollback: true` Input skips the Question, since taking work away is what it is for.

## Composing your own

A flow is just code, so a Team's own needs no change to Kitman. Reach for the smallest piece that does it:

1. **A setting**: the Release Trigger and the target branches.
2. **An Input Default**: what each Release does, for every Run or for one When Clause.
3. **A Layer**: a Version Scheme, a Bump Policy or one Step of Release, replaced in a fork that keeps the rest.
4. **A Loop of your own**: Release's Steps in another order, or with a Step of yours between two of them.

The examples below import from `@kitman-sh/software-engineering`, which exports its Loops as `loops`, the Steps they are built of as `steps`, and what Release's Steps end in, such as `Cut` and `VersionTaken`.

### A Version Scheme of your own

A scheme gives the previous tag and the next one for each bump. This one reads semver from the tags but stays on `0.x`, so a breaking change bumps the minor:

```ts
import * as Effect from 'effect/Effect'
import { loops } from '@kitman-sh/software-engineering'
import { defineLoop, semverTags, versionSchemeLayer, type VersionSchemeService } from '@kitman-sh/sdk/loop'

const zeroVer: VersionSchemeService = {
  name: 'zerover',
  versions: request =>
    Effect.map(semverTags.versions(request), read =>
      read?.next.minor === undefined ? read : { ...read, next: { ...read.next, major: read.next.minor } }
    )
}

export const release = defineLoop({ ...loops.release, provide: versionSchemeLayer(zeroVer) })
```

Name it in the Input, `kitman loop input release --team KIT scheme=zerover`. A scheme under a shipped name, such as `auto`, replaces that one, as flows 4 and 5 do. A Bump Policy of your own is the same with `bumpPolicyLayer`, named in `bumpPolicy`.

### A fork that replaces one Step

Each of Release's Steps, `gate`, `cut`, `notes`, `approve`, `land`, `publish` and `deploy`, is replaced by a Layer of the same payload, result and error. This fork's `cut` asks the repository's own `next-version` command for the tag, and keeps every other Step:

```ts
import * as Effect from 'effect/Effect'
import { Cut, loops, steps, VersionTaken } from '@kitman-sh/software-engineering'
import { command, compare, defineLoop, versions } from '@kitman-sh/sdk/loop'

const cutFromScript = ({ input, revision }: typeof steps.cut.payloadSchema.Type) =>
  Effect.gen(function* () {
    const previousTag = (yield* versions('tags', { revision })).previous?.tag ?? null
    const asked = yield* command('next-version', { run: 'next-version', args: [previousTag ?? 'none'], revision })
    const tag = input.tag ?? (asked.status === 'exited' && asked.exitCode === 0 ? asked.lastLine.trim() : '')

    if (tag === '') return yield* new VersionTaken({ reason: 'next-version gave no version' })

    const contents =
      previousTag === null ? undefined : (yield* compare('contents', { base: previousTag, head: revision })).ahead

    return new Cut({
      tag,
      previousTag,
      changeRequests: contents?.changeRequests ?? [],
      unlinked: contents?.unlinked ?? 0
    })
  })

export const release = defineLoop({
  ...loops.release,
  capabilities: [...loops.release.capabilities, 'run_command'],
  provide: steps.cut.layer(cutFromScript)
})
```

The fork adds `run_command`, since its `cut` runs a command the shipped one does not, and the repository declares `next-version` as a command in its `kitman.config.ts`. Release still holds the repository's release claim around `cut`, so two Releases never pick a version at once.

### A Loop of your own

A Loop can call Release's Steps itself, with one of its own between two of them. This one smoke-tests the gated revision after the notes are approved and before anything is tagged:

```ts
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { loops, steps } from '@kitman-sh/software-engineering'
import { claim, command, defineLoop, runContext } from '@kitman-sh/sdk/loop'

export const smokeTestedRelease = defineLoop({
  id: 'smoke-tested-release',
  version: '1.0.0',
  title: 'Smoke-tested release',
  input: loops.release.input,
  output: Schema.Struct({ status: Schema.String, tag: Schema.optional(Schema.String) }),
  agents: { releaser: 'releaser' },
  checkout: 'read',
  capabilities: [...loops.release.capabilities, 'run_command'],
  run: input =>
    Effect.gen(function* () {
      const { revision } = yield* steps.gate(input.revision === undefined ? {} : { revision: input.revision })
      const { repository } = yield* runContext

      // One Release of a repository picks a version at a time, as the shipped Release holds it.
      yield* claim('repository', { resource: `release:${repository?.repoBinding.id}`, keep: 'run' })

      const cut = yield* steps.cut({ input, revision })
      let drafted = yield* steps.notes({ cut, revision })
      let answer = yield* steps.approve({ tag: cut.tag, notes: drafted.notes, head: revision })

      while (answer._tag === 'Edit') {
        drafted = yield* steps.notes({ cut, revision, redraft: { drafted, edit: answer.edit } })
        answer = yield* steps.approve({ tag: cut.tag, notes: drafted.notes, head: revision })
      }

      const smoke = yield* command('smoke', { run: 'smoke', args: [cut.tag], revision })

      if (smoke.status !== 'exited' || smoke.exitCode !== 0) return { status: 'smoke_failed', tag: cut.tag }

      const published = yield* steps.publish({
        tag: cut.tag,
        revision,
        title: drafted.title,
        notes: drafted.notes,
        previousTag: cut.previousTag
      })

      return { status: 'published', tag: published.tag }
    }).pipe(
      Effect.catchTags({
        GateFailed: () => Effect.succeed({ status: 'gate_failed' }),
        ServicesNotStarted: () => Effect.succeed({ status: 'services_not_started' }),
        NothingToRelease: () => Effect.succeed({ status: 'nothing_to_release' }),
        VersionTaken: () => Effect.succeed({ status: 'version_taken' }),
        Rejected: () => Effect.succeed({ status: 'rejected' }),
        TagTaken: () => Effect.succeed({ status: 'tag_taken' })
      })
    )
})
```

A Loop of your own starts only as you start it: by hand, from a Schedule, from its own When Clauses, or from another Loop. Conductor's Release after a merge and the `release.due` starts stay the shipped Release's, or your fork's. Test each with `testLoop` before you deploy it.
