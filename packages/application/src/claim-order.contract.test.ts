import { afterAll, describe, expect, it } from '@effect/vitest'
import type {
  HarnessProviders,
  HarnessWayIn,
  ProjectPlatform,
  ResourceClass,
  ResourcePool,
  RunnerCapabilities,
  RunnerRunSandboxes,
  RunnerVmWork,
  RunSandbox,
  VmLogins
} from '@kitman/core'
import { createId, journalSuccess, queueWords, type RunDisplayState } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { mergeTurnResource } from '@kitman/core/resource-claim'
import { agedUrgency, claimRankOf, compareClaimOrder, passedBoundAt, type ClaimTurn } from '@kitman/core/run-queue'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  changeRequests,
  kitVersions,
  kits,
  members,
  missionMembers,
  missions,
  organizations,
  questions,
  releaseDrainMerges,
  releases,
  policyBlocks,
  repoBindings,
  resourceClaims,
  runnerHarnessHolds,
  runnerLogins,
  runnerLosses,
  runnerReplicas,
  runnerWorkspaceAttachments,
  runners,
  runJournalActivities,
  runs,
  runVerifications,
  stepAttempts,
  taskTeams,
  teamDeliverySettings,
  taskTypes,
  tasks,
  teamMembers,
  teams,
  transcriptEntries,
  users,
  visionMembers,
  visions,
  workflowStates,
  workUnits,
  type ProgramStepLaunch
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seededStateId, seedTask, seedTeam } from '@kitman/db/test-tasks'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, getTableName, inArray, isNotNull, sql } from 'drizzle-orm'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schedule from 'effect/Schedule'
import { KitmanDb, KitmanDbLive } from './db'
import { recordSizes } from './expected-size'
import { approveUnchangedDeployFiles, UnchangedDeployFiles } from './deploy-approvals.test-support'
import { deployedLoop } from './deployed-loop.test-support'
import { insertAgentStepUnit, insertOrchestration } from './program-journal'
import { claimInOrder, ProgramRunStore, ProgramRunStoreLive, type ClaimedOrchestration } from './program-run.store'
import { lossesLimit } from './program-run/lost-runners'
import {
  claimHoursPerPriorityLevel,
  claimLatestOverdue,
  claimOrderBy,
  claimOverdueSince,
  claimPriority,
  claimQueued,
  claimServed
} from './program-run/shared'
import { recordDeployNeedsSshAgent, unusableDeploySshAgents } from './deploy-ssh-agents'
import { recordProjectPlatform } from './project-platform'
import { recordSubscriptionsBlocked } from './subscription-policy'
import { releaseDrained } from './release-drained'
import { runDisplays } from './run-displays'
import { runHeaderOf } from './run-header'
import { listRuns } from './run-list'
import { runFromRow } from './run.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const client = scratchDatabase('claim-order')

const database = KitmanDbLive.pipe(Layer.provide(client))

const runtime = ManagedRuntime.make(
  ProgramRunStoreLive.pipe(
    Layer.provideMerge(database),
    Layer.provide(TasksLive.pipe(Layer.provide(database))),
    Layer.provide(UnchangedDeployFiles),
    Layer.provideMerge(client)
  )
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

const hoursAgo = (hours: number) => toDate(wallClockMillis() - hours * 3_600_000)

const loop = 'finisher'

const plan = { command: 'bun bench.ts', metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }] } as const

/** A Workspace of its own, so one test's queue is not another's. */
const workspace = Effect.gen(function* () {
  const db = yield* KitmanDb
  const id = `claim-order-${createId()}`
  const teamId = `${id}-team`
  const repoBindingId = `${id}-repo`

  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id, name: id, slug: id, createdAt: now })
  yield* db.insert(teams).values({ id: teamId, organizationId: id, name: teamId, createdAt: now, updatedAt: now })
  yield* db.insert(repoBindings).values({
    id: repoBindingId,
    workspaceId: id,
    teamId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: id,
    name: 'platform',
    defaultTargetBranch: 'main',
    createdAt: now,
    updatedAt: now
  })
  // The tag `deployingTo` deploys: a target that names Runners takes only released ones.
  yield* db.insert(releases).values({
    id: `${id}-release`,
    workspaceId: id,
    repoBindingId,
    tag: 'v1.2.0',
    version: '1.2.0',
    prerelease: false,
    revision: 'c'.repeat(40),
    source: 'forge',
    publishedAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: `${id}-agent`,
    name: 'runner',
    hostId: `${id}-host`,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId: id, runnerId: `${id}-runner` }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: `${id}-runner`,
    workspaceId: id,
    agentIdentityId: `${id}-agent`,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: 'One-slot runner',
    status: 'active',
    capabilitiesJson: {
      harnesses: ['pi'],
      configWriters: [],
      sandboxBackends: ['host'],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {},
      profile: true
    },
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: `${id}-replica`,
    workspaceId: id,
    runnerId: `${id}-runner`,
    name: `${id}-replica`,
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* deployedLoop({
    workspaceId: id,
    digest: digestSha256(id, 'hex'),
    loopSlug: loop,
    manifest: { id: loop, capabilities: ['verify', 'measure', 'ask'], checkout: 'none' },
    bundle: id
  })

  const [version] = yield* db
    .select({ id: kitVersions.id })
    .from(kitVersions)
    .innerJoin(kits, eq(kits.id, kitVersions.kitId))
    .where(eq(kits.workspaceId, id))

  return { id, teamId, repoBindingId, kitVersionId: version?.id ?? '' }
})

type Workspace = Effect.Success<typeof workspace>

const openRun = (
  space: Workspace,
  createdAt: Date,
  options: {
    readonly parent?: string
    readonly status?: 'running' | 'completed'
    readonly taskId?: string
    readonly input?: Record<string, string>
    readonly teamId?: string
    readonly kitVersionId?: string
    readonly role?: 'release'
    readonly loopId?: string
    readonly projectPlatform?: ProjectPlatform
    /** `user-1` when left out, and nobody when null. */
    readonly requestedByUserId?: string | null
    readonly runSandbox?: RunSandbox
  } = {}
) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const runId = createId()
    const requestedByUserId = options.requestedByUserId === undefined ? 'user-1' : options.requestedByUserId

    yield* db.insert(runs).values({
      id: runId,
      workspaceId: space.id,
      teamId: options.teamId ?? space.teamId,
      loopId: options.loopId ?? loop,
      resourceVersion: 1,
      claimable: false,
      status: options.status ?? 'running',
      kitVersionId: options.kitVersionId ?? space.kitVersionId,
      kitBundleDigest: digestSha256(space.id, 'hex'),
      repoBindingId: space.repoBindingId,
      grantedCapabilities: ['verify', 'measure', 'ask', 'run_command', 'publish_release', 'read_change_request'],
      ...(options.parent === undefined ? undefined : { parentRunId: options.parent, parentDeferredName: runId }),
      ...(options.taskId === undefined ? undefined : { taskId: options.taskId }),
      ...(options.input === undefined ? undefined : { inputJson: options.input }),
      ...(options.role === undefined ? undefined : { role: options.role }),
      ...(options.projectPlatform === undefined ? undefined : { projectPlatform: options.projectPlatform }),
      ...(options.runSandbox === undefined ? undefined : { sandbox: options.runSandbox }),
      triggerJson: {
        event: 'manual.requested',
        eventId: runId,
        occurredAt: createdAt.toISOString(),
        metadata: requestedByUserId === null ? {} : { requestedByUserId }
      },
      // SAFETY: nothing here reads the Run's state.
      stateJson: {} as never,
      createdAt,
      updatedAt: createdAt
    })

    return runId
  })

/** Makes the Workspace's Team hold Tasks, and gives a Task of each stored priority: 0 none, 1 urgent to 4 low. */
const taskBoard = (space: Workspace) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const stateId = `${space.id}-todo`
    let number = 0

    yield* db
      .insert(taskTeams)
      .values({ teamId: space.teamId, workspaceId: space.id, key: 'KIT', defaultStateId: stateId })
    yield* db
      .insert(workflowStates)
      .values({ id: stateId, teamId: space.teamId, name: 'Todo', category: 'unstarted', position: 0, color: '#000' })

    // A new Workspace already has the seeded Task Types.
    const [type] = yield* db
      .select({ id: taskTypes.id })
      .from(taskTypes)
      .where(and(eq(taskTypes.workspaceId, space.id), eq(taskTypes.name, 'Feature')))

    if (type === undefined) return yield* Effect.die('Expected the seeded Feature Task Type')

    const typeId = type.id

    return (priority: number) =>
      Effect.gen(function* () {
        number += 1
        const id = `${space.id}-task-${number}`

        yield* db.insert(tasks).values({
          id,
          workspaceId: space.id,
          teamId: space.teamId,
          number,
          taskKey: `KIT-${number}`,
          title: `Task ${number}`,
          typeId,
          stateId,
          stateCategory: 'unstarted',
          priority,
          creatorActorType: 'human',
          creatorActorId: 'user-1',
          originJson: { kind: 'manual' },
          sortKey: `${number}`
        })

        return id
      })
  })

const orchestrate = (space: Workspace, runId: string, teamId = space.teamId, queuedAt = toDate(wallClockMillis())) =>
  Effect.flatMap(KitmanDb, db => insertOrchestration(db, { id: runId, workspaceId: space.id, teamId }, queuedAt))

/** Sets how many hours the Workspace's Team's queued work waits for each priority level it gains. */
const agesEvery = (space: Workspace, hoursPerPriorityLevel: number) =>
  Effect.flatMap(KitmanDb, db =>
    db.insert(teamDeliverySettings).values({ teamId: space.teamId, workspaceId: space.id, hoursPerPriorityLevel })
  )

/** Records `count` Work Units of the Workspace that its Runners finished `hours` ago, the throughput a claim reads. */
const served = (
  space: Workspace,
  count: number,
  hours: number,
  options: { readonly teamId?: string; readonly runId?: string } = {}
) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const settledAt = hoursAgo(hours)
    const teamId = options.teamId ?? space.teamId
    const runId = options.runId ?? (yield* openRun(space, settledAt, { status: 'completed', teamId }))

    yield* db.insert(workUnits).values(
      Array.from({ length: count }, () => ({
        id: createId(),
        workspaceId: space.id,
        teamId,
        runId,
        kind: 'agent_step' as const,
        status: 'completed' as const,
        settledAt,
        createdAt: settledAt,
        updatedAt: settledAt
      }))
    )
  })

/** Another Team of the Workspace. */
const otherTeam = (space: Workspace) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const id = `${space.id}-other-team`
    const now = toDate(wallClockMillis())

    yield* db.insert(teams).values({ id, organizationId: space.id, name: id, createdAt: now, updatedAt: now })

    return id
  })

/** A dev version of the Workspace's Kit, deployed for `userId`. */
const devVersion = (space: Workspace, userId: string) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const [current] = yield* db.select().from(kitVersions).where(eq(kitVersions.id, space.kitVersionId))

    if (current === undefined) return yield* Effect.die('no Kit version')
    const id = createId()

    yield* db.insert(kitVersions).values({
      ...current,
      id,
      kitId: null,
      workspaceId: space.id,
      number: current.number + 1,
      status: 'dev',
      deployedForUserId: userId
    })

    return id
  })

const agentStep = (
  space: Workspace,
  runId: string,
  options: {
    readonly harness?: string
    readonly deferredName?: string
    readonly timeoutMillis?: number
    readonly applyChange?: { readonly revision: string }
    readonly finishedWork?: true
    readonly repoBindingId?: string
    /** `write` in a repository when left out, and `none` in none. */
    readonly checkout?: 'none'
    readonly sandbox?: 'docker'
    readonly choices?: NonNullable<ProgramStepLaunch['choices']>
    readonly cannotServe?: NonNullable<ProgramStepLaunch['cannotServe']>
    readonly secrets?: readonly string[]
  } = {}
) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const now = toDate(wallClockMillis())
    const attemptId = createId()

    yield* db.insert(stepAttempts).values({
      id: attemptId,
      workspaceId: space.id,
      teamId: space.teamId,
      runId,
      stepKey: attemptId,
      sequence: 0,
      required: true,
      outputRejections: 0,
      reviewEvidenceJson: [],
      attempt: 1,
      status: 'waiting',
      inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
      executionJson: { agent: { id: 'worker' }, metadata: {} },
      deferredName: options.deferredName ?? `step/${attemptId}`,
      checkout: options.checkout ?? (options.repoBindingId === undefined ? 'none' : 'write'),
      ...(options.repoBindingId === undefined ? undefined : { repoBindingId: options.repoBindingId }),
      launchJson: {
        role: 'worker',
        agentId: 'worker',
        harness: options.harness ?? 'pi',
        ...(options.sandbox === undefined ? undefined : { sandbox: options.sandbox }),
        prompt: 'Work',
        outputSchema: { type: 'object' },
        ...(options.timeoutMillis === undefined ? undefined : { timeoutMillis: options.timeoutMillis }),
        ...(options.applyChange === undefined ? undefined : { applyChange: options.applyChange }),
        ...(options.finishedWork === undefined ? undefined : { finishedWork: options.finishedWork }),
        ...(options.choices === undefined ? undefined : { choices: options.choices }),
        ...(options.cannotServe === undefined ? undefined : { cannotServe: options.cannotServe }),
        ...(options.secrets === undefined ? undefined : { secrets: options.secrets })
      },
      createdAt: now,
      updatedAt: now
    })
    yield* insertAgentStepUnit(db, {
      id: attemptId,
      workspaceId: space.id,
      teamId: space.teamId,
      runId,
      launchJson: null,
      createdAt: now
    })

    return attemptId
  })

// A slot runs one Work Unit, so each claim comes from a slot of its own, and a retry from the slot that sent it.
const slots = new Map<string, string>()

const slotOf = (idempotencyKey: string) => {
  const slot = slots.get(idempotencyKey) ?? `slot-${slots.size + 1}`
  slots.set(idempotencyKey, slot)

  return slot
}

const runner = (
  space: Workspace,
  overrides: {
    readonly harnesses?: readonly string[]
    readonly harnessProviders?: HarnessProviders
    readonly measures?: boolean
    readonly teamIds?: readonly string[]
    readonly projectPlatforms?: readonly ProjectPlatform[]
    readonly harnessesInSrt?: readonly string[]
    readonly appliesChanges?: boolean
    readonly pushesFinishedWork?: boolean
    /** The Workspace's other Runner, as `secondRunner` adds it. */
    readonly second?: true
    readonly personalOwnerUserId?: string
    readonly vmLogins?: VmLogins
    readonly harnessKeys?: HarnessProviders
    readonly runSandboxes?: RunnerRunSandboxes
  } = {}
) => {
  const which = overrides.second === true ? '-2' : ''

  const slotless = {
    workspaceId: space.id,
    teamIds: overrides.teamIds ?? [space.teamId],
    ...(overrides.personalOwnerUserId === undefined
      ? undefined
      : { personalOwnerUserId: overrides.personalOwnerUserId }),
    runnerId: `${space.id}-runner${which}`,
    runnerReplicaId: `${space.id}-replica${which}`,
    capacitySlot: 'slot-1',
    leaseDurationSeconds: 60,
    readsProfiles: true
  }

  const capabilities = {
    harnesses: overrides.harnesses ?? ['pi'],
    sandboxBackends: ['host'],
    ...(overrides.projectPlatforms === undefined ? undefined : { projectPlatforms: overrides.projectPlatforms }),
    ...(overrides.harnessesInSrt === undefined ? undefined : { harnessesInSrt: overrides.harnessesInSrt }),
    ...(overrides.harnessProviders === undefined ? undefined : { harnessProviders: overrides.harnessProviders }),
    ...(overrides.vmLogins === undefined ? undefined : { vmLogins: overrides.vmLogins }),
    ...(overrides.harnessKeys === undefined ? undefined : { harnessKeys: overrides.harnessKeys }),
    ...(overrides.runSandboxes === undefined ? undefined : { runSandboxes: overrides.runSandboxes }),
    ...(overrides.appliesChanges === undefined ? undefined : { appliesChanges: overrides.appliesChanges }),
    ...(overrides.pushesFinishedWork === undefined ? undefined : { pushesFinishedWork: overrides.pushesFinishedWork })
  }

  const measures = overrides.measures ?? true

  type Claiming = Parameters<typeof answered>

  /** The claim a Runner's slot makes: the kinds in order, each until one gives a Work Unit. */
  const claim = (...claiming: Claiming) => Effect.map(answered(...claiming), ({ work }) => work)

  /** What `claim` gives, and what was held back for memory. */
  const answered = (
    idempotencyKey: string = createId(),
    heldOnly?: boolean,
    takes: {
      /** `io` when left out, which `verifying` queues for too. */
      readonly pool?: ResourcePool
      readonly resolves?: boolean
      readonly readsReleaseBuilds?: boolean
      readonly resolveOnly?: boolean
      readonly readsProfileChanges?: boolean
      readonly isolates?: boolean
      readonly deploys?: boolean
      readonly deployOnly?: boolean
      readonly unnamedDeployOnly?: boolean
      readonly deploysBesideSlots?: boolean
      readonly withoutChecks?: boolean
      readonly withoutPrograms?: boolean
      readonly withoutAgents?: boolean
      readonly carriesOn?: readonly string[]
      /** The Runner runs its checks in Environments, and has this much memory for one more; no limit when undefined. */
      readonly inEnvironments?: { readonly freeMemoryMib: number | undefined; readonly work?: readonly RunnerVmWork[] }
    } = {},
    capacitySlot = slotOf(idempotencyKey)
  ) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore
      const claimant = { ...slotless, capacitySlot, pool: takes.pool ?? ('io' as const) }

      const deploying = {
        ...(takes.deploys === true ? { deploys: true, runsCommands: true } : undefined),
        ...(takes.deployOnly === undefined ? undefined : { deployOnly: takes.deployOnly }),
        ...(takes.unnamedDeployOnly === undefined ? undefined : { unnamedDeployOnly: takes.unnamedDeployOnly }),
        ...(takes.deploysBesideSlots === undefined ? undefined : { deploysBesideSlots: takes.deploysBesideSlots }),
        ...(takes.withoutChecks === undefined ? undefined : { withoutChecks: takes.withoutChecks }),
        ...(takes.withoutPrograms === undefined ? undefined : { withoutPrograms: takes.withoutPrograms }),
        ...(takes.withoutAgents === undefined ? undefined : { withoutAgents: takes.withoutAgents }),
        ...(takes.carriesOn === undefined ? undefined : { carriesOn: takes.carriesOn })
      }

      const environments =
        takes.inEnvironments === undefined
          ? undefined
          : {
              inEnvironments: takes.inEnvironments.work ?? (['checks'] as const),
              freeMemoryMib: takes.inEnvironments.freeMemoryMib
            }

      const asking = {
        ...claimant,
        ...capabilities,
        ...environments,
        measures,
        idempotencyKey,
        heldOnly,
        ...(takes.resolves === undefined ? undefined : { resolves: takes.resolves }),
        ...(takes.readsReleaseBuilds === undefined ? undefined : { readsReleaseBuilds: takes.readsReleaseBuilds }),
        ...(takes.resolveOnly === undefined ? undefined : { resolveOnly: takes.resolveOnly }),
        ...(takes.readsProfileChanges === undefined ? undefined : { readsProfileChanges: takes.readsProfileChanges }),
        ...(takes.isolates === undefined ? undefined : { isolates: takes.isolates }),
        ...deploying
      }

      const order = (pass: { readonly withoutEnvironments?: boolean | undefined }) =>
        store.claimOrder({ ...asking, ...pass })

      const { work, heldBack } = yield* claimInOrder(order, (kind, pass) =>
        Effect.gen(function* () {
          const claims = {
            orchestration: store.claimOrchestration({
              ...claimant,
              ...environments,
              ...pass,
              idempotencyKey,
              sandboxBackends: ['host']
            }),
            agent_step: store.claimAgentStep({
              ...claimant,
              ...capabilities,
              ...environments,
              ...pass,
              ...deploying,
              idempotencyKey
            }),
            finished_judgement: store.claimAgentStep({
              ...claimant,
              ...capabilities,
              idempotencyKey,
              finishedJudgement: true
            }),
            verification: store.claimVerification({
              ...claimant,
              ...environments,
              ...pass,
              idempotencyKey,
              measures,
              ...(overrides.projectPlatforms === undefined
                ? undefined
                : { projectPlatforms: overrides.projectPlatforms }),
              ...(takes.resolves === undefined ? undefined : { resolves: takes.resolves }),
              ...(takes.readsReleaseBuilds === undefined
                ? undefined
                : { readsReleaseBuilds: takes.readsReleaseBuilds }),
              ...(takes.resolveOnly === undefined ? undefined : { resolveOnly: takes.resolveOnly }),
              ...(takes.readsProfileChanges === undefined
                ? undefined
                : { readsProfileChanges: takes.readsProfileChanges }),
              ...(takes.isolates === undefined ? undefined : { isolates: takes.isolates }),
              ...deploying
            })
          }

          const unit = yield* claims[kind]

          if (unit === undefined) return undefined

          if ('attempt' in unit) return { kind, id: unit.attempt.id, runId: unit.attempt.runId }

          if ('verification' in unit) return { kind, id: unit.verification.id, runId: unit.verification.runId, unit }

          return { kind, id: unit.id, runId: unit.runId, orchestration: unit }
        })
      )

      return { work, heldBack }
    })

  return {
    claimant: { ...slotless, capacitySlot: 'slot-1', pool: 'io' as const },
    stepClaimant: { ...slotless, ...capabilities },
    claim,
    answered
  }
}

const limitReplica = (space: Workspace, ioConcurrency: number, computeConcurrency = 1) =>
  Effect.flatMap(KitmanDb, db =>
    db
      .update(runnerReplicas)
      .set({ capacityJson: { ioConcurrency, computeConcurrency } })
      .where(eq(runnerReplicas.id, `${space.id}-replica`))
  )

/**
 * Makes `home`'s Runner the personal Runner of user-1, who requests every Run, attached to `away`. `away`'s own Runner
 * is disabled unless `awayRunner` is `active`.
 */
const sharePersonalRunner = (
  home: Workspace,
  away: Workspace,
  options: { readonly awayRunner?: 'active' | 'disabled' } = {}
) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const owner = 'user-1'
    const now = toDate(wallClockMillis())

    yield* db
      .insert(users)
      .values({ id: owner, name: 'User', email: `${owner}@example.com` })
      .onConflictDoNothing()

    for (const space of [home, away])
      yield* db
        .insert(members)
        .values({ id: `${space.id}-member`, organizationId: space.id, userId: owner, createdAt: now })
    yield* db
      .update(runners)
      .set({ scopeKind: 'personal', ownerUserId: owner, teamAccessMode: 'all' })
      .where(eq(runners.id, `${home.id}-runner`))
    yield* db.insert(runnerWorkspaceAttachments).values({ runnerId: `${home.id}-runner`, workspaceId: away.id })

    if (options.awayRunner !== 'active')
      yield* db
        .update(runners)
        .set({ status: 'disabled' })
        .where(eq(runners.id, `${away.id}-runner`))
  })

/** Makes the Workspace's Runner the personal one of `owner`, a member there. */
const belongsTo = (space: Workspace, owner: string) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db
      .insert(users)
      .values({ id: owner, name: 'User', email: `${owner}@example.com` })
      .onConflictDoNothing()
    yield* db
      .insert(members)
      .values({ id: `${space.id}-member`, organizationId: space.id, userId: owner, createdAt: hoursAgo(1) })
    yield* db
      .update(runners)
      .set({ scopeKind: 'personal', ownerUserId: owner, teamAccessMode: 'all' })
      .where(eq(runners.id, `${space.id}-runner`))
  })

/** The claim of the slot of `home`'s Runner once `sharePersonalRunner` made it personal: the id of what it takes. */
const personalRunner = (home: Workspace, away: Workspace) => {
  const claimant = {
    workspaceId: home.id,
    teamIds: [],
    everyTeam: true,
    attachedWorkspaceIds: [away.id],
    personalOwnerUserId: 'user-1',
    runnerId: `${home.id}-runner`,
    runnerReplicaId: `${home.id}-replica`,
    capacitySlot: 'slot-1',
    pool: 'io' as const,
    leaseDurationSeconds: 60,
    readsProfiles: true,
    measures: true,
    harnesses: ['pi'],
    sandboxBackends: ['host']
  }

  const claim = Effect.gen(function* () {
    const store = yield* ProgramRunStore
    const idempotencyKey = createId()

    const { work } = yield* claimInOrder(
      () => store.claimOrder({ ...claimant, idempotencyKey }),
      (kind, { turn }) =>
        Effect.gen(function* () {
          if (kind === 'verification')
            return (yield* store.claimVerification({ ...claimant, idempotencyKey, turn }))?.verification.id

          if (kind === 'agent_step')
            return (yield* store.claimAgentStep({ ...claimant, idempotencyKey, turn }))?.attempt.id

          return undefined
        })
    )

    return work
  })

  return { claim }
}

/** Ends a Work Unit, freeing the slot its lease held. */
const complete = (workUnitId: string) =>
  Effect.flatMap(KitmanDb, db => db.update(workUnits).set({ status: 'completed' }).where(eq(workUnits.id, workUnitId)))

const leasesOn = (space: Workspace) =>
  Effect.flatMap(KitmanDb, db =>
    db
      .select({ id: workUnits.id })
      .from(workUnits)
      .where(and(eq(workUnits.leaseRunnerReplicaId, `${space.id}-replica`), eq(workUnits.status, 'active')))
  )

const leaseOf = (claimed: ClaimedOrchestration) => ({
  workUnitId: claimed.id,
  leaseOwnerId: claimed.lease.leaseOwnerId,
  runnerReplicaId: claimed.lease.runnerReplicaId,
  leaseId: claimed.lease.leaseId,
  attempt: claimed.lease.attempt,
  fencingToken: claimed.lease.fencingToken,
  capacitySlot: claimed.lease.capacitySlot
})

const leaseFor = (unit: typeof workUnits.$inferSelect) => ({
  workUnitId: unit.id,
  leaseOwnerId: unit.leaseOwnerId ?? '',
  runnerReplicaId: unit.leaseRunnerReplicaId ?? '',
  leaseId: unit.leaseId ?? '',
  attempt: 1,
  fencingToken: unit.fencingToken ?? '',
  capacitySlot: unit.capacitySlot ?? ''
})

const withStep = <A, E, R>(use: (store: ProgramRunStore['Service']) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(ProgramRunStore, use)

/** The lease a Runner holds on a claimed agent Step. */
const stepLease = (stepAttemptId: string) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const [unit] = yield* db.select().from(workUnits).where(eq(workUnits.id, stepAttemptId))

    if (unit === undefined) return yield* Effect.die('no such Work Unit')

    return leaseFor(unit)
  })

const attemptRow = (stepAttemptId: string) =>
  Effect.flatMap(KitmanDb, db =>
    Effect.map(db.select().from(stepAttempts).where(eq(stepAttempts.id, stepAttemptId)), ([row]) => row)
  )

/** The Question an agent asked through `ask`, after its first entries reached the Transcript. */
const agentQuestion = (space: Workspace, runId: string, stepAttemptId: string) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const id = createId()
    const [attempt] = yield* db.select().from(stepAttempts).where(eq(stepAttempts.id, stepAttemptId))

    yield* db.insert(questions).values({
      id,
      workspaceId: space.id,
      teamId: space.teamId,
      runId,
      stepKey: attempt?.stepKey ?? '',
      waitId: `${stepAttemptId}:${id}`,
      prompt: 'Which one?',
      stepAttemptId,
      freeText: true,
      responderPolicyJson: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true }
    })
    yield* db.insert(transcriptEntries).values({
      stepAttemptId,
      sequence: 7,
      runId,
      workspaceId: space.id,
      eventJson: { kind: 'lifecycle', state: 'started' }
    })

    return id
  })

/** Takes the only orchestration on offer, has it `act`, and suspends it. */
const program = (
  space: Workspace,
  act: (
    store: ProgramRunStore['Service'],
    lease: ReturnType<typeof leaseOf>
  ) => Effect.Effect<unknown, Error, KitmanDb | ProgramRunStore>
) =>
  Effect.gen(function* () {
    const store = yield* ProgramRunStore

    const claimed = yield* store.claimOrchestration({
      ...runner(space).claimant,
      idempotencyKey: createId(),
      sandboxBackends: ['host']
    })

    if (claimed === undefined) return yield* Effect.die('no orchestration on offer')
    yield* act(store, leaseOf(claimed))
    yield* store.suspend(leaseOf(claimed))
  })

/** A Run whose program started `measure`, `resolve` or a check and is waiting for it, its orchestration suspended. */
const verifying = (
  space: Workspace,
  createdAt: Date,
  options: {
    readonly measure?: true
    readonly resolve?: true
    readonly profileChange?: true
    readonly releaseBuild?: true
    /** The branch it only reads the Repository Profile of. */
    readonly profileOf?: string
    readonly parent?: string
    /** `io` when left out, so it competes with the other work these tests queue. */
    readonly resourceClass?: ResourceClass
    readonly projectPlatform?: ProjectPlatform
    /** The check it runs, by the name its size is recorded under. */
    readonly check?: string
  } = {}
) =>
  Effect.gen(function* () {
    const runId = yield* openRun(space, createdAt, options)
    const name = createId()
    yield* orchestrate(space, runId)
    yield* program(space, (store, lease) =>
      store.startVerification(lease, {
        step: name,
        deferredName: `verify/${name}`,
        resourceClass: options.resourceClass ?? 'io',
        ...(options.profileOf !== undefined
          ? { profile: { branch: options.profileOf } }
          : options.profileChange === true
            ? { profileChange: { base: 'origin/main', head: 'origin/feature' } }
            : options.resolve === true
              ? { resolve: { revisions: ['origin/main'] } }
              : options.releaseBuild === true
                ? { releaseBuild: { tag: 'v1.2.0' } }
                : options.measure === undefined
                  ? options.check === undefined
                    ? { suggested: [{ name: 'unit-tests', command: 'bun test' }] }
                    : { checks: [options.check] }
                  : { measure: { plan, samples: 3, calibrate: true } })
      })
    )

    return runId
  })

/** A Run whose `deploy` command to `target` waits for a Runner. */
const deployingTo = (
  space: Workspace,
  target: string | undefined,
  createdAt = hoursAgo(1),
  resourceClass?: ResourceClass
) =>
  Effect.gen(function* () {
    const runId = yield* openRun(space, createdAt)
    yield* orchestrate(space, runId)
    yield* program(space, (store, lease) =>
      store.startVerification(lease, {
        step: 'deploy',
        deferredName: 'command/deploy',
        ...(resourceClass === undefined ? undefined : { resourceClass }),
        command: {
          run: 'deploy',
          args: ['v1.2.0'],
          ...(target === undefined ? undefined : { env: { KITMAN_DEPLOY_TARGET: target } })
        }
      })
    )

    return runId
  })

/** A Run whose command other than `deploy` waits for a Runner. */
const commanding = (space: Workspace, createdAt: Date, resourceClass?: ResourceClass) =>
  Effect.gen(function* () {
    const runId = yield* openRun(space, createdAt)
    yield* orchestrate(space, runId)
    yield* program(space, (store, lease) =>
      store.startVerification(lease, {
        step: 'seed',
        deferredName: 'command/seed',
        ...(resourceClass === undefined ? undefined : { resourceClass }),
        command: { run: 'seed' }
      })
    )

    return runId
  })

/** Names the Runners of the Workspace's Deploy Targets, whose deploy files a person has approved. */
const namesRunners = (space: Workspace, byTarget: Readonly<Record<string, readonly string[]>>) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    yield* db
      .update(repoBindings)
      .set({ deployTargetRunnersJson: byTarget })
      .where(eq(repoBindings.id, space.repoBindingId))

    for (const target of Object.keys(byTarget))
      yield* approveUnchangedDeployFiles({ workspaceId: space.id, repoBindingId: space.repoBindingId, target })
  })

/** A Run whose agent Step waits for a slot. */
const stepping = (space: Workspace, createdAt: Date) =>
  Effect.gen(function* () {
    const runId = yield* openRun(space, createdAt)
    yield* agentStep(space, runId)

    return runId
  })

const queuedOf = (runId: string) =>
  withStep(store => Effect.map(store.waiting(runId), waiting => waiting.filter(entry => entry.kind === 'queue')))

/** Has the Workspace's Runner report that it resolves revisions beside its slots. */
const offersResolvesBesideSlots = (space: Workspace) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const runnerRow = eq(runners.id, `${space.id}-runner`)
    const [row] = yield* db.select({ capabilities: runners.capabilitiesJson }).from(runners).where(runnerRow)

    if (row === undefined) return yield* Effect.die('no Runner')
    yield* db
      .update(runners)
      .set({ capabilitiesJson: { ...row.capabilities, resolve: true, resolveBesideSlots: true } })
      .where(runnerRow)
  })

/** What the claim order reads of how fast the queue of the Run's verification drains. */
const throughputOf = (runId: string) =>
  Effect.flatMap(KitmanDb, db => {
    const now = toDate(wallClockMillis())

    return db
      .select({ queued: claimQueued(now), served: claimServed(now) })
      .from(workUnits)
      .innerJoin(runs, eq(runs.id, workUnits.runId))
      .where(and(eq(workUnits.runId, runId), eq(workUnits.kind, 'verification')))
  })

