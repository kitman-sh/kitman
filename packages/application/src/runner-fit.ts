import {
  type AgentChoice,
  type ChoiceLack,
  type RunnerUpdateDrainReport,
  choiceLack,
  claimCapabilities,
  defaultRunnerSettings,
  deployCommandName,
  environmentWorkOf,
  harnessesThatCanRun,
  projectNeeds,
  projectPlatformsOf,
  runnerOwnershipFromStorage,
  runnerTakesAgentSteps,
  runnerTakesCaptures,
  servesSelectedTeams,
  stopsNamedDeploys,
  type ProjectPlatform,
  type RunnerCapabilities,
  type RunnerPresence,
  type RunnerRole,
  type RunnerVmWork
} from '@kitman/core'
import { resourcePool, type ResourceClass, type ResourcePool } from '@kitman/core/resource-class'
import {
  namedRunnersOfflineWords,
  unrunnableWords,
  type DrainWaitRun,
  type HostPressureReport,
  type LackingRunner,
  type RunnerCapability,
  type ReplicaHolding,
  type RunnerLack,
  computeSlotsUnderCpuContention
} from '@kitman/core/run-queue'
import {
  members,
  organizations,
  runnerReplicas,
  runnerTeamGrants,
  runners,
  runnerWorkspaceAttachments,
  runs,
  runVerifications,
  stepAttempts,
  tasks,
  teams,
  workUnits
} from '@kitman/db'
import { onlyReadsProfile } from '@kitman/db/runs-below'
import { readableRun, TeamReader } from '@kitman/db/team-reader'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import { and, asc, eq, gt, inArray, isNotNull, not, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDb } from './db'
import { namedDeploy, runsBesideSlots } from './named-deploys'
import type { Transaction } from './program-journal'
import { namesSecrets } from './program-run/environment-room'
import { runRequester } from './program-run/shared'
import { stepPlatform, verificationPlatform } from './project-platform'
import {
  attachedToWorkspace,
  drainsUnderMemoryPressure,
  ownerReadsTeam,
  takesCompute,
  takesWork
} from './runner-eligibility'
import { liveReplica, presenceColumns, presenceFrom, presencesOf } from './runner-presence'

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
  readonly role?: RunnerRole
  /** As its claims read them. */
  readonly capabilities: RunnerCapabilities
  /** Harnesses opted out on this Runner, already excluded from `capabilities.harnesses`. */
  readonly disabledHarnesses?: readonly string[]
  /** Models opted out on this Runner; skipped when evaluating launch choices. */
  readonly disabledModels?: readonly string[]
  readonly reach: Reach
  /** A claim of it is admitted: one draining its work, say, is online but takes no more. */
  readonly takesWork: boolean
  /** A claim of it may take compute work: one under host pressure takes none. */
  readonly takesCompute: boolean
  /** It makes the claim for deploys to targets that name it, and that claim is admitted. */
  readonly takesNamedDeploys: boolean
  /** The host pressure it reports, under which it holds work back. */
  readonly hostPressure?: readonly HostPressureReport[]
  /** The work it runs in Environments. */
  readonly inEnvironments?: readonly RunnerVmWork[]
  readonly updateDrain?: RunnerUpdateDrainReport
  /** Whether the Runner paused claiming work because its disk is low. */
  readonly diskLow?: boolean
}

type ReachingRunner = Pick<OnlineRunner, 'reach' | 'personalOwnerUserId' | 'role'>

/** Who a Work Unit's Run is for: its Team, its requester, and the author of a dev version, whose Runner alone takes it. */
export interface WorkFor {
  readonly teamId: string | null
  readonly requestedByUserId: string | null
  readonly heldFor: string | null
}

const scopeColumns = {
  id: runners.id,
  workspaceId: runners.workspaceId,
  role: runners.role,
  scopeKind: runners.scopeKind,
  scopeTeamId: runners.scopeTeamId,
  ownerUserId: runners.ownerUserId,
  teamAccessMode: runners.teamAccessMode
}

type ScopedRunner = Pick<typeof runners.$inferSelect, keyof typeof scopeColumns>

type WorkspaceWork = { readonly workspaceId: string; readonly teamIds: readonly string[] }

const servingWorkspace = (db: KitmanDb['Service'] | Transaction, workspaceId: string) =>
  or(eq(runners.workspaceId, workspaceId), attachedToWorkspace(db, workspaceId))

