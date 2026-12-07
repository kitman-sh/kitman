import { changeRequests, milestones, missions, releases, repoBindings, tasks, teamDeliverySettings } from '@kitman/db'
import { readableMission, readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, desc, eq, inArray, isNotNull, isNull, notInArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { LiveBranchProjectSource } from '@kitman/core'
import { ApplicationError } from '../errors'
import type { Transaction } from '../program-journal'
import { allRead, readersOf } from '../release-trigger'
import { type ProgramLease, type StoreContext, requireGranted } from './shared'

export type LiveBranch = {
  readonly branch: string
  readonly source: typeof LiveBranchProjectSource.literal | 'milestone' | 'release'
  readonly name?: string
}

export interface MergedChangesStore {
  /**
   * Checks the lease and `read_change_request`, and reads the live branches of the Run's repository other than the
   * merged ChangeRequest `changeRequestId`'s target and source: the target branch of an open Project or Milestone with
   * a Task of the Run's Team in the repository, and a branch other than the default one with a Release cut from it
   * since anything last merged from it into that target. Each is one every reader of the Run may see. A merge into a
   * branch that delivers onward, an open Project's or Milestone's or one with an open ChangeRequest of its own, has
   * none: that branch's own merge offers them.
   */
  readonly liveBranches: (
    lease: ProgramLease,
    changeRequestId: string
  ) => Effect.Effect<{ readonly branches: readonly LiveBranch[] }, Error>
}

const openMission = ['planned', 'active', 'paused'] as const

const closedTask = ['completed', 'canceled', 'duplicate'] as const

/** Who may see the Run, as each read of Projects, Milestones, Releases and ChangeRequests for it is filtered. */
const runReaders = (tx: Transaction, teamId: string | null) =>
  teamId === null ? Effect.succeed<readonly TeamReaderValue[]>([{ person: undefined }]) : readersOf(tx, teamId)

/** The Projects and Milestones all `readers` may see that name a target branch and have a Task of `teamId` in the repository. */
const scopeBranches = (
  tx: Transaction,
  repoBindingId: string,
  teamId: string | null,
  workspaceId: string,
  readers: readonly TeamReaderValue[]
) =>
  Effect.gen(function* () {
    const inRepository = and(
      eq(tasks.workspaceId, workspaceId),
      teamId === null ? undefined : eq(tasks.teamId, teamId),
      eq(sql`coalesce(${tasks.repoBindingId}, ${teamDeliverySettings.defaultRepoBindingId})`, repoBindingId),
      allRead(readers, reader => readableMission(missions.id, reader)),
      allRead(readers, reader => readableTeam(tasks.teamId, reader))
    )

    const missionRows = yield* tx
      .selectDistinct({ branch: missions.targetBranch, name: missions.name, visibility: missions.visibility })
      .from(missions)
      .innerJoin(tasks, eq(tasks.missionId, missions.id))
      .leftJoin(teamDeliverySettings, eq(teamDeliverySettings.teamId, tasks.teamId))
      .where(
        and(
          eq(missions.workspaceId, workspaceId),
          inArray(missions.status, [...openMission]),
          isNotNull(missions.targetBranch),
          inRepository
        )
      )

    // A Milestone is open while one of its Tasks is.
    const milestoneRows = yield* tx
      .selectDistinct({ branch: milestones.targetBranch, name: milestones.name, visibility: missions.visibility })
      .from(milestones)
      .innerJoin(missions, eq(missions.id, milestones.missionId))
      .innerJoin(tasks, eq(tasks.milestoneId, milestones.id))
      .leftJoin(teamDeliverySettings, eq(teamDeliverySettings.teamId, tasks.teamId))
      .where(
        and(
          eq(missions.workspaceId, workspaceId),
          inArray(missions.status, [...openMission]),
          isNotNull(milestones.targetBranch),
          notInArray(tasks.stateCategory, [...closedTask]),
          inRepository
        )
      )

    const named = (rows: typeof missionRows, source: LiveBranch['source']) =>
      rows.flatMap(row =>
        row.branch === null
          ? []
          : [{ branch: row.branch, source, ...(row.visibility === 'workspace' ? { name: row.name } : undefined) }]
      )

    return [...named(milestoneRows, 'milestone'), ...named(missionRows, LiveBranchProjectSource.literal)]
  })

/** The newest Release all `readers` may see cut from each branch of the repository other than `defaultBranch`, which no branch leaves. */
const newestReleases = (
  tx: Transaction,
  repoBindingId: string,
  defaultBranch: string,
  readers: readonly TeamReaderValue[]
) =>
  Effect.gen(function* () {
    const cut = yield* tx
      .select({ branch: releases.branch, tag: releases.tag, publishedAt: releases.publishedAt })
      .from(releases)
      .where(
        and(
          eq(releases.repoBindingId, repoBindingId),
          isNotNull(releases.branch),
          allRead(readers, reader => readableTeam(releases.teamId, reader))
        )
      )
      .orderBy(desc(releases.publishedAt), desc(releases.id))

    const newest = new Map<string, { readonly tag: string; readonly publishedAt: Date }>()

    for (const row of cut)
      if (row.branch !== null && row.branch !== defaultBranch && !newest.has(row.branch)) newest.set(row.branch, row)

    return newest
  })

/** Each branch whose newest Release was published after the last merge from it into `target`, with that Release's tag. */
const releaseBranches = (
  tx: Transaction,
  repoBindingId: string,
  target: string,
  newest: ReadonlyMap<string, { readonly tag: string; readonly publishedAt: Date }>,
  readers: readonly TeamReaderValue[]
) =>
  Effect.gen(function* () {
    const branches = [...newest.keys()].filter(branch => branch !== target)

    const mergedBack =
      branches.length === 0
        ? []
        : yield* tx
            .select({ branch: changeRequests.sourceBranch, at: changeRequests.mergedAt })
            .from(changeRequests)
            .where(
              and(
                eq(changeRequests.repoBindingId, repoBindingId),
                eq(changeRequests.targetBranch, target),
                eq(changeRequests.status, 'merged'),
                isNotNull(changeRequests.mergedAt),
                inArray(changeRequests.sourceBranch, branches),
                // A merge the Run's readers may not see does not hide the branch, so its absence reveals nothing.
                allRead(readers, reader => readableTeam(changeRequests.teamId, reader))
              )
            )

    const lastMergedBack = new Map<string, Date>()

    for (const row of mergedBack) {
      const seen = lastMergedBack.get(row.branch)

      if (row.at !== null && (seen === undefined || row.at > seen)) lastMergedBack.set(row.branch, row.at)
    }

    return branches.flatMap(branch => {
      const release = newest.get(branch)
      const back = lastMergedBack.get(branch)

      return release === undefined || (back !== undefined && back >= release.publishedAt)
        ? []
        : [{ branch, source: 'release' as const, name: release.tag }]
    })
  })

/** Whether `branch` has an open ChangeRequest all `readers` may see, which takes what merges into it on. */
const opensOnward = (tx: Transaction, repoBindingId: string, branch: string, readers: readonly TeamReaderValue[]) =>
  tx
    .select({ id: changeRequests.id })
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.repoBindingId, repoBindingId),
        eq(changeRequests.sourceBranch, branch),
        eq(changeRequests.status, 'open'),
        allRead(readers, reader => readableTeam(changeRequests.teamId, reader))
      )
    )
    .limit(1)
    .pipe(Effect.map(rows => rows.length > 0))

