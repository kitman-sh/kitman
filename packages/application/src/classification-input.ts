import {
  antigravityRejectsEffort,
  buildClassificationInput,
  estimateClassificationTokens,
  formatClassificationExamples,
  normalizeDiffStatSha,
  profileLaunchModel,
  redactCredentialText,
  resolveAgentRules,
  resolveAgentWithProvenance,
  resolveModelContextWindow,
  type AgentEffort,
  type ClassificationExample,
  type Classifier,
  type ClassifierCandidateWindow,
  type ClassifierInputBudget,
  type ClassifierModelExcerptStatus,
  type ClassifierModelStage,
  type ModelProfile,
  type Run,
  type RunDiffPatchListing
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import { tasks, type runs } from '@kitman/db'
import type { TeamReaderValue } from '@kitman/db/team-reader'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { listAgentRules } from './agent-rule'
import {
  collectSimilarTaggedTasks,
  teamReaderForSimilarActor,
  toClassificationExamples
} from './classification-examples'
import type { KitmanDbValue } from './db'
import { ApplicationError } from './errors'
import { agentListings, type LoopScope } from './loop-catalog'
import { listModelProfiles } from './model-profile'
import type { Transaction } from './program-run/agent-step-unit'
import { kitCandidatesOf } from './program-run/choice-record'
import type { ChangeRequestRepository } from './program-run/forge-target'
import type { QueryEmbeddingActor } from './query-embedding'
import { diffStatFor, resolveRunDiffTarget } from './run-diff-stat-records'
import { onlineRunnersOf, reaches, type OnlineRunner } from './runner-fit'
import type { SimilarServiceValue } from './similar'

type Reader = KitmanDbValue | Transaction

const maxErrorLength = 500

const errorText = (error: Error) => redactCredentialText(error.message).slice(0, maxErrorLength)

/** Minimal forge reader contract for fetching unified diff patches for a Run's current head. */
export type DiffPatchReader = {
  readonly diffPatches?: (input: {
    readonly base: string
    readonly head: string
  }) => Effect.Effect<RunDiffPatchListing | undefined, Error>
}

export type DiffPatchReaders = {
  readonly changeRequests: (repository: ChangeRequestRepository) => Effect.Effect<DiffPatchReader, Error>
}

/** Run fields read when building a Classifier model stage input snapshot. */
export type ClassificationInputRun = Pick<
  typeof runs.$inferSelect,
  'id' | 'workspaceId' | 'teamId' | 'taskId' | 'repoBindingId' | 'branch' | 'baseBranch' | 'headRevision'
> & {
  readonly triggerJson?: Run['trigger'] | null | undefined
}

export interface ClassificationInputOptions {
  /** Forge gateway reader used to fetch unified diff patches for `run.headRevision`. */
  readonly forges?: DiffPatchReaders | undefined
  /** Optional `similar()` service used to gather human-tagged neighbour Tasks as few-shot examples (KIT-890). */
  readonly similar?: SimilarServiceValue | undefined
  /** Optional explicit actor for `similar()` calls (defaults to `run.triggerJson.metadata.requestedByUserId`). */
  readonly actor?: QueryEmbeddingActor | undefined
  /** Optional explicit `TeamReader` paired with `actor` (derived fail-closed when omitted). */
  readonly teamReader?: TeamReaderValue | undefined
  /** Optional page size override for `similar()` cursor paging. */
  readonly examplePageSize?: number | undefined
  /**
   * Whether to include human-tagged neighbour Tasks as few-shot examples (default `true`).
   * When `false` (e.g. an Experiment arm with `neighbourExamples: 'off'`), `similar()` is not
   * called, `examples`/`exampleIds` are empty, and the shaped-input hash differs from an `on` input.
   */
  readonly neighbourExamples?: boolean | undefined
  /** Optional known secret-value redactor (e.g. `secretStore.redactor(run.id)`). Built-in redaction always runs too. */
  readonly redact?: ((text: string) => string) | undefined
  /** Optional clock override for Runner heartbeat liveness checks. */
  readonly now?: Date | undefined
}

/**
 * Authorized, redacted, budgeted input snapshot for a Classifier model stage.
 *
 * Security: NEVER store `promptText` outside the classification Step's brief (`ForgeContentAccess`
 * protects diff content like Run Transcripts). Record only `inputHash`, `headSha`, `excerpt`, and
 * `exampleIds` on classification/choice provenance records.
 */
export interface ClassificationInputResult {
  readonly promptText: string
  readonly inputHash: string
  /** Hash of the prompt built with the same inputs/redact/windows/examples WITHOUT `diffFiles`. Equals `inputHash` when `diffFiles` is absent/empty. */
  readonly baseInputHash: string
  readonly headSha?: string | undefined
  readonly excerpt: ClassifierModelExcerptStatus
  readonly budget: ClassifierInputBudget
  /** Human-tagged neighbour Tasks included in the shaped input in rank order (empty when none). */
  readonly examples: readonly ClassificationExample[]
  /** Task ids of `examples` in rank order for provenance (empty when none). */
  readonly exampleIds: readonly string[]
}

const resolveSimilarCaller = (
  run: ClassificationInputRun,
  options: ClassificationInputOptions
): { readonly actor: QueryEmbeddingActor; readonly teamReader: TeamReaderValue } | undefined => {
  if (options.actor !== undefined) {
    const teamReader = options.teamReader ?? teamReaderForSimilarActor(options.actor)

    if (teamReader === undefined) return undefined

    return { actor: options.actor, teamReader }
  }

  const requestedBy = requesterOfTrigger(run.triggerJson)

  if (requestedBy === null) return undefined

  return {
    actor: {
      actorType: 'delegated_agent',
      actorId: `run:${run.id}`,
      delegatedByUserId: requestedBy
    },
    teamReader: { person: requestedBy }
  }
}

const formatPlanTicket = (task: {
  readonly promise: string | null
  readonly outOfScopeJson: readonly string[]
  readonly acceptanceCriteriaJson: readonly string[]
  readonly originJson: { readonly kind: string; readonly [field: string]: RuntimeType.JsonValue }
}): string | undefined => {
  const parts: string[] = []

  if (task.originJson.kind === 'plan_ticket' && RuntimeType.isString(task.originJson.ticketKey)) {
    parts.push(`Ticket: ${task.originJson.ticketKey}`)
  }

  if (task.promise !== null && task.promise.trim().length > 0) {
    parts.push(`Promise: ${task.promise.trim()}`)
  }

  if (task.acceptanceCriteriaJson.length > 0) {
    parts.push('Acceptance Criteria:')

    for (const item of task.acceptanceCriteriaJson) parts.push(`- ${item}`)
  }

  if (task.outOfScopeJson.length > 0) {
    parts.push('Out of Scope:')

    for (const item of task.outOfScopeJson) parts.push(`- ${item}`)
  }

  return parts.length === 0 ? undefined : parts.join('\n')
}

const requesterOfTrigger = (trigger: Run['trigger'] | null | undefined): string | null => {
  const metadata = trigger?.metadata

  if (!RuntimeType.isJsonObject(metadata)) return null
  const requestedBy = metadata.requestedByUserId

  return RuntimeType.isString(requestedBy) ? requestedBy : null
}

const smallestRunnerContextWindow = (
  runners: readonly OnlineRunner[],
  candidate: {
    readonly harness: string
    readonly model: string
    readonly effort?: AgentEffort | undefined
  }
): number | undefined => {
  const launchedModel =
    candidate.harness === 'antigravity'
      ? profileLaunchModel(candidate.harness, candidate.model, candidate.effort)
      : candidate.model

  let smallest: number | undefined

  for (const runner of runners) {
    if (!runner.capabilities.harnesses.includes(candidate.harness)) continue

    const disabledModels = runner.disabledModels ?? []

    if (
      disabledModels.includes(candidate.model) ||
      disabledModels.includes(`${candidate.harness}/${candidate.model}`) ||
      disabledModels.includes(launchedModel) ||
      disabledModels.includes(`${candidate.harness}/${launchedModel}`)
    ) {
      continue
    }

    const report = (runner.capabilities.harnessModels ?? []).find(entry => entry.harness === candidate.harness)

    if (report === undefined || !Array.isArray(report.models)) continue

    for (const modelEntry of report.models) {
      if (modelEntry.id !== launchedModel && modelEntry.id !== candidate.model) continue

      if (modelEntry.contextWindow === undefined || modelEntry.contextWindow <= 0) continue

      if (smallest === undefined || modelEntry.contextWindow < smallest) smallest = modelEntry.contextWindow
    }
  }

  return smallest
}

interface CandidateForWindow {
  readonly harness?: string | undefined
  readonly model?: string | undefined
  readonly effort?: AgentEffort | undefined
  readonly profileId?: string | undefined
}

/**
 * Resolves the `classifier` Agent's candidates using Kit definitions plus UNCONDITIONAL Agent Rules only.
 * Tag/conditional rules are explicitly excluded so a Classifier never depends on another Classifier's tags.
 */
const resolveClassifierCandidateWindows = (
  db: Reader,
  run: ClassificationInputRun,
  now: Date
): Effect.Effect<readonly ClassifierCandidateWindow[], Error> =>
  Effect.gen(function* () {
    const scope: LoopScope = {
      workspaceId: run.workspaceId,
      ...(run.teamId === null ? undefined : { teamId: run.teamId })
    }

    const listings = yield* agentListings(db, scope)

    const merged = yield* Effect.try({
      try: () => resolveAgentWithProvenance('classifier', listings),
      catch: error => new ApplicationError('agent_unresolved', error instanceof Error ? error.message : String(error))
    }).pipe(Effect.catch(() => Effect.undefined))

    if (merged === undefined) return []

    // Explicitly restrict to unconditional rules (no `match.facts` predicates, never tag rules).
    const workspaceRules = (yield* listAgentRules(db, { workspaceId: run.workspaceId })).items.filter(
      rule => rule.match.facts === undefined
    )

    const teamRules =
      run.teamId === null
        ? []
        : (yield* listAgentRules(db, { workspaceId: run.workspaceId, teamId: run.teamId })).items.filter(
            rule => rule.match.facts === undefined
          )

    const profiles: readonly ModelProfile[] =
      workspaceRules.length === 0 && teamRules.length === 0
        ? []
        : (yield* listModelProfiles(db, {
            workspaceId: run.workspaceId,
            ...(run.teamId === null ? undefined : { teamId: run.teamId })
          })).items

    const ruleResolution = resolveAgentRules({
      target: {
        agent: { id: 'classifier', extendsChain: merged.extendsChain },
        ...(merged.agent.role === undefined ? undefined : { role: merged.agent.role })
      },
      workspaceRules,
      teamRules,
      profiles,
      baseEffort: merged.agent.effort
    })

    const candidates: readonly CandidateForWindow[] =
      ruleResolution.candidates !== undefined && ruleResolution.candidates.length > 0
        ? ruleResolution.candidates.map(candidate => ({
            harness: candidate.choice.harness,
            model: candidate.choice.model,
            effort: candidate.choice.effort,
            ...(candidate.source.kind === 'profile' ? { profileId: candidate.source.profileId } : undefined)
          }))
        : kitCandidatesOf(merged).map((candidate, index) => {
            const applyEffort =
              ruleResolution.effort !== undefined &&
              (index === 0
                ? !antigravityRejectsEffort(merged.agent.harness, merged.agent.model)
                : candidate.effort === undefined && !antigravityRejectsEffort(candidate.harness, candidate.model))

            return {
              harness: candidate.harness,
              model: candidate.model,
              effort: applyEffort ? ruleResolution.effort : candidate.effort
            }
          })

    if (candidates.length === 0) return []

    const profileById = new Map(profiles.map(profile => [profile.id, profile]))

    const needsRunnerLookup = candidates.some(candidate => {
      const profileWindow =
        candidate.profileId === undefined ? undefined : profileById.get(candidate.profileId)?.contextWindow

      return profileWindow === undefined && candidate.harness !== undefined && candidate.model !== undefined
    })

    const countedRunners: readonly OnlineRunner[] = !needsRunnerLookup
      ? []
      : (yield* onlineRunnersOf(db, {
          workspaceId: run.workspaceId,
          teamIds: run.teamId === null ? [] : [run.teamId],
          now
        })).filter(runner =>
          reaches(
            runner,
            {
              teamId: run.teamId,
              requestedByUserId: requesterOfTrigger(run.triggerJson),
              heldFor: null
            },
            true
          )
        )

    // Priority order per candidate:
    // 1. Model Profile `contextWindow`
    // 2. Smallest `contextWindow` reported by any counted Runner for that model
    // 3. Shipped model price catalogue `contextWindow`
    return candidates.map(candidate => {
      const profileWindow =
        candidate.profileId === undefined ? undefined : profileById.get(candidate.profileId)?.contextWindow

      const runnerWindow =
        profileWindow === undefined && candidate.harness !== undefined && candidate.model !== undefined
          ? smallestRunnerContextWindow(countedRunners, {
              harness: candidate.harness,
              model: candidate.model,
              effort: candidate.effort
            })
          : undefined

      const contextWindow = resolveModelContextWindow({
        profileContextWindow: profileWindow,
        runnerContextWindow: runnerWindow,
        harness: candidate.harness,
        model: candidate.model
      })

      return {
        ...(candidate.harness === undefined ? undefined : { harness: candidate.harness }),
        ...(candidate.model === undefined ? undefined : { model: candidate.model }),
        ...(contextWindow === undefined ? undefined : { contextWindow })
      }
    })
  })

/**
 * Builds the authorized, redacted, canonically ordered, budgeted input snapshot for a Classifier's
 * `model` stage.
 *
 * - Never persists `promptText` or diff content.
 * - Never fetches anything from inside a Classifier Step; diff patches are read here via the forge
 *   gateway for `run.headRevision` when an excerpt is declared and a candidate context window is known.
 */
export const classificationInput = (
  db: Reader,
  run: ClassificationInputRun,
  classifier: Pick<Classifier, 'name' | 'stages'> &
    Partial<Pick<Classifier, 'id' | 'cardinality' | 'tags' | 'revision'>>,
  options: ClassificationInputOptions = {}
): Effect.Effect<ClassificationInputResult, Error> =>
  Effect.gen(function* () {
    const modelStage = classifier.stages.find((stage): stage is ClassifierModelStage => stage.kind === 'model')

    if (modelStage === undefined) {
      const emptyHash = digestSha256('', 'hex')

      return {
        promptText: '',
        inputHash: emptyHash,
        baseInputHash: emptyHash,
        excerpt: 'none',
        budget: {
          maxOutputTokens: 0,
          baseTokens: 0,
          excerptTokens: 0
        },
        examples: [],
        exampleIds: []
      }
    }

    const declared = new Set(modelStage.inputs)
    const headSha = normalizeDiffStatSha(run.headRevision)

    const needsExamples =
      options.neighbourExamples !== false &&
      options.similar !== undefined &&
      run.taskId !== null &&
      classifier.id !== undefined &&
      classifier.cardinality !== undefined &&
      classifier.tags !== undefined &&
      classifier.revision !== undefined &&
      classifier.stages.some(stage => stage.kind === 'human')

    const needsTask =
      declared.has('task.title') ||
      declared.has('task.description') ||
      declared.has('plan.ticket') ||
      declared.has('work.paths') ||
      needsExamples

    const needsDiffStat = declared.has('work.diff.stat') || declared.has('work.paths')
    const needsExcerpt = declared.has('work.diff.excerpt')

    const [task] =
      needsTask && run.taskId !== null
        ? yield* db
            .select({
              teamId: tasks.teamId,
              title: tasks.title,
              description: tasks.description,
              promise: tasks.promise,
              outOfScopeJson: tasks.outOfScopeJson,
              acceptanceCriteriaJson: tasks.acceptanceCriteriaJson,
              plannedPathsJson: tasks.plannedPathsJson,
              originJson: tasks.originJson
            })
            .from(tasks)
            .where(eq(tasks.id, run.taskId))
            .limit(1)
        : []

    const diffStat =
      needsDiffStat && headSha !== undefined ? yield* diffStatFor(db, { id: run.id, headRevision: headSha }) : undefined

    const now = options.now ?? (yield* currentDate)
    const candidateWindows = yield* resolveClassifierCandidateWindows(db, run, now)
    const hasKnownWindow = candidateWindows.some(candidate => (candidate.contextWindow ?? 0) > 0)
    const { forges } = options

    const diffFiles =
      !needsExcerpt || !hasKnownWindow || headSha === undefined || forges === undefined
        ? undefined
        : yield* Effect.gen(function* () {
            const target = yield* resolveRunDiffTarget(db, run)

            if (target.kind === 'skip') return undefined

            const listing = yield* Effect.flatMap(forges.changeRequests(target.repository), reader =>
              reader.diffPatches === undefined
                ? Effect.undefined
                : reader.diffPatches({ base: target.base, head: headSha })
            ).pipe(
              Effect.catch(error =>
                Effect.logWarning('classification_input.forge_failed', errorText(error)).pipe(
                  Effect.annotateLogs({ run_id: run.id, head_sha: headSha }),
                  Effect.as(undefined)
                )
              )
            )

            return listing?.files
          })

    const workPaths = declared.has('work.paths')
      ? [...(task?.plannedPathsJson ?? []), ...(diffStat?.files.map(file => file.path) ?? [])]
      : undefined

    const baseSourcesWithoutExamples = {
      ...(task === undefined ? undefined : { taskTitle: task.title }),
      ...(task?.description == null ? undefined : { taskDescription: task.description }),
      ...(task === undefined ? undefined : { planTicket: formatPlanTicket(task) }),
      ...(workPaths === undefined ? undefined : { workPaths }),
      ...(diffStat === undefined ? undefined : { diffStat: diffStat.files })
    }

    const similarCaller = needsExamples ? resolveSimilarCaller(run, options) : undefined

    const examples: readonly ClassificationExample[] =
      !needsExamples ||
      options.similar === undefined ||
      similarCaller === undefined ||
      task === undefined ||
      run.taskId === null ||
      classifier.id === undefined ||
      classifier.cardinality === undefined ||
      classifier.tags === undefined ||
      classifier.revision === undefined ||
      !hasKnownWindow
        ? []
        : yield* Effect.gen(function* () {
            const withoutExamples = buildClassificationInput({
              inputs: modelStage.inputs,
              sources: baseSourcesWithoutExamples,
              candidateWindows,
              redact: options.redact
            })

            const excerptBudgetTokens = withoutExamples.budget.excerptBudgetTokens

            if (excerptBudgetTokens === undefined || excerptBudgetTokens <= 0) return []

            const basePrompt =
              withoutExamples.excerpt === 'none'
                ? withoutExamples.promptText
                : buildClassificationInput({
                    inputs: modelStage.inputs.filter(source => source !== 'work.diff.excerpt'),
                    sources: baseSourcesWithoutExamples,
                    candidateWindows,
                    redact: options.redact
                  }).promptText

            const baseTokens = estimateClassificationTokens(basePrompt)
            const similar = options.similar

            if (similar === undefined) return []

            const fullClassifier = {
              id: classifier.id ?? '',
              name: classifier.name,
              cardinality: classifier.cardinality ?? 'one',
              tags: classifier.tags ?? [],
              stages: classifier.stages,
              revision: classifier.revision ?? 1
            }

            const neighbours = yield* collectSimilarTaggedTasks({
              db,
              workspaceId: run.workspaceId,
              taskId: run.taskId ?? '',
              taskTeamId: task.teamId,
              classifier: fullClassifier,
              similar,
              actor: similarCaller.actor,
              teamReader: similarCaller.teamReader,
              pageSize: options.examplePageSize,
              canKeep: (collected, candidate) => {
                const section = formatClassificationExamples(
                  toClassificationExamples([...collected, candidate]),
                  options.redact
                )

                if (section === undefined) return false

                const candidatePrompt = basePrompt.length > 0 ? `${basePrompt}\n\n${section}` : section

                return estimateClassificationTokens(candidatePrompt) - baseTokens <= excerptBudgetTokens
              }
            }).pipe(
              Effect.catch(error =>
                Effect.logWarning('classification_input.similar_failed', errorText(error)).pipe(
                  Effect.annotateLogs({ run_id: run.id, task_id: run.taskId ?? '' }),
                  Effect.as([])
                )
              )
            )

            return toClassificationExamples(neighbours)
          })

    const baseSources = {
      ...baseSourcesWithoutExamples,
      ...(examples.length === 0 ? undefined : { examples })
    }

    const built = buildClassificationInput({
      inputs: modelStage.inputs,
      sources: {
        ...baseSources,
        ...(diffFiles === undefined ? undefined : { diffFiles })
      },
      candidateWindows,
      redact: options.redact
    })

    const inputHash = digestSha256(built.promptText, 'hex')

    const baseInputHash =
      diffFiles !== undefined && diffFiles.length > 0
        ? digestSha256(
            buildClassificationInput({
              inputs: modelStage.inputs,
              sources: baseSources,
              candidateWindows,
              redact: options.redact
            }).promptText,
            'hex'
          )
        : inputHash

    return {
      promptText: built.promptText,
      inputHash,
      baseInputHash,
      ...(headSha === undefined ? undefined : { headSha }),
      excerpt: built.excerpt,
      budget: built.budget,
      examples,
      exampleIds: examples.map(example => example.taskId)
    }
  })
