import {
  classify,
  isClassifierCorrectionValid,
  knownPathSetFact,
  knownSetFact,
  knownStringFact,
  normalizeDiffStatSha,
  unknownFact,
  type Classifier,
  type ClassifierModelStage,
  type ClassifyModelInput,
  type FactSnapshot,
  type TaskClassifierCorrectionEntry,
  type TaskClassifierHumanResult,
  type TaskClassifierModelResult,
  type TaskClassifierNeighbour,
  type TaskClassifierReason,
  type TaskClassifierTagEntry,
  type TaskClassifierTagsResponse
} from '@kitman/core'
import { runClassifications, runs, taskTypes } from '@kitman/db'
import { readableRun, type TeamReaderValue } from '@kitman/db/team-reader'
import { priorityFromValue } from '@kitman/tasks/domain'
import { and, desc, eq, ne } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { collectSimilarTaggedTasks, DefaultUiNeighboursLimit } from './classification-examples'
import { listClassifiers } from './classifier'
import type { KitmanDbValue } from './db'
import { readTaskFactInputs } from './facts'
import type { QueryEmbeddingActor } from './query-embedding'
import type { SimilarServiceValue } from './similar'
import { readLatestTaskCorrections, toClassifyTaskInput } from './task-classifier-corrections'

type Reader = KitmanDbValue

export interface TaskForClassifierTags {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string
  readonly priority: number
  readonly missionId: string | null
  readonly plannedPathsJson: readonly string[]
  readonly typeId: string
  readonly repoBindingId: string | null
}

export interface ReadTaskClassifierTagsOptions {
  /** ADR-0076 reader for filtering `runs` whose stored model results may be shown. */
  readonly reader: TeamReaderValue | undefined
  /** Whether the caller may edit the Task (and therefore correct its tags). */
  readonly canCorrect: boolean
  /** Checks `ForgeContentAccess` for a Run's Team scope (excerpt-derived fields require it). Fail-closed when omitted. */
  readonly canReadForgeContent?: (scope: {
    readonly workspaceId: string
    readonly teamId: string
  }) => Effect.Effect<boolean, Error>
  /** Optional `similar()` service used to show tagged neighbour Tasks (kNN never sets a tag). */
  readonly similar?: SimilarServiceValue | undefined
  /** Caller actor passed to `similar()` alongside `reader`. */
  readonly actor?: QueryEmbeddingActor | undefined
  /** Maximum tagged neighbours returned per Classifier (default `DefaultUiNeighboursLimit`). */
  readonly neighboursLimit?: number | undefined
  /** Optional page size override for `similar()` cursor paging. */
  readonly examplePageSize?: number | undefined
}

const toModelResult = (
  row: typeof runClassifications.$inferSelect,
  runHeadRevision: string | null,
  classifier: Classifier,
  canReadExcerpt: boolean
): TaskClassifierModelResult => {
  const storedHead = row.headSha === null ? undefined : (normalizeDiffStatSha(row.headSha) ?? row.headSha)
  const currentHead = runHeadRevision === null ? undefined : (normalizeDiffStatSha(runHeadRevision) ?? runHeadRevision)
  const headMoved = storedHead !== currentHead
  const revisionMoved = row.classifierRevision !== classifier.revision
  const stale = headMoved || revisionMoved
  const redact = row.excerpt === 'included' && !canReadExcerpt

  return {
    runId: row.runId,
    classifierRevision: row.classifierRevision,
    ...(row.headSha === null ? undefined : { headSha: row.headSha }),
    ...(runHeadRevision === null ? undefined : { runHeadSha: runHeadRevision }),
    excerpt: row.excerpt,
    mode: row.mode,
    status: row.status,
    ...(!redact && row.tagsJson !== null ? { tags: [...row.tagsJson] } : undefined),
    ...(row.unknownReason === null ? undefined : { unknownReason: row.unknownReason }),
    ...(!redact && row.reason !== null ? { reason: row.reason } : undefined),
    ...(!redact && row.tentativeTagsJson !== null && row.tentativeTagsJson.length > 0
      ? { tentativeTags: [...row.tentativeTagsJson] }
      : undefined),
    ...(row.model === null ? undefined : { model: row.model }),
    at: row.at.toISOString(),
    stale,
    ...(redact ? { redacted: true as const } : undefined)
  }
}

