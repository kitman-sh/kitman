import { branchBehindEvent, madeFrom, SettingLayerProjectValue } from '@kitman/core'
import type { StateCategory } from '@kitman/tasks/domain'
import { currentDate, toDate } from '@kitman/core/time'
import { branchSyncs, milestones, missions, repoBindings, runs, tasks, teamDeliverySettings } from '@kitman/db'
import { and, desc, eq, inArray, isNotNull, isNull, lt, min, ne, notInArray, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { isBranchSync, type BranchSyncRow } from './branch-sync-records'
import { KitmanDb } from './db'
import { taskWorksIn } from './delivery-events'
import { storeEventIn } from './event.service'
import { lockEventWaits } from './event-waits'
import type { RunChangeRequests } from './host-effect'
import { pmEventKeys } from './mission-event-names'
import { pmEvent } from './pm-event-envelope'
import { intakeIn } from './program-events'
import type { Transaction } from './program-journal'
import { forgeTarget, type ChangeRequestRepository, type KeptBranch } from './program-run/forge-effects'
import { unsettledStatuses } from './program-run/shared'
import { taskBranchLayers } from './target-branch'

const doneCategories = ['completed', 'canceled', 'duplicate'] satisfies StateCategory[]

/** How often Kitman takes a kept branch's base into it, and so how far behind a Build may start from it. */
const syncEveryMillis = 60 * 60 * 1000

/** How long a request that synced nothing stands before a waiting Build makes another. */
const retryAfterMillis = 10 * 60 * 1000

/** What a sync reads of the forge, which it never writes to: a Runner pushes the merge. */
export type BranchReader = Pick<RunChangeRequests, 'branchHead' | 'contains'>

type BranchReaders = {
  readonly changeRequests: (repository: ChangeRequestRepository) => Effect.Effect<BranchReader, Error>
}

type Repository = { readonly id: string; readonly workspaceId: string; readonly teamId: string | null }

const within = (at: Date | null, millis: number, now: Date) => at !== null && now.getTime() - at.getTime() < millis

const rowOf = (tx: Transaction, repository: Repository, branch: string) =>
  Effect.map(
    tx
      .select()
      .from(branchSyncs)
      .where(and(eq(branchSyncs.repoBindingId, repository.id), eq(branchSyncs.branch, branch)))
      .limit(1),
    ([row]) => row
  )

/** Records the branch as kept, and gives its row, which is locked. */
const keepIn = (tx: Transaction, repository: Repository, kept: KeptBranch, checkedAt?: Date) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    const scope = {
      baseBranch: kept.from,
      missionId: kept.missionId ?? null,
      milestoneId: kept.milestoneId ?? null,
      epicTaskId: kept.epicTaskId ?? null,
      updatedAt: now,
      ...(checkedAt === undefined ? undefined : { checkedAt })
    }

    const [row] = yield* tx
      .insert(branchSyncs)
      .values({
        repoBindingId: repository.id,
        branch: kept.branch,
        workspaceId: repository.workspaceId,
        createdAt: now,
        ...scope
      })
      .onConflictDoUpdate({
        target: [branchSyncs.repoBindingId, branchSyncs.branch],
        // A branch made from another base now was never synced with that one.
        set: {
          ...scope,
          syncedAt: sql`case when ${branchSyncs.baseBranch} = ${kept.from} then ${branchSyncs.syncedAt} end`
        }
      })
      .returning()

    return row ?? (yield* Effect.die(new Error('A kept branch was not recorded')))
  })

const recordSyncedIn = (tx: Transaction, repository: Repository, kept: KeptBranch, revision: string) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    yield* keepIn(tx, repository, kept, now)
    yield* tx
      .update(branchSyncs)
      .set({ syncedAt: now, syncedRevision: revision, refusal: null, leftAt: null })
      .where(and(eq(branchSyncs.repoBindingId, repository.id), eq(branchSyncs.branch, kept.branch)))
  })

const isRunning = (tx: Transaction, runId: string | null) =>
  runId === null
    ? Effect.succeed(false)
    : Effect.map(
        tx
          .select({ id: runs.id })
          .from(runs)
          .where(and(eq(runs.id, runId), inArray(runs.status, [...unsettledStatuses])))
          .limit(1),
        rows => rows.length > 0
      )

const behindEvent = (repository: Repository, kept: KeptBranch, at: Date) => {
  const occurrence = `${kept.branch}:${at.getTime()}`

  return pmEvent({
    eventType: branchBehindEvent,
    workspaceId: repository.workspaceId,
    teamId: repository.teamId ?? undefined,
    producer: 'run_records',
    subject: { kind: 'repository', id: repository.id },
    version: at.getTime(),
    at,
    ...pmEventKeys(branchBehindEvent, repository.id, occurrence),
    occurrence,
    correlation: {},
    data: { repository: repository.id, branch: kept.branch, base: kept.from }
  })
}

/**
 * Starts a sync of the branch unless one runs, was asked for moments ago, or left its conflict to a person, whose merge
 * of what it asked for by hand ends that.
 */
