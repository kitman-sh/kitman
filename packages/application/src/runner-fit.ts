import {
  claimCapabilities,
  runnerOwnershipFromStorage,
  runnerTakesAgentSteps,
  servesSelectedTeams,
  type RunnerCapabilities
} from '@kitman/core'
import { unrunnableWords, type LackingRunner, type RunnerCapability, type RunnerLack } from '@kitman/core/run-queue'
import { runnerReplicas, runnerTeamGrants, runners, runVerifications } from '@kitman/db'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import { and, eq, gte, inArray, ne, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDb } from './db'
import type { Transaction } from './program-journal'
import { runRequester } from './program-run/shared'
import { attachedToWorkspace, ownerReadsTeam, takesWork } from './runner-eligibility'

/** A replica that has not heartbeated for this long is not online. */
const replicaStaleMillis = 120_000

export const liveReplica = (now: Date) =>
  and(
    ne(runnerReplicas.status, 'disabled'),
    eq(runnerReplicas.healthStatus, 'healthy'),
    gte(runnerReplicas.lastHeartbeatAt, toDate(now.getTime() - replicaStaleMillis))
  )

/** The work a Runner reaches, as the claim's `reachedWorkUnit` reads it. */
export interface Reach {
  readonly teams: 'every' | ReadonlySet<string>
  /** Whose Runs in no Team it reaches, for the kinds of work that reach past Teams. */
  readonly teamless: 'any' | 'own' | 'none'
  /** Attached from another Workspace: only its owner's Runs, of any kind, in no Team or one of `teams`. */
  readonly ownRunsOnly: boolean
}

/** An online Runner of a Workspace, or attached to it, with what it reaches and what it can run. */
export interface OnlineRunner {
  readonly id: string
  readonly workspaceId: string
  readonly name: string
  readonly version?: string
  readonly personalOwnerUserId?: string
  /** As its claims read them. */
  readonly capabilities: RunnerCapabilities
  readonly reach: Reach
  /** A claim of it is admitted: one draining its work, say, is online but takes no more. */
  readonly takesWork: boolean
}

/** Who a Work Unit's Run is for: its Team, its requester, and the author of a dev version, whose Runner alone takes it. */
export interface WorkFor {
  readonly teamId: string | null
  readonly requestedByUserId: string | null
  readonly heldFor: string | null
}

/** Each online Runner of the Workspace, or attached to it, and what it reaches among Runs of `teamIds` or no Team. */
export const onlineRunnersOf = (
  db: KitmanDb['Service'] | Transaction,
  input: { readonly workspaceId: string; readonly teamIds: readonly string[]; readonly now: Date }
): Effect.Effect<readonly OnlineRunner[], Error> =>
  Effect.gen(function* () {
    const online = yield* db
      .select({
        id: runners.id,
        name: runners.name,
        version: runners.reportedVersion,
        capabilities: runners.capabilitiesJson,
        preferredHarness: runners.preferredHarness,
        takesWork: sql<boolean>`bool_or(${takesWork(input.now)})`,
        workspaceId: runners.workspaceId,
        scopeKind: runners.scopeKind,
        scopeTeamId: runners.scopeTeamId,
        ownerUserId: runners.ownerUserId,
        teamAccessMode: runners.teamAccessMode
      })
      .from(runners)
      .innerJoin(runnerReplicas, eq(runnerReplicas.runnerId, runners.id))
      .where(
        and(
          or(eq(runners.workspaceId, input.workspaceId), attachedToWorkspace(db, input.workspaceId)),
          eq(runners.status, 'active'),
          liveReplica(input.now)
        )
      )
      .groupBy(runners.id)

    const selected = online.filter(
      runner => runner.workspaceId === input.workspaceId && servesSelectedTeams(runnerOwnershipFromStorage(runner))
    )

    const grants =
      selected.length === 0
        ? []
        : yield* db
            .select({ runnerId: runnerTeamGrants.runnerId, teamId: runnerTeamGrants.teamId })
            .from(runnerTeamGrants)
            .where(
              inArray(
                runnerTeamGrants.runnerId,
                selected.map(runner => runner.id)
              )
            )

    const ownersRead = new Map<string, ReadonlySet<string>>()

    const readBy = (ownerUserId: string) =>
      Effect.gen(function* () {
        const known = ownersRead.get(ownerUserId)

        if (known !== undefined) return known
        const read = new Set(yield* Effect.filter(input.teamIds, teamId => ownerReadsTeam(db, teamId, ownerUserId)))

        ownersRead.set(ownerUserId, read)

        return read
      })

    return yield* Effect.forEach(online, runner =>
      Effect.gen(function* () {
        const ownership = runnerOwnershipFromStorage(runner)
        const personalOwnerUserId = ownership.kind === 'personal' ? ownership.ownerUserId : undefined

        const granted = () => new Set(grants.flatMap(grant => (grant.runnerId === runner.id ? [grant.teamId] : [])))

        const reach: Reach =
          runner.workspaceId !== input.workspaceId
            ? {
                teams: personalOwnerUserId === undefined ? new Set() : yield* readBy(personalOwnerUserId),
                teamless: personalOwnerUserId === undefined ? 'none' : 'own',
                ownRunsOnly: true
              }
            : ownership.kind === 'team'
              ? { teams: new Set([ownership.teamId]), teamless: 'none', ownRunsOnly: false }
              : {
                  teams: ownership.teamAccess === 'all' ? 'every' : granted(),
                  teamless: ownership.kind === 'personal' ? 'own' : ownership.teamAccess === 'all' ? 'any' : 'none',
                  ownRunsOnly: false
                }

        return {
          id: runner.id,
          workspaceId: runner.workspaceId,
          name: runner.name,
          ...(runner.version === null ? undefined : { version: runner.version }),
          ...(personalOwnerUserId === undefined ? undefined : { personalOwnerUserId }),
          capabilities: claimCapabilities(runner.capabilities, runner.preferredHarness),
          reach,
          takesWork: runner.takesWork
        }
      })
    )
  })

