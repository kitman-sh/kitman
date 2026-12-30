import { runFailureStep } from '@kitman/core/bug-evidence'
import { decodeJournalExit, isReleaseRun, releaseSetLoop, type DeployedByRelease, type RunStatus } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { missions, questions, releases, runJournalActivities, runs, tasks } from '@kitman/db'
import { parseDate } from '@kitman/core/time'
import { readableRun, readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, desc, eq, exists, gt, inArray, isNull, ne, not, or, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import { ApplicationNotFoundError } from '../errors'
import { openChangeRequestOf } from '../notifications'
import type { Transaction } from '../program-journal'
import type { RunnerHostCause } from '@kitman/core/runner-host-cause'
import { releaseOvertaking } from '../release-overtaken'
import {
  continuedRunId,
  failedReleaseDeployedBy,
  isReleaseRunRow,
  releaseScopeKey,
  releaseScopeMissionId,
  releaseSetKey
} from '../release-runs'
import { failedHostFactsIn, runFailureCauseIn, runSubjectsIn } from '../run-events'
import { readRunFailure } from '../run-failure'
import { readerOf, visibleMissions } from './missions'
import { type ProgramLease, type StoreContext, requireRunLease } from './shared'

export type CaughtUpFailure = {
  readonly runId: string
  readonly loop: string
  readonly taskId?: string
  readonly purpose?: string
  readonly changeRequestId?: string
  readonly attempt: number
  readonly step?: string
  readonly stepKind: string
  readonly errorClass: string
  readonly retriedByRunId?: string
  readonly failedChildRunId?: string
  readonly failedChildErrorClass?: string
  readonly failureSummary?: string
  readonly hostCause?: RunnerHostCause
  readonly runnerId?: string
  readonly runnerName?: string
  readonly restricted?: true
  readonly occurredAt: string
}

export type CaughtUpQuestion = {
  readonly runId: string
  readonly questionId: string
  readonly humanOnly: boolean
  readonly occurredAt: string
  readonly loop: string
  readonly name: string
  readonly pmTurnOpen: boolean
}

export type MissionCatchUp = {
  readonly failedRuns: readonly CaughtUpFailure[]
  readonly openQuestions: readonly CaughtUpQuestion[]
}

export type FailureSettled = 'task_done' | 'task_canceled' | 'superseded' | 'before_version'

export type FailureStanding = {
  readonly needed: boolean
  readonly why?: FailureSettled
  readonly byRunId?: string
  readonly deployedBy?: DeployedByRelease
}

const runTakingWorkOn: readonly RunStatus[] = ['pending', 'running', 'blocked', 'completed']

const canceledCategories: readonly string[] = ['canceled', 'duplicate']

export interface CatchUpStore {
  /**
   * What of the Mission waits on its PM, as the Run's Delivery Owner may see it: each of its Tasks' latest top-level
   * Run that is failed, with what its `run.failed` carried, and each open Question in a Run of one of its Tasks, with
   * whether the PM's turn on it is open. A Release Run is not its Task's work, so it is never the latest.
   */
  readonly missionCatchUp: (
    lease: ProgramLease,
    of: { readonly missionId: string }
  ) => Effect.Effect<MissionCatchUp, Error>
  /**
   * Whether a failed or partial Run of the Mission still needs its PM, as the Run's Delivery Owner may see it: always
   * once the leased Run asked about it under `askedAs` or journaled an action named in `actedAs`; otherwise not when its Task is Done or canceled, when it or a
   * later top-level Run of its Loop on its Task, or any on its ChangeRequest, is running or succeeded, or when it failed
   * before the leased Run, moved to the Loop version it runs, last read Events on the version before. A Release's Task
   * does not settle it: only itself settling again after `failedAt`, a later Release of its scope in its repository
   * that is running or released, or a later Release of any scope that its Deploy Targets run now, supersedes it. A Run whose Task moved to another Mission is not found unless that Task
   * is closed.
   */
  readonly failureStanding: (
    lease: ProgramLease,
    failure: {
      readonly runId: string
      readonly attempt?: number
      readonly failedAt: string
      readonly missionId: string
      readonly askedAs?: string
      readonly actedAs?: readonly string[]
    }
  ) => Effect.Effect<FailureStanding, Error>
}

/** When, in epoch ms, the Run last read Events on the Loop version before the one it was moved to; undefined when it never moved. */
export const readUntilBeforeMove = (
  tx: Transaction,
  run: { readonly id: string; readonly kitBundleDigest: string | null }
) =>
  Effect.gen(function* () {
    if (run.kitBundleDigest === null) return undefined

    const [moved] = yield* tx
      .select({ exitJson: runJournalActivities.exitJson })
      .from(runJournalActivities)
      .where(
        and(
          eq(runJournalActivities.runId, run.id),
          eq(runJournalActivities.name, `action/loop_moved:${run.kitBundleDigest}`)
        )
      )
      .limit(1)

    if (moved === undefined) return undefined

    const exit = Option.getOrUndefined(yield* Effect.option(decodeJournalExit(moved.exitJson)))
    const entry = exit !== undefined && Exit.isSuccess(exit) ? exit.value : undefined
    const readUntil = RuntimeType.isJsonObject(entry) ? entry.readUntil : undefined

    return RuntimeType.isString(readUntil) ? Date.parse(readUntil) : undefined
  })

/** The Run that took a failed Run's work on: a later attempt of it, or a later Run of its Loop on its Task or on its ChangeRequest. */
const workTakenOnBy = (
  tx: Transaction,
  failed: typeof runs.$inferSelect,
  {
    attempt,
    failedAt,
    readable
  }: { readonly attempt: number | undefined; readonly failedAt: string; readonly readable: SQL | undefined }
) =>
  Effect.gen(function* () {
    if (attempt !== undefined && failed.attempt > attempt && runTakingWorkOn.includes(failed.status)) return failed.id

    const named = RuntimeType.isJsonObject(failed.inputJson) ? failed.inputJson.changeRequestId : undefined
    const changeRequestId = RuntimeType.isString(named) ? named : yield* openChangeRequestOf(tx, failed)

    if (failed.taskId === null && changeRequestId === undefined) return undefined

    const reported = parseDate(failedAt)
    const failedOn = reported !== undefined && reported > failed.createdAt ? reported : failed.createdAt

    const [later] = yield* tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, failed.workspaceId),
          ne(runs.id, failed.id),
          isNull(runs.parentRunId),
          gt(runs.createdAt, failedOn),
          inArray(runs.status, runTakingWorkOn),
          or(
            failed.taskId === null ? undefined : and(eq(runs.taskId, failed.taskId), eq(runs.loopId, failed.loopId)),
            changeRequestId === undefined ? undefined : sql`${runs.inputJson}->>'changeRequestId' = ${changeRequestId}`
          ),
          readable
        )
      )
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(1)

    return later?.id
  })

