import { branchBehindEvent } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { branchSyncs, type repoBindings, runs } from '@kitman/db'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import { isBranchSync, isUnsynced, type BranchSyncRow } from './branch-sync-records'
import { KitmanDb } from './db'
import { storeEventIn } from './event.service'
import { lockEventWaits } from './event-waits'
import type { RunChangeRequests } from './host-effect'
import { epicBranches, namedBranches, type KeptBranch } from './kept-branches'
import { pmEventKeys } from './mission-event-names'
import { pmEvent } from './pm-event-envelope'
import { intakeIn } from './program-events'
import type { Transaction } from './program-journal'
import { forgeTarget, type ChangeRequestRepository } from './program-run/forge-effects'
import { unsettledStatuses } from './program-run/shared'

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
      ...(kept.epicTaskId === undefined ? undefined : { epicTaskId: kept.epicTaskId }),
      updatedAt: now,
      ...(checkedAt === undefined ? undefined : { checkedAt })
    }

    // A branch made from another base now was never synced with that one.
    const ofSameBase = (column: AnyPgColumn) =>
      sql`case when ${branchSyncs.baseBranch} = ${kept.from} then ${column} end`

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
        set: {
          ...scope,
          syncedAt: ofSameBase(branchSyncs.syncedAt),
          syncedRevision: ofSameBase(branchSyncs.syncedRevision)
        }
      })
      .returning()

    return row ?? (yield* Effect.die(new Error('A kept branch was not recorded')))
  })

const recordLevelIn = (tx: Transaction, repository: Repository, kept: KeptBranch, read: Read) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    yield* keepIn(tx, repository, kept, now)
    yield* tx
      .update(branchSyncs)
      .set({
        syncedAt: now,
        baseReadAt: read.readAt,
        syncedRevision: read.baseHead,
        refusal: null,
        leftAt: null,
        failures: 0
      })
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

    const waits = row.leftAt !== null || (isUnsynced(row) && within(row.requestedAt, retryAfterMillis, now))

    if (waits && !asked.mergedByHand) return row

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

type Read = {
  /** Before the forge was asked, so whatever the base took in by then is in `baseHead`. */
  readonly readAt: Date
  readonly baseHead: string
  readonly behind: boolean
  readonly mergedByHand: boolean
}

/** The heads a sync of `kept` compares, or undefined while the forge lacks either branch. */
const readBehind = (writer: BranchReader, kept: KeptBranch, row: BranchSyncRow | undefined) =>
  Effect.gen(function* () {
    const readAt = yield* currentDate
    const head = yield* writer.branchHead({ branch: kept.branch })
    const baseHead = yield* writer.branchHead({ branch: kept.from })

    if (head === null || baseHead === null) return undefined

    // A forge that squashes what it merges leaves the branch with the base's work, but not its commit.
    const tookIt = row?.baseBranch === kept.from && row.syncedRevision === baseHead
    const behind = !tookIt && !(yield* writer.contains({ revision: head, ancestor: baseHead }))
    const left = row?.leftAt == null ? null : row.requestedRevision

    return {
      readAt,
      baseHead,
      behind,
      mergedByHand: behind && left !== null && (yield* writer.contains({ revision: head, ancestor: left }))
    } satisfies Read
  })

/**
 * Whether the branch took its base in within the last hour, and read that base no earlier than the base itself was last
 * synced: one synced with a stale base lacks what the base took in since.
 */
const isFresh = (
  row: BranchSyncRow | undefined,
  kept: KeptBranch,
  base: BranchSyncRow | undefined,
  now: Date
): boolean =>
  row !== undefined &&
  row.baseBranch === kept.from &&
  within(row.syncedAt, syncEveryMillis, now) &&
  (base?.syncedAt == null || (row.baseReadAt !== null && row.baseReadAt >= base.syncedAt))

/** Kept as the waiting Step's error for all its readers, so it says nothing of the sync's Run, which some may not read. */
const waitingWords = (kept: KeptBranch, row: BranchSyncRow) =>
  `${kept.branch} is behind ${kept.from}, so work waits until Kitman has taken it in${
    row.refusal === null || row.runId !== null ? '' : `: ${row.refusal}`
  }`

/**
 * Why a Run may not start from its base branch yet: the first of the kept branches beneath it, the deepest first, that
 * did not take its base's recent work in within the last hour, which this has synced; undefined once each did.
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

      const base = yield* rowOf(db, repository, kept.from)

      if (isFresh(row, kept, base, yield* currentDate)) continue

      const read = yield* readBehind(writer, kept, row)

      if (read === undefined) continue

      if (!read.behind) {
        yield* db.transaction(tx => recordLevelIn(tx, repository, kept, read))
        continue
      }

      const asked = yield* db.transaction(tx => requestIn(tx, repository, kept, read))

      return waitingWords(kept, asked)
    }

    return undefined
  })

type Due = { readonly repository: typeof repoBindings.$inferSelect; readonly teamId: string; readonly kept: KeptBranch }

/** Takes the branch's turn for this hour, or since its base was synced, so one API of several looks at it. */
const claimed = (tx: Transaction, { repository, kept }: Due) =>
  Effect.gen(function* () {
    const now = yield* currentDate
    const before = yield* rowOf(tx, repository, kept.branch)
    const base = yield* rowOf(tx, repository, kept.from)
    const checkedAt = before?.checkedAt ?? null
    const baseMoved = checkedAt !== null && base?.syncedAt != null && base.syncedAt > checkedAt

    if (within(checkedAt, syncEveryMillis, now) && !baseMoved) return false

    if (before === undefined) yield* keepIn(tx, repository, kept)

    const taken = yield* tx
      .update(branchSyncs)
      .set({ checkedAt: now })
      .where(
        and(
          eq(branchSyncs.repoBindingId, repository.id),
          eq(branchSyncs.branch, kept.branch),
          checkedAt === null ? isNull(branchSyncs.checkedAt) : eq(branchSyncs.checkedAt, checkedAt)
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

    if (!read.behind) yield* db.transaction(tx => recordLevelIn(tx, repository, kept, read))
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

    const named = (yield* namedBranches(db)).flatMap(({ repository, teamId, made }) => {
      const team = repository.teamId ?? teamId

      return team === null ? [] : made.map((kept): Due => ({ repository, teamId: team, kept }))
    })

    const epics = (yield* epicBranches(db)).map(({ repository, teamId, epic }): Due => ({
      repository,
      teamId: repository.teamId ?? teamId,
      kept: epic
    }))

    const due = [...named, ...epics]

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
