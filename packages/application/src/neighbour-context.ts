import { SimilarDefaultLimit, SimilarMaxLimit, type SimilarPageInfo } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { runs, signals, stepAttempts, tasks } from '@kitman/db'
import { readableRun, readableTeam, TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { teamReaderForSimilarActor } from './classification-examples'
import type { KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-run/agent-step-unit'
import type { QueryEmbeddingActor } from './query-embedding'
import type { SimilarServiceValue } from './similar'
import { taskSimilarIn } from './similar-task'

type Reader = KitmanDbValue | Transaction

export interface NeighbourContextInput {
  readonly stepAttemptId: string
  /** Optional `similar()` service override; defaults to `taskSimilarIn(db, input.cursorSecret)`. */
  readonly similar?: SimilarServiceValue | undefined
  /**
   * Optional cursor HMAC secret used when `input.similar` is omitted and `taskSimilarIn(db)` is constructed.
   * Callers paging across multiple requests should pass either a shared `similar` service or a stable `cursorSecret`.
   */
  readonly cursorSecret?: string | undefined
  /** Optional explicit actor for authorization and `similar()` calls (overrides Run trigger metadata). */
  readonly actor?: QueryEmbeddingActor | undefined
  /** Optional explicit `TeamReader` paired with `actor` (derived fail-closed from `actor` when omitted). */
  readonly teamReader?: TeamReaderValue | undefined
  /** Optional page size passed through to `similar()` (`1..SimilarMaxLimit`). */
  readonly limit?: number | undefined
  /** Optional continuation cursor returned by a previous `neighbourContext()` call's `pageInfo.nextCursor`. */
  readonly cursor?: string | undefined
  /** Optional Workspace defense-in-depth constraint; when set, the target attempt must belong to this Workspace. */
  readonly workspaceId?: string | undefined
}

export interface NeighbourContextAttempt {
  readonly stepAttemptId: string
  /**
   * Choice Record identifier for this attempt. Choice Records are stored 1:1 on `step_attempts.choice_record_json`
   * (there is no separate `choice_records` table or ID column), so this is `stepAttemptId` when present and `null`
   * otherwise.
   */
  readonly choiceRecordId: string | null
  /** Ids of unsuperseded attempt-subject Signals allowed by S3 Signal authorization under the caller's `ActorContext`. */
  readonly signalIds: readonly string[]
}

export interface NeighbourContextEntry {
  readonly taskId: string
  readonly rank: number
  readonly attempts: readonly NeighbourContextAttempt[]
}

export interface NeighbourContextResult {
  readonly neighbours: readonly NeighbourContextEntry[]
  readonly pageInfo: SimilarPageInfo
}

const SettledAttemptStatuses = ['completed', 'failed'] as const

const attemptTaskIdSql = sql<string | null>`coalesce(${stepAttempts.taskId}, ${runs.taskId})`

const agentNameSql = sql<
  string | null
>`coalesce(${stepAttempts.launchJson}->>'agentId', ${stepAttempts.executionJson}->'agent'->>'id', ${stepAttempts.choiceRecordJson}->'agent'->>'id')`

const requesterOfTrigger = (
  trigger: { readonly metadata?: RuntimeType.JsonValue } | null | undefined
): string | null => {
  const metadata = trigger?.metadata

  if (!RuntimeType.isJsonObject(metadata)) return null
  const requestedBy = metadata.requestedByUserId

  return RuntimeType.isString(requestedBy) && requestedBy.length > 0 ? requestedBy : null
}

const actorForTeamReader = (runId: string, reader: TeamReaderValue): QueryEmbeddingActor => {
  if (reader.person !== undefined) {
    return {
      actorType: 'delegated_agent',
      actorId: `run:${runId}`,
      delegatedByUserId: reader.person
    }
  }

  if (reader.runner !== undefined) {
    return {
      actorType: 'agent',
      actorId: reader.runner
    }
  }

  return {
    actorType: 'agent',
    actorId: `run:${runId}`
  }
}

const emptyResult = (limit: number): NeighbourContextResult => ({
  neighbours: [],
  pageInfo: { limit, hasNextPage: false }
})

interface TargetAttemptRow {
  readonly id: string
  readonly runId: string
  readonly workspaceId: string
  readonly taskId: string | null
  readonly stepKey: string
  readonly agentName: string | null
  readonly triggerJson: { readonly metadata?: RuntimeType.JsonValue } | null
}

const readTargetAttempt = (
  db: Reader,
  input: {
    readonly stepAttemptId: string
    readonly workspaceId?: string | undefined
    readonly reader?: TeamReaderValue | undefined
  }
): Effect.Effect<TargetAttemptRow | undefined, Error> =>
  db
    .select({
      id: stepAttempts.id,
      runId: stepAttempts.runId,
      workspaceId: stepAttempts.workspaceId,
      taskId: attemptTaskIdSql,
      stepKey: stepAttempts.stepKey,
      agentName: agentNameSql,
      triggerJson: runs.triggerJson
    })
    .from(stepAttempts)
    .innerJoin(runs, eq(runs.id, stepAttempts.runId))
    .where(
      and(
        eq(stepAttempts.id, input.stepAttemptId),
        eq(stepAttempts.workspaceId, runs.workspaceId),
        input.workspaceId === undefined ? undefined : eq(stepAttempts.workspaceId, input.workspaceId),
        input.reader === undefined ? undefined : readableRun(input.reader)
      )
    )
    .limit(1)
    .pipe(Effect.map(([row]) => row))

/**
 * Returns, for a StepAttempt about to choose a Profile, the readable settled attempts (`completed` or `failed`)
 * of the same Agent role `(agentName, stepKey)` on the Tasks `similar()` ranks nearest within the attempt's Task's Team.
 *
 * - Runs under the caller's explicit `actor`/`teamReader` or live `TeamReader`, else derives fail-closed from the Run's
 *   `triggerJson.metadata.requestedByUserId` (autonomous Runs without a requester read only Workspace-visible data).
 * - Filters every neighbour Task, neighbour attempt (`readableRun`), and attempt Signal (`readableTeam` + unsuperseded
 *   active head, matching S3 `querySignals` authorization).
 * - Returns only `{ taskId, rank, attempts: [{ stepAttemptId, choiceRecordId, signalIds }] }` and `pageInfo`;
 *   never exposes similarity scores, distances, or Choice Record contents.
 */
export const neighbourContext = (
  db: Reader,
  input: NeighbourContextInput
): Effect.Effect<NeighbourContextResult, Error> =>
  Effect.gen(function* () {
    const limit = input.limit ?? SimilarDefaultLimit

    if (!Number.isSafeInteger(limit) || limit < 1 || limit > SimilarMaxLimit) {
      return yield* new ApplicationError(
        'invalid_similar_input',
        `Similar limit must be between 1 and ${SimilarMaxLimit}.`
      )
    }

    if (input.stepAttemptId.trim().length === 0) {
      return yield* new ApplicationNotFoundError('StepAttempt not found')
    }

    const contextReader = yield* TeamReader
    let explicitTeamReader: TeamReaderValue | undefined
    let explicitActor: QueryEmbeddingActor | undefined

    if (input.actor !== undefined) {
      const derivedReader = input.teamReader ?? teamReaderForSimilarActor(input.actor)

      if (derivedReader === undefined) {
        return yield* new ApplicationError('invalid_actor', 'Actor could not be resolved for neighbourContext.')
      }

      explicitActor = input.actor
      explicitTeamReader = derivedReader
    } else if (input.teamReader !== undefined) {
      explicitTeamReader = input.teamReader
    } else if (contextReader !== undefined) {
      explicitTeamReader = contextReader
    }

    const target = yield* readTargetAttempt(db, {
      stepAttemptId: input.stepAttemptId,
      workspaceId: input.workspaceId,
      reader: explicitTeamReader
    })

    if (target === undefined) {
      return yield* new ApplicationNotFoundError('StepAttempt not found')
    }

    let teamReader: TeamReaderValue
    let actor: QueryEmbeddingActor

    if (explicitTeamReader !== undefined) {
      teamReader = explicitTeamReader
      actor = explicitActor ?? actorForTeamReader(target.runId, explicitTeamReader)
    } else {
      const requestedBy = requesterOfTrigger(target.triggerJson)

      if (requestedBy !== null) {
        teamReader = { person: requestedBy }
        actor = {
          actorType: 'delegated_agent',
          actorId: `run:${target.runId}`,
          delegatedByUserId: requestedBy
        }
      } else {
        teamReader = { person: undefined }
        actor = {
          actorType: 'agent',
          actorId: `run:${target.runId}`
        }
      }

      const authorizedTarget = yield* readTargetAttempt(db, {
        stepAttemptId: target.id,
        workspaceId: target.workspaceId,
        reader: teamReader
      })

      if (authorizedTarget === undefined) {
        return yield* new ApplicationNotFoundError('StepAttempt not found')
      }
    }

    const targetAgentName = target.agentName?.trim()

    if (target.taskId === null || targetAgentName === undefined || targetAgentName.length === 0) {
      return emptyResult(limit)
    }

    const [targetTask] = yield* db
      .select({ id: tasks.id, teamId: tasks.teamId })
      .from(tasks)
      .where(
        and(
          eq(tasks.id, target.taskId),
          eq(tasks.workspaceId, target.workspaceId),
          readableTeam(tasks.teamId, teamReader)
        )
      )
      .limit(1)

    if (targetTask === undefined) {
      return emptyResult(limit)
    }

    const similarService = input.similar ?? taskSimilarIn(db, input.cursorSecret)

    const findInput = {
      workspaceId: target.workspaceId,
      actor,
      scope: { teamId: targetTask.teamId },
      to: { kind: 'task' as const, id: targetTask.id },
      kinds: ['task' as const],
      limit,
      ...(input.cursor === undefined ? undefined : { cursor: input.cursor })
    }

    const similarPage = yield* (
      similarService.findIn !== undefined ? similarService.findIn(db, findInput) : similarService.find(findInput)
    ).pipe(
      Effect.provideService(TeamReader, teamReader),
      Effect.catchIf(
        error => error instanceof ApplicationError && error.code === 'not_found',
        () => Effect.undefined
      )
    )

    if (similarPage === undefined) {
      return emptyResult(limit)
    }

    const pageInfo: SimilarPageInfo = similarPage.pageInfo.hasNextPage
      ? {
          limit: similarPage.pageInfo.limit,
          hasNextPage: true,
          nextCursor: similarPage.pageInfo.nextCursor
        }
      : {
          limit: similarPage.pageInfo.limit,
          hasNextPage: false
        }

    const seenTasks = new Set<string>()
    const neighbourItems: { readonly taskId: string; readonly rank: number }[] = []

    for (const item of similarPage.items) {
      if (item.kind !== 'task' || item.id === targetTask.id || seenTasks.has(item.id)) continue
      seenTasks.add(item.id)
      neighbourItems.push({ taskId: item.id, rank: item.rank })
    }

    if (neighbourItems.length === 0) {
      return { neighbours: [], pageInfo }
    }

    const neighbourTaskIds = neighbourItems.map(item => item.taskId)

    const attemptRows = yield* db
      .select({
        id: stepAttempts.id,
        taskId: attemptTaskIdSql,
        hasChoiceRecord: sql<boolean>`(${stepAttempts.choiceRecordJson} IS NOT NULL AND jsonb_typeof(${stepAttempts.choiceRecordJson}) = 'object')`
      })
      .from(stepAttempts)
      .innerJoin(runs, eq(runs.id, stepAttempts.runId))
      .where(
        and(
          eq(stepAttempts.workspaceId, target.workspaceId),
          eq(runs.workspaceId, target.workspaceId),
          inArray(attemptTaskIdSql, neighbourTaskIds),
          inArray(stepAttempts.status, [...SettledAttemptStatuses]),
          eq(stepAttempts.stepKey, target.stepKey),
          sql`${agentNameSql} = ${targetAgentName}`,
          readableRun(teamReader)
        )
      )
      .orderBy(asc(stepAttempts.createdAt), asc(stepAttempts.attempt), asc(stepAttempts.id))

    const attemptIds = attemptRows.map(row => row.id)
    const signalIdsByAttempt = new Map<string, string[]>()

    if (attemptIds.length > 0) {
      const signalRows = yield* db
        .select({
          id: signals.id,
          subjectId: signals.subjectId
        })
        .from(signals)
        .where(
          and(
            eq(signals.workspaceId, target.workspaceId),
            eq(signals.subjectKind, 'attempt'),
            inArray(signals.subjectId, attemptIds),
            readableTeam(signals.teamId, teamReader),
            sql`NOT EXISTS (SELECT 1 FROM ${signals} AS newer WHERE newer.supersedes = ${signals.id})`
          )
        )
        .orderBy(asc(signals.at), asc(signals.id))

      for (const signalRow of signalRows) {
        const list = signalIdsByAttempt.get(signalRow.subjectId)

        if (list === undefined) signalIdsByAttempt.set(signalRow.subjectId, [signalRow.id])
        else list.push(signalRow.id)
      }
    }

    const attemptsByTask = new Map<string, NeighbourContextAttempt[]>()

    for (const row of attemptRows) {
      if (row.taskId === null) continue

      const entry: NeighbourContextAttempt = {
        stepAttemptId: row.id,
        choiceRecordId: row.hasChoiceRecord ? row.id : null,
        signalIds: signalIdsByAttempt.get(row.id) ?? []
      }

      const list = attemptsByTask.get(row.taskId)

      if (list === undefined) attemptsByTask.set(row.taskId, [entry])
      else list.push(entry)
    }

    const neighbours: NeighbourContextEntry[] = neighbourItems.map(item => ({
      taskId: item.taskId,
      rank: item.rank,
      attempts: attemptsByTask.get(item.taskId) ?? []
    }))

    return { neighbours, pageInfo }
  })
