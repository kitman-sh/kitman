import {
  createId,
  RelationSuggestionDefaultLimit,
  RelationSuggestionMaxLimit,
  type RelationSuggestionAcceptKind,
  type RelationSuggestionAcceptResult,
  type RelationSuggestionItem,
  type RelationSuggestionList,
  type RelationSuggestionRecord,
  type RelationSuggestionSource,
  type RelationSuggestionVerdict,
  type SimilarMatchedBy
} from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { relationSuggestions, similarImpressions, taskRelations, taskTeams, teams, workflowStates } from '@kitman/db'
import { recordOrSupersedeSignalIn } from '@kitman/db/signals'
import type { TaskCommands, TaskQueries, TaskRepository } from '@kitman/tasks/application'
import { TaskId, type Actor, type TaskChangeCause } from '@kitman/tasks/domain'
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import type { PgClient } from '@effect/sql-pg'
import type { KitmanDbValue } from './db'
import type { Transaction } from './program-journal'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { QueryEmbeddingActor } from './query-embedding'
import type { SimilarServiceValue } from './similar'

export type RelationSuggestionActor =
  | {
      readonly actorType: 'human'
      readonly actorId: string
      readonly userId: string
    }
  | {
      readonly actorType: 'delegated_agent'
      readonly actorId: string
      readonly delegatedByUserId: string
      readonly inStep?: boolean | undefined
    }
  | {
      readonly actorType: 'agent'
      readonly actorId: string
      readonly inStep?: boolean | undefined
    }

/** An autonomous Step actor (either an un-delegated agent or a delegated agent acting inside a Step) cannot accept or dismiss suggestions. */
export const isAutonomousStepActor = (actor: RelationSuggestionActor): boolean =>
  actor.actorType === 'agent' || (actor.actorType === 'delegated_agent' && actor.inStep === true)

const decidedByOf = (actor: Exclude<RelationSuggestionActor, { readonly actorType: 'agent' }>): string =>
  actor.actorType === 'human' ? actor.userId : actor.delegatedByUserId

const toTaskActor = (actor: Exclude<RelationSuggestionActor, { readonly actorType: 'agent' }>): Actor =>
  actor.actorType === 'human'
    ? { type: 'human', id: actor.userId }
    : { type: 'agent', id: actor.actorId, onBehalfOf: actor.delegatedByUserId }

const toTaskCause = (actor: Exclude<RelationSuggestionActor, { readonly actorType: 'agent' }>): TaskChangeCause =>
  actor.actorType === 'human'
    ? { kind: 'person', userId: actor.userId }
    : { kind: 'person', userId: actor.delegatedByUserId }

const toQueryEmbeddingActor = (actor: RelationSuggestionActor): QueryEmbeddingActor => {
  switch (actor.actorType) {
    case 'human':
      return { actorType: 'human', actorId: actor.actorId }
    case 'delegated_agent':
      return { actorType: 'delegated_agent', actorId: actor.actorId, delegatedByUserId: actor.delegatedByUserId }
    case 'agent':
      return { actorType: 'agent', actorId: actor.actorId }
  }
}

type SuggestionRow = typeof relationSuggestions.$inferSelect

const toRecord = (row: SuggestionRow): RelationSuggestionRecord => ({
  id: row.id,
  workspaceId: row.workspaceId,
  taskId: row.taskId,
  candidateTaskId: row.candidateTaskId,
  source: row.source,
  runId: row.runId,
  step: row.step,
  verdict: row.verdict,
  reason: row.reason,
  state: row.state,
  decidedBy: row.decidedBy,
  decidedAt: row.decidedAt === null ? null : row.decidedAt.toISOString(),
  impressionId: row.impressionId,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString()
})

const verdictOrder = (verdict: RelationSuggestionVerdict | null): number => {
  switch (verdict) {
    case 'duplicate_of':
      return 0
    case 'related':
      return 1
    case null:
      return 2
    case 'distinct':
      return 3
  }
}