const toTaskClassifierReason = (reason: {
  readonly stage: 'human' | 'static' | 'model'
  readonly code: string
  readonly labels?: readonly string[]
  readonly ignoredLabels?: readonly string[]
  readonly entryIndex?: number
  readonly tags?: readonly string[]
  readonly tentativeTags?: readonly string[]
  readonly facts?: readonly string[]
  readonly repoBinding?: string
  readonly mode?: 'live' | 'shadow'
  readonly unknownReason?: 'unsure' | 'invalid_output' | 'step_failed'
  readonly reason?: string
  readonly model?: string
  readonly by?: string
  readonly at?: string
  readonly classifierRevision?: number
}): TaskClassifierReason => ({ ...reason })

const humanResultOf = (
  classifier: Classifier,
  facts: FactSnapshot,
  labels: readonly string[],
  correction: TaskClassifierCorrectionEntry | undefined
): TaskClassifierHumanResult => {
  const humanStage = classifier.stages.find(stage => stage.kind === 'human')

  if (humanStage === undefined) {
    return {
      source: 'none',
      tags: 'unknown',
      outdated: correction?.outdated === true,
      reasons: []
    }
  }

  const taskInput = toClassifyTaskInput(
    labels,
    correction === undefined
      ? undefined
      : {
          taskId: correction.taskId,
          classifierId: correction.classifierId,
          classifierRevision: correction.classifierRevision,
          revision: correction.revision,
          tags: correction.tags,
          by: correction.by,
          at: correction.at
        }
  )

  const humanOnly = classify({ ...classifier, stages: [humanStage] }, facts, taskInput)
  const reasons = humanOnly.reasons.map(toTaskClassifierReason)

  if (humanOnly.value.status === 'unknown') {
    return {
      source: 'none',
      tags: 'unknown',
      outdated: correction?.outdated === true,
      reasons
    }
  }

  const matchedCorrection = humanOnly.reasons.some(
    reason => reason.stage === 'human' && reason.code === 'correction_matched'
  )

  return {
    source: matchedCorrection ? 'correction' : 'labels',
    tags: Array.isArray(humanOnly.value.value) ? [...humanOnly.value.value] : [humanOnly.value.value],
    outdated: correction?.outdated === true,
    reasons
  }
}

/**
 * Reads every effective Classifier for a Task's Team (Team shadows Workspace) together with:
 * - the human-stage result (valid correction before labels, marking invalid corrections `outdated`),
 * - the deciding stage/tags across human + static + readable non-stale model stage,
 * - the latest stored model result among Runs the caller may read (marked `stale` when Run head or Classifier revision moved),
 * - excerpt-derived field redaction when the caller lacks `ForgeContentAccess`,
 * - tentative tags from the model result (when present and not redacted).
 */
