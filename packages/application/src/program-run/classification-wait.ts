import {
  agentRuleClassifierNames,
  agentRuleMatches,
  choiceLaunch,
  choiceNeedsAcceptance,
  choicesThatCanRun,
  classify,
  ClassifierNeeds,
  classifierResultToFactValue,
  compareClaimOrder,
  firstChoice,
  harnessesThatCanRun,
  offeredChoice,
  resolveAgentRules,
  type AgentChoice,
  type AgentEffort,
  type ChoiceRecordArm,
  type ChoiceRecordClassifier,
  type Classifier,
  type ClassifierWaitOutcome,
  type FactSnapshot,
  type FactValue,
  type LeftOutChoice,
  type ModelProfile,
  type ResolvedAgentWithProvenance,
  type ResolvedRuleCandidate
} from '@kitman/core'
import { claimRankOf } from '@kitman/core/run-queue'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import { kitVersions, runClassifications, runs, stepAttempts, workUnits, type ProgramStepLaunch } from '@kitman/db'
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { listAgentRules } from '../agent-rule'
import { listClassifiers } from '../classifier'
import { matchLiveExperiment, resolveLiveTrafficExperimentIn } from '../experiment'
import { ApplicationError } from '../errors'
import { ownerKitSkillNames, resolveProgramAgentWithProvenance } from '../loop-catalog'
import { listModelProfiles } from '../model-profile'
import type { Transaction } from '../program-journal'
import { runPlatform, worksInProject } from '../project-platform'
import { claimantsOf, onlineRunnersOf } from '../runner-fit'
import { readSubscriptionsBlockedBy } from '../subscription-policy'
import { readLatestTaskCorrections, toClassifyTaskInput } from '../task-classifier-corrections'
import { rootRunCreatedAt } from './agent-step-unit'
import { buildChoiceRecord } from './choice-record'
import { readRunClassificationForStep } from './classifier-step'
import {
  applyLiveTrafficArmIn,
  loadWorkspaceModelRoutingPolicy,
  resolveRunStepRouting,
  routedThatCanRun
} from './model-routing'
import { launchNeed, liveHolds, passedOver, stepChoices, stepNeeds } from './quota-wait'
import { runRequester } from './shared'

export type ClassificationWaitClassifierEntry = NonNullable<
  ProgramStepLaunch['classificationWait']
>['classifiers'][number]

export type ClassificationWaitState = NonNullable<ProgramStepLaunch['classificationWait']>

export type ClassificationAttemptAvailability = 'running' | 'claimable' | 'held' | 'no_runner' | 'failed' | 'completed'

export interface WaitingStepCandidate {
  readonly id: string
  readonly createdAt: Date
  readonly rootRunCreatedAt: Date
}

type StoredClassificationRow = typeof runClassifications.$inferSelect

const wakeWorkspace = (tx: Pick<Transaction, 'execute'>, workspaceId: string) =>
  tx.execute(
    sql`SELECT pg_notify('kitman_work_signal_fanout', json_build_object('workspaceId', ${workspaceId}::text)::text)`
  )

const isClassificationAhead = (
  classifierUnit: {
    readonly id: string
    readonly claimRank: number
    readonly overdueSince: Date | string | null
    readonly createdAt: Date | string
    readonly rootRunCreatedAt: Date | string
  },
  waitingStep: {
    readonly id: string
    readonly createdAt: Date | string
    readonly rootRunCreatedAt: Date | string
  }
): boolean =>
  compareClaimOrder(
    {
      rank: claimRankOf(classifierUnit.claimRank, false),
      ...(classifierUnit.overdueSince === null ? undefined : { overdueSince: toDate(classifierUnit.overdueSince) }),
      priority: 0,
      urgency: 0,
      rootRunCreatedAt: toDate(classifierUnit.rootRunCreatedAt),
      createdAt: toDate(classifierUnit.createdAt),
      id: classifierUnit.id
    },
    {
      rank: claimRankOf(0, false),
      priority: 0,
      urgency: 0,
      rootRunCreatedAt: toDate(waitingStep.rootRunCreatedAt),
      createdAt: toDate(waitingStep.createdAt),
      id: waitingStep.id
    }
  ) < 0