/** The merged ChangeRequest `changeRequestId` of the Run's repository and Team; a refusal for any other. */
const mergedOfRun = (
  tx: Transaction,
  run: { readonly workspaceId: string; readonly teamId: string | null; readonly repoBindingId: string | null },
  changeRequestId: string
) =>
  Effect.gen(function* () {
    const [merged] = yield* tx
      .select()
      .from(changeRequests)
      .where(
        and(
          eq(changeRequests.id, changeRequestId),
          eq(changeRequests.workspaceId, run.workspaceId),
          run.teamId === null ? isNull(changeRequests.teamId) : eq(changeRequests.teamId, run.teamId)
        )
      )
      .limit(1)

    if (merged === undefined || merged.repoBindingId !== run.repoBindingId)
      return yield* new ApplicationError(
        'step_refused',
        `ChangeRequest ${changeRequestId} is not of the Run's Team and repository`
      )

    if (merged.status !== 'merged')
      return yield* new ApplicationError('step_refused', `ChangeRequest ${changeRequestId} is not merged`)

    return merged
  })

export const mergedChangesStore = ({ db }: StoreContext): MergedChangesStore => ({
  liveBranches: (lease, changeRequestId) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'read_change_request')
        const merged = yield* mergedOfRun(tx, run, changeRequestId)
        const readers = yield* runReaders(tx, run.teamId)

        const [repository] = yield* tx
          .select({ defaultBranch: repoBindings.defaultTargetBranch })
          .from(repoBindings)
          .where(eq(repoBindings.id, merged.repoBindingId))
          .limit(1)

        const defaultBranch = repository?.defaultBranch ?? merged.targetBranch
        const scopes = yield* scopeBranches(tx, merged.repoBindingId, run.teamId, run.workspaceId, readers)

        if (
          merged.targetBranch !== defaultBranch &&
          (scopes.some(scope => scope.branch === merged.targetBranch) ||
            (yield* opensOnward(tx, merged.repoBindingId, merged.targetBranch, readers)))
        )
          return { branches: [] }

        const released = yield* newestReleases(tx, merged.repoBindingId, defaultBranch, readers)

        const found = [
          ...scopes,
          ...(yield* releaseBranches(tx, merged.repoBindingId, merged.targetBranch, released, readers))
        ]

        const left = new Set([merged.targetBranch, merged.sourceBranch])
        const byBranch = new Map<string, LiveBranch>()

        for (const live of found)
          if (!left.has(live.branch) && !byBranch.has(live.branch)) byBranch.set(live.branch, live)

        return { branches: [...byBranch.values()].sort((a, b) => a.branch.localeCompare(b.branch)) }
      })
    )
})