/** What each of `serving`, Runners of the Workspace or attached to it, reaches among Runs of `teamIds` or no Team. */
const reachedBy = (db: KitmanDb['Service'] | Transaction, input: WorkspaceWork, serving: readonly ScopedRunner[]) =>
  Effect.gen(function* () {
    const selected = serving.filter(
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

    return (runner: ScopedRunner) =>
      Effect.gen(function* () {
        const ownership = runnerOwnershipFromStorage(runner)
        const personalOwnerUserId = ownership.kind === 'personal' ? ownership.ownerUserId : undefined

        const granted = () => new Set(grants.flatMap(grant => (grant.runnerId === runner.id ? [grant.teamId] : [])))

        // A personal Runner serves, of the Teams its owner can read, those its ownership names.
        const ownTeams = (teams: 'every' | ReadonlySet<string>) =>
          personalOwnerUserId === undefined
            ? Effect.succeed(teams)
            : Effect.map(
                readBy(personalOwnerUserId),
                read => new Set([...read].filter(teamId => teams === 'every' || teams.has(teamId)))
              )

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
                  teams: yield* ownTeams(ownership.teamAccess === 'all' ? 'every' : granted()),
                  teamless: ownership.kind === 'personal' ? 'own' : ownership.teamAccess === 'all' ? 'any' : 'none',
                  ownRunsOnly: false
                }

        return {
          reach,
          ...(personalOwnerUserId === undefined ? undefined : { personalOwnerUserId }),
          ...(runner.role === null ? undefined : { role: runner.role })
        }
      })
  })

/** Each online Runner of the Workspace, or attached to it, and what it reaches among Runs of `teamIds` or no Team. */
export const onlineRunnersOf = (
  db: KitmanDb['Service'] | Transaction,
  input: { readonly workspaceId: string; readonly teamIds: readonly string[]; readonly now: Date }
): Effect.Effect<readonly OnlineRunner[], Error> =>
  Effect.gen(function* () {
    const online = yield* db
      .select({
        ...scopeColumns,
        name: runners.name,
        version: runners.reportedVersion,
        capabilities: runners.capabilitiesJson,
        preferredHarness: runners.preferredHarness,
        settings: runners.settingsJson,
        appliedSettings: runners.appliedSettingsJson,
        takesWork: sql<boolean>`bool_or(${takesWork(input.now)})`,
        takesCompute: sql<boolean>`bool_or(${takesCompute(input.now)})`,
        drainsUnderMemoryPressure: sql<boolean>`bool_or(${drainsUnderMemoryPressure(input.now)})`,
        updateDrain: runners.updateDrainJson,
        problems: runners.problemsJson
      })
      .from(runners)
      .innerJoin(runnerReplicas, eq(runnerReplicas.runnerId, runners.id))
      .where(and(servingWorkspace(db, input.workspaceId), eq(runners.status, 'active'), liveReplica(input.now)))
      .groupBy(runners.id)

    const reachOf = yield* reachedBy(db, input, online)

    return yield* Effect.forEach(online, runner =>
      Effect.gen(function* () {
        const reached = yield* reachOf(runner)
        const disabledHarnesses = runner.settings?.disabledHarnesses
        const disabledModels = runner.settings?.disabledModels

        return {
          id: runner.id,
          workspaceId: runner.workspaceId,
          name: runner.name,
          ...(runner.version === null ? undefined : { version: runner.version }),
          ...reached,
          capabilities: claimCapabilities(runner.capabilities, runner.preferredHarness, disabledHarnesses),
          ...(disabledHarnesses && disabledHarnesses.length > 0 ? { disabledHarnesses } : undefined),
          ...(disabledModels && disabledModels.length > 0 ? { disabledModels } : undefined),
          takesWork: runner.takesWork,
          takesCompute: runner.takesCompute,
          takesNamedDeploys:
            runner.takesWork ||
            (runner.capabilities.deployUnderMemoryPressure === true &&
              runner.drainsUnderMemoryPressure &&
              !stopsNamedDeploys({ updating: runner.updateDrain !== null, problems: runner.problems })),
          ...(runner.updateDrain === null ? undefined : { updateDrain: runner.updateDrain }),
          ...(runner.problems.some(problem => problem.code === 'disk_low') ? { diskLow: true } : undefined),
          ...hostPressureOf(runner.problems),
          inEnvironments: environmentWorkOf({
            settings: { ...defaultRunnerSettings(reached.personalOwnerUserId !== undefined), ...runner.settings },
            appliedSettings: runner.appliedSettings ?? undefined
          })
        }
      })
    )
  })

const hostPressureOf = (problems: readonly { readonly code: string; readonly reading?: string | undefined }[]) => {
  const pressure = problems.flatMap(({ code, reading }): HostPressureReport[] =>
    code === 'host_overloaded' || code === 'memory_pressure' || code === 'memory_short'
      ? [{ code, ...(reading === undefined ? undefined : { reading }) }]
      : []
  )

  return pressure.length === 0 ? undefined : { hostPressure: pressure }
}

type RunWork = { readonly workspaceId: string; readonly teamId: string | null }

/** What `read` gives for each Workspace of `work`, with that work's Teams. */
const inEachWorkspace = <Value, E>(
  work: readonly RunWork[],
  read: (input: WorkspaceWork) => Effect.Effect<Value, E>
): Effect.Effect<ReadonlyMap<string, Value>, E> =>
  Effect.map(
    Effect.forEach([...new Set(work.map(unit => unit.workspaceId))], workspaceId =>
      Effect.map(
        read({
          workspaceId,
          teamIds: [
            ...new Set(
              work.flatMap(unit => (unit.workspaceId === workspaceId && unit.teamId !== null ? [unit.teamId] : []))
            )
          ]
        }),
        value => [workspaceId, value] as const
      )
    ),
    entries => new Map(entries)
  )

