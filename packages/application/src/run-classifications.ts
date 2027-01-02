import {
  agentRuleClassifierNames,
  choiceLaunch,
  choiceNeedsAcceptance,
  classify,
  classifierOutputJsonSchema,
  ClassifierNeeds,
  createId,
  firstChoice,
  knownIntFact,
  knownSetFact,
  knownStringFact,
  resolveAgentRules,
  unknownFact,
  type ChoiceRecordArm,
  type Classifier,
  type ClassifierModelStage,
  type FactSnapshot,
  type LeftOutChoice,
  type ResolvedAgent
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { classifierModelCache, runClassifications, runs, tasks, taskTypes } from '@kitman/db'
import { priorityFromValue } from '@kitman/tasks/domain'
import { and, eq, lt } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { listAgentRules } from './agent-rule'
import {
  classificationInput,
  type ClassificationInputOptions,
  type ClassificationInputResult
} from './classification-input'
import { listClassifiers } from './classifier'
import {
  resolveClassifierNeighbourExamplesArmIn,
  toClassifierChoiceRecordArm,
  type ClassifierExperimentArmResolution
} from './experiment'
import { readLatestTaskCorrections, toClassifyTaskInput } from './task-classifier-corrections'
import type { KitmanDbValue } from './db'
import { readTaskFactInputs, workFactProvider } from './facts'
import { resolveProgramAgentWithProvenance } from './loop-catalog'
import { listModelProfiles } from './model-profile'
import { insertAgentStepUnit, type Transaction } from './program-run/agent-step-unit'
import { buildChoiceRecord, createAgentStepAttempt } from './program-run/choice-record'
import { classifierStepPrefix, resolveVisibilityPartition } from './program-run/classifier-step'
import { loadWorkspaceModelRoutingPolicy, resolveRunStepRouting, routedThatCanRun } from './program-run/model-routing'

export {
  classifierStepPrefix,
  classifierStepSettledIn,
  isClassifierStep,
  readRunClassificationForStep,
  resolveVisibilityPartition,
  type ClassifierStepSettledOutcome
} from './program-run/classifier-step'

const platformClassifierInstructions = [
  'You are a classifier. You assign tags from a closed tag set using only the inputs provided in your prompt.',
  '- You have no tools, no write access, and no network access.',
  '- Choose only tags from the allowed tag set in your output schema. Never invent tags outside that set.',
  '- When the given inputs do not decide the tag, answer `unsure`.',
  '- Give a short, one-sentence `reason` explaining why you chose the tag(s) or `unsure`.'
].join('\n')

const platformClassifierAgent: ResolvedAgent = {
  id: 'classifier',
  role: 'judge',
  harness: 'claude',
  model: 'haiku',
  effort: 'low',
  fallbacks: [{ harness: 'pi', effort: 'low' }],
  toolless: true,
  instructions: platformClassifierInstructions
}

/** Run columns required to evaluate and trigger admission/head-update classifications. */
export type ClassificationTriggerRun = Pick<
  typeof runs.$inferSelect,
  | 'id'
  | 'workspaceId'
  | 'teamId'
  | 'taskId'
  | 'loopId'
  | 'purpose'
  | 'parentRunId'
  | 'repoBindingId'
  | 'branch'
  | 'baseBranch'
  | 'headRevision'
  | 'kitVersionId'
  | 'continuesRunId'
  | 'triggerJson'
>

export type RunClassificationTriggerAction = 'skipped_decided' | 'reused' | 'cache_hit' | 'enqueued' | 'unlaunchable'

export interface RunClassificationTriggerResult {
  readonly classifierId: string
  readonly classifierName: string
  readonly action: RunClassificationTriggerAction
  readonly inputHash?: string | undefined
  readonly row?: typeof runClassifications.$inferSelect | undefined
  readonly stepAttemptId?: string | undefined
}

const admissionFactsForRun = (
  tx: Transaction,
  run: ClassificationTriggerRun
): Effect.Effect<{ readonly facts: FactSnapshot; readonly labels: readonly string[] | undefined }, Error> =>
  Effect.gen(function* () {
    const [taskRow] =
      run.taskId === null
        ? []
        : yield* tx
            .select({
              id: tasks.id,
              teamId: tasks.teamId,
              priority: tasks.priority,
              missionId: tasks.missionId,
              plannedPathsJson: tasks.plannedPathsJson,
              typeName: taskTypes.name,
              repoBindingId: tasks.repoBindingId
            })
            .from(tasks)
            .leftJoin(taskTypes, eq(taskTypes.id, tasks.typeId))
            .where(eq(tasks.id, run.taskId))
            .limit(1)

    const taskInputs =
      taskRow === undefined
        ? undefined
        : yield* readTaskFactInputs(tx, {
            ...taskRow,
            repoBindingId: run.repoBindingId ?? taskRow.repoBindingId
          })

    const baseSnapshot: FactSnapshot = {
      'run.loop': knownStringFact(run.loopId),
      'run.purpose': run.purpose === null ? unknownFact : knownStringFact(run.purpose),
      'run.depth': run.parentRunId === null ? knownIntFact(0) : unknownFact,
      'task.type': taskRow?.typeName == null ? unknownFact : knownStringFact(taskRow.typeName),
      'task.labels': taskRow === undefined || taskInputs === undefined ? unknownFact : knownSetFact(taskInputs.labels),
      'task.team': taskRow === undefined ? unknownFact : knownStringFact(taskRow.teamId),
      'task.priority': taskRow === undefined ? unknownFact : knownStringFact(priorityFromValue(taskRow.priority)),
      'task.mission': taskRow?.missionId == null ? unknownFact : knownStringFact(taskRow.missionId),
      'repo.binding': taskInputs?.repo === undefined ? unknownFact : knownStringFact(taskInputs.repo.id),
      'repo.path':
        taskInputs?.repo === undefined
          ? unknownFact
          : knownStringFact(`${taskInputs.repo.owner}/${taskInputs.repo.name}`)
    }

    const workFacts = yield* workFactProvider.compute(tx, {
      run,
      step: { attempt: 0, agentId: '', role: '' },
      task:
        taskRow === undefined || taskInputs === undefined
          ? undefined
          : {
              id: taskRow.id,
              typeName: taskRow.typeName ?? '',
              labels: taskInputs.labels,
              teamId: taskRow.teamId,
              priority: priorityFromValue(taskRow.priority),
              missionId: taskRow.missionId,
              plannedPaths: taskRow.plannedPathsJson
            },
      repo: taskInputs?.repo
    })

    return {
      facts: { ...workFacts, ...baseSnapshot },
      labels: taskInputs?.labels
    }
  })

/**
 * Selects active Classifiers (Team shadows Workspace) referenced by any Agent Rule of the Run's
 * Owners whose `match.loop` is unset or equals `run.loopId`. Does NOT evaluate `match.agent`,
 * `match.role`, or `match.facts` predicates.
 */
const resolveAdmissionClassifiers = (
  tx: Transaction,
  run: Pick<ClassificationTriggerRun, 'workspaceId' | 'teamId' | 'loopId'>
): Effect.Effect<
  {
    readonly classifiers: readonly Classifier[]
    readonly workspaceRules: Effect.Success<ReturnType<typeof listAgentRules>>['items']
    readonly teamRules: Effect.Success<ReturnType<typeof listAgentRules>>['items']
  },
  Error
> =>
  Effect.gen(function* () {
    const workspaceRules = (yield* listAgentRules(tx, { workspaceId: run.workspaceId })).items

    const teamRules =
      run.teamId === null ? [] : (yield* listAgentRules(tx, { workspaceId: run.workspaceId, teamId: run.teamId })).items

    const referencedNames = new Set<string>()

    for (const rule of [...workspaceRules, ...teamRules]) {
      if (rule.match.loop !== undefined && rule.match.loop !== run.loopId) continue

      for (const name of agentRuleClassifierNames(rule.match)) referencedNames.add(name)
    }

    if (referencedNames.size === 0) return { classifiers: [], workspaceRules, teamRules }

    const available = (yield* listClassifiers(tx, {
      workspaceId: run.workspaceId,
      ...(run.teamId === null ? undefined : { teamId: run.teamId })
    })).items

    return {
      classifiers: available.filter(classifier => referencedNames.has(classifier.name)),
      workspaceRules,
      teamRules
    }
  })

const modelStageOf = (classifier: Classifier): ClassifierModelStage | undefined =>
  classifier.stages.find((stage): stage is ClassifierModelStage => stage.kind === 'model')

const declaresDiffInputs = (stage: ClassifierModelStage): boolean =>
  stage.inputs.some(input => input === 'work.diff.stat' || input === 'work.paths' || input === 'work.diff.excerpt')

export interface TriggerRunClassificationsOptions extends ClassificationInputOptions {
  /** Skip Classifiers declaring `work.diff.stat`, `work.paths`, or `work.diff.excerpt` (triggered by `run-diff-stat.ts` once ready). */
  readonly skipDiffInputs?: boolean | undefined
  /** Optional lazy secret-value redactor factory, called only when a model-stage Classifier snapshot is actually built. */
  readonly resolveRedact?: (() => Effect.Effect<((text: string) => string) | undefined, Error>) | undefined
}

const enqueueClassifierStep = (
  tx: Transaction,
  input: {
    readonly run: ClassificationTriggerRun
    readonly classifier: Classifier
    readonly classificationRow: typeof runClassifications.$inferSelect
    readonly promptText: string
    readonly inputHash: string
    readonly workspaceRules: Effect.Success<ReturnType<typeof listAgentRules>>['items']
    readonly teamRules: Effect.Success<ReturnType<typeof listAgentRules>>['items']
    readonly arm?: ChoiceRecordArm | undefined
    readonly now: Date
  }
): Effect.Effect<{ readonly stepAttemptId: string } | { readonly error: string }, Error> =>
  Effect.gen(function* () {
    const { run, classifier, classificationRow, promptText, inputHash, workspaceRules, teamRules, arm, now } = input

    const resolvedOwn = yield* resolveProgramAgentWithProvenance(tx, {
      workspaceId: run.workspaceId,
      teamId: run.teamId ?? undefined,
      pinnedVersionId: run.kitVersionId,
      agent: 'classifier'
    })

    const baseAgent: ResolvedAgent = {
      ...(resolvedOwn?.agent ?? platformClassifierAgent),
      toolless: true
    }

    const profiles = (yield* listModelProfiles(tx, {
      workspaceId: run.workspaceId,
      ...(run.teamId === null ? undefined : { teamId: run.teamId })
    })).items

    const target = {
      agent: {
        id: 'classifier',
        extendsChain: resolvedOwn?.extendsChain ?? ['classifier']
      },
      role: baseAgent.role ?? 'judge',
      loop: run.loopId
    }

    // Classification Steps are NEVER routed by `tag.*` Facts; skipped rules are recorded on the Choice Record.
    const ruleResolution = resolveAgentRules({
      target,
      workspaceRules,
      teamRules,
      profiles,
      baseEffort: baseAgent.effort,
      baseInstructions: baseAgent.instructions,
      skipTagFacts: true
    })

    const effectiveAgent: ResolvedAgent = {
      ...baseAgent,
      ...(ruleResolution.effort === undefined ? undefined : { effort: ruleResolution.effort }),
      ...(ruleResolution.instructions === undefined ? undefined : { instructions: ruleResolution.instructions })
    }

    const routed = yield* resolveRunStepRouting(tx, {
      run,
      agent: effectiveAgent,
      agentId: 'classifier',
      role: effectiveAgent.role ?? 'judge',
      needs: ClassifierNeeds
    })

    const ruleLeftOut: LeftOutChoice[] = []

    const resolvedRouting = yield* Effect.gen(function* () {
      if (ruleResolution.candidates !== undefined) {
        const policy = yield* loadWorkspaceModelRoutingPolicy(tx, run.workspaceId)

        const accepted = ruleResolution.candidates.filter(candidate => {
          if (!choiceNeedsAcceptance(candidate.choice, policy)) return true

          if (
            !ruleLeftOut.some(
              ({ harness, model }) => harness === candidate.choice.harness && model === candidate.choice.model
            )
          ) {
            ruleLeftOut.push({
              harness: candidate.choice.harness,
              ...(candidate.choice.model === undefined ? undefined : { model: candidate.choice.model }),
              ...(candidate.choice.effort === undefined ? undefined : { effort: candidate.choice.effort }),
              reason: 'not_accepted'
            })
          }

          return false
        })

        if (accepted.length > 0) {
          const ruleResult = yield* routedThatCanRun(
            'classifier',
            {
              choices: accepted.map(candidate => candidate.choice),
              provenance: {
                ...routed.provenance,
                source: 'workspace-override',
                ...(ruleResolution.effort === undefined ? undefined : { effort: ruleResolution.effort })
              },
              leftOut: ruleLeftOut
            },
            ClassifierNeeds
          )

          const remaining = [...accepted]

          const runnableCandidates = ruleResult.choices.flatMap(choice => {
            const matchedIndex = remaining.findIndex(
              candidate =>
                candidate.choice.harness === choice.harness &&
                candidate.choice.model === choice.model &&
                candidate.choice.effort === choice.effort
            )

            if (matchedIndex === -1) return []
            const [matched] = remaining.splice(matchedIndex, 1)

            return matched === undefined ? [] : [matched]
          })

          const usedProfileIds = new Set(
            runnableCandidates.flatMap(candidate =>
              candidate.source.kind === 'profile' ? [candidate.source.profileId] : []
            )
          )

          return {
            choices: ruleResult.choices,
            domain: ruleResult.provenance.domain,
            routing: ruleResult.provenance,
            ruleCandidates: runnableCandidates,
            rules: ruleResolution.hasConditionalRules ? ruleResolution.evaluatedRules : ruleResolution.rules,
            profiles: ruleResolution.profiles.filter(profile => usedProfileIds.has(profile.profileId))
          }
        }
      }

      const result = yield* routedThatCanRun('classifier', routed, ClassifierNeeds)

      const baseRules = ruleResolution.hasConditionalRules ? ruleResolution.evaluatedRules : ruleResolution.rules

      const rules =
        ruleResolution.candidates !== undefined && ruleLeftOut.length > 0
          ? baseRules.map(rule =>
              rule.ruleId === ruleResolution.candidatesRule?.ruleId &&
              rule.revision === ruleResolution.candidatesRule.revision
                ? { ...rule, candidatesDropped: true as const }
                : rule
            )
          : baseRules

      return {
        choices: result.choices,
        domain: result.provenance.domain,
        routing: result.provenance,
        ruleCandidates: undefined,
        rules,
        profiles: undefined
      }
    }).pipe(Effect.catch(error => Effect.succeed({ error: error instanceof Error ? error.message : String(error) })))

    if ('error' in resolvedRouting) return resolvedRouting

    const stepAttemptId = createId()
    const role = effectiveAgent.role ?? 'judge'
    const ruleEffortApplied = ruleResolution.effort !== undefined && resolvedRouting.ruleCandidates === undefined

    const choiceRecord = buildChoiceRecord({
      agentId: 'classifier',
      resolved: resolvedOwn === undefined ? undefined : { ...resolvedOwn, agent: effectiveAgent },
      choices: resolvedRouting.choices,
      routing: resolvedRouting.routing,
      ruleCandidates: resolvedRouting.ruleCandidates,
      rules: resolvedRouting.rules,
      profiles: resolvedRouting.profiles,
      ...(arm === undefined ? undefined : { arm }),
      ruleEffortApplied
    })

    const outputSchema = classifierOutputJsonSchema({
      tags: classifier.tags,
      cardinality: classifier.cardinality
    })

    const instructions = effectiveAgent.instructions ?? platformClassifierInstructions
    const prompt = promptText.length > 0 ? `${instructions}\n\n${promptText}` : instructions

    yield* createAgentStepAttempt(
      tx,
      {
        id: stepAttemptId,
        workspaceId: run.workspaceId,
        teamId: run.teamId,
        ...(run.taskId === null ? undefined : { taskId: run.taskId }),
        runId: run.id,
        stepKey: `classify:${classifier.name}:r${classifier.revision}:${inputHash.slice(0, 16)}`,
        sequence: 0,
        required: false,
        outputRejections: 0,
        reviewEvidenceJson: [],
        attempt: 1,
        status: 'waiting',
        inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
        executionJson: { agent: { id: 'classifier' }, metadata: { role: 'classifier' } },
        deferredName: `${classifierStepPrefix}${classificationRow.id}`,
        checkout: 'none',
        launchJson: {
          role,
          agentId: 'classifier',
          toolless: true,
          questions: 'refuse',
          steers: 'leave',
          ...choiceLaunch(firstChoice(resolvedRouting.choices)),
          choices: resolvedRouting.choices,
          domain: resolvedRouting.domain,
          routing: resolvedRouting.routing,
          ...(arm === undefined ? undefined : { arm }),
          instructions,
          prompt,
          outputSchema
        },
        createdAt: now,
        updatedAt: now
      },
      choiceRecord
    )

    yield* insertAgentStepUnit(tx, {
      id: stepAttemptId,
      workspaceId: run.workspaceId,
      teamId: run.teamId,
      runId: run.id,
      launchJson: null,
      createdAt: now
    })

    return { stepAttemptId }
  })

const enqueueAndLinkRow = (
  tx: Transaction,
  input: {
    readonly run: ClassificationTriggerRun
    readonly classifier: Classifier
    readonly row: typeof runClassifications.$inferSelect
    readonly snapshot: ClassificationInputResult
    readonly workspaceRules: Effect.Success<ReturnType<typeof listAgentRules>>['items']
    readonly teamRules: Effect.Success<ReturnType<typeof listAgentRules>>['items']
    readonly arm?: ChoiceRecordArm | undefined
    readonly now: Date
  }
): Effect.Effect<RunClassificationTriggerResult, Error> =>
  Effect.gen(function* () {
    const { run, classifier, row, snapshot, workspaceRules, teamRules, arm, now } = input

    const pendingGuard = and(
      eq(runClassifications.id, row.id),
      eq(runClassifications.classifierRevision, classifier.revision),
      eq(runClassifications.status, 'pending')
    )

    const enqueued = yield* enqueueClassifierStep(tx, {
      run,
      classifier,
      classificationRow: row,
      promptText: snapshot.promptText,
      inputHash: snapshot.inputHash,
      workspaceRules,
      teamRules,
      arm,
      now
    })

    if ('error' in enqueued) {
      const [failedRow] = yield* tx
        .update(runClassifications)
        .set({
          status: 'unknown',
          unknownReason: 'step_failed',
          reason: enqueued.error,
          updatedAt: now
        })
        .where(pendingGuard)
        .returning()

      return {
        classifierId: classifier.id,
        classifierName: classifier.name,
        action: 'unlaunchable' as const,
        inputHash: snapshot.inputHash,
        row: failedRow ?? row
      }
    }

    const [linkedRow] = yield* tx
      .update(runClassifications)
      .set({
        stepAttemptId: enqueued.stepAttemptId,
        updatedAt: now
      })
      .where(pendingGuard)
      .returning()

    return {
      classifierId: classifier.id,
      classifierName: classifier.name,
      action: 'enqueued' as const,
      inputHash: snapshot.inputHash,
      row: linkedRow ?? row,
      stepAttemptId: enqueued.stepAttemptId
    }
  })

const reclassifyExistingRow = (
  tx: Transaction,
  input: {
    readonly run: ClassificationTriggerRun
    readonly classifier: Classifier
    readonly modelStage: ClassifierModelStage
    readonly existingRow: typeof runClassifications.$inferSelect
    readonly snapshot: ClassificationInputResult
    readonly visibilityPartition: string
    readonly workspaceRules: Effect.Success<ReturnType<typeof listAgentRules>>['items']
    readonly teamRules: Effect.Success<ReturnType<typeof listAgentRules>>['items']
    readonly arm?: ChoiceRecordArm | undefined
    readonly now: Date
  }
): Effect.Effect<RunClassificationTriggerResult, Error> =>
  Effect.gen(function* () {
    const {
      run,
      classifier,
      modelStage,
      existingRow,
      snapshot,
      visibilityPartition,
      workspaceRules,
      teamRules,
      arm,
      now
    } = input

    // Same or newer revision already stored: reuse it rather than downgrading or duplicating work.
    if (existingRow.classifierRevision >= classifier.revision) {
      const nextHeadSha = snapshot.headSha ?? null

      if (
        existingRow.classifierRevision === classifier.revision &&
        (existingRow.headSha !== nextHeadSha || existingRow.baseInputHash !== snapshot.baseInputHash)
      ) {
        const [updated] = yield* tx
          .update(runClassifications)
          .set({
            headSha: nextHeadSha,
            baseInputHash: snapshot.baseInputHash,
            updatedAt: now
          })
          .where(
            and(
              eq(runClassifications.id, existingRow.id),
              eq(runClassifications.classifierRevision, classifier.revision)
            )
          )
          .returning()

        return {
          classifierId: classifier.id,
          classifierName: classifier.name,
          action: 'reused' as const,
          inputHash: snapshot.inputHash,
          row: updated ?? existingRow
        }
      }

      return {
        classifierId: classifier.id,
        classifierName: classifier.name,
        action: 'reused' as const,
        inputHash: snapshot.inputHash,
        row: existingRow
      }
    }

    const revisionGuard = and(
      eq(runClassifications.id, existingRow.id),
      lt(runClassifications.classifierRevision, classifier.revision)
    )

    const [cached] = yield* tx
      .select()
      .from(classifierModelCache)
      .where(
        and(
          eq(classifierModelCache.classifierId, classifier.id),
          eq(classifierModelCache.classifierRevision, classifier.revision),
          eq(classifierModelCache.visibilityPartition, visibilityPartition),
          eq(classifierModelCache.inputHash, snapshot.inputHash)
        )
      )
      .limit(1)

    if (cached !== undefined) {
      const [updated] = yield* tx
        .update(runClassifications)
        .set({
          classifierName: classifier.name,
          classifierRevision: classifier.revision,
          baseInputHash: snapshot.baseInputHash,
          headSha: snapshot.headSha ?? null,
          excerpt: snapshot.excerpt,
          mode: modelStage.mode,
          stepAttemptId: null,
          status: cached.status === 'tags' ? 'tags' : 'unknown',
          tagsJson: cached.status === 'tags' ? cached.tagsJson : null,
          unknownReason: cached.status === 'unsure' ? 'unsure' : null,
          reason: cached.reason,
          tentativeTagsJson: cached.tentativeTagsJson,
          model: cached.model,
          at: now,
          updatedAt: now
        })
        .where(revisionGuard)
        .returning()

      if (updated === undefined) {
        const [raced] = yield* tx
          .select()
          .from(runClassifications)
          .where(eq(runClassifications.id, existingRow.id))
          .limit(1)

        return {
          classifierId: classifier.id,
          classifierName: classifier.name,
          action: 'reused' as const,
          inputHash: snapshot.inputHash,
          row: raced ?? existingRow
        }
      }

      return {
        classifierId: classifier.id,
        classifierName: classifier.name,
        action: 'cache_hit' as const,
        inputHash: snapshot.inputHash,
        row: updated
      }
    }

    const [resetRow] = yield* tx
      .update(runClassifications)
      .set({
        classifierName: classifier.name,
        classifierRevision: classifier.revision,
        baseInputHash: snapshot.baseInputHash,
        headSha: snapshot.headSha ?? null,
        excerpt: snapshot.excerpt,
        mode: modelStage.mode,
        stepAttemptId: null,
        status: 'pending',
        tagsJson: null,
        unknownReason: null,
        reason: null,
        tentativeTagsJson: null,
        model: null,
        at: now,
        updatedAt: now
      })
      .where(revisionGuard)
      .returning()

    if (resetRow === undefined) {
      const [raced] = yield* tx
        .select()
        .from(runClassifications)
        .where(eq(runClassifications.id, existingRow.id))
        .limit(1)

      return {
        classifierId: classifier.id,
        classifierName: classifier.name,
        action: 'reused' as const,
        inputHash: snapshot.inputHash,
        row: raced ?? existingRow
      }
    }

    return yield* enqueueAndLinkRow(tx, {
      run,
      classifier,
      row: resetRow,
      snapshot,
      workspaceRules,
      teamRules,
      arm,
      now
    })
  })

const resolveClassifierArmForRun = (
  tx: Transaction,
  run: ClassificationTriggerRun,
  facts: FactSnapshot,
  now: Date
): Effect.Effect<ClassifierExperimentArmResolution | undefined, Error> =>
  Effect.gen(function* () {
    const resolvedOwn = yield* resolveProgramAgentWithProvenance(tx, {
      workspaceId: run.workspaceId,
      teamId: run.teamId ?? undefined,
      pinnedVersionId: run.kitVersionId,
      agent: 'classifier'
    })

    const baseAgent: ResolvedAgent = {
      ...(resolvedOwn?.agent ?? platformClassifierAgent),
      toolless: true
    }

    return yield* resolveClassifierNeighbourExamplesArmIn(tx, {
      workspaceId: run.workspaceId,
      teamId: run.teamId,
      runId: run.id,
      taskId: run.taskId,
      target: {
        agent: {
          id: 'classifier',
          extendsChain: resolvedOwn?.extendsChain ?? ['classifier']
        },
        role: baseAgent.role ?? 'judge',
        loop: run.loopId
      },
      facts,
      now
    })
  })

const triggerRunClassificationsInWithSnapshots = (
  tx: Transaction,
  run: ClassificationTriggerRun,
  options: TriggerRunClassificationsOptions,
  precomputedSnapshots: ReadonlyMap<string, ClassificationInputResult> | undefined,
  preResolvedArm?: { readonly loaded: true; readonly arm: ClassifierExperimentArmResolution | undefined }
): Effect.Effect<readonly RunClassificationTriggerResult[], Error> =>
  Effect.gen(function* () {
    const { classifiers: targets, workspaceRules, teamRules } = yield* resolveAdmissionClassifiers(tx, run)

    const modelTargets = targets.filter(classifier => {
      const modelStage = modelStageOf(classifier)

      if (modelStage === undefined) return false

      if (options.skipDiffInputs === true && declaresDiffInputs(modelStage)) return false

      return true
    })

    if (modelTargets.length === 0) return []

    const now = options.now ?? (yield* currentDate)
    const { facts, labels } = yield* admissionFactsForRun(tx, run)
    const taskCorrections = run.taskId === null ? undefined : yield* readLatestTaskCorrections(tx, run.taskId)
    const visibilityPartition = yield* resolveVisibilityPartition(tx, run)

    let armLoaded = preResolvedArm !== undefined
    let classifierArm = preResolvedArm?.arm
    let choiceArm = classifierArm === undefined ? undefined : toClassifierChoiceRecordArm(classifierArm)

    const getClassifierArm = () =>
      Effect.gen(function* () {
        if (!armLoaded) {
          classifierArm = yield* resolveClassifierArmForRun(tx, run, facts, now)
          choiceArm = classifierArm === undefined ? undefined : toClassifierChoiceRecordArm(classifierArm)
          armLoaded = true
        }

        return classifierArm
      })

    const results: RunClassificationTriggerResult[] = []
    let resolvedRedact = options.redact
    let redactLoaded = options.redact !== undefined || options.resolveRedact === undefined

    for (const classifier of modelTargets) {
      const modelStage = modelStageOf(classifier)

      if (modelStage === undefined) continue

      const correction = taskCorrections?.get(classifier.id)

      const taskInput =
        labels === undefined && correction === undefined ? undefined : toClassifyTaskInput(labels ?? [], correction)

      const nonModelStages = classifier.stages.filter(stage => stage.kind !== 'model')
      const precheck = classify({ ...classifier, stages: nonModelStages }, facts, taskInput)

      if (precheck.value.status === 'known') {
        results.push({
          classifierId: classifier.id,
          classifierName: classifier.name,
          action: 'skipped_decided'
        })
        continue
      }

      const activeClassifierArm = yield* getClassifierArm()

      let snapshot = precomputedSnapshots?.get(classifier.id)

      if (snapshot === undefined) {
        if (!redactLoaded && options.resolveRedact !== undefined) {
          resolvedRedact = yield* options.resolveRedact()
          redactLoaded = true
        }

        snapshot = yield* classificationInput(tx, run, classifier, {
          ...options,
          ...(activeClassifierArm === undefined
            ? undefined
            : { neighbourExamples: activeClassifierArm.neighbourExamples !== 'off' }),
          ...(resolvedRedact === undefined ? undefined : { redact: resolvedRedact })
        })
      }

      const existing = yield* tx
        .select()
        .from(runClassifications)
        .where(
          and(
            eq(runClassifications.runId, run.id),
            eq(runClassifications.classifierId, classifier.id),
            eq(runClassifications.inputHash, snapshot.inputHash)
          )
        )
        .limit(1)

      if (existing[0] !== undefined) {
        results.push(
          yield* reclassifyExistingRow(tx, {
            run,
            classifier,
            modelStage,
            existingRow: existing[0],
            snapshot,
            visibilityPartition,
            workspaceRules,
            teamRules,
            arm: choiceArm,
            now
          })
        )
        continue
      }

      const [cached] = yield* tx
        .select()
        .from(classifierModelCache)
        .where(
          and(
            eq(classifierModelCache.classifierId, classifier.id),
            eq(classifierModelCache.classifierRevision, classifier.revision),
            eq(classifierModelCache.visibilityPartition, visibilityPartition),
            eq(classifierModelCache.inputHash, snapshot.inputHash)
          )
        )
        .limit(1)

      if (cached !== undefined) {
        const [inserted] = yield* tx
          .insert(runClassifications)
          .values({
            id: createId(),
            workspaceId: run.workspaceId,
            runId: run.id,
            classifierId: classifier.id,
            classifierName: classifier.name,
            classifierRevision: classifier.revision,
            inputHash: snapshot.inputHash,
            baseInputHash: snapshot.baseInputHash,
            headSha: snapshot.headSha ?? null,
            excerpt: snapshot.excerpt,
            mode: modelStage.mode,
            stepAttemptId: null,
            status: cached.status === 'tags' ? 'tags' : 'unknown',
            tagsJson: cached.status === 'tags' ? cached.tagsJson : null,
            unknownReason: cached.status === 'unsure' ? 'unsure' : null,
            reason: cached.reason,
            tentativeTagsJson: cached.tentativeTagsJson,
            model: cached.model,
            at: now,
            createdAt: now,
            updatedAt: now
          })
          .onConflictDoNothing({
            target: [runClassifications.runId, runClassifications.classifierId, runClassifications.inputHash]
          })
          .returning()

        if (inserted !== undefined) {
          results.push({
            classifierId: classifier.id,
            classifierName: classifier.name,
            action: 'cache_hit',
            inputHash: snapshot.inputHash,
            row: inserted
          })
          continue
        }

        const [raced] = yield* tx
          .select()
          .from(runClassifications)
          .where(
            and(
              eq(runClassifications.runId, run.id),
              eq(runClassifications.classifierId, classifier.id),
              eq(runClassifications.inputHash, snapshot.inputHash)
            )
          )
          .limit(1)

        if (raced !== undefined) {
          results.push(
            yield* reclassifyExistingRow(tx, {
              run,
              classifier,
              modelStage,
              existingRow: raced,
              snapshot,
              visibilityPartition,
              workspaceRules,
              teamRules,
              arm: choiceArm,
              now
            })
          )
        }

        continue
      }

      const [pendingRow] = yield* tx
        .insert(runClassifications)
        .values({
          id: createId(),
          workspaceId: run.workspaceId,
          runId: run.id,
          classifierId: classifier.id,
          classifierName: classifier.name,
          classifierRevision: classifier.revision,
          inputHash: snapshot.inputHash,
          baseInputHash: snapshot.baseInputHash,
          headSha: snapshot.headSha ?? null,
          excerpt: snapshot.excerpt,
          mode: modelStage.mode,
          stepAttemptId: null,
          status: 'pending',
          tagsJson: null,
          unknownReason: null,
          reason: null,
          tentativeTagsJson: null,
          model: null,
          at: now,
          createdAt: now,
          updatedAt: now
        })
        .onConflictDoNothing({
          target: [runClassifications.runId, runClassifications.classifierId, runClassifications.inputHash]
        })
        .returning()

      if (pendingRow === undefined) {
        const [raced] = yield* tx
          .select()
          .from(runClassifications)
          .where(
            and(
              eq(runClassifications.runId, run.id),
              eq(runClassifications.classifierId, classifier.id),
              eq(runClassifications.inputHash, snapshot.inputHash)
            )
          )
          .limit(1)

        if (raced !== undefined) {
          results.push(
            yield* reclassifyExistingRow(tx, {
              run,
              classifier,
              modelStage,
              existingRow: raced,
              snapshot,
              visibilityPartition,
              workspaceRules,
              teamRules,
              arm: choiceArm,
              now
            })
          )
        }

        continue
      }

      results.push(
        yield* enqueueAndLinkRow(tx, {
          run,
          classifier,
          row: pendingRow,
          snapshot,
          workspaceRules,
          teamRules,
          arm: choiceArm,
          now
        })
      )
    }

    return results
  })

/**
 * Triggers model-stage Classifier evaluations for a Run at admission or after a head update.
 * - Takes active Classifiers (Team shadows Workspace) referenced by any Agent Rule of the Run's
 *   Owners whose `match.loop` is unset or equals `run.loopId` (does not evaluate `agent`, `role`, or `facts`).
 * - Skips any Classifier whose `human` or `static` stage already decides from known Facts.
 * - Reuses existing `run_classifications` rows for `(runId, classifierId, inputHash)` only when the revision matches;
 *   if the Classifier revision bumped, re-evaluates in-place (checking cache for the new revision first).
 * - Reuses `classifier_model_cache` hits for `(classifierId, classifierRevision, visibilityPartition, inputHash)`.
 * - On miss, enqueues ONE parallel toolless `classifier` StepAttempt (`checkout: 'none'`).
 * - Never stores `promptText` in `run_classifications` or `classifier_model_cache`.
 */
export const triggerRunClassificationsIn = (
  tx: Transaction,
  run: ClassificationTriggerRun,
  options: TriggerRunClassificationsOptions = {}
): Effect.Effect<readonly RunClassificationTriggerResult[], Error> =>
  triggerRunClassificationsInWithSnapshots(tx, run, options, undefined)

/**
 * Loads `runId` and triggers model-stage Classifier evaluations (for head updates or background jobs).
 * Computes `classificationInput` (including external forge `diffPatches` I/O) OUTSIDE `db.transaction`
 * so no DB transaction is ever held open across forge HTTP requests.
 */
export const triggerRunClassificationsForRun = (
  db: KitmanDbValue,
  runId: string,
  options: TriggerRunClassificationsOptions = {}
): Effect.Effect<readonly RunClassificationTriggerResult[], Error> =>
  Effect.gen(function* () {
    const [run] = yield* db.select().from(runs).where(eq(runs.id, runId)).limit(1)

    if (run === undefined) return []

    const now = options.now ?? (yield* currentDate)
    const { classifiers: targets } = yield* resolveAdmissionClassifiers(db, run)

    const modelTargets = targets.filter(classifier => {
      const modelStage = modelStageOf(classifier)

      if (modelStage === undefined) return false

      if (options.skipDiffInputs === true && declaresDiffInputs(modelStage)) return false

      return true
    })

    if (modelTargets.length === 0) return []

    const { facts, labels } = yield* admissionFactsForRun(db, run)
    const taskCorrections = run.taskId === null ? undefined : yield* readLatestTaskCorrections(db, run.taskId)

    let armLoaded = false
    let classifierArm: ClassifierExperimentArmResolution | undefined

    const precomputedSnapshots = new Map<string, ClassificationInputResult>()
    let resolvedRedact = options.redact
    let redactLoaded = options.redact !== undefined || options.resolveRedact === undefined

    for (const classifier of modelTargets) {
      const correction = taskCorrections?.get(classifier.id)

      const taskInput =
        labels === undefined && correction === undefined ? undefined : toClassifyTaskInput(labels ?? [], correction)

      const nonModelStages = classifier.stages.filter(stage => stage.kind !== 'model')
      const precheck = classify({ ...classifier, stages: nonModelStages }, facts, taskInput)

      if (precheck.value.status === 'known') continue

      if (!armLoaded) {
        classifierArm = yield* db.transaction(tx => resolveClassifierArmForRun(tx, run, facts, now))
        armLoaded = true
      }

      if (!redactLoaded && options.resolveRedact !== undefined) {
        resolvedRedact = yield* options.resolveRedact()
        redactLoaded = true
      }

      precomputedSnapshots.set(
        classifier.id,
        yield* classificationInput(db, run, classifier, {
          ...options,
          now,
          ...(classifierArm === undefined
            ? undefined
            : { neighbourExamples: classifierArm.neighbourExamples !== 'off' }),
          ...(resolvedRedact === undefined ? undefined : { redact: resolvedRedact })
        })
      )
    }

    return yield* db.transaction(tx =>
      triggerRunClassificationsInWithSnapshots(
        tx,
        run,
        {
          ...options,
          now,
          forges: undefined,
          ...(resolvedRedact === undefined ? undefined : { redact: resolvedRedact })
        },
        precomputedSnapshots,
        armLoaded ? { loaded: true, arm: classifierArm } : undefined
      )
    )
  })
