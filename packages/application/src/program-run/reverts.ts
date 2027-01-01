import {
  changeRequestReference,
  laterChangeRequestsLimit,
  type MergedChangeRequest,
  type NamedChangeRequest,
  type RecordedRevert,
  type Redact
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import {
  changeRequests,
  changeRequestTasks,
  releaseCommits,
  releases,
  runs,
  tasks,
  users,
  workflowStates
} from '@kitman/db'
import { TaskProgress } from '@kitman/tasks/application'
import { TaskId } from '@kitman/tasks/domain'
import { announceTaskDelivery } from '@kitman/tasks/infrastructure'
import { settleTasksIn } from '../mission-events'
import { readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, eq, gt, inArray, isNull, ne } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { linked } from '../change-request-tasks'
import { reverts } from '../delivery-target'
import { emitChangeRequestRevertedSignalsIn } from '../signal-producers'
import { ApplicationError } from '../errors'
import { allRead, readersOf } from '../release-trigger'
import { settleTaskReleasesIn } from '../task-releases'
import { runManifest } from '../loop-catalog'
import { deliveryOwnerOf } from '../notifications'
import type { Transaction } from '../program-journal'
import { SecretStore } from '../secret.store'
import { postRunNote } from './artifacts'
import { type ProgramLease, type StoreContext, requireGranted } from './shared'

export interface RevertsStore {
  /** Checks the lease and `read_change_request`, and reads a ChangeRequest of the Run's Team and repository. */
  readonly mergedChangeRequest: (
    lease: ProgramLease,
    changeRequestId: string
  ) => Effect.Effect<MergedChangeRequest, Error>
  /**
   * Checks the lease and `write_back`, and records once that the Run's own merged ChangeRequest `revertedBy` took the
   * merged ChangeRequest `changeRequestId`'s change out of its branch: it moves each Task that one delivers back to its
   * Team's first started state, with a note on the Task saying why and for whom.
   */
  readonly recordRevert: (
    lease: ProgramLease,
    request: {
      readonly step: string
      readonly changeRequestId: string
      readonly revertedBy: string
      readonly reason?: string | undefined
    }
  ) => Effect.Effect<RecordedRevert, Error>
}

type RunRow = typeof runs.$inferSelect

type ChangeRequestRow = typeof changeRequests.$inferSelect

const named = (row: ChangeRequestRow): NamedChangeRequest => ({
  id: row.id,
  reference: changeRequestReference({ provider: row.provider, number: row.externalId }),
  title: row.title,
  url: row.url,
  ...(row.mergeRevision === null ? undefined : { mergeRevision: row.mergeRevision })
})

/** The ChangeRequest `changeRequestId` of the Run's Team and repository, else why it is not one. */
const findOfRun = (tx: Transaction, run: RunRow, changeRequestId: string) =>
  Effect.gen(function* () {
    const [row] = yield* tx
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

    if (row === undefined) return { refused: "it is not in this Run's Team" } as const

    if (row.repoBindingId !== run.repoBindingId) return { refused: "it is not of the Run's repository" } as const

    return { row } as const
  })

/** The ChangeRequest `changeRequestId`, which must be of the Run's Team and repository. */
const ofRun = (tx: Transaction, run: RunRow, changeRequestId: string, step: string) =>
  Effect.gen(function* () {
    const found = yield* findOfRun(tx, run, changeRequestId)

    if ('refused' in found)
      return yield* new ApplicationError(
        'step_refused',
        `Step "${step}" cannot read ChangeRequest ${changeRequestId}: ${found.refused}`
      )

    return found.row
  })

const deliveredTasks = (tx: Transaction, changeRequestId: string) =>
  tx
    .select({ id: tasks.id, key: tasks.taskKey, title: tasks.title, teamId: tasks.teamId })
    .from(changeRequestTasks)
    .innerJoin(tasks, eq(tasks.id, changeRequestTasks.taskId))
    .where(and(eq(changeRequestTasks.changeRequestId, changeRequestId), linked))
    .orderBy(asc(changeRequestTasks.createdAt), asc(tasks.taskKey))

/** Who may see the Run, as each read of other ChangeRequests and Releases for it is filtered. */
const runReaders = (tx: Transaction, run: RunRow) =>
  run.teamId === null ? Effect.succeed<readonly TeamReaderValue[]>([{ person: undefined }]) : readersOf(tx, run.teamId)

/** The Releases that contain `row` that all of `readers` may see, oldest first. */
const containingReleases = (tx: Transaction, row: ChangeRequestRow, readers: readonly TeamReaderValue[]) =>
  row.mergeRevision === null || row.repoBindingId === null
    ? Effect.succeed([])
    : tx
        .select({ tag: releases.tag, version: releases.version, prerelease: releases.prerelease, url: releases.url })
        .from(releases)
        .innerJoin(releaseCommits, eq(releaseCommits.releaseId, releases.id))
        .where(
          and(
            eq(releaseCommits.revision, row.mergeRevision),
            eq(releases.repoBindingId, row.repoBindingId),
            allRead(readers, reader => readableTeam(releases.teamId, reader))
          )
        )
        .orderBy(asc(releases.publishedAt), asc(releases.id))
        .pipe(
          Effect.map(rows =>
            rows.map(({ url, ...release }) => ({ ...release, ...(url === null ? undefined : { url }) }))
          )
        )

/** The ChangeRequests merged into the same branch after `row` that all of `readers` may see, oldest first. */
const mergedAfter = (tx: Transaction, row: ChangeRequestRow, readers: readonly TeamReaderValue[]) =>
  row.mergedAt === null || row.repoBindingId === null
    ? Effect.succeed([])
    : tx
        .select()
        .from(changeRequests)
        .where(
          and(
            eq(changeRequests.repoBindingId, row.repoBindingId),
            eq(changeRequests.targetBranch, row.targetBranch),
            eq(changeRequests.status, 'merged'),
            gt(changeRequests.mergedAt, row.mergedAt),
            ne(changeRequests.id, row.id),
            allRead(readers, reader => readableTeam(changeRequests.teamId, reader))
          )
        )
        .orderBy(asc(changeRequests.mergedAt), asc(changeRequests.id))
        .limit(laterChangeRequestsLimit)
        .pipe(Effect.map(rows => rows.map(named)))

/** Who a Run's revert is for: the person who started it, by name, else the Run. */
const requesterOf = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    const owner = deliveryOwnerOf(run)

    const [person] =
      owner === undefined ? [] : yield* tx.select({ name: users.name }).from(users).where(eq(users.id, owner)).limit(1)

    return person === undefined ? `as Run ${run.id} of ${run.loopId} did` : `as ${person.name} asked`
  })