/** `onlineRunnersOf` for each Workspace of `work`, reaching that work's Teams. */
export const onlineRunnersIn = (
  db: KitmanDb['Service'] | Transaction,
  work: readonly RunWork[],
  now: Date
): Effect.Effect<ReadonlyMap<string, readonly OnlineRunner[]>, Error> =>
  inEachWorkspace(work, input => onlineRunnersOf(db, { ...input, now }))

/** A Runner, online or not, with what it reaches, since when, and when each of its replicas was live. */
type PresentRunner = ReachingRunner & {
  readonly presences: readonly RunnerPresence[]
  /** The instants its reach to work of a Team, or of none, needed to have passed, by what granted it. */
  readonly reachedAt: (teamId: string | null) => readonly Date[]
}

/** A Workspace's Runners, as `eligiblePresences` reads them. */
export type WorkspacePresences = {
  readonly runners: readonly PresentRunner[]
  /** When a Runner may last have lost reach to the Workspace's work. */
  readonly reachChangedAt: Date | null
}

/** When each of the Runners came to reach the Workspace's work, as far as a row says. */
const reachDates = (
  db: KitmanDb['Service'] | Transaction,
  workspaceId: string,
  serving: readonly (ScopedRunner & { readonly reachChangedAt: Date | null })[]
) =>
  Effect.gen(function* () {
    const servingIds = serving.map(runner => runner.id)

    const grants = yield* db
      .select({
        runnerId: runnerTeamGrants.runnerId,
        teamId: runnerTeamGrants.teamId,
        createdAt: runnerTeamGrants.createdAt
      })
      .from(runnerTeamGrants)
      .where(inArray(runnerTeamGrants.runnerId, servingIds))

    const attachments = yield* db
      .select({
        runnerId: runnerWorkspaceAttachments.runnerId,
        attachedAt: runnerWorkspaceAttachments.createdAt,
        joinedAt: members.createdAt
      })
      .from(runnerWorkspaceAttachments)
      .innerJoin(runners, eq(runners.id, runnerWorkspaceAttachments.runnerId))
      .innerJoin(
        members,
        and(eq(members.organizationId, runnerWorkspaceAttachments.workspaceId), eq(members.userId, runners.ownerUserId))
      )
      .where(
        and(
          eq(runnerWorkspaceAttachments.workspaceId, workspaceId),
          inArray(runnerWorkspaceAttachments.runnerId, servingIds)
        )
      )

    // Last, so a Runner gone from the rows above left its mark here.
    const [workspace] = yield* db
      .select({ reachChangedAt: organizations.runnerReachChangedAt })
      .from(organizations)
      .where(eq(organizations.id, workspaceId))

    const workspaceChangedAt = workspace?.reachChangedAt ?? null

    const reachedAt = (runner: (typeof serving)[number]) => (teamId: string | null) => {
      const dates =
        runner.workspaceId === workspaceId
          ? [
              runner.reachChangedAt,
              ...grants.flatMap(grant =>
                grant.runnerId === runner.id && grant.teamId === teamId ? [grant.createdAt] : []
              )
            ]
          : [
              // What its owner may read there changes with no row of the Runner's.
              workspaceChangedAt,
              ...attachments.flatMap(attachment =>
                attachment.runnerId === runner.id ? [attachment.attachedAt, attachment.joinedAt] : []
              )
            ]

      return dates.filter(date => date !== null)
    }

    return { reachedAt, workspaceChangedAt }
  })

/** Every Runner of each Workspace of `work`, or attached to it, a disabled one too: it was live until then. */
export const runnerPresencesIn = (
  db: KitmanDb['Service'] | Transaction,
  work: readonly RunWork[]
): Effect.Effect<ReadonlyMap<string, WorkspacePresences>, Error> =>
  inEachWorkspace(work, input =>
    Effect.gen(function* () {
      const replicas = yield* db
        .select({ runner: { ...scopeColumns, reachChangedAt: runners.reachChangedAt }, replica: presenceColumns })
        .from(runnerReplicas)
        .innerJoin(runners, eq(runners.id, runnerReplicas.runnerId))
        .where(and(servingWorkspace(db, input.workspaceId), isNotNull(runnerReplicas.lastHeartbeatAt)))

      const serving = [...new Map(replicas.map(({ runner }) => [runner.id, runner])).values()]
      const reachOf = yield* reachedBy(db, input, serving)
      const { reachedAt, workspaceChangedAt } = yield* reachDates(db, input.workspaceId, serving)

      const present = yield* Effect.forEach(serving, runner =>
        Effect.map(reachOf(runner), reached => ({
          ...reached,
          reachedAt: reachedAt(runner),
          presences: replicas.flatMap(({ runner: { id }, replica }) => (id === runner.id ? presencesOf(replica) : []))
        }))
      )

      return { runners: present, reachChangedAt: workspaceChangedAt }
    })
  )

