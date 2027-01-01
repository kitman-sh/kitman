import { classify, type ClassificationExample, type Classifier, type TaskClassifierNeighbour } from '@kitman/core'
import { labels, taskClassifierCorrections, taskLabels, tasks } from '@kitman/db'
import { readableTeam, TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, desc, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationError } from './errors'
import type { Transaction } from './program-run/agent-step-unit'
import type { QueryEmbeddingActor } from './query-embedding'
import type { SimilarServiceValue } from './similar'
import { toClassifyTaskInput, type ActiveTaskCorrection } from './task-classifier-corrections'

type Reader = KitmanDbValue | Transaction

export const DefaultExamplesPageSize = 20

export const DefaultUiNeighboursLimit = 5

/** Derives a fail-closed `TeamReaderValue` for `similar()` calls from a `QueryEmbeddingActor`. */
export const teamReaderForSimilarActor = (actor: QueryEmbeddingActor): TeamReaderValue | undefined => {
  switch (actor.actorType) {
    case 'human':
      return actor.actorId.length > 0 ? { person: actor.actorId } : undefined
    case 'delegated_agent':
      return actor.delegatedByUserId !== undefined && actor.delegatedByUserId.length > 0
        ? { person: actor.delegatedByUserId }
        : undefined
    case 'agent':
      return actor.actorId.length > 0 ? { person: undefined, runner: actor.actorId } : undefined
  }
}

/**
 * Evaluates the `human` stage of `classifier` for each Task in `taskIds`, using KIT-830's
 * valid-correction-before-labels semantics against THIS Classifier revision.
 *
 * Defense-in-depth ADR-0076 check: filters `tasks` by `workspaceId` and `readableTeam(tasks.teamId, teamReader)`.
 * Tasks whose human stage is `unknown` (or unreadable) are omitted from the returned map.
 */
export const readHumanTagsForTasks = (
  db: Reader,
  input: {
    readonly workspaceId: string
    readonly taskIds: readonly string[]
    readonly classifier: Pick<Classifier, 'id' | 'name' | 'cardinality' | 'tags' | 'stages'>
    readonly teamReader: TeamReaderValue
  }
): Effect.Effect<ReadonlyMap<string, readonly string[]>, Error> =>
  Effect.gen(function* () {
    const humanStage = input.classifier.stages.find(stage => stage.kind === 'human')
    const result = new Map<string, readonly string[]>()

    if (humanStage === undefined || input.taskIds.length === 0) return result

    const uniqueIds = [...new Set(input.taskIds)]

    const readableRows = yield* db
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.workspaceId, input.workspaceId),
          inArray(tasks.id, uniqueIds),
          readableTeam(tasks.teamId, input.teamReader)
        )
      )

    if (readableRows.length === 0) return result

    const readableIds = readableRows.map(row => row.id)

    const correctionRows = yield* db
      .selectDistinctOn([taskClassifierCorrections.taskId])
      .from(taskClassifierCorrections)
      .where(
        and(
          eq(taskClassifierCorrections.workspaceId, input.workspaceId),
          eq(taskClassifierCorrections.classifierId, input.classifier.id),
          inArray(taskClassifierCorrections.taskId, readableIds)
        )
      )
      .orderBy(taskClassifierCorrections.taskId, desc(taskClassifierCorrections.revision))

    const correctionsByTask = new Map<string, ActiveTaskCorrection>()

    for (const row of correctionRows) {
      if (row.tagsJson === null || row.tagsJson.length === 0) continue

      correctionsByTask.set(row.taskId, {
        taskId: row.taskId,
        classifierId: row.classifierId,
        classifierRevision: row.classifierRevision,
        revision: row.revision,
        tags: [...row.tagsJson],
        by: row.by,
        at: row.at.toISOString()
      })
    }

    const labelRows = yield* db
      .select({
        taskId: taskLabels.taskId,
        name: labels.name
      })
      .from(taskLabels)
      .innerJoin(labels, eq(labels.id, taskLabels.labelId))
      .where(inArray(taskLabels.taskId, readableIds))
      .orderBy(taskLabels.taskId, asc(labels.name))

    const labelsByTask = new Map<string, string[]>()

    for (const row of labelRows) {
      const existing = labelsByTask.get(row.taskId)

      if (existing === undefined) labelsByTask.set(row.taskId, [row.name])
      else existing.push(row.name)
    }

    const humanClassifier = { ...input.classifier, stages: [humanStage] }

    for (const id of readableIds) {
      const correction = correctionsByTask.get(id)
      const taskLabelList = labelsByTask.get(id) ?? []

      if (correction === undefined && taskLabelList.length === 0) continue

      const evaluated = classify(humanClassifier, {}, toClassifyTaskInput(taskLabelList, correction))

      if (evaluated.value.status !== 'known') continue

      const tags = Array.isArray(evaluated.value.value) ? [...evaluated.value.value] : [evaluated.value.value]

      if (tags.length > 0) result.set(id, tags)
    }

    return result
  })