/**
 * Has the Workspace's Runner lose the lease of every agent Step that waits, in a transaction that rolls back: committed,
 * another test file's sweep would take them. Locks in the order a claim does.
 */
const expireStepLeases = (space: Workspace) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const runnerReplicaId = `${space.id}-replica`

    yield* db
      .select({ id: runnerReplicas.id })
      .from(runnerReplicas)
      .where(eq(runnerReplicas.id, runnerReplicaId))
      .for('no key update')

    const waiting = yield* db
      .select({ id: stepAttempts.id })
      .from(stepAttempts)
      .where(and(eq(stepAttempts.workspaceId, space.id), eq(stepAttempts.status, 'waiting')))
      .orderBy(stepAttempts.id)
      .for('update')

    const expired = yield* db
      .update(workUnits)
      .set({
        leaseOwnerId: `${space.id}-runner`,
        leaseRunnerReplicaId: runnerReplicaId,
        leaseId: sql`'lease-' || ${workUnits.id}`,
        fencingToken: '1',
        capacitySlot: 'lost-slot',
        claimIdempotencyKey: sql`'claim-' || ${workUnits.id}`,
        leaseAttempt: 1,
        claimRank: 0,
        lastHeartbeatAt: hoursAgo(0.5),
        leaseExpiresAt: hoursAgo(0.25)
      })
      .where(
        inArray(
          workUnits.id,
          waiting.map(({ id }) => id)
        )
      )
      .returning({ id: workUnits.id })

    return expired.length
  })

/** Gives the Workspace `count` running Runs, each with an agent Step and a verify Step that wait for a Runner. */
const waitingSteps = (space: Workspace, count: number) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const first = yield* openRun(space, hoursAgo(1))
    const attemptId = yield* agentStep(space, first)
    const [run] = yield* db.select().from(runs).where(eq(runs.id, first))
    const [attempt] = yield* db.select().from(stepAttempts).where(eq(stepAttempts.id, attemptId))
    const [unit] = yield* db.select().from(workUnits).where(eq(workUnits.id, attemptId))

    if (run === undefined || attempt === undefined || unit === undefined) return yield* Effect.die('no waiting Step')

    const others = Array.from({ length: count - 1 }, () => ({ runId: createId(), attemptId: createId() }))

    yield* db.insert(runs).values(others.map(({ runId }) => ({ ...run, id: runId })))
    yield* db
      .insert(stepAttempts)
      .values(others.map(other => ({ ...attempt, id: other.attemptId, runId: other.runId, stepKey: other.attemptId })))
    yield* db.insert(workUnits).values(others.map(other => ({ ...unit, id: other.attemptId, runId: other.runId })))

    const verifications = [first, ...others.map(({ runId }) => runId)].map(runId => ({
      id: createId(),
      workspaceId: space.id,
      teamId: space.teamId,
      runId
    }))

    yield* db.insert(workUnits).values(verifications.map(owned => ({ ...owned, kind: 'verification' as const })))
    yield* db.insert(runVerifications).values(
      verifications.map(owned => ({
        ...owned,
        repoBindingId: space.repoBindingId,
        step: owned.id,
        deferredName: `verify/${owned.id}`,
        revision: 'a'.repeat(40),
        checksJson: []
      }))
    )
  })

/** The rows of each table that `effect` reads after `setUp`, in a transaction rolled back after both. */
const rowsReadByTable = <A, E, R, E2, R2>(setUp: Effect.Effect<unknown, E2, R2>, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const rolledBack = Symbol('rolled back')

    // Planned with statistics of what the test inserted, as a claim in production is.
    yield* db.execute(sql`ANALYZE ${workUnits}, ${stepAttempts}, ${runVerifications}, ${runs}`)

    const soFar = Effect.map(
      db
        .select({
          table: sql<string>`relname`,
          rows: sql<number>`seq_tup_read + coalesce(idx_tup_fetch, 0)`.mapWith(Number)
        })
        .from(sql`pg_stat_xact_user_tables`),
      tables => new Map(tables.map(({ table, rows }) => [table, rows]))
    )

    let read: Readonly<Record<string, number>> = {}

    yield* db
      .transaction(() =>
        Effect.gen(function* () {
          yield* setUp
          const before = yield* soFar
          yield* effect
          read = Object.fromEntries(
            [...(yield* soFar)].map(([table, rows]) => [table, rows - (before.get(table) ?? 0)])
          )

          return yield* Effect.fail(rolledBack)
        })
      )
      .pipe(
        Effect.catchIf(
          error => error === rolledBack,
          () => Effect.void
        )
      )

    return read
  })

/** The rows of `work_units` among `rowsReadByTable`. */
const workUnitRowsRead = <A, E, R, E2, R2>(setUp: Effect.Effect<unknown, E2, R2>, effect: Effect.Effect<A, E, R>) =>
  Effect.map(rowsReadByTable(setUp, effect), read => read[getTableName(workUnits)] ?? 0)

/** Has the Workspace's Runner report kitman `version`. */
const runsKitman = (space: Workspace, version: string) =>
  Effect.flatMap(KitmanDb, db =>
    db
      .update(runners)
      .set({ reportedVersion: version })
      .where(eq(runners.id, `${space.id}-runner`))
  )

/** Has the Workspace's Runner report `capabilities` on top of its own. */
const reports = (space: Workspace, capabilities: Partial<RunnerCapabilities>) =>
  Effect.flatMap(KitmanDb, db =>
    db
      .update(runners)
      .set({ capabilitiesJson: sql`${runners.capabilitiesJson} || ${encodeJsonStringSync(capabilities)}::jsonb` })
      .where(eq(runners.id, `${space.id}-runner`))
  )

/** Another online Runner of the Workspace, for every Team, with `capabilities` on top of the first one's. */
const secondRunner = (
  space: Workspace,
  capabilities: {
    readonly measure?: boolean
    readonly applyChange?: boolean
    readonly finishedWork?: boolean
    readonly profile?: boolean
    readonly command?: boolean
    readonly deployBesideSlots?: boolean
    readonly deployFromRelease?: boolean
    readonly deploySecrets?: boolean
    readonly sshAgent?: NonNullable<RunnerCapabilities['sshAgent']>
    readonly harnesses?: readonly string[]
    readonly projectPlatforms?: readonly ProjectPlatform[]
    readonly harnessProviders?: HarnessProviders
  }
) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const [first] = yield* db
      .select()
      .from(runners)
      .where(eq(runners.id, `${space.id}-runner`))

    const [replica] = yield* db
      .select()
      .from(runnerReplicas)
      .where(eq(runnerReplicas.id, `${space.id}-replica`))

    if (first === undefined || replica === undefined) return yield* Effect.die('no Runner')
    const now = toDate(wallClockMillis())

    yield* db.insert(agents).values({
      id: `${space.id}-agent-2`,
      name: 'runner-2',
      hostId: `${space.id}-host`,
      mode: 'autonomous',
      publicKey: '{}',
      metadata: encodeJsonStringSync({ workspaceId: space.id, runnerId: `${space.id}-runner-2` }),
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(runners).values({
      ...first,
      id: `${space.id}-runner-2`,
      agentIdentityId: `${space.id}-agent-2`,
      name: 'Second runner',
      capabilitiesJson: { ...first.capabilitiesJson, ...capabilities }
    })
    yield* db.insert(runnerReplicas).values({
      ...replica,
      id: `${space.id}-replica-2`,
      runnerId: `${space.id}-runner-2`,
      name: `${space.id}-replica-2`,
      lastHeartbeatAt: now
    })
  })

/** Starts a Run of the Workspace's Loop as a person does, in its repository. */
const startedRun = (space: Workspace, loopId = loop) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const store = yield* ProgramRunStore

    const { id } = yield* store.admit({
      workspaceId: space.id,
      teamId: space.teamId,
      loop: loopId,
      input: {},
      actor: { actorType: 'human', actorId: 'user-1' },
      requestedByUserId: 'user-1'
    })

    const [started] = yield* db.select().from(runs).where(eq(runs.id, id))

    return started
  })

/** Deploys a Loop that checks its repository out, as `loop` does not. */
const readingLoop = (space: Workspace) =>
  Effect.gen(function* () {
    const id = 'reader'

    yield* deployedLoop({
      workspaceId: space.id,
      digest: digestSha256(`${space.id}-${id}`, 'hex'),
      loopSlug: id,
      manifest: { id, capabilities: ['verify'], checkout: 'read' },
      bundle: `${space.id}-${id}`
    })

    return id
  })

const repositoryIs = (space: Workspace, projectPlatform: ProjectPlatform) =>
  Effect.flatMap(KitmanDb, db =>
    db.update(repoBindings).set({ projectPlatform }).where(eq(repoBindings.id, space.repoBindingId))
  )

const headerOf = (row: typeof runs.$inferSelect | undefined) =>
  Effect.flatMap(KitmanDb, db => (row === undefined ? Effect.die('no Run') : runHeaderOf(db, row)))