/**
 * Inspects whether a pending classification StepAttempt should still be waited for at `now`.
 * Uses the exact same `offeredChoice` / `harnessesThatCanRun` / `claimantsOf` rules a claim uses
 * (free slots are NOT required).
 */
export const inspectClassificationStepState = (
  tx: Transaction,
  input: {
    readonly classificationStepAttemptId: string
    readonly now: Date
    readonly waitingStep?: WaitingStepCandidate | undefined
  }
): Effect.Effect<ClassificationAttemptAvailability, Error> =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select({
        attempt: stepAttempts,
        unit: workUnits,
        projectPlatform: runPlatform,
        sandbox: runs.sandbox,
        workspaceId: runs.workspaceId,
        teamId: runs.teamId,
        requestedByUserId: runRequester,
        heldFor: kitVersions.deployedForUserId,
        heldIn: kitVersions.workspaceId
      })
      .from(stepAttempts)
      .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))
      .innerJoin(runs, eq(runs.id, stepAttempts.runId))
      .leftJoin(kitVersions, and(eq(kitVersions.id, runs.kitVersionId), eq(kitVersions.status, 'dev')))
      .where(eq(stepAttempts.id, input.classificationStepAttemptId))
      .limit(1)

    if (row === undefined) return 'failed'

    const { attempt, unit } = row

    if (attempt.status === 'completed') return 'completed'

    if (attempt.status === 'failed' || attempt.status === 'canceled') return 'failed'

    if (unit.status !== 'active') return 'failed'

    const isLeased = unit.leaseId !== null && (unit.leaseExpiresAt === null || unit.leaseExpiresAt > input.now)

    if (isLeased) return 'running'

    if (attempt.status !== 'waiting' || attempt.launchJson === null) return 'failed'

    const launch = attempt.launchJson

    const online = yield* onlineRunnersOf(tx, {
      workspaceId: row.workspaceId,
      teamIds: row.teamId === null ? [] : [row.teamId],
      now: input.now
    })

    if (online.length === 0) return 'no_runner'

    const projectPlatform = worksInProject(attempt) ? row.projectPlatform : null
    const subscriptionsBlockedBy = yield* readSubscriptionsBlockedBy(tx, attempt)

    const runAccess = {
      teamId: row.teamId,
      requestedByUserId: row.requestedByUserId,
      subscriptionsBlockedBy,
      heldFor: row.heldFor,
      heldIn: row.heldIn
    }

    const needs = stepNeeds(launch, projectPlatform, {
      requestedByUserId: row.requestedByUserId,
      subscriptionsBlockedBy,
      sandbox: row.sandbox
    })

    const allChoices = stepChoices(launch)
    const eligibleChoices = choicesThatCanRun(allChoices, needs)

    if (eligibleChoices.length === 0) return 'no_runner'

    const claimants = claimantsOf(
      online,
      runAccess,
      launchNeed({
        requestedByUserId: row.requestedByUserId,
        subscriptionsBlockedBy,
        launch,
        choices: eligibleChoices,
        repoBindingId: attempt.repoBindingId,
        projectPlatform,
        runSandbox: row.sandbox
      })
    )

    if (claimants.length === 0) return 'no_runner'

    const holds = yield* liveHolds(
      tx,
      claimants.map(runner => runner.id),
      input.now
    )

    const passed = passedOver(launch, input.now)
    let hasClaimable = false
    let hasHeldToollessChoice = false

    for (const runner of claimants) {
      const runnable = harnessesThatCanRun(runner.capabilities, needs)
      const onlyHolds = holds.filter(hold => hold.runnerId === runner.id)
      const runnerHolds = [...onlyHolds, ...passed]

      if (offeredChoice(runnable, allChoices, runnerHolds, runner.disabledModels) !== undefined) {
        hasClaimable = true
        break
      }

      if (onlyHolds.length > 0 && offeredChoice(runnable, allChoices, passed, runner.disabledModels) !== undefined) {
        hasHeldToollessChoice = true
      }
    }

    if (hasClaimable) {
      if (input.waitingStep !== undefined && !isClassificationAhead(unit, input.waitingStep)) {
        return 'no_runner'
      }

      return 'claimable'
    }

    return hasHeldToollessChoice ? 'held' : 'no_runner'
  })