const revertNote = (input: {
  readonly state: string
  readonly original: NamedChangeRequest
  readonly revert: NamedChangeRequest
  readonly requester: string
  readonly reason: string | undefined
}) =>
  [
    `Moved back to ${input.state}: ${input.revert.reference} reverted ${input.original.reference} ${input.original.title}, ${input.requester}.`,
    input.reason === undefined || input.reason.trim() === '' ? 'No reason was given.' : `Why: ${input.reason.trim()}`
  ].join(' ')

/** The state each of `delivered` is in, for one in a started state. */
const startedStates = (tx: Transaction, delivered: readonly { readonly id: string; readonly key: string }[]) =>
  Effect.gen(function* () {
    const rows =
      delivered.length === 0
        ? []
        : yield* tx
            .select({ id: tasks.id, state: workflowStates.name })
            .from(tasks)
            .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
            .where(
              and(
                inArray(
                  tasks.id,
                  delivered.map(task => task.id)
                ),
                eq(workflowStates.category, 'started')
              )
            )

    return delivered.map(task => {
      const state = rows.find(row => row.id === task.id)?.state

      return { id: task.id, key: task.key, ...(state === undefined ? undefined : { state }) }
    })
  })

/**
 * Records once that `revert`, which `run` opened and which merged, took `original`'s change out of its branch, and
 * moves each Task `original` delivers back to its Team's first started state with a note saying why and for whom.
 * Recorded already, it fills in the revert's merge revision once the forge gives it.
 */
const recordRevertIn = (
  tx: Transaction,
  input: {
    readonly run: RunRow
    readonly original: ChangeRequestRow
    readonly revert: ChangeRequestRow
    readonly reason: string | undefined
    readonly step: string
    readonly redact: Redact
  }
) =>
  Effect.gen(function* () {
    const { run, revert, redact } = input

    const [original = input.original] = yield* tx
      .select()
      .from(changeRequests)
      .where(eq(changeRequests.id, input.original.id))
      .for('update')

    const delivered = yield* deliveredTasks(tx, original.id)
    const now = yield* currentDate

    if (original.revertedAt !== null) {
      const revision = original.revertedByRevision ?? revert.mergeRevision

      if (original.revertedByRevision === null && revision !== null)
        yield* tx
          .update(changeRequests)
          .set({ revertedByRevision: revision, updatedAt: now })
          .where(and(eq(changeRequests.id, original.id), isNull(changeRequests.revertedByRevision)))

      return {
        revertedAt: original.revertedAt.toISOString(),
        ...(revision === null ? undefined : { revision }),
        tasks: yield* startedStates(tx, delivered)
      } satisfies RecordedRevert
    }

    yield* tx
      .update(changeRequests)
      .set({ revertedAt: now, revertedByRevision: revert.mergeRevision, updatedAt: now })
      .where(eq(changeRequests.id, original.id))

    yield* settleTaskReleasesIn(
      tx,
      delivered.map(task => task.id)
    )

    const progress = yield* TaskProgress
    const requester = yield* requesterOf(tx, run)
    const moved: { id: string; key: string; state?: string }[] = []

    for (const task of delivered) {
      const state = yield* progress.reopen({ taskId: TaskId.make(task.id), runId: run.id })

      if (state === undefined) {
        moved.push({ id: task.id, key: task.key })
        continue
      }

      yield* postRunNote(tx, {
        run,
        task,
        content: redact(
          revertNote({
            state: state.name,
            original: named(original),
            revert: named(revert),
            requester,
            reason: input.reason
          })
        ),
        metadata: { runId: run.id, step: input.step }
      })
      moved.push({ id: task.id, key: task.key, state: state.name })
    }

    yield* announceTaskDelivery(tx, run.workspaceId)
    yield* settleTasksIn(
      tx,
      delivered.map(task => task.id)
    )
    yield* emitChangeRequestRevertedSignalsIn(
      tx,
      original,
      delivered.map(task => task.id),
      now
    )

    return {
      revertedAt: now.toISOString(),
      ...(revert.mergeRevision === null ? undefined : { revision: revert.mergeRevision }),
      tasks: moved
    } satisfies RecordedRevert
  })