contract('Claiming the oldest Run first', () => {
  afterAll(() => runtime.dispose())

  it.live('leases a replica no more than its capacity of any kind, and gives a slot back with its lease', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const older = yield* run(verifying(space, hoursAgo(3)))
      const newer = yield* run(openRun(space, hoursAgo(1)))
      yield* run(orchestrate(space, newer))
      yield* run(agentStep(space, newer))
      yield* run(limitReplica(space, 2))

      const { claim } = runner(space)
      const retried = createId()
      const first = yield* run(claim(retried))
      const second = yield* run(claim())

      // A Step of a Run in progress goes before that Run's new orchestration.
      expect([first?.runId, second?.runId]).toEqual([older, newer])
      expect(second?.kind).toBe('agent_step')
      expect(yield* run(claim())).toBeUndefined()
      expect((yield* run(claim(retried)))?.id).toBe(first?.id)

      const [unit] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(workUnits)
            .where(eq(workUnits.id, second?.id ?? ''))
        )
      )

      if (unit === undefined) return yield* Effect.die('no leased unit')
      yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseAgentStep(leaseFor(unit))))

      expect((yield* run(claim()))?.runId).toBe(newer)
      expect(yield* run(leasesOn(space))).toHaveLength(2)
    })
  )

  describe('a resolveRevisions Step on a Runner that takes it beside its slots', () => {
    const slot = { resolves: false }
    const besideSlots = { resolves: true, resolveOnly: true }

    it.live('is claimed as a `releaseBuild` Step is, which no slot is offered either', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const read = yield* run(verifying(space, hoursAgo(3), { releaseBuild: true }))
        const { claim } = runner(space)

        expect(yield* run(claim(createId(), false, slot))).toBeUndefined()
        expect(yield* run(claim(createId(), false, besideSlots))).toBeUndefined()
        expect((yield* run(claim(createId(), false, { ...besideSlots, readsReleaseBuilds: true })))?.runId).toBe(read)
      })
    )

    it.live('is claimed while checks hold every slot and more are queued, and takes no slot from them', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const holding = yield* run(verifying(space, hoursAgo(4)))
        const queued = yield* run(verifying(space, hoursAgo(3)))
        const last = yield* run(verifying(space, hoursAgo(2)))
        const pin = yield* run(verifying(space, hoursAgo(1), { resolve: true }))
        yield* run(offersResolvesBesideSlots(space))
        yield* run(limitReplica(space, 1))

        const { claim } = runner(space)
        const held = yield* run(claim(createId(), false, slot))

        expect(held?.runId).toBe(holding)
        expect(yield* run(claim(createId(), false, slot))).toBeUndefined()

        const retried = createId()
        const resolving = yield* run(claim(retried, false, besideSlots))

        expect(resolving?.runId).toBe(pin)
        expect((yield* run(claim(retried, false, besideSlots)))?.id).toBe(resolving?.id)
        expect(yield* run(claim(createId(), false, besideSlots))).toBeUndefined()

        yield* run(complete(held?.id ?? ''))

        // The resolve still holds its lease, and the one slot goes to the check queued first.
        expect((yield* run(claim(createId(), false, slot)))?.runId).toBe(queued)
        expect(yield* run(claim(createId(), false, slot))).toBeUndefined()
        expect(yield* run(leasesOn(space))).toHaveLength(2)
        expect(yield* run(queuedOf(last))).toHaveLength(1)
      })
    )

    it.live('is claimed with what a profileChange Step reads, by a Runner that reads those', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const reading = yield* run(verifying(space, hoursAgo(1), { profileChange: true }))
        const { claim } = runner(space)

        expect(yield* run(claim(createId(), false, slot))).toBeUndefined()
        expect(yield* run(claim(createId(), false, besideSlots))).toBeUndefined()
        expect((yield* run(claim(createId(), false, { ...besideSlots, readsProfileChanges: true })))?.runId).toBe(
          reading
        )
      })
    )

    it.live('is never offered to a slot, and its own claim is offered nothing else', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const pin = yield* run(verifying(space, hoursAgo(3), { resolve: true }))
        const { claim } = runner(space)

        expect(yield* run(claim(createId(), false, slot))).toBeUndefined()
        expect((yield* run(claim(createId(), false, besideSlots)))?.runId).toBe(pin)

        const checked = yield* run(verifying(space, hoursAgo(2)))
        yield* run(agentStep(space, checked))
        yield* run(orchestrate(space, yield* run(openRun(space, hoursAgo(1)))))

        expect(yield* run(claim(createId(), false, besideSlots))).toBeUndefined()
      })
    )

    it.live('leaves when a queued check is overdue as it was, queued or settled', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(served(space, 24, 1))
        const check = yield* run(verifying(space, hoursAgo(1)))
        const slotAt = Effect.map(run(queuedOf(check)), ([entry]) => entry)
        const before = yield* slotAt

        const pins = [
          yield* run(verifying(space, hoursAgo(3), { resolve: true })),
          yield* run(verifying(space, hoursAgo(2), { resolve: true }))
        ]

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(workUnits)
              .set({ createdAt: hoursAgo(3) })
              .where(and(inArray(workUnits.runId, pins), eq(workUnits.kind, 'verification')))
          )
        )
        yield* run(offersResolvesBesideSlots(space))

        const [unit] = yield* run(throughputOf(check))

        expect(unit).toEqual({ queued: 1, served: 24 })
        expect((yield* slotAt)?.position).toBe(before?.position)

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(workUnits)
              .set({ status: 'completed', settledAt: hoursAgo(1) })
              .where(and(inArray(workUnits.runId, pins), eq(workUnits.kind, 'verification')))
          )
        )

        expect(yield* run(throughputOf(check))).toEqual([{ queued: 1, served: 24 }])
      })
    )

    it.live('says it waits for no slot, and stays out of the place of a queued check', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const holding = yield* run(verifying(space, hoursAgo(4)))
        const pin = yield* run(verifying(space, hoursAgo(3), { resolve: true }))
        const later = yield* run(verifying(space, hoursAgo(2), { resolve: true }))
        const check = yield* run(verifying(space, hoursAgo(2)))
        yield* run(served(space, 24, 1))
        yield* run(offersResolvesBesideSlots(space))
        yield* run(limitReplica(space, 1))

        expect((yield* run(runner(space).claim(createId(), false, slot)))?.runId).toBe(holding)
        expect(yield* run(queuedOf(pin))).toMatchObject([
          { position: 1, reason: 'next in line, needing no Runner slot' }
        ])

        const [behind] = yield* run(queuedOf(later))

        expect(behind).toMatchObject({ position: 2, reason: 'behind 1 Run, needing no Runner slot' })
        expect(behind).not.toHaveProperty('movesUpAt')
        expect(behind).not.toHaveProperty('slotByAgingAt')
        expect(yield* run(queuedOf(check))).toMatchObject([
          {
            position: 1,
            reason: expect.stringMatching(/^next in line for a free Runner slot; the 1 io slot of Runner/u)
          }
        ])
      })
    )
  })

  describe('a deploy to a target that names Runners', () => {
    const slot = { deploys: true, pool: 'compute' } as const
    const deploySlot = { deploys: true, deployOnly: true } as const

    it.live('is offered only to a Runner its target names, whoever started the Run', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(secondRunner(space, {}))
        yield* run(namesRunners(space, { production: [`${space.id}-runner-2`] }))
        const deploy = yield* run(deployingTo(space, 'production'))

        // user-1 started the Run, so their personal Runner is who deploys a target that names none.
        for (const unnamed of [runner(space), runner(space, { personalOwnerUserId: 'user-1' })])
          for (const takes of [slot, deploySlot])
            expect(yield* run(unnamed.claim(createId(), false, takes))).toBeUndefined()

        // A Team the named Runner does not serve holds nothing back: the target names it.
        const named = runner(space, { second: true, teamIds: [] })

        expect(yield* run(named.claim(createId(), false, slot))).toBeUndefined()
        expect(yield* run(named.claim(createId(), false, deploySlot))).toMatchObject({
          kind: 'verification',
          runId: deploy,
          unit: { runsDeployScript: true }
        })
      })
    )

    it.live('is offered to a Runner its target names only while it still serves the repository, and says so', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(
          secondRunner(space, { deployBesideSlots: true, deployFromRelease: true, deploySecrets: true, command: true })
        )
        yield* run(namesRunners(space, { production: [`${space.id}-runner-2`] }))
        const deploy = yield* run(deployingTo(space, 'production'))
        const named = runner(space, { second: true })

        const serves = (teamAccessMode: 'all' | 'selected') =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db
                .update(runners)
                .set({ teamAccessMode })
                .where(eq(runners.id, `${space.id}-runner-2`))
            )
          )

        yield* serves('selected')
        expect(yield* run(named.claim(createId(), false, deploySlot))).toBeUndefined()
        expect(yield* run(queuedOf(deploy))).toMatchObject([
          {
            unrunnable:
              'only the Runners Deploy Target "production" names deploy to it, and none that serves its repository is online: "Second runner" (no longer serves the repository)'
          }
        ])

        yield* serves('all')
        expect((yield* run(named.claim(createId(), false, deploySlot)))?.runId).toBe(deploy)
      })
    )

    it.live('goes to the Runners of its own target: a deploy that names no target goes to production', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(secondRunner(space, {}))
        yield* run(namesRunners(space, { production: [`${space.id}-runner`], staging: [`${space.id}-runner-2`] }))
        const production = yield* run(deployingTo(space, undefined, hoursAgo(2)))
        const staging = yield* run(deployingTo(space, 'staging', hoursAgo(3)))

        expect((yield* run(runner(space).claim(createId(), false, deploySlot)))?.runId).toBe(production)
        expect((yield* run(runner(space, { second: true }).claim(createId(), false, deploySlot)))?.runId).toBe(staging)
      })
    )

    it.live('is claimed while every other slot is taken, and takes none of them', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(namesRunners(space, { production: [`${space.id}-runner`] }))
        const io = yield* run(verifying(space, hoursAgo(5)))
        const compute = yield* run(verifying(space, hoursAgo(5), { resourceClass: 'compute' }))
        const queued = yield* run(verifying(space, hoursAgo(4), { resourceClass: 'compute' }))
        const deploy = yield* run(deployingTo(space, 'production'))
        yield* run(limitReplica(space, 1, 1))
        const { claim } = runner(space)

        expect((yield* run(claim(createId(), false, { pool: 'io' })))?.runId).toBe(io)
        const building = yield* run(claim(createId(), false, slot))
        expect(building?.runId).toBe(compute)
        expect(yield* run(claim(createId(), false, slot))).toBeUndefined()
        const retried = createId()
        const deploying = yield* run(claim(retried, false, deploySlot))

        expect(deploying?.runId).toBe(deploy)
        expect((yield* run(claim(retried, false, deploySlot)))?.id).toBe(deploying?.id)

        yield* run(complete(building?.id ?? ''))
        expect((yield* run(claim(createId(), false, slot)))?.runId).toBe(queued)
      })
    )

    it.live('waits while another holds its target or its Runner, and until a lost one must have stopped', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(secondRunner(space, {}))
        const both = [`${space.id}-runner`, `${space.id}-runner-2`]
        yield* run(namesRunners(space, { production: both, staging: [`${space.id}-runner`], qa: both }))
        const first = yield* run(deployingTo(space, 'production', hoursAgo(4)))
        const second = yield* run(deployingTo(space, 'production', hoursAgo(3)))
        const staging = yield* run(deployingTo(space, 'staging', hoursAgo(2)))
        const one = runner(space)
        const other = runner(space, { second: true })
        const take = (from: typeof one) => run(from.claim(createId(), false, deploySlot))

        const running = yield* take(one)

        expect(running?.runId).toBe(first)
        // The Runner's one deploy slot is taken, and so is the target for the other Runner.
        expect(yield* take(one)).toBeUndefined()
        expect(yield* take(other)).toBeUndefined()

        const leaseEndsAt = (at: Date) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db
                .update(workUnits)
                .set({ status: 'canceled', leaseExpiresAt: at })
                .where(eq(workUnits.id, running?.id ?? ''))
            )
          )

        // Canceled, it may still run until its Runner notices, though no longer once that slot asks for work.
        yield* leaseEndsAt(toDate(wallClockMillis() + 60_000))
        expect(yield* take(other)).toBeUndefined()
        yield* leaseEndsAt(toDate(wallClockMillis() - 10_000))
        expect(yield* take(other)).toBeUndefined()
        yield* leaseEndsAt(toDate(wallClockMillis() - 40_000))
        expect((yield* take(other))?.runId).toBe(second)
        expect((yield* take(one))?.runId).toBe(staging)
      })
    )

    it.live('is leased once per target while claims of several Runners race', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(secondRunner(space, {}))
        yield* run(namesRunners(space, { production: [`${space.id}-runner`, `${space.id}-runner-2`] }))
        yield* run(deployingTo(space, 'production', hoursAgo(3)))
        yield* run(deployingTo(space, 'production', hoursAgo(2)))

        const claimed = yield* Effect.all(
          [runner(space), runner(space, { second: true })].flatMap(({ claim }) =>
            Array.from({ length: 4 }, () => run(claim(createId(), false, deploySlot)))
          ),
          { concurrency: 'unbounded' }
        )

        expect(claimed.filter(unit => unit !== undefined)).toHaveLength(1)
      })
    )

    it.live('says which Runners it waits for while none is online, and that it needs no slot once one is', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(
          secondRunner(space, { deployBesideSlots: true, deployFromRelease: true, deploySecrets: true, command: true })
        )
        yield* run(namesRunners(space, { production: [`${space.id}-runner-2`] }))
        const deploy = yield* run(deployingTo(space, 'production'))

        const turnedOff = (status: 'active' | 'disabled') =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db
                .update(runners)
                .set({ status })
                .where(eq(runners.id, `${space.id}-runner-2`))
            )
          )

        yield* turnedOff('disabled')
        expect(yield* run(queuedOf(deploy))).toMatchObject([
          {
            unrunnable:
              'only the Runners Deploy Target "production" names deploy to it, and none is online: "Second runner"'
          }
        ])

        yield* turnedOff('active')
        const [waiting] = yield* run(queuedOf(deploy))
        expect(waiting).toMatchObject({ reason: 'next in line, needing no Runner slot' })
        expect(waiting).not.toHaveProperty('unrunnable')
      })
    )
  })

  describe('a deploy to a target that names no Runner, on a Runner that takes it beside its slots', () => {
    const slot = { deploys: true, deploysBesideSlots: true, pool: 'compute' } as const
    const besideSlots = { ...slot, pool: 'io', unnamedDeployOnly: true } as const
    const namedSlot = { ...slot, pool: 'io', deployOnly: true } as const

    const takesDeploysBesideSlots = (space: Workspace) =>
      reports(space, {
        command: true,
        deploy: true,
        deployBesideSlots: true,
        deployFromRelease: true,
        deploySecrets: true,
        unnamedDeployBesideSlots: true
      })

    it.live('is claimed while every slot is taken, and takes none of them', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(takesDeploysBesideSlots(space))
        yield* run(limitReplica(space, 1, 1))
        const compute = yield* run(verifying(space, hoursAgo(5), { resourceClass: 'compute' }))
        const queued = yield* run(verifying(space, hoursAgo(4), { resourceClass: 'compute' }))
        const deploy = yield* run(deployingTo(space, 'production'))
        const { claim } = runner(space)

        const building = yield* run(claim(createId(), false, slot))
        expect(building?.runId).toBe(compute)
        expect(yield* run(claim(createId(), false, slot))).toBeUndefined()

        const retried = createId()
        const deploying = yield* run(claim(retried, false, besideSlots))
        expect(deploying?.runId).toBe(deploy)
        expect((yield* run(claim(retried, false, besideSlots)))?.id).toBe(deploying?.id)

        yield* run(complete(building?.id ?? ''))
        expect((yield* run(claim(createId(), false, slot)))?.runId).toBe(queued)
      })
    )

    it.live('is offered to that claim alone, which is offered nothing else', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(secondRunner(space, {}))
        yield* run(takesDeploysBesideSlots(space))
        yield* run(namesRunners(space, { production: [`${space.id}-runner`], qa: [`${space.id}-runner-2`] }))
        const deploy = yield* run(deployingTo(space, 'staging'))
        const { claim } = runner(space)

        expect(yield* run(claim(createId(), false, slot))).toBeUndefined()
        expect(yield* run(claim(createId(), false, namedSlot))).toBeUndefined()
        expect((yield* run(claim(createId(), false, besideSlots)))?.runId).toBe(deploy)

        yield* run(deployingTo(space, 'production'))
        yield* run(deployingTo(space, 'qa'))
        yield* run(commanding(space, hoursAgo(1)))
        yield* run(verifying(space, hoursAgo(1), { resourceClass: 'compute' }))
        yield* run(verifying(space, hoursAgo(1), { resolve: true }))

        expect(yield* run(claim(createId(), false, besideSlots))).toBeUndefined()
      })
    )

    it.live('runs its script only on the personal Runner of who started the Run', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(deployingTo(space, 'production'))

        expect(yield* run(runner(space).claim(createId(), false, besideSlots))).toMatchObject({
          unit: { runsDeployScript: false }
        })

        const own = yield* run(workspace)
        yield* run(deployingTo(own, 'production'))

        expect(
          yield* run(runner(own, { personalOwnerUserId: 'user-1' }).claim(createId(), false, besideSlots))
        ).toMatchObject({ unit: { runsDeployScript: true } })
      })
    )

    it.live('says it waits for no slot, and counts neither checks nor deploys that name the Runner before it', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(takesDeploysBesideSlots(space))
        yield* run(limitReplica(space, 1, 1))
        yield* run(namesRunners(space, { production: [`${space.id}-runner`] }))
        const holding = yield* run(verifying(space, hoursAgo(6), { resourceClass: 'compute' }))
        const named = yield* run(deployingTo(space, 'production', hoursAgo(5)))
        const check = yield* run(verifying(space, hoursAgo(4), { resourceClass: 'compute' }))
        const first = yield* run(deployingTo(space, 'staging', hoursAgo(3)))
        const second = yield* run(deployingTo(space, 'staging', hoursAgo(2)))

        expect((yield* run(runner(space).claim(createId(), false, slot)))?.runId).toBe(holding)

        for (const deploy of [named, first])
          expect(yield* run(queuedOf(deploy))).toMatchObject([
            { position: 1, reason: 'next in line, needing no Runner slot' }
          ])

        expect(yield* run(queuedOf(second))).toMatchObject([
          { position: 2, reason: 'behind 1 Run, needing no Runner slot' }
        ])
        expect(yield* run(queuedOf(check))).toMatchObject([
          { position: 1, reason: expect.stringMatching(/the 1 compute slot of Runner .* is held by 1 Run/u) }
        ])
      })
    )

    it.live('counts those of every resource class before it, and no `resolveRevisions` Step', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(takesDeploysBesideSlots(space))
        yield* run(reports(space, { resolve: true, resolveBesideSlots: true }))
        const resolve = yield* run(verifying(space, hoursAgo(5), { resolve: true }))
        const first = yield* run(deployingTo(space, 'staging', hoursAgo(4), 'io'))
        const second = yield* run(deployingTo(space, 'staging', hoursAgo(3), 'compute'))

        for (const next of [resolve, first])
          expect(yield* run(queuedOf(next))).toMatchObject([
            { position: 1, reason: 'next in line, needing no Runner slot' }
          ])

        expect(yield* run(queuedOf(second))).toMatchObject([
          { position: 2, reason: 'behind 1 Run, needing no Runner slot' }
        ])
      })
    )

    it.live('still waits for a compute slot of a Runner from before that claim', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(reports(space, { command: true, deploy: true }))
        yield* run(limitReplica(space, 1, 1))
        const holding = yield* run(verifying(space, hoursAgo(6), { resourceClass: 'compute' }))
        const deploy = yield* run(deployingTo(space, 'production'))
        const older = { deploys: true, pool: 'compute' } as const
        const { claim } = runner(space)
        const building = yield* run(claim(createId(), false, older))

        expect(building?.runId).toBe(holding)
        expect(yield* run(queuedOf(deploy))).toMatchObject([
          { reason: expect.stringMatching(/the 1 compute slot of Runner .* is held by 1 Run/u) }
        ])

        yield* run(complete(building?.id ?? ''))
        expect((yield* run(claim(createId(), false, older)))?.runId).toBe(deploy)
        expect(yield* run(claim(createId(), false, older))).toBeUndefined()
      })
    )
  })

  it.live('a target that names no Runners deploys as before: any finds the command, and its requester runs it', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(namesRunners(space, { production: [`${space.id}-runner`] }))
      const deploy = yield* run(deployingTo(space, 'staging'))
      const inSlot = { deploys: true, pool: 'compute' } as const

      expect(yield* run(runner(space).claim(createId(), false, { deploys: true, deployOnly: true }))).toBeUndefined()

      const looking = yield* run(runner(space).claim(createId(), false, inSlot))

      const found = looking !== undefined && 'unit' in looking ? looking.unit : undefined

      if (found === undefined) return yield* Effect.die('the deploy was not offered')
      expect(looking).toMatchObject({ runId: deploy, unit: { runsDeployScript: false } })

      yield* run(
        withStep(store =>
          store.completeVerification(leaseFor(found.unit), {
            status: 'completed',
            evidence: { head: { revision: 'a'.repeat(40), tree: 'b'.repeat(40), checks: [] }, deployScriptFound: true }
          })
        )
      )

      const [claims] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.select({ unfinished: workUnits.leaseAttempt }).from(workUnits).where(eq(workUnits.id, found.unit.id))
        )
      )

      expect(claims).toEqual({ unfinished: 0 })

      expect(yield* run(runner(space).claim(createId(), false, inSlot))).toBeUndefined()
      expect(
        yield* run(runner(space, { personalOwnerUserId: 'user-2' }).claim(createId(), false, inSlot))
      ).toBeUndefined()
      expect(
        yield* run(runner(space, { personalOwnerUserId: 'user-1' }).claim(createId(), false, inSlot))
      ).toMatchObject({ runId: deploy, unit: { runsDeployScript: true } })
    })
  )

  it.live("offers a personal Runner a private Team's work only while its owner is in the Team", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const owner = `${space.id}-owner`
      const now = toDate(wallClockMillis())
      const runId = yield* run(openRun(space, hoursAgo(1)))

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db
            .insert(users)
            .values({ id: owner, name: owner, email: `${owner}@example.test`, createdAt: now, updatedAt: now })
          yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, space.teamId))
        })
      )
      yield* run(orchestrate(space, runId))

      const claim = runner(space, { personalOwnerUserId: owner }).claim

      expect(yield* run(claim())).toBeUndefined()

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(teamMembers).values({ id: `${owner}-member`, teamId: space.teamId, userId: owner, createdAt: now })
        )
      )

      expect(yield* run(claim())).toMatchObject({ runId })
    })
  )

  it.live('offers a Runner with the role `deploy` no agent Step, check or program, only deploys', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const working = yield* run(verifying(space, hoursAgo(5)))
      yield* run(verifying(space, hoursAgo(5), { resourceClass: 'compute' }))
      yield* run(verifying(space, hoursAgo(5), { resolve: true }))
      yield* run(agentStep(space, working))
      const unnamed = yield* run(deployingTo(space, 'staging'))
      const deploy = yield* run(deployingTo(space, 'production'))
      yield* run(orchestrate(space, yield* run(openRun(space, hoursAgo(4)))))
      yield* run(namesRunners(space, { production: [`${space.id}-runner`] }))
      yield* run(withStep(store => store.readDeployFiles({ workspaceId: space.id })))

      const inRole = (role: 'deploy' | null) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runners)
              .set({ role })
              .where(eq(runners.id, `${space.id}-runner`))
          )
        )

      yield* inRole('deploy')
      const { claim, claimant } = runner(space)
      const everything = { deploys: true, resolves: true, isolates: true } as const

      const offered = Effect.all([
        run(claim(createId(), false, { ...everything, pool: 'io' })),
        run(claim(createId(), false, { ...everything, pool: 'compute' })),
        run(claim(createId(), false, { ...everything, resolveOnly: true })),
        run(
          withStep(store =>
            store.claimOrchestration({ ...claimant, idempotencyKey: createId(), sandboxBackends: ['host'] })
          )
        ),
        run(
          withStep(store =>
            store.claimAgentStep({
              ...claimant,
              idempotencyKey: createId(),
              harnesses: ['pi'],
              sandboxBackends: ['host']
            })
          )
        )
      ])

      expect(yield* offered).toEqual([undefined, undefined, undefined, undefined, undefined])
      expect((yield* run(claim(createId(), false, { deploys: true, deployOnly: true })))?.runId).toBe(deploy)
      expect(yield* run(queuedOf(unnamed))).toMatchObject([{ name: 'deploy' }])

      // The same work, once the Runner has no role.
      yield* inRole(null)
      expect((yield* offered).every(unit => unit !== undefined)).toBe(true)
    })
  )

  it.live('offers a claim without checks only what needs no Environment, and a lease on checks it already holds', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const resourceClass = 'compute'
      const held = yield* run(verifying(space, hoursAgo(6), { resourceClass }))
      const { claim } = runner(space)
      const takes = { pool: 'compute', deploys: true } as const
      const retried = createId()

      expect((yield* run(claim(retried, false, takes)))?.runId).toBe(held)
      expect((yield* run(claim(retried, false, { ...takes, withoutChecks: true })))?.runId).toBe(held)

      const checks = yield* run(verifying(space, hoursAgo(5), { resourceClass }))
      const measured = yield* run(verifying(space, hoursAgo(4), { resourceClass, measure: true }))
      const commanded = yield* run(commanding(space, hoursAgo(3)))
      const deployed = yield* run(deployingTo(space, undefined, hoursAgo(2)))
      const withoutChecks = () => run(claim(createId(), false, { ...takes, withoutChecks: true }))

      expect((yield* withoutChecks())?.runId).toBe(deployed)
      expect(yield* withoutChecks()).toBeUndefined()

      for (const waited of [checks, measured, commanded])
        expect((yield* run(claim(createId(), false, takes)))?.runId).toBe(waited)
    })
  )

  it.live('offers a claim without programs other work, and a lease on a program it already holds', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const first = yield* run(openRun(space, hoursAgo(6)))
      yield* run(orchestrate(space, first))
      const { claim } = runner(space)
      const retried = createId()

      expect((yield* run(claim(retried)))?.runId).toBe(first)
      expect((yield* run(claim(retried, false, { withoutPrograms: true })))?.runId).toBe(first)

      const checks = yield* run(verifying(space, hoursAgo(4)))
      const second = yield* run(openRun(space, hoursAgo(5)))
      yield* run(orchestrate(space, second))
      const withoutPrograms = () => run(claim(createId(), false, { withoutPrograms: true }))

      expect((yield* withoutPrograms())?.runId).toBe(checks)
      expect(yield* withoutPrograms()).toBeUndefined()
      expect((yield* run(claim()))?.runId).toBe(second)
    })
  )

  it.live('offers a claim without checks those it says it carries on', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const resourceClass = 'compute'
      yield* run(verifying(space, hoursAgo(5), { resourceClass }))
      const left = yield* run(verifying(space, hoursAgo(4), { resourceClass }))
      const { claim } = runner(space)

      const [unit] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ id: workUnits.id })
            .from(workUnits)
            .where(and(eq(workUnits.runId, left), eq(workUnits.kind, 'verification')))
        )
      )

      const takes = { pool: 'compute', withoutChecks: true, carriesOn: [unit?.id ?? ''] } as const

      expect((yield* run(claim(createId(), false, takes)))?.runId).toBe(left)
      // It is under a lease now.
      expect(yield* run(claim(createId(), false, takes))).toBeUndefined()
    })
  )

  it.live('offers a claim without agents those that need no Environment and those it carries on', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)

      const step = (hours: number, options: Parameters<typeof agentStep>[2]) =>
        run(Effect.flatMap(openRun(space, hoursAgo(hours)), runId => agentStep(space, runId, options)))

      const onClaude = yield* step(9, { harness: 'claude' })
      const parked = yield* step(8, { harness: 'claude' })
      const choices = [{ harness: 'claude' }, { harness: 'pi' }]
      const claudeFirst = yield* step(7, { harness: 'claude', choices })

      const claudeRefused = yield* step(6, {
        harness: 'claude',
        choices,
        cannotServe: [{ harness: 'claude', model: '', reason: 'login_refused' }]
      })

      const onPi = yield* step(5, { harness: 'pi' })
      const { claim } = runner(space, { harnesses: ['claude', 'pi'] })

      const without = () => run(claim(createId(), false, { withoutAgents: true, carriesOn: [parked] }))

      expect((yield* without())?.id).toBe(parked)
      expect((yield* without())?.id).toBe(claudeRefused)
      expect((yield* without())?.id).toBe(onPi)
      expect(yield* without()).toBeUndefined()
      expect((yield* run(claim()))?.id).toBe(onClaude)
      expect((yield* run(claim()))?.id).toBe(claudeFirst)
    })
  )

  describe('a claim of a Runner that runs its checks in Environments', () => {
    const compute = { pool: 'compute', resourceClass: 'compute' } as const
    const takes = (freeMemoryMib?: number) => ({ pool: compute.pool, inEnvironments: { freeMemoryMib } })

    const checking = (space: Workspace, check: string, hours: number) =>
      verifying(space, hoursAgo(hours), { resourceClass: compute.resourceClass, check })

    /** Has the Workspace's Runner have learned what each check of the repository needs, and its setup 1 GiB. */
    const learned = (space: Workspace, checks: Readonly<Record<string, number>>) =>
      Effect.gen(function* () {
        const db = yield* KitmanDb

        const works = [
          { work: { kind: 'setup' as const }, memoryMib: 1024 },
          ...Object.entries(checks).map(([check, memoryMib]) => ({
            work: { kind: 'check' as const, check },
            memoryMib
          }))
        ]

        yield* recordSizes(db, {
          runnerId: `${space.id}-runner`,
          workspaceIds: [space.id],
          sizes: works.flatMap(({ work, memoryMib }) =>
            [1, 2, 3].map(() => ({
              id: createId(),
              environment: 'environment-1',
              repoBindingId: space.repoBindingId,
              work,
              peakMemoryMib: memoryMib,
              cpuMillis: 60_000,
              durationMillis: 60_000,
              partial: false,
              endedAt: hoursAgo(1).toISOString()
            }))
          )
        })
      })

    it.live('is offered a small check first in line, with its size, and held back by a large one there', () =>
      Effect.gen(function* () {
        const sizes = { lint: 2048, test: 9000 }
        const smallFirst = yield* run(workspace)
        yield* run(learned(smallFirst, sizes))
        const small = yield* run(checking(smallFirst, 'lint', 3))
        yield* run(checking(smallFirst, 'test', 2))
        const offered = yield* run(runner(smallFirst).answered(createId(), false, takes(4096)))

        expect(offered.work?.runId).toBe(small)
        expect(offered.work).toMatchObject({ unit: { expected: { memoryMib: 2048 } } })
        expect(offered.heldBack).toBeUndefined()

        const largeFirst = yield* run(workspace)
        yield* run(learned(largeFirst, sizes))
        const large = yield* run(checking(largeFirst, 'test', 3))
        yield* run(checking(largeFirst, 'lint', 2))
        const held = yield* run(runner(largeFirst).answered(createId(), false, takes(4096)))

        expect(held.work).toBeUndefined()
        expect(held.heldBack).toMatchObject({ runId: large, neededMemoryMib: 9000, freeMemoryMib: 4096 })
        expect(yield* run(leasesOn(largeFirst))).toEqual([])
      })
    )

    it.live('is offered what was held back once a running Environment ends and leaves it memory', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(learned(space, { lint: 2048, test: 9000 }))
        const { claim, answered } = runner(space)
        const running = yield* run(checking(space, 'lint', 4))
        const large = yield* run(checking(space, 'test', 3))
        const first = yield* run(claim(createId(), false, takes()))

        expect(first?.runId).toBe(running)
        expect((yield* run(answered(createId(), false, takes(8999)))).heldBack?.runId).toBe(large)
        yield* run(complete(first?.id ?? ''))
        expect((yield* run(answered(createId(), false, takes(9000)))).work?.runId).toBe(large)
      })
    )

    it.live('expects the default of work whose size was never recorded', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const check = yield* run(checking(space, 'test', 3))
        const { answered } = runner(space)

        expect((yield* run(answered(createId(), false, takes(6143)))).heldBack).toMatchObject({
          runId: check,
          neededMemoryMib: 6144,
          freeMemoryMib: 6143
        })
        expect((yield* run(answered(createId(), false, takes(6144)))).work).toMatchObject({
          runId: check,
          unit: { expected: { memoryMib: 6144 } }
        })
      })
    )

    it.live('starts work of any size when it gives no limit, and when its Runner uses no Environments', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(learned(space, { test: 900_000 }))
        const first = yield* run(checking(space, 'test', 3))
        const second = yield* run(checking(space, 'test', 2))
        const { claim } = runner(space)

        expect((yield* run(claim(createId(), false, takes())))?.runId).toBe(first)

        const elsewhere = yield* run(claim(createId(), false, { pool: 'compute' }))
        expect(elsewhere?.runId).toBe(second)
        expect(elsewhere).not.toHaveProperty('unit.expected')
      })
    )

    const unitOf = (runId: string) =>
      Effect.gen(function* () {
        const [unit] = yield* (yield* KitmanDb)
          .select({ id: workUnits.id })
          .from(workUnits)
          .where(and(eq(workUnits.runId, runId), eq(workUnits.kind, 'verification')))

        return unit?.id ?? ''
      })

    /** Has the Work Unit of a claim lose its Runner. */
    const lost = (workUnitId: string) =>
      Effect.flatMap(KitmanDb, db =>
        db
          .update(workUnits)
          .set({ leaseExpiresAt: hoursAgo(1) })
          .where(eq(workUnits.id, workUnitId))
      )

    it.live('is offered a check that runs on in an Environment its Runner has, whatever memory is free', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const large = yield* run(checking(space, 'test', 3))
        const left = yield* run(checking(space, 'lint', 2))
        const { answered } = runner(space)
        const carriesOn = [yield* run(unitOf(left))]

        const behind = yield* run(answered(createId(), false, { ...takes(0), carriesOn }))
        expect(behind.work).toMatchObject({ runId: left, unit: { expected: { memoryMib: 6144 } } })
        expect(behind.heldBack?.runId).toBe(large)

        const first = yield* run(answered(createId(), false, { ...takes(0), carriesOn: [yield* run(unitOf(large))] }))
        expect(first.work?.runId).toBe(large)
        expect(first.heldBack).toBeUndefined()
      })
    )

    it.live('ends a command whose Runner was lost while a check is held back', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const command = yield* run(commanding(space, hoursAgo(2), compute.resourceClass))
        const { claim, answered } = runner(space)
        const running = yield* run(claim(createId(), false, { ...takes(), deploys: true }))
        expect(running?.runId).toBe(command)

        yield* run(lost(running?.id ?? ''))
        const check = yield* run(checking(space, 'test', 3))
        const answer = yield* run(answered(createId(), false, { ...takes(0), deploys: true }))

        expect(answer.work).toBeUndefined()
        expect(answer.heldBack?.runId).toBe(check)
        expect(
          yield* run(
            Effect.flatMap(KitmanDb, db =>
              db
                .select({ status: workUnits.status })
                .from(workUnits)
                .where(eq(workUnits.id, running?.id ?? ''))
            )
          )
        ).not.toEqual([{ status: 'active' }])
      })
    )

    it.live('fails a check that keeps losing its Runners rather than hold it back', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const check = yield* run(checking(space, 'test', 3))
        const { claim, answered } = runner(space)
        const running = yield* run(claim(createId(), false, takes()))
        yield* run(lost(running?.id ?? ''))
        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            const [verification] = yield* db
              .select({ deferredName: runVerifications.deferredName })
              .from(runVerifications)
              .where(eq(runVerifications.id, running?.id ?? ''))

            yield* db.insert(runnerLosses).values(
              Array.from({ length: lossesLimit - 1 }, () => ({
                id: createId(),
                runnerId: `${space.id}-runner`,
                workspaceId: space.id,
                runId: check,
                deferredName: verification?.deferredName ?? '',
                workUnitId: running?.id ?? '',
                lostAt: hoursAgo(1)
              }))
            )
          })
        )

        expect(yield* run(answered(createId(), false, takes(0)))).toEqual({ work: undefined, heldBack: undefined })
        // The check settled, so its program goes on.
        expect(yield* run(queuedOf(check))).toMatchObject([{ name: 'program' }])
      })
    )

    it.live('sizes and holds back work that names Secrets, which runs in Environments too', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const command = yield* run(commanding(space, hoursAgo(3), compute.resourceClass))
        const selected = yield* run(checking(space, 'lint', 2))
        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            yield* db
              .update(runVerifications)
              .set({ commandJson: { run: 'seed', secrets: ['API_TOKEN'] } })
              .where(eq(runVerifications.runId, command))
            yield* db
              .update(runVerifications)
              .set({ checksJson: [{ name: 'lint', command: 'lint', secrets: ['API_TOKEN'] }] })
              .where(eq(runVerifications.runId, selected))
          })
        )
        const { answered } = runner(space)

        const next = (freeMemoryMib?: number) =>
          run(answered(createId(), false, { ...takes(freeMemoryMib), deploys: true }))

        for (const waiting of [command, selected]) {
          const held = yield* next(0)
          expect(held.work).toBeUndefined()
          expect(held.heldBack?.runId).toBe(waiting)

          const { work } = yield* next()
          expect(work?.runId).toBe(waiting)
          expect(work).toHaveProperty('unit.expected')
        }
      })
    )

    it.live('is offered an applyChange Step while an agent Step is held back', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const agent = yield* run(openRun(space, hoursAgo(3)))
        yield* run(agentStep(space, agent, { harness: 'claude' }))
        const applying = yield* run(openRun(space, hoursAgo(2)))
        yield* run(agentStep(space, applying, { applyChange: { revision: 'a'.repeat(40) } }))
        const { answered } = runner(space, { appliesChanges: true, harnesses: ['claude', 'pi'] })
        const inEnvironments = { freeMemoryMib: 100, work: ['agents'] } as const
        const answer = yield* run(answered(createId(), false, { inEnvironments }))

        expect(answer.work?.runId).toBe(applying)
        expect(answer.heldBack?.runId).toBe(agent)
      })
    )

    it.live(
      'holds back and sizes an agent Step by the Harness it would launch, but none it has an Environment for',
      () =>
        Effect.gen(function* () {
          const space = yield* run(workspace)

          const step = (hours: number, harness: string) =>
            run(Effect.flatMap(openRun(space, hoursAgo(hours)), runId => agentStep(space, runId, { harness })))

          const onClaude = yield* step(3, 'claude')
          const onPi = yield* step(2, 'pi')
          const { answered } = runner(space, { harnesses: ['claude', 'pi'] })
          const inEnvironments = { freeMemoryMib: 100, work: ['agents'] } as const

          const next = (carriesOn: readonly string[] = []) =>
            run(answered(createId(), false, { inEnvironments, carriesOn }))

          const first = yield* next()
          expect(first.work?.id).toBe(onPi)
          expect(first.heldBack?.workUnitId).toBe(onClaude)
          expect((yield* next()).work).toBeUndefined()

          const carriedOn = yield* next([onClaude])
          expect(carriedOn.work?.id).toBe(onClaude)
          expect(carriedOn.heldBack).toBeUndefined()
        })
    )

    it.live('carries on a parked Step while an earlier one is held back', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)

        const step = (hours: number) =>
          run(Effect.flatMap(openRun(space, hoursAgo(hours)), runId => agentStep(space, runId, { harness: 'claude' })))

        const waiting = yield* step(3)
        const parked = yield* step(2)
        const { answered } = runner(space, { harnesses: ['claude'] })
        const inEnvironments = { freeMemoryMib: 100, work: ['agents'] } as const
        const answer = yield* run(answered(createId(), false, { inEnvironments, carriesOn: [parked] }))

        expect(answer.work?.id).toBe(parked)
        expect(answer.heldBack?.workUnitId).toBe(waiting)
      })
    )

    it.live('holds back no Claude Code Step on a subscription login, and none whose work is finished', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)

        const step = (hours: number, options: Parameters<typeof agentStep>[2]) =>
          run(
            Effect.flatMap(openRun(space, hoursAgo(hours)), runId =>
              agentStep(space, runId, { harness: 'claude', ...options })
            )
          )

        const onSubscription = yield* step(3, { secrets: ['CLAUDE_CODE_OAUTH_TOKEN'] })
        const finished = yield* step(2, { finishedWork: true })
        const onKey = yield* step(1, { secrets: ['API_TOKEN'] })
        const { answered } = runner(space, { harnesses: ['claude'], pushesFinishedWork: true })
        const inEnvironments = { freeMemoryMib: 100, work: ['agents'] } as const
        const next = () => run(answered(createId(), false, { inEnvironments, withoutAgents: true }))

        expect((yield* next()).work?.id).toBe(onSubscription)
        expect((yield* next()).work?.id).toBe(finished)
        expect((yield* next()).work).toBeUndefined()
        expect((yield* run(answered(createId(), false, { inEnvironments }))).heldBack?.workUnitId).toBe(onKey)
      })
    )

    it.live('holds a program back that does not fit, and passes none by smaller or later work', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const program = yield* run(openRun(space, hoursAgo(5)))
        yield* run(orchestrate(space, program))
        const { answered } = runner(space)

        const next = (freeMemoryMib: number | undefined, idempotencyKey = createId()) =>
          run(answered(idempotencyKey, false, { inEnvironments: { freeMemoryMib, work: ['programs'] } }))

        const held = yield* next(1023)
        expect(held.work).toBeUndefined()
        expect(held.heldBack).toEqual({
          workUnitId: expect.any(String),
          runId: program,
          neededMemoryMib: 1024,
          freeMemoryMib: 1023
        })
        expect(yield* run(leasesOn(space))).toEqual([])

        const key = createId()
        const fits = yield* next(1024, key)
        expect(fits.work).toMatchObject({ runId: program, orchestration: { expected: { memoryMib: 1024 } } })
        expect((yield* next(0, key)).work?.runId).toBe(program)
      })
    )

    it.live('is offered no program while a larger check of its pool is held back', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const check = yield* run(verifying(space, hoursAgo(6)))
        const program = yield* run(openRun(space, hoursAgo(5)))
        yield* run(orchestrate(space, program))
        const { answered } = runner(space)

        const next = (work: readonly RunnerVmWork[]) =>
          run(answered(createId(), false, { inEnvironments: { freeMemoryMib: 2048, work } }))

        const both = yield* next(['checks', 'programs'])
        expect(both.work).toBeUndefined()
        expect(both.heldBack?.runId).toBe(check)
        expect((yield* next(['checks'])).work?.runId).toBe(program)
      })
    )

    it.live('says a waiting check is held back by memory, with what is needed and free', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const problem = { message: 'x', fix: 'x', startedAt: hoursAgo(1).toISOString() }
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runners)
              .set({
                settingsJson: { checkSandbox: 'vm' },
                problemsJson: [{ ...problem, code: 'memory_short', reading: '9 GiB needed, 4 GiB free' }]
              })
              .where(eq(runners.id, `${space.id}-runner`))
          )
        )
        const check = yield* run(checking(space, 'test', 3))
        const resolve = yield* run(verifying(space, hoursAgo(2), { resolve: true }))

        expect((yield* run(queuedOf(check)))[0]?.hostPressure).toBe(
          'Runner "One-slot runner" is online but holds back work that needs an Environment because the first in line needs more memory than it has free (9 GiB needed, 4 GiB free)'
        )
        expect((yield* run(queuedOf(resolve)))[0]).not.toHaveProperty('hostPressure')
      })
    )

    it.live('is offered a resolveRevisions Step and an agent Step while a check is held back', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const check = yield* run(verifying(space, hoursAgo(4)))
        const agent = yield* run(stepping(space, hoursAgo(3)))
        yield* run(verifying(space, hoursAgo(2.5)))
        const resolve = yield* run(verifying(space, hoursAgo(2), { resolve: true }))
        const { answered } = runner(space)

        const next = () => run(answered(createId(), false, { resolves: true, inEnvironments: { freeMemoryMib: 100 } }))

        const answers = [yield* next(), yield* next(), yield* next()]

        expect(answers.map(({ work }) => work?.runId)).toEqual([agent, resolve, undefined])
        expect(answers.map(({ heldBack }) => heldBack?.runId)).toEqual([check, check, check])
      })
    )

    it.live('gives a retried claim the lease it holds, whatever memory is free by then', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(checking(space, 'test', 3))
        const { claim } = runner(space)
        const retried = createId()
        const first = yield* run(claim(retried, false, takes()))

        expect(first).toBeDefined()
        expect(yield* run(claim(retried, false, takes(0)))).toMatchObject({
          id: first?.id,
          unit: { expected: { memoryMib: 6144 } }
        })
      })
    )
  })

  it.live('counts a resolveRevisions Step against the slots of a Runner that takes it in one', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const pin = yield* run(verifying(space, hoursAgo(2), { resolve: true }))
      const check = yield* run(verifying(space, hoursAgo(1)))
      yield* run(limitReplica(space, 1))

      const { claim } = runner(space)

      expect((yield* run(claim(createId(), false, { resolves: true })))?.runId).toBe(pin)
      expect(yield* run(claim(createId(), false, { resolves: true }))).toBeUndefined()
      expect(yield* run(queuedOf(check))).toMatchObject([
        { reason: expect.stringMatching(/^next in line for a free Runner slot; the 1 io slot of Runner/u) }
      ])
    })
  )

  it.live('does not count a lease that ran out', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const stalled = yield* run(openRun(space, hoursAgo(3)))
      yield* run(orchestrate(space, stalled))
      const queued = yield* run(openRun(space, hoursAgo(1)))
      yield* run(orchestrate(space, queued))
      yield* run(limitReplica(space, 1))

      const { claim } = runner(space)
      const first = yield* run(claim())

      expect(first?.runId).toBe(stalled)
      expect(yield* run(claim())).toBeUndefined()

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(workUnits)
            .set({ leaseExpiresAt: hoursAgo(1) })
            .where(eq(workUnits.id, first?.id ?? ''))
        )
      )

      expect(yield* run(claim())).toBeDefined()
    })
  )

  it.live('does not count the leases of the slot asking for work, which has stopped running them', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)

      for (let hours = 3; hours > 0; hours--)
        yield* run(orchestrate(space, yield* run(openRun(space, hoursAgo(hours)))))
      yield* run(limitReplica(space, 1))

      const { claim } = runner(space)
      const first = yield* run(claim(createId(), undefined, {}, 'slot-2'))

      expect(yield* run(claim(createId(), undefined, {}, 'slot-3'))).toBeUndefined()

      const second = yield* run(claim(createId(), undefined, {}, 'slot-2'))

      expect(second).toBeDefined()
      expect(second?.id).not.toBe(first?.id)
    })
  )

  it.live('counts a slot once however many live leases name it', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)

      for (let hours = 3; hours > 0; hours--)
        yield* run(orchestrate(space, yield* run(openRun(space, hoursAgo(hours)))))
      yield* run(limitReplica(space, 2))

      const { claim } = runner(space)
      const first = yield* run(claim())
      const second = yield* run(claim())

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(workUnits)
            .set({ capacitySlot: 'slot-2' })
            .where(inArray(workUnits.id, [first?.id ?? '', second?.id ?? '']))
        )
      )

      expect(yield* run(Effect.flatMap(ProgramRunStore, store => store.replicaFull(`${space.id}-replica`, 'io')))).toBe(
        false
      )
      expect(yield* run(claim())).toBeDefined()
      expect(yield* run(Effect.flatMap(ProgramRunStore, store => store.replicaFull(`${space.id}-replica`, 'io')))).toBe(
        true
      )
    })
  )

  /** Runs `claims` together, each past its reads without a lock before any of them gets the replica's. */
  const overlapping = <A>(space: Workspace, claims: readonly Effect.Effect<A>[]) =>
    Effect.gen(function* () {
      const replicaHeld = yield* Deferred.make<number>()
      const claimsWait = yield* Deferred.make<void>()

      const holder = yield* Effect.forkChild(
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [backend] = yield* tx
                  .select({ pid: sql<number>`pg_backend_pid()` })
                  .from(runnerReplicas)
                  .where(eq(runnerReplicas.id, `${space.id}-replica`))
                  .for('no key update')

                yield* Deferred.succeed(replicaHeld, backend?.pid ?? 0)
                yield* Deferred.await(claimsWait)
              })
            )
          )
        )
      )

      const pid = yield* Deferred.await(replicaHeld)
      const claiming = yield* Effect.forkChild(Effect.all(claims, { concurrency: 'unbounded' }))

      // A second waiter for a row's lock can queue behind the first rather than its holder.
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({
              waiting: sql<number>`(
                with recursive waits(pid) as (
                  select ${pid}::int
                  union
                  select a.pid from pg_stat_activity a join waits w on w.pid = any(pg_blocking_pids(a.pid))
                )
                select count(*)::int - 1 from waits
              )`
            })
            .from(runnerReplicas)
            .where(eq(runnerReplicas.id, `${space.id}-replica`))
        )
      ).pipe(
        Effect.repeat({
          until: ([row]) => row?.waiting === claims.length,
          schedule: Schedule.spaced('20 millis')
        }),
        Effect.timeout('10 seconds')
      )
      yield* Deferred.succeed(claimsWait, undefined)
      yield* Fiber.join(holder)

      return yield* Fiber.join(claiming)
    })

  it.live('leases one Work Unit for two overlapping requests of one claim, and gives it to both', () =>
    Effect.gen(function* () {
      for (const queue of [
        (space: Workspace, runId: string) => Effect.asVoid(orchestrate(space, runId)),
        (space: Workspace, runId: string) => Effect.asVoid(agentStep(space, runId))
      ]) {
        const space = yield* run(workspace)

        for (const hours of [2, 1]) yield* run(queue(space, yield* run(openRun(space, hoursAgo(hours)))))
        yield* run(limitReplica(space, 1))
        const { claim } = runner(space)
        const key = createId()

        const [first, second] = yield* overlapping(space, [run(claim(key)), run(claim(key))])

        expect(first).toBeDefined()
        expect(second?.id).toBe(first?.id)
        expect(yield* run(leasesOn(space))).toHaveLength(1)
      }
    })
  )

  it.live('leases one Work Unit for overlapping requests of one claim that ask for different kinds', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(orchestrate(space, yield* run(openRun(space, hoursAgo(2)))))
      yield* run(agentStep(space, yield* run(openRun(space, hoursAgo(1)))))
      const { claimant } = runner(space)
      const idempotencyKey = createId()

      const claims = yield* overlapping(space, [
        run(
          Effect.flatMap(ProgramRunStore, store =>
            Effect.map(
              store.claimOrchestration({ ...claimant, idempotencyKey, sandboxBackends: ['host'] }),
              unit => unit !== undefined
            )
          )
        ),
        run(
          Effect.flatMap(ProgramRunStore, store =>
            Effect.map(
              store.claimAgentStep({ ...claimant, idempotencyKey, harnesses: ['pi'], sandboxBackends: ['host'] }),
              unit => unit !== undefined
            )
          )
        )
      ])

      expect(claims.filter(leased => leased)).toHaveLength(1)
      expect(yield* run(leasesOn(space))).toHaveLength(1)
    })
  )

  it.live('leases one resolveRevisions Step for overlapping requests of one claim, while the slots are full', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(verifying(space, hoursAgo(3)))

      for (const hours of [2, 1]) yield* run(verifying(space, hoursAgo(hours), { resolve: true }))
      yield* run(offersResolvesBesideSlots(space))
      yield* run(limitReplica(space, 1))
      const { claim } = runner(space)
      const key = createId()
      const resolving = claim(key, false, { resolves: true, resolveOnly: true })

      expect(yield* run(claim(createId(), false, { resolves: false }))).toBeDefined()

      const [first, second] = yield* overlapping(space, [run(resolving), run(resolving)])

      expect(first).toBeDefined()
      expect(second?.id).toBe(first?.id)
      expect(yield* run(leasesOn(space))).toHaveLength(2)
    })
  )

  it.live('offers an agent Step given back unstarted as if never claimed', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const runId = yield* run(openRun(space, hoursAgo(1)))

      const stepId = yield* run(
        agentStep(space, runId, { timeoutMillis: 60_000, choices: [{ harness: 'pi' }, { harness: 'codex' }] })
      )

      const stored = Effect.flatMap(KitmanDb, db =>
        Effect.map(
          db
            .select({
              startedAt: stepAttempts.startedAt,
              deadlineAt: stepAttempts.deadlineAt,
              briefJson: stepAttempts.briefJson,
              harness: sql<string>`${stepAttempts.launchJson} ->> 'harness'`
            })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, stepId)),
          ([step]) => step
        )
      )

      const claimWith = (harness: string) =>
        run(
          Effect.flatMap(ProgramRunStore, store =>
            store.claimAgentStep({
              ...runner(space).claimant,
              idempotencyKey: createId(),
              harnesses: [harness],
              sandboxBackends: ['host']
            })
          )
        )

      const first = yield* claimWith('codex')

      expect(yield* run(stored)).toMatchObject({ startedAt: expect.any(Date), harness: 'codex' })

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.releaseUnstarted(
            {
              workUnitId: stepId,
              leaseOwnerId: `${space.id}-runner`,
              runnerReplicaId: `${space.id}-replica`,
              leaseId: first?.unit.leaseId ?? '',
              attempt: 1,
              fencingToken: first?.unit.fencingToken ?? '',
              capacitySlot: first?.unit.capacitySlot ?? ''
            },
            'agent_step'
          )
        )
      )

      expect(yield* run(stored)).toEqual({ startedAt: null, deadlineAt: null, briefJson: null, harness: 'pi' })

      const again = yield* claimWith('pi')

      expect(again?.attempt).toMatchObject({ id: stepId, attempt: 1 })
      expect(again?.attempt.deadlineAt?.getTime()).toBe((again?.attempt.startedAt?.getTime() ?? 0) + 60_000)
    })
  )

  it.live('keeps claims racing on every slot of a replica within its capacity', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)

      for (let index = 0; index < 8; index++) {
        const runId = yield* run(openRun(space, hoursAgo(index + 1)))

        if (index % 2 === 0) yield* run(orchestrate(space, runId))
        else yield* run(agentStep(space, runId))
      }

      yield* run(limitReplica(space, 3))

      const { claim } = runner(space)

      const claimed = yield* Effect.all(
        Array.from({ length: 8 }, () => run(claim())),
        { concurrency: 'unbounded' }
      )

      expect(claimed.filter(unit => unit !== undefined)).toHaveLength(3)
      expect(yield* run(leasesOn(space))).toHaveLength(3)
    })
  )

  it.live('locks the replica before anything else a claim takes, so its row never waits on what follows', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const queued = yield* run(openRun(space, hoursAgo(1)))
      yield* run(orchestrate(space, queued))
      const { claim } = runner(space)
      const replicaHeld = yield* Deferred.make<number>()
      const claimWaits = yield* Deferred.make<void>()

      const holder = yield* Effect.forkChild(
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [backend] = yield* tx
                  .select({ pid: sql<number>`pg_backend_pid()` })
                  .from(runnerReplicas)
                  .where(eq(runnerReplicas.id, `${space.id}-replica`))
                  .for('no key update')

                yield* Deferred.succeed(replicaHeld, backend?.pid ?? 0)
                yield* Deferred.await(claimWaits)
                yield* tx.execute(sql`set local lock_timeout = '500ms'`)
                yield* tx.select({ id: runs.id }).from(runs).where(eq(runs.id, queued)).for('no key update')
                yield* tx.select({ id: workUnits.id }).from(workUnits).where(eq(workUnits.runId, queued)).for('update')
              })
            )
          )
        )
      )

      const pid = yield* Deferred.await(replicaHeld)
      const claiming = yield* Effect.forkChild(run(claim()))

      // The claim has reached the replica's lock, holding whatever it took first.
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({
              blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
            })
            .from(runs)
            .where(eq(runs.id, queued))
        )
      ).pipe(Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') }))
      yield* Deferred.succeed(claimWaits, undefined)

      yield* Fiber.join(holder)

      expect((yield* Fiber.join(claiming))?.runId).toBe(queued)
    })
  )

  it.live("claims every unit of the older Run before any of the newer Run's, whatever their kinds", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const older = yield* run(verifying(space, hoursAgo(3)))
      const newer = yield* run(openRun(space, hoursAgo(1)))
      yield* run(orchestrate(space, newer))
      yield* run(agentStep(space, newer))
      yield* run(agentStep(space, older))

      const { claim } = runner(space)
      const first = yield* run(claim())
      const second = yield* run(claim())
      const third = yield* run(claim())
      const fourth = yield* run(claim())

      expect([first, second].map(unit => unit?.runId)).toEqual([older, older])
      expect(first?.kind).toBe('verification')
      expect(second?.kind).toBe('agent_step')
      expect([third, fourth].map(unit => unit?.runId)).toEqual([newer, newer])
      expect(yield* run(claim())).toBeUndefined()
    })
  )

  it.live("orders a Child Run's units by the age of its root Run, through every level of the tree", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const root = yield* run(openRun(space, hoursAgo(5)))
      const child = yield* run(openRun(space, hoursAgo(1), { parent: root }))
      const grandchild = yield* run(openRun(space, hoursAgo(0.5), { parent: child }))
      const between = yield* run(openRun(space, hoursAgo(3)))

      yield* run(agentStep(space, between))
      yield* run(orchestrate(space, between))
      yield* run(agentStep(space, grandchild))

      const { claim } = runner(space)

      expect((yield* run(claim()))?.runId).toBe(grandchild)
      expect((yield* run(claim()))?.runId).toBe(between)
    })
  )

  it.live("takes a verification's place from its Child Run's root too", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const root = yield* run(openRun(space, hoursAgo(5)))
      const review = yield* run(verifying(space, hoursAgo(1), { parent: root }))
      const between = yield* run(openRun(space, hoursAgo(3)))
      yield* run(agentStep(space, between))

      expect(yield* run(runner(space).claim())).toMatchObject({ kind: 'verification', runId: review })
    })
  )

  it.live('passes over an older Run waiting on a Question, which holds no slot', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const waiting = yield* run(openRun(space, hoursAgo(3)))
      yield* run(orchestrate(space, waiting))
      yield* run(
        program(space, (store, lease) =>
          store.putQuestion(lease, { step: 'approve', prompt: 'Ship it?', deferredName: 'ask/approve' })
        )
      )

      const next = yield* run(openRun(space, hoursAgo(1)))
      yield* run(orchestrate(space, next))

      expect(yield* run(runner(space).claim())).toMatchObject({ kind: 'orchestration', runId: next })
    })
  )

  it.live("parks a Step on its agent's Question: the slot goes on, and the answer brings the Step back", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const older = yield* run(openRun(space, hoursAgo(3)))
      const asking = yield* run(agentStep(space, older))
      const { claimant, claim } = runner(space)

      expect((yield* run(claim()))?.id).toBe(asking)

      const lease = yield* run(stepLease(asking))
      const questionId = yield* run(agentQuestion(space, older, asking))

      expect(yield* run(withStep(store => store.heartbeatAgentStep(lease)))).toMatchObject({ questionOpen: true })
      yield* run(withStep(store => store.releaseAgentStep(lease)))

      const newer = yield* run(openRun(space, hoursAgo(1)))
      const next = yield* run(agentStep(space, newer))

      expect((yield* run(claim()))?.id).toBe(next)
      expect(yield* run(claim())).toBeUndefined()

      yield* run(
        withStep(store =>
          store.answerQuestion({ questionId, value: 'Yes', answeredByUserId: 'user-1', idempotencyKey: createId() })
        )
      )

      const resumed = yield* run(
        withStep(store =>
          store.claimAgentStep({
            ...claimant,
            harnesses: ['pi'],
            sandboxBackends: ['host'],
            idempotencyKey: createId()
          })
        )
      )

      expect(resumed).toMatchObject({
        attempt: { id: asking, attempt: 1 },
        lastQuestion: { prompt: 'Which one?', answer: 'Yes' },
        transcriptSequence: 7
      })
    })
  )

  it.live('offers a parked Step again when its Question closes with no answer, saying so', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const runId = yield* run(openRun(space, hoursAgo(3)))
      const asking = yield* run(agentStep(space, runId))
      const { claimant, claim } = runner(space)

      yield* run(claim())
      const lease = yield* run(stepLease(asking))
      const questionId = yield* run(agentQuestion(space, runId, asking))
      yield* run(withStep(store => store.releaseAgentStep(lease)))
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.update(questions).set({ status: 'cancelled' }).where(eq(questions.id, questionId))
        )
      )

      const resumed = yield* run(
        withStep(store =>
          store.claimAgentStep({
            ...claimant,
            harnesses: ['pi'],
            sandboxBackends: ['host'],
            idempotencyKey: createId()
          })
        )
      )

      expect(resumed?.lastQuestion).toEqual({ prompt: 'Which one?' })
    })
  )

  /** An agent's or a program's Question of the Run, answered when given an answer. */
  const asked = (
    space: Effect.Success<typeof workspace>,
    runId: string,
    prompt: string,
    answer?: { readonly value: string; readonly byDefault?: true },
    options: { readonly program?: true; readonly freeText?: true; readonly pmTargetDate?: string } = {}
  ) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const id = createId()
      const stepAttemptId = options.program === true ? undefined : yield* agentStep(space, runId)

      yield* db.insert(questions).values({
        id,
        workspaceId: space.id,
        teamId: space.teamId,
        runId,
        stepKey: 'implement',
        waitId: id,
        prompt,
        options: ['Allow github.com', 'Leave Rune out'],
        freeText: options.freeText === true,
        ...(options.pmTargetDate === undefined ? undefined : { pmTargetDate: options.pmTargetDate }),
        ...(stepAttemptId === undefined ? undefined : { stepAttemptId }),
        responderPolicyJson: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
        ...(answer === undefined
          ? undefined
          : {
              status: 'answered',
              answerJson: {
                value: answer.value,
                ...(answer.byDefault === true ? { byDefault: true } : { answeredByUserId: 'user-1' }),
                answeredAt: hoursAgo(0).toISOString(),
                idempotencyKey: id
              }
            })
      })
    })

  it.live("gives a Child Run's Steps every answer to its lineage's agent and program Questions", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const build = yield* run(openRun(space, hoursAgo(3)))
      const reviewRun = yield* run(openRun(space, hoursAgo(2), { parent: build }))
      const unrelated = yield* run(openRun(space, hoursAgo(1)))

      yield* run(asked(space, build, 'How do we get Rune?', { value: 'Leave Rune out' }))
      yield* run(asked(space, reviewRun, 'Which port?', { value: 'Allow github.com', byDefault: true }))
      yield* run(asked(space, build, 'Still open?'))
      yield* run(asked(space, build, 'Build again?', { value: 'Leave Rune out' }, { program: true }))
      yield* run(asked(space, unrelated, 'Elsewhere?', { value: 'Leave Rune out' }))

      for (const index of Array.from({ length: 25 }, (_, at) => at))
        yield* run(asked(space, reviewRun, `Round ${index}?`, { value: 'Leave Rune out' }))

      const answers = yield* run(withStep(store => store.lineageAnswers(reviewRun)))

      expect(answers.slice(0, 3)).toEqual([
        { prompt: 'How do we get Rune?', options: ['Allow github.com', 'Leave Rune out'], answer: 'Leave Rune out' },
        {
          prompt: 'Which port?',
          options: ['Allow github.com', 'Leave Rune out'],
          answer: 'Allow github.com',
          byDefault: true
        },
        { prompt: 'Build again?', options: ['Allow github.com', 'Leave Rune out'], answer: 'Leave Rune out' }
      ])
      expect(answers.map(answer => answer.prompt)).toHaveLength(28)
      expect(answers.map(answer => answer.prompt)).not.toContain('Still open?')
      expect(answers.map(answer => answer.prompt)).not.toContain('Elsewhere?')
    })
  )

  it.live('tells an answer in words apart from an option picked or a later target date', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const build = yield* run(openRun(space, hoursAgo(1)))
      const offered = ['Allow github.com', 'Leave Rune out']

      yield* run(asked(space, build, 'Words?', { value: 'Both, github.com first' }, { freeText: true }))
      yield* run(asked(space, build, 'Picked?', { value: 'Leave Rune out' }, { freeText: true }))
      yield* run(
        asked(space, build, 'Deadline?', { value: '2027-02-01' }, { freeText: true, pmTargetDate: '2027-01-01' })
      )

      expect(yield* run(withStep(store => store.lineageAnswers(build)))).toEqual([
        { prompt: 'Words?', options: offered, answer: 'Both, github.com first', inWords: true },
        { prompt: 'Picked?', options: offered, answer: 'Leave Rune out' },
        { prompt: 'Deadline?', options: offered, answer: '2027-02-01' }
      ])
    })
  )

  it.live("starts a Step's time budget at its first claim, not while it waits behind older Runs", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const older = yield* run(verifying(space, hoursAgo(3)))
      const younger = yield* run(openRun(space, hoursAgo(1)))
      const queued = yield* run(agentStep(space, younger, { timeoutMillis: 1 }))
      const { claim } = runner(space)

      expect(yield* run(claim())).toMatchObject({ kind: 'verification', runId: older })
      yield* Effect.sleep('20 millis')
      yield* run(withStep(store => store.fireDueClocks()))

      expect(yield* run(attemptRow(queued))).toMatchObject({ status: 'waiting', deadlineAt: null, startedAt: null })

      const before = wallClockMillis()
      expect((yield* run(claim()))?.id).toBe(queued)
      const claimed = yield* run(attemptRow(queued))

      expect(claimed?.deadlineAt?.getTime()).toBeGreaterThanOrEqual(before)
    })
  )

  it.live("keeps a Step's time budget across a retry", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const runId = yield* run(openRun(space, hoursAgo(1)))
      const step = yield* run(agentStep(space, runId, { timeoutMillis: 3_600_000 }))
      const { claim } = runner(space)

      yield* run(claim())
      const first = yield* run(attemptRow(step))
      const lease = yield* run(stepLease(step))
      yield* run(withStep(store => store.releaseAgentStep(lease)))
      yield* run(claim())

      expect((yield* run(attemptRow(step)))?.deadlineAt).toEqual(first?.deadlineAt)
    })
  )

  it.live('never gives a slot that lost the race for a Step a finished Judgement ahead of other work', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const finished = yield* run(openRun(space, hoursAgo(5), { status: 'completed' }))
      yield* run(agentStep(space, finished, { deferredName: 'judgement/final' }))
      const { claimant } = runner(space)

      const steps = yield* run(
        withStep(store =>
          store.claimAgentStep({
            ...claimant,
            harnesses: ['pi'],
            sandboxBackends: ['host'],
            idempotencyKey: createId()
          })
        )
      )

      expect(steps).toBeUndefined()
    })
  )

  it.live('takes what the Runner can run when the oldest work needs what it does not have', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const needsCodex = yield* run(openRun(space, hoursAgo(5)))
      yield* run(agentStep(space, needsCodex, { harness: 'codex' }))
      yield* run(verifying(space, hoursAgo(4), { measure: true }))

      const able = yield* run(openRun(space, hoursAgo(1)))
      yield* run(agentStep(space, able))

      expect(yield* run(runner(space, { measures: false }).claim())).toMatchObject({ kind: 'agent_step', runId: able })
    })
  )

  it.live("ranks a finished Run's Judgement behind a younger Run's work, and takes it once nothing else waits", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const finished = yield* run(openRun(space, hoursAgo(5), { status: 'completed' }))
      const judgement = yield* run(agentStep(space, finished, { deferredName: 'judgement/final' }))
      const working = yield* run(verifying(space, hoursAgo(1)))

      const { claim } = runner(space)

      expect(yield* run(claim())).toMatchObject({ kind: 'verification', runId: working })
      expect(yield* run(claim())).toMatchObject({ kind: 'finished_judgement', id: judgement })
    })
  )

  it.live("ranks a finished Child Run's Judgement behind a younger agent Step, though its root is older", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const root = yield* run(openRun(space, hoursAgo(5)))
      const review = yield* run(openRun(space, hoursAgo(4), { parent: root, status: 'completed' }))
      yield* run(agentStep(space, review, { deferredName: 'judgement/final' }))

      const working = yield* run(openRun(space, hoursAgo(1)))
      const step = yield* run(agentStep(space, working))

      expect(yield* run(runner(space).claim())).toMatchObject({ kind: 'agent_step', id: step })
    })
  )

  it.live("gives a finished Run's running Judgement up for live work once the replica is full", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(limitReplica(space, 1))
      const finished = yield* run(openRun(space, hoursAgo(5), { status: 'completed' }))
      const judgement = yield* run(agentStep(space, finished, { deferredName: 'judgement/final' }))
      const { claimant, claim } = runner(space)
      const capabilities = { harnesses: ['pi'], sandboxBackends: ['host'], measures: true }

      expect(yield* run(claim())).toMatchObject({ kind: 'finished_judgement', id: judgement })
      const lease = yield* run(stepLease(judgement))

      const yields = () =>
        run(withStep(store => store.yieldFinishedJudgement(lease, Effect.succeed({ ...claimant, ...capabilities }))))

      // Nothing live waits, so it keeps the slot.
      expect(yield* yields()).toBe(false)

      const working = yield* run(openRun(space, hoursAgo(1)))
      const step = yield* run(agentStep(space, working))

      expect(yield* yields()).toBe(true)
      expect(yield* run(attemptRow(judgement))).toMatchObject({
        status: 'canceled',
        failureSummary: 'It gave its Runner slot to a Run still working'
      })
      expect(yield* run(claim())).toMatchObject({ kind: 'agent_step', id: step })
    })
  )

  it.live("keeps a finished Run's Judgement its io slot while only compute work waits, and yields it to io work", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const finished = yield* run(openRun(space, hoursAgo(5), { status: 'completed' }))
      const judgement = yield* run(agentStep(space, finished, { deferredName: 'judgement/final' }))
      const { claimant, claim } = runner(space)
      const capabilities = { harnesses: ['pi'], sandboxBackends: ['host'], measures: true }

      expect(yield* run(claim())).toMatchObject({ kind: 'finished_judgement', id: judgement })
      const lease = yield* run(stepLease(judgement))
      yield* run(verifying(space, hoursAgo(1), { resourceClass: 'compute' }))
      yield* run(limitReplica(space, 1))

      const yields = run(
        withStep(store => store.yieldFinishedJudgement(lease, Effect.succeed({ ...claimant, ...capabilities })))
      )

      expect(yield* yields).toBe(false)
      expect(yield* run(attemptRow(judgement))).toMatchObject({ status: 'waiting' })

      // Room for the program that starts the io verification.
      yield* run(limitReplica(space, 2))
      yield* run(verifying(space, hoursAgo(1)))
      yield* run(limitReplica(space, 1))

      expect(yield* yields).toBe(true)
    })
  )

  it.live('keeps a Judgement its slot while the replica has room, or while its Run still works', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(limitReplica(space, 2))
      const finished = yield* run(openRun(space, hoursAgo(5), { status: 'completed' }))
      const final = yield* run(agentStep(space, finished, { deferredName: 'judgement/final' }))
      const { claimant, claim } = runner(space)
      const capabilities = { harnesses: ['pi'], sandboxBackends: ['host'], measures: true }

      expect(yield* run(claim())).toMatchObject({ kind: 'finished_judgement', id: final })

      const working = yield* run(openRun(space, hoursAgo(4)))
      const boundary = yield* run(agentStep(space, working, { deferredName: 'judgement/boundary' }))

      expect(yield* run(claim())).toMatchObject({ kind: 'agent_step', id: boundary })
      yield* run(agentStep(space, yield* run(openRun(space, hoursAgo(1)))))

      // The replica is full now, but the only Judgement that could yield is its Run's boundary one.
      const yields = (stepAttemptId: string) =>
        Effect.flatMap(stepLease(stepAttemptId), lease =>
          withStep(store => store.yieldFinishedJudgement(lease, Effect.succeed({ ...claimant, ...capabilities })))
        )

      expect(yield* run(yields(boundary))).toBe(false)
      expect(yield* run(attemptRow(boundary))).toMatchObject({ status: 'waiting' })

      yield* run(limitReplica(space, 3))

      expect(yield* run(yields(final))).toBe(false)
      expect(yield* run(attemptRow(final))).toMatchObject({ status: 'waiting' })
    })
  )

  it.live('hands a retried claim the lease it already holds, not older work that arrived since', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const newer = yield* run(openRun(space, hoursAgo(1)))
      const step = yield* run(agentStep(space, newer))
      const { claim } = runner(space)
      const key = createId()

      expect((yield* run(claim(key)))?.id).toBe(step)

      const older = yield* run(openRun(space, hoursAgo(3)))
      yield* run(orchestrate(space, older))

      expect((yield* run(claim(key)))?.id).toBe(step)
    })
  )

  it.live('hands each pool its own work, whatever older work the other has queued', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const step = yield* run(agentStep(space, yield* run(openRun(space, hoursAgo(3)))))
      const checking = yield* run(verifying(space, hoursAgo(1), { resourceClass: 'compute' }))
      const { claim } = runner(space)

      expect(yield* run(claim(createId(), undefined, { pool: 'compute' }))).toMatchObject({
        kind: 'verification',
        runId: checking
      })
      expect(yield* run(claim(createId(), undefined, { pool: 'compute' }))).toBeUndefined()
      expect((yield* run(claim()))?.id).toBe(step)
    })
  )

  it.live('fills each pool up to its own capacity', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(limitReplica(space, 2, 1))

      for (const hours of [6, 5, 4]) yield* run(agentStep(space, yield* run(openRun(space, hoursAgo(hours)))))

      for (const hours of [3, 2]) yield* run(verifying(space, hoursAgo(hours), { resourceClass: 'compute' }))
      const { claim } = runner(space)
      const compute = Effect.suspend(() => claim(createId(), undefined, { pool: 'compute' }))

      expect((yield* run(compute))?.kind).toBe('verification')
      expect(yield* run(compute)).toBeUndefined()
      expect((yield* run(claim()))?.kind).toBe('agent_step')
      expect((yield* run(claim()))?.kind).toBe('agent_step')
      expect(yield* run(claim())).toBeUndefined()
    })
  )

  it.live('offers no compute work beside exclusive work, however many slots are free, and io work all the while', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(limitReplica(space, 4, 4))
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.gen(function* () {
            const runnerRow = eq(runners.id, `${space.id}-runner`)
            const [row] = yield* db.select({ capabilities: runners.capabilitiesJson }).from(runners).where(runnerRow)

            if (row === undefined) return yield* Effect.die('no Runner')
            yield* db
              .update(runners)
              .set({ capabilitiesJson: { ...row.capabilities, isolate: true } })
              .where(runnerRow)
          })
        )
      )
      const alone = yield* run(verifying(space, hoursAgo(3), { resourceClass: 'exclusive' }))
      const waiting = yield* run(verifying(space, hoursAgo(2), { resourceClass: 'compute' }))
      yield* run(agentStep(space, yield* run(openRun(space, hoursAgo(1)))))
      const { claim } = runner(space)
      const compute = Effect.suspend(() => claim(createId(), undefined, { pool: 'compute', isolates: true }))

      expect((yield* run(compute))?.runId).toBe(alone)
      expect(yield* run(compute)).toBeUndefined()
      expect((yield* run(queuedOf(waiting)))[0]?.reason).toContain('compute slots of Runner "One-slot runner" are held')
      expect((yield* run(claim()))?.kind).toBeDefined()
    })
  )

  it.live('hands a retried claim the lease it already holds, though the retry asks for the other pool', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const step = yield* run(agentStep(space, yield* run(openRun(space, hoursAgo(3)))))
      yield* run(verifying(space, hoursAgo(1), { resourceClass: 'compute' }))
      const { claim } = runner(space)
      const key = createId()

      expect((yield* run(claim(key)))?.id).toBe(step)
      expect((yield* run(claim(key, undefined, { pool: 'compute' })))?.id).toBe(step)
      expect((yield* run(claim(key, true, { pool: 'compute' })))?.id).toBe(step)
      expect(yield* run(leasesOn(space))).toHaveLength(1)
    })
  )

  it.live('hands a claim for only its held lease that lease, and no new work when it holds none', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const step = yield* run(agentStep(space, yield* run(openRun(space, hoursAgo(1)))))
      const { claim } = runner(space)
      const key = createId()

      expect(yield* run(claim(key, true))).toBeUndefined()
      expect((yield* run(claim(key)))?.id).toBe(step)
      expect((yield* run(claim(key, true)))?.id).toBe(step)
    })
  )

  it.live('grants no offered work from any kind of lease operation asked for only its held lease', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const opened = yield* run(openRun(space, hoursAgo(1)))
      yield* run(orchestrate(space, opened))
      yield* run(agentStep(space, opened))
      yield* run(verifying(space, hoursAgo(2)))
      const { claimant, claim } = runner(space)

      const heldOnly = (idempotencyKey: string) =>
        Effect.gen(function* () {
          const store = yield* ProgramRunStore
          const held = { ...claimant, idempotencyKey, heldOnly: true }

          const units = [
            yield* store.claimOrchestration({ ...held, sandboxBackends: ['host'] }),
            yield* store.claimAgentStep({ ...held, harnesses: ['pi'], sandboxBackends: ['host'] }),
            yield* store.claimVerification({ ...held, measures: true })
          ]

          return units.map(unit =>
            unit === undefined
              ? undefined
              : 'attempt' in unit
                ? unit.attempt.id
                : 'verification' in unit
                  ? unit.verification.id
                  : unit.id
          )
        })

      expect(yield* run(heldOnly(createId()))).toEqual([undefined, undefined, undefined])

      const key = createId()
      const claimed = yield* run(claim(key))

      expect((yield* run(heldOnly(key))).filter(id => id !== undefined)).toEqual([claimed?.id])
      expect(yield* run(leasesOn(space))).toHaveLength(1)
    })
  )

  it.live(
    'claims Steps of Runs in progress, then a Run finishing a ChangeRequest, then new Runs by Task priority, then age',
    () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const task = yield* run(taskBoard(space))

        const untracked = yield* run(openRun(space, hoursAgo(6)))
        const normal = yield* run(openRun(space, hoursAgo(5), { taskId: yield* run(task(3)) }))
        const urgent = yield* run(openRun(space, hoursAgo(2), { taskId: yield* run(task(1)) }))
        const conductor = yield* run(openRun(space, hoursAgo(1), { input: { changeRequestId: 'change-request-1' } }))
        const going = yield* run(openRun(space, hoursAgo(0.5), { taskId: yield* run(task(4)) }))

        for (const runId of [untracked, normal, urgent, conductor]) yield* run(orchestrate(space, runId))
        yield* run(agentStep(space, going))

        const { claim } = runner(space)
        const claimed = []

        for (let turn = 0; turn < 5; turn++) claimed.push((yield* run(claim()))?.runId)

        expect(claimed).toEqual([going, conductor, urgent, normal, untracked])
      })
  )

  it.live("claims a more urgent Task's Run first, however long a Run with no priority has waited", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const task = yield* run(taskBoard(space))
      yield* run(agesEvery(space, 2))

      // Four periods of two hours age no priority to urgent, which still goes after every more urgent Task.
      const untracked = yield* run(openRun(space, hoursAgo(8)))
      yield* run(orchestrate(space, untracked, space.teamId, hoursAgo(8)))
      const high = yield* run(openRun(space, hoursAgo(1), { taskId: yield* run(task(2)) }))
      yield* run(orchestrate(space, high))
      const urgent = yield* run(openRun(space, hoursAgo(1), { taskId: yield* run(task(1)) }))
      yield* run(orchestrate(space, urgent))

      const { claim } = runner(space)

      expect((yield* run(claim()))?.runId).toBe(urgent)
      expect((yield* run(claim()))?.runId).toBe(high)
      expect((yield* run(claim()))?.runId).toBe(untracked)
    })
  )

  it.live(
    "claims a Run with no priority ahead of a more urgent Task's once it has waited twice its queue's drain time",
    () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const task = yield* run(taskBoard(space))

        // 36 served in the last 6 h and 2 waiting: the queue drains in 20 min, so work is overdue after 40 min.
        yield* run(served(space, 36, 1))
        const untracked = yield* run(openRun(space, hoursAgo(2)))
        yield* run(orchestrate(space, untracked, space.teamId, hoursAgo(1)))
        const urgent = yield* run(openRun(space, hoursAgo(0.5), { taskId: yield* run(task(1)) }))
        yield* run(orchestrate(space, urgent))

        const queued = yield* run(
          withStep(store =>
            Effect.map(store.waiting(urgent), waiting => waiting.filter(entry => entry.kind === 'queue'))
          )
        )

        expect(queued).toMatchObject([
          {
            position: 2,
            reason: expect.stringMatching(
              /^behind 1 Run that waited past its bound; aging gives it a slot in (39|40) min, after the Run overdue before it$/u
            )
          }
        ])

        const { claim } = runner(space)

        expect((yield* run(claim()))?.runId).toBe(untracked)
        expect((yield* run(claim()))?.runId).toBe(urgent)
      })
  )

  it.live(
    "excludes paused Runs, parked agent Steps, and completed Runs' Judgements from the queued count that bounds aging",
    () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const task = yield* run(taskBoard(space))

        // 36 served in the last 6 h and 2 live queued Runs -> 40 min bound, so untracked (queued 1 h ago) is overdue.
        // Counting any of the 15 non-queued rows below would push the bound to the 5 h ceiling and admit urgent first.
        yield* run(served(space, 36, 1))
        const untracked = yield* run(openRun(space, hoursAgo(2)))
        yield* run(orchestrate(space, untracked, space.teamId, hoursAgo(1)))
        const urgent = yield* run(openRun(space, hoursAgo(0.5), { taskId: yield* run(task(1)) }))
        const urgentQueuedAt = hoursAgo(0)
        yield* run(orchestrate(space, urgent, space.teamId, urgentQueuedAt))

        const pausedParent = yield* run(openRun(space, hoursAgo(3)))
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runs)
              .set({ pausedAt: hoursAgo(2) })
              .where(eq(runs.id, pausedParent))
          )
        )

        for (let index = 0; index < 5; index++) {
          const pausedChild = yield* run(openRun(space, hoursAgo(2), { parent: pausedParent }))
          yield* run(orchestrate(space, pausedChild, space.teamId, hoursAgo(2)))

          const parkedRun = yield* run(openRun(space, hoursAgo(2)))
          const parkedAttempt = yield* run(agentStep(space, parkedRun))
          yield* run(agentQuestion(space, parkedRun, parkedAttempt))

          const completedRun = yield* run(openRun(space, hoursAgo(2), { status: 'completed' }))
          yield* run(agentStep(space, completedRun, { deferredName: `judge/${createId()}` }))
        }

        const queued = yield* run(queuedOf(urgent))

        expect(queued).toMatchObject([
          {
            position: 2,
            reason: expect.stringMatching(
              /^behind 1 Run that waited past its bound; aging gives it a slot in (39|40) min, after the Run overdue before it$/u
            ),
            slotByAgingAt: toDate(urgentQueuedAt.getTime() + 40 * 60_000).toISOString()
          }
        ])

        const { claim } = runner(space)

        expect((yield* run(claim()))?.runId).toBe(untracked)
        expect((yield* run(claim()))?.runId).toBe(urgent)
      })
  )

  it.live(
    'keeps private Team, Mission, and Vision Run activity out of a public Run bound in both queue reads and claims',
    () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const task = yield* run(taskBoard(space))
        const privateTeam = yield* run(otherTeam(space))
        const privateMission = `${space.id}-private-mission`
        const privateVision = `${space.id}-private-vision`
        const outsider = `${space.id}-outsider`
        const teamOnlyMember = `${space.id}-team-member`
        const insider = `${space.id}-insider`
        const now = toDate(wallClockMillis())

        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam))
            yield* db.insert(missions).values({
              id: privateMission,
              workspaceId: space.id,
              name: privateMission,
              status: 'active',
              visibility: 'private'
            })
            yield* db.insert(visions).values({
              id: privateVision,
              workspaceId: space.id,
              name: privateVision,
              status: 'active',
              visibility: 'private'
            })
            yield* db.insert(users).values([
              { id: outsider, name: 'Outsider', email: `${outsider}@example.com` },
              { id: teamOnlyMember, name: 'Team Member', email: `${teamOnlyMember}@example.com` },
              { id: insider, name: 'Insider', email: `${insider}@example.com` }
            ])
            yield* db.insert(members).values([
              { id: `${outsider}-member`, organizationId: space.id, userId: outsider, createdAt: now },
              { id: `${teamOnlyMember}-member`, organizationId: space.id, userId: teamOnlyMember, createdAt: now },
              { id: `${insider}-member`, organizationId: space.id, userId: insider, createdAt: now }
            ])
            yield* db.insert(teamMembers).values([
              { id: `${teamOnlyMember}-tm`, teamId: privateTeam, userId: teamOnlyMember },
              { id: `${insider}-tm`, teamId: privateTeam, userId: insider }
            ])
            yield* db.insert(missionMembers).values({ missionId: privateMission, userId: insider })
            yield* db.insert(visionMembers).values({ visionId: privateVision, userId: insider })
          })
        )

        yield* run(served(space, 36, 1))
        const untracked = yield* run(openRun(space, hoursAgo(2)))
        const queuedAt = hoursAgo(1 / 6)
        yield* run(orchestrate(space, untracked, space.teamId, queuedAt))
        const urgent = yield* run(openRun(space, hoursAgo(0.5), { taskId: yield* run(task(1)) }))
        yield* run(orchestrate(space, urgent))

        const before = yield* run(queuedOf(untracked).pipe(Effect.provideService(TeamReader, { person: outsider })))

        // 1 queued no later than it, 36 served: a 20 min bound. The urgent Run, queued after it, never pushes it back.
        expect(before).toMatchObject([
          {
            position: 2,
            slotByAgingAt: toDate(queuedAt.getTime() + 20 * 60_000).toISOString()
          }
        ])

        // Queue, before the public Run, and settle Runs inside a private Team, private Mission, and private Vision.
        const queuedBefore = hoursAgo(0.25)
        yield* run(served(space, 36, 1, { teamId: privateTeam }))

        const privateQueuedAt = hoursAgo(1 / 6)
        let privateTeamRun = ''

        for (let index = 0; index < 4; index++) {
          const teamRun = yield* run(openRun(space, hoursAgo(1), { teamId: privateTeam }))
          yield* run(orchestrate(space, teamRun, privateTeam, index === 0 ? privateQueuedAt : queuedBefore))

          if (index === 0) privateTeamRun = teamRun
        }

        const withContext = (runId: string, field: 'mission' | 'vision', id: string) =>
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runs)
              .set({
                contextJson: sql`jsonb_build_object(${sql.raw(`'${field}'`)}, jsonb_build_object('id', ${id}::text))`
              })
              .where(eq(runs.id, runId))
          )

        const settledMissionRun = yield* run(openRun(space, hoursAgo(1), { status: 'completed' }))
        yield* run(withContext(settledMissionRun, 'mission', privateMission))
        yield* run(served(space, 18, 1, { runId: settledMissionRun }))

        const settledVisionRun = yield* run(openRun(space, hoursAgo(1), { status: 'completed' }))
        yield* run(withContext(settledVisionRun, 'vision', privateVision))
        yield* run(served(space, 18, 1, { runId: settledVisionRun }))

        for (let index = 0; index < 2; index++) {
          const missionRun = yield* run(openRun(space, hoursAgo(1)))
          yield* run(withContext(missionRun, 'mission', privateMission))
          yield* run(orchestrate(space, missionRun, space.teamId, queuedBefore))

          const visionRun = yield* run(openRun(space, hoursAgo(1)))
          yield* run(withContext(visionRun, 'vision', privateVision))
          yield* run(orchestrate(space, visionRun, space.teamId, queuedBefore))
        }

        const afterAsOutsider = yield* run(
          queuedOf(untracked).pipe(Effect.provideService(TeamReader, { person: outsider }))
        )

        expect(afterAsOutsider[0]?.slotByAgingAt).toBe(before[0]?.slotByAgingAt)

        // An insider sees the same 20 min bound on the public Run, matching what the Runner claims by.
        const afterAsInsider = yield* run(
          queuedOf(untracked).pipe(Effect.provideService(TeamReader, { person: insider }))
        )

        // An insider also counts the private Runs that go first in the slot it is given.
        expect(afterAsInsider[0]?.slotByAgingAt?.localeCompare(before[0]?.slotByAgingAt ?? '')).toBeGreaterThanOrEqual(
          0
        )

        // A private Team's Run counts public + its own private Team queued no later than it (5 queued, 72 served -> 50
        // min), never private Missions or Visions, so a member of that Team alone sees that bound, and an insider, who
        // also counts the private Mission and Vision Runs that go first, no sooner.
        const expectedPrivateSlot = toDate(privateQueuedAt.getTime() + 50 * 60_000).toISOString()

        const privateAsTeamMember = yield* run(
          queuedOf(privateTeamRun).pipe(Effect.provideService(TeamReader, { person: teamOnlyMember }))
        )

        const privateAsInsider = yield* run(
          queuedOf(privateTeamRun).pipe(Effect.provideService(TeamReader, { person: insider }))
        )

        expect(privateAsTeamMember[0]?.slotByAgingAt).toBe(expectedPrivateSlot)
        expect(privateAsInsider[0]?.slotByAgingAt?.localeCompare(expectedPrivateSlot)).toBeGreaterThanOrEqual(0)

        // Once the public Run has waited 50 min (past its 20 min bound, as nothing it may read was queued before it),
        // the outsider's queue line and the Runner claim both put it ahead of the urgent Run.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(workUnits)
              .set({ createdAt: hoursAgo(50 / 60) })
              .where(eq(workUnits.runId, untracked))
          )
        )

        expect(
          yield* run(queuedOf(untracked).pipe(Effect.provideService(TeamReader, { person: outsider })))
        ).toMatchObject([
          {
            position: 1,
            reason: 'next in line for a free Runner slot; Runner "One-slot runner" may first claim work you cannot see'
          }
        ])
        expect(
          yield* run(queuedOf(urgent).pipe(Effect.provideService(TeamReader, { person: outsider })))
        ).toMatchObject([
          {
            position: 2,
            reason: expect.stringMatching(/^behind 1 Run that waited past its bound;/u)
          }
        ])

        const { claim } = runner(space)

        expect((yield* run(claim()))?.runId).toBe(untracked)
        expect((yield* run(claim()))?.runId).toBe(urgent)

        // A private Team's own overdue Run (1 queued, 72 served -> 10 min bound; waited 55 min) is shown first to a
        // member of its Team and claimed ahead of a newer urgent Run in its Team.
        const privateUrgent = yield* run(
          openRun(space, hoursAgo(0.5), { teamId: privateTeam, taskId: yield* run(task(1)) })
        )

        yield* run(orchestrate(space, privateUrgent, privateTeam))
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(workUnits)
              .set({ createdAt: hoursAgo(55 / 60) })
              .where(eq(workUnits.runId, privateTeamRun))
          )
        )

        expect(
          yield* run(queuedOf(privateTeamRun).pipe(Effect.provideService(TeamReader, { person: teamOnlyMember })))
        ).toMatchObject([
          {
            position: 1,
            reason: 'next in line for a free Runner slot; Runner "One-slot runner" may first claim work you cannot see'
          }
        ])
        expect(
          yield* run(queuedOf(privateUrgent).pipe(Effect.provideService(TeamReader, { person: teamOnlyMember })))
        ).toMatchObject([
          {
            position: 2,
            reason: expect.stringMatching(/^behind 1 Run that waited past its bound;/u)
          }
        ])

        const privateClaim = runner(space, { teamIds: [privateTeam] }).claim

        expect((yield* run(privateClaim()))?.runId).toBe(privateTeamRun)
        expect((yield* run(privateClaim()))?.runId).toBe(privateUrgent)
      })
  )

  it.live(
    "orders a claim as compareClaimOrder does, each Work Unit bound by the queue its Run's every reader sees",
    () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const task = yield* run(taskBoard(space))
        const privateTeam = yield* run(otherTeam(space))
        const privateMission = `${space.id}-private-mission`

        const ofTheMission = {
          contextJson: sql`jsonb_build_object('mission', jsonb_build_object('id', ${privateMission}::text))`
        }

        // A `resolveRevisions` Step counts in its own bound alone, and one that settled in none.
        const [settled, ...pins] = [
          yield* run(verifying(space, hoursAgo(5), { resolve: true })),
          yield* run(verifying(space, hoursAgo(5), { resolve: true })),
          yield* run(verifying(space, hoursAgo(5), { resolve: true }))
        ]

        const now = toDate(wallClockMillis())
        const queuedAt = (step: number) => toDate(now.getTime() - (330 - step * 50) * 60_000)

        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const unitOf = (runId: string | undefined) => eq(workUnits.runId, runId ?? '')

            yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam))
            yield* db.insert(missions).values({
              id: privateMission,
              workspaceId: space.id,
              name: privateMission,
              status: 'active',
              visibility: 'private'
            })
            yield* db
              .update(workUnits)
              .set({ status: 'completed', settledAt: hoursAgo(1) })
              .where(and(unitOf(settled), eq(workUnits.kind, 'verification')))

            for (const [index, pin] of pins.entries())
              yield* db
                .update(workUnits)
                .set({ createdAt: queuedAt(1 + index * 1.8) })
                .where(unitOf(pin))

            // Two Runs of each kind are queued at once: any reader's, the private Team's, and those two in a private Mission.
            for (let index = 0; index < 48; index++) {
              const teamId = index % 4 === 1 || index % 4 === 3 ? privateTeam : space.teamId
              const ofMission = index % 4 >= 2

              const runId = yield* openRun(space, toDate(now.getTime() - (index + 1) * 60_000), {
                teamId,
                ...(index % 3 === 0 && !ofMission ? { taskId: yield* task(1 + (index % 4)) } : undefined),
                ...(index % 5 === 0 ? { input: { changeRequestId: `change-request-${index}` } } : undefined)
              })

              yield* db
                .update(runs)
                .set({ pausedAt: index % 11 === 4 ? now : null, ...(ofMission ? ofTheMission : undefined) })
                .where(eq(runs.id, runId))
              yield* orchestrate(space, runId, teamId, queuedAt(Math.floor(index / 8)))

              // A Run counts what it was served itself, though its Mission's Runs are nobody else's to count.
              if (ofMission && index % 8 < 4) yield* served(space, 1 + (index % 5), 2, { teamId, runId })

              if (index % 13 === 6 || index % 13 === 9)
                yield* db
                  .update(workUnits)
                  .set({ overdueSince: toDate(now.getTime() - index * 60_000) })
                  .where(and(unitOf(runId), eq(workUnits.status, 'active')))

              // Two that a Runner holds are not in the queue, though one went past its bound while it was.
              if (index === 24 || index === 44)
                yield* db
                  .update(workUnits)
                  .set({
                    leaseExpiresAt: toDate(now.getTime() + 60_000),
                    overdueSince: index === 44 ? toDate(now.getTime() - 60_000) : null
                  })
                  .where(and(unitOf(runId), eq(workUnits.status, 'active')))
            }

            yield* served(space, 26, 1)
            yield* served(space, 9, 1, { teamId: privateTeam })
            // Settled before the window, or by a Runner whose clock is ahead.
            yield* served(space, 40, 7)
            yield* served(space, 40, -1)
          })
        )

        for (const turn of ['overdue', 'in_progress'] satisfies ClaimTurn[]) {
          const claimed = yield* run(
            Effect.flatMap(KitmanDb, db =>
              db
                .select({
                  id: workUnits.id,
                  claimRank: workUnits.claimRank,
                  priority: claimPriority,
                  hoursPerPriorityLevel: claimHoursPerPriorityLevel,
                  queued: claimQueued(now),
                  served: claimServed(now),
                  latestOverdue: claimLatestOverdue(now),
                  recorded: workUnits.overdueSince,
                  overdueSince: claimOverdueSince(now, { workspaceId: space.id }),
                  rootRunCreatedAt: workUnits.rootRunCreatedAt,
                  createdAt: workUnits.createdAt
                })
                .from(workUnits)
                .innerJoin(runs, eq(runs.id, workUnits.runId))
                .where(and(eq(workUnits.workspaceId, space.id), eq(workUnits.status, 'active')))
                .orderBy(...claimOrderBy(now, turn, claimOverdueSince(now, { workspaceId: space.id })))
            )
          )

          const expected = claimed.map(work => ({
            ...work,
            rank: claimRankOf(work.claimRank, false),
            urgency: agedUrgency(work, now),
            overdueRecorded: work.recorded !== null,
            overdueSince: passedBoundAt({ ...work, overdueSince: work.recorded, throughput: work }, now)
          }))

          expect(claimed.map(work => work.overdueSince ?? undefined)).toEqual(expected.map(work => work.overdueSince))
          expect(claimed.map(work => work.id)).toEqual(
            expected.toSorted((a, b) => compareClaimOrder(a, b, turn)).map(work => work.id)
          )
          expect(expected.filter(work => work.overdueSince === undefined).length).toBeGreaterThan(5)
          expect(new Set(expected.map(work => work.overdueSince?.getTime())).size).toBeGreaterThan(5)
        }
      })
  )

  it.live("takes overdue work first in a Workspace its owner attached the Runner to, by that Workspace's queue", () =>
    Effect.gen(function* () {
      const home = yield* run(workspace)
      const away = yield* run(workspace)

      const older = yield* run(verifying(away, hoursAgo(8)))
      const overdue = yield* run(verifying(away, hoursAgo(4)))
      const unitOf = (runId: string) => and(eq(workUnits.runId, runId), eq(workUnits.kind, 'verification'))

      // 36 served and 1 queued before the other: a 20 min bound, which only the younger Run's check has waited past.
      yield* run(served(away, 36, 1))
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(workUnits)
            .set({ createdAt: hoursAgo(0.5) })
            .where(unitOf(overdue))
        )
      )
      yield* run(sharePersonalRunner(home, away))

      const [unit] = yield* run(Effect.flatMap(KitmanDb, db => db.select().from(workUnits).where(unitOf(overdue))))

      expect(yield* run(queuedOf(older))).toMatchObject([{ position: 2 }])
      expect(yield* run(personalRunner(home, away).claim)).toBe(unit?.id)
    })
  )

  it.live('reads its queue a few times a claim, however many leases ran out or Work Units were served', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)

      const claimExpired = Effect.gen(function* () {
        const work = yield* runner(space).claim()
        const attempt = yield* attemptRow(work?.id ?? '')

        expect(attempt?.retryOfAttemptId).toEqual(expect.any(String))
      })

      const rowsRead = (expired: number) =>
        workUnitRowsRead(
          Effect.tap(expireStepLeases(space), count => Effect.sync(() => expect(count).toBe(expired))),
          claimExpired
        )

      const grow = Effect.gen(function* () {
        for (let index = 0; index < 50; index++) yield* stepping(space, hoursAgo(1))
        yield* served(space, 950, 1)
      })

      yield* run(grow)
      const before = yield* run(rowsRead(50))
      yield* run(grow)
      const after = yield* run(rowsRead(100))

      // Of the 1000 more. Counting the queue again for each Work Unit that waits would read each of them 300 times.
      expect((after - before) / 1000).toBeLessThan(25)
    })
  )

  describe('while Steps wait in a Workspace its Runner does not serve', () => {
    const readsAsManyRows = (
      claimOf: (home: Workspace, attached: Workspace) => Effect.Effect<unknown, Error, KitmanDb | ProgramRunStore>
    ) =>
      Effect.gen(function* () {
        const unservedRuns = 1000
        const [home, attached, unserved] = [yield* run(workspace), yield* run(workspace), yield* run(workspace)]

        const claimed = Effect.map(claimOf(home, attached), work => expect(work).toBeDefined())
        const readByClaim = rowsReadByTable(Effect.void, claimed)

        yield* run(sharePersonalRunner(home, attached))

        for (const served of [home, attached]) yield* run(waitingSteps(served, 10))
        // Enough that Postgres already reads the tables by index: it scans small ones whole.
        yield* run(waitingSteps(unserved, unservedRuns))
        const before = yield* run(readByClaim)
        yield* run(waitingSteps(unserved, unservedRuns))
        const after = yield* run(readByClaim)

        const queue = [workUnits, stepAttempts, runVerifications, runs].map(getTableName)
        const readBefore = queue.map(table => before[table] ?? 0)
        const readMore = queue.map((table, index) => (after[table] ?? 0) - (readBefore[index] ?? 0))

        expect(Math.min(...readBefore)).toBeGreaterThan(0)
        // Of the 1000 more. A new plan may still read the served Workspaces' own few rows in another order.
        expect(Math.max(...readMore) / unservedRuns).toBeLessThan(0.05)
      })

    it.live('reads as many rows a claim as before them', () => readsAsManyRows(home => runner(home).claim()))

    it.live('reads as many rows a claim as before them for a Runner attached to another Workspace', () =>
      readsAsManyRows((home, attached) => personalRunner(home, attached).claim)
    )
  })

  it.live("says when aging gives a Run with no priority a slot ahead of a more urgent Task's Run", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const task = yield* run(taskBoard(space))

      yield* run(served(space, 36, 1))
      const untracked = yield* run(openRun(space, hoursAgo(2)))
      const queuedAt = hoursAgo(1 / 6)
      yield* run(orchestrate(space, untracked, space.teamId, queuedAt))
      const urgent = yield* run(openRun(space, hoursAgo(0.5), { taskId: yield* run(task(1)) }))
      yield* run(orchestrate(space, urgent))

      const queued = yield* run(
        withStep(store =>
          Effect.map(store.waiting(untracked), waiting => waiting.filter(entry => entry.kind === 'queue'))
        )
      )

      expect(queued).toMatchObject([
        {
          position: 2,
          reason: expect.stringMatching(
            /^behind 1 Run of a more urgent Task; aging gives it the next free slot in (9|10) min$/
          ),
          slotByAgingAt: toDate(queuedAt.getTime() + 20 * 60_000).toISOString()
        }
      ])
      expect((yield* run(runner(space).claim()))?.runId).toBe(urgent)
    })
  )

  it.live("keeps a Run recorded past its bound ahead of a more urgent Task's Run once its bound moves later", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const task = yield* run(taskBoard(space))

      yield* run(served(space, 36, 1))
      const untracked = yield* run(openRun(space, hoursAgo(2)))
      yield* run(orchestrate(space, untracked, space.teamId, hoursAgo(0.5)))
      const urgent = yield* run(openRun(space, hoursAgo(0.5), { taskId: yield* run(task(1)) }))
      yield* run(orchestrate(space, urgent))

      // 1 queued, 36 served: a 20 min bound, which it has waited past.
      expect(yield* run(withStep(store => store.recordOverdueWork()))).toBeGreaterThanOrEqual(1)

      // With nothing served, its bound would be 5 h.
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .delete(workUnits)
            .where(and(eq(workUnits.workspaceId, space.id), inArray(workUnits.status, ['completed', 'failed'])))
        )
      )

      expect(yield* run(queuedOf(urgent))).toMatchObject([
        { position: 2, reason: expect.stringMatching(/^behind 1 Run that waited past its bound/u) }
      ])
      expect((yield* run(runner(space).claim()))?.runId).toBe(untracked)
    })
  )

  /** A new Run and a Conductor past a bound of 5 h, as nothing was served, and `steps` Runs in progress that are not. */
  const overdueBehindProgress = (
    space: Workspace,
    steps: number,
    startProgress: typeof stepping | typeof verifying = stepping
  ) =>
    Effect.gen(function* () {
      const inProgress: string[] = []

      for (let index = 0; index < steps; index++) inProgress.push(yield* startProgress(space, hoursAgo(9 - index)))

      const newRun = yield* openRun(space, hoursAgo(7))
      yield* orchestrate(space, newRun, space.teamId, hoursAgo(7))
      const conductor = yield* openRun(space, hoursAgo(6), { input: { changeRequestId: 'change-request-1' } })
      yield* orchestrate(space, conductor, space.teamId, hoursAgo(6))

      return { newRun, conductor, inProgress }
    })

  it.live('claims an overdue new Run and Conductor ahead of Runs in progress, which keep every other claim', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const { newRun, conductor, inProgress } = yield* run(overdueBehindProgress(space, 3))

      expect(yield* run(queuedOf(conductor))).toMatchObject([
        {
          position: 3,
          reason:
            'behind 1 Run already in progress, 1 Run that waited past its bound; past its bound, it goes ahead of Runs in progress not past theirs at every other claim'
        }
      ])

      const { claim } = runner(space)
      const claimed = []

      for (let turn = 0; turn < 5; turn++) {
        claimed.push((yield* run(claim()))?.runId)

        // The Runner's next claim goes to a Run in progress, which the place says too.
        if (turn === 0) expect(yield* run(queuedOf(conductor))).toMatchObject([{ position: 2 }])
      }

      expect(claimed).toEqual([newRun, inProgress[0], conductor, inProgress[1], inProgress[2]])
    })
  )

  for (const [kind, startProgress] of [
    ['agent Steps', stepping],
    ['Verifications', verifying]
  ] as const)
    it.live(`alternates claims racing on a replica's slots while the work in progress is ${kind}`, () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { newRun, conductor, inProgress } = yield* run(overdueBehindProgress(space, 3, startProgress))
        const { claim } = runner(space)

        const race = () =>
          Effect.map(
            overlapping(space, [run(claim()), run(claim())]),
            claimed => new Set(claimed.map(unit => unit?.runId))
          )

        expect(yield* race()).toEqual(new Set([newRun, inProgress[0]]))
        expect(yield* race()).toEqual(new Set([conductor, inProgress[1]]))
      })
    )

  it.live('gives the turn back to overdue Runs when claims race on the turn of a Run in progress', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const { newRun, conductor, inProgress } = yield* run(overdueBehindProgress(space, 3))
      const { claim } = runner(space)

      expect((yield* run(claim()))?.runId).toBe(newRun)

      const raced = yield* overlapping(space, [run(claim()), run(claim())])

      expect(new Set(raced.map(unit => unit?.runId))).toEqual(new Set([conductor, inProgress[0]]))
    })
  )

  it.live('keeps the turn of a Run in progress while a Release is claimed between', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const { newRun, conductor, inProgress } = yield* run(overdueBehindProgress(space, 1))
      const { claim } = runner(space)

      expect((yield* run(claim()))?.runId).toBe(newRun)
      const release = yield* run(openRun(space, hoursAgo(0.1), { role: 'release' }))
      yield* run(orchestrate(space, release))

      expect((yield* run(claim()))?.runId).toBe(release)
      expect((yield* run(claim()))?.runId).toBe(inProgress[0])
      expect((yield* run(claim()))?.runId).toBe(conductor)
    })
  )

  it.live('starts a new Run and a Conductor while two Plans start a Build for each one a Runner claims', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const task = yield* run(taskBoard(space))
      const urgent = yield* run(task(1))
      const plans = [yield* run(openRun(space, hoursAgo(12))), yield* run(openRun(space, hoursAgo(11)))]

      const startBuild = (plan: string) =>
        Effect.gen(function* () {
          const build = yield* openRun(space, hoursAgo(0), { parent: plan, taskId: urgent })
          yield* orchestrate(space, build)

          return build
        })

      const builds = new Set<string | undefined>()

      for (const plan of [...plans, ...plans]) builds.add(yield* run(startBuild(plan)))

      // With nothing served they are overdue after 5 h, which they reach in a minute.
      const queuedAt = toDate(wallClockMillis() - 5 * 3_600_000 + 60_000)
      const newRun = yield* run(openRun(space, queuedAt))
      yield* run(orchestrate(space, newRun, space.teamId, queuedAt))
      const conductor = yield* run(openRun(space, queuedAt, { input: { changeRequestId: 'change-request-1' } }))
      yield* run(orchestrate(space, conductor, space.teamId, queuedAt))

      const { claim } = runner(space)

      const claimNext = (plan: string) =>
        Effect.gen(function* () {
          const claimed = yield* claim()

          builds.add(yield* startBuild(plan))

          return claimed?.runId
        })

      const before = [yield* run(claimNext(plans[0] ?? '')), yield* run(claimNext(plans[1] ?? ''))]

      expect(before.every(runId => builds.has(runId))).toBe(true)
      expect(yield* run(queuedOf(newRun))).toMatchObject([
        { reason: expect.stringMatching(/; in 1 min its bound takes it ahead of Runs in progress not past theirs/u) }
      ])

      const late = toDate(queuedAt.getTime() - 2 * 60_000)
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(workUnits)
            .set({ createdAt: late })
            .where(inArray(workUnits.runId, [newRun, conductor]))
        )
      )

      const after: (string | undefined)[] = []

      for (let turn = 0; turn < 4; turn++) after.push(yield* run(claimNext(plans[turn % 2] ?? '')))

      expect([after[0], after[2]]).toEqual([conductor, newRun])
      expect([after[1], after[3]].every(runId => builds.has(runId))).toBe(true)
    })
  )

  it.live("records neither a paused Run's work nor an agent Step parked on a Question past its bound", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const task = yield* run(taskBoard(space))

      yield* run(served(space, 36, 1))
      const paused = yield* run(openRun(space, hoursAgo(2)))
      yield* run(orchestrate(space, paused, space.teamId, hoursAgo(1 / 6)))
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(runs)
            .set({ pausedAt: hoursAgo(0.1) })
            .where(eq(runs.id, paused))
        )
      )
      const parkedRun = yield* run(openRun(space, hoursAgo(2)))
      const parkedAttempt = yield* run(agentStep(space, parkedRun))
      yield* run(agentQuestion(space, parkedRun, parkedAttempt))
      const urgent = yield* run(openRun(space, hoursAgo(0.5), { taskId: yield* run(task(1)) }))
      yield* run(orchestrate(space, urgent))

      yield* run(withStep(store => store.recordOverdueWork()))

      const recorded = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ runId: workUnits.runId })
            .from(workUnits)
            .where(and(eq(workUnits.workspaceId, space.id), isNotNull(workUnits.overdueSince)))
        )
      )

      expect(recorded).toEqual([])

      // Resumed, it counts itself: 1 queued, 36 served, a 20 min bound it has not waited past.
      yield* run(Effect.flatMap(KitmanDb, db => db.update(runs).set({ pausedAt: null }).where(eq(runs.id, paused))))

      expect(yield* run(queuedOf(paused))).toMatchObject([
        { position: 2, reason: expect.stringMatching(/^behind 1 Run of a more urgent Task/u) }
      ])
      expect((yield* run(runner(space).claim()))?.runId).toBe(urgent)
    })
  )

  it.live(
    'serves work of its priority queued earlier first until an older Run has aged to its level, and says when that is',
    () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const task = yield* run(taskBoard(space))
        yield* run(agesEvery(space, 2))

        const earlier = yield* run(openRun(space, hoursAgo(3), { taskId: yield* run(task(3)) }))
        yield* run(orchestrate(space, earlier, space.teamId, hoursAgo(3)))
        const older = yield* run(openRun(space, hoursAgo(7), { taskId: yield* run(task(3)) }))
        const queuedAt = hoursAgo(0)
        yield* run(orchestrate(space, older, space.teamId, queuedAt))

        const queued = yield* run(
          withStep(store =>
            Effect.map(store.waiting(older), waiting => waiting.filter(entry => entry.kind === 'queue'))
          )
        )

        // Both age, so 'older' catches up only at the most urgent level, where the older Run goes first, before
        // 'earlier' is overdue.
        expect(queued).toMatchObject([
          {
            position: 2,
            reason:
              'behind 1 Run queued earlier, moving up in 4 h as it waits; aging gives it a slot in 10 h, after the Run overdue before it',
            movesUpAt: toDate(queuedAt.getTime() + 4 * 3_600_000).toISOString(),
            slotByAgingAt: toDate(queuedAt.getTime() + 10 * 3_600_000).toISOString()
          }
        ])
        expect((yield* run(runner(space).claim()))?.runId).toBe(earlier)
      })
  )

  it.live("serves a new Run's program as work in progress once a Runner has claimed it", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const started = yield* run(openRun(space, hoursAgo(1)))

      yield* run(orchestrate(space, started))

      const store = yield* run(ProgramRunStore)

      const claimed = yield* run(
        store.claimOrchestration({ ...runner(space).claimant, idempotencyKey: createId(), sandboxBackends: ['host'] })
      )

      if (claimed === undefined) return yield* Effect.die('no orchestration on offer')
      yield* run(store.release(leaseOf(claimed), { reason: 'it exited with code 1' }))

      const older = yield* run(openRun(space, hoursAgo(5)))
      yield* run(orchestrate(space, older))

      expect((yield* run(runner(space).claim()))?.runId).toBe(started)
      expect((yield* run(runner(space).claim()))?.runId).toBe(older)
    })
  )

  it.live('serves a Release, its Child Runs and a Conductor holding the merge turn ahead of every Build', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const task = yield* run(taskBoard(space))
      const urgentTask = yield* run(task(1))

      const build = yield* run(openRun(space, hoursAgo(9), { taskId: urgentTask }))
      yield* run(agentStep(space, build))
      const newBuild = yield* run(openRun(space, hoursAgo(8), { taskId: urgentTask }))
      yield* run(orchestrate(space, newBuild))

      const waitingConductor = yield* run(
        openRun(space, hoursAgo(7), { input: { changeRequestId: 'change-request-2' } })
      )

      yield* run(orchestrate(space, waitingConductor))

      const release = yield* run(openRun(space, hoursAgo(0.5), { role: 'release' }))
      yield* run(orchestrate(space, release))
      const deploy = yield* run(openRun(space, hoursAgo(0.4), { parent: release }))
      yield* run(agentStep(space, deploy))

      const merging = yield* run(openRun(space, hoursAgo(0.2), { input: { changeRequestId: 'change-request-1' } }))
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(resourceClaims).values({
            workspaceId: space.id,
            resource: mergeTurnResource(space.repoBindingId, 'main'),
            runId: merging,
            claimedAt: toDate(wallClockMillis())
          })
        )
      )
      yield* run(agentStep(space, merging))

      const buildPlace = yield* run(
        withStep(store => Effect.map(store.waiting(build), waiting => waiting.filter(entry => entry.kind === 'queue')))
      )

      expect(buildPlace).toMatchObject([
        { rank: 'in_progress', position: 4, reason: 'behind 3 Runs shipping merged work' }
      ])

      const claims = []

      for (let claimed = 0; claimed < 6; claimed++) claims.push((yield* run(runner(space).claim()))?.runId)

      expect(claims).toEqual([release, deploy, merging, build, waitingConductor, newBuild])
    })
  )

  it.live('starts a drain Release without waiting for a merged Conductor to queue behind overdue Builds', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const now = toDate(wallClockMillis())
      const changeRequestId = `${space.id}-merged`

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db
            .insert(teamDeliverySettings)
            .values({ teamId: space.teamId, workspaceId: space.id, releaseTrigger: 'drain' })
          yield* db.insert(changeRequests).values({
            id: changeRequestId,
            workspaceId: space.id,
            teamId: space.teamId,
            repoBindingId: space.repoBindingId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: space.id,
            repositoryName: 'platform',
            providerRepositoryId: `${space.id}/platform`,
            url: `https://gitlab.com/${space.id}/platform/-/merge_requests/1`,
            externalId: '1',
            title: 'Merged',
            sourceBranch: 'feature',
            targetBranch: 'main',
            status: 'merged',
            mergeRevision: 'd'.repeat(40),
            mergedAt: now,
            lastObservedAt: now,
            createdByActorType: 'agent',
            createdByActorId: 'run:build',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(releaseDrainMerges).values({
            changeRequestId,
            repoBindingId: space.repoBindingId,
            dueAt: toDate(now.getTime() + 2 * 3_600_000),
            createdAt: now
          })
        })
      )

      const builds = [yield* run(stepping(space, hoursAgo(4))), yield* run(stepping(space, hoursAgo(3)))]

      // It let go of the merge turn once it had merged, so it holds none.
      const conductor = yield* run(openRun(space, hoursAgo(5), { loopId: 'conductor', input: { changeRequestId } }))
      yield* run(orchestrate(space, conductor))

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.forEach([...builds, conductor], (runId, index) =>
            db
              .update(workUnits)
              .set({ overdueSince: toDate(now.getTime() - (30 - index) * 60_000) })
              .where(eq(workUnits.runId, runId))
          )
        )
      )

      // One slot frees, and the Conductor ends if it gets it.
      const claimed = yield* run(runner(space).claim())

      expect([...builds, conductor]).toContain(claimed?.runId)

      if (claimed?.runId === conductor)
        yield* run(
          Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, conductor)))
        )

      const started = yield* run(releaseDrained(now).pipe(Effect.provide(NotificationsPgLive)))

      expect(started, 'Releases started before the ceiling').toBe(1)
    })
  )

  it.live('ships the work of a merged Conductor only while merges wait for a drain Release on its branch', () =>
    Effect.gen(function* () {
      for (const { status, targetBranch, waits, child, ships } of [
        { status: 'merged', targetBranch: 'main', waits: true, child: false, ships: true },
        { status: 'merged', targetBranch: 'main', waits: true, child: true, ships: true },
        { status: 'open', targetBranch: 'main', waits: true, child: false, ships: false },
        { status: 'merged', targetBranch: 'main', waits: false, child: false, ships: false },
        { status: 'merged', targetBranch: 'release/1.x', waits: true, child: false, ships: false }
      ] as const) {
        const space = yield* run(workspace)
        const now = toDate(wallClockMillis())
        const landing = `${space.id}-landing`
        const waiting = `${space.id}-waiting`

        const changeRequest = (id: string, state: 'open' | 'merged', branch: string) => ({
          id,
          workspaceId: space.id,
          teamId: space.teamId,
          repoBindingId: space.repoBindingId,
          provider: 'gitlab' as const,
          host: 'gitlab.com',
          owner: space.id,
          repositoryName: 'platform',
          providerRepositoryId: `${space.id}/platform`,
          url: `https://gitlab.com/${space.id}/platform/-/merge_requests/${id}`,
          externalId: id,
          title: id,
          sourceBranch: id,
          targetBranch: branch,
          status: state,
          ...(state === 'merged' ? { mergeRevision: digestSha256(id, 'hex').slice(0, 40), mergedAt: now } : undefined),
          lastObservedAt: now,
          createdByActorType: 'agent' as const,
          createdByActorId: 'run:build',
          createdAt: now,
          updatedAt: now
        })

        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db
              .insert(changeRequests)
              .values([changeRequest(landing, status, targetBranch), changeRequest(waiting, 'merged', 'main')])

            if (waits)
              yield* db.insert(releaseDrainMerges).values({
                changeRequestId: waiting,
                repoBindingId: space.repoBindingId,
                dueAt: toDate(now.getTime() + 2 * 3_600_000),
                createdAt: now
              })
          })
        )

        const build = yield* run(stepping(space, hoursAgo(4)))

        const conductor = yield* run(
          openRun(space, hoursAgo(1), { loopId: 'conductor', input: { changeRequestId: landing } })
        )

        const queued = child ? yield* run(openRun(space, hoursAgo(1), { parent: conductor })) : conductor

        yield* run(agentStep(space, queued))
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(workUnits)
              .set({ overdueSince: hoursAgo(1) })
              .where(eq(workUnits.runId, build))
          )
        )

        const claimed = yield* run(runner(space).claim())

        expect({ status, targetBranch, waits, child, claimed: claimed?.runId }).toEqual({
          status,
          targetBranch,
          waits,
          child,
          claimed: ships ? queued : build
        })
      }
    })
  )

  it.live(
    'releases a large Backlog as Runner slots allow, by priority, while a merged ChangeRequest finishes landing',
    () =>
      Effect.gen(function* () {
        const slotCount = 4
        const urgentCount = 4
        const db = yield* run(KitmanDb)
        const store = yield* run(ProgramRunStore)
        const space = yield* run(workspace)
        const now = toDate(wallClockMillis())
        const missionId = `${space.id}-mission`
        const changeRequestId = `${space.id}-change`
        const backlog = Array.from({ length: 24 }, (_, index) => `${space.id}-backlog-${index + 1}`)
        const urgent = backlog.slice(-urgentCount)

        yield* run(limitReplica(space, slotCount, slotCount))
        yield* run(
          db.insert(users).values({ id: 'user-1', name: 'User', email: 'user-1@example.com' }).onConflictDoNothing()
        )
        yield* run(
          db
            .insert(members)
            .values({ id: `${space.id}-member`, organizationId: space.id, userId: 'user-1', createdAt: now })
        )
        yield* run(seedTeam(db, { workspaceId: space.id, teamId: space.teamId, key: 'KIT' }))

        const pm = yield* run(openRun(space, hoursAgo(1)))

        yield* run(
          db.insert(missions).values({
            id: missionId,
            workspaceId: space.id,
            name: 'Large Backlog',
            status: 'active',
            pmRunId: pm
          })
        )

        for (const [index, taskId] of backlog.entries()) {
          yield* run(
            seedTask(db, {
              id: taskId,
              workspaceId: space.id,
              teamId: space.teamId,
              key: 'KIT',
              number: index + 1,
              title: `Task ${index + 1}`,
              state: 'Backlog'
            })
          )
          yield* run(
            db
              .update(tasks)
              .set({ missionId, priority: urgent.includes(taskId) ? 1 : 4 })
              .where(eq(tasks.id, taskId))
          )
        }

        yield* run(orchestrate(space, pm))

        const pmProgram = yield* run(
          store.claimOrchestration({ ...runner(space).claimant, idempotencyKey: createId(), sandboxBackends: ['host'] })
        )

        if (pmProgram === undefined) return yield* Effect.die('no orchestration on offer')

        const startBuild = (taskId: string) =>
          Effect.gen(function* () {
            const build = yield* openRun(space, hoursAgo(6), { taskId })

            yield* db.update(runs).set({ loopId: 'build' }).where(eq(runs.id, build))
            yield* orchestrate(space, build, space.teamId, hoursAgo(6))
          })

        /** Some of the PM's turns, each released Task starting its Build before the next one. */
        const pmTurns = Effect.gen(function* () {
          const taskIds: string[] = []

          for (let turn = 0; turn < 3; turn++) {
            const { released } = yield* store.releaseBacklog(leaseOf(pmProgram), { missionId })

            for (const { taskId } of released) yield* startBuild(taskId)
            taskIds.push(...released.map(({ taskId }) => taskId))
          }

          return taskIds
        })

        const first = yield* run(pmTurns)

        yield* run(
          Effect.gen(function* () {
            yield* db.insert(changeRequests).values({
              id: changeRequestId,
              workspaceId: space.id,
              teamId: space.teamId,
              repoBindingId: space.repoBindingId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: space.id,
              repositoryName: 'platform',
              providerRepositoryId: `${space.id}/platform`,
              url: `https://gitlab.com/${space.id}/platform/-/merge_requests/1`,
              externalId: '1',
              title: 'Landed',
              sourceBranch: 'feature/landed',
              targetBranch: 'main',
              status: 'merged',
              mergeRevision: 'd'.repeat(40),
              mergedAt: now,
              lastObservedAt: now,
              createdByActorType: 'agent',
              createdByActorId: 'run:build',
              createdAt: now,
              updatedAt: now
            })
            // A drain Release waits on this merge (KIT-1662), so the merged Conductor ships ahead of overdue Builds.
            yield* db.insert(releaseDrainMerges).values({
              changeRequestId,
              repoBindingId: space.repoBindingId,
              dueAt: toDate(now.getTime() + 2 * 3_600_000),
              createdAt: now
            })
          })
        )

        // It ran until it waited for the merge, and let the merge turn go.
        const conductor = yield* run(openRun(space, hoursAgo(1), { input: { changeRequestId } }))

        yield* run(db.update(runs).set({ loopId: 'conductor' }).where(eq(runs.id, conductor)))
        yield* run(orchestrate(space, conductor, space.teamId, hoursAgo(1)))
        yield* run(db.update(workUnits).set({ status: 'completed' }).where(eq(workUnits.runId, conductor)))
        yield* run(orchestrate(space, conductor))

        const nextSlot = yield* run(runner(space).claim())

        const finished = and(eq(runs.workspaceId, space.id), eq(runs.loopId, 'build'))

        yield* run(
          db
            .update(workUnits)
            .set({ status: 'completed', settledAt: now })
            .where(inArray(workUnits.runId, db.select({ id: runs.id }).from(runs).where(finished)))
        )
        yield* run(db.update(runs).set({ status: 'completed' }).where(finished))
        yield* run(
          db
            .update(tasks)
            .set({ stateId: seededStateId(space.teamId, 'Done'), stateCategory: 'completed' })
            .where(inArray(tasks.id, first))
        )

        const second = yield* run(pmTurns)

        const withinSlots = (released: readonly string[]) => released.length > 0 && released.length <= slotCount

        expect({
          firstWithinSlots: withinSlots(first),
          onlyUrgentFirst: first.every(taskId => urgent.includes(taskId)),
          nextSlot: nextSlot?.runId === conductor ? 'landing' : 'build',
          moreWithinSlotsOnceBuildsFinish: withinSlots(second)
        }).toEqual({
          firstWithinSlots: true,
          onlyUrgentFirst: true,
          nextSlot: 'landing',
          moreWithinSlotsOnceBuildsFinish: true
        })
      })
  )

  it.live("claims a Conductor ahead of Builds in progress while its ChangeRequest is in its forge's merge queue", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const db = yield* run(KitmanDb)
      const now = toDate(wallClockMillis())
      const changeRequestId = `${space.id}-change`

      yield* run(
        db.insert(changeRequests).values({
          id: changeRequestId,
          workspaceId: space.id,
          teamId: space.teamId,
          repoBindingId: space.repoBindingId,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: space.id,
          repositoryName: 'platform',
          providerRepositoryId: `${space.id}/platform`,
          url: `https://gitlab.com/${space.id}/platform/-/merge_requests/1`,
          externalId: '1',
          title: 'Queued',
          sourceBranch: 'feature/queued',
          targetBranch: 'main',
          status: 'open',
          lastObservedAt: now,
          createdByActorType: 'agent',
          createdByActorId: 'run:build',
          createdAt: now,
          updatedAt: now
        })
      )

      const build = yield* run(openRun(space, hoursAgo(5)))
      yield* run(agentStep(space, build))

      const conductor = yield* run(openRun(space, hoursAgo(1), { input: { changeRequestId } }))
      yield* run(db.update(runs).set({ loopId: 'conductor' }).where(eq(runs.id, conductor)))
      yield* run(orchestrate(space, conductor))

      const rank = run(
        withStep(store =>
          Effect.map(store.waiting(conductor), waiting =>
            waiting.flatMap(entry => (entry.kind === 'queue' ? [entry.rank] : []))
          )
        )
      )

      const inQueue = (queued: boolean) =>
        run(withStep(store => store.recordMergeQueued({ workspaceId: space.id, changeRequestId, queued })))

      expect(yield* rank).toEqual(['finishing'])
      yield* inQueue(true)
      expect(yield* rank).toEqual(['shipping'])
      yield* inQueue(false)
      expect(yield* rank).toEqual(['finishing'])
      yield* inQueue(true)

      expect((yield* run(runner(space).claim()))?.runId).toBe(conductor)
      expect((yield* run(runner(space).claim()))?.runId).toBe(build)
    })
  )

  describe("releasing a Mission's Backlog", () => {
    /** Missions of a Workspace with `slots` io slots, each with its own PM Run, whose program is leased. */
    const pmBoard = (slotCount: number) =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const store = yield* ProgramRunStore
        const space = yield* workspace
        let number = 0

        yield* limitReplica(space, slotCount, 1)
        yield* db
          .insert(users)
          .values({ id: 'user-1', name: 'User', email: 'user-1@example.com' })
          .onConflictDoNothing()
        yield* db.insert(members).values({
          id: `${space.id}-member`,
          organizationId: space.id,
          userId: 'user-1',
          createdAt: toDate(wallClockMillis())
        })
        yield* seedTeam(db, { workspaceId: space.id, teamId: space.teamId, key: 'KIT' })

        const mission = Effect.gen(function* () {
          const pm = yield* openRun(space, hoursAgo(1))
          const missionId = `${pm}-mission`

          yield* db
            .insert(missions)
            .values({ id: missionId, workspaceId: space.id, name: missionId, status: 'active', pmRunId: pm })
          yield* orchestrate(space, pm)

          const program = yield* store.claimOrchestration({
            ...runner(space).claimant,
            capacitySlot: pm,
            idempotencyKey: createId(),
            sandboxBackends: ['host']
          })

          if (program === undefined) return yield* Effect.die('no orchestration on offer')

          const backlogTask = (priority: number) =>
            Effect.gen(function* () {
              number += 1
              const id = `${space.id}-backlog-${number}`

              yield* seedTask(db, {
                id,
                workspaceId: space.id,
                teamId: space.teamId,
                key: 'KIT',
                number,
                title: id,
                state: 'Backlog'
              })
              yield* db.update(tasks).set({ missionId, priority }).where(eq(tasks.id, id))

              return id
            })

          const release = Effect.map(
            store.releaseBacklog(leaseOf(program), { missionId }),
            ({ released, againAt }) => ({ taskIds: released.map(({ taskId }) => taskId), waits: againAt !== undefined })
          )

          return { backlogTask, release }
        })

        return { space, db, mission }
      })

    it.live('counts what another PM released before its Builds start, and lets a more urgent Task past it', () =>
      Effect.gen(function* () {
        const { mission } = yield* run(pmBoard(2))
        const first = yield* run(mission)
        const second = yield* run(mission)
        const low = [yield* run(first.backlogTask(4)), yield* run(first.backlogTask(4))]
        yield* run(first.backlogTask(0))

        expect(yield* run(first.release)).toEqual({ taskIds: low, waits: true })

        yield* run(second.backlogTask(4))
        const urgent = yield* run(second.backlogTask(1))

        expect(yield* run(second.release)).toEqual({ taskIds: [urgent], waits: true })
        expect(yield* run(second.release)).toEqual({ taskIds: [], waits: true })
      })
    )

    it.live('releases another Task once the Run of one waits for no slot', () =>
      Effect.gen(function* () {
        const { space, db, mission } = yield* run(pmBoard(1))
        const { backlogTask, release } = yield* run(mission)
        const [one, two] = [yield* run(backlogTask(3)), yield* run(backlogTask(3))]

        expect(yield* run(release)).toEqual({ taskIds: [one], waits: true })

        const build = yield* run(openRun(space, hoursAgo(1), { taskId: one }))
        yield* run(orchestrate(space, build))
        expect(yield* run(release)).toEqual({ taskIds: [], waits: true })

        // Its program suspended, as on a Question or its forge's pipeline.
        yield* run(db.update(workUnits).set({ status: 'completed' }).where(eq(workUnits.runId, build)))
        expect(yield* run(release)).toEqual({ taskIds: [two], waits: false })
      })
    )

    it.live('releases one Task while no Runner is online, so its Run can say why it waits', () =>
      Effect.gen(function* () {
        const { space, db, mission } = yield* run(pmBoard(4))
        const { backlogTask, release } = yield* run(mission)
        const one = yield* run(backlogTask(3))
        yield* run(backlogTask(3))

        // Its replica holds the PM's lease still, but takes no more work.
        yield* run(
          db
            .update(runnerReplicas)
            .set({ drainState: 'draining' })
            .where(eq(runnerReplicas.id, `${space.id}-replica`))
        )

        expect(yield* run(release)).toEqual({ taskIds: [one], waits: true })
        expect(yield* run(release)).toEqual({ taskIds: [], waits: true })
      })
    )
  })

  it.live('shows a queued Run its place in the queue and what is ahead of it, and moves it up as work is claimed', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const task = yield* run(taskBoard(space))

      const normal = yield* run(openRun(space, hoursAgo(5), { taskId: yield* run(task(3)) }))
      const urgent = yield* run(openRun(space, hoursAgo(2), { taskId: yield* run(task(1)) }))
      const conductor = yield* run(openRun(space, hoursAgo(1), { input: { changeRequestId: 'change-request-1' } }))
      const going = yield* run(openRun(space, hoursAgo(0.5)))

      // A millisecond apart, so normal is overdue before urgent rather than tied with it.
      const queuedFrom = wallClockMillis() - 3

      for (const [index, runId] of [normal, urgent, conductor].entries())
        yield* run(orchestrate(space, runId, space.teamId, toDate(queuedFrom + index)))
      const step = yield* run(agentStep(space, going))

      const queued = (runId: string) =>
        run(
          withStep(store =>
            Effect.map(store.waiting(runId), waiting => waiting.filter(entry => entry.kind === 'queue'))
          )
        )

      expect(yield* queued(going)).toEqual([
        {
          kind: 'queue',
          name: step,
          workUnitId: step,
          rank: 'in_progress',
          position: 1,
          reason: 'next in line for a free Runner slot'
        }
      ])
      expect(yield* queued(normal)).toMatchObject([
        {
          kind: 'queue',
          name: 'program',
          rank: 'new',
          position: 4,
          reason:
            'behind 1 Run already in progress, 1 Run finishing a ChangeRequest, 1 Run of a more urgent Task; in 5 h its bound takes it ahead of Runs in progress not past theirs; aging gives it the next free slot in 5 h'
        }
      ])
      expect(yield* queued(conductor)).toMatchObject([{ rank: 'finishing', position: 2 }])

      yield* run(runner(space).claim())

      expect(yield* queued(going)).toEqual([])
      expect(yield* queued(normal)).toMatchObject([
        {
          position: 3,
          reason:
            'behind 1 Run finishing a ChangeRequest, 1 Run of a more urgent Task; aging gives it the next free slot in 5 h'
        }
      ])
    })
  )

  /** A Run, the Child Run its parent called as Step `name` when `call` is given. */
  const calledRun = (space: Workspace, createdAt: Date, call?: { readonly parent: string; readonly name: string }) =>
    run(
      Effect.gen(function* () {
        const runId = yield* openRun(space, createdAt, call === undefined ? {} : { parent: call.parent })

        if (call === undefined) return runId

        const db = yield* KitmanDb
        const name = `call/${call.name}`

        yield* db.update(runs).set({ parentDeferredName: name }).where(eq(runs.id, runId))
        yield* db
          .insert(runJournalActivities)
          .values({ runId: call.parent, name, attempt: 1, exitJson: journalSuccess(null) })

        return runId
      })
    )

  /** The same, whose program ran and suspended, waiting on what it launched. */
  const suspendedRun = (space: Workspace, createdAt: Date, call?: { readonly parent: string; readonly name: string }) =>
    Effect.gen(function* () {
      const runId = yield* calledRun(space, createdAt, call)
      yield* run(orchestrate(space, runId))
      yield* run(program(space, () => Effect.void))

      return runId
    })

  /** Has `holder` take the one slot of the Workspace's Runner. */
  const fillSlot = (space: Workspace, holder: string) =>
    Effect.gen(function* () {
      const held = yield* run(agentStep(space, holder))
      const claimed = yield* run(runner(space).claim())

      if (claimed?.kind !== 'agent_step' || claimed.id !== held)
        return yield* Effect.die('Expected the Runner to fill its one slot with the holder')
    })

  const placeOf = (runId: string) =>
    Effect.gen(function* () {
      const [place] = yield* run(queuedOf(runId))

      return place ?? (yield* Effect.die('Expected the Run to wait in the queue'))
    })

  /**
   * A Build whose child Review waits for the one slot of a Runner another Run holds, with the Review's place. A `begun`
   * Review's program ran and waits for its first agent Step.
   */
  const buildWithQueuedReview = ({ begun = false, planned = false, moving = false } = {}) =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(limitReplica(space, 1))

      const plan = planned ? yield* suspendedRun(space, hoursAgo(6)) : undefined

      const build = yield* suspendedRun(
        space,
        hoursAgo(5),
        plan === undefined ? undefined : { parent: plan, name: 'build' }
      )

      const call = { parent: build, name: 'review' }
      const review = begun ? yield* suspendedRun(space, hoursAgo(1), call) : undefined

      const holder = yield* moving
        ? suspendedRun(space, hoursAgo(4), { parent: build, name: 'judge' })
        : calledRun(space, hoursAgo(4))

      yield* fillSlot(space, holder)

      const queued = review ?? (yield* calledRun(space, hoursAgo(1), call))

      if (begun) yield* run(agentStep(space, queued))
      else yield* run(orchestrate(space, queued))

      return { space, plan, build, review: queued, place: yield* placeOf(queued) }
    })

  const listedIn = (space: Workspace, states: readonly RunDisplayState[]) =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb

        const { items } = yield* listRuns(
          db,
          yield* ProgramRunStore,
          { workspaceId: space.id, states },
          toDate(wallClockMillis())
        )

        return new Map(items.map(item => [item.run.id, item]))
      })
    )

  it.live("shows a Build whose child Review waits for a full Runner's slot as queued, with the Review's place", () =>
    Effect.gen(function* () {
      const { build, review, place } = yield* buildWithQueuedReview()

      const displays = yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          const rows = yield* db
            .select()
            .from(runs)
            .where(inArray(runs.id, [build, review]))

          const shown = rows.map(runFromRow)
          const displayOf = yield* runDisplays(db, yield* ProgramRunStore, shown, toDate(wallClockMillis()))

          return new Map(shown.map(shownRun => [shownRun.id, displayOf(shownRun)]))
        })
      )

      const placed = queueWords(place)

      expect(displays.get(review)).toMatchObject({ state: 'queued', summary: expect.stringContaining(placed) })
      expect(displays.get(build)).toMatchObject({ state: 'queued', summary: expect.stringContaining(placed) })
    })
  )

  it.live.each([
    ['has not begun', false],
    ['waits for its first agent Step', true]
  ] as const)(
    "lists a Build whose child Review %s behind a full Runner's slots as queued, its Review too, not as running",
    ([, begun]) =>
      Effect.gen(function* () {
        const { space, build, place } = yield* buildWithQueuedReview({ begun })

        expect((yield* listedIn(space, ['queued'])).get(build)).toMatchObject({
          display: { state: 'queued', summary: expect.stringContaining(queueWords(place)) },
          steps: ['queued'],
          miniGraph: ['queued']
        })
        expect([...(yield* listedIn(space, ['running'])).keys()]).not.toContain(build)
      })
  )

  it.live('lists a Plan whose Build waits on a queued Review as queued, with the Review’s place', () =>
    Effect.gen(function* () {
      const { space, plan = '', place } = yield* buildWithQueuedReview({ begun: true, planned: true })

      expect((yield* listedIn(space, ['queued'])).get(plan)).toMatchObject({
        display: { state: 'queued', summary: expect.stringContaining(queueWords(place)) },
        steps: ['queued']
      })
      expect([...(yield* listedIn(space, ['running'])).keys()]).not.toContain(plan)
    })
  )

  it.live('lists a Build with a queued Review as running while another Child Run works, still with the place', () =>
    Effect.gen(function* () {
      const { space, build, place } = yield* buildWithQueuedReview({ begun: true, moving: true })
      const listed = (yield* listedIn(space, ['running'])).get(build)

      expect(listed).toMatchObject({
        display: { state: 'running', summary: expect.stringContaining(queueWords(place)) }
      })
      expect(listed?.steps.toSorted()).toEqual(['queued', 'running'])
      expect([...(yield* listedIn(space, ['queued'])).keys()]).not.toContain(build)
    })
  )

  it.live(
    "places a Run among the work its Runner also claims, of other Teams too, leaving out other people's dev versions",
    () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const elsewhere = yield* run(otherTeam(space))
        const someoneElses = yield* run(devVersion(space, 'user-2'))
        const mine = yield* run(devVersion(space, 'user-1'))

        const otherTeams = yield* run(openRun(space, hoursAgo(6), { teamId: elsewhere }))
        yield* run(orchestrate(space, otherTeams, elsewhere))
        const theirDev = yield* run(openRun(space, hoursAgo(5), { kitVersionId: someoneElses }))
        yield* run(orchestrate(space, theirDev))
        const older = yield* run(openRun(space, hoursAgo(4)))
        yield* run(orchestrate(space, older))
        const myDev = yield* run(openRun(space, hoursAgo(3), { kitVersionId: mine }))
        yield* run(orchestrate(space, myDev))
        const placed = yield* run(openRun(space, hoursAgo(1)))
        yield* run(orchestrate(space, placed))

        const queued = (runId: string) =>
          run(
            withStep(store =>
              Effect.map(store.waiting(runId), waiting => waiting.filter(entry => entry.kind === 'queue'))
            )
          )

        expect(yield* queued(placed)).toMatchObject([
          {
            position: 3,
            reason: expect.stringMatching(
              /^behind 2 Runs queued earlier; aging gives it a slot in (5 h|4 h 5\d min), after the 2 Runs overdue before it$/u
            )
          }
        ])
        expect(yield* queued(myDev)).toMatchObject([
          {
            position: 2,
            reason: expect.stringMatching(
              /^behind 1 Run queued earlier; aging gives it a slot in (5 h|4 h 5\d min), after the Run overdue before it$/u
            )
          }
        ])
        expect(yield* queued(otherTeams)).toMatchObject([{ position: 1 }])
      })
  )

  it.live(
    "leaves a private Team's work out of the place a reader outside it sees, and says its Runner may claim it",
    () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const privateTeam = yield* run(otherTeam(space))
        const reader = `${space.id}-reader`

        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam))
            yield* db.insert(users).values({ id: reader, name: 'Reader', email: `${reader}@example.com` })
            yield* db.insert(members).values({
              id: `${reader}-member`,
              organizationId: space.id,
              userId: reader,
              createdAt: toDate(wallClockMillis())
            })
          })
        )

        const privateRun = yield* run(openRun(space, hoursAgo(2), { teamId: privateTeam }))
        yield* run(orchestrate(space, privateRun, privateTeam))
        const placed = yield* run(openRun(space, hoursAgo(1)))
        yield* run(orchestrate(space, placed))

        expect(yield* run(queuedOf(placed).pipe(Effect.provideService(TeamReader, { person: reader })))).toMatchObject([
          {
            position: 1,
            reason: 'next in line for a free Runner slot; Runner "One-slot runner" may first claim work you cannot see'
          }
        ])
        expect(yield* run(queuedOf(placed))).toMatchObject([
          {
            position: 2,
            reason: expect.stringMatching(
              /^behind 1 Run queued earlier; aging gives it a slot in (5 h|4 h 5\d min), after the Run overdue before it$/u
            )
          }
        ])
      })
  )

  it.live(
    'leaves a Run on a private Mission out of the place a reader outside it sees, and says its Runner may claim it',
    () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const reader = `${space.id}-reader`
        const mission = `${space.id}-mission`

        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db.insert(users).values({ id: reader, name: 'Reader', email: `${reader}@example.com` })
            yield* db.insert(members).values({
              id: `${reader}-member`,
              organizationId: space.id,
              userId: reader,
              createdAt: toDate(wallClockMillis())
            })
            yield* db
              .insert(missions)
              .values({ id: mission, workspaceId: space.id, name: mission, status: 'active', visibility: 'private' })
          })
        )

        const missionRun = yield* run(openRun(space, hoursAgo(2)))
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runs)
              .set({ contextJson: sql`jsonb_build_object('mission', jsonb_build_object('id', ${mission}::text))` })
              .where(eq(runs.id, missionRun))
          )
        )
        yield* run(orchestrate(space, missionRun))
        const placed = yield* run(openRun(space, hoursAgo(1)))
        yield* run(orchestrate(space, placed))

        expect(yield* run(queuedOf(placed).pipe(Effect.provideService(TeamReader, { person: reader })))).toMatchObject([
          {
            position: 1,
            reason: 'next in line for a free Runner slot; Runner "One-slot runner" may first claim work you cannot see'
          }
        ])
        expect(yield* run(queuedOf(placed))).toMatchObject([
          {
            position: 2,
            reason: expect.stringMatching(
              /^behind 1 Run queued earlier; aging gives it a slot in (5 h|4 h 5\d min), after the Run overdue before it$/u
            )
          }
        ])
      })
  )

  it.live('says its Runner may claim a queued Run in a private Mission that is completed', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const reader = `${space.id}-reader`
      const mission = `${space.id}-mission`

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db.insert(users).values({ id: reader, name: 'Reader', email: `${reader}@example.com` })
          yield* db.insert(members).values({
            id: `${reader}-member`,
            organizationId: space.id,
            userId: reader,
            createdAt: toDate(wallClockMillis())
          })
          yield* db
            .insert(missions)
            .values({ id: mission, workspaceId: space.id, name: mission, status: 'completed', visibility: 'private' })
        })
      )

      const missionRun = yield* run(openRun(space, hoursAgo(2)))
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(runs)
            .set({ contextJson: sql`jsonb_build_object('mission', jsonb_build_object('id', ${mission}::text))` })
            .where(eq(runs.id, missionRun))
        )
      )
      yield* run(orchestrate(space, missionRun))
      const placed = yield* run(openRun(space, hoursAgo(1)))
      yield* run(orchestrate(space, placed))

      expect(yield* run(queuedOf(placed).pipe(Effect.provideService(TeamReader, { person: reader })))).toMatchObject([
        {
          position: 1,
          reason: 'next in line for a free Runner slot; Runner "One-slot runner" may first claim work you cannot see'
        }
      ])
    })
  )

  it.live(
    "says an attached Runner may claim a private Team's work its owner reads, whether or not that Team has work queued",
    () =>
      Effect.gen(function* () {
        const home = yield* run(workspace)
        const away = yield* run(workspace)
        const privateTeam = yield* run(otherTeam(away))
        const reader = `${away.id}-reader`

        const awayRun = yield* run(verifying(away, hoursAgo(3)))

        yield* run(sharePersonalRunner(home, away))
        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const now = toDate(wallClockMillis())

            yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam))
            yield* db.insert(teamMembers).values({ id: `${privateTeam}-owner`, teamId: privateTeam, userId: 'user-1' })
            yield* db.insert(users).values({ id: reader, name: 'Reader', email: `${reader}@example.com` })

            for (const space of [home, away])
              yield* db
                .insert(members)
                .values({ id: `${space.id}-${reader}`, organizationId: space.id, userId: reader, createdAt: now })
          })
        )

        const asReader = queuedOf(awayRun).pipe(Effect.provideService(TeamReader, { person: reader }))

        const caveat = {
          position: 1,
          reason: 'next in line for a free Runner slot; Runner "One-slot runner" may first claim work you cannot see'
        }

        expect(yield* run(asReader)).toMatchObject([caveat])

        const privateRun = yield* run(openRun(away, hoursAgo(4), { teamId: privateTeam }))
        yield* run(orchestrate(away, privateRun, privateTeam))

        expect(yield* run(asReader)).toMatchObject([caveat])
      })
  )

  it.live(
    'places a Verification in the one queue of a personal Runner that serves two Workspaces, and claims first the one queued first',
    () =>
      Effect.gen(function* () {
        const home = yield* run(workspace)
        const away = yield* run(workspace)
        const startedAt = hoursAgo(3)

        const awayRun = yield* run(verifying(away, startedAt))
        const homeRun = yield* run(verifying(home, startedAt))
        const busy = yield* run(openRun(home, hoursAgo(4)))
        const busyStep = yield* run(agentStep(home, busy))

        yield* run(sharePersonalRunner(home, away))
        yield* run(limitReplica(home, 1))

        const { claim } = personalRunner(home, away)

        expect(yield* run(claim)).toBe(busyStep)

        const [awayVerification] = yield* run(queuedOf(awayRun))
        const [homeVerification] = yield* run(queuedOf(homeRun))

        // One Runner serves both Workspaces, so both Verifications are in its one queue, the one queued first ahead.
        expect(awayVerification).toMatchObject({ position: 1, reason: expect.stringMatching(/^next in line/u) })
        expect(homeVerification).toMatchObject({
          position: 2,
          reason: expect.stringMatching(/^behind 1 Run queued earlier/u)
        })

        yield* run(complete(busyStep))

        expect(yield* run(claim)).toBe(awayVerification?.workUnitId)
        expect(yield* run(queuedOf(homeRun))).toMatchObject([
          { position: 1, reason: expect.stringMatching(/^next in line/u) }
        ])

        yield* run(complete(awayVerification?.workUnitId ?? ''))

        expect(yield* run(claim)).toBe(homeVerification?.workUnitId)
      })
  )

  it.live(
    "keeps another Workspace's work out of the place a reader sees there, and says its Runner may claim work they cannot see",
    () =>
      Effect.gen(function* () {
        const home = yield* run(workspace)
        const away = yield* run(workspace)
        const startedAt = hoursAgo(3)

        yield* run(verifying(away, startedAt))
        const homeRun = yield* run(verifying(home, startedAt))

        yield* run(sharePersonalRunner(home, away))

        const homeMember = `${home.id}-reader`

        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db.insert(users).values({ id: homeMember, name: 'Reader', email: `${homeMember}@example.com` })
            yield* db.insert(members).values({
              id: `${homeMember}-member`,
              organizationId: home.id,
              userId: homeMember,
              createdAt: toDate(wallClockMillis())
            })
          })
        )

        expect(
          yield* run(queuedOf(homeRun).pipe(Effect.provideService(TeamReader, { person: homeMember })))
        ).toMatchObject([
          {
            position: 1,
            reason: 'next in line for a free Runner slot; Runner "One-slot runner" may first claim work you cannot see'
          }
        ])
        // Its owner, a member of both, sees the one queue.
        expect(
          yield* run(queuedOf(homeRun).pipe(Effect.provideService(TeamReader, { person: 'user-1' })))
        ).toMatchObject([
          {
            position: 2,
            reason: expect.stringMatching(
              /^behind 1 Run queued earlier; aging gives it a slot in (5 h|4 h 5\d min), after the Run overdue before it$/u
            )
          }
        ])
      })
  )

  it.live("leaves another Workspace's work out of a Run's place while the one Runner they share takes no work", () =>
    Effect.gen(function* () {
      const home = yield* run(workspace)
      const away = yield* run(workspace)

      const homeRun = yield* run(verifying(home, hoursAgo(4)))
      const awayRun = yield* run(verifying(away, hoursAgo(3)))

      yield* run(sharePersonalRunner(home, away, { awayRunner: 'active' }))

      expect(yield* run(queuedOf(awayRun))).toMatchObject([{ position: 2 }])

      yield* updateReplica(home, { drainState: 'draining' })

      expect(yield* run(queuedOf(awayRun))).toMatchObject([
        { position: 1, reason: 'next in line for a free Runner slot' }
      ])
      expect(yield* run(queuedOf(homeRun))).toMatchObject([{ position: 1 }])
    })
  )

  it.live("says a queued Work Unit no online Runner can run, naming the Runner's kitman, instead of its place", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(runsKitman(space, '0.10.93'))
      const measuring = yield* run(verifying(space, hoursAgo(1), { measure: true }))

      expect(yield* run(queuedOf(measuring))).toMatchObject([
        { unrunnable: 'Runner "One-slot runner" runs kitman 0.10.93, which does not run measures' }
      ])

      yield* run(secondRunner(space, { measure: true }))

      expect((yield* run(queuedOf(measuring)))[0]).not.toHaveProperty('unrunnable')
    })
  )

  it.live('says a queued agent Step no online Runner can launch, naming the Harnesses it may run on', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const runId = yield* run(openRun(space, hoursAgo(1)))
      yield* run(agentStep(space, runId, { harness: 'codex' }))

      expect(yield* run(queuedOf(runId))).toMatchObject([
        { unrunnable: 'Runner "One-slot runner" has none of its Harnesses (codex)' }
      ])

      yield* run(secondRunner(space, { harnesses: ['codex'] }))

      expect((yield* run(queuedOf(runId)))[0]).not.toHaveProperty('unrunnable')
    })
  )

  describe('for a Runner whose agents run in vm on its owner’s subscription', () => {
    const owner = 'user-1'

    /** The Workspace's Runner as `owner`'s, signed in to Claude Code in `vm` by `ways`, and the claims it makes. */
    const ownRunner = (
      space: Workspace,
      ways: readonly HarnessWayIn[],
      { recorded = true, sandbox = 'vm' }: { readonly recorded?: boolean; readonly sandbox?: 'vm' | 'srt' } = {}
    ) =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const runnerId = `${space.id}-runner`
        const runSandboxes = { agents: { vm: ['claude'], current: ['claude'] }, checks: [] }

        yield* belongsTo(space, owner)
        yield* reports(space, { harnesses: ['claude'], harnessWaysInVm: { claude: ways }, runSandboxes })
        yield* db
          .update(runners)
          .set({
            settingsJson: { sandbox },
            appliedSettingsJson: {
              sandbox,
              dockerImage: null,
              checkHosts: [],
              checkDockerImage: null,
              checkRegistryImage: null,
              fullAccessAllowed: false
            }
          })
          .where(eq(runners.id, runnerId))

        if (recorded)
          yield* db
            .insert(runnerLogins)
            .values({ runnerId, harness: 'claude', kind: 'setup_token', acceptedAt: hoursAgo(1) })

        return runner(space, {
          harnesses: ['claude'],
          personalOwnerUserId: owner,
          runSandboxes,
          vmLogins: {
            waysIn: { claude: ways },
            ownerUserId: owner,
            recorded: recorded ? ['claude'] : [],
            ...(sandbox === 'vm' ? undefined : { onlyForVmRuns: true })
          }
        })
      })

    const claudeStep = (
      space: Workspace,
      requestedByUserId: string | null,
      options: Parameters<typeof agentStep>[2] = {},
      runSandbox?: RunSandbox
    ) =>
      Effect.gen(function* () {
        const runId = yield* openRun(space, hoursAgo(1), {
          requestedByUserId,
          ...(runSandbox === undefined ? undefined : { runSandbox })
        })

        const id = yield* agentStep(space, runId, { harness: 'claude', ...options })

        return { runId, id }
      })

    const launchOf = (stepAttemptId: string) =>
      Effect.gen(function* () {
        const [row] = yield* (yield* KitmanDb)
          .select({ launch: stepAttempts.launchJson })
          .from(stepAttempts)
          .where(eq(stepAttempts.id, stepAttemptId))

        return row?.launch
      })

    const wayInOf = (stepAttemptId: string) => Effect.map(launchOf(stepAttemptId), launch => launch?.wayIn)

    const onlySubscription =
      'Runner "One-slot runner" signs in to claude in vm only with a subscription, which serves only Runs its owner requested'

    it.live('keeps both Codex windows on the Runner when an older reading arrives last', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { claim, stepClaimant } = runner(space, { harnesses: ['codex'] })
        const id = yield* run(agentStep(space, yield* run(openRun(space, hoursAgo(1))), { harness: 'codex' }))
        const store = yield* run(ProgramRunStore)

        const windows = [
          { windowMinutes: 300, usedPercent: 95, resetsAt: hoursAgo(-1).toISOString() },
          { windowMinutes: 10080, usedPercent: 42, resetsAt: hoursAgo(-2).toISOString() }
        ]

        for (const age of [0, 1]) {
          expect(yield* run(claim())).toMatchObject({ id })
          yield* run(
            store.releaseAgentStep(yield* run(stepLease(id)), undefined, undefined, undefined, {
              readAt: hoursAgo(age).toISOString(),
              windows: windows.map(window => ({ ...window, usedPercent: window.usedPercent - age }))
            })
          )
        }

        expect(yield* run(store.harnessUsage(stepClaimant.runnerId))).toMatchObject(
          windows.map(window => ({ ...window, harness: 'codex' }))
        )
        expect(yield* run(store.usageLeft(stepClaimant, id))).toBe(false)
      })
    )

    it.live('counts usage and holds only against the login the claim would use', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { claim, stepClaimant } = yield* run(ownRunner(space, ['api_key', 'subscription']))
        const mine = yield* run(claudeStep(space, owner))
        const store = yield* run(ProgramRunStore)
        const left = (id: string, now?: Date) => run(store.usageLeft(stepClaimant, id, now))
        expect(yield* left(mine.id)).toBe(true)
        expect(yield* run(claim())).toMatchObject({ id: mine.id })

        const reset = hoursAgo(-1)

        const windows = [
          { windowMinutes: 300, usedPercent: 95, resetsAt: reset.toISOString() },
          { windowMinutes: 10080, usedPercent: 42, resetsAt: hoursAgo(-2).toISOString() }
        ]

        yield* run(
          store.releaseAgentStep(yield* run(stepLease(mine.id)), undefined, undefined, undefined, {
            readAt: hoursAgo(0).toISOString(),
            windows
          })
        )
        expect(yield* run(store.harnessUsage(stepClaimant.runnerId))).toMatchObject(
          windows.map(window => ({ ...window, wayIn: 'subscription', harness: 'claude' }))
        )
        const theirs = yield* run(claudeStep(space, 'user-2'))
        expect(yield* left(mine.id)).toBe(false)
        expect(yield* left(theirs.id)).toBe(true)
        expect(yield* left(mine.id, reset)).toBe(true)
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(runnerHarnessHolds).values({
              runnerId: stepClaimant.runnerId,
              workspaceId: space.id,
              harness: 'claude',
              model: '',
              wayIn: 'subscription',
              reason: 'out_of_quota',
              until: toDate(reset.getTime() + 60000)
            })
          )
        )
        expect(yield* left(mine.id, reset)).toBe(false)
        expect(yield* left(theirs.id)).toBe(true)
        expect(yield* run(claim())).toMatchObject({ id: theirs.id })
        expect(yield* run(wayInOf(theirs.id))).toBe('api_key')
      })
    )

    it.live('offers it no Run of a teammate, and says why the Run waits', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { claim } = yield* run(ownRunner(space, ['subscription']))
        const { runId } = yield* run(claudeStep(space, 'user-2'))

        expect(yield* run(claim())).toBeUndefined()
        expect(yield* run(queuedOf(runId))).toMatchObject([{ unrunnable: onlySubscription }])
      })
    )

    it.live('offers it its owner’s own Run, and records that it used the subscription', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { claim } = yield* run(ownRunner(space, ['subscription']))
        const { runId, id } = yield* run(claudeStep(space, owner))

        expect((yield* run(queuedOf(runId)))[0]).not.toHaveProperty('unrunnable')
        expect(yield* run(claim())).toMatchObject({ id })
        expect(yield* run(wayInOf(id))).toBe('subscription')
      })
    )

    it.live('offers it a teammate’s Run started outside vm, where the subscription signs nothing in', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { claim } = yield* run(ownRunner(space, ['subscription']))
        const { runId, id } = yield* run(claudeStep(space, 'user-2', {}, 'current'))

        expect((yield* run(queuedOf(runId)))[0]).not.toHaveProperty('unrunnable')
        expect(yield* run(claim())).toMatchObject({ id })
        expect(yield* run(wayInOf(id))).toBeUndefined()
      })
    )

    it.live('holds only Runs started in vm to the subscription where its settings run agents elsewhere', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { claim } = yield* run(ownRunner(space, ['subscription'], { sandbox: 'srt' }))
        const started = yield* run(claudeStep(space, 'user-2', {}, 'vm'))

        expect(yield* run(claim())).toBeUndefined()
        expect(yield* run(queuedOf(started.runId))).toMatchObject([{ unrunnable: onlySubscription }])

        const elsewhere = yield* run(claudeStep(space, 'user-2'))
        expect(yield* run(claim())).toMatchObject({ id: elsewhere.id })
        expect(yield* run(wayInOf(elsewhere.id))).toBeUndefined()
        yield* run(complete(elsewhere.id))

        const own = yield* run(claudeStep(space, owner, {}, 'vm'))
        expect(yield* run(claim())).toMatchObject({ id: own.id })
        expect(yield* run(wayInOf(own.id))).toBe('subscription')
      })
    )

    it.live('refuses the subscription to a Run without a requester', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { claim } = yield* run(ownRunner(space, ['subscription']))
        const { runId } = yield* run(claudeStep(space, null))

        expect(yield* run(claim())).toBeUndefined()
        expect(yield* run(queuedOf(runId))).toMatchObject([{ unrunnable: onlySubscription }])
      })
    )

    it.live('uses the subscription for its owner’s own Run and the key for every other, where it has both', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { claim } = yield* run(ownRunner(space, ['api_key', 'subscription']))

        for (const [requester, wayIn] of [
          [owner, 'subscription'],
          ['user-2', 'api_key'],
          [null, 'api_key']
        ] as const) {
          const { id } = yield* run(claudeStep(space, requester))
          expect(yield* run(claim())).toMatchObject({ id })
          expect(yield* run(wayInOf(id))).toBe(wayIn)
          yield* run(complete(id))
        }
      })
    )

    it.live('refuses the subscription to everyone once Kitman has no record of the login', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { claim } = yield* run(ownRunner(space, ['subscription'], { recorded: false }))
        const { runId } = yield* run(claudeStep(space, owner))

        expect(yield* run(claim())).toBeUndefined()
        expect(yield* run(queuedOf(runId))).toMatchObject([{ unrunnable: onlySubscription }])
      })
    )

    it.live('offers it a teammate’s Step that brings its own key, and none with only other Secrets', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { claim } = yield* run(ownRunner(space, ['subscription']))
        const keyed = yield* run(claudeStep(space, 'user-2', { secrets: ['ANTHROPIC_API_KEY'] }))

        expect(yield* run(claim())).toMatchObject({ id: keyed.id })
        expect(yield* run(wayInOf(keyed.id))).toBe('api_key')
        yield* run(complete(keyed.id))

        yield* run(claudeStep(space, 'user-2', { secrets: ['OTHER_TOKEN'] }))
        expect(yield* run(claim())).toBeUndefined()
      })
    )

    it.live('gives a parked Step back only while it may still sign in, and records how it does then', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(ownRunner(space, ['api_key', 'subscription']))
        const { id } = yield* run(claudeStep(space, 'user-2'))

        const signedInBy = (...ways: readonly HarnessWayIn[]) =>
          runner(space, {
            harnesses: ['claude'],
            personalOwnerUserId: owner,
            vmLogins: { waysIn: { claude: ways }, ownerUserId: owner, recorded: ['claude'] }
          })

        const park = Effect.flatMap(KitmanDb, db =>
          db.update(workUnits).set({ leaseId: null, leaseExpiresAt: null }).where(eq(workUnits.id, id))
        )

        expect(yield* run(signedInBy('api_key').claim())).toMatchObject({ id })
        yield* run(park)
        expect(yield* run(signedInBy('subscription').claim())).toBeUndefined()

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(stepAttempts)
              .set({ launchJson: sql`${stepAttempts.launchJson} || '{"wayIn":"subscription"}'::jsonb` })
              .where(eq(stepAttempts.id, id))
          )
        )
        expect(yield* run(signedInBy('api_key', 'subscription').claim())).toMatchObject({ id })
        expect(yield* run(wayInOf(id))).toBe('api_key')
      })
    )

    it.live('launches a teammate’s Step on its next choice', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(ownRunner(space, ['subscription']))
        yield* run(reports(space, { harnesses: ['claude', 'pi'] }))

        const { claim } = runner(space, {
          harnesses: ['claude', 'pi'],
          personalOwnerUserId: owner,
          vmLogins: { waysIn: { claude: ['subscription'] }, ownerUserId: owner, recorded: ['claude'] }
        })

        const { id } = yield* run(claudeStep(space, 'user-2', { choices: [{ harness: 'claude' }, { harness: 'pi' }] }))

        expect(yield* run(claim())).toMatchObject({ id })
        expect(yield* run(launchOf(id))).toMatchObject({
          harness: 'pi',
          skipped: [{ harness: 'claude', reason: 'not_on_runner' }]
        })
        expect(yield* run(wayInOf(id))).toBeUndefined()
      })
    )
  })

  describe('while a level blocks subscription logins', () => {
    const owner = 'user-1'

    const blockedAt = (space: Workspace, scope: { readonly teamId?: string; readonly runId?: string } = {}) =>
      Effect.flatMap(KitmanDb, db =>
        db.insert(policyBlocks).values({
          id: createId(),
          workspaceId: space.id,
          ...scope,
          policy: 'subscriptions',
          blockedByActorType: 'human',
          blockedByActorId: owner,
          blockedAt: hoursAgo(1)
        })
      )

    /** The Workspace's Runner as `owner`'s, its agents on the host and Claude Code signed in with a key there or not. */
    const onHost = (space: Workspace, harnessKeys?: HarnessProviders) =>
      Effect.gen(function* () {
        const keys = harnessKeys === undefined ? undefined : { harnessKeys }

        yield* belongsTo(space, owner)
        yield* reports(space, { harnesses: ['claude'], ...keys })

        return runner(space, { harnesses: ['claude'], personalOwnerUserId: owner, ...keys })
      })

    /** The same in `vm`, by `ways`. */
    const inVm = (space: Workspace, ways: readonly HarnessWayIn[]) =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const runnerId = `${space.id}-runner`

        yield* belongsTo(space, owner)
        yield* reports(space, { harnesses: ['claude'], harnessWaysInVm: { claude: ways } })
        yield* db
          .update(runners)
          .set({
            settingsJson: { sandbox: 'vm' },
            appliedSettingsJson: {
              sandbox: 'vm',
              dockerImage: null,
              checkHosts: [],
              checkDockerImage: null,
              checkRegistryImage: null,
              fullAccessAllowed: false
            }
          })
          .where(eq(runners.id, runnerId))
        yield* db
          .insert(runnerLogins)
          .values({ runnerId, harness: 'claude', kind: 'setup_token', acceptedAt: hoursAgo(1) })

        return runner(space, {
          harnesses: ['claude'],
          personalOwnerUserId: owner,
          vmLogins: { waysIn: { claude: ways }, ownerUserId: owner, recorded: ['claude'] }
        })
      })

    const claudeStep = (
      space: Workspace,
      options: Parameters<typeof agentStep>[2] = {},
      runOptions: Parameters<typeof openRun>[2] = {}
    ) =>
      Effect.gen(function* () {
        const runId = yield* openRun(space, hoursAgo(1), { requestedByUserId: owner, ...runOptions })
        const id = yield* agentStep(space, runId, { harness: 'claude', ...options })

        return { runId, id }
      })

    const launchOf = (stepAttemptId: string) => Effect.map(attemptRow(stepAttemptId), row => row?.launchJson)

    const noKey = (level: string) =>
      `Runner "One-slot runner" has no API key for claude while ${level} blocks subscription logins (policy "subscriptions")`

    it.live(
      'offers a Step to no Runner with only a subscription, and names the policy and its level as the reason',
      () =>
        Effect.gen(function* () {
          for (const signedIn of [onHost, (space: Workspace) => inVm(space, ['subscription'])]) {
            const space = yield* run(workspace)
            const { claim } = yield* run(signedIn(space))
            const { runId, id } = yield* run(claudeStep(space))
            yield* run(blockedAt(space))

            expect(yield* run(claim())).toBeUndefined()
            expect(yield* run(queuedOf(runId))).toMatchObject([{ unrunnable: noKey('the Workspace') }])

            yield* run(
              Effect.flatMap(KitmanDb, db => db.delete(policyBlocks).where(eq(policyBlocks.workspaceId, space.id)))
            )

            expect((yield* run(queuedOf(runId)))[0]).not.toHaveProperty('unrunnable')
            expect(yield* run(claim())).toMatchObject({ id })
          }
        })
    )

    it.live('offers the Step to a Runner with an API key for its Harness, outside vm and in it', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { claim } = yield* run(onHost(space, { claude: [] }))
        const { runId, id } = yield* run(claudeStep(space))
        yield* run(blockedAt(space))

        expect((yield* run(queuedOf(runId)))[0]).not.toHaveProperty('unrunnable')
        expect(yield* run(claim())).toMatchObject({ id })

        const other = yield* run(workspace)
        const inEnvironments = yield* run(inVm(other, ['api_key']))
        const step = yield* run(claudeStep(other))
        yield* run(blockedAt(other))

        expect(yield* run(inEnvironments.claim())).toMatchObject({ id: step.id })
      })
    )

    it.live('asks for a key where the Run was started, whatever the Runner’s settings say', () =>
      Effect.gen(function* () {
        const runSandboxes = { agents: { vm: ['claude'], current: ['claude'] }, checks: [] }

        // The Runner's own agents run outside vm, and its Harnesses there leave out what vm alone starts.
        const signedIn = (space: Workspace, ways: readonly HarnessWayIn[], harnessKeys: HarnessProviders) =>
          Effect.gen(function* () {
            const reported = { harnesses: ['codex'], harnessKeys, runSandboxes }

            yield* belongsTo(space, owner)
            yield* reports(space, { ...reported, harnessWaysInVm: { claude: ways } })

            return runner(space, {
              ...reported,
              personalOwnerUserId: owner,
              vmLogins: { waysIn: { claude: ways }, ownerUserId: owner, recorded: ['claude'], onlyForVmRuns: true }
            })
          })

        for (const [keyed, other] of [
          ['vm', 'current'],
          ['current', 'vm']
        ] as const) {
          const space = yield* run(workspace)
          const ways = keyed === 'vm' ? (['api_key'] as const) : (['subscription'] as const)
          const { claim } = yield* run(signedIn(space, ways, keyed === 'vm' ? {} : { claude: [] }))
          yield* run(blockedAt(space))

          const refused = yield* run(claudeStep(space, {}, { runSandbox: other }))
          expect(yield* run(claim())).toBeUndefined()
          expect(yield* run(queuedOf(refused.runId))).toMatchObject([{ unrunnable: noKey('the Workspace') }])

          const { runId, id } = yield* run(claudeStep(space, {}, { runSandbox: keyed }))
          expect((yield* run(queuedOf(runId)))[0]).not.toHaveProperty('unrunnable')
          expect(yield* run(claim())).toMatchObject({ id })
        }
      })
    )

    it.live('has the owner’s own Run use the API key on a Runner with both', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { claim } = yield* run(inVm(space, ['api_key', 'subscription']))
        const before = yield* run(claudeStep(space))

        expect(yield* run(claim())).toMatchObject({ id: before.id })
        expect(yield* run(launchOf(before.id))).toMatchObject({ wayIn: 'subscription' })
        yield* run(complete(before.id))

        yield* run(blockedAt(space))
        const { id } = yield* run(claudeStep(space))

        expect(yield* run(claim())).toMatchObject({ id })
        expect(yield* run(launchOf(id))).toMatchObject({ wayIn: 'api_key', subscriptionsBlockedBy: 'workspace' })
      })
    )

    it.live('goes by the Team, the Run and every Run above it, and names the highest level that blocks', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { claim } = yield* run(onHost(space))
        const parent = yield* run(openRun(space, hoursAgo(2)))
        const { runId } = yield* run(claudeStep(space, {}, { parent }))

        yield* run(blockedAt(space, { runId: parent }))
        expect(yield* run(queuedOf(runId))).toMatchObject([{ unrunnable: noKey('the Run') }])

        yield* run(blockedAt(space, { teamId: space.teamId }))
        expect(yield* run(queuedOf(runId))).toMatchObject([{ unrunnable: noKey('the Team') }])
        expect(yield* run(claim())).toBeUndefined()
      })
    )

    it.live('applies the block a Runner read in the Profile of the repository’s base branch', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { repoBindingId } = space
        const { claim } = yield* run(onHost(space))
        const { runId, id } = yield* run(claudeStep(space, { repoBindingId }))
        const noCheckout = yield* run(claudeStep(space))

        const read = (branch: string, blocked: boolean | undefined, ofRun?: string) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              recordSubscriptionsBlocked(db, { runId: ofRun, repoBindingId, branch, blocked })
            )
          )

        yield* read('release/next', true)
        expect((yield* run(queuedOf(runId)))[0]).not.toHaveProperty('unrunnable')

        yield* read('main', true)
        yield* read('main', undefined)
        expect(yield* run(claim())).toBeUndefined()
        expect(yield* run(queuedOf(runId))).toMatchObject([{ unrunnable: noKey('the repository') }])
        expect(yield* run(queuedOf(noCheckout.runId))).toMatchObject([{ unrunnable: noKey('the repository') }])

        // The Run's own base says otherwise than the default branch, for that Run alone.
        yield* read('release/next', false, runId)
        expect(yield* run(claim())).toMatchObject({ id })
        expect(yield* run(queuedOf(noCheckout.runId))).toMatchObject([{ unrunnable: noKey('the repository') }])

        yield* run(complete(id))
        yield* read('main', false)
        expect(yield* run(claim())).toMatchObject({ id: noCheckout.id })
      })
    )

    it.live('lets a Step already claimed go on as it was, and holds it to the block from its next claim', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { claim } = yield* run(onHost(space))
        const { id } = yield* run(claudeStep(space))
        const key = createId()

        expect(yield* run(claim(key))).toMatchObject({ id })
        yield* run(blockedAt(space))
        expect(yield* run(claim(key, true))).toMatchObject({ id })
        expect(yield* run(launchOf(id))).not.toHaveProperty('subscriptionsBlockedBy')

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.update(workUnits).set({ leaseId: null, leaseExpiresAt: null }).where(eq(workUnits.id, id))
          )
        )
        expect(yield* run(claim())).toBeUndefined()
      })
    )

    it.live('takes a key among the Step’s own Secrets, and never its subscription token', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(onHost(space))
        yield* run(blockedAt(space))
        yield* run(claudeStep(space, { secrets: ['CLAUDE_CODE_OAUTH_TOKEN'] }))

        const claimed = run(
          withStep(store =>
            store.claimAgentStep({
              workspaceId: space.id,
              teamIds: [space.teamId],
              personalOwnerUserId: owner,
              runnerId: `${space.id}-runner`,
              runnerReplicaId: `${space.id}-replica`,
              pool: 'io',
              capacitySlot: 'slot-secrets',
              idempotencyKey: createId(),
              harnesses: ['claude'],
              sandboxBackends: ['host']
            })
          )
        )

        expect(yield* claimed).toBeUndefined()

        const { id } = yield* run(claudeStep(space, { secrets: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'] }))

        expect(yield* claimed).toMatchObject({ attempt: { id }, launch: { secrets: ['ANTHROPIC_API_KEY'] } })
      })
    )

    it.live('offers a Step that runs in docker to a Runner only with a key among its own Secrets', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const dockerRunner = { harnesses: ['claude', 'codex'], harnessKeys: { claude: [], codex: [] } }

        yield* run(reports(space, { ...dockerRunner, sandboxBackends: ['host', 'docker'] }))

        const claim = () =>
          run(
            withStep(store =>
              store.claimAgentStep({
                workspaceId: space.id,
                teamIds: [space.teamId],
                runnerId: `${space.id}-runner`,
                runnerReplicaId: `${space.id}-replica`,
                pool: 'io',
                capacitySlot: createId(),
                idempotencyKey: createId(),
                sandboxBackends: ['host', 'docker'],
                ...dockerRunner
              })
            )
          )

        const docker = (harness: string, ...secrets: readonly string[]) =>
          run(claudeStep(space, { harness, sandbox: 'docker', secrets }))

        yield* run(blockedAt(space))
        const { runId } = yield* docker('claude', 'CLAUDE_CODE_OAUTH_TOKEN')
        yield* docker('codex')

        expect(yield* claim()).toBeUndefined()
        expect(yield* run(queuedOf(runId))).toMatchObject([{ unrunnable: noKey('the Workspace') }])

        for (const [harness, secret] of [
          ['claude', 'ANTHROPIC_API_KEY'],
          ['codex', 'OPENAI_API_KEY']
        ] as const) {
          const { id } = yield* docker(harness, secret)

          expect(yield* claim()).toMatchObject({ attempt: { id } })
        }
      })
    )

    it.live('takes a Secret of Pi’s for its own provider alone', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(reports(space, { harnesses: ['pi'] }))
        yield* run(blockedAt(space))

        const onPi = (model: string) =>
          run(claudeStep(space, { choices: [{ harness: 'pi', model }], secrets: ['OPENAI_API_KEY'] }))

        const { claim } = runner(space, { harnesses: ['pi'] })

        yield* onPi('anthropic/claude-opus-5-6')
        expect(yield* run(claim())).toBeUndefined()

        const { id } = yield* onPi('openai/gpt-6')

        expect(yield* run(claim())).toMatchObject({ id })
      })
    )

    it.live('launches a Step on its next choice, for the provider the Runner has a key of', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const keys = { harnesses: ['claude', 'pi'], harnessKeys: { pi: ['anthropic'] } }
        yield* run(reports(space, keys))
        yield* run(blockedAt(space))

        const { id } = yield* run(
          claudeStep(space, {
            choices: [
              { harness: 'claude' },
              { harness: 'pi', model: 'openai-codex/gpt-6' },
              { harness: 'pi', model: 'anthropic/claude-opus-5-6' }
            ]
          })
        )

        expect(yield* run(runner(space, { ...keys, harnessKeys: { pi: ['google'] } }).claim())).toBeUndefined()
        expect(yield* run(runner(space, keys).claim())).toMatchObject({ id })
        expect(yield* run(launchOf(id))).toMatchObject({ harness: 'pi', model: 'anthropic/claude-opus-5-6' })
      })
    )
  })

  describe('of an OpenCode model', () => {
    const google = { harness: 'opencode', model: 'google-ai-plan/gemini-4-neon' }
    const go = { harness: 'opencode', model: 'opencode-go/deepseek-v4.1-flash' }

    const reports = (space: Workspace, capabilities: Pick<RunnerCapabilities, 'harnesses' | 'harnessProviders'>) =>
      Effect.flatMap(KitmanDb, db =>
        db
          .update(runners)
          .set({
            capabilitiesJson: sql`${runners.capabilitiesJson} || ${encodeJsonStringSync(capabilities)}::jsonb`
          })
          .where(eq(runners.id, `${space.id}-runner`))
      )

    const withGoogle = { harnesses: ['opencode'], harnessProviders: { opencode: ['google-ai-plan'] } }
    const withGo = { harnesses: ['opencode'], harnessProviders: { opencode: ['opencode-go'] } }

    const queuedStep = (space: Workspace, ...choices: NonNullable<ProgramStepLaunch['choices']>) =>
      Effect.gen(function* () {
        const runId = yield* openRun(space, hoursAgo(1))
        const stepAttemptId = yield* agentStep(space, runId, { harness: 'opencode', choices })

        return { runId, stepAttemptId }
      })

    it.live('gives a Step to the Runner signed in to its best choice’s provider, and not to the other', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(reports(space, withGoogle))
        yield* run(secondRunner(space, withGo))
        const best = yield* run(queuedStep(space, google, go))

        expect(yield* run(runner(space, { ...withGo, second: true }).claim())).toBeUndefined()
        expect(yield* run(runner(space, withGoogle).claim())).toMatchObject({ id: best.stepAttemptId })

        const only = yield* run(queuedStep(space, go))

        expect(yield* run(runner(space, withGoogle).claim())).toBeUndefined()
        expect(yield* run(runner(space, { ...withGo, second: true }).claim())).toMatchObject({ id: only.stepAttemptId })
      })
    )

    it.live('gives the second choice at once when no online Runner is signed in to the first’s provider', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(reports(space, { harnesses: ['opencode'] }))
        yield* run(secondRunner(space, withGo))
        const { stepAttemptId } = yield* run(queuedStep(space, google, go))

        expect(yield* run(runner(space, { harnesses: ['opencode'] }).claim())).toBeUndefined()
        expect(yield* run(runner(space, { ...withGo, second: true }).claim())).toMatchObject({ id: stepAttemptId })
      })
    )

    it.live('leaves a Runner that reports no providers its other Harnesses, and Pi’s models with a slash', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const silent = { harnesses: ['opencode', 'pi'] }
        yield* run(reports(space, silent))
        yield* run(queuedStep(space, google))

        const { stepAttemptId } = yield* run(
          queuedStep(space, google, { harness: 'pi', model: 'openai-codex/gpt-6.3-astra' })
        )

        expect(yield* run(runner(space, silent).claim())).toMatchObject({ id: stepAttemptId })
        expect(yield* run(runner(space, silent).claim())).toBeUndefined()
      })
    )

    it.live('names the provider a waiting Step needs while no online Runner is signed in to it', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(reports(space, withGo))
        const { runId } = yield* run(queuedStep(space, google))

        expect(yield* run(queuedOf(runId))).toMatchObject([
          { unrunnable: 'Runner "One-slot runner" is not signed in to google-ai-plan on opencode' }
        ])

        yield* run(secondRunner(space, withGoogle))

        expect((yield* run(queuedOf(runId)))[0]).not.toHaveProperty('unrunnable')
      })
    )
  })

  it.live('keeps an applyChange Step for a Runner that applies changes, and says so where none is online', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(runsKitman(space, '0.13.4'))
      const runId = yield* run(openRun(space, hoursAgo(1)))
      yield* run(agentStep(space, runId, { applyChange: { revision: 'a'.repeat(40) } }))
      const outdated = { ...runner(space).claimant, harnesses: ['pi'], sandboxBackends: ['host'], measures: true }
      const order = { ...outdated, idempotencyKey: createId() }

      expect(yield* run(withStep(store => store.claimOrder(order)))).toEqual({ kinds: [], turn: 'overdue' })
      expect(yield* run(withStep(store => store.claimOrder({ ...order, appliesChanges: true })))).toEqual({
        kinds: ['agent_step'],
        turn: 'overdue'
      })
      expect(yield* run(queuedOf(runId))).toMatchObject([
        { unrunnable: 'Runner "One-slot runner" runs kitman 0.13.4, which does not run applyChange Steps' }
      ])
      expect(yield* run(withStep(store => store.workWaitingOnRunner(outdated)))).toMatchObject([
        { runId, capability: 'applyChange' }
      ])

      yield* run(secondRunner(space, { applyChange: true }))

      expect((yield* run(queuedOf(runId)))[0]).not.toHaveProperty('unrunnable')
      expect(yield* run(withStep(store => store.workWaitingOnRunner(outdated)))).toEqual([])
    })
  )

  it.live('keeps a Step whose finished work waits to be pushed for a Runner that pushes it', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(runsKitman(space, '0.200.0'))
      const runId = yield* run(openRun(space, hoursAgo(1)))
      yield* run(agentStep(space, runId, { finishedWork: true }))
      const outdated = { ...runner(space).claimant, harnesses: ['pi'], sandboxBackends: ['host'], measures: true }
      const order = { ...outdated, idempotencyKey: createId() }

      expect(yield* run(withStep(store => store.claimOrder(order)))).toMatchObject({ kinds: [] })
      expect(yield* run(withStep(store => store.claimOrder({ ...order, pushesFinishedWork: true })))).toMatchObject({
        kinds: ['agent_step']
      })
      expect(yield* run(queuedOf(runId))).toMatchObject([
        {
          unrunnable:
            'Runner "One-slot runner" runs kitman 0.200.0, which does not run Steps whose finished work waits to be pushed'
        }
      ])

      yield* run(secondRunner(space, { finishedWork: true }))

      expect((yield* run(queuedOf(runId)))[0]).not.toHaveProperty('unrunnable')
    })
  )

  it.live('keeps an agent Step in a repository, and its final Judgement, for a Runner that reads its Profile', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(runsKitman(space, '0.150.0'))
      yield* run(reports(space, { profile: false }))
      const { repoBindingId } = space
      const runId = yield* run(openRun(space, hoursAgo(1)))
      yield* run(agentStep(space, runId, { repoBindingId }))
      const finished = yield* run(openRun(space, hoursAgo(2), { status: 'completed' }))
      yield* run(agentStep(space, finished, { deferredName: 'judgement/final', repoBindingId }))

      const current = {
        ...runner(space).claimant,
        harnesses: ['pi'],
        sandboxBackends: ['host'],
        measures: true,
        appliesChanges: true
      }

      const outdated = { ...current, readsProfiles: false }
      const idempotencyKey = createId()

      expect(yield* run(withStep(store => store.claimOrder({ ...outdated, idempotencyKey })))).toMatchObject({
        kinds: []
      })
      expect(yield* run(withStep(store => store.claimAgentStep({ ...outdated, idempotencyKey })))).toBeUndefined()
      expect(yield* run(withStep(store => store.claimOrder({ ...current, idempotencyKey })))).toMatchObject({
        kinds: ['agent_step', 'finished_judgement']
      })
      expect(yield* run(queuedOf(runId))).toMatchObject([
        {
          unrunnable:
            'Runner "One-slot runner" runs kitman 0.150.0, which does not run work that reads kitman.config.ts'
        }
      ])
      expect(yield* run(withStep(store => store.workWaitingOnRunner(outdated)))).toMatchObject([
        { runId, capability: 'profile' }
      ])

      yield* run(secondRunner(space, { profile: true }))

      expect((yield* run(queuedOf(runId)))[0]).not.toHaveProperty('unrunnable')
      expect(yield* run(withStep(store => store.workWaitingOnRunner(outdated)))).toEqual([])
    })
  )

  it.live("offers a macOS project's Step only to a Runner that reports `macos`, and says so where none is online", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const { repoBindingId } = space
      const runId = yield* run(openRun(space, hoursAgo(1), { projectPlatform: 'macos' }))
      const step = yield* run(agentStep(space, runId, { repoBindingId }))

      expect(yield* run(runner(space).claim())).toBeUndefined()
      expect(yield* run(runner(space, { projectPlatforms: ['linux'] }).claim())).toBeUndefined()
      expect(yield* run(queuedOf(runId))).toMatchObject([
        { unrunnable: 'Runner "One-slot runner" runs no macOS projects' }
      ])

      yield* run(secondRunner(space, { projectPlatforms: ['macos', 'linux'] }))

      expect((yield* run(queuedOf(runId)))[0]).not.toHaveProperty('unrunnable')
      expect(yield* run(runner(space, { projectPlatforms: ['macos', 'linux'] }).claim())).toMatchObject({
        kind: 'agent_step',
        id: step
      })
    })
  )

  it.live("offers a macOS project's verification only to a Runner that reports `macos`", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const runId = yield* run(verifying(space, hoursAgo(1), { projectPlatform: 'macos' }))
      const mac = { projectPlatforms: ['macos', 'linux'] } as const

      expect(yield* run(runner(space).claim())).toBeUndefined()
      expect(yield* run(queuedOf(runId))).toMatchObject([
        { unrunnable: 'Runner "One-slot runner" runs no macOS projects' }
      ])
      expect(yield* run(runner(space, mac).claim())).toMatchObject({
        kind: 'verification',
        runId,
        unit: { projectPlatform: 'macos' }
      })
    })
  )

  it.live(
    "offers a read of the default branch's Profile by the repository's platform, and another's by the Run's",
    () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(repositoryIs(space, 'macos'))

        const mac = { projectPlatforms: ['macos'] } as const
        const atDefault = yield* run(verifying(space, hoursAgo(2), { projectPlatform: 'linux', profileOf: 'main' }))

        const atOther = yield* run(
          verifying(space, hoursAgo(1), { projectPlatform: 'linux', profileOf: 'release/next' })
        )

        expect(yield* run(runner(space).claim())).toMatchObject({ runId: atOther, unit: { projectPlatform: 'linux' } })
        expect(yield* run(runner(space, mac).claim())).toMatchObject({
          runId: atDefault,
          unit: { projectPlatform: 'macos' }
        })
      })
  )

  it.live("offers a Linux project's Step, and one of a platform not known yet, to a Runner that reports none", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const { repoBindingId } = space
      const linux = yield* run(openRun(space, hoursAgo(2), { projectPlatform: 'linux' }))
      const unknown = yield* run(openRun(space, hoursAgo(1)))
      yield* run(agentStep(space, linux, { repoBindingId }))
      yield* run(agentStep(space, unknown, { repoBindingId }))

      expect(yield* run(runner(space, { projectPlatforms: ['macos'] }).claim())).toMatchObject({ runId: unknown })
      expect(yield* run(runner(space).claim())).toMatchObject({ runId: linux })
    })
  )

  it.live("passes over a Harness that cannot run in srt for a macOS project's Step", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const { repoBindingId } = space
      const runId = yield* run(openRun(space, hoursAgo(1), { projectPlatform: 'macos' }))
      const mac = { projectPlatforms: ['macos', 'linux'] } as const
      const choices = [{ harness: 'codex' }, { harness: 'pi' }]
      const step = yield* run(agentStep(space, runId, { repoBindingId, harness: 'codex', choices }))

      expect(yield* run(runner(space, { ...mac, harnesses: ['codex'] }).claim())).toBeUndefined()
      expect(yield* run(runner(space, { ...mac, harnesses: ['codex', 'pi'] }).claim())).toMatchObject({ id: step })
      expect((yield* run(attemptRow(step)))?.launchJson).toMatchObject({ harness: 'pi' })
    })
  )

  it.live(
    'keeps the platform a Runner read at the base for the Run, and at the default branch for those after it',
    () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const { repoBindingId } = space
        const reading = yield* run(openRun(space, hoursAgo(1), { projectPlatform: 'linux' }))

        const read = (branch: string, platform: ProjectPlatform) =>
          Effect.gen(function* () {
            const db = yield* KitmanDb
            yield* recordProjectPlatform(db, { runId: reading, repoBindingId, branch, platform })
            const [held] = yield* db.select().from(runs).where(eq(runs.id, reading))
            const [stored] = yield* db.select().from(repoBindings).where(eq(repoBindings.id, repoBindingId))

            return { run: held?.projectPlatform, repository: stored?.projectPlatform }
          })

        expect(yield* run(read('release/next', 'macos'))).toEqual({ run: 'macos', repository: null })
        expect(yield* run(read('main', 'macos'))).toEqual({ run: 'macos', repository: 'macos' })
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            recordProjectPlatform(db, { repoBindingId, branch: 'main', platform: 'linux' })
          )
        )
        expect(yield* run(read('release/next', 'macos'))).toEqual({ run: 'macos', repository: 'linux' })
        yield* run(repositoryIs(space, 'macos'))

        const started = yield* run(startedRun(space, yield* run(readingLoop(space))))

        expect(started?.projectPlatform).toBe('macos')
        expect((yield* run(headerOf(started))).isolationNotice).toContain('weaker isolation than a VM')
      })
  )

  describe("the SSH agents a repository's deploy needs", () => {
    const deployCapabilities = {
      command: true,
      deployBesideSlots: true,
      deployFromRelease: true,
      deploySecrets: true
    } as const

    const unusableFor = (space: Workspace, target: string) =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const runId = yield* openRun(space, hoursAgo(1))
        const [asking] = yield* db.select().from(runs).where(eq(runs.id, runId))
        const [binding] = yield* db.select().from(repoBindings).where(eq(repoBindings.id, space.repoBindingId))

        if (asking === undefined || binding === undefined) return yield* Effect.die('no Run in a repository')

        return yield* db.transaction(tx => unusableDeploySshAgents(tx, asking, binding, target))
      })

    const readAs = (space: Workspace, branch: string, needed: boolean) =>
      Effect.flatMap(KitmanDb, db =>
        recordDeployNeedsSshAgent(db, { repoBindingId: space.repoBindingId, branch, needed })
      )

    it.live(
      "lists the requester's personal Runner while its agent is unusable, and only where a deploy needs one",
      () =>
        Effect.gen(function* () {
          const space = yield* run(workspace)
          yield* run(sharePersonalRunner(space, yield* run(workspace)))
          yield* run(reports(space, { ...deployCapabilities, sshAgent: 'empty' }))

          expect(yield* run(unusableFor(space, 'production'))).toEqual([])

          yield* run(readAs(space, 'release/next', true))
          expect(yield* run(unusableFor(space, 'production'))).toEqual([])

          yield* run(readAs(space, 'main', true))
          expect(yield* run(unusableFor(space, 'production'))).toEqual([{ runner: 'One-slot runner', state: 'empty' }])

          yield* run(reports(space, { sshAgent: 'unreachable' }))
          expect(yield* run(unusableFor(space, 'production'))).toEqual([
            { runner: 'One-slot runner', state: 'unreachable' }
          ])

          for (const sshAgent of ['ready', 'not_set'] as const) {
            yield* run(reports(space, { sshAgent }))
            expect(yield* run(unusableFor(space, 'production'))).toEqual([])
          }

          yield* run(reports(space, { sshAgent: 'empty' }))
          yield* run(readAs(space, 'main', false))
          expect(yield* run(unusableFor(space, 'production'))).toEqual([])
        })
    )

    it.live("leaves out a Runner that cannot run the project's platform, so takes no deploy of it", () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(reports(space, { ...deployCapabilities, projectPlatforms: ['linux'], sshAgent: 'empty' }))
        yield* run(namesRunners(space, { production: [`${space.id}-runner`] }))
        yield* run(readAs(space, 'main', true))

        yield* run(repositoryIs(space, 'linux'))
        expect(yield* run(unusableFor(space, 'production'))).toHaveLength(1)

        yield* run(repositoryIs(space, 'macos'))
        expect(yield* run(unusableFor(space, 'production'))).toEqual([])
      })
    )

    it.live('leaves out a shared Runner, which runs no deploy script unless the target names it', () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(reports(space, { ...deployCapabilities, sshAgent: 'ready' }))
        yield* run(secondRunner(space, { ...deployCapabilities, sshAgent: 'empty' }))
        yield* run(readAs(space, 'main', true))

        expect(yield* run(unusableFor(space, 'production'))).toEqual([])

        yield* run(namesRunners(space, { production: [`${space.id}-runner-2`], staging: [`${space.id}-runner`] }))

        expect(yield* run(unusableFor(space, 'production'))).toEqual([{ runner: 'Second runner', state: 'empty' }])
        expect(yield* run(unusableFor(space, 'staging'))).toEqual([])
      })
    )
  })

  it.live("refuses a Windows project's Run at its start, naming the platform", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)

      yield* run(repositoryIs(space, 'windows'))

      const refused = yield* run(Effect.flip(startedRun(space, yield* run(readingLoop(space)))))

      expect(refused).toMatchObject({
        code: 'project_platform_unsupported',
        message: expect.stringContaining('is a Windows project')
      })
      expect(
        yield* run(Effect.flatMap(KitmanDb, db => db.select().from(runs).where(eq(runs.workspaceId, space.id))))
      ).toEqual([])
    })
  )

  it.live('starts a Run that checks nothing out in a Windows project, and refuses its verification there', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(repositoryIs(space, 'windows'))

      const started = yield* run(startedRun(space))

      expect(started).toMatchObject({ projectPlatform: null, repoBindingId: space.repoBindingId })
      expect(yield* run(Effect.flip(verifying(space, hoursAgo(1))))).toMatchObject({
        code: 'step_refused',
        message: expect.stringContaining('is a Windows project')
      })
    })
  )

  it.live("offers any Runner a Step that checks nothing out in a macOS project, and a Mac the Run's verification", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const { repoBindingId } = space
      yield* run(repositoryIs(space, 'macos'))

      const started = yield* run(startedRun(space))

      if (started === undefined) return yield* Effect.die('no Run')
      expect((yield* run(headerOf(started))).isolationNotice).toBeUndefined()

      const reading = yield* run(openRun(space, hoursAgo(2)))
      const step = yield* run(agentStep(space, reading, { repoBindingId, checkout: 'none' }))

      expect((yield* run(queuedOf(reading)))[0]).not.toHaveProperty('unrunnable')

      const claimed = yield* run(
        withStep(store =>
          store.claimAgentStep({
            workspaceId: space.id,
            teamIds: [space.teamId],
            runnerId: `${space.id}-runner`,
            runnerReplicaId: `${space.id}-replica`,
            pool: 'io',
            capacitySlot: 'slot-none',
            idempotencyKey: createId(),
            harnesses: ['pi'],
            sandboxBackends: ['host'],
            readsProfiles: true,
            projectPlatforms: ['linux']
          })
        )
      )

      expect(claimed?.attempt.id).toBe(step)
      expect(claimed).not.toHaveProperty('projectPlatform')

      const verified = yield* run(verifying(space, hoursAgo(1)))
      const [row] = yield* run(Effect.flatMap(KitmanDb, db => db.select().from(runs).where(eq(runs.id, verified))))

      expect((yield* run(headerOf(row))).isolationNotice).toContain('weaker isolation than a VM')
      expect(yield* run(queuedOf(verified))).toMatchObject([
        { unrunnable: 'Runner "One-slot runner" runs no macOS projects' }
      ])
    })
  )

  it.live("offers a macOS project's Step that requires docker to a Mac without it, as it runs in srt", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const { repoBindingId } = space
      const docker = { repoBindingId, sandbox: 'docker' } as const
      const linux = yield* run(openRun(space, hoursAgo(2), { projectPlatform: 'linux' }))
      const macos = yield* run(openRun(space, hoursAgo(1), { projectPlatform: 'macos' }))
      yield* run(agentStep(space, linux, docker))
      const step = yield* run(agentStep(space, macos, docker))

      const { claim } = runner(space, { projectPlatforms: ['macos', 'linux'] })

      expect(yield* run(claim())).toMatchObject({ id: step })
      expect(yield* run(claim())).toBeUndefined()
    })
  )

  it.live("launches a macOS project's Step only on a Harness the Mac reports starts in srt", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const { repoBindingId } = space
      const runId = yield* run(openRun(space, hoursAgo(1), { projectPlatform: 'macos' }))
      const mac = { projectPlatforms: ['macos', 'linux'], harnesses: ['pi', 'claude'] } as const
      const choices = [{ harness: 'pi' }, { harness: 'claude' }]
      const step = yield* run(agentStep(space, runId, { repoBindingId, choices }))

      expect(yield* run(runner(space, { ...mac, harnessesInSrt: [] }).claim())).toBeUndefined()
      expect(yield* run(runner(space, { ...mac, harnessesInSrt: ['claude'] }).claim())).toMatchObject({ id: step })
      expect((yield* run(attemptRow(step)))?.launchJson).toMatchObject({ harness: 'claude' })
    })
  )

  it.live('says a queued agent Step waits on quota, until a Runner can launch it', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const until = hoursAgo(-1)
      const reset = until.toISOString()

      const passing = yield* run(openRun(space, hoursAgo(2)))
      yield* run(
        agentStep(space, passing, {
          cannotServe: [{ harness: 'pi', model: '', reason: 'out_of_quota', until: reset }]
        })
      )
      const held = yield* run(openRun(space, hoursAgo(1)))
      yield* run(agentStep(space, held))

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(runners)
            .set({ capabilitiesJson: sql`${runners.capabilitiesJson} || '{"defaultHarness":"pi"}'::jsonb` })
            .where(eq(runners.id, `${space.id}-runner`))
        )
      )

      const unpinned = yield* run(openRun(space, hoursAgo(3)))
      yield* run(
        agentStep(space, unpinned, {
          choices: [{}, { harness: 'codex' }],
          cannotServe: [
            { harness: 'codex', model: '', reason: 'out_of_quota' },
            { harness: 'pi', model: '', reason: 'out_of_quota', until: reset }
          ]
        })
      )

      expect(yield* run(queuedOf(unpinned))).toMatchObject([{ quotaUntil: reset }])
      expect(yield* run(queuedOf(passing))).toMatchObject([{ quotaUntil: reset }])
      expect((yield* run(queuedOf(held)))[0]).not.toHaveProperty('quotaUntil')

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(runnerHarnessHolds).values({
            runnerId: `${space.id}-runner`,
            workspaceId: space.id,
            harness: 'pi',
            model: '',
            reason: 'out_of_quota',
            until
          })
        )
      )

      expect(yield* run(queuedOf(held))).toMatchObject([{ quotaUntil: reset }])

      yield* run(secondRunner(space, { harnesses: ['pi'] }))

      expect((yield* run(queuedOf(held)))[0]).not.toHaveProperty('quotaUntil')
      expect(yield* run(queuedOf(passing))).toMatchObject([{ quotaUntil: reset }])
    })
  )

  const updateRunner = (space: Workspace, values: Partial<typeof runners.$inferInsert>) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        db
          .update(runners)
          .set(values)
          .where(eq(runners.id, `${space.id}-runner`))
      )
    )

  const updateReplica = (space: Workspace, values: Partial<typeof runnerReplicas.$inferInsert>) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        db
          .update(runnerReplicas)
          .set(values)
          .where(eq(runnerReplicas.id, `${space.id}-replica`))
      )
    )

  const stepPassingOver = (
    space: Workspace,
    cannotServe: NonNullable<ProgramStepLaunch['cannotServe']>,
    options: { readonly choices?: NonNullable<ProgramStepLaunch['choices']>; readonly createdAt?: Date } = {}
  ) =>
    Effect.gen(function* () {
      const runId = yield* run(openRun(space, options.createdAt ?? hoursAgo(1)))
      yield* run(
        agentStep(space, runId, {
          cannotServe,
          ...(options.choices === undefined ? undefined : { choices: options.choices })
        })
      )

      return runId
    })

  const outOfQuota = (harness: string, until?: Date) =>
    ({
      harness,
      model: '',
      reason: 'out_of_quota',
      ...(until === undefined ? undefined : { until: until.toISOString() })
    }) as const

  it.live('says a Step waits on quota while no Runner is online', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const reset = hoursAgo(-1)
      const waiting = yield* stepPassingOver(space, [outOfQuota('pi', reset)])
      const unrestricted = yield* stepPassingOver(space, [])

      yield* updateReplica(space, { lastHeartbeatAt: hoursAgo(1) })

      expect(yield* run(queuedOf(waiting))).toMatchObject([{ quotaUntil: reset.toISOString() }])
      expect((yield* run(queuedOf(unrestricted)))[0]).not.toHaveProperty('quotaUntil')
    })
  )

  it.live('reads an unpinned choice on the Harness the Runner’s owner prefers', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)

      yield* run(secondRunner(space, { harnesses: ['pi', 'claude'] }))
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(runners)
            .set({ preferredHarness: 'claude' })
            .where(eq(runners.id, `${space.id}-runner-2`))
        )
      )
      yield* updateRunner(space, { status: 'disabled' })
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(runnerHarnessHolds).values({
            runnerId: `${space.id}-runner-2`,
            workspaceId: space.id,
            harness: 'claude',
            model: '',
            reason: 'out_of_quota',
            until: hoursAgo(-2)
          })
        )
      )

      const unrefused = yield* stepPassingOver(space, [], { choices: [{}] })

      const refused = yield* stepPassingOver(space, [outOfQuota('claude', hoursAgo(-1)), outOfQuota('pi')], {
        choices: [{}, { harness: 'pi' }]
      })

      for (const runId of [unrefused, refused])
        expect(yield* run(queuedOf(runId))).toMatchObject([{ quotaUntil: expect.any(String) }])
    })
  )

  it.live('says which Harness a Step needs once its quota resets, when no online Runner has it', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const reset = hoursAgo(-1)

      yield* run(secondRunner(space, { harnesses: ['codex'] }))

      const runId = yield* stepPassingOver(space, [outOfQuota('claude', reset), outOfQuota('pi')], {
        choices: [{}, { harness: 'pi' }]
      })

      expect(yield* run(queuedOf(runId))).toMatchObject([
        {
          quotaUntil: reset.toISOString(),
          unrunnable: expect.stringContaining('has none of its Harnesses (claude)')
        }
      ])
    })
  )

  it.live('counts only Runners that take work toward a quota wait', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const until = hoursAgo(-1)
      const runId = yield* stepPassingOver(space, [])

      yield* run(secondRunner(space, { harnesses: ['pi'] }))
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(runnerHarnessHolds).values({
            runnerId: `${space.id}-runner-2`,
            workspaceId: space.id,
            harness: 'pi',
            model: '',
            reason: 'out_of_quota',
            until
          })
        )
      )

      expect((yield* run(queuedOf(runId)))[0]).not.toHaveProperty('quotaUntil')

      yield* updateReplica(space, { drainState: 'draining' })
      expect(yield* run(queuedOf(runId))).toMatchObject([{ quotaUntil: until.toISOString() }])

      yield* updateReplica(space, { drainState: 'accepting' })
      yield* updateRunner(space, { lastHeartbeatAt: hoursAgo(1) })
      expect(yield* run(queuedOf(runId))).toMatchObject([{ quotaUntil: until.toISOString() }])
    })
  )

  it.live(
    'says queued work waits for its Runner to drain for an update, and names the Runs that Runner waits for',
    () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const held = yield* run(openRun(space, hoursAgo(2)))
        yield* run(orchestrate(space, held))
        yield* run(runner(space).claim())
        const waiting = yield* run(openRun(space, hoursAgo(1)))
        yield* run(orchestrate(space, waiting))

        expect((yield* run(queuedOf(waiting)))[0]).not.toHaveProperty('updating')

        yield* updateReplica(space, { drainState: 'draining' })
        yield* updateRunner(space, {
          updateDrainJson: { version: '0.14.2', since: '2026-11-28T15:13:00.000Z', until: '2026-11-28T15:43:00.000Z' }
        })

        expect(yield* run(queuedOf(waiting))).toMatchObject([
          {
            updating: `Runner "One-slot runner" is draining to update to kitman 0.14.2: it takes no work until ${loop} finishes, or, for agent Steps, until 2026-11-28 15:43 UTC`
          }
        ])
      })
  )

  it.live('counts the Runs that hold every slot of the Runners a queued Run waits for', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(limitReplica(space, 1))
      const held = yield* run(openRun(space, hoursAgo(2)))
      yield* run(orchestrate(space, held))
      const waiting = yield* run(openRun(space, hoursAgo(1)))
      yield* run(orchestrate(space, waiting))

      expect(yield* run(queuedOf(waiting))).toMatchObject([
        {
          position: 2,
          reason: expect.stringMatching(
            /^behind 1 Run queued earlier; aging gives it a slot in (5 h|4 h 5\d min), after the Run overdue before it$/u
          )
        }
      ])

      yield* run(runner(space).claim())

      expect(yield* run(queuedOf(waiting))).toMatchObject([
        {
          position: 1,
          reason: `next in line for a free Runner slot; the 1 io slot of Runner "One-slot runner" is held by 1 Run: ${loop}`
        }
      ])

      yield* run(limitReplica(space, 2))

      expect(yield* run(queuedOf(waiting))).toMatchObject([
        { position: 1, reason: 'next in line for a free Runner slot' }
      ])
    })
  )

  it.live('counts the slots of the replicas that take work, each full on its own', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(limitReplica(space, 1))
      const held = yield* run(openRun(space, hoursAgo(2)))
      yield* run(orchestrate(space, held))
      const waiting = yield* run(openRun(space, hoursAgo(1)))
      yield* run(orchestrate(space, waiting))
      yield* run(runner(space).claim())

      const secondReplica = (drainState: 'accepting' | 'draining') =>
        Effect.flatMap(KitmanDb, db =>
          db
            .update(runnerReplicas)
            .set({ drainState })
            .where(eq(runnerReplicas.id, `${space.id}-replica-b`))
        )

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          const [first] = yield* db
            .select()
            .from(runnerReplicas)
            .where(eq(runnerReplicas.id, `${space.id}-replica`))

          if (first === undefined) return yield* Effect.die('no replica')
          yield* db.insert(runnerReplicas).values({
            ...first,
            id: `${space.id}-replica-b`,
            name: `${space.id}-replica-b`,
            capacityJson: { ioConcurrency: 3, computeConcurrency: 1 },
            lastHeartbeatAt: toDate(wallClockMillis())
          })
        })
      )

      expect(yield* run(queuedOf(waiting))).toMatchObject([
        { position: 1, reason: 'next in line for a free Runner slot' }
      ])

      yield* run(secondReplica('draining'))

      expect(yield* run(queuedOf(waiting))).toMatchObject([
        {
          position: 1,
          reason: `next in line for a free Runner slot; the 1 io slot of Runner "One-slot runner" is held by 1 Run: ${loop}`
        }
      ])

      yield* run(secondReplica('accepting'))
      yield* updateReplica(space, { drainState: 'draining' })

      expect(yield* run(queuedOf(waiting))).toMatchObject([
        { position: 1, reason: 'next in line for a free Runner slot' }
      ])
    })
  )

  it.live('answers the same claims whatever memory and processor the Runner may use', () =>
    Effect.gen(function* () {
      const applied = {
        ioConcurrency: 3,
        computeConcurrency: 1,
        sandbox: 'host',
        dockerImage: null,
        checkHosts: [],
        checkDockerImage: null,
        checkRegistryImage: null,
        fullAccessAllowed: true
      } as const

      /** What each claim of the same queue is given, by its Run's place in it. */
      const answers = (values: Partial<typeof runners.$inferInsert>) =>
        Effect.gen(function* () {
          const space = yield* run(workspace)
          yield* run(limitReplica(space, 3, 1))
          yield* updateRunner(space, values)

          const queue = [
            yield* run(verifying(space, hoursAgo(4), { resourceClass: 'compute' })),
            yield* run(verifying(space, hoursAgo(3), { resourceClass: 'compute' })),
            yield* run(verifying(space, hoursAgo(2))),
            yield* run(openRun(space, hoursAgo(1)))
          ]

          yield* run(orchestrate(space, queue[3] ?? ''))

          return yield* Effect.forEach(['compute', 'compute', 'io', 'io', 'io'] as const, pool =>
            Effect.map(run(runner(space).claim(createId(), undefined, { pool })), work =>
              work === undefined ? undefined : { kind: work.kind, run: queue.indexOf(work.runId) }
            )
          )
        })

      const without = yield* answers({ appliedSettingsJson: applied })

      expect(without).toEqual([
        { kind: 'verification', run: 0 },
        undefined,
        { kind: 'verification', run: 2 },
        { kind: 'orchestration', run: 3 },
        undefined
      ])

      for (const { settingsJson, room } of [
        { settingsJson: { memoryGib: 'auto', cpuCores: 'auto' }, room: { memoryGib: 0, cpuCores: 0 } },
        { settingsJson: { memoryGib: 1, cpuCores: 1 }, room: { memoryGib: 1, cpuCores: 1 } },
        { settingsJson: { memoryGib: 4096, cpuCores: 512 }, room: { memoryGib: 512, cpuCores: 128 } }
      ] as const)
        expect(yield* answers({ settingsJson, appliedSettingsJson: { ...applied, ...room } })).toEqual(without)
    })
  )

  it.live('names the Runs holding the compute slots queued compute work waits for', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(limitReplica(space, 8, 1))
      yield* updateRunner(space, {
        appliedSettingsJson: {
          ioConcurrency: 8,
          computeConcurrency: 1,
          sandbox: 'host',
          dockerImage: null,
          checkHosts: [],
          checkDockerImage: null,
          checkRegistryImage: null,
          fullAccessAllowed: true
        }
      })
      const first = yield* run(verifying(space, hoursAgo(2), { resourceClass: 'compute' }))
      const second = yield* run(verifying(space, hoursAgo(1), { resourceClass: 'compute' }))

      expect(yield* run(runner(space).claim(createId(), undefined, { pool: 'compute' }))).toMatchObject({
        kind: 'verification',
        runId: first
      })

      expect(yield* run(queuedOf(second))).toMatchObject([
        {
          reason: expect.stringMatching(
            new RegExp(`; the 1 compute slot of Runner "One-slot runner" is held by 1 Run: ${loop}$`, 'u')
          )
        }
      ])
    })
  )

  it.live("names the Runs whose agents' checks hold the compute slots queued work waits for", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(secondRunner(space, {}))
      yield* run(limitReplica(space, 8, 3))
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(runners)
            .set({ status: 'disabled' })
            .where(eq(runners.id, `${space.id}-runner-2`))
        )
      )

      const claimed = yield* run(verifying(space, hoursAgo(4), { resourceClass: 'compute' }))
      const checking = yield* run(stepping(space, hoursAgo(3)))
      const checkingTwice = yield* run(stepping(space, hoursAgo(2)))
      const waiting = yield* run(verifying(space, hoursAgo(1), { resourceClass: 'compute' }))
      const { claim } = runner(space)

      expect((yield* run(claim(createId(), undefined, { pool: 'compute' })))?.runId).toBe(claimed)
      const step = yield* run(claim())
      const other = yield* run(claim())
      expect([step?.runId, other?.runId]).toEqual([checking, checkingTwice])

      const reason = Effect.map(run(queuedOf(waiting)), ([entry]) => entry?.reason)

      const holding = (...ids: readonly (string | undefined)[]) =>
        updateReplica(space, { telemetryJson: { stepChecks: ids.map(id => id ?? '') } })

      yield* holding(step?.id)
      expect(yield* reason).toBe('next in line for a free Runner slot')

      yield* holding(step?.id, other?.id)
      expect(yield* reason).toBe(
        `next in line for a free Runner slot; the 3 compute slots of Runner "One-slot runner" are held by 3 Runs: ${loop}, ${loop} and ${loop}`
      )

      yield* holding(step?.id, step?.id)
      expect(yield* reason).toMatch(/the 3 compute slots of Runner "One-slot runner" are held by 2 Runs: /u)

      yield* holding(step?.id, 'a-step-of-no-lease')
      expect(yield* reason).toBe('next in line for a free Runner slot')

      // Its lease has ended since the Runner last reported, so its checks have too.
      yield* holding(step?.id, other?.id)
      yield* run(complete(other?.id ?? ''))
      expect(yield* reason).toBe('next in line for a free Runner slot')

      yield* run(limitReplica(space, 8, 2))
      expect(yield* run(queuedOf(waiting))).toMatchObject([
        { reason: expect.stringContaining('the 2 compute slots of Runner "One-slot runner" are held by 2 Runs') }
      ])
    })
  )

  it.live(
    'names the CPU contention and its reading while it throttles the compute work a queued Verification waits for',
    () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(limitReplica(space, 8, 2))
        yield* updateRunner(space, {
          appliedSettingsJson: {
            ioConcurrency: 8,
            computeConcurrency: 2,
            sandbox: 'host',
            dockerImage: null,
            checkHosts: [],
            checkDockerImage: null,
            checkRegistryImage: null,
            fullAccessAllowed: true
          }
        })
        const first = yield* run(verifying(space, hoursAgo(2), { resourceClass: 'compute' }))
        const second = yield* run(verifying(space, hoursAgo(1), { resourceClass: 'compute' }))

        expect(yield* run(runner(space).claim(createId(), undefined, { pool: 'compute' }))).toMatchObject({
          kind: 'verification',
          runId: first
        })
        expect((yield* run(queuedOf(second)))[0]?.hostPressure).toBeUndefined()

        yield* updateRunner(space, {
          problemsJson: [
            {
              code: 'host_overloaded',
              message: 'Processes outside the Runner contend for the host CPU.',
              fix: 'Stop or lower the competing workloads on the host, or wait for them to finish.',
              reading: 'other processes use 62% of the host CPU',
              startedAt: toDate(wallClockMillis()).toISOString()
            }
          ]
        })

        expect(yield* run(queuedOf(second))).toMatchObject([
          {
            reason: expect.stringMatching(
              new RegExp(`; the 1 compute slot of Runner "One-slot runner" is held by 1 Run: ${loop}$`, 'u')
            ),
            hostPressure:
              'Runner "One-slot runner" is online but holds back compute work because other processes contend for its host CPU (other processes use 62% of the host CPU)'
          }
        ])
      })
  )

  it.live('names memory pressure for a waiting check, and for a deploy only on a Runner that holds it back then', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)

      const older = {
        deploy: true,
        deployBesideSlots: true,
        deployFromRelease: true,
        deploySecrets: true,
        command: true,
        profile: true
      }

      yield* run(reports(space, older))
      yield* run(namesRunners(space, { production: [`${space.id}-runner`] }))
      const check = yield* run(verifying(space, hoursAgo(2), { resourceClass: 'compute' }))
      const deploy = yield* run(deployingTo(space, 'production'))
      const problem = { message: 'x', fix: 'x', startedAt: hoursAgo(1).toISOString() }
      const memory = { ...problem, code: 'memory_pressure', reading: '4% RAM free' } as const

      yield* updateReplica(space, { healthStatus: 'degraded', drainState: 'draining' })
      yield* updateRunner(space, { problemsJson: [memory] })

      expect((yield* run(queuedOf(check)))[0]?.hostPressure).toContain(
        'its host is under memory pressure (4% RAM free)'
      )
      expect((yield* run(queuedOf(deploy)))[0]?.hostPressure).toContain(
        'its host is under memory pressure (4% RAM free)'
      )

      yield* run(reports(space, { ...older, deployUnderMemoryPressure: true }))
      const [waiting] = yield* run(queuedOf(deploy))
      expect(waiting).toBeDefined()
      expect(waiting).not.toHaveProperty('unrunnable')
      expect(waiting).not.toHaveProperty('hostPressure')

      yield* updateRunner(space, { problemsJson: [memory, { ...problem, code: 'disk_low' }] })
      const [heldByDisk] = yield* run(queuedOf(deploy))
      expect(heldByDisk?.diskLow).toContain('its disk is low')
      expect(heldByDisk).not.toHaveProperty('hostPressure')

      yield* updateRunner(space, {
        problemsJson: [memory],
        updateDrainJson: { version: '0.176.1', since: '2026-12-26T22:50:00.000Z', until: '2026-12-26T23:20:00.000Z' }
      })
      const [heldByUpdate] = yield* run(queuedOf(deploy))
      expect(heldByUpdate?.updating).toContain('is draining to update to kitman 0.176.1')
      expect(heldByUpdate).not.toHaveProperty('hostPressure')
    })
  )

  it.live(
    'says that a check keeps being given back once its lease was lost several times in a row, until it runs',
    () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const checking = yield* run(verifying(space, hoursAgo(1), { resourceClass: 'compute' }))
        const { claim } = runner(space)

        const loseLease = Effect.gen(function* () {
          const claimed = yield* run(claim(createId(), undefined, { pool: 'compute' }))
          expect(claimed?.runId).toBe(checking)

          yield* run(
            Effect.flatMap(KitmanDb, db =>
              db
                .update(workUnits)
                .set({ leaseExpiresAt: hoursAgo(1) })
                .where(eq(workUnits.id, claimed?.id ?? ''))
            )
          )
        })

        yield* loseLease
        yield* loseLease
        expect((yield* run(queuedOf(checking)))[0]).not.toHaveProperty('givenBack')

        yield* loseLease
        const [place] = yield* run(queuedOf(checking))
        expect(place?.givenBack).toBe('Runners claimed it 3 times in a row and gave it back unfinished each time')

        yield* run(claim(createId(), undefined, { pool: 'compute' }))
        expect(yield* run(queuedOf(checking))).toEqual([])
      })
  )

  it.live('gives the slot of a Run that waits back, and queues it again for a slot once it has work', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(limitReplica(space, 1))
      const waiting = yield* run(openRun(space, hoursAgo(2)))
      yield* run(orchestrate(space, waiting))
      const queued = yield* run(openRun(space, hoursAgo(1)))
      yield* run(orchestrate(space, queued))

      const first = yield* run(runner(space).claim())
      expect(first).toMatchObject({ runId: waiting })
      expect(yield* run(runner(space).claim())).toBeUndefined()

      // Waiting on a pipeline, an approval or any other Event suspends the program.
      if (first?.orchestration === undefined) return yield* Effect.die('no orchestration')
      yield* run(withStep(store => store.suspend(leaseOf(first.orchestration))))

      expect(yield* run(runner(space).claim())).toMatchObject({ runId: queued })

      // The Event resumes it, with local work to do again.
      yield* run(orchestrate(space, waiting))

      expect(yield* run(queuedOf(waiting))).toMatchObject([
        {
          position: 1,
          reason: `next in line for a free Runner slot; the 1 io slot of Runner "One-slot runner" is held by 1 Run: ${loop}`
        }
      ])
    })
  )

  it.live('counts the Runs a draining Runner waits for in a private Team the waiting Run is not in, unnamed', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const elsewhere = yield* run(otherTeam(space))

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, space.teamId))
        )
      )

      const held = yield* run(openRun(space, hoursAgo(2)))
      yield* run(orchestrate(space, held))
      yield* run(runner(space).claim())
      const waiting = yield* run(openRun(space, hoursAgo(1), { teamId: elsewhere }))
      yield* run(orchestrate(space, waiting, elsewhere))

      yield* updateReplica(space, { drainState: 'draining' })
      yield* updateRunner(space, {
        updateDrainJson: { version: '0.14.2', since: '2026-11-28T15:13:00.000Z', until: '2026-11-28T15:43:00.000Z' }
      })

      expect(yield* run(queuedOf(waiting))).toMatchObject([
        {
          updating:
            'Runner "One-slot runner" is draining to update to kitman 0.14.2: it takes no work until 1 other Run finishes, or, for agent Steps, until 2026-11-28 15:43 UTC'
        }
      ])
    })
  )

  it.live('counts the Runs holding the slots a queued Run waits for in a private Team it is not in, unnamed', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const elsewhere = yield* run(otherTeam(space))

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, space.teamId))
        )
      )

      yield* run(limitReplica(space, 1))
      const held = yield* run(openRun(space, hoursAgo(2)))
      yield* run(orchestrate(space, held))
      yield* run(runner(space).claim())
      const waiting = yield* run(openRun(space, hoursAgo(1), { teamId: elsewhere }))
      yield* run(orchestrate(space, waiting, elsewhere))

      expect(yield* run(queuedOf(waiting))).toMatchObject([
        {
          position: 1,
          reason: 'next in line for a free Runner slot; the 1 io slot of Runner "One-slot runner" is held by 1 Run'
        }
      ])
    })
  )

  it.live('leaves a Step that waits on quota out of the work ahead of a Run', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)

      yield* stepPassingOver(space, [outOfQuota('pi', hoursAgo(-1))], { createdAt: hoursAgo(3) })
      const next = yield* stepPassingOver(space, [], { createdAt: hoursAgo(2) })
      const last = yield* stepPassingOver(space, [], { createdAt: hoursAgo(1) })

      expect(yield* run(queuedOf(next))).toMatchObject([{ position: 1, reason: 'next in line for a free Runner slot' }])
      expect(yield* run(queuedOf(last))).toMatchObject([{ position: 2 }])
    })
  )

  it.live('tells a Runner that measures without reading the Repository Profile that it lacks the Profile', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const measuring = yield* run(verifying(space, hoursAgo(1), { measure: true }))
      yield* run(reports(space, { measure: true, profile: false }))

      const outdated = {
        ...runner(space).claimant,
        harnesses: ['pi'],
        sandboxBackends: ['host'],
        measures: true,
        readsProfiles: false
      }

      expect(yield* run(queuedOf(measuring))).toMatchObject([
        { unrunnable: expect.stringContaining('does not run work that reads kitman.config.ts') }
      ])
      expect(yield* run(withStep(store => store.workWaitingOnRunner(outdated)))).toMatchObject([
        { runId: measuring, capability: 'profile' }
      ])
    })
  )

  it.live('tells a Runner of the work that waits on its version, while no online Runner can run it', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const plain = yield* run(verifying(space, hoursAgo(2)))
      const measuring = yield* run(verifying(space, hoursAgo(1), { measure: true }))
      const outdated = { ...runner(space).claimant, harnesses: ['pi'], sandboxBackends: ['host'], measures: false }

      const waiting = yield* run(withStep(store => store.workWaitingOnRunner(outdated)))

      expect(waiting).toMatchObject([{ runId: measuring, capability: 'measure' }])
      expect(waiting.map(work => work.runId)).not.toContain(plain)
      expect(yield* run(withStep(store => store.workWaitingOnRunner({ ...outdated, measures: true })))).toEqual([])

      yield* run(secondRunner(space, { measure: true }))

      expect(yield* run(withStep(store => store.workWaitingOnRunner(outdated)))).toEqual([])
    })
  )
})