const buildClassifierProvenance = (
  classifier: Classifier,
  result: ReturnType<typeof classify>,
  entry: {
    readonly inputHash?: string | undefined
    readonly headSha?: string | undefined
    readonly waitOutcome?: ClassifierWaitOutcome | undefined
    readonly exampleIds?: readonly string[] | undefined
    readonly arm?: ChoiceRecordArm | undefined
  },
  stored: StoredClassificationRow | undefined
): ChoiceRecordClassifier => {
  const headSha = entry.headSha ?? stored?.headSha ?? undefined

  return {
    classifierId: classifier.id,
    revision: classifier.revision,
    ...(result.stage === undefined ? undefined : { stage: result.stage }),
    tags:
      result.value.status === 'unknown'
        ? ('unknown' as const)
        : Array.isArray(result.value.value)
          ? [...result.value.value]
          : [result.value.value],
    reasons: result.reasons.map(reason => ({ ...reason })),
    ...(entry.inputHash === undefined ? undefined : { inputHash: entry.inputHash }),
    ...(stored?.model == null ? undefined : { model: stored.model }),
    ...(stored?.tentativeTagsJson == null ? undefined : { tentativeTags: [...stored.tentativeTagsJson] }),
    ...(headSha === undefined ? undefined : { headSha }),
    ...(entry.waitOutcome === undefined ? undefined : { waitOutcome: entry.waitOutcome }),
    ...(entry.exampleIds === undefined || entry.exampleIds.length === 0
      ? undefined
      : { exampleIds: [...entry.exampleIds] }),
    ...(entry.arm === undefined ? undefined : { arm: entry.arm })
  }
}

const modelResultFromRow = (
  classifier: Classifier,
  stored: StoredClassificationRow | undefined
):
  | {
      readonly mode: 'live' | 'shadow'
      readonly status: 'pending' | 'tags' | 'unknown'
      readonly tags?: readonly string[]
      readonly unknownReason?: 'unsure' | 'invalid_output' | 'step_failed'
      readonly reason?: string
      readonly tentativeTags?: readonly string[]
      readonly model?: string
    }
  | undefined => {
  const modelStage = classifier.stages.find(stage => stage.kind === 'model')

  if (modelStage === undefined || stored === undefined) return undefined

  return {
    mode: modelStage.mode,
    status: stored.status,
    ...(stored.tagsJson === null ? undefined : { tags: stored.tagsJson }),
    ...(stored.unknownReason === null ? undefined : { unknownReason: stored.unknownReason }),
    ...(stored.reason === null ? undefined : { reason: stored.reason }),
    ...(stored.tentativeTagsJson === null ? undefined : { tentativeTags: stored.tentativeTagsJson }),
    ...(stored.model === null ? undefined : { model: stored.model })
  }
}

const stripTagFacts = (facts: FactSnapshot): FactSnapshot =>
  Object.fromEntries(Object.entries(facts).filter(([name]) => !name.startsWith('tag.')))

const waitBudgetExpired = (
  launch: Pick<ProgramStepLaunch, 'timeoutMillis'>,
  waitState: Pick<ClassificationWaitState, 'startedAt'>,
  now: Date
): boolean => {
  if (launch.timeoutMillis === undefined) return false
  const startedMs = Date.parse(waitState.startedAt)

  if (!Number.isFinite(startedMs)) return false

  return startedMs + launch.timeoutMillis <= now.getTime()
}

