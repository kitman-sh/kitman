import {
  classifierAgreementExperimentAgent,
  classifierAgreementNetScore,
  classifierAgreementSignalKey,
  createId,
  isClassifierArmSet,
  parseClassifierAgreementExperimentId,
  type ClassifierStage,
  type ExperimentOwner,
  type ExperimentVerdictExcludedCounts
} from '@kitman/core'
import { classifierRevisions, experimentRevisions, experiments, signals, taskClassifierCorrections } from '@kitman/db'
import { and, desc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationError } from './errors'
import type { Transaction } from './program-run/agent-step-unit'

type Reader = KitmanDbValue | Transaction

const lockExperimentOwnerIn = (tx: Transaction, owner: ExperimentOwner) =>
  tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`experiment_owner:${owner.workspaceId}:${owner.teamId ?? ''}`}, 0))`
  )

const ownerWhereExperiments = (owner: ExperimentOwner) =>
  and(
    eq(experiments.workspaceId, owner.workspaceId),
    owner.teamId === undefined ? isNull(experiments.teamId) : eq(experiments.teamId, owner.teamId)
  )

const hasModelStage = (stages: readonly ClassifierStage[]): boolean => stages.some(stage => stage.kind === 'model')

const truncateName = (value: string, max = 160): string =>
  value.length <= max ? value : `${value.slice(0, max - 3)}...`

const writeExperimentRevision = (
  tx: Transaction,
  row: typeof experiments.$inferSelect,
  action: 'created' | 'started' | 'stopped',
  userId: string,
  now: Date
) =>
  tx.insert(experimentRevisions).values({
    id: createId(),
    experimentId: row.id,
    workspaceId: row.workspaceId,
    teamId: row.teamId,
    revision: row.revision,
    action,
    name: row.name,
    matchJson: row.matchJson,
    armsJson: row.armsJson,
    baseline: row.baseline,
    design: row.design,
    sampleJson: row.sampleJson,
    unit: row.unit,
    measureJson: row.measureJson,
    errorRate: row.errorRate,
    stop: row.stop,
    status: row.status,
    createdBy: userId,
    createdAt: now
  })

/** Finds the id of the running shadow agreement Experiment for a Classifier, if any. */
export const findRunningClassifierAgreementExperimentIdIn = (
  db: Reader,
  owner: ExperimentOwner,
  classifierId: string
): Effect.Effect<string | undefined, Error> =>
  Effect.gen(function* () {
    const agentKey = classifierAgreementExperimentAgent(classifierId)

    const rows = yield* db
      .select({ id: experiments.id, matchJson: experiments.matchJson })
      .from(experiments)
      .where(and(ownerWhereExperiments(owner), eq(experiments.status, 'running'), isNull(experiments.deletedAt)))
      .orderBy(desc(experiments.startedAt), desc(experiments.id))

    return rows.find(row => row.matchJson.agent === agentKey)?.id
  })

/** Stops any running shadow agreement Experiments for a Classifier inside an existing transaction. */
export const stopRunningClassifierAgreementExperimentsIn = (
  tx: Transaction,
  owner: ExperimentOwner,
  classifierId: string,
  input: { readonly userId: string; readonly now: Date }
): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    yield* lockExperimentOwnerIn(tx, owner)
    const agentKey = classifierAgreementExperimentAgent(classifierId)

    const running = yield* tx
      .select()
      .from(experiments)
      .where(and(ownerWhereExperiments(owner), eq(experiments.status, 'running'), isNull(experiments.deletedAt)))
      .for('update')

    const matching = running.filter(row => row.matchJson.agent === agentKey)

    for (const current of matching) {
      const revision = current.revision + 1

      const [updated] = yield* tx
        .update(experiments)
        .set({
          status: 'stopped',
          revision,
          stoppedAt: input.now,
          updatedAt: input.now
        })
        .where(eq(experiments.id, current.id))
        .returning()

      if (updated !== undefined) {
        yield* writeExperimentRevision(tx, updated, 'stopped', input.userId, input.now)
      }
    }

    return matching.length
  })

/**
 * Creates and starts a `design: 'shadow'`, `unit: 'task'` agreement Experiment for a newly added
 * or re-input shadow model stage (ADR-0145 / KIT-843).
 *
 * Baseline arm pins the latest non-deleted revision without a model stage (or `0` when the
 * Classifier was created directly with a shadow model stage); challenger arm pins `input.revision`.
 */
export const startClassifierAgreementExperimentIn = (
  tx: Transaction,
  owner: ExperimentOwner,
  input: {
    readonly classifierId: string
    readonly classifierName: string
    readonly revision: number
    readonly errorRate: number
    readonly userId: string
    readonly now: Date
  }
): Effect.Effect<string, Error> =>
  Effect.gen(function* () {
    yield* lockExperimentOwnerIn(tx, owner)

    const priorRevisions = yield* tx
      .select({
        revision: classifierRevisions.revision,
        action: classifierRevisions.action,
        stagesJson: classifierRevisions.stagesJson
      })
      .from(classifierRevisions)
      .where(
        and(
          eq(classifierRevisions.classifierId, input.classifierId),
          eq(classifierRevisions.workspaceId, owner.workspaceId),
          lt(classifierRevisions.revision, input.revision)
        )
      )
      .orderBy(desc(classifierRevisions.revision))

    const baselineRevision = priorRevisions.find(rev => rev.action !== 'deleted' && !hasModelStage(rev.stagesJson))
    const experimentId = createId()
    const matchJson = { agent: classifierAgreementExperimentAgent(input.classifierId), exact: true }

    const armsJson = [
      { name: 'baseline', set: { classifierRevision: baselineRevision?.revision ?? 0 } },
      { name: 'challenger', set: { classifierRevision: input.revision } }
    ]

    const measureJson = { signals: ['classifier.agreement'] }
    const name = truncateName(`Classifier "${input.classifierName}" shadow agreement (rev ${input.revision})`)

    const [created] = yield* tx
      .insert(experiments)
      .values({
        id: experimentId,
        workspaceId: owner.workspaceId,
        teamId: owner.teamId ?? null,
        name,
        matchJson,
        armsJson,
        baseline: 'baseline',
        design: 'shadow',
        sampleJson: null,
        unit: 'task',
        measureJson,
        errorRate: input.errorRate,
        stop: 'auto',
        status: 'draft',
        revision: 1,
        startedAt: null,
        stoppedAt: null,
        createdBy: input.userId,
        createdAt: input.now,
        updatedAt: input.now,
        deletedAt: null
      })
      .returning()

    if (created === undefined) {
      return yield* new ApplicationError('internal', 'Failed to create Classifier agreement Experiment')
    }

    yield* writeExperimentRevision(tx, created, 'created', input.userId, input.now)

    const [started] = yield* tx
      .update(experiments)
      .set({
        status: 'running',
        revision: 2,
        startedAt: input.now,
        updatedAt: input.now
      })
      .where(eq(experiments.id, created.id))
      .returning()

    if (started === undefined) {
      return yield* new ApplicationError('internal', 'Failed to start Classifier agreement Experiment')
    }

    yield* writeExperimentRevision(tx, started, 'started', input.userId, input.now)

    return started.id
  })

/** Extracts the challenger Classifier revision pinned on an agreement Experiment. */
export const classifierAgreementChallengerRevision = (experiment: {
  readonly arms: readonly { readonly name: string; readonly set: Parameters<typeof isClassifierArmSet>[0] }[]
  readonly baseline: string
}): number | undefined => {
  const challenger = experiment.arms.find(arm => arm.name !== experiment.baseline)

  if (challenger === undefined || !isClassifierArmSet(challenger.set)) return undefined

  return challenger.set.classifierRevision
}

/**
 * Computes the per-Task `net` score series from active `classifier.agreement` Signals for a
 * Classifier shadow agreement Experiment (KIT-843).
 */
export const computeClassifierAgreementSeriesIn = (
  db: Reader,
  owner: ExperimentOwner,
  experiment: typeof experiments.$inferSelect
): Effect.Effect<{ readonly stats: number[]; readonly excluded: ExperimentVerdictExcludedCounts }, Error> =>
  Effect.gen(function* () {
    const classifierId = parseClassifierAgreementExperimentId(experiment.matchJson)

    const zeroExcluded: ExperimentVerdictExcludedCounts = {
      incomplete: 0,
      armUnavailable: 0,
      skipped: 0,
      missingData: 0,
      total: 0
    }

    if (classifierId === undefined) return { stats: [], excluded: zeroExcluded }

    const challengerRevision = classifierAgreementChallengerRevision({
      arms: experiment.armsJson,
      baseline: experiment.baseline
    })

    if (challengerRevision === undefined || challengerRevision < 1) return { stats: [], excluded: zeroExcluded }

    const staticKey = classifierAgreementSignalKey(classifierId, 'static')
    const modelKey = classifierAgreementSignalKey(classifierId, 'model')

    const rows = yield* db
      .select({
        subjectId: signals.subjectId,
        key: signals.key,
        valueKind: signals.valueKind,
        valueBoolean: signals.valueBoolean,
        source: signals.source,
        at: signals.at,
        attributionJson: signals.attributionJson
      })
      .from(signals)
      .where(
        and(
          eq(signals.workspaceId, owner.workspaceId),
          eq(signals.subjectKind, 'task'),
          eq(signals.name, 'classifier.agreement'),
          inArray(signals.key, [staticKey, modelKey]),
          ...(experiment.startedAt === null ? [] : [gte(signals.at, experiment.startedAt)]),
          sql`NOT EXISTS (SELECT 1 FROM signals s2 WHERE s2.supersedes = ${signals.id})`
        )
      )

    const byTask = new Map<
      string,
      {
        staticAgreement: boolean | null
        modelAgreement: boolean | null
        latestAtMs: number
      }
    >()

    for (const row of rows) {
      if (row.source === 'classifier.correction.cleared') continue

      if (row.valueKind !== 'boolean' || row.valueBoolean === null) continue

      const attr = row.attributionJson?.kind === 'classifier.agreement' ? row.attributionJson : undefined

      if (attr === undefined || attr.classifierId !== classifierId) continue

      if (attr.stage === 'model' && attr.revision !== challengerRevision) continue

      let entry = byTask.get(row.subjectId)

      if (entry === undefined) {
        entry = { staticAgreement: null, modelAgreement: null, latestAtMs: 0 }
        byTask.set(row.subjectId, entry)
      }

      if (attr.stage === 'static') {
        entry.staticAgreement = row.valueBoolean
      } else {
        entry.modelAgreement = row.valueBoolean
      }

      const atMs = row.at.getTime()

      if (atMs > entry.latestAtMs) entry.latestAtMs = atMs
    }

    const ordered = [...byTask.entries()].sort((left, right) => {
      if (left[1].latestAtMs !== right[1].latestAtMs) return left[1].latestAtMs - right[1].latestAtMs

      return left[0].localeCompare(right[0])
    })

    const stats: number[] = []
    const includedTasks = new Set<string>()

    for (const [taskId, entry] of ordered) {
      const score = classifierAgreementNetScore({
        staticAgreement: entry.staticAgreement,
        modelAgreement: entry.modelAgreement
      })

      if (score === null) continue
      stats.push(score)
      includedTasks.add(taskId)
    }

    // Count active (non-cleared) human corrections for this Classifier that lacked any usable prediction.
    const correctionRows = yield* db
      .selectDistinctOn([taskClassifierCorrections.taskId])
      .from(taskClassifierCorrections)
      .where(
        and(
          eq(taskClassifierCorrections.workspaceId, owner.workspaceId),
          eq(taskClassifierCorrections.classifierId, classifierId),
          ...(experiment.startedAt === null ? [] : [gte(taskClassifierCorrections.at, experiment.startedAt)])
        )
      )
      .orderBy(taskClassifierCorrections.taskId, desc(taskClassifierCorrections.revision))

    let missingData = 0

    for (const correction of correctionRows) {
      if (correction.tagsJson === null || correction.tagsJson.length === 0) continue

      if (!includedTasks.has(correction.taskId)) missingData += 1
    }

    return {
      stats,
      excluded: {
        incomplete: 0,
        armUnavailable: 0,
        skipped: 0,
        missingData,
        total: missingData
      }
    }
  })