/** When the replicas of the Runners that serve a Run were live while they served it, as `runDisplaySince` reads it. */
export const eligiblePresences = (
  { runners: present, reachChangedAt }: WorkspacePresences,
  run: Parameters<typeof servingRun>[1]
) => ({
  eligibleRunners: servingRun(present, run).flatMap(runner => {
    const reachedAt = toDate(Math.max(0, ...runner.reachedAt(run.teamId ?? null).map(date => date.getTime())))

    return runner.presences.flatMap(presence => presenceFrom(presence, reachedAt))
  }),
  ...(reachChangedAt === null ? undefined : { othersEligibleUntil: reachChangedAt.toISOString() })
})

/** A dev version's work goes only to its author's Runner. */
const mayRunVersion = (runner: ReachingRunner, work: WorkFor) =>
  work.heldFor === null || runner.personalOwnerUserId === work.heldFor

/** Whether the Runner reaches the work, as `reachedWorkUnit` does; `pastTeams` for the kinds that reach Runs in no Team. */
export const reaches = (runner: ReachingRunner, work: WorkFor, pastTeams: boolean) => {
  if (runner.role !== undefined || !mayRunVersion(runner, work)) return false
  const { reach } = runner
  const own = runner.personalOwnerUserId !== undefined && work.requestedByUserId === runner.personalOwnerUserId

  if (reach.ownRunsOnly)
    return own && (work.teamId === null || (reach.teams !== 'every' && reach.teams.has(work.teamId)))

  if (work.teamId === null) return pastTeams && (reach.teamless === 'any' || (reach.teamless === 'own' && own))

  return reach.teams === 'every' || reach.teams.has(work.teamId)
}