const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

export interface UpsertRelationSuggestionInput {
  readonly workspaceId: string
  readonly taskId: string
  readonly candidateTaskId: string
  readonly source: RelationSuggestionSource
  readonly runId?: string | null | undefined
  readonly step?: string | null | undefined
  readonly verdict?: RelationSuggestionVerdict | null | undefined
  readonly reason?: string | null | undefined
}

export interface ListRelationSuggestionsInput {
  readonly workspaceId: string
  readonly taskRef: string
  readonly actor: RelationSuggestionActor
  readonly limit?: number | undefined
}

export interface AcceptRelationSuggestionInput {
  readonly workspaceId: string
  readonly taskRef: string
  readonly candidateRef: string
  readonly kind: RelationSuggestionAcceptKind
  readonly actor: RelationSuggestionActor
  readonly impressionId?: string | undefined
}

export interface DismissRelationSuggestionInput {
  readonly workspaceId: string
  readonly taskRef: string
  readonly candidateRef: string
  readonly actor: RelationSuggestionActor
  readonly impressionId?: string | undefined
}

export interface RelationSuggestionsServiceValue {
  /**
   * Upserts a suggestion for `(taskId, candidateTaskId)`.
   * Updates `source`, `run_id`, `step`, `verdict`, `reason` ONLY while the row is `open`.
   * An `accepted` or `dismissed` row keeps its state and fields and is never reopened.
   */
  readonly upsert: (input: UpsertRelationSuggestionInput) => Effect.Effect<RelationSuggestionRecord, Error>
  /**
   * Lists `"Possibly the same work"` candidates combining `similar(to: Task, kinds: ['task'])`
   * and `open` judge rows (excluding `accepted`/`dismissed`).
   * Re-reads BOTH Tasks under the caller's live `TeamReader` and drops any unreadable candidate.
   */
  readonly list: (input: ListRelationSuggestionsInput) => Effect.Effect<RelationSuggestionList, Error>
  /**
   * Accepts a suggestion by calling `TaskCommands.addRelation` (`duplicate` or `related`) without
   * changing either Task's state, and marking the suggestion `accepted` with `decided_by`/`decided_at`.
   */
  readonly accept: (input: AcceptRelationSuggestionInput) => Effect.Effect<RelationSuggestionAcceptResult, Error>
  /**
   * Marks a suggestion `dismissed` with `decided_by`/`decided_at`.
   */
  readonly dismiss: (input: DismissRelationSuggestionInput) => Effect.Effect<RelationSuggestionRecord, Error>
}

export class RelationSuggestionsService extends Context.Service<
  RelationSuggestionsService,
  RelationSuggestionsServiceValue
>()('RelationSuggestionsService') {}

export interface MakeRelationSuggestionsServiceOptions {
  readonly db: KitmanDbValue
  readonly sql: PgClient.PgClient
  readonly similar: SimilarServiceValue
  readonly taskRepository: TaskRepository['Service']
  readonly taskQueries: TaskQueries['Service']
  readonly taskCommands: TaskCommands['Service']
}

const readSuggestionRowIn = (
  db: KitmanDbValue | Transaction,
  workspaceId: string,
  taskId: string,
  candidateTaskId: string
) =>
  db
    .select()
    .from(relationSuggestions)
    .where(
      and(
        eq(relationSuggestions.workspaceId, workspaceId),
        eq(relationSuggestions.taskId, taskId),
        eq(relationSuggestions.candidateTaskId, candidateTaskId)
      )
    )
    .limit(1)
    .pipe(Effect.map(([row]) => row))

/**
 * Upserts a suggestion for `(taskId, candidateTaskId)` on `db` or a transaction.
 * Updates `source`, `run_id`, `step`, `verdict`, `reason` ONLY while the row is `open`.
 * An `accepted` or `dismissed` row keeps its state and fields and is never reopened.
 */