/** Ends of a Release or Release Set Run that put a version out in place of an earlier failed one. */
const releasedStatuses = ['deployed', 'published', 'released']

const unsettledRun: readonly RunStatus[] = ['pending', 'running', 'blocked']

/**
 * The Run that took a failed Release's work on: itself, running or settled again after `failedAt`, or a later one of the
 * same scope in the same repository that is running, released, or published its tag before it failed. A Release with no
 * scope is told apart by the branch, prerelease and prefix it releases, a Release Set by its repositories, and a Release
 * that continues the failed one's tag, or the tag that one continued, takes it over whatever else its Input names. So
 * does the later Release its Deploy Targets run now, whose Run is left out when the reader may not see it.
 */
const releaseTakingOver = (
  tx: Transaction,
  failed: typeof runs.$inferSelect,
  failedAt: string,
  reader: TeamReaderValue
) =>
  Effect.gen(function* () {
    const reported = parseDate(failedAt)

    if (
      unsettledRun.includes(failed.status) ||
      (reported !== undefined && failed.completedAt !== null && failed.completedAt > reported)
    )
      return { byRunId: failed.id }

    const [scope] = yield* tx
      .select({ key: releaseScopeKey, missionId: releaseScopeMissionId, set: releaseSetKey, continued: continuedRunId })
      .from(runs)
      .where(eq(runs.id, failed.id))
      .limit(1)

    if (scope === undefined) return undefined

    const input = RuntimeType.isJsonObject(failed.inputJson) ? failed.inputJson : {}

    const sameField = (field: 'branch' | 'prerelease' | 'prefix') => {
      const value = input[field]

      return sql`${runs.inputJson} ->> ${field} is not distinct from ${RuntimeType.isString(value) ? value : null}::text`
    }

    const sameUnscoped =
      failed.loopId === releaseSetLoop
        ? eq(releaseSetKey, scope.set)
        : and(sameField('branch'), sameField('prerelease'), sameField('prefix'))

    const sameScope =
      scope.missionId === null
        ? and(isNull(releaseScopeMissionId), sameUnscoped)
        : and(eq(releaseScopeMissionId, scope.missionId), eq(releaseScopeKey, scope.key))

    const publishers = [failed.id, ...(scope.continued === null ? [] : [scope.continued])]

    const [later] = yield* tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, failed.workspaceId),
          ne(runs.id, failed.id),
          isNull(runs.parentRunId),
          gt(runs.createdAt, failed.createdAt),
          failed.loopId === releaseSetLoop
            ? eq(runs.loopId, releaseSetLoop)
            : or(eq(runs.role, 'release'), eq(runs.loopId, failed.loopId)),
          failed.repoBindingId === null ? isNull(runs.repoBindingId) : eq(runs.repoBindingId, failed.repoBindingId),
          or(inArray(continuedRunId, publishers), sameScope),
          or(
            inArray(runs.status, unsettledRun),
            and(eq(runs.status, 'completed'), inArray(sql`${runs.outputJson} ->> 'status'`, releasedStatuses)),
            exists(
              tx
                .select({ id: releases.id })
                .from(releases)
                .where(
                  and(
                    eq(releases.runId, runs.id),
                    eq(releases.workspaceId, failed.workspaceId),
                    readableTeam(releases.teamId, reader)
                  )
                )
            )
          ),
          readableRun(reader)
        )
      )
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(1)

    return later === undefined
      ? yield* releaseOvertaking(tx, failed, { continuedRunId: scope.continued, reader })
      : { byRunId: later.id }
  })