/**
 * Records the revert a reverting Run opened as reverting the ChangeRequest its Input names, as Kitman sees it merged
 * wherever it merges: in the Run, or by a person after the Run ended. Anything else it leaves.
 */
export const revertLandedIn = (
  tx: Transaction,
  changeRequest: { readonly id: string; readonly workspaceId: string; readonly createdByActorId: string }
) =>
  Effect.gen(function* () {
    if (!changeRequest.createdByActorId.startsWith('run:')) return

    const [run] = yield* tx
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.id, changeRequest.createdByActorId.slice('run:'.length)),
          eq(runs.workspaceId, changeRequest.workspaceId)
        )
      )
      .limit(1)

    const input = run?.inputJson
    const originalId = RuntimeType.isJsonObject(input) ? input.changeRequestId : undefined

    if (run === undefined || !RuntimeType.isString(originalId) || originalId === changeRequest.id) return

    if (!reverts((yield* runManifest(tx, run)) ?? null)) return

    const original = yield* findOfRun(tx, run, originalId)
    const revert = yield* findOfRun(tx, run, changeRequest.id)

    if (!('row' in original) || !('row' in revert)) return

    if (original.row.status !== 'merged' || revert.row.status !== 'merged') return

    const secrets = Option.getOrUndefined(yield* Effect.serviceOption(SecretStore))
    const redact = secrets === undefined ? undefined : yield* Effect.option(secrets.redactor(run.id))
    const reason = RuntimeType.isJsonObject(input) && RuntimeType.isString(input.reason) ? input.reason : undefined

    yield* recordRevertIn(tx, {
      run,
      original: original.row,
      revert: revert.row,
      // A reason Kitman cannot check for the Run's Secrets is left out of the note.
      reason: redact === undefined || Option.isSome(redact) ? reason : undefined,
      step: 'revert-landed',
      redact: redact !== undefined && Option.isSome(redact) ? redact.value : json => json
    })
  })

export const revertsStore = ({ db, noticed, redactorFor }: StoreContext): RevertsStore => ({
  mergedChangeRequest: (lease, changeRequestId) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'read_change_request')
        const row = yield* ofRun(tx, run, changeRequestId, 'mergedChangeRequest')
        const readers = yield* runReaders(tx, run)

        return {
          ...named(row),
          status: row.status,
          targetBranch: row.targetBranch,
          ...(row.mergedAt === null ? undefined : { mergedAt: row.mergedAt.toISOString() }),
          ...(row.revertedAt === null
            ? undefined
            : {
                reverted: {
                  at: row.revertedAt.toISOString(),
                  ...(row.revertedByRevision === null ? undefined : { revision: row.revertedByRevision })
                }
              }),
          tasks: (yield* deliveredTasks(tx, row.id)).map(({ teamId: _teamId, ...task }) => task),
          releases: yield* containingReleases(tx, row, readers),
          later: yield* mergedAfter(tx, row, readers)
        } satisfies MergedChangeRequest
      })
    ),
  recordRevert: (lease, request) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const run = yield* requireGranted(tx, lease, 'write_back')
          const original = yield* ofRun(tx, run, request.changeRequestId, request.step)
          const revert = yield* ofRun(tx, run, request.revertedBy, request.step)

          const refused = (why: string) =>
            new ApplicationError(
              'step_refused',
              `Step "${request.step}" cannot record ${request.revertedBy} as reverting ${request.changeRequestId}: ${why}`
            )

          if (original.status !== 'merged') return yield* refused('the ChangeRequest it reverts is not merged')

          if (revert.createdByActorId !== `run:${run.id}`) return yield* refused('this Run did not open the revert')

          if (revert.status !== 'merged') return yield* refused('the revert is not merged')

          return yield* recordRevertIn(tx, {
            run,
            original,
            revert,
            reason: request.reason,
            step: request.step,
            redact: yield* redactorFor(run.id)
          })
        })
      )
      .pipe(noticed)
})