export const upsertRelationSuggestionIn = (
  db: KitmanDbValue | Transaction,
  input: UpsertRelationSuggestionInput
): Effect.Effect<RelationSuggestionRecord, Error> =>
  Effect.gen(function* () {
    if (input.taskId === input.candidateTaskId) {
      return yield* new ApplicationError(
        'invalid_relation_suggestion',
        'A Task cannot be suggested as a duplicate of itself.'
      )
    }

    const now = toDate(wallClockMillis())
    const id = createId()
    const runId = input.runId ?? null
    const step = input.step ?? null
    const verdict = input.verdict ?? null
    const reason = input.reason ?? null

    yield* db.execute(sql`
      INSERT INTO ${relationSuggestions} (
        id,
        workspace_id,
        task_id,
        candidate_task_id,
        source,
        run_id,
        step,
        verdict,
        reason,
        state,
        created_at,
        updated_at
      ) VALUES (
        ${id},
        ${input.workspaceId},
        ${input.taskId},
        ${input.candidateTaskId},
        ${input.source},
        ${runId},
        ${step},
        ${verdict},
        ${reason},
        'open',
        ${now},
        ${now}
      )
      ON CONFLICT (task_id, candidate_task_id) DO UPDATE SET
        source = EXCLUDED.source,
        run_id = EXCLUDED.run_id,
        step = EXCLUDED.step,
        verdict = EXCLUDED.verdict,
        reason = EXCLUDED.reason,
        updated_at = EXCLUDED.updated_at
      WHERE ${relationSuggestions.state} = 'open'
    `)

    const stored = yield* readSuggestionRowIn(db, input.workspaceId, input.taskId, input.candidateTaskId)

    if (stored === undefined) {
      return yield* new ApplicationError(
        'invalid_relation_suggestion',
        'Could not save relation suggestion for these Tasks.'
      )
    }

    return toRecord(stored)
  })