/** `onlineRunnersOf` for each Workspace of `work`, reaching that work's Teams. */
export const onlineRunnersIn = (
  db: KitmanDb['Service'] | Transaction,
  work: readonly { readonly workspaceId: string; readonly teamId: string | null }[],
  now: Date
): Effect.Effect<ReadonlyMap<string, readonly OnlineRunner[]>, Error> =>
  Effect.map(
    Effect.forEach([...new Set(work.map(unit => unit.workspaceId))], workspaceId =>
      Effect.map(
        onlineRunnersOf(db, {
          workspaceId,
          teamIds: [
            ...new Set(
              work.flatMap(unit => (unit.workspaceId === workspaceId && unit.teamId !== null ? [unit.teamId] : []))
            )
          ],
          now
        }),
        online => [workspaceId, online] as const
      )
    ),
    entries => new Map(entries)
  )

/** Whether the Runner reaches the work, as `reachedWorkUnit` does; `pastTeams` for the kinds that reach Runs in no Team. */
export const reaches = (runner: OnlineRunner, work: WorkFor, pastTeams: boolean) => {
  if (work.heldFor !== null && runner.personalOwnerUserId !== work.heldFor) return false
  const { reach } = runner
  const own = runner.personalOwnerUserId !== undefined && work.requestedByUserId === runner.personalOwnerUserId

  if (reach.ownRunsOnly)
    return own && (work.teamId === null || (reach.teams !== 'every' && reach.teams.has(work.teamId)))

  if (work.teamId === null) return pastTeams && (reach.teamless === 'any' || (reach.teamless === 'own' && own))

  return reach.teams === 'every' || reach.teams.has(work.teamId)
}

/** Whether one of the `online` Runners serves a Run of Team `teamId`, or of no Team, requested by `requestedByUserId`. */
export const servesRun = (
  online: readonly OnlineRunner[],
  run: { readonly teamId: string | null | undefined; readonly requestedByUserId: unknown }
) =>
  online.some(runner =>
    reaches(
      runner,
      {
        teamId: run.teamId ?? null,
        requestedByUserId: RuntimeType.isString(run.requestedByUserId) ? run.requestedByUserId : null,
        heldFor: null
      },
      true
    )
  )

/** What a Work Unit needs of a Runner that reaches it. */
export type WorkNeed =
  /** An `open` Loop's orchestration, which a shared Runner runs only in docker. */
  | { readonly kind: 'orchestration'; readonly openNetwork: boolean }
  /** The Harnesses the Step may launch on, null for its Runner's default, and the sandbox and capability it requires. */
  | {
      readonly kind: 'agent_step'
      readonly harnesses: readonly (string | null)[]
      readonly sandbox: string | null
      readonly capability?: RunnerCapability
    }
  /** A found deploy script runs only on its requester's personal Runner: `personalOf`, null for a Run with none. */
  | {
      readonly kind: 'verification'
      readonly capability?: RunnerCapability
      readonly personalOf?: string | null
    }

/** What `verificationNeed` reads of a verification, joined with its Run. */
export const verificationNeedColumns = {
  deploy: sql<boolean>`${runVerifications.deployJson} IS NOT NULL`,
  deployScriptFound: sql<boolean>`${runVerifications.deployScriptFoundAt} IS NOT NULL`,
  measure: sql<boolean>`${runVerifications.measureJson} IS NOT NULL`,
  resolve: sql<boolean>`${runVerifications.resolveJson} IS NOT NULL`,
  versions: sql<boolean>`${runVerifications.versionsJson} IS NOT NULL`,
  compare: sql<boolean>`${runVerifications.compareJson} IS NOT NULL`,
  command: sql<boolean>`${runVerifications.commandJson} IS NOT NULL`,
  requestedByUserId: runRequester
}

