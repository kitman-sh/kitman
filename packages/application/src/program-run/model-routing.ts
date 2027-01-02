import {
  choiceNeedsAcceptance,
  harnessesThatCanRun,
  choicesThatCanRun,
  extractTaskPaths,
  familyOfChoice,
  inferWorkDomain,
  providerOfChoice,
  resolveRoutingRole,
  resolveWithArm,
  routeModelChoices,
  runnerCanClaimAtFleetBest,
  type AgentChoice,
  type CustomModelEntry,
  type ExperimentArm,
  type FleetRunnerSupply,
  type HarnessSupply,
  type LeftOutChoice,
  type LoopCheckout,
  type ModelProvider,
  type ResolvedAgent,
  type ResolvedRuleCandidate,
  type RouteModelChoicesResult,
  type RoutingRole,
  type RunnerHarnessHold,
  type RunSandbox,
  type StepRoutingSource,
  type PolicyLevel,
  type ProjectPlatform,
  type StepNeeds,
  ToollessHarnessIds,
  type WorkDomain,
  type WorkspaceModelRoutingPolicy
} from '@kitman/core'
import {
  kitVersions,
  organizations,
  repoBindings,
  runs,
  stepAttempts,
  taskLabelNames,
  tasks,
  type ProgramStepLaunch
} from '@kitman/db'
import { and, desc, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from '../program-journal'
import { runPlatform, worksInProject } from '../project-platform'
import { readSubscriptionsBlockedBy } from '../subscription-policy'
import { claimantsOf, onlineRunnersOf, type OnlineRunner, type WorkFor } from '../runner-fit'
import { ApplicationError } from '../errors'
import { workspaceModelRouting } from '../workspace-preferences'
import { launchNeed, liveHolds, passedOver, placedStepChoices, stepNeeds } from './quota-wait'
import { runRequester } from './shared'

/** Minimal projection of a prior StepAttempt used for domain and cross-vendor inference. */
export interface PriorStepAttempt {
  readonly id: string
  readonly runId: string
  readonly status: string
  readonly checkout: string | null
  readonly deferredName: string | null
  readonly launchJson: ProgramStepLaunch | null
}

const isInfraAttempt = (attempt: PriorStepAttempt): boolean =>
  attempt.deferredName?.startsWith('sync/') === true ||
  attempt.deferredName?.startsWith('apply/') === true ||
  attempt.deferredName?.startsWith('judge/') === true

/**
 * Collects unique changed paths from prior completed attempts in the Run, falling back to related runs
 * (continued/parent runs) when the current Run has not recorded any changed paths yet.
 */
export const collectChangedPaths = (attempts: readonly PriorStepAttempt[], runId: string): readonly string[] => {
  const fromRun = (predicate: (attempt: PriorStepAttempt) => boolean): readonly string[] => {
    const seen = new Set<string>()
    const paths: string[] = []

    for (const attempt of attempts) {
      if (attempt.status !== 'completed' || !predicate(attempt)) continue
      const changed = attempt.launchJson?.changedPaths

      if (changed === undefined || changed.length === 0) continue

      for (const path of changed) {
        if (!seen.has(path)) {
          seen.add(path)
          paths.push(path)
        }
      }
    }

    return paths
  }

  const own = fromRun(attempt => attempt.runId === runId)

  return own.length > 0 ? own : fromRun(attempt => attempt.runId !== runId)
}

/** What an attempt launched on. */
const launchedOf = (launch: ProgramStepLaunch): AgentChoice => {
  const launched = launch.launchedChoice !== undefined ? launch.choices?.[launch.launchedChoice] : undefined
  const harness = launch.harness ?? launched?.harness
  const model = launch.model ?? launched?.model

  return {
    ...(harness === undefined ? undefined : { harness }),
    ...(model === undefined ? undefined : { model })
  }
}

/** What an attempt ran, by its Harness's report where it made one. */
const ranOf = (launch: ProgramStepLaunch): AgentChoice => ({
  ...launchedOf(launch),
  ...(launch.ranModel === undefined ? undefined : { model: launch.ranModel })
})

const providerOfAttempt = (
  attempt: PriorStepAttempt,
  customModels?: readonly CustomModelEntry[]
): ModelProvider | undefined => {
  if (attempt.launchJson === null) return undefined
  const provider = providerOfChoice(ranOf(attempt.launchJson), customModels)

  return provider === 'other' ? undefined : provider
}

const roleOfAttempt = (attempt: PriorStepAttempt) =>
  attempt.launchJson?.routing?.role ?? resolveRoutingRole(attempt.launchJson?.agentId ?? attempt.launchJson?.role)

const reviewingRoles: ReadonlySet<RoutingRole> = new Set(['reviewer', 'plan-reviewer', 'judge'])

const primaryAuthorRoles: ReadonlySet<RoutingRole> = new Set(['implementer', 'planner', 'pm', 'designer'])

/**
 * Finds the provider family of the most recent completed authoring attempt in the Run (preferring write/implementer/
 * planner attempts in the current Run, then any non-reviewer/non-judge attempt in the current or parent/continued Run).
 * Expects `attempts` ordered most-recent first.
 */
export const detectAuthoringProvider = (
  attempts: readonly PriorStepAttempt[],
  runId: string,
  customModels?: readonly CustomModelEntry[]
): ModelProvider | undefined => {
  const authoring = attempts.filter(attempt => {
    if (attempt.status !== 'completed' || attempt.launchJson === null || isInfraAttempt(attempt)) return false
    const role = roleOfAttempt(attempt)

    return !reviewingRoles.has(role)
  })

  const isPrimaryAuthor = (attempt: PriorStepAttempt) => {
    const role = roleOfAttempt(attempt)

    return attempt.checkout === 'write' || primaryAuthorRoles.has(role)
  }

  const buckets: readonly (readonly PriorStepAttempt[])[] = [
    authoring.filter(attempt => attempt.runId === runId && isPrimaryAuthor(attempt)),
    authoring.filter(attempt => attempt.runId === runId),
    authoring.filter(attempt => attempt.runId !== runId && isPrimaryAuthor(attempt)),
    authoring.filter(attempt => attempt.runId !== runId)
  ]

  for (const bucket of buckets) {
    for (const attempt of bucket) {
      const provider = providerOfAttempt(attempt, customModels)

      if (provider !== undefined) return provider
    }
  }

  return undefined
}

/** The family that ran the Run's latest completed planner Step. Expects `attempts` ordered most-recent first. */
export const detectPlanningFamily = (
  attempts: readonly PriorStepAttempt[],
  runId: string,
  customModels?: readonly CustomModelEntry[]
): string | undefined => {
  const planned = attempts.find(
    attempt =>
      attempt.runId === runId &&
      attempt.status === 'completed' &&
      attempt.launchJson !== null &&
      !isInfraAttempt(attempt) &&
      roleOfAttempt(attempt) === 'planner'
  )?.launchJson

  if (planned === undefined || planned === null) return undefined

  return familyOfChoice(ranOf(planned), customModels) ?? familyOfChoice(launchedOf(planned), customModels)
}

const repoMarkersOf = (
  repo: { readonly name?: string | null; readonly pathPrefix?: string | null } | undefined
): readonly string[] | undefined => {
  if (repo === undefined) return undefined

  const markers = [repo.pathPrefix, repo.name].filter(
    (value): value is string => value !== undefined && value !== null && value.trim().length > 0
  )

  return markers.length === 0 ? undefined : markers
}

export interface StepRoutingTaskContext {
  readonly domain?: WorkDomain | null
  readonly title?: string | null
  readonly description?: string | null
  readonly acceptanceCriteria?: readonly string[] | null
  readonly labels?: readonly string[] | null
}

export interface ResolveStepRoutingInput {
  readonly policy: WorkspaceModelRoutingPolicy
  readonly agent?: ResolvedAgent | undefined
  readonly agentId?: string | undefined
  readonly role?: string | undefined
  readonly explicitDomain?: WorkDomain | undefined
  readonly task?: StepRoutingTaskContext | undefined
  readonly priorAttempts: readonly PriorStepAttempt[]
  readonly runId: string
  readonly repo?: { readonly name?: string | null; readonly pathPrefix?: string | null } | undefined
  readonly needs?: StepNeeds | undefined
}

/**
 * Pure step routing resolution: infers work domain from explicit (Step or Task domain) -> agent -> prior changedPaths ->
 * task labels -> task text paths -> repo markers -> general, detects cross-vendor authoring provider for reviewer/judge
 * roles and the planning family for plan-reviewer, and invokes `routeModelChoices`.
 */
export const resolveStepRouting = (input: ResolveStepRoutingInput): RouteModelChoicesResult => {
  const routingRole = resolveRoutingRole(input.agent?.id ?? input.agentId ?? input.role, input.agent?.role)
  const changedPaths = collectChangedPaths(input.priorAttempts, input.runId)
  const repoMarkers = repoMarkersOf(input.repo)
  const explicit = input.explicitDomain ?? input.task?.domain ?? undefined
  const taskLabels = input.task?.labels ?? undefined

  const taskPaths =
    input.task === undefined
      ? undefined
      : extractTaskPaths([input.task.title, input.task.description, ...(input.task.acceptanceCriteria ?? [])])

  const inferred = inferWorkDomain({
    ...(explicit === undefined ? undefined : { explicit }),
    ...(input.agent?.domain === undefined ? undefined : { agentDomain: input.agent.domain }),
    ...(changedPaths.length === 0 ? undefined : { changedPaths }),
    ...(taskLabels === undefined || taskLabels.length === 0 ? undefined : { taskLabels }),
    ...(taskPaths === undefined || taskPaths.length === 0 ? undefined : { taskPaths }),
    ...(repoMarkers === undefined ? undefined : { repoMarkers })
  })

  const avoidProvider =
    routingRole === 'reviewer' || routingRole === 'judge'
      ? detectAuthoringProvider(input.priorAttempts, input.runId, input.policy.customModels)
      : undefined

  const avoidFamily =
    routingRole === 'plan-reviewer'
      ? detectPlanningFamily(input.priorAttempts, input.runId, input.policy.customModels)
      : undefined

  return routeModelChoices({
    policy: input.policy,
    role: routingRole,
    agentId: input.agent?.id ?? input.agentId,
    domain: inferred.domain,
    domainSource: inferred.source,
    effort: input.agent?.effort,
    kitAgent: input.agent,
    ...(avoidProvider === undefined ? undefined : { avoidProvider }),
    ...(avoidFamily === undefined ? undefined : { avoidFamily }),
    ...(input.needs === undefined ? undefined : { needs: input.needs })
  })
}

export interface ResolveRunStepRoutingInput {
  readonly run: Pick<
    typeof runs.$inferSelect,
    'id' | 'workspaceId' | 'taskId' | 'repoBindingId' | 'parentRunId' | 'continuesRunId'
  >
  readonly agent?: ResolvedAgent | undefined
  readonly agentId?: string | undefined
  readonly role?: string | undefined
  readonly explicitDomain?: WorkDomain | undefined
  readonly needs?: StepNeeds | undefined
}

/** Loads the Workspace's model routing policy (including accepted data-training providers). */
export const loadWorkspaceModelRoutingPolicy = (
  tx: Transaction,
  workspaceId: string
): Effect.Effect<WorkspaceModelRoutingPolicy, Error> =>
  Effect.map(
    tx
      .select({ metadata: organizations.metadata })
      .from(organizations)
      .where(eq(organizations.id, workspaceId))
      .limit(1),
    ([org]) => workspaceModelRouting(org?.metadata)
  )

/** Loads Workspace policy, prior Run attempts, and repo markers to resolve dynamic model choices for a Step. */
export const resolveRunStepRouting = (
  tx: Transaction,
  input: ResolveRunStepRoutingInput
): Effect.Effect<RouteModelChoicesResult, Error> =>
  Effect.gen(function* () {
    const policy = yield* loadWorkspaceModelRoutingPolicy(tx, input.run.workspaceId)

    const relatedRunIds = [
      input.run.id,
      ...(input.run.continuesRunId === null ? [] : [input.run.continuesRunId]),
      ...(input.run.parentRunId === null ? [] : [input.run.parentRunId])
    ]

    const priorAttempts = yield* tx
      .select({
        id: stepAttempts.id,
        runId: stepAttempts.runId,
        status: stepAttempts.status,
        checkout: stepAttempts.checkout,
        deferredName: stepAttempts.deferredName,
        launchJson: stepAttempts.launchJson
      })
      .from(stepAttempts)
      .where(and(inArray(stepAttempts.runId, relatedRunIds), eq(stepAttempts.status, 'completed')))
      .orderBy(desc(stepAttempts.completedAt), desc(stepAttempts.createdAt), desc(stepAttempts.id))

    const [task] =
      input.run.taskId === null
        ? []
        : yield* tx
            .select({
              domain: tasks.domain,
              title: tasks.title,
              description: tasks.description,
              acceptanceCriteria: tasks.acceptanceCriteriaJson,
              labels: taskLabelNames
            })
            .from(tasks)
            .where(eq(tasks.id, input.run.taskId))
            .limit(1)

    const [repo] =
      input.run.repoBindingId === null
        ? []
        : yield* tx
            .select({ name: repoBindings.name, pathPrefix: repoBindings.pathPrefix })
            .from(repoBindings)
            .where(eq(repoBindings.id, input.run.repoBindingId))
            .limit(1)

    return resolveStepRouting({
      policy,
      agent: input.agent,
      agentId: input.agentId,
      role: input.role,
      explicitDomain: input.explicitDomain,
      task,
      priorAttempts,
      runId: input.run.id,
      repo,
      needs: input.needs
    })
  })

const routingRuleWords: Record<StepRoutingSource, string> = {
  'step-override': 'the Step’s own override',
  'workspace-override': 'the Workspace’s routing override',
  'kit-pin': 'its Kit’s pin',
  auto: 'automatic routing',
  default: 'the default routing'
}

const choiceWords = (choice: AgentChoice): string =>
  [choice.harness ?? 'the Runner’s default', ...(choice.model === undefined ? [] : [choice.model])].join('/')

const leftOutReason = ({ leftOut }: RouteModelChoicesResult): string =>
  leftOut.length === 0
    ? ''
    : ` Routing leaves out ${leftOut.map(choiceWords).join(', ')} until a Workspace admin accepts the provider’s data terms.`

const noHarnessReason = (agentId: string, routed: RouteModelChoicesResult): string => {
  if (routed.choices.length === 0) {
    const { role } = routed.provenance

    const missing =
      role === 'designer'
        ? 'runs only on flagship models, and no flagship is enabled in the Workspace’s model routing'
        : 'runs on no Google model unless an override names one, and no other model is enabled in the Workspace’s model routing'

    return `No Harness can run the ${agentId} Step: its ${role} role ${missing}.${leftOutReason(routed)}`
  }

  const chosen = routed.choices.map(choiceWords)

  return `No Harness can run the tool-less ${agentId} Step: ${routingRuleWords[routed.provenance.source]} (${routed.provenance.source}) chose only ${chosen.join(', ')}, and only ${ToollessHarnessIds.join(' and ')} run an agent without its own tools.${leftOutReason(routed)}`
}

export class NoHarnessForStepError extends ApplicationError {
  constructor(agentId: string, routed: RouteModelChoicesResult) {
    super('no_harness_for_step', noHarnessReason(agentId, routed))
  }
}

export const routedThatCanRun = (
  agentId: string,
  routed: RouteModelChoicesResult,
  needs: StepNeeds
): Effect.Effect<RouteModelChoicesResult, NoHarnessForStepError> => {
  const choices = choicesThatCanRun(routed.choices, needs)

  return choices.length === 0
    ? Effect.fail(new NoHarnessForStepError(agentId, routed))
    : Effect.succeed({ ...routed, choices })
}

/**
 * Pure best-available-in-fleet check for an offered agent Step: returns true iff this Runner's best unheld choice
 * is at least as good as the best choice achievable by any eligible, online, non-held Runner in the Workspace fleet.
 */
export const canClaimAttemptAtFleetBest = (input: {
  readonly runner: {
    readonly id: string
    readonly capabilities: HarnessSupply
    readonly holds: readonly RunnerHarnessHold[]
    readonly disabledModels?: readonly string[] | undefined
  }
  readonly onlineRunners: readonly OnlineRunner[]
  readonly holdsByRunner: ReadonlyMap<string, readonly RunnerHarnessHold[]>
  readonly work: WorkFor & { readonly heldIn: string | null }
  /** The repository the Step runs in, null for none. */
  readonly repoBindingId: string | null
  /** The platform that repository's project needs, null while unknown or for a Step that checks nothing out. */
  readonly projectPlatform: ProjectPlatform | null
  /** The level that blocks subscription logins for the Step; none when left out. */
  readonly subscriptionsBlockedBy?: PolicyLevel | null
  /** The sandbox its Run was started in, null where the Runner's settings decide. */
  readonly runSandbox: RunSandbox | null
  readonly launch: ProgramStepLaunch
  readonly now: Date
}): boolean => {
  const choices = placedStepChoices(input.launch).map(({ choice }) => choice)
  const passed = passedOver(input.launch, input.now)

  const run = {
    requestedByUserId: input.work.requestedByUserId,
    subscriptionsBlockedBy: input.subscriptionsBlockedBy ?? null
  }

  const needs = stepNeeds(input.launch, input.projectPlatform, { ...run, sandbox: input.runSandbox })
  const runnerCapabilities = harnessesThatCanRun(input.runner.capabilities, needs)
  const eligibleFleet = claimantsOf(input.onlineRunners, input.work, launchNeed({ ...input, ...run, choices }))

  const fleetSupply: FleetRunnerSupply[] = eligibleFleet.map(fleetRunner =>
    fleetRunner.id === input.runner.id
      ? {
          capabilities: runnerCapabilities,
          holds: [...input.runner.holds, ...passed],
          disabledModels: input.runner.disabledModels ?? fleetRunner.disabledModels
        }
      : {
          capabilities: harnessesThatCanRun(fleetRunner.capabilities, needs),
          holds: [...(input.holdsByRunner.get(fleetRunner.id) ?? []), ...passed],
          disabledModels: fleetRunner.disabledModels
        }
  )

  return runnerCanClaimAtFleetBest(
    runnerCapabilities,
    [...input.runner.holds, ...passed],
    fleetSupply,
    choices,
    input.runner.disabledModels
  )
}

/**
 * Loads the Workspace's online Runner fleet and live Harness Holds (using plain MVCC reads that take no row locks)
 * and evaluates whether the claiming Runner achieves the fleet-best choice for `attempt`.
 */
export const runnerMeetsFleetBestForAttempt = (
  tx: Transaction,
  input: {
    readonly runnerId: string
    readonly capabilities: HarnessSupply
    readonly ownHolds: readonly RunnerHarnessHold[]
    readonly disabledModels?: readonly string[] | undefined
    readonly runId: string
    readonly repoBindingId: string | null
    readonly checkout: LoopCheckout | null
    readonly launch: ProgramStepLaunch
    readonly now: Date
  }
): Effect.Effect<{ readonly allowed: boolean; readonly disabledModels?: readonly string[] | undefined }, Error> =>
  Effect.gen(function* () {
    const [run] = yield* tx
      .select({
        workspaceId: runs.workspaceId,
        teamId: runs.teamId,
        requestedByUserId: runRequester,
        heldFor: kitVersions.deployedForUserId,
        heldIn: kitVersions.workspaceId,
        projectPlatform: runPlatform,
        sandbox: runs.sandbox
      })
      .from(runs)
      .leftJoin(kitVersions, and(eq(kitVersions.id, runs.kitVersionId), eq(kitVersions.status, 'dev')))
      .where(eq(runs.id, input.runId))
      .limit(1)

    if (run === undefined) return { allowed: true, disabledModels: input.disabledModels }

    const online = yield* onlineRunnersOf(tx, {
      workspaceId: run.workspaceId,
      teamIds: run.teamId === null ? [] : [run.teamId],
      now: input.now
    })

    const selfOnline = online.find(runner => runner.id === input.runnerId)
    const effectiveDisabledModels = input.disabledModels ?? selfOnline?.disabledModels

    const otherRunnerIds = online.filter(runner => runner.id !== input.runnerId).map(runner => runner.id)
    const otherHolds = otherRunnerIds.length === 0 ? [] : yield* liveHolds(tx, otherRunnerIds, input.now)
    const holdsByRunner = new Map<string, RunnerHarnessHold[]>()

    for (const hold of otherHolds) {
      const list = holdsByRunner.get(hold.runnerId)

      if (list === undefined) holdsByRunner.set(hold.runnerId, [hold])
      else list.push(hold)
    }

    const allowed = canClaimAttemptAtFleetBest({
      runner: {
        id: input.runnerId,
        capabilities: input.capabilities,
        holds: input.ownHolds,
        disabledModels: effectiveDisabledModels
      },
      onlineRunners: online,
      holdsByRunner,
      work: run,
      repoBindingId: input.repoBindingId,
      projectPlatform: worksInProject(input) ? run.projectPlatform : null,
      subscriptionsBlockedBy: yield* readSubscriptionsBlockedBy(tx, input),
      runSandbox: run.sandbox,
      launch: input.launch,
      now: input.now
    })

    return { allowed, disabledModels: effectiveDisabledModels }
  })

/**
 * Applies a live `split` or `canary` Experiment arm via `resolveWithArm` as layer 4
 * (after Kit, Workspace rules, and Team rules, before explicit Run override).
 * Enforces Workspace training-data consent (ADR-0145 decision 4) and preserves layer 0-3
 * choices after the arm's runnable candidates so `arm_unavailable` can fall back cleanly.
 */
export const applyLiveTrafficArmIn = (
  tx: Transaction,
  input: {
    readonly workspaceId: string
    readonly experimentId: string
    readonly arm: ExperimentArm
    readonly agent: { readonly id: string; readonly extendsChain: readonly string[] }
    readonly agentId: string
    readonly role?: string | undefined
    readonly loop?: string | undefined
    readonly choices: readonly AgentChoice[]
    readonly routing?: RouteModelChoicesResult['provenance'] | undefined
    readonly ruleCandidates?: readonly ResolvedRuleCandidate[] | undefined
    readonly effort?: ResolvedAgent['effort'] | undefined
    readonly skills?: readonly string[] | undefined
    readonly instructions?: string | undefined
    readonly needs?: StepNeeds | undefined
  }
): Effect.Effect<
  {
    readonly choices: readonly AgentChoice[]
    readonly routing?: RouteModelChoicesResult['provenance'] | undefined
    readonly ruleCandidates: readonly ResolvedRuleCandidate[] | undefined
    readonly effort?: ResolvedAgent['effort'] | undefined
    readonly skills?: readonly string[] | undefined
    readonly instructions?: string | undefined
    readonly armUnavailable?: true | undefined
  },
  Error
> =>
  Effect.gen(function* () {
    const resolved = resolveWithArm(
      {
        agent: input.agent,
        role: input.role,
        loop: input.loop,
        ...(input.ruleCandidates === undefined ? undefined : { candidates: input.ruleCandidates }),
        ...(input.effort === undefined ? undefined : { effort: input.effort }),
        ...(input.skills === undefined ? undefined : { skills: input.skills }),
        ...(input.instructions === undefined ? undefined : { instructions: input.instructions })
      },
      { id: input.experimentId },
      input.arm
    )

    if (resolved.candidates === undefined) {
      return {
        choices: input.choices,
        routing: input.routing,
        ruleCandidates: input.ruleCandidates,
        ...(resolved.effort === undefined ? undefined : { effort: resolved.effort }),
        ...(resolved.skills === undefined ? undefined : { skills: resolved.skills }),
        ...(resolved.instructions === undefined ? undefined : { instructions: resolved.instructions })
      }
    }

    const policy = yield* loadWorkspaceModelRoutingPolicy(tx, input.workspaceId)
    const leftOut: LeftOutChoice[] = []

    const accepted = resolved.candidates.filter(candidate => {
      if (!choiceNeedsAcceptance(candidate.choice, policy)) return true

      leftOut.push({
        harness: candidate.choice.harness,
        ...(candidate.choice.model === undefined ? undefined : { model: candidate.choice.model }),
        ...(candidate.choice.effort === undefined ? undefined : { effort: candidate.choice.effort }),
        reason: 'not_accepted'
      })

      return false
    })

    if (accepted.length === 0) {
      return {
        choices: input.choices,
        routing: input.routing,
        ruleCandidates: input.ruleCandidates,
        armUnavailable: true,
        ...(resolved.effort === undefined ? undefined : { effort: resolved.effort }),
        ...(resolved.skills === undefined ? undefined : { skills: resolved.skills }),
        ...(resolved.instructions === undefined ? undefined : { instructions: resolved.instructions })
      }
    }

    const armResult = yield* routedThatCanRun(
      input.agentId,
      {
        choices: accepted.map(candidate => candidate.choice),
        provenance: input.routing ?? {
          role: 'general',
          domain: 'backend',
          domainSource: 'default',
          posture: 'balanced',
          source: 'default'
        },
        leftOut
      },
      input.needs ?? {}
    ).pipe(
      Effect.catchIf(
        error => error instanceof NoHarnessForStepError,
        () => Effect.undefined
      )
    )

    if (armResult === undefined || armResult.choices.length === 0) {
      return {
        choices: input.choices,
        routing: input.routing,
        ruleCandidates: input.ruleCandidates,
        armUnavailable: true,
        ...(resolved.effort === undefined ? undefined : { effort: resolved.effort }),
        ...(resolved.skills === undefined ? undefined : { skills: resolved.skills }),
        ...(resolved.instructions === undefined ? undefined : { instructions: resolved.instructions })
      }
    }

    const remaining = [...accepted]

    const runnableArmCandidates = armResult.choices.flatMap(choice => {
      const idx = remaining.findIndex(
        candidate =>
          candidate.choice.harness === choice.harness &&
          candidate.choice.model === choice.model &&
          candidate.choice.effort === choice.effort
      )

      if (idx === -1) return []
      const [matched] = remaining.splice(idx, 1)

      return matched === undefined ? [] : [matched]
    })

    // Append deduplicated fallback choices from layers 0-3 so if the assigned arm is held or
    // not offered at claim time, the attempt falls back and records `arm_unavailable`.
    const sameChoice = (left: AgentChoice, right: AgentChoice) =>
      left.harness === right.harness && left.model === right.model && left.effort === right.effort

    const fallbackChoices = input.choices.filter(
      fallback => !armResult.choices.some(armChoice => sameChoice(armChoice, fallback))
    )

    return {
      choices: [...armResult.choices, ...fallbackChoices],
      routing: armResult.provenance,
      ruleCandidates: runnableArmCandidates.length > 0 ? runnableArmCandidates : input.ruleCandidates,
      ...(resolved.effort === undefined ? undefined : { effort: resolved.effort }),
      ...(resolved.skills === undefined ? undefined : { skills: resolved.skills }),
      ...(resolved.instructions === undefined ? undefined : { instructions: resolved.instructions })
    }
  })