export const makeRelationSuggestionsService = (
  options: MakeRelationSuggestionsServiceOptions
): RelationSuggestionsServiceValue => {
  const { db, sql: pg, similar, taskRepository, taskQueries, taskCommands } = options

  const resolveTaskId = (workspaceId: string, ref: string) =>
    taskQueries
      .resolve({ workspaceId, ref })
      .pipe(Effect.catchTag('TaskNotFound', () => Effect.succeed(TaskId.make(ref))))

  const readTaskOrNotFound = (workspaceId: string, taskId: TaskId) =>
    taskRepository
      .find(taskId)
      .pipe(
        Effect.flatMap(found =>
          Option.isSome(found) && found.value.workspaceId === workspaceId
            ? Effect.succeed(found.value)
            : Effect.fail(new ApplicationNotFoundError('Not found'))
        )
      )

  const readSuggestionRow = (workspaceId: string, taskId: string, candidateTaskId: string) =>
    readSuggestionRowIn(db, workspaceId, taskId, candidateTaskId)

  const requireHumanOrDelegated = (
    actor: RelationSuggestionActor,
    action: 'accept' | 'dismiss'
  ): Effect.Effect<Exclude<RelationSuggestionActor, { readonly actorType: 'agent' }>, ApplicationError> => {
    if (isAutonomousStepActor(actor) || actor.actorType === 'agent') {
      return Effect.fail(
        new ApplicationError(
          'forbidden',
          `An autonomous Step cannot ${action} a relation suggestion; a person or their delegated agent must decide.`
        )
      )
    }

    return Effect.succeed(actor)
  }

  const readImpressionById = (
    workspaceId: string,
    impressionId: string | null | undefined,
    options?: { readonly lock?: boolean }
  ) => {
    if (impressionId == null) return Effect.undefined

    const query = db
      .select({
        id: similarImpressions.id,
        callSite: similarImpressions.callSite,
        unitKind: similarImpressions.unitKind,
        unitId: similarImpressions.unitId,
        experimentId: similarImpressions.experimentId,
        arm: similarImpressions.arm,
        assignedMode: similarImpressions.assignedMode,
        mode: similarImpressions.mode,
        lexicalReason: similarImpressions.lexicalReason
      })
      .from(similarImpressions)
      .where(and(eq(similarImpressions.id, impressionId), eq(similarImpressions.workspaceId, workspaceId)))

    return (options?.lock === true ? query.for('share') : query).limit(1).pipe(Effect.map(([row]) => row))
  }

  type ImpressionAttributionRow = NonNullable<Effect.Success<ReturnType<typeof readImpressionById>>>

  const impressionMatchesTaskSuggestions = (impression: ImpressionAttributionRow, taskId: string): boolean =>
    impression.callSite === 'task_suggestions' && impression.unitKind === 'task' && impression.unitId === taskId

  const verifyImpressionForTask = (
    workspaceId: string,
    taskId: string,
    impressionId: string | undefined
  ): Effect.Effect<ImpressionAttributionRow | undefined, Error> =>
    Effect.gen(function* () {
      if (impressionId === undefined) return undefined

      const row = yield* readImpressionById(workspaceId, impressionId, { lock: true })

      if (row === undefined) return yield* new ApplicationNotFoundError('Impression not found')

      if (!impressionMatchesTaskSuggestions(row, taskId)) {
        return yield* new ApplicationError(
          'invalid_relation_suggestion',
          'The supplied impressionId does not match task_suggestions for this Task.'
        )
      }

      return row
    })

  const emitSuggestionDecisionSignal = (input: {
    readonly workspaceId: string
    readonly teamId: string
    readonly taskId: string
    readonly candidateTaskId: string
    readonly decision: 'accepted' | 'dismissed'
    readonly at: Date
    readonly impression: ImpressionAttributionRow | undefined
  }) => {
    const matched =
      input.impression !== undefined && impressionMatchesTaskSuggestions(input.impression, input.taskId)
        ? input.impression
        : undefined

    return recordOrSupersedeSignalIn(db, {
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      subjectKind: 'task',
      subjectId: input.taskId,
      name: 'similar.suggestion_decision',
      value: { kind: 'enum', value: input.decision },
      at: input.at,
      source: input.decision === 'accepted' ? 'relation_suggestion.accept' : 'relation_suggestion.dismiss',
      key: input.candidateTaskId,
      attributionJson: {
        kind: 'similar',
        callSite: matched?.callSite ?? 'task_suggestions',
        ...(matched === undefined ? undefined : { impressionId: matched.id }),
        unitKind: matched?.unitKind ?? 'task',
        unitId: matched?.unitId ?? input.taskId,
        ...(matched?.experimentId == null ? undefined : { experimentId: matched.experimentId }),
        ...(matched?.arm == null ? undefined : { arm: matched.arm }),
        ...(matched?.assignedMode == null ? undefined : { assignedMode: matched.assignedMode }),
        ...(matched === undefined ? undefined : { servedMode: matched.mode }),
        ...(matched?.lexicalReason == null ? undefined : { lexicalReason: matched.lexicalReason })
      }
    })
  }

  const dismissExisting = (
    existing: SuggestionRow,
    decider: Exclude<RelationSuggestionActor, { readonly actorType: 'agent' }>,
    teamId: string,
    impression: ImpressionAttributionRow | undefined,
    impressionId?: string
  ): Effect.Effect<RelationSuggestionRecord, Error> =>
    Effect.gen(function* () {
      if (existing.state === 'dismissed') return toRecord(existing)

      if (existing.state === 'accepted') {
        return yield* new ApplicationError(
          'relation_suggestion_already_decided',
          'An accepted suggestion cannot be dismissed.'
        )
      }

      const now = toDate(wallClockMillis())

      const [updated] = yield* db
        .update(relationSuggestions)
        .set({
          state: 'dismissed',
          decidedBy: decidedByOf(decider),
          decidedAt: now,
          impressionId: impressionId ?? existing.impressionId,
          updatedAt: now
        })
        .where(and(eq(relationSuggestions.id, existing.id), eq(relationSuggestions.state, 'open')))
        .returning()

      if (updated === undefined) {
        return yield* new ApplicationError(
          'relation_suggestion_already_decided',
          'This suggestion was already decided.'
        )
      }

      const effectiveImpression = impression ?? (yield* readImpressionById(updated.workspaceId, updated.impressionId))

      yield* emitSuggestionDecisionSignal({
        workspaceId: updated.workspaceId,
        teamId,
        taskId: updated.taskId,
        candidateTaskId: updated.candidateTaskId,
        decision: 'dismissed',
        at: now,
        impression: effectiveImpression
      })

      return toRecord(updated)
    })

  return RelationSuggestionsService.of({
    upsert: input => upsertRelationSuggestionIn(db, input),

    list: input =>
      Effect.gen(function* () {
        const limit = input.limit ?? RelationSuggestionDefaultLimit

        if (!Number.isSafeInteger(limit) || limit < 1 || limit > RelationSuggestionMaxLimit) {
          return yield* new ApplicationError(
            'invalid_relation_suggestion',
            `Limit must be between 1 and ${RelationSuggestionMaxLimit}.`
          )
        }

        const taskId = yield* resolveTaskId(input.workspaceId, input.taskRef)
        const task = yield* readTaskOrNotFound(input.workspaceId, taskId)

        const [storedRows, existingRelationRows] = yield* Effect.all(
          [
            db
              .select()
              .from(relationSuggestions)
              .where(
                and(eq(relationSuggestions.workspaceId, input.workspaceId), eq(relationSuggestions.taskId, task.id))
              ),
            db
              .select({
                taskId: taskRelations.taskId,
                relatedTaskId: taskRelations.relatedTaskId
              })
              .from(taskRelations)
              .where(
                and(
                  eq(taskRelations.workspaceId, input.workspaceId),
                  inArray(taskRelations.kind, ['duplicate', 'related']),
                  or(eq(taskRelations.taskId, task.id), eq(taskRelations.relatedTaskId, task.id))
                )
              )
          ],
          { concurrency: 'unbounded' }
        )

        const excludedIds = new Set<string>()
        const openByCandidate = new Map<string, SuggestionRow>()

        for (const row of storedRows) {
          if (row.state === 'accepted' || row.state === 'dismissed') excludedIds.add(row.candidateTaskId)
          else openByCandidate.set(row.candidateTaskId, row)
        }

        for (const rel of existingRelationRows) {
          excludedIds.add(rel.taskId === task.id ? rel.relatedTaskId : rel.taskId)
        }

        const similarResult = yield* similar.find({
          workspaceId: input.workspaceId,
          actor: toQueryEmbeddingActor(input.actor),
          scope: 'workspace',
          to: { kind: 'task', id: task.id },
          kinds: ['task'],
          limit,
          callSite: 'task_suggestions',
          unit: { kind: 'task', id: task.id }
        })

        const impressionField =
          similarResult.impressionId === undefined ? undefined : { impressionId: similarResult.impressionId }

        // Re-read the seed Task under the viewer's TeamReader before returning candidates.
        yield* readTaskOrNotFound(input.workspaceId, task.id)

        interface CandidateDraft {
          readonly candidateTaskId: string
          readonly source: RelationSuggestionSource
          readonly runId: string | null
          readonly step: string | null
          readonly verdict: RelationSuggestionVerdict | null
          readonly reason: string | null
          readonly matchedBy?: SimilarMatchedBy | undefined
          readonly rank?: number | undefined
        }

        const drafts = new Map<string, CandidateDraft>()

        for (const [candidateTaskId, row] of openByCandidate) {
          if (candidateTaskId === task.id || excludedIds.has(candidateTaskId)) continue

          drafts.set(candidateTaskId, {
            candidateTaskId,
            source: row.source,
            runId: row.runId,
            step: row.step,
            verdict: row.verdict,
            reason: row.reason
          })
        }

        for (const item of similarResult.items) {
          if (item.kind !== 'task' || item.id === task.id || excludedIds.has(item.id)) continue

          const existing = drafts.get(item.id)

          if (existing !== undefined) {
            drafts.set(item.id, {
              ...existing,
              matchedBy: item.matchedBy,
              rank: item.rank
            })
          } else {
            drafts.set(item.id, {
              candidateTaskId: item.id,
              source: 'similar',
              runId: null,
              step: null,
              verdict: null,
              reason: null,
              matchedBy: item.matchedBy,
              rank: item.rank
            })
          }
        }

        const candidateIds = [...drafts.keys()].map(id => TaskId.make(id))

        if (candidateIds.length === 0) {
          return similarResult.mode === 'hybrid'
            ? { items: [], mode: 'hybrid', ...impressionField }
            : { items: [], mode: 'lexical_only', lexicalReason: similarResult.lexicalReason, ...impressionField }
        }

        // Re-read every candidate Task under the viewer's live TeamReader; unreadable ones are omitted.
        const visibleTasks = yield* taskRepository.findAll(candidateIds)

        const visibleById = new Map(
          visibleTasks
            .filter(candidate => candidate.workspaceId === input.workspaceId && candidate.id !== task.id)
            .map(candidate => [String(candidate.id), candidate])
        )

        if (visibleById.size === 0) {
          return similarResult.mode === 'hybrid'
            ? { items: [], mode: 'hybrid', ...impressionField }
            : { items: [], mode: 'lexical_only', lexicalReason: similarResult.lexicalReason, ...impressionField }
        }

        const visibleTeamIds = [...new Set([...visibleById.values()].map(candidate => candidate.teamId))]
        const visibleStateIds = [...new Set([...visibleById.values()].map(candidate => candidate.stateId))]

        const [teamRows, stateRows] = yield* Effect.all(
          [
            db
              .select({
                id: teams.id,
                name: teams.name,
                key: taskTeams.key
              })
              .from(teams)
              .innerJoin(taskTeams, eq(taskTeams.teamId, teams.id))
              .where(and(eq(taskTeams.workspaceId, input.workspaceId), inArray(teams.id, visibleTeamIds))),
            db
              .select({ id: workflowStates.id, name: workflowStates.name })
              .from(workflowStates)
              .where(inArray(workflowStates.id, visibleStateIds))
          ],
          { concurrency: 'unbounded' }
        )

        const teamById = new Map(teamRows.map(row => [row.id, row]))
        const stateNameById = new Map(stateRows.map(row => [row.id, row.name]))

        const items: RelationSuggestionItem[] = []

        for (const draft of drafts.values()) {
          const candidateTask = visibleById.get(draft.candidateTaskId)

          if (candidateTask === undefined) continue

          const team = teamById.get(candidateTask.teamId)

          if (team === undefined) continue

          items.push({
            candidateTaskId: candidateTask.id,
            candidate: {
              id: candidateTask.id,
              key: candidateTask.key,
              title: candidateTask.title,
              team: { id: team.id, key: team.key, name: team.name },
              stateCategory: candidateTask.stateCategory,
              stateName: stateNameById.get(candidateTask.stateId) ?? candidateTask.stateCategory,
              link: `/work/tasks/${encodeURIComponent(candidateTask.key)}`
            },
            source: draft.source,
            runId: draft.runId,
            step: draft.step,
            verdict: draft.verdict,
            reason: draft.reason,
            state: 'open',
            ...(draft.matchedBy === undefined ? undefined : { matchedBy: draft.matchedBy }),
            ...(draft.rank === undefined ? undefined : { rank: draft.rank })
          })
        }

        items.sort((left, right) => {
          const vDiff = verdictOrder(left.verdict) - verdictOrder(right.verdict)

          if (vDiff !== 0) return vDiff

          const lRank = left.rank ?? Number.MAX_SAFE_INTEGER
          const rRank = right.rank ?? Number.MAX_SAFE_INTEGER

          if (lRank !== rRank) return lRank - rRank

          const keyDiff = compareText(left.candidate.key, right.candidate.key)

          if (keyDiff !== 0) return keyDiff

          return compareText(left.candidateTaskId, right.candidateTaskId)
        })

        const cappedItems = items.slice(0, limit)

        return similarResult.mode === 'hybrid'
          ? { items: cappedItems, mode: 'hybrid', ...impressionField }
          : { items: cappedItems, mode: 'lexical_only', lexicalReason: similarResult.lexicalReason, ...impressionField }
      }),

    accept: input =>
      Effect.gen(function* () {
        const decider = yield* requireHumanOrDelegated(input.actor, 'accept')

        const [taskId, candidateTaskId] = yield* Effect.all(
          [resolveTaskId(input.workspaceId, input.taskRef), resolveTaskId(input.workspaceId, input.candidateRef)],
          { concurrency: 'unbounded' }
        )

        if (taskId === candidateTaskId) {
          return yield* new ApplicationError('invalid_relation_suggestion', 'A Task cannot be related to itself.')
        }

        // Re-read BOTH Tasks under the actor's live TeamReader; refuse as not-found if either is unreadable.
        const task = yield* readTaskOrNotFound(input.workspaceId, taskId)
        const candidate = yield* readTaskOrNotFound(input.workspaceId, candidateTaskId)

        return yield* pg.withTransaction(
          Effect.gen(function* () {
            const verifiedImpression = yield* verifyImpressionForTask(input.workspaceId, task.id, input.impressionId)

            const existing = yield* readSuggestionRow(input.workspaceId, task.id, candidate.id)

            if (existing !== undefined && existing.state !== 'open') {
              return yield* new ApplicationError(
                'relation_suggestion_already_decided',
                `This suggestion is already ${existing.state}.`
              )
            }

            // Use addRelation (NEVER markDuplicate) so neither Task's state changes.
            const relation = yield* taskCommands.addRelation({
              workspaceId: input.workspaceId,
              taskId: task.id,
              relatedTaskId: candidate.id,
              kind: input.kind,
              actor: toTaskActor(decider),
              cause: toTaskCause(decider)
            })

            const now = toDate(wallClockMillis())
            const decidedBy = decidedByOf(decider)

            let stored: SuggestionRow | undefined

            if (existing !== undefined) {
              const [updated] = yield* db
                .update(relationSuggestions)
                .set({
                  state: 'accepted',
                  decidedBy,
                  decidedAt: now,
                  impressionId: input.impressionId ?? existing.impressionId,
                  updatedAt: now
                })
                .where(and(eq(relationSuggestions.id, existing.id), eq(relationSuggestions.state, 'open')))
                .returning()

              stored = updated
            } else {
              const [inserted] = yield* db
                .insert(relationSuggestions)
                .values({
                  id: createId(),
                  workspaceId: input.workspaceId,
                  taskId: task.id,
                  candidateTaskId: candidate.id,
                  source: 'similar',
                  runId: null,
                  step: null,
                  verdict: null,
                  reason: null,
                  state: 'accepted',
                  decidedBy,
                  decidedAt: now,
                  impressionId: input.impressionId ?? null,
                  createdAt: now,
                  updatedAt: now
                })
                .onConflictDoNothing({ target: [relationSuggestions.taskId, relationSuggestions.candidateTaskId] })
                .returning()

              if (inserted !== undefined) {
                stored = inserted
              } else {
                const raced = yield* readSuggestionRow(input.workspaceId, task.id, candidate.id)

                if (raced === undefined || raced.state !== 'open') {
                  return yield* new ApplicationError(
                    'relation_suggestion_already_decided',
                    'This suggestion was already decided.'
                  )
                }

                const [updated] = yield* db
                  .update(relationSuggestions)
                  .set({
                    state: 'accepted',
                    decidedBy,
                    decidedAt: now,
                    impressionId: input.impressionId ?? raced.impressionId,
                    updatedAt: now
                  })
                  .where(and(eq(relationSuggestions.id, raced.id), eq(relationSuggestions.state, 'open')))
                  .returning()

                stored = updated
              }
            }

            if (stored === undefined) {
              return yield* new ApplicationError(
                'relation_suggestion_already_decided',
                'This suggestion was already decided.'
              )
            }

            const effectiveImpression =
              verifiedImpression ?? (yield* readImpressionById(stored.workspaceId, stored.impressionId))

            yield* emitSuggestionDecisionSignal({
              workspaceId: stored.workspaceId,
              teamId: task.teamId,
              taskId: stored.taskId,
              candidateTaskId: stored.candidateTaskId,
              decision: 'accepted',
              at: now,
              impression: effectiveImpression
            })

            return {
              suggestion: toRecord(stored),
              relation: {
                id: relation.id,
                kind: input.kind,
                taskId: relation.taskId,
                relatedTaskId: relation.relatedTaskId
              }
            }
          })
        )
      }),

    dismiss: input =>
      Effect.gen(function* () {
        const decider = yield* requireHumanOrDelegated(input.actor, 'dismiss')

        const [taskId, candidateTaskId] = yield* Effect.all(
          [resolveTaskId(input.workspaceId, input.taskRef), resolveTaskId(input.workspaceId, input.candidateRef)],
          { concurrency: 'unbounded' }
        )

        if (taskId === candidateTaskId) {
          return yield* new ApplicationError('invalid_relation_suggestion', 'A Task cannot be related to itself.')
        }

        // Re-read BOTH Tasks under the actor's live TeamReader; refuse as not-found if either is unreadable.
        const task = yield* readTaskOrNotFound(input.workspaceId, taskId)
        const candidate = yield* readTaskOrNotFound(input.workspaceId, candidateTaskId)

        return yield* pg.withTransaction(
          Effect.gen(function* () {
            const verifiedImpression = yield* verifyImpressionForTask(input.workspaceId, task.id, input.impressionId)

            const existing = yield* readSuggestionRow(input.workspaceId, task.id, candidate.id)

            if (existing !== undefined) {
              return yield* dismissExisting(existing, decider, task.teamId, verifiedImpression, input.impressionId)
            }

            const now = toDate(wallClockMillis())

            const [inserted] = yield* db
              .insert(relationSuggestions)
              .values({
                id: createId(),
                workspaceId: input.workspaceId,
                taskId: task.id,
                candidateTaskId: candidate.id,
                source: 'similar',
                runId: null,
                step: null,
                verdict: null,
                reason: null,
                state: 'dismissed',
                decidedBy: decidedByOf(decider),
                decidedAt: now,
                impressionId: input.impressionId ?? null,
                createdAt: now,
                updatedAt: now
              })
              .onConflictDoNothing({ target: [relationSuggestions.taskId, relationSuggestions.candidateTaskId] })
              .returning()

            if (inserted !== undefined) {
              yield* emitSuggestionDecisionSignal({
                workspaceId: inserted.workspaceId,
                teamId: task.teamId,
                taskId: inserted.taskId,
                candidateTaskId: inserted.candidateTaskId,
                decision: 'dismissed',
                at: now,
                impression: verifiedImpression
              })

              return toRecord(inserted)
            }

            const raced = yield* readSuggestionRow(input.workspaceId, task.id, candidate.id)

            if (raced === undefined) {
              return yield* new ApplicationError(
                'invalid_relation_suggestion',
                'Could not dismiss relation suggestion.'
              )
            }

            return yield* dismissExisting(raced, decider, task.teamId, verifiedImpression, input.impressionId)
          })
        )
      })
  })
}