export const catchUpStore = ({ db }: StoreContext): CatchUpStore => ({
  missionCatchUp: (lease, { missionId }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)
        const reader = yield* readerOf(tx, run)

        const [mission] = reader.member
          ? yield* visibleMissions(tx, run.workspaceId, reader.person, eq(missions.id, missionId))
          : []

        if (mission === undefined) return yield* new ApplicationNotFoundError(`Mission ${missionId} not found`)

        const readable = readableRun({ person: reader.person })

        const latest = yield* tx
          .selectDistinctOn([runs.taskId])
          .from(runs)
          .innerJoin(tasks, eq(tasks.id, runs.taskId))
          .where(
            and(
              eq(tasks.missionId, missionId),
              eq(runs.workspaceId, run.workspaceId),
              isNull(runs.parentRunId),
              not(isReleaseRunRow),
              readable
            )
          )
          .orderBy(runs.taskId, desc(runs.createdAt), desc(runs.id))

        const failedRuns: CaughtUpFailure[] = []

        for (const { runs: failed } of latest) {
          if (failed.status !== 'failed') continue

          const record = yield* readRunFailure(tx, failed.id)
          const step = record === undefined ? { stepKind: 'none', errorClass: 'unknown' } : runFailureStep(record)
          const changeRequestId = yield* openChangeRequestOf(tx, failed)

          failedRuns.push({
            runId: failed.id,
            loop: failed.loopId,
            ...(failed.taskId === null ? undefined : { taskId: failed.taskId }),
            ...(failed.purpose === null ? undefined : { purpose: failed.purpose }),
            ...(changeRequestId === undefined ? undefined : { changeRequestId }),
            attempt: failed.attempt,
            ...step,
            ...(failed.retriedByRunId === null ? undefined : { retriedByRunId: failed.retriedByRunId }),
            ...(yield* runFailureCauseIn(tx, failed, step)),
            ...(yield* failedHostFactsIn(tx, failed, yield* runSubjectsIn(tx, failed))),
            occurredAt: (failed.completedAt ?? failed.updatedAt).toISOString()
          })
        }

        const open = yield* tx
          .select({
            runId: questions.runId,
            questionId: questions.id,
            humanOnly: questions.humanOnly,
            createdAt: questions.createdAt,
            loop: runs.loopId,
            name: questions.stepKey,
            pmTurn: questions.pmTurn
          })
          .from(questions)
          .innerJoin(runs, eq(runs.id, questions.runId))
          .innerJoin(tasks, eq(tasks.id, sql`coalesce(${questions.taskId}, ${runs.taskId})`))
          .where(
            and(
              eq(tasks.missionId, missionId),
              eq(questions.workspaceId, run.workspaceId),
              eq(questions.status, 'open'),
              readable
            )
          )
          .orderBy(asc(questions.createdAt), asc(questions.id))

        return {
          failedRuns,
          openQuestions: open.map(({ createdAt, pmTurn, ...question }) => ({
            ...question,
            occurredAt: createdAt.toISOString(),
            pmTurnOpen: pmTurn === 'open'
          }))
        }
      })
    ),
  failureStanding: (lease, { runId, attempt, failedAt, missionId, askedAs, actedAs = [] }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)
        const reader = yield* readerOf(tx, run)

        const [mission] = reader.member
          ? yield* visibleMissions(tx, run.workspaceId, reader.person, eq(missions.id, missionId))
          : []

        if (mission === undefined) return yield* new ApplicationNotFoundError(`Mission ${missionId} not found`)

        const readable = readableRun({ person: reader.person })

        const [failed] = yield* tx
          .select()
          .from(runs)
          .where(and(eq(runs.id, runId), eq(runs.workspaceId, run.workspaceId), readable))
          .limit(1)

        const release = failed !== undefined && isReleaseRun(failed)

        // A Release ships Tasks that are Done already, and each Mission it ships asks about it.
        const [task] =
          failed?.taskId == null || release
            ? []
            : yield* tx
                .select({ stateCategory: tasks.stateCategory, missionId: tasks.missionId })
                .from(tasks)
                .where(eq(tasks.id, failed.taskId))
                .limit(1)

        if (failed === undefined) return yield* new ApplicationNotFoundError(`Run ${runId} not found`)

        if (askedAs !== undefined) {
          const [asked] = yield* tx
            .select({ id: questions.id })
            .from(questions)
            .where(and(eq(questions.runId, run.id), eq(questions.stepKey, askedAs)))
            .limit(1)

          if (asked !== undefined) return { needed: true }
        }

        if (actedAs.length > 0) {
          const [acted] = yield* tx
            .select({ name: runJournalActivities.name })
            .from(runJournalActivities)
            .where(
              and(
                eq(runJournalActivities.runId, run.id),
                inArray(
                  runJournalActivities.name,
                  actedAs.map(step => `action/${step}`)
                )
              )
            )
            .limit(1)

          if (acted !== undefined) return { needed: true }
        }

        if (task?.stateCategory === 'completed') return { needed: false, why: 'task_done' } as const

        if (task !== undefined && canceledCategories.includes(task.stateCategory))
          return { needed: false, why: 'task_canceled' } as const

        if (task !== undefined && task.missionId !== missionId)
          return yield* new ApplicationNotFoundError(`Run ${runId} not found`)

        const takenBy = yield* release
          ? releaseTakingOver(tx, failed, failedAt, { person: reader.person })
          : Effect.map(workTakenOnBy(tx, failed, { attempt, failedAt, readable }), byRunId =>
              byRunId === undefined ? undefined : { byRunId }
            )

        const deployedBy = release ? yield* failedReleaseDeployedBy(tx, failed, { person: reader.person }) : undefined

        if (takenBy !== undefined)
          return {
            needed: false,
            why: 'superseded',
            ...takenBy,
            ...(deployedBy === undefined ? undefined : { deployedBy })
          } as const

        const readUntil = yield* readUntilBeforeMove(tx, run)

        if (readUntil !== undefined && Date.parse(failedAt) < readUntil)
          return { needed: false, why: 'before_version' } as const

        return { needed: true, ...(deployedBy === undefined ? undefined : { deployedBy }) }
      })
    )
})