/** Those of `runners` that serve a Run of Team `teamId`, or of no Team, requested by `requestedByUserId`. */
export const servingRun = <Runner extends ReachingRunner>(
  runners: readonly Runner[],
  run: { readonly teamId: string | null | undefined; readonly requestedByUserId: unknown }
) =>
  runners.filter(runner =>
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

/** Whether one of the `online` Runners serves a Run of Team `teamId`, or of no Team, requested by `requestedByUserId`. */
export const servesRun = (online: readonly OnlineRunner[], run: Parameters<typeof servingRun>[1]) =>
  servingRun(online, run).length > 0

type NamedDeploy = NonNullable<(typeof namedDeploy)['_']['type']>

/** What a Work Unit needs of a Runner that reaches it, and the pool it takes a slot of, `io` when left out. */
export type WorkNeed = {
  readonly pool?: ResourcePool
  /** Each capability the claim's offer requires, the most specific to the work first. */
  readonly capabilities?: readonly RunnerCapability[]
  /** The platform the project it works on needs, null for none or while unknown. */
  readonly projectPlatform?: ProjectPlatform | null
  /** The setting by which a Runner may run it in an Environment; left out for work that never needs one. */
  readonly environment?: RunnerVmWork
} &
  /** An `open` Loop's orchestration, which a shared Runner runs only in docker, and not while its programs run in `vm`. */
  (
    | { readonly kind: 'orchestration'; readonly openNetwork: boolean }
    /** The choices the Step may launch on, and the sandbox it requires. */
    | {
        readonly kind: 'agent_step'
        readonly choices: readonly Pick<AgentChoice, 'harness' | 'model'>[]
        readonly sandbox: string | null
      }
    /** A `capture` Step, which launches no Harness. */
    | { readonly kind: 'capture' }
    /**
     * A found deploy script runs only on its requester's personal Runner: `personalOf`, null for a Run with none. A
     * deploy to a target that names Runners runs only on those: `named`. `unnamedDeploy` is one to a target that names
     * none.
     */
    | {
        readonly kind: 'verification'
        readonly personalOf?: string | null
        readonly named?: NamedDeploy
        readonly unnamedDeploy?: true
      }
  )

export const poolOf = (need: WorkNeed): ResourcePool => need.pool ?? 'io'

/** What `agentStepCapabilities` reads of an agent Step. */
export const agentStepNeedColumns = {
  appliesChange: sql<boolean>`${stepAttempts.launchJson}->'applyChange' IS NOT NULL`,
  usesSurfaces: sql<boolean>`${stepAttempts.launchJson}->'surfaces' IS NOT NULL`,
  finishedWork: sql<boolean>`${stepAttempts.launchJson}->'finishedWork' IS NOT NULL`,
  inRepository: sql<boolean>`${stepAttempts.repoBindingId} IS NOT NULL`,
  stepPlatform
}

export const captureNeed: WorkNeed & { readonly kind: 'capture' } = { kind: 'capture', capabilities: ['surfaces'] }

/** What an agent Step needs of its Runner: one in a repository is held to the base's Repository Profile. */
export const agentStepCapabilities = (step: {
  readonly appliesChange: boolean
  readonly usesSurfaces: boolean
  readonly finishedWork: boolean
  readonly inRepository: boolean
}): readonly RunnerCapability[] => [
  ...(step.appliesChange ? (['applyChange'] as const) : []),
  ...(step.usesSurfaces ? (['surfaces'] as const) : []),
  ...(step.finishedWork ? (['finishedWork'] as const) : []),
  ...(step.inRepository ? (['profile'] as const) : [])
]

/** As the claim's offer has it: `applyChange` runs no agent, and an Agent that requires a sandbox runs there. */
export const agentStepEnvironment = (step: {
  readonly appliesChange: boolean
  readonly sandbox: string | null
}): Pick<WorkNeed, 'environment'> => (step.appliesChange || step.sandbox !== null ? {} : { environment: 'agents' })

/** What `verificationNeed` reads of a verification, joined with its Work Unit and Run. */
export const verificationNeedColumns = {
  deploy: sql<boolean>`${runVerifications.deployJson} IS NOT NULL`,
  deployCommand: sql<boolean>`${runVerifications.commandJson}->>'run' IS NOT DISTINCT FROM ${deployCommandName}`,
  deployScriptFound: sql<boolean>`${runVerifications.deployScriptFoundAt} IS NOT NULL`,
  measure: sql<boolean>`${runVerifications.measureJson} IS NOT NULL`,
  resolve: sql<boolean>`${runVerifications.resolveJson} IS NOT NULL`,
  versions: sql<boolean>`${runVerifications.versionsJson} IS NOT NULL`,
  compare: sql<boolean>`${runVerifications.compareJson} IS NOT NULL`,
  surfaces: sql<boolean>`${runVerifications.surfacesJson} IS NOT NULL`,
  command: sql<boolean>`${runVerifications.commandJson} IS NOT NULL`,
  profile: sql<boolean>`${runVerifications.requestJson} IS NOT NULL`,
  heldWork: sql<boolean>`${runVerifications.heldWorkJson} IS NOT NULL`,
  profileOnly: onlyReadsProfile,
  namesSecrets,
  resourceClass: workUnits.resourceClass,
  requestedByUserId: runRequester,
  verificationPlatform,
  namedDeploy
}

type VerificationNeeds = {
  readonly deploy: boolean
  readonly deployCommand: boolean
  readonly deployScriptFound: boolean
  readonly measure: boolean
  readonly resolve: boolean
  readonly versions: boolean
  readonly compare: boolean
  readonly surfaces: boolean
  readonly command: boolean
  readonly profile: boolean
  readonly heldWork: boolean
  readonly profileOnly: boolean
  readonly namesSecrets: boolean
  readonly resourceClass: ResourceClass
  readonly requestedByUserId: string | null
  readonly verificationPlatform: ProjectPlatform | null
  readonly namedDeploy: NamedDeploy | null
}

/** Each capability `offeredVerification` requires for the verification. */
const verificationCapabilities = (verification: VerificationNeeds): readonly RunnerCapability[] => {
  const { deploy, measure, resolve, versions, compare, surfaces, command, profile } = verification

  const needed: readonly (readonly [RunnerCapability, boolean])[] = [
    ['deploy', deploy],
    ['measure', measure],
    ['resolve', resolve],
    ['versions', versions],
    ['compare', compare],
    ['surfaces', surfaces],
    ['command', command],
    ['profile', profile || command || deploy || measure],
    ['finishedWork', verification.heldWork],
    ['isolate', verification.resourceClass === 'exclusive' && verification.namedDeploy === null],
    ['deployBesideSlots', verification.namedDeploy !== null],
    ['deployFromRelease', verification.namedDeploy !== null],
    ['deploySecrets', verification.namedDeploy !== null]
  ]

  return needed.flatMap(([capability, needs]) => (needs ? [capability] : []))
}

/** What a verification needs of its Runner beyond running checks, from what it carries. */
export const verificationNeed = (verification: VerificationNeeds): WorkNeed & { readonly kind: 'verification' } => ({
  kind: 'verification',
  pool: resourcePool(verification.resourceClass),
  capabilities: verificationCapabilities(verification),
  projectPlatform: verification.verificationPlatform,
  ...(!verification.namesSecrets &&
  !verification.heldWork &&
  ((verification.profile && !verification.profileOnly) ||
    verification.measure ||
    (verification.command && !verification.deployCommand))
    ? { environment: 'checks' }
    : undefined),
  ...((verification.deploy || verification.deployCommand) && verification.namedDeploy === null
    ? { unnamedDeploy: true }
    : undefined),
  ...(verification.namedDeploy !== null
    ? { named: verification.namedDeploy }
    : verification.deployScriptFound && (verification.deploy || verification.command)
      ? { personalOf: verification.requestedByUserId }
      : undefined)
})

/** Whether the claim's offer leaves work that needs `need` to this Runner, whatever it can run. */
const isOffered = (runner: OnlineRunner, work: WorkFor, need: WorkNeed) => {
  if (need.kind !== 'verification') return reaches(runner, work, true)

  if (need.named !== undefined)
    return mayRunVersion(runner, work) && need.named.runners.some(named => named.serves && named.id === runner.id)

  return (
    reaches(runner, work, false) && (need.personalOf === undefined || runner.personalOwnerUserId === need.personalOf)
  )
}

const choicesLack = (lacks: readonly ChoiceLack[]): RunnerLack => {
  const signIns = new Map(
    lacks.flatMap(lack =>
      (lack.kind === 'harness' || lack.kind === 'provider') && lack.signIn !== undefined
        ? [[`${lack.signIn.harness}/${lack.signIn.provider}`, lack.signIn] as const]
        : []
    )
  )

  const models = new Set(lacks.flatMap(lack => (lack.kind === 'model' ? [lack.model] : [])))

  return {
    kind: 'harness',
    harnesses: [...new Set(lacks.flatMap(lack => (lack.kind === 'harness' ? [lack.harness] : [])))],
    ...(signIns.size === 0 ? undefined : { signIns: [...signIns.values()] }),
    ...(models.size === 0 ? undefined : { models: [...models] })
  }
}

/** Why the Runner cannot run work that needs `need`, as the claim's offer would leave it out; undefined when it can. */
const lackOf = (runner: OnlineRunner, need: WorkNeed): RunnerLack | undefined => {
  const { capabilities } = runner
  const missing = need.capabilities?.find(capability => capabilities[capability] !== true)
  const projectPlatform = need.projectPlatform ?? null

  if (projectPlatform !== null && !projectPlatformsOf(capabilities).includes(projectPlatform))
    return { kind: 'platform', platform: projectPlatform }

  switch (need.kind) {
    case 'orchestration':
      if (!need.openNetwork || runner.personalOwnerUserId !== undefined) return undefined

      if (!capabilities.sandboxBackends.includes('docker')) return { kind: 'sandbox', sandbox: 'docker' }

      return runner.inEnvironments?.includes('programs') === true ? { kind: 'open_network_in_vm' } : undefined
    case 'agent_step': {
      if (!runnerTakesAgentSteps(capabilities)) return { kind: 'agent_steps' }

      if (missing !== undefined) return { kind: 'capability', capability: missing }

      const needs = projectNeeds(projectPlatform)
      const supply = harnessesThatCanRun(capabilities, needs)

      const lacks = need.choices.map(choice => choiceLack(supply, choice))

      if (!lacks.includes(undefined)) return choicesLack(lacks.filter(lack => lack !== undefined))

      return need.sandbox === null || needs.srt === true || capabilities.sandboxBackends.includes(need.sandbox)
        ? undefined
        : { kind: 'sandbox', sandbox: need.sandbox }
    }

    case 'capture': {
      const personal = runner.personalOwnerUserId !== undefined

      if (runnerTakesCaptures({ personal, capabilities })) return undefined

      return personal && missing !== undefined
        ? { kind: 'capability', capability: missing }
        : { kind: 'sandbox', sandbox: 'host' }
    }

    case 'verification':
      return missing === undefined ? undefined : { kind: 'capability', capability: missing }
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
 * reaches at all is the Run's own `No eligible Runner is online`, unless only its requester's own Runner, or those its
 * Deploy Target names, may take it.
 */
export const unrunnable = (online: readonly OnlineRunner[], work: WorkFor, need: WorkNeed): Unrunnable | undefined => {
  const personalOf = need.kind === 'verification' ? need.personalOf : undefined

  if (personalOf === null) return { why: unrunnableWords([], 'no_requester'), lacking: [] }

  const reaching = online.filter(runner => isOffered(runner, work, need))

  if (reaching.length === 0 && need.kind === 'verification' && need.named !== undefined)
    return {
      why: namedRunnersOfflineWords(need.named.target, need.named.runners),
      lacking: []
    }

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

/**
 * The `online` Runners that could run work that needs `need` and drain for an update, while none that could run it
 * takes work: the work waits for one of them to switch.
 */
export const drainingForUpdate = (
  online: readonly OnlineRunner[],
  work: WorkFor & { readonly heldIn: string | null },
  need: WorkNeed
) => {
  const able = ableRunners(online, work, need)

  return able.some(runner => takesNeed(runner, need)) ? [] : able.filter(runner => runner.updateDrain !== undefined)
}

/**
 * The `online` Runners that could run work that needs `need` and paused claiming because their disk is low, while none
 * that could run it takes work: the work waits for free space to recover.
 */
export const pausedForDiskLow = (
  online: readonly OnlineRunner[],
  work: WorkFor & { readonly heldIn: string | null },
  need: WorkNeed
) => {
  const able = ableRunners(online, work, need)

  return able.some(runner => takesNeed(runner, need)) ? [] : able.filter(runner => runner.diskLow === true)
}

/**
 * The `online` Runners that could run work that needs `need` and hold it back under host pressure: while none that
 * could run it takes it, those under pressure; while every one that takes it is full, those whose compute slots
 * `cpuThrottled` names as lowered under CPU contention. The work waits for the pressure to subside. A
 * deploy to a target that names its Runners waits only for memory pressure, on those without `deployUnderMemoryPressure`.
 */
export const heldBackByHostPressure = (
  online: readonly OnlineRunner[],
  work: WorkFor & { readonly heldIn: string | null },
  need: WorkNeed,
  cpuThrottled: ReadonlySet<string> = new Set()
) => {
  const able = ableRunners(online, work, need)
  const taking = able.filter(runner => takesNeed(runner, need))

  if (isNamedDeployNeed(need)) return taking.length === 0 ? able.flatMap(holdingDeploysForMemory) : []

  const pressured = (taking.length === 0 ? able : taking.filter(runner => cpuThrottled.has(runner.id))).flatMap(
    runner => underPressure(runner, ({ code }) => code !== 'memory_short')
  )

  if (pressured.length > 0) return pressured

  const short = taking.flatMap(runner =>
    need.environment !== undefined && runner.inEnvironments?.includes(need.environment) === true
      ? underPressure(runner, ({ code }) => code === 'memory_short')
      : []
  )

  return short.length === taking.length ? short : []
}

const underPressure = (runner: OnlineRunner, holds: (report: HostPressureReport) => boolean) => {
  const hostPressure = runner.hostPressure?.filter(holds) ?? []

  return hostPressure.length === 0 ? [] : [{ ...runner, hostPressure }]
}

const holdingDeploysForMemory = (runner: OnlineRunner) =>
  runner.capabilities.deployUnderMemoryPressure === true
    ? []
    : underPressure(runner, ({ code }) => code === 'memory_pressure')

const isNamedDeployNeed = (need: WorkNeed) => need.kind === 'verification' && need.named !== undefined

/** Whether a claim of the Runner that asks for work that needs `need` is admitted now, whatever its pool has free. */
export const admitsClaimFor = (runner: OnlineRunner, need: WorkNeed) =>
  isNamedDeployNeed(need) ? runner.takesNamedDeploys : runner.takesWork

/** Whether the Runner claims work that needs `need` beside its slots, so neither they nor its CPU gate hold it back. */
export const takesBesideSlots = (runner: OnlineRunner, need: WorkNeed) =>
  need.kind === 'verification' &&
  (need.named !== undefined
    ? runner.capabilities.deployBesideSlots === true
    : need.unnamedDeploy === true
      ? runner.capabilities.unnamedDeployBesideSlots === true
      : need.capabilities?.includes('resolve') === true && runner.capabilities.resolveBesideSlots === true)

/** Whether a claim of the Runner takes work that needs `need` now: one under CPU pressure may take no compute work. */
export const takesNeed = (runner: OnlineRunner, need: WorkNeed) =>
  poolOf(need) === 'compute' && !takesBesideSlots(runner, need) ? runner.takesCompute : admitsClaimFor(runner, need)

/**
 * The `online` Runners that reach work that needs `need` and can run it, whether or not they take work now; `heldIn` is
 * where a dev version was deployed.
 */
export const ableRunners = (
  online: readonly OnlineRunner[],
  work: WorkFor & { readonly heldIn: string | null },
  need: WorkNeed
) =>
  online.filter(
    runner =>
      (work.heldIn === null || runner.workspaceId === work.heldIn) &&
      isOffered(runner, work, need) &&
      lackOf(runner, need) === undefined
  )

/**
 * The replicas of each of `runnerIds` that take work at `now`, with the Runs whose Work Units, or whose agents' own
 * checks, hold their slots.
 */
export const acceptingReplicasOf = (
  db: Pick<KitmanDb['Service'] | Transaction, 'select'>,
  runnerIds: readonly string[],
  now: Date
): Effect.Effect<ReadonlyMap<string, readonly ReplicaHolding[]>, Error> =>
  runnerIds.length === 0
    ? Effect.succeed(new Map())
    : Effect.gen(function* () {
        const replicas = yield* db
          .select({
            id: runnerReplicas.id,
            runnerId: runnerReplicas.runnerId,
            capacity: runnerReplicas.capacityJson,
            turn: runnerReplicas.claimTurn,
            computeTurn: runnerReplicas.computeClaimTurn,
            telemetry: runnerReplicas.telemetryJson,
            problems: runners.problemsJson
          })
          .from(runnerReplicas)
          .innerJoin(runners, eq(runners.id, runnerReplicas.runnerId))
          .where(and(inArray(runnerReplicas.runnerId, [...runnerIds]), takesWork(now)))

        const leases =
          replicas.length === 0
            ? []
            : yield* db
                .select({
                  id: workUnits.id,
                  replicaId: workUnits.leaseRunnerReplicaId,
                  runId: workUnits.runId,
                  resourceClass: workUnits.resourceClass
                })
                .from(workUnits)
                .where(
                  and(
                    sql`${workUnits.status} = 'active'`,
                    isNotNull(workUnits.leaseId),
                    inArray(
                      workUnits.leaseRunnerReplicaId,
                      replicas.map(replica => replica.id)
                    ),
                    gt(workUnits.leaseExpiresAt, now),
                    not(runsBesideSlots(workUnits.id, workUnits.leaseRunnerReplicaId))
                  )
                )

        const byRunner = new Map<string, ReplicaHolding[]>()

        for (const replica of replicas) {
          const held = leases.filter(lease => lease.replicaId === replica.id)

          const heldIn = (pool: ResourcePool) =>
            held.flatMap(lease => (resourcePool(lease.resourceClass) === pool ? [lease.runId] : []))

          // A report outlives a Step that has ended since, whose checks ended with it.
          const heldByStepChecks = (replica.telemetry.stepChecks ?? []).flatMap(stepId =>
            held.flatMap(lease => (lease.id === stepId ? [lease.runId] : []))
          )

          const configured = replica.capacity?.computeConcurrency
          const cpuContended = replica.problems.some(problem => problem.code === 'host_overloaded')

          const computeSlots =
            cpuContended && configured !== undefined ? computeSlotsUnderCpuContention(configured) : configured

          byRunner.set(replica.runnerId, [
            ...(byRunner.get(replica.runnerId) ?? []),
            {
              pools: {
                io: { slots: replica.capacity?.ioConcurrency, runs: heldIn('io'), turn: replica.turn },
                compute: {
                  slots: computeSlots,
                  runs: [...heldIn('compute'), ...heldByStepChecks],
                  turn: replica.computeTurn
                }
              },
              ...(held.some(lease => lease.resourceClass === 'exclusive') ? { exclusive: true as const } : undefined),
              ...(computeSlots !== configured ? { cpuThrottled: true as const } : undefined)
            }
          ])
        }

        return byRunner
      })

/** A Run whose work a Runner draining for an update holds, with what decides who may see it. */
export interface HeldRun extends DrainWaitRun {
  readonly workspaceId: string
  readonly teamId: string | null
  readonly privateTeam: boolean
  /** Whether the fiber's TeamReader may read its Team. */
  readonly readable: boolean
}

/** What names a Run and decides who may see it, read of `runs` with its Task and Team. */
const namedRunColumns = Effect.map(TeamReader, reader => ({
  runId: runs.id,
  loopId: runs.loopId,
  taskKey: tasks.taskKey,
  workspaceId: runs.workspaceId,
  teamId: runs.teamId,
  privateTeam: sql<boolean>`coalesce(${teams.visibility} = 'private', false)`,
  readable: sql<boolean>`${readableRun(reader) ?? sql`true`}`
}))

const heldRunOf = ({ taskKey, ...run }: Omit<HeldRun, 'taskKey'> & { readonly taskKey: string | null }): HeldRun => ({
  ...run,
  ...(taskKey === null || taskKey === '' ? undefined : { taskKey })
})

/** The Runs of `runIds` that exist, by id, oldest first. */
export const runsNamed = (
  db: Pick<KitmanDb['Service'] | Transaction, 'select'>,
  runIds: readonly string[]
): Effect.Effect<ReadonlyMap<string, HeldRun>, Error> =>
  runIds.length === 0
    ? Effect.succeed(new Map())
    : Effect.gen(function* () {
        const rows = yield* db
          .select(yield* namedRunColumns)
          .from(runs)
          .leftJoin(tasks, eq(tasks.id, runs.taskId))
          .leftJoin(teams, eq(teams.id, runs.teamId))
          .where(inArray(runs.id, [...runIds]))
          .orderBy(asc(runs.createdAt), asc(runs.id))

        return new Map(rows.map(row => [row.runId, heldRunOf(row)]))
      })

/** The Runs whose work each of `runnerIds` holds a live lease on at `now`: what a Runner draining for an update waits for. */
export const runsHeldBy = (
  db: Pick<KitmanDb['Service'] | Transaction, 'select'>,
  runnerIds: readonly string[],
  now: Date
): Effect.Effect<ReadonlyMap<string, readonly HeldRun[]>, Error> =>
  runnerIds.length === 0
    ? Effect.succeed(new Map())
    : Effect.gen(function* () {
        const rows = yield* db
          .select({ runnerId: runnerReplicas.runnerId, ...(yield* namedRunColumns) })
          .from(workUnits)
          .innerJoin(runnerReplicas, eq(runnerReplicas.id, workUnits.leaseRunnerReplicaId))
          .innerJoin(runs, eq(runs.id, workUnits.runId))
          .leftJoin(tasks, eq(tasks.id, runs.taskId))
          .leftJoin(teams, eq(teams.id, runs.teamId))
          .where(
            and(
              inArray(runnerReplicas.runnerId, [...runnerIds]),
              sql`${workUnits.status} = 'active'`,
              isNotNull(workUnits.leaseId),
              gt(workUnits.leaseExpiresAt, now)
            )
          )
          .orderBy(asc(runs.createdAt), asc(runs.id))

        const held = new Map<string, HeldRun[]>()

        for (const { runnerId, ...row } of rows) {
          const runsSoFar = held.get(runnerId) ?? []

          if (!runsSoFar.some(run => run.runId === row.runId)) held.set(runnerId, [...runsSoFar, heldRunOf(row)])
        }

        return held
      })

/** The held Runs `seen` lets a reader name, and how many more stay unnamed. */
export const drainWaits = (held: readonly HeldRun[], seen: (run: HeldRun) => boolean) => {
  const named = held.filter(run => run.readable && seen(run))

  return {
    waitingFor: named.map(({ runId, loopId, taskKey }) => ({
      runId,
      loopId,
      ...(taskKey === undefined ? undefined : { taskKey })
    })),
    ...(named.length === held.length ? undefined : { othersWaitingFor: held.length - named.length })
  }
}