export interface CollectSimilarTaggedTasksInput {
  readonly db: Reader
  readonly workspaceId: string
  readonly taskId: string
  readonly taskTeamId: string
  readonly classifier: Pick<Classifier, 'id' | 'name' | 'cardinality' | 'tags' | 'stages' | 'revision'>
  readonly similar: SimilarServiceValue
  readonly actor: QueryEmbeddingActor
  readonly teamReader: TeamReaderValue
  readonly pageSize?: number | undefined
  /** Return `true` to include `candidate` and continue paging, or `false` to stop in rank order. */
  readonly canKeep: (collected: readonly TaskClassifierNeighbour[], candidate: TaskClassifierNeighbour) => boolean
}

/**
 * Pages `similar({ scope: { teamId: taskTeamId }, to: { kind: 'task', id: taskId }, kinds: ['task'] })`
 * under `teamReader` in rank order, skipping neighbours without valid human-stage tags for this
 * Classifier revision, until `canKeep` returns `false` or `similar()` is exhausted.
 *
 * Returns `[]` when the Classifier has no `human` stage or when `similar()` reports the Task/Team unreadable.
 */
export const collectSimilarTaggedTasks = (
  input: CollectSimilarTaggedTasksInput
): Effect.Effect<readonly TaskClassifierNeighbour[], Error> =>
  Effect.gen(function* () {
    const hasHumanStage = input.classifier.stages.some(stage => stage.kind === 'human')

    if (!hasHumanStage) return []

    const pageSize = input.pageSize ?? DefaultExamplesPageSize
    const collected: TaskClassifierNeighbour[] = []
    const seen = new Set<string>()
    let cursor: string | undefined

    while (true) {
      const findInput = {
        workspaceId: input.workspaceId,
        actor: input.actor,
        scope: { teamId: input.taskTeamId },
        to: { kind: 'task' as const, id: input.taskId },
        kinds: ['task' as const],
        limit: pageSize,
        ...(cursor === undefined ? undefined : { cursor })
      }

      const page = yield* (
        input.similar.findIn !== undefined ? input.similar.findIn(input.db, findInput) : input.similar.find(findInput)
      ).pipe(
        Effect.provideService(TeamReader, input.teamReader),
        Effect.catchIf(
          error => error instanceof ApplicationError && error.code === 'not_found',
          () => Effect.undefined
        )
      )

      if (page === undefined || page.items.length === 0) break

      const candidateIds = page.items.map(item => item.id).filter(id => id !== input.taskId && !seen.has(id))

      const humanTagsByTask =
        candidateIds.length === 0
          ? new Map<string, readonly string[]>()
          : yield* readHumanTagsForTasks(input.db, {
              workspaceId: input.workspaceId,
              taskIds: candidateIds,
              classifier: input.classifier,
              teamReader: input.teamReader
            })

      let stopped = false

      for (const item of page.items) {
        if (item.id === input.taskId || seen.has(item.id)) continue
        seen.add(item.id)

        const tags = humanTagsByTask.get(item.id)

        if (tags === undefined || tags.length === 0) continue

        const candidate: TaskClassifierNeighbour = {
          taskId: item.id,
          title: item.title,
          link: item.link,
          tags: [...tags],
          rank: item.rank
        }

        if (!input.canKeep(collected, candidate)) {
          stopped = true
          break
        }

        collected.push(candidate)
      }

      if (
        stopped ||
        !page.pageInfo.hasNextPage ||
        page.pageInfo.nextCursor === undefined ||
        page.pageInfo.nextCursor === cursor
      ) {
        break
      }

      cursor = page.pageInfo.nextCursor
    }

    return collected
  })

/** Converts `TaskClassifierNeighbour` entries to the core `ClassificationExample` input contract. */
export const toClassificationExamples = (
  neighbours: readonly TaskClassifierNeighbour[]
): readonly ClassificationExample[] =>
  neighbours.map(neighbour => ({
    taskId: neighbour.taskId,
    title: neighbour.title,
    tags: [...neighbour.tags]
  }))