const requestIn = (
  tx: Transaction,
  repository: Repository,
  kept: KeptBranch,
  asked: { readonly baseHead: string; readonly mergedByHand: boolean }
) =>
  Effect.gen(function* () {
    yield* lockEventWaits(tx, repository.workspaceId)

    const now = yield* currentDate
    const row = yield* keepIn(tx, repository, kept, now)

    if (yield* isRunning(tx, row.runId)) return row

    if (!asked.mergedByHand && (row.leftAt !== null || within(row.requestedAt, retryAfterMillis, now))) return row

    const starts = yield* intakeIn(tx, yield* storeEventIn(tx, behindEvent(repository, kept, now)))
    const started = starts.find(start => 'runId' in start)
    const [refused] = starts.flatMap(start => ('rejection' in start ? [start.rejection] : []))

    const [requested] = yield* tx
      .update(branchSyncs)
      .set({
        requestedAt: now,
        requestedRevision: asked.baseHead,
        runId: started !== undefined && 'runId' in started ? started.runId : null,
        refusal:
          started !== undefined
            ? null
            : (refused ??
              `no Loop starts on ${branchBehindEvent}; update the Kit that has Build, or deploy one that does`),
        leftAt: null
      })
      .where(and(eq(branchSyncs.repoBindingId, repository.id), eq(branchSyncs.branch, kept.branch)))
      .returning()

    return requested ?? row
  })

/** The heads a sync of `kept` compares, or undefined while the forge lacks either branch. */
const readBehind = (writer: BranchReader, kept: KeptBranch, row: BranchSyncRow | undefined) =>
  Effect.gen(function* () {
    const head = yield* writer.branchHead({ branch: kept.branch })
    const baseHead = yield* writer.branchHead({ branch: kept.from })

    if (head === null || baseHead === null) return undefined

    const behind = !(yield* writer.contains({ revision: head, ancestor: baseHead }))
    const left = row?.leftAt == null ? null : row.requestedRevision

    return {
      baseHead,
      behind,
      mergedByHand: behind && left !== null && (yield* writer.contains({ revision: head, ancestor: left }))
    }
  })

const waitingWords = (kept: KeptBranch, row: BranchSyncRow) =>
  `${kept.branch} is behind ${kept.from}, so work waits until Kitman has taken it in${
    row.refusal !== null ? `: ${row.refusal}` : row.runId === null ? '' : `, in Run ${row.runId}`
  }`

/**
 * Why a Run may not start from its base branch yet: the first of the kept branches beneath it, the deepest first, that
 * did not take its base in within the last hour, which this has synced; undefined once each did.
 */
export const behindBranchOf = (
  db: typeof KitmanDb.Service,
  writer: BranchReader,
  repository: Repository,
  branches: readonly KeptBranch[]
) =>
  Effect.gen(function* () {
    for (const kept of branches) {
      const row = yield* rowOf(db, repository, kept.branch)

      if (
        row !== undefined &&
        row.baseBranch === kept.from &&
        within(row.syncedAt, syncEveryMillis, yield* currentDate)
      )
        continue

      const read = yield* readBehind(writer, kept, row)

      if (read === undefined) continue

      if (!read.behind) {
        yield* db.transaction(tx => recordSyncedIn(tx, repository, kept, read.baseHead))
        continue
      }

      const asked = yield* db.transaction(tx => requestIn(tx, repository, kept, read))

      return waitingWords(kept, asked)
    }

    return undefined
  })

type Due = { readonly repository: typeof repoBindings.$inferSelect; readonly teamId: string; readonly kept: KeptBranch }

const activeRepository = and(eq(repoBindings.status, 'active'), ne(repoBindings.provider, 'generic_git'))

/** The branches active Missions and their Milestones name, in each repository their Tasks work in. */
const namedBranches = (tx: Transaction) =>
  Effect.gen(function* () {
    const rows = yield* tx
      .select({
        repository: repoBindings,
        teamId: min(tasks.teamId),
        missionId: missions.id,
        missionBranch: missions.targetBranch,
        milestoneId: milestones.id,
        milestoneBranch: sql<
          string | null
        >`case when bool_or(${notInArray(tasks.stateCategory, doneCategories)}) then ${milestones.targetBranch} end`
      })
      .from(missions)
      .innerJoin(tasks, and(eq(tasks.missionId, missions.id), eq(tasks.workspaceId, missions.workspaceId)))
      .leftJoin(milestones, eq(milestones.id, tasks.milestoneId))
      .leftJoin(teamDeliverySettings, eq(teamDeliverySettings.teamId, tasks.teamId))
      .innerJoin(
        repoBindings,
        and(
          eq(repoBindings.workspaceId, missions.workspaceId),
          activeRepository,
          taskWorksIn(missions.workspaceId, repoBindings.id)
        )
      )
      .where(
        and(eq(missions.status, 'active'), or(isNotNull(missions.targetBranch), isNotNull(milestones.targetBranch)))
      )
      .groupBy(repoBindings.id, missions.id, milestones.id)

    return rows.flatMap(({ repository, teamId, missionId, missionBranch, milestoneId, milestoneBranch }) => {
      const team = repository.teamId ?? teamId

      if (team === null) return []

      const { first } = madeFrom(
        { milestone: milestoneBranch, [SettingLayerProjectValue.literal]: missionBranch },
        repository.defaultTargetBranch
      )

      return first.map((made): Due => ({
        repository,
        teamId: team,
        kept: {
          ...made,
          missionId,
          ...(made.branch === milestoneBranch && milestoneId !== null ? { milestoneId } : undefined)
        }
      }))
    })
  })

