import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { mergeTurnResource } from '@kitman/core/resource-claim'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  kitVersions,
  kits,
  members,
  missionMembers,
  missions,
  organizations,
  questions,
  repoBindings,
  resourceClaims,
  runnerHarnessHolds,
  runnerReplicas,
  runnerWorkspaceAttachments,
  runners,
  runs,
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
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, sql } from 'drizzle-orm'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Schedule from 'effect/Schedule'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { insertAgentStepUnit, insertOrchestration } from './program-journal'
import { ProgramRunStore, ProgramRunStoreLive, type ClaimedOrchestration } from './program-run.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const runtime = ManagedRuntime.make(
  ProgramRunStoreLive.pipe(
    Layer.provideMerge(database),
    Layer.provide(TasksLive.pipe(Layer.provide(database))),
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
  } = {}
) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const runId = createId()

    yield* db.insert(runs).values({
      id: runId,
      workspaceId: space.id,
      teamId: options.teamId ?? space.teamId,
      loopId: loop,
      resourceVersion: 1,
      claimable: false,
      status: options.status ?? 'running',
      kitVersionId: options.kitVersionId ?? space.kitVersionId,
      kitBundleDigest: digestSha256(space.id, 'hex'),
      repoBindingId: space.repoBindingId,
      grantedCapabilities: ['verify', 'measure', 'ask'],
      ...(options.parent === undefined ? undefined : { parentRunId: options.parent, parentDeferredName: runId }),
      ...(options.taskId === undefined ? undefined : { taskId: options.taskId }),
      ...(options.input === undefined ? undefined : { inputJson: options.input }),
      ...(options.role === undefined ? undefined : { role: options.role }),
      triggerJson: {
        event: 'manual.requested',
        eventId: runId,
        occurredAt: createdAt.toISOString(),
        metadata: { requestedByUserId: 'user-1' }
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
    readonly choices?: NonNullable<ProgramStepLaunch['choices']>
    readonly cannotServe?: NonNullable<ProgramStepLaunch['cannotServe']>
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
      checkout: 'none',
      launchJson: {
        role: 'worker',
        agentId: 'worker',
        harness: options.harness ?? 'pi',
        prompt: 'Work',
        outputSchema: { type: 'object' },
        ...(options.timeoutMillis === undefined ? undefined : { timeoutMillis: options.timeoutMillis }),
        ...(options.applyChange === undefined ? undefined : { applyChange: options.applyChange }),
        ...(options.choices === undefined ? undefined : { choices: options.choices }),
        ...(options.cannotServe === undefined ? undefined : { cannotServe: options.cannotServe })
      },
      createdAt: now,
      updatedAt: now
    })
    yield* insertAgentStepUnit(db, {
      id: attemptId,
      workspaceId: space.id,
      teamId: space.teamId,
      runId,
      createdAt: now
    })

    return attemptId
  })

const runner = (
  space: Workspace,
  overrides: {
    readonly harnesses?: readonly string[]
    readonly measures?: boolean
    readonly teamIds?: readonly string[]
  } = {}
) => {
  const claimant = {
    workspaceId: space.id,
    teamIds: overrides.teamIds ?? [space.teamId],
    runnerId: `${space.id}-runner`,
    runnerReplicaId: `${space.id}-replica`,
    capacitySlot: 'slot-1',
    leaseDurationSeconds: 60,
    readsProfiles: true
  }

  const capabilities = { harnesses: overrides.harnesses ?? ['pi'], sandboxBackends: ['host'] }
  const measures = overrides.measures ?? true

  /** The claim a Runner's slot makes: the kinds in order, each until one gives a Work Unit. */
  const claim = (
    idempotencyKey: string = createId(),
    heldOnly?: boolean,
    takes: { readonly takesAgentSteps?: boolean; readonly takesVerifications?: boolean } = {}
  ) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      const order = yield* store.claimOrder({
        ...claimant,
        ...capabilities,
        measures,
        idempotencyKey,
        heldOnly,
        ...takes
      })

      const claims = {
        orchestration: store.claimOrchestration({ ...claimant, idempotencyKey, sandboxBackends: ['host'] }),
        agent_step: store.claimAgentStep({ ...claimant, ...capabilities, idempotencyKey }),
        finished_judgement: store.claimAgentStep({
          ...claimant,
          ...capabilities,
          idempotencyKey,
          finishedJudgement: true
        }),
        verification: store.claimVerification({ ...claimant, idempotencyKey, measures })
      }

      for (const kind of order) {
        const unit = yield* claims[kind]

        if (unit === undefined) continue

        if ('attempt' in unit) return { kind, id: unit.attempt.id, runId: unit.attempt.runId }

        if ('verification' in unit) return { kind, id: unit.verification.id, runId: unit.verification.runId, unit }

        return { kind, id: unit.id, runId: unit.runId, orchestration: unit }
      }

      return undefined
    })

  return { claimant, claim }
}