const resolveChoicesForAttempt = (
  tx: Transaction,
  input: {
    readonly run: typeof runs.$inferSelect
    readonly agentId: string
    readonly role: string
    readonly stepKey: string
    readonly domain?: ProgramStepLaunch['domain']
    readonly isToolless: boolean
    readonly effectiveAgent: ResolvedAgentWithProvenance['agent'] | undefined
    readonly ruleResolution: ReturnType<typeof resolveAgentRules>
    readonly hasRunOverride: boolean
  }
) =>
  Effect.gen(function* () {
    const { run, agentId, role, isToolless, effectiveAgent, ruleResolution, hasRunOverride } = input
    const needs = isToolless ? ClassifierNeeds : {}

    const routed = yield* resolveRunStepRouting(tx, {
      run,
      agent: effectiveAgent,
      agentId,
      role,
      explicitDomain: input.domain,
      ...(isToolless ? { needs: ClassifierNeeds } : undefined)
    })

    const ruleLeftOut: LeftOutChoice[] = []

    const resolved = yield* Effect.gen(function* () {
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
            agentId,
            {
              choices: accepted.map(candidate => candidate.choice),
              provenance: {
                ...routed.provenance,
                source: 'workspace-override',
                ...(ruleResolution.effort === undefined ? undefined : { effort: ruleResolution.effort })
              },
              leftOut: ruleLeftOut
            },
            needs
          )

          const remainingCandidates = [...accepted]

          const runnableCandidates: ResolvedRuleCandidate[] = ruleResult.choices.flatMap(choice => {
            const matchedIndex = remainingCandidates.findIndex(
              candidate =>
                candidate.choice.harness === choice.harness &&
                candidate.choice.model === choice.model &&
                candidate.choice.effort === choice.effort
            )

            if (matchedIndex === -1) return []
            const [matched] = remainingCandidates.splice(matchedIndex, 1)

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

      const mergedLeftOut: readonly LeftOutChoice[] =
        ruleLeftOut.length === 0
          ? routed.leftOut
          : [
              ...ruleLeftOut,
              ...routed.leftOut.filter(
                entry => !ruleLeftOut.some(({ harness, model }) => harness === entry.harness && model === entry.model)
              )
            ]

      const result = yield* routedThatCanRun(agentId, { ...routed, leftOut: mergedLeftOut }, needs)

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
    })

    const metadata = run.triggerJson.metadata

    const harnessOverride =
      RuntimeType.isString(metadata.harnessOverride) && metadata.harnessOverride.trim() !== ''
        ? metadata.harnessOverride.trim()
        : undefined

    const modelOverride =
      RuntimeType.isString(metadata.modelOverride) && metadata.modelOverride.trim() !== ''
        ? metadata.modelOverride.trim()
        : undefined

    const primaryChoice = resolved.choices[0]

    const choices =
      !hasRunOverride || primaryChoice === undefined
        ? resolved.choices
        : [
            {
              ...primaryChoice,
              ...(harnessOverride === undefined ? undefined : { harness: harnessOverride }),
              ...(modelOverride === undefined ? undefined : { model: modelOverride })
            }
          ]

    return {
      ...resolved,
      choices,
      ruleEffortApplied: ruleResolution.effort !== undefined && resolved.ruleCandidates === undefined
    }
  }).pipe(
    Effect.mapError(error =>
      error instanceof ApplicationError
        ? error
        : new ApplicationError(
            'step_refused',
            `Failed to resolve routing for Step "${input.stepKey}": ${error.message}`
          )
    )
  )

/**
 * Maps a completed `run_classifications` row to its waited `ClassifierWaitOutcome`.
 * A valid `unsure` answer is a completed classification outcome, not a failure.
 */
export const waitedOutcomeForClassification = (
  stored: { readonly status: 'pending' | 'tags' | 'unknown'; readonly unknownReason: string | null } | undefined
): ClassifierWaitOutcome =>
  stored?.status === 'tags' || (stored?.status === 'unknown' && stored.unknownReason === 'unsure') ? 'waited' : 'failed'

/**
 * Re-evaluates a locked waiting StepAttempt whose `waitingFor` is set.
 * - If another referenced model-stage Classifier is still pending and waitable (and the Step's wait budget has not
 *   passed), updates `waitingFor` to that Classifier and keeps waiting.
 * - Otherwise clears `waitingFor`, writes the final `ChoiceRecord` (with `waitOutcome`, `inputHash`, `model`,
 *   `tentativeTags`, `headSha`) and resolved `launchJson`, clears `workUnits.wakeAt`, and wakes the Workspace's Runners.
 */
export const resolveWaitingStepIn = (
  tx: Transaction,
  attempt: typeof stepAttempts.$inferSelect,
  settled: { readonly classificationStepAttemptId: string; readonly outcome: ClassifierWaitOutcome } | undefined,
  now: Date
): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    const launch = attempt.launchJson

    if (attempt.status !== 'waiting' || attempt.waitingFor === null || launch === null) return false

    const waitState = launch.classificationWait

    if (waitState === undefined) {
      yield* tx.update(stepAttempts).set({ waitingFor: null, updatedAt: now }).where(eq(stepAttempts.id, attempt.id))
      yield* tx.update(workUnits).set({ wakeAt: null, updatedAt: now }).where(eq(workUnits.id, attempt.id))
      yield* wakeWorkspace(tx, attempt.workspaceId)

      return true
    }

    const timedOut = waitBudgetExpired(launch, waitState, now)

    const updatedEntries: ClassificationWaitClassifierEntry[] = waitState.classifiers.map(entry => {
      if (
        settled !== undefined &&
        entry.classificationStepAttemptId === settled.classificationStepAttemptId &&
        entry.waitOutcome === undefined
      ) {
        return { ...entry, waitOutcome: settled.outcome }
      }

      return entry
    })

    let nextWaitingFor: string | null = null
    let cachedRootRunCreatedAt: Date | undefined

    const getRootRunCreatedAt = () =>
      Effect.gen(function* () {
        if (cachedRootRunCreatedAt !== undefined) return cachedRootRunCreatedAt

        const [root] = yield* tx
          .select({ createdAt: sql<Date>`(${rootRunCreatedAt(attempt.runId)})` })
          .from(runs)
          .where(eq(runs.id, attempt.runId))
          .limit(1)

        cachedRootRunCreatedAt = root?.createdAt ?? attempt.createdAt

        return cachedRootRunCreatedAt
      })

    for (let index = 0; index < updatedEntries.length; index++) {
      const entry = updatedEntries[index]

      if (entry === undefined || entry.waitOutcome !== undefined || entry.classificationStepAttemptId === undefined) {
        continue
      }

      if (timedOut) {
        updatedEntries[index] = { ...entry, waitOutcome: 'time_budget' }
        continue
      }

      const availability = yield* inspectClassificationStepState(tx, {
        classificationStepAttemptId: entry.classificationStepAttemptId,
        now,
        waitingStep: {
          id: attempt.id,
          createdAt: attempt.createdAt,
          rootRunCreatedAt: yield* getRootRunCreatedAt()
        }
      })

      if (availability === 'running' || availability === 'claimable') {
        nextWaitingFor = entry.classificationStepAttemptId
        break
      }

      if (availability === 'completed') {
        const stored =
          entry.inputHash === undefined
            ? undefined
            : yield* readRunClassificationForStep(tx, {
                runId: attempt.runId,
                classifierId: entry.classifierId,
                classifierRevision: entry.classifierRevision,
                inputHash: entry.inputHash,
                baseInputHash: entry.baseInputHash,
                headSha: entry.headSha,
                usesDiffExcerpt: entry.usesDiffExcerpt
              })

        updatedEntries[index] = {
          ...entry,
          waitOutcome: waitedOutcomeForClassification(stored)
        }
        continue
      }

      updatedEntries[index] = {
        ...entry,
        waitOutcome: availability
      }
    }

    const nextWaitState: ClassificationWaitState = {
      ...waitState,
      classifiers: updatedEntries
    }

    if (nextWaitingFor !== null) {
      yield* tx
        .update(stepAttempts)
        .set({
          waitingFor: nextWaitingFor,
          launchJson: { ...launch, classificationWait: nextWaitState },
          updatedAt: now
        })
        .where(eq(stepAttempts.id, attempt.id))

      return false
    }

    const [run] = yield* tx.select().from(runs).where(eq(runs.id, attempt.runId)).limit(1)

    if (run === undefined) {
      yield* tx.update(stepAttempts).set({ waitingFor: null, updatedAt: now }).where(eq(stepAttempts.id, attempt.id))
      yield* tx.update(workUnits).set({ wakeAt: null, updatedAt: now }).where(eq(workUnits.id, attempt.id))

      return true
    }

    const resolvedAgent = yield* resolveProgramAgentWithProvenance(tx, {
      workspaceId: run.workspaceId,
      teamId: run.teamId ?? undefined,
      pinnedVersionId: run.kitVersionId,
      agent: launch.agentId
    })

    const agent = resolvedAgent?.agent
    const workspaceRules = (yield* listAgentRules(tx, { workspaceId: run.workspaceId })).items

    const teamRules =
      run.teamId === null ? [] : (yield* listAgentRules(tx, { workspaceId: run.workspaceId, teamId: run.teamId })).items

    const target = {
      agent: {
        id: launch.agentId,
        extendsChain: resolvedAgent?.extendsChain ?? [launch.agentId]
      },
      role: launch.role,
      loop: run.loopId
    }

    const availableClassifiers = (yield* listClassifiers(tx, {
      workspaceId: run.workspaceId,
      ...(run.teamId === null ? undefined : { teamId: run.teamId })
    })).items

    const baseFacts = stripTagFacts(launch.facts ?? {})
    const labelsEntry = baseFacts['task.labels']

    const baseLabels =
      labelsEntry !== undefined && labelsEntry.status === 'known' && Array.isArray(labelsEntry.value)
        ? labelsEntry.value
        : undefined

    const taskCorrections = run.taskId === null ? undefined : yield* readLatestTaskCorrections(tx, run.taskId)
    const entryById = new Map(updatedEntries.map(entry => [entry.classifierId, entry]))
    const referencedClassifiers = new Set<string>()

    for (const rule of [...workspaceRules, ...teamRules]) {
      if (rule.match.facts === undefined) continue

      if (!agentRuleMatches(rule.match, target)) continue

      for (const name of agentRuleClassifierNames(rule.match)) referencedClassifiers.add(name)
    }

    const classifiedFacts: Record<string, FactValue> = {}
    const classifierRecords: ChoiceRecordClassifier[] = []

    for (const classifier of availableClassifiers) {
      if (!referencedClassifiers.has(classifier.name)) continue

      const entry = entryById.get(classifier.id)
      const correction = taskCorrections?.get(classifier.id)

      const taskInput =
        baseLabels === undefined && correction === undefined
          ? undefined
          : toClassifyTaskInput(baseLabels ?? [], correction)

      const stored =
        entry !== undefined &&
        entry.inputHash !== undefined &&
        entry.waitOutcome !== 'time_budget' &&
        entry.waitOutcome !== 'not_needed'
          ? yield* readRunClassificationForStep(tx, {
              runId: run.id,
              classifierId: entry.classifierId,
              classifierRevision: entry.classifierRevision,
              inputHash: entry.inputHash,
              baseInputHash: entry.baseInputHash,
              headSha: entry.headSha,
              usesDiffExcerpt: entry.usesDiffExcerpt
            })
          : undefined

      const result = classify(classifier, baseFacts, taskInput, modelResultFromRow(classifier, stored))

      classifiedFacts[`tag.${classifier.name}`] = classifierResultToFactValue(result)
      classifierRecords.push(
        buildClassifierProvenance(
          classifier,
          result,
          {
            inputHash: entry?.inputHash,
            headSha: entry?.headSha,
            waitOutcome: entry?.waitOutcome,
            exampleIds: entry?.exampleIds,
            arm: entry?.arm
          },
          stored
        )
      )
    }

    const evalFacts: FactSnapshot =
      Object.keys(classifiedFacts).length === 0 ? baseFacts : { ...baseFacts, ...classifiedFacts }

    const profiles: readonly ModelProfile[] = (yield* listModelProfiles(tx, {
      workspaceId: run.workspaceId,
      ...(run.teamId === null ? undefined : { teamId: run.teamId })
    })).items

    const hasSkillRule = [...workspaceRules, ...teamRules].some(rule => rule.set.skills !== undefined)

    const providedSkills = hasSkillRule
      ? new Set(
          yield* ownerKitSkillNames(tx, {
            workspaceId: run.workspaceId,
            teamId: run.teamId ?? undefined
          })
        )
      : undefined

    const ruleResolution = resolveAgentRules({
      target,
      workspaceRules,
      teamRules,
      profiles,
      facts: evalFacts,
      baseEffort: agent?.effort,
      baseSkills: agent?.skills,
      baseInstructions: agent?.instructions,
      ...(providedSkills === undefined ? undefined : { providedSkills })
    })

    if (ruleResolution.missingProfiles.length > 0)
      return yield* new ApplicationError(
        'model_profile_missing',
        `Model Profile(s) not found for Step "${attempt.stepKey}": ${ruleResolution.missingProfiles.join(', ')}.`
      )

    const effectiveAgent = {
      id: launch.agentId,
      ...agent,
      ...(ruleResolution.effort === undefined ? undefined : { effort: ruleResolution.effort }),
      ...(ruleResolution.skills === undefined ? undefined : { skills: ruleResolution.skills }),
      ...(ruleResolution.instructions === undefined ? undefined : { instructions: ruleResolution.instructions })
    }

    const hasOverride = waitState.hasRunOverride === true
    const isToolless = launch.toolless === true

    const resolved = yield* resolveChoicesForAttempt(tx, {
      run,
      agentId: launch.agentId,
      role: launch.role,
      stepKey: attempt.stepKey,
      domain: launch.domain,
      isToolless,
      effectiveAgent,
      ruleResolution,
      hasRunOverride: hasOverride
    })

    const liveTraffic =
      hasOverride || launch.arm !== undefined
        ? undefined
        : yield* resolveLiveTrafficExperimentIn(tx, {
            workspaceId: run.workspaceId,
            teamId: run.teamId,
            runId: run.id,
            taskId: run.taskId,
            stepKey: attempt.stepKey,
            personId: RuntimeType.isString(run.triggerJson.metadata.requestedByUserId)
              ? run.triggerJson.metadata.requestedByUserId
              : null,
            target,
            facts: evalFacts,
            now
          })

    const liveApplied =
      liveTraffic === undefined
        ? undefined
        : yield* applyLiveTrafficArmIn(tx, {
            workspaceId: run.workspaceId,
            experimentId: liveTraffic.experimentId,
            arm: liveTraffic.effectiveArm,
            agent: target.agent,
            agentId: launch.agentId,
            role: launch.role,
            loop: run.loopId,
            choices: resolved.choices,
            routing: resolved.routing,
            ruleCandidates: resolved.ruleCandidates,
            effort: effectiveAgent.effort,
            skills: effectiveAgent.skills,
            instructions: ruleResolution.instructions,
            ...(isToolless ? { needs: ClassifierNeeds } : undefined)
          })

    const finalChoices = liveApplied?.choices ?? resolved.choices
    const finalRouting = liveApplied?.routing ?? resolved.routing
    const finalRuleCandidates = liveApplied?.ruleCandidates ?? resolved.ruleCandidates
    const finalSkills = liveApplied?.skills ?? effectiveAgent.skills
    const finalInstructions = liveApplied?.instructions ?? ruleResolution.instructions

    const experimentArm =
      liveTraffic !== undefined
        ? liveApplied?.armUnavailable === true
          ? { ...liveTraffic.choiceRecordArm, unavailableReason: 'arm_unavailable' as const }
          : liveTraffic.choiceRecordArm
        : (launch.arm ??
          (yield* matchLiveExperiment(tx, {
            workspaceId: run.workspaceId,
            teamId: run.teamId,
            target,
            facts: evalFacts
          })))

    const choiceRecord = buildChoiceRecord({
      agentId: launch.agentId,
      resolved:
        resolved.ruleEffortApplied && resolvedAgent !== undefined
          ? { ...resolvedAgent, agent: effectiveAgent }
          : resolvedAgent,
      choices: finalChoices,
      routing: finalRouting,
      hasRunOverride: hasOverride,
      ruleCandidates: hasOverride ? undefined : finalRuleCandidates,
      rules: hasOverride ? undefined : resolved.rules,
      profiles: hasOverride ? undefined : resolved.profiles,
      facts: hasOverride || !ruleResolution.hasConditionalRules ? undefined : ruleResolution.readFacts,
      classifiers: hasOverride || classifierRecords.length === 0 ? undefined : classifierRecords,
      arm: experimentArm,
      ruleEffortApplied: hasOverride ? false : resolved.ruleEffortApplied
    })

    const {
      classificationWait: _done,
      effort: _oldEffort,
      effortIgnored: _oldIgnored,
      skills: _oldSkills,
      instructions: _oldInstructions,
      harness: _oldHarness,
      model: _oldModel,
      ...baseLaunch
    } = launch

    const effectiveInstructions =
      liveApplied?.instructions !== undefined ? liveApplied.instructions : effectiveAgent.instructions

    const nextLaunch: ProgramStepLaunch = {
      ...baseLaunch,
      facts: evalFacts,
      ...choiceLaunch(firstChoice(finalChoices)),
      choices: finalChoices,
      domain: resolved.domain,
      routing: finalRouting,
      ...(experimentArm === undefined ? undefined : { arm: experimentArm }),
      ...(finalSkills === undefined ? undefined : { skills: finalSkills }),
      ...(finalInstructions === undefined ? undefined : { instructions: finalInstructions }),
      prompt:
        effectiveInstructions === undefined ? waitState.rawPrompt : `${effectiveInstructions}\n\n${waitState.rawPrompt}`
    }

    yield* tx
      .update(stepAttempts)
      .set({
        waitingFor: null,
        launchJson: nextLaunch,
        choiceRecordJson: choiceRecord,
        updatedAt: now
      })
      .where(eq(stepAttempts.id, attempt.id))

    yield* tx.update(workUnits).set({ wakeAt: null, updatedAt: now }).where(eq(workUnits.id, attempt.id))
    yield* wakeWorkspace(tx, run.workspaceId)

    return true
  })