/** The branches of open epics, as the Runs that started from them found them, outside a Mission that is not active. */
const epicBranches = (tx: Transaction) =>
  Effect.gen(function* () {
    const epicId = sql<string>`${runs.inputJson} -> 'epic' ->> 'taskId'`

    const rows = yield* tx
      .selectDistinctOn([runs.repoBindingId, runs.baseBranch], {
        repository: repoBindings,
        branch: runs.baseBranch,
        epicTaskId: tasks.id,
        teamId: tasks.teamId,
        missionId: missions.id
      })
      .from(runs)
      .innerJoin(repoBindings, and(eq(repoBindings.id, runs.repoBindingId), activeRepository))
      .innerJoin(tasks, and(eq(tasks.id, epicId), eq(tasks.workspaceId, runs.workspaceId)))
      .leftJoin(missions, eq(missions.id, tasks.missionId))
      .where(
        and(
          eq(runs.baseBranchLayer, 'epic'),
          isNotNull(runs.baseBranch),
          notInArray(tasks.stateCategory, doneCategories),
          or(isNull(missions.id), eq(missions.status, 'active'))
        )
      )
      .orderBy(runs.repoBindingId, runs.baseBranch, desc(runs.createdAt))

    return yield* Effect.forEach(rows, ({ repository, branch, epicTaskId, teamId, missionId }) =>
      Effect.map(taskBranchLayers(tx, repository.workspaceId, epicTaskId), (layers): Due => ({
        repository,
        teamId: repository.teamId ?? teamId,
        kept: {
          branch: branch ?? '',
          from: madeFrom(layers, repository.defaultTargetBranch).from,
          epicTaskId,
          ...(missionId === null ? undefined : { missionId })
        }
      }))
    )
  })

/** Takes the branch's turn for this hour, so one API of several looks at it. */
const claimed = (tx: Transaction, { repository, kept }: Due) =>
  Effect.gen(function* () {
    const now = yield* currentDate
    const before = yield* rowOf(tx, repository, kept.branch)

    if (within(before?.checkedAt ?? null, syncEveryMillis, now)) return false

    if (before === undefined) yield* keepIn(tx, repository, kept)

    const taken = yield* tx
      .update(branchSyncs)
      .set({ checkedAt: now })
      .where(
        and(
          eq(branchSyncs.repoBindingId, repository.id),
          eq(branchSyncs.branch, kept.branch),
          or(isNull(branchSyncs.checkedAt), lt(branchSyncs.checkedAt, toDate(now.getTime() - syncEveryMillis)))
        )
      )
      .returning({ branch: branchSyncs.branch })

    return taken.length > 0
  })

/** Whether a Run works on the branch as its own, such as the Conductor of its ChangeRequest, which catches it up itself. */
const workedOn = (tx: Transaction, repoBindingId: string, branch: string) =>
  Effect.map(
    tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.repoBindingId, repoBindingId),
          eq(runs.branch, branch),
          inArray(runs.status, [...unsettledStatuses]),
          sql`NOT ${isBranchSync}`
        )
      )
      .limit(1),
    rows => rows.length > 0
  )

const syncDue = (forges: BranchReaders, due: Due) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const { kept } = due
    const target = forgeTarget(due.repository)

    if (target === undefined || kept.branch === kept.from || !(yield* claimed(db, due))) return

    const repository = { id: due.repository.id, workspaceId: due.repository.workspaceId, teamId: due.teamId }
    const writer = yield* forges.changeRequests(target)
    const read = yield* readBehind(writer, kept, yield* rowOf(db, repository, kept.branch))

    if (read === undefined) return

    if (!read.behind) yield* db.transaction(tx => recordSyncedIn(tx, repository, kept, read.baseHead))
    else if (!(yield* workedOn(db, repository.id, kept.branch)))
      yield* db.transaction(tx => requestIn(tx, repository, kept, read))
  })

/**
 * Looks once an hour at each branch of an active Mission, its Milestones and open epics, whether or not anything works
 * on it, and has those that lack their base's work synced.
 */
export const syncDueBranches = (forges: BranchReaders) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const named = yield* namedBranches(db)
    const due = [...named, ...(yield* epicBranches(db))]

    yield* Effect.forEach(
      new Map(due.map(entry => [`${entry.repository.id}:${entry.kept.branch}`, entry])).values(),
      entry =>
        syncDue(forges, entry).pipe(
          Effect.catch(error =>
            Effect.logWarning('branch_sync.failed', error.message).pipe(
              Effect.annotateLogs({ repo_binding_id: entry.repository.id, branch: entry.kept.branch })
            )
          )
        ),
      { concurrency: 4, discard: true }
    )
  })