const limitReplica = (space: Workspace, maxConcurrentRuns: number) =>
  Effect.flatMap(KitmanDb, db =>
    db
      .update(runnerReplicas)
      .set({ capacityJson: { maxConcurrentRuns } })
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

/** The claim of the slot of `home`'s Runner once `sharePersonalRunner` made it personal: the id of what it takes. */
const personalRunner = (home: Workspace) => {
  const claimant = {
    workspaceId: home.id,
    teamIds: [],
    everyTeam: true,
    attached: true,
    personalOwnerUserId: 'user-1',
    runnerId: `${home.id}-runner`,
    runnerReplicaId: `${home.id}-replica`,
    capacitySlot: 'slot-1',
    leaseDurationSeconds: 60,
    readsProfiles: true,
    measures: true,
    harnesses: ['pi'],
    sandboxBackends: ['host']
  }

  const claim = Effect.gen(function* () {
    const store = yield* ProgramRunStore
    const idempotencyKey = createId()

    for (const kind of yield* store.claimOrder({ ...claimant, idempotencyKey })) {
      if (kind === 'verification') {
        const unit = yield* store.claimVerification({ ...claimant, idempotencyKey })

        if (unit !== undefined) return unit.verification.id
      }

      if (kind === 'agent_step') {
        const unit = yield* store.claimAgentStep({ ...claimant, idempotencyKey })

        if (unit !== undefined) return unit.attempt.id
      }
    }

    return undefined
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

/** A Run whose program started `measure` or a check and is waiting for it, its orchestration suspended. */
const verifying = (
  space: Workspace,
  createdAt: Date,
  options: { readonly measure?: true; readonly parent?: string } = {}
) =>
  Effect.gen(function* () {
    const runId = yield* openRun(space, createdAt, options)
    const name = createId()
    yield* orchestrate(space, runId)
    yield* program(space, (store, lease) =>
      store.startVerification(lease, {
        step: name,
        deferredName: `verify/${name}`,
        ...(options.measure === undefined
          ? { suggested: [{ name: 'unit-tests', command: 'bun test' }] }
          : { measure: { plan, samples: 3, calibrate: true } })
      })
    )

    return runId
  })

const queuedOf = (runId: string) =>
  withStep(store => Effect.map(store.waiting(runId), waiting => waiting.filter(entry => entry.kind === 'queue')))

/** Has the Workspace's Runner report kitman `version`. */
const runsKitman = (space: Workspace, version: string) =>
  Effect.flatMap(KitmanDb, db =>
    db
      .update(runners)
      .set({ reportedVersion: version })
      .where(eq(runners.id, `${space.id}-runner`))
  )

/** Another online Runner of the Workspace, for every Team, with `capabilities` on top of the first one's. */
const secondRunner = (
  space: Workspace,
  capabilities: {
    readonly measure?: boolean
    readonly applyChange?: boolean
    readonly harnesses?: readonly string[]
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

/** Gives each of `count` running Runs a queued agent Step whose lease ran out on the Workspace's replica a minute ago. */
const expiredLeases = (space: Workspace, count: number) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const expiredAt = toDate(wallClockMillis() - 60_000)

    for (let index = 0; index < count; index++) {
      const attemptId = yield* agentStep(space, yield* openRun(space, hoursAgo(1)))

      yield* db
        .update(workUnits)
        .set({
          leaseOwnerId: `${space.id}-runner`,
          leaseRunnerReplicaId: `${space.id}-replica`,
          leaseId: createId(),
          capacitySlot: 'slot-1',
          leaseExpiresAt: expiredAt,
          lastHeartbeatAt: hoursAgo(1)
        })
        .where(eq(workUnits.id, attemptId))
    }
  })

/**
 * What `effect` gives and the rows of `work_units` it reads, in a transaction rolled back after it. Postgres plans it
 * with statistics of what the test inserted, as it would a production claim, rather than with none.
 */
const measuredRolledBack = <A, E, R>(space: Workspace, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const rolledBack = Symbol('rolled back')
    let measured: { readonly value: A; readonly workUnitRowsRead: number } | undefined

    yield* db.execute(sql`ANALYZE ${workUnits}, ${stepAttempts}, ${runs}`)

    const read = Effect.map(
      db
        .select({
          rows: sql<number>`(
            SELECT coalesce(sum(seq_tup_read + coalesce(idx_tup_fetch, 0)), 0)
            FROM pg_stat_xact_user_tables WHERE relname = 'work_units'
          )`.mapWith(Number)
        })
        .from(organizations)
        .where(eq(organizations.id, space.id)),
      ([row]) => row?.rows ?? 0
    )

    yield* db
      .transaction(() =>
        Effect.gen(function* () {
          // Other files' sweeps of expired leases share the database. Holding the Workspace's Work Units waits out a
          // sweep that has them and keeps the next from locking them mid-claim, which would leave the claim nothing.
          yield* db
            .select({ id: workUnits.id })
            .from(workUnits)
            .where(eq(workUnits.workspaceId, space.id))
            .for('update')

          const before = yield* read
          const value = yield* effect

          measured = { value, workUnitRowsRead: (yield* read) - before }

          return yield* Effect.fail(rolledBack)
        })
      )
      .pipe(
        Effect.catchIf(
          error => error === rolledBack,
          () => Effect.void
        )
      )

    if (measured === undefined) return yield* Effect.die('the measured claim did not run')

    return measured
  })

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

  it.live("gives a Child Run's Steps every answer to its lineage's agent and program Questions", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const build = yield* run(openRun(space, hoursAgo(3)))
      const reviewRun = yield* run(openRun(space, hoursAgo(2), { parent: build }))
      const unrelated = yield* run(openRun(space, hoursAgo(1)))

      const asked = (
        runId: string,
        prompt: string,
        answer?: { readonly value: string; readonly byDefault?: true },
        options: { readonly program?: true } = {}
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

      yield* run(asked(build, 'How do we get Rune?', { value: 'Leave Rune out' }))
      yield* run(asked(reviewRun, 'Which port?', { value: 'Allow github.com', byDefault: true }))
      yield* run(asked(build, 'Still open?'))
      yield* run(asked(build, 'Build again?', { value: 'Leave Rune out' }, { program: true }))
      yield* run(asked(unrelated, 'Elsewhere?', { value: 'Leave Rune out' }))

      for (const index of Array.from({ length: 25 }, (_, at) => at))
        yield* run(asked(reviewRun, `Round ${index}?`, { value: 'Leave Rune out' }))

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

  it.live("keeps a finished Run's Judgement its slot for a Verification a process at its cap would not claim", () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const finished = yield* run(openRun(space, hoursAgo(5), { status: 'completed' }))
      const judgement = yield* run(agentStep(space, finished, { deferredName: 'judgement/final' }))
      const { claimant, claim } = runner(space)
      const capabilities = { harnesses: ['pi'], sandboxBackends: ['host'], measures: true }

      expect(yield* run(claim())).toMatchObject({ kind: 'finished_judgement', id: judgement })
      const lease = yield* run(stepLease(judgement))
      yield* run(verifying(space, hoursAgo(1)))
      yield* run(limitReplica(space, 1))

      const yields = (options?: { readonly takesVerifications?: boolean }) =>
        run(
          withStep(store =>
            store.yieldFinishedJudgement(lease, Effect.succeed({ ...claimant, ...capabilities }), options)
          )
        )

      expect(yield* yields({ takesVerifications: false })).toBe(false)
      expect(yield* run(attemptRow(judgement))).toMatchObject({ status: 'waiting' })
      expect(yield* yields()).toBe(true)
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

  it.live('hands a claim that takes no agent Steps the queued verification behind an older agent Step', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const step = yield* run(agentStep(space, yield* run(openRun(space, hoursAgo(3)))))
      yield* run(verifying(space, hoursAgo(1)))
      const { claim } = runner(space)

      expect((yield* run(claim(createId(), undefined, { takesAgentSteps: false })))?.kind).toBe('verification')
      expect((yield* run(claim()))?.id).toBe(step)
    })
  )

  it.live('hands a retried claim the agent Step it already holds, though the retry takes no agent Steps', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const step = yield* run(agentStep(space, yield* run(openRun(space, hoursAgo(3)))))
      yield* run(verifying(space, hoursAgo(1)))
      const { claim } = runner(space)
      const key = createId()

      expect((yield* run(claim(key)))?.id).toBe(step)
      expect((yield* run(claim(key, undefined, { takesAgentSteps: false })))?.id).toBe(step)
      expect((yield* run(claim(key, true, { takesAgentSteps: false, takesVerifications: false })))?.id).toBe(step)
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
        const shepherd = yield* run(openRun(space, hoursAgo(1), { input: { changeRequestId: 'change-request-1' } }))
        const going = yield* run(openRun(space, hoursAgo(0.5), { taskId: yield* run(task(4)) }))

        for (const runId of [untracked, normal, urgent, shepherd]) yield* run(orchestrate(space, runId))
        yield* run(agentStep(space, going))

        const { claim } = runner(space)
        const claimed = []

        for (let turn = 0; turn < 5; turn++) claimed.push((yield* run(claim()))?.runId)

        expect(claimed).toEqual([going, shepherd, urgent, normal, untracked])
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

        expect(before).toMatchObject([
          {
            position: 2,
            slotByAgingAt: toDate(queuedAt.getTime() + 40 * 60_000).toISOString()
          }
        ])

        // Queue and settle Runs inside a private Team, private Mission, and private Vision.
        yield* run(served(space, 36, 1, { teamId: privateTeam }))

        const privateQueuedAt = hoursAgo(1 / 6)
        let privateTeamRun = ''

        for (let index = 0; index < 4; index++) {
          const teamRun = yield* run(openRun(space, hoursAgo(1), { teamId: privateTeam }))
          yield* run(orchestrate(space, teamRun, privateTeam, index === 0 ? privateQueuedAt : undefined))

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
          yield* run(orchestrate(space, missionRun))

          const visionRun = yield* run(openRun(space, hoursAgo(1)))
          yield* run(withContext(visionRun, 'vision', privateVision))
          yield* run(orchestrate(space, visionRun))
        }

        const afterAsOutsider = yield* run(
          queuedOf(untracked).pipe(Effect.provideService(TeamReader, { person: outsider }))
        )

        expect(afterAsOutsider[0]?.slotByAgingAt).toBe(before[0]?.slotByAgingAt)

        // An insider sees the same 40 min bound on the public Run, matching what the Runner claims by.
        const afterAsInsider = yield* run(
          queuedOf(untracked).pipe(Effect.provideService(TeamReader, { person: insider }))
        )

        expect(afterAsInsider[0]?.slotByAgingAt).toBe(before[0]?.slotByAgingAt)

        // A private Team's Run counts public + its own private Team (6 queued, 72 served -> 60 min), never private
        // Missions or Visions, so a member of that Team alone and an insider see the exact same bound.
        const expectedPrivateSlot = toDate(privateQueuedAt.getTime() + 60 * 60_000).toISOString()

        const privateAsTeamMember = yield* run(
          queuedOf(privateTeamRun).pipe(Effect.provideService(TeamReader, { person: teamOnlyMember }))
        )

        const privateAsInsider = yield* run(
          queuedOf(privateTeamRun).pipe(Effect.provideService(TeamReader, { person: insider }))
        )

        expect(privateAsTeamMember[0]?.slotByAgingAt).toBe(expectedPrivateSlot)
        expect(privateAsInsider[0]?.slotByAgingAt).toBe(expectedPrivateSlot)

        // Once the public Run has waited 50 min (past its 40 min bound, below the 66 min 40 s Workspace-wide count),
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

        // A private Team's own overdue Run (5 queued, 72 served -> 50 min bound; waited 55 min) is shown first to a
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
            /^behind 1 Run of a more urgent Task; aging gives it the next free slot in (29|30) min$/
          ),
          slotByAgingAt: toDate(queuedAt.getTime() + 40 * 60_000).toISOString()
        }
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

  it.live('serves a Release, its Child Runs and a Shepherd holding the merge turn ahead of every Build', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const task = yield* run(taskBoard(space))
      const urgentTask = yield* run(task(1))

      const build = yield* run(openRun(space, hoursAgo(9), { taskId: urgentTask }))
      yield* run(agentStep(space, build))
      const newBuild = yield* run(openRun(space, hoursAgo(8), { taskId: urgentTask }))
      yield* run(orchestrate(space, newBuild))

      const waitingShepherd = yield* run(
        openRun(space, hoursAgo(7), { input: { changeRequestId: 'change-request-2' } })
      )

      yield* run(orchestrate(space, waitingShepherd))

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

      expect(claims).toEqual([release, deploy, merging, build, waitingShepherd, newBuild])
    })
  )

  it.live('shows a queued Run its place in the queue and what is ahead of it, and moves it up as work is claimed', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      const task = yield* run(taskBoard(space))

      const normal = yield* run(openRun(space, hoursAgo(5), { taskId: yield* run(task(3)) }))
      const urgent = yield* run(openRun(space, hoursAgo(2), { taskId: yield* run(task(1)) }))
      const shepherd = yield* run(openRun(space, hoursAgo(1), { input: { changeRequestId: 'change-request-1' } }))
      const going = yield* run(openRun(space, hoursAgo(0.5)))
      const queuedFrom = wallClockMillis()

      // A millisecond apart: queued in the same one, `normal` would never be overdue before `urgent`.
      for (const [index, runId] of [normal, urgent, shepherd].entries())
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
            'behind 1 Run already in progress, 1 Run finishing a ChangeRequest, 1 Run of a more urgent Task, moving up in 5 h as it waits'
        }
      ])
      expect(yield* queued(shepherd)).toMatchObject([{ rank: 'finishing', position: 2 }])

      yield* run(runner(space).claim())

      expect(yield* queued(going)).toEqual([])
      expect(yield* queued(normal)).toMatchObject([
        {
          position: 3,
          reason: 'behind 1 Run finishing a ChangeRequest, 1 Run of a more urgent Task, moving up in 5 h as it waits'
        }
      ])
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

        const { claim } = personalRunner(home)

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

  it.live('keeps an applyChange Step for a Runner that applies changes, and says so where none is online', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(runsKitman(space, '0.13.4'))
      const runId = yield* run(openRun(space, hoursAgo(1)))
      yield* run(agentStep(space, runId, { applyChange: { revision: 'a'.repeat(40) } }))
      const outdated = { ...runner(space).claimant, harnesses: ['pi'], sandboxBackends: ['host'], measures: true }
      const order = { ...outdated, idempotencyKey: createId() }

      expect(yield* run(withStep(store => store.claimOrder(order)))).toEqual([])
      expect(yield* run(withStep(store => store.claimOrder({ ...order, appliesChanges: true })))).toEqual([
        'agent_step'
      ])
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
          reason: `next in line for a free Runner slot; the 1 slot of Runner "One-slot runner" is held by 1 Run: ${loop}`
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
            capacityJson: { maxConcurrentRuns: 3 },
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
          reason: `next in line for a free Runner slot; the 1 slot of Runner "One-slot runner" is held by 1 Run: ${loop}`
        }
      ])

      yield* run(secondReplica('accepting'))
      yield* updateReplica(space, { drainState: 'draining' })

      expect(yield* run(queuedOf(waiting))).toMatchObject([
        { position: 1, reason: 'next in line for a free Runner slot' }
      ])
    })
  )

  it.live('names the Runs holding the Verification slots a queued Verification waits for', () =>
    Effect.gen(function* () {
      const space = yield* run(workspace)
      yield* run(limitReplica(space, 8))
      yield* updateRunner(space, {
        appliedSettingsJson: {
          concurrency: 8,
          verificationConcurrency: 1,
          sandbox: 'host',
          dockerImage: null,
          checkHosts: [],
          checkDockerImage: null,
          checkRegistryImage: null,
          fullAccessAllowed: true
        }
      })
      const first = yield* run(verifying(space, hoursAgo(2)))
      const second = yield* run(verifying(space, hoursAgo(1)))

      expect(yield* run(runner(space).claim())).toMatchObject({ kind: 'verification', runId: first })

      expect(yield* run(queuedOf(second))).toMatchObject([
        {
          reason: expect.stringMatching(
            new RegExp(`; the 1 Verification slot of Runner "One-slot runner" is held by 1 Run: ${loop}$`, 'u')
          )
        }
      ])
    })
  )

  it.live(
    'names the CPU contention and its reading while it throttles the checks a queued Verification waits for',
    () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        yield* run(limitReplica(space, 8))
        yield* updateRunner(space, {
          appliedSettingsJson: {
            concurrency: 8,
            verificationConcurrency: 2,
            sandbox: 'host',
            dockerImage: null,
            checkHosts: [],
            checkDockerImage: null,
            checkRegistryImage: null,
            fullAccessAllowed: true
          }
        })
        const first = yield* run(verifying(space, hoursAgo(2)))
        const second = yield* run(verifying(space, hoursAgo(1)))

        expect(yield* run(runner(space).claim())).toMatchObject({ kind: 'verification', runId: first })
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
              new RegExp(`; the 1 Verification slot of Runner "One-slot runner" is held by 1 Run: ${loop}$`, 'u')
            ),
            hostPressure:
              'Runner "One-slot runner" is online but holds back checks because other processes contend for its host CPU (other processes use 62% of the host CPU)'
          }
        ])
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
          reason: `next in line for a free Runner slot; the 1 slot of Runner "One-slot runner" is held by 1 Run: ${loop}`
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
          reason: 'next in line for a free Runner slot; the 1 slot of Runner "One-slot runner" is held by 1 Run'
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
  it.live(
    "reads the Workspace's settled Work Units a few times a claim, not once for each of its many expired leases",
    () =>
      Effect.gen(function* () {
        const space = yield* run(workspace)
        const candidates = 100
        const settled = 400
        const { claim } = runner(space)

        yield* run(expiredLeases(space, candidates))
        const withoutSettled = yield* run(measuredRolledBack(space, claim()))
        yield* run(served(space, settled, 1))
        const withSettled = yield* run(measuredRolledBack(space, claim()))

        expect(withoutSettled.value?.kind).toBe('agent_step')
        expect(withSettled.value?.kind).toBe('agent_step')
        // Counting the queue once per claim reads each settled Work Unit once for each query of the claim; counting it
        // for every candidate reads it once for each of the 100 candidates.
        expect((withSettled.workUnitRowsRead - withoutSettled.workUnitRowsRead) / settled).toBeLessThan(candidates / 4)
      }),
    { timeout: 120_000 }
  )
})