export const readTaskClassifierTags = (
  db: Reader,
  task: TaskForClassifierTags,
  options: ReadTaskClassifierTagsOptions
): Effect.Effect<TaskClassifierTagsResponse, Error> =>
  Effect.gen(function* () {
    const available = (yield* listClassifiers(db, { workspaceId: task.workspaceId, teamId: task.teamId })).items

    if (available.length === 0) {
      return {
        workspaceId: task.workspaceId,
        taskId: task.id,
        teamId: task.teamId,
        canCorrect: options.canCorrect,
        items: []
      }
    }

    const [typeRow] = yield* db
      .select({ name: taskTypes.name })
      .from(taskTypes)
      .where(eq(taskTypes.id, task.typeId))
      .limit(1)

    const taskInputs = yield* readTaskFactInputs(db, {
      id: task.id,
      teamId: task.teamId,
      priority: task.priority,
      missionId: task.missionId,
      plannedPathsJson: task.plannedPathsJson,
      typeName: typeRow?.name ?? null,
      repoBindingId: task.repoBindingId
    })

    const facts: FactSnapshot = {
      'task.type': typeRow?.name == null ? unknownFact : knownStringFact(typeRow.name),
      'task.labels': knownSetFact(taskInputs.labels),
      'task.team': knownStringFact(task.teamId),
      'task.priority': knownStringFact(priorityFromValue(task.priority)),
      'task.mission': task.missionId === null ? unknownFact : knownStringFact(task.missionId),
      'work.paths.planned': task.plannedPathsJson.length === 0 ? unknownFact : knownPathSetFact(task.plannedPathsJson),
      'repo.binding': taskInputs.repo === undefined ? unknownFact : knownStringFact(taskInputs.repo.id),
      'repo.path':
        taskInputs.repo === undefined
          ? unknownFact
          : knownStringFact(`${taskInputs.repo.owner}/${taskInputs.repo.name}`)
    }

    const corrections = yield* readLatestTaskCorrections(db, task.id)

    // Latest completed stored model result per classifier across Runs of this Task that the caller may read.
    // In-flight `pending` rows are excluded so a running classification Step does not mask an earlier completed result.
    const modelRows = yield* db
      .selectDistinctOn([runClassifications.classifierId], {
        row: runClassifications,
        runTeamId: runs.teamId,
        runHeadRevision: runs.headRevision
      })
      .from(runClassifications)
      .innerJoin(runs, eq(runs.id, runClassifications.runId))
      .where(
        and(
          eq(runs.workspaceId, task.workspaceId),
          eq(runs.taskId, task.id),
          ne(runClassifications.status, 'pending'),
          readableRun(options.reader)
        )
      )
      .orderBy(
        runClassifications.classifierId,
        desc(runClassifications.at),
        desc(runClassifications.updatedAt),
        desc(runClassifications.id)
      )

    const latestModelByClassifier = new Map(modelRows.map(entry => [entry.row.classifierId, entry]))
    const forgeCache = new Map<string, boolean>()

    const checkForgeContent = (teamId: string): Effect.Effect<boolean, Error> => {
      if (options.canReadForgeContent === undefined) return Effect.succeed(false)

      const cached = forgeCache.get(teamId)

      if (cached !== undefined) return Effect.succeed(cached)

      return options
        .canReadForgeContent({ workspaceId: task.workspaceId, teamId })
        .pipe(Effect.tap(allowed => Effect.sync(() => void forgeCache.set(teamId, allowed))))
    }

    const rawSimilar = options.similar
    const similarPageCache = new Map<string, Effect.Success<ReturnType<SimilarServiceValue['find']>>>()

    const cachedSimilar: SimilarServiceValue | undefined =
      rawSimilar === undefined
        ? undefined
        : {
            find: findInput =>
              Effect.gen(function* () {
                const key = findInput.cursor ?? ''
                const cached = similarPageCache.get(key)

                if (cached !== undefined) return cached

                const page = yield* rawSimilar.find(findInput)

                similarPageCache.set(key, page)

                return page
              }),
            ...(rawSimilar.findIn === undefined
              ? undefined
              : {
                  findIn: (tx, findInput) =>
                    Effect.gen(function* () {
                      const key = findInput.cursor ?? ''
                      const cached = similarPageCache.get(key)

                      if (cached !== undefined) return cached

                      const page =
                        rawSimilar.findIn !== undefined
                          ? yield* rawSimilar.findIn(tx, findInput)
                          : yield* rawSimilar.find(findInput)

                      similarPageCache.set(key, page)

                      return page
                    })
                }),
            recordClick: clickInput => rawSimilar.recordClick(clickInput)
          }

    const items: TaskClassifierTagEntry[] = []

    for (const classifier of available) {
      const rawCorrection = corrections.get(classifier.id)

      const correction: TaskClassifierCorrectionEntry | undefined =
        rawCorrection === undefined
          ? undefined
          : {
              taskId: rawCorrection.taskId,
              classifierId: rawCorrection.classifierId,
              classifierRevision: rawCorrection.classifierRevision,
              revision: rawCorrection.revision,
              tags: [...rawCorrection.tags],
              by: rawCorrection.by,
              at: rawCorrection.at,
              outdated: !isClassifierCorrectionValid(classifier, rawCorrection.tags)
            }

      const modelEntry = latestModelByClassifier.get(classifier.id)

      let modelResult: TaskClassifierModelResult | undefined

      if (modelEntry !== undefined) {
        let canReadExcerpt = true

        if (modelEntry.row.excerpt === 'included') {
          const canReadTask = yield* checkForgeContent(task.teamId)

          canReadExcerpt =
            canReadTask &&
            (modelEntry.runTeamId === null || modelEntry.runTeamId === task.teamId
              ? true
              : yield* checkForgeContent(modelEntry.runTeamId))
        }

        modelResult = toModelResult(modelEntry.row, modelEntry.runHeadRevision, classifier, canReadExcerpt)
      }

      const modelStage = classifier.stages.find((stage): stage is ClassifierModelStage => stage.kind === 'model')

      const classifyModelInput: ClassifyModelInput | undefined =
        modelResult === undefined || modelResult.stale || modelResult.redacted || modelStage === undefined
          ? undefined
          : {
              mode: modelStage.mode,
              status: modelResult.status,
              ...(modelResult.tags === undefined ? undefined : { tags: modelResult.tags }),
              ...(modelResult.unknownReason === undefined ? undefined : { unknownReason: modelResult.unknownReason }),
              ...(modelResult.reason === undefined ? undefined : { reason: modelResult.reason }),
              ...(modelResult.tentativeTags === undefined ? undefined : { tentativeTags: modelResult.tentativeTags }),
              ...(modelResult.model === undefined ? undefined : { model: modelResult.model })
            }

      const taskInput = toClassifyTaskInput(taskInputs.labels, rawCorrection)
      const classified = classify(classifier, facts, taskInput, classifyModelInput)
      const human = humanResultOf(classifier, facts, taskInputs.labels, correction)

      const tentativeTags =
        modelResult?.tentativeTags !== undefined && modelResult.tentativeTags.length > 0
          ? [...modelResult.tentativeTags]
          : undefined

      const neighboursLimit = options.neighboursLimit ?? DefaultUiNeighboursLimit

      const neighbours: readonly TaskClassifierNeighbour[] =
        cachedSimilar === undefined || options.actor === undefined || options.reader === undefined
          ? []
          : yield* collectSimilarTaggedTasks({
              db,
              workspaceId: task.workspaceId,
              taskId: task.id,
              taskTeamId: task.teamId,
              classifier,
              similar: cachedSimilar,
              actor: options.actor,
              teamReader: options.reader,
              pageSize: options.examplePageSize,
              canKeep: collected => collected.length < neighboursLimit
            }).pipe(
              Effect.catch(error =>
                Effect.logWarning('task_classifier_tags.similar_failed', error.message).pipe(
                  Effect.annotateLogs({ task_id: task.id, classifier_id: classifier.id }),
                  Effect.as<readonly TaskClassifierNeighbour[]>([])
                )
              )
            )

      items.push({
        classifier: {
          id: classifier.id,
          owner: classifier.owner,
          name: classifier.name,
          description: classifier.description,
          cardinality: classifier.cardinality,
          tags: [...classifier.tags],
          stages: [...classifier.stages],
          revision: classifier.revision
        },
        ...(classified.stage === undefined ? undefined : { stage: classified.stage }),
        tags:
          classified.value.status === 'unknown'
            ? ('unknown' as const)
            : Array.isArray(classified.value.value)
              ? [...classified.value.value]
              : [classified.value.value],
        reasons: classified.reasons.map(toTaskClassifierReason),
        human,
        ...(correction === undefined ? undefined : { correction }),
        ...(modelResult === undefined ? undefined : { model: modelResult }),
        ...(tentativeTags === undefined ? undefined : { tentativeTags }),
        ...(neighbours.length === 0 ? undefined : { neighbours: [...neighbours] })
      })
    }

    return {
      workspaceId: task.workspaceId,
      taskId: task.id,
      teamId: task.teamId,
      canCorrect: options.canCorrect,
      items
    }
  })