const resolveWaitingStepIsolated = (
  tx: Transaction,
  attempt: typeof stepAttempts.$inferSelect,
  settled: { readonly classificationStepAttemptId: string; readonly outcome: ClassifierWaitOutcome } | undefined,
  now: Date
): Effect.Effect<boolean> =>
  tx
    .transaction(savepoint => resolveWaitingStepIn(savepoint, attempt, settled, now))
    .pipe(
      Effect.catch(error =>
        Effect.as(
          Effect.logWarning('classification_wait.wake_failed', {
            stepAttemptId: attempt.id,
            runId: attempt.runId,
            error: error instanceof Error ? error.message : String(error)
          }),
          false
        )
      )
    )

/**
 * Wakes every waiting StepAttempt parked on `classificationStepAttemptId` in the same transaction
 * that settles the classification.
 */
export const wakeStepsWaitingOnClassificationIn = (
  tx: Transaction,
  classificationStepAttemptId: string,
  now: Date
): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const waiting = yield* tx
      .select()
      .from(stepAttempts)
      .where(and(eq(stepAttempts.status, 'waiting'), eq(stepAttempts.waitingFor, classificationStepAttemptId)))
      .orderBy(asc(stepAttempts.id))
      .for('update')

    if (waiting.length === 0) return 0

    const [row] = yield* tx
      .select({ status: runClassifications.status, unknownReason: runClassifications.unknownReason })
      .from(runClassifications)
      .where(eq(runClassifications.stepAttemptId, classificationStepAttemptId))
      .orderBy(desc(runClassifications.updatedAt), desc(runClassifications.id))
      .limit(1)

    const outcome: ClassifierWaitOutcome = waitedOutcomeForClassification(row)

    let woken = 0

    for (const attempt of waiting) {
      if (yield* resolveWaitingStepIsolated(tx, attempt, { classificationStepAttemptId, outcome }, now)) {
        woken++
      }
    }

    return woken
  })

/**
 * Re-checks waiting Steps whose `waitingFor` classification is no longer claimable (e.g. after a Harness Hold
 * is written) or whose own wait budget passed, resolving them in the same transaction and waking their Workspaces.
 */
export const wakeStepsWaitingOnClassificationSweepIn = (
  tx: Transaction,
  now: Date,
  workspaceIds?: readonly string[]
): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    if (workspaceIds !== undefined && workspaceIds.length === 0) return 0

    const waiting = yield* tx
      .select()
      .from(stepAttempts)
      .where(
        and(
          eq(stepAttempts.status, 'waiting'),
          isNotNull(stepAttempts.waitingFor),
          workspaceIds === undefined ? undefined : inArray(stepAttempts.workspaceId, [...workspaceIds])
        )
      )
      .orderBy(asc(stepAttempts.id))
      .for('update')

    if (waiting.length === 0) return 0

    let woken = 0

    for (const attempt of waiting) {
      if (yield* resolveWaitingStepIsolated(tx, attempt, undefined, now)) {
        woken++
      }
    }

    return woken
  })

export { buildClassifierProvenance, modelResultFromRow }

export const waitingForClearWhere = isNull(stepAttempts.waitingFor)

export type { AgentChoice, AgentEffort }