/** What a verification needs of its Runner beyond running checks, from what it carries. */
export const verificationNeed = (verification: {
  readonly deploy: boolean
  readonly deployScriptFound: boolean
  readonly measure: boolean
  readonly resolve: boolean
  readonly versions: boolean
  readonly compare: boolean
  readonly command: boolean
  readonly requestedByUserId: string | null
}): WorkNeed & { readonly kind: 'verification' } =>
  verification.deploy
    ? verification.deployScriptFound
      ? { kind: 'verification', capability: 'deploy', personalOf: verification.requestedByUserId }
      : { kind: 'verification', capability: 'deploy' }
    : verification.measure
      ? { kind: 'verification', capability: 'measure' }
      : verification.resolve
        ? { kind: 'verification', capability: 'resolve' }
        : verification.versions
          ? { kind: 'verification', capability: 'versions' }
          : verification.compare
            ? { kind: 'verification', capability: 'compare' }
            : verification.command
              ? verification.deployScriptFound
                ? { kind: 'verification', capability: 'command', personalOf: verification.requestedByUserId }
                : { kind: 'verification', capability: 'command' }
              : { kind: 'verification' }

/** Why the Runner cannot run work that needs `need`, as the claim's offer would leave it out; undefined when it can. */
const lackOf = (runner: OnlineRunner, need: WorkNeed): RunnerLack | undefined => {
  const { capabilities } = runner

  switch (need.kind) {
    case 'orchestration':
      return need.openNetwork &&
        runner.personalOwnerUserId === undefined &&
        !capabilities.sandboxBackends.includes('docker')
        ? { kind: 'sandbox', sandbox: 'docker' }
        : undefined
    case 'agent_step': {
      if (!runnerTakesAgentSteps(capabilities)) return { kind: 'agent_steps' }

      if (need.capability !== undefined && capabilities[need.capability] !== true)
        return { kind: 'capability', capability: need.capability }

      const launchable = need.harnesses.some(harness =>
        harness === null ? capabilities.defaultHarness !== undefined : capabilities.harnesses.includes(harness)
      )

      if (!launchable)
        return {
          kind: 'harness',
          harnesses: [...new Set(need.harnesses.flatMap(harness => (harness === null ? [] : [harness])))]
        }

      return need.sandbox === null || capabilities.sandboxBackends.includes(need.sandbox)
        ? undefined
        : { kind: 'sandbox', sandbox: need.sandbox }
    }

    case 'verification':
      return need.capability === undefined || capabilities[need.capability] === true
        ? undefined
        : { kind: 'capability', capability: need.capability }
  }
}

/** The `online` Runners whose claims take an agent Step, its Harness Holds aside; `heldIn` is where a dev version was deployed. */
export const claimantsOf = (
  online: readonly OnlineRunner[],
  work: WorkFor & { readonly heldIn: string | null },
  need: Extract<WorkNeed, { readonly kind: 'agent_step' }>
) =>
  online.filter(
    runner =>
      runner.takesWork &&
      (work.heldIn === null || runner.workspaceId === work.heldIn) &&
      reaches(runner, work, true) &&
      lackOf(runner, need) === undefined
  )

/** Why no online Runner can run a Work Unit, and each Runner that reaches it with why it cannot. */
export interface Unrunnable {
  readonly why: string
  readonly lacking: readonly (LackingRunner & { readonly runnerId: string })[]
}

/**
 * Why none of the `online` Runners can run work that needs `need`, or undefined when one can. Work no online Runner
 * reaches at all is the Run's own `No eligible Runner is online`, unless only its requester's own Runner may take it.
 */
export const unrunnable = (online: readonly OnlineRunner[], work: WorkFor, need: WorkNeed): Unrunnable | undefined => {
  const personalOf = need.kind === 'verification' ? need.personalOf : undefined

  if (personalOf === null) return { why: unrunnableWords([], 'no_requester'), lacking: [] }

  const reaching = online.filter(
    runner =>
      reaches(runner, work, need.kind !== 'verification') &&
      (personalOf === undefined || runner.personalOwnerUserId === personalOf)
  )

  if (reaching.length === 0)
    return personalOf === undefined ? undefined : { why: unrunnableWords([], 'requester_runner_offline'), lacking: [] }

  const lacking: (LackingRunner & { readonly runnerId: string })[] = []

  for (const runner of reaching) {
    const lack = lackOf(runner, need)

    if (lack === undefined) return undefined
    lacking.push({
      runnerId: runner.id,
      name: runner.name,
      ...(runner.version === undefined ? undefined : { version: runner.version }),
      lack
    })
  }

  return { why: unrunnableWords(lacking), lacking }
}
