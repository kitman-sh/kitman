import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  createId,
  journalSuccess,
  RunDisplayStates,
  type LatestLoopRuns,
  type GraphlessRunList,
  type RunDisplayState,
  type RunList,
  type RunStatus,
  type VerifyRequest
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  changeRequests,
  changeRequestTasks,
  kitBundles,
  kitVersions,
  missionMembers,
  missions,
  organizations,
  teamMembers,
  teams,
  users,
  visionMembers,
  visions,
  questions,
  repoBindings,
  runArtifacts,
  runJournalActivities,
  runJournalClocks,
  runnerReplicas,
  runners,
  runs,
  runVerifications,
  stepAttempts,
  taskRelations,
  workUnits
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { eq, inArray, sql } from 'drizzle-orm'
import { DefaultServices, EffectLogger, make as makeDrizzle } from 'drizzle-orm/effect-postgres'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schedule from 'effect/Schedule'
import { KitmanDb } from './db'
import { insertOrchestration } from './program-journal'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { runDisplays } from './run-displays'
import { runGraphsOf } from './run-graph'
import { RunOperations, RunOperationsLive, type RunOperationsValue } from './run-operations'
import { runFromRow } from './run.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `run-list-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const otherWorkspaceId = `${id}-other-workspace`

const p1 = `${id}-p1`

const p2 = `${id}-p2`

const taskId = `${id}-task`

const started = wallClockMillis() - 3_600_000

/** One top-level Run per display state, oldest first; only P1 has an online Runner. */
const seeded: readonly {
  readonly state: RunDisplayState
  readonly status: RunStatus
  readonly teamId?: string
  readonly loopId?: string
  readonly taskId?: string
  readonly requestedBy?: string
  readonly paused?: boolean
}[] = [
  { state: 'failed', status: 'failed', teamId: p2 },
  { state: 'stopped', status: 'canceled', teamId: p2 },
  { state: 'succeeded', status: 'completed', teamId: p1, taskId },
  { state: 'partial', status: 'completed' },
  { state: 'blocked', status: 'pending' },
  { state: 'queued', status: 'pending', teamId: p1, requestedBy: 'ada' },
  { state: 'running', status: 'running', teamId: p1, loopId: 'review', requestedBy: 'ada' },
  { state: 'needs_you', status: 'running' },
  { state: 'paused', status: 'running', paused: true }
]

const outputsLoop = `${id}-outputs`

const parentsLoop = `${id}-parents`

const notAligned = {
  verdict: 'not_aligned',
  reasons: ['Skipped the tests'],
  intentVersion: 1,
  judgedAt: '2026-10-09T12:00:00.000Z'
} as const

const unsettledOutputs: readonly {
  readonly output: JsonValue
  readonly state: RunDisplayState
  readonly alignment?: typeof notAligned
}[] = [
  { output: { settled: false, unsettled: ['f1: still open'] }, state: 'partial' },
  { output: { unsettled: [1, 'f2: still open'] }, state: 'partial' },
  { output: { settled: true, unsettled: [] }, state: 'succeeded' },
  { output: { unsettled: 'none' }, state: 'succeeded' },
  { output: { unsettled: [1] }, state: 'succeeded' },
  { output: 'done', state: 'succeeded' },
  { output: { revision: 'abc' }, state: 'succeeded' },
  { output: 'done', alignment: notAligned, state: 'succeeded' },
  { output: { unsettled: ['f3: still open'] }, alignment: notAligned, state: 'partial' }
]

const releaseOutputs: readonly { readonly output: JsonValue; readonly state: RunDisplayState }[] = [
  { output: { status: 'gate_failed', reason: 'The checks fail at abc: test', revision: 'abc' }, state: 'failed' },
  { output: { status: 'published', tag: '1.0.0' }, state: 'succeeded' },
  { output: { status: 'nothing_to_release', reason: 'Nothing merged' }, state: 'partial' },
  { output: { status: 'released', repositories: [{ name: 'acme/web', tag: '1.0.0' }] }, state: 'succeeded' },
  { output: { status: 'published' }, state: 'failed' },
  { output: { status: 123 }, state: 'failed' },
  { output: 'done', state: 'failed' }
]

const runIdOf = (state: RunDisplayState) => `${id}-${state}`

const nestedWorkspaceId = `${id}-nested-workspace`

const nestedTeamId = `${id}-nested-team`

const privateTeamId = `${id}-private-team`

const outsiderId = `${id}-outsider`

const memberId = `${id}-member`

const nestedId = (name: string) => `${id}-nested-${name}`

const createdAtOf = (index: number) => toDate(started + index * 60_000)

const runRow = (input: {
  readonly id: string
  readonly workspaceId: string
  readonly status: RunStatus
  readonly createdAt: Date
  readonly teamId?: string | undefined
  readonly loopId?: string | undefined
  readonly taskId?: string | undefined
  readonly parentRunId?: string
  readonly parentDeferredName?: string
  readonly requestedBy?: string | undefined
  readonly input?: JsonValue
  readonly output?: JsonValue
  readonly alignment?: typeof notAligned
  readonly paused?: boolean
  readonly kitBundleDigest?: string
  readonly kitVersionId?: string
}) => ({
  id: input.id,
  workspaceId: input.workspaceId,
  teamId: input.teamId ?? null,
  taskId: input.taskId ?? null,
  parentRunId: input.parentRunId ?? null,
  parentDeferredName: input.parentDeferredName ?? null,
  loopId: input.loopId ?? 'build',
  resourceVersion: 1,
  status: input.status,
  claimable: false,
  triggerJson: {
    event: 'manual.requested',
    eventId: `${input.id}-event`,
    occurredAt: input.createdAt.toISOString(),
    metadata: input.requestedBy === undefined ? {} : { requestedByUserId: input.requestedBy }
  },
  stateJson: { stepStates: [], resultMetadata: {} },
  ...(input.input === undefined ? undefined : { inputJson: input.input }),
  outputJson: input.output ?? null,
  ...(input.alignment === undefined ? undefined : { alignmentJson: input.alignment }),
  pausedAt: input.paused === true ? input.createdAt : null,
  kitBundleDigest: input.kitBundleDigest ?? null,
  kitVersionId: input.kitVersionId ?? null,
  createdAt: input.createdAt,
  updatedAt: input.createdAt
})

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const hostId = `${id}-host`
  const agentId = `${id}-agent`

  for (const workspace of [workspaceId, otherWorkspaceId])
    yield* db.insert(organizations).values({ id: workspace, name: workspace, slug: workspace, createdAt: now })
  yield* seedTeam(db, { workspaceId, teamId: `${id}-team`, key: 'LST' })
  yield* db.insert(teams).values(
    [p1, p2].map(teamId => ({
      id: teamId,
      organizationId: workspaceId,
      name: teamId,
      createdAt: now,
      updatedAt: now
    }))
  )
  yield* seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'LST', number: 1 })
  yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: agentId,
    name: 'runner',
    hostId,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: `${id}-runner`,
    workspaceId,
    agentIdentityId: agentId,
    scopeKind: 'team',
    scopeTeamId: p1,
    name: 'P1 runner',
    status: 'active',
    capabilitiesJson: {
      harnesses: [],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {}
    },
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: `${id}-replica`,
    workspaceId,
    runnerId: `${id}-runner`,
    name: 'replica',
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })

  yield* db.insert(runs).values([
    ...seeded.map((entry, index) =>
      runRow({ ...entry, id: runIdOf(entry.state), workspaceId, createdAt: createdAtOf(index) })
    ),
    runRow({
      id: `${id}-child`,
      workspaceId,
      status: 'failed',
      parentRunId: runIdOf('partial'),
      createdAt: createdAtOf(seeded.length)
    }),
    ...unsettledOutputs.map((entry, index) =>
      runRow({
        id: `${id}-output-${index}`,
        workspaceId: otherWorkspaceId,
        status: 'completed',
        loopId: outputsLoop,
        output: entry.output,
        ...(entry.alignment === undefined ? undefined : { alignment: entry.alignment }),
        createdAt: createdAtOf(seeded.length + 1 + index)
      })
    ),
    runRow({
      id: `${id}-parent`,
      workspaceId: otherWorkspaceId,
      status: 'completed',
      loopId: parentsLoop,
      createdAt: createdAtOf(seeded.length + 1 + unsettledOutputs.length)
    }),
    runRow({
      id: `${id}-settled-parent`,
      workspaceId: otherWorkspaceId,
      status: 'completed',
      loopId: parentsLoop,
      createdAt: createdAtOf(seeded.length + 2 + unsettledOutputs.length)
    }),
    runRow({
      id: `${id}-rebuilt-parent`,
      workspaceId: otherWorkspaceId,
      status: 'completed',
      loopId: parentsLoop,
      createdAt: createdAtOf(seeded.length + 5 + unsettledOutputs.length)
    }),
    runRow({
      id: `${id}-renumbered-parent`,
      workspaceId: otherWorkspaceId,
      status: 'completed',
      loopId: parentsLoop,
      createdAt: createdAtOf(seeded.length + 8 + unsettledOutputs.length)
    }),
    runRow({ id: `${id}-elsewhere`, workspaceId: otherWorkspaceId, status: 'failed', createdAt: now }),
    ...releaseOutputs.map((entry, index) =>
      runRow({
        id: `${id}-release-${index}`,
        workspaceId: otherWorkspaceId,
        status: 'completed',
        loopId: 'release',
        output: entry.output,
        createdAt: createdAtOf(seeded.length + 20 + unsettledOutputs.length + index)
      })
    )
  ])
  yield* db.insert(runs).values(
    [
      { step: 'rebuild:1', output: { settled: false, unsettled: ['f3: settled later'] } },
      { step: 'rebuild:2', output: { settled: true, unsettled: [] } }
    ].map(({ step, output }, index) =>
      runRow({
        id: `${id}-${step}`,
        workspaceId: otherWorkspaceId,
        status: 'completed',
        parentRunId: `${id}-rebuilt-parent`,
        parentDeferredName: `call/${step}`,
        input: { changeRequestId: `${id}-cr`, land: false },
        output,
        createdAt: createdAtOf(seeded.length + 6 + unsettledOutputs.length + index)
      })
    )
  )
  // A numeric ChangeRequest id names no ChangeRequest, so it supersedes no Child Run.
  yield* db.insert(runs).values(
    [
      { step: 'renumber:1', changeRequestId: '123', output: { settled: false, unsettled: ['f4: still open'] } },
      { step: 'renumber:2', changeRequestId: 123, output: { settled: true, unsettled: [] } }
    ].map(({ step, changeRequestId, output }, index) =>
      runRow({
        id: `${id}-${step}`,
        workspaceId: otherWorkspaceId,
        status: 'completed',
        parentRunId: `${id}-renumbered-parent`,
        parentDeferredName: `call/${step}`,
        input: { changeRequestId },
        output,
        createdAt: createdAtOf(seeded.length + 9 + unsettledOutputs.length + index)
      })
    )
  )
  yield* db.insert(runs).values(
    runRow({
      id: `${id}-errand`,
      workspaceId: otherWorkspaceId,
      status: 'completed',
      parentRunId: `${id}-parent`,
      parentDeferredName: 'call/errand',
      output: { status: 'handed_to_build' },
      createdAt: createdAtOf(seeded.length + 3 + unsettledOutputs.length)
    })
  )
  yield* db.insert(runs).values([
    runRow({
      id: `${id}-grandchild`,
      workspaceId: otherWorkspaceId,
      status: 'completed',
      parentRunId: `${id}-errand`,
      output: { settled: false, unsettled: ['f2: left below'] },
      createdAt: createdAtOf(seeded.length + 4 + unsettledOutputs.length)
    }),
    runRow({
      id: `${id}-settled-child`,
      workspaceId: otherWorkspaceId,
      status: 'completed',
      parentRunId: `${id}-settled-parent`,
      output: { settled: true, unsettled: [] },
      createdAt: createdAtOf(seeded.length + 4 + unsettledOutputs.length)
    })
  ])
  yield* db.insert(workUnits).values({
    id: `${id}-orchestration`,
    workspaceId,
    teamId: p1,
    runId: runIdOf('running'),
    kind: 'orchestration',
    status: 'suspended',
    leaseAttempt: 1
  })
  yield* db.insert(runJournalActivities).values({
    runId: runIdOf('needs_you'),
    name: 'ask/scope',
    attempt: 1,
    exitJson: journalSuccess(null)
  })
  yield* db.insert(questions).values({
    id: `${id}-question`,
    workspaceId,
    runId: runIdOf('needs_you'),
    stepKey: 'scope',
    waitId: `${id}-wait`,
    deferredName: 'ask/scope',
    prompt: 'Which scope?',
    responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true }
  })
})

/** Runs that wait on a Child Run, or a Run below one, asking a person; a Runner is online and has claimed each top. */
const seedNested = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const agentId = nestedId('agent')
  let order = 0

  const nested = (
    name: string,
    status: RunStatus,
    fields: { readonly loopId: string; readonly parent?: string; readonly teamId?: string }
  ) =>
    runRow({
      id: nestedId(name),
      workspaceId: nestedWorkspaceId,
      teamId: fields.teamId ?? nestedTeamId,
      status,
      loopId: fields.loopId,
      ...(fields.parent === undefined
        ? undefined
        : { parentRunId: nestedId(fields.parent), parentDeferredName: `call/${name}` }),
      createdAt: createdAtOf(100 + order++)
    })

  const asks = (name: string, prompt: string) => ({
    id: nestedId(`${name}-question`),
    workspaceId: nestedWorkspaceId,
    runId: nestedId(name),
    stepKey: 'implement',
    waitId: nestedId(`${name}-wait`),
    prompt,
    responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true }
  })

  yield* db
    .insert(organizations)
    .values({ id: nestedWorkspaceId, name: nestedWorkspaceId, slug: nestedWorkspaceId, createdAt: now })
  yield* db.insert(teams).values([
    { id: nestedTeamId, organizationId: nestedWorkspaceId, name: nestedTeamId, createdAt: now, updatedAt: now },
    {
      id: privateTeamId,
      organizationId: nestedWorkspaceId,
      name: privateTeamId,
      visibility: 'private',
      createdAt: now,
      updatedAt: now
    }
  ])
  yield* db.insert(agentHosts).values({ id: nestedId('host'), createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: agentId,
    name: 'runner',
    hostId: nestedId('host'),
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId: nestedWorkspaceId }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: nestedId('runner'),
    workspaceId: nestedWorkspaceId,
    agentIdentityId: agentId,
    scopeKind: 'team',
    scopeTeamId: nestedTeamId,
    name: 'Nested runner',
    status: 'active',
    capabilitiesJson: {
      harnesses: [],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {}
    },
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: nestedId('replica'),
    workspaceId: nestedWorkspaceId,
    runnerId: nestedId('runner'),
    name: 'replica',
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })

  const tops = ['plan', 'build', 'deep-plan', 'settled-plan', 'answered-plan', 'guarded-plan']

  yield* db
    .insert(runs)
    .values([
      nested('plan', 'running', { loopId: 'plan' }),
      nested('build', 'running', { loopId: 'build' }),
      nested('deep-plan', 'running', { loopId: 'plan' }),
      nested('settled-plan', 'running', { loopId: 'plan' }),
      nested('answered-plan', 'running', { loopId: 'plan' }),
      nested('guarded-plan', 'running', { loopId: 'plan' })
    ])
  yield* db
    .insert(runs)
    .values([
      nested('build:output-limits', 'running', { loopId: 'build', parent: 'plan' }),
      nested('review', 'running', { loopId: 'review', parent: 'build' }),
      nested('build:deep', 'running', { loopId: 'build', parent: 'deep-plan' }),
      nested('build:settled', 'completed', { loopId: 'build', parent: 'settled-plan' }),
      nested('build:answered', 'running', { loopId: 'build', parent: 'answered-plan' }),
      nested('build:guarded', 'running', { loopId: 'build', parent: 'guarded-plan', teamId: privateTeamId })
    ])
  yield* db
    .insert(runs)
    .values([
      nested('review:deep', 'running', { loopId: 'review', parent: 'build:deep' }),
      nested('review:settled', 'running', { loopId: 'review', parent: 'build:settled' })
    ])
  yield* db.insert(runJournalActivities).values(
    [
      ['plan', 'build:output-limits'],
      ['build', 'review'],
      ['deep-plan', 'build:deep'],
      ['answered-plan', 'build:answered']
    ].map(([top, child]) => ({
      runId: nestedId(top ?? ''),
      name: `call/${child}`,
      attempt: 1,
      exitJson: journalSuccess(null)
    }))
  )
  yield* db.insert(questions).values([
    {
      ...asks('build:output-limits', 'Which output limit?'),
      options: ['4,000', '8,000'],
      optionDescriptionsJson: { '4,000': 'Fits every Harness.' },
      recommended: '4,000',
      recommendationReason: 'No Output came near it.'
    },
    asks('review', 'Is this finding a blocker?'),
    asks('review:deep', 'Keep the old flag?'),
    asks('review:settled', 'Left behind?'),
    asks('build:answered', 'Which branch?'),
    asks('build:guarded', 'Which secret plan?')
  ])
  yield* db.insert(workUnits).values(
    tops.map(top => ({
      id: nestedId(`${top}-orchestration`),
      workspaceId: nestedWorkspaceId,
      teamId: nestedTeamId,
      runId: nestedId(top),
      kind: 'orchestration' as const,
      status: 'suspended' as const,
      leaseAttempt: 1
    }))
  )
})

const typicalWorkspaceId = `${id}-typical-workspace`

const typicalLoop = `${id}-typical`

const typicalId = (name: string) => `${id}-typical-${name}`

/** One Loop's Runs, oldest first, each but the pending program Run with a journaled Step; and a newer Run of another Loop. */
const typicalRuns: readonly { readonly name: string; readonly status: RunStatus; readonly loopId?: string }[] = [
  { name: 'old-0', status: 'completed' },
  { name: 'old-1', status: 'completed' },
  { name: 'failed', status: 'failed' },
  { name: 'mid', status: 'completed' },
  { name: 'pending', status: 'pending' },
  { name: 'new-a', status: 'completed' },
  { name: 'stopped', status: 'canceled' },
  { name: 'new-b', status: 'completed' },
  { name: 'other-loop', status: 'completed', loopId: 'build' }
]

const seedTypical = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  const kitBundleDigest = digestSha256(typicalLoop, 'hex')

  yield* db
    .insert(organizations)
    .values({ id: typicalWorkspaceId, name: typicalWorkspaceId, slug: typicalWorkspaceId, createdAt: now })
  yield* db.insert(kitBundles).values({ digest: kitBundleDigest, bundle: Buffer.from('') })
  yield* db.insert(runs).values(
    typicalRuns.map(({ name, status, loopId }, index) =>
      runRow({
        id: typicalId(name),
        workspaceId: typicalWorkspaceId,
        status,
        loopId: loopId ?? typicalLoop,
        createdAt: createdAtOf(index),
        ...(status === 'pending' ? { kitBundleDigest } : undefined)
      })
    )
  )
  yield* db
    .insert(runJournalActivities)
    .values(
      typicalRuns.flatMap(({ name, status }) =>
        status === 'pending'
          ? []
          : [{ runId: typicalId(name), name: 'prepare', attempt: 1, exitJson: journalSuccess(null) }]
      )
    )
})

/** Every SQL statement the database was sent, with its parameters. */
const statements: { readonly query: string; readonly params: readonly unknown[] }[] = []

const recordingDb = Layer.effect(KitmanDb)(
  makeDrizzle().pipe(
    Effect.provide(
      Layer.merge(
        DefaultServices,
        EffectLogger.layerFromDrizzle({
          logQuery: (query, params) => {
            statements.push({ query, params })
          }
        })
      )
    )
  )
)

const journalTable = /"run_journal_[a-z_]+"/

/** What `read` returned, every statement it sent, and those of them that read a Run journal. */
const withJournalReads = <A, E>(read: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    statements.length = 0
    const value = yield* read
    const sent = [...statements]

    return { value, sent: sent.map(({ query }) => query), reads: sent.filter(({ query }) => journalTable.test(query)) }
  })

/** `from` with one of each query in `taken` removed. */
const withoutEach = (from: readonly string[], taken: readonly string[]) => {
  const left = [...from]

  for (const query of taken) {
    const at = left.indexOf(query)

    if (at !== -1) left.splice(at, 1)
  }

  return left
}

/** The display's read of the timers program Runs wait on, which a graph's read of their clocks is not. */
const waitedTimers = (query: string) =>
  query.includes('from "run_journal_clocks"') && query.includes('"fired_at" is null')

/** The Runs whose journaled Steps the statements read, one per graph built. */
const graphsBuilt = (reads: readonly { readonly query: string; readonly params: readonly unknown[] }[]) =>
  reads.filter(({ query }) => query.includes('from "run_journal_activities"')).flatMap(({ params }) => params)

contract('The Workspace Runs read against Postgres', () => {
  const client = scratchDatabase('run-list', {
    applicationName: `run-list-${process.pid}-${wallClockMillis()}`
  })

  const database = Layer.merge(recordingDb, TasksLive).pipe(Layer.provide(client))

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(RunOperationsLive, Layer.provideMerge(ProgramRunStoreLive, database))
  )

  beforeAll(() => runtime.runPromise(Effect.andThen(seed, Effect.andThen(seedNested, seedTypical))))

  afterAll(() => runtime.dispose())

  const read = (
    input: Omit<Parameters<RunOperationsValue['list']>[0], 'workspaceId'> & { readonly workspaceId?: string }
  ) =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          return yield* (yield* RunOperations).list({ workspaceId, ...input })
        })
      )
    )

  const graphed = (listed: RunList | GraphlessRunList): listed is RunList =>
    listed.items.every(item => 'miniGraph' in item && 'steps' in item)

  /** The default read, with each Run's graph. */
  const list = (input: Omit<Parameters<typeof read>[0], 'graph'>) =>
    Effect.filterOrElse(read(input), graphed, () => Effect.die(new Error('The default read left out a graph')))

  /** The statements `runGraphsOf` sends alone to build these Runs' graphs. */
  const graphStatements = (runIds: readonly string[]) =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          const shown = yield* db
            .select()
            .from(runs)
            .where(inArray(runs.id, [...runIds]))

          statements.length = 0
          yield* runGraphsOf(db, yield* ProgramRunStore, shown, toDate(wallClockMillis()))

          return statements.map(({ query }) => query)
        })
      )
    )

  const idsOf = (listed: { readonly items: readonly { readonly run: { readonly id: string } }[] }) =>
    listed.items.map(item => item.run.id)

  const newestFirst = seeded.map(entry => runIdOf(entry.state)).toReversed()

  it.live('filters on what a Run reports unsettled exactly as its display does, whatever its Alignment', () =>
    Effect.gen(function* () {
      const scope = { workspaceId: otherWorkspaceId, loop: outputsLoop, limit: 100 }
      const shown = yield* list(scope)
      const partial = yield* list({ ...scope, states: ['partial'] })
      const succeeded = yield* list({ ...scope, states: ['succeeded'] })

      const expected = (state: RunDisplayState) =>
        unsettledOutputs
          .flatMap((entry, index) => (entry.state === state ? [`${id}-output-${index}`] : []))
          .toReversed()

      expect(shown.items.map(item => [item.run.id, item.display.state]).toReversed()).toEqual(
        unsettledOutputs.map((entry, index) => [`${id}-output-${index}`, entry.state])
      )
      expect(shown.items.at(-1)?.display.summary).toBe('f1: still open')
      expect(idsOf(partial)).toEqual(expected('partial'))
      expect(idsOf(succeeded)).toEqual(expected('succeeded'))
    })
  )

  it.live(
    'shows a completed Release that published no tag as failed or partial, with its reason, and filters the same',
    () =>
      Effect.gen(function* () {
        const scope = { workspaceId: otherWorkspaceId, loop: 'release', limit: 100 }
        const shown = yield* list(scope)

        const expected = (state: RunDisplayState) =>
          releaseOutputs
            .flatMap((entry, index) => (entry.state === state ? [`${id}-release-${index}`] : []))
            .toReversed()

        expect(shown.items.map(item => [item.run.id, item.display.state]).toReversed()).toEqual(
          releaseOutputs.map((entry, index) => [`${id}-release-${index}`, entry.state])
        )
        expect(shown.items.at(-1)?.display.summary).toBe('gate_failed: The checks fail at abc: test')
        expect(idsOf(yield* list({ ...scope, states: ['failed'] }))).toEqual(expected('failed'))
        expect(idsOf(yield* list({ ...scope, states: ['succeeded'] }))).toEqual(expected('succeeded'))
        expect(idsOf(yield* list({ ...scope, states: ['partial'] }))).toEqual(expected('partial'))
      })
  )

  it.live(
    'shows a Run partial when a Run anywhere below it reports unsettled items, unless a later Child Run of the same Loop on the same ChangeRequest supersedes it, and filters the same',
    () =>
      Effect.gen(function* () {
        const scope = { workspaceId: otherWorkspaceId, loop: parentsLoop, limit: 100 }
        const shown = yield* list(scope)
        const partial = yield* list({ ...scope, states: ['partial'] })
        const succeeded = yield* list({ ...scope, states: ['succeeded'] })

        expect(shown.items.map(item => [item.run.id, item.display.state, item.display.summary])).toEqual([
          [`${id}-renumbered-parent`, 'partial', 'renumber:1: f4: still open'],
          [`${id}-rebuilt-parent`, 'succeeded', undefined],
          [`${id}-settled-parent`, 'succeeded', undefined],
          [`${id}-parent`, 'partial', 'errand: f2: left below']
        ])
        expect(idsOf(partial)).toEqual([`${id}-renumbered-parent`, `${id}-parent`])
        expect(idsOf(succeeded)).toEqual([`${id}-rebuilt-parent`, `${id}-settled-parent`])
      })
  )

  it.live(
    "lists Runs with graph false with the displays of the default read, reading no Run journal but the display's timers",
    () =>
      Effect.gen(function* () {
        // A program Run that waits, and running Child Runs whose waits their parents' displays read.
        const timed = [typicalWorkspaceId, nestedWorkspaceId]

        for (const scope of [workspaceId, otherWorkspaceId, nestedWorkspaceId, typicalWorkspaceId]) {
          const full = yield* withJournalReads(list({ workspaceId: scope, limit: 100 }))
          const bare = yield* withJournalReads(read({ workspaceId: scope, limit: 100, graph: false }))
          const graphOnly = yield* graphStatements(full.value.items.map(item => item.run.id))
          const fullWithoutGraph = withoutEach(full.sent, graphOnly)

          expect(graphOnly.length).toBeGreaterThan(0)
          expect(fullWithoutGraph).toHaveLength(full.sent.length - graphOnly.length)
          expect(bare.sent.toSorted()).toEqual(fullWithoutGraph.toSorted())
          expect(graphsBuilt(full.reads)).toEqual(full.value.items.map(item => item.run.id))
          expect(bare.reads.filter(({ query }) => !waitedTimers(query))).toEqual([])
          // The graph reads timers of its own, those the Child Runs it shows wait on.
          expect(full.reads).toEqual(expect.arrayContaining(bare.reads))
          expect(bare.reads).toHaveLength(timed.includes(scope) ? 1 : 0)
          expect(bare.value.items.map(({ run, display }) => [run.id, display])).toEqual(
            full.value.items.map(({ run, display }) => [run.id, display])
          )
          expect(bare.value.items.filter(item => 'miniGraph' in item || 'steps' in item)).toEqual([])
          expect(bare.value.next).toEqual(full.value.next)
        }
      })
  )

  it.live(
    "builds graphs for the typical read's candidates alone: the Loop's newest succeeded Runs, at most as many as it asks for",
    () =>
      Effect.gen(function* () {
        const { value, reads } = yield* withJournalReads(
          list({ workspaceId: typicalWorkspaceId, loop: typicalLoop, states: ['succeeded'], limit: 3 })
        )

        const candidates = ['new-b', 'new-a', 'mid'].map(typicalId)

        expect(value.items.map(item => item.run.id)).toEqual(candidates)
        expect(graphsBuilt(reads)).toEqual(candidates)
        expect(value.items[0]).toMatchObject({ display: { state: 'succeeded' }, miniGraph: ['succeeded'] })
      })
  )

  it.live('shows a Run partial for a check that failed, but not for a Repository Profile it could not read', () =>
    Effect.gen(function* () {
      const loopId = `${id}-verified`
      const repoBindingId = `${id}-verified-repo`
      const [unread, unchecked] = [`${id}-unread`, `${id}-unchecked`]

      const failed = (runId: string, step: string, requestJson: VerifyRequest) => ({
        id: createId(),
        workspaceId: otherWorkspaceId,
        runId,
        repoBindingId,
        step,
        deferredName: step,
        revision: 'origin/main',
        checksJson: [],
        requestJson,
        status: 'failed' as const
      })

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const now = toDate(wallClockMillis())

            yield* db.insert(repoBindings).values({
              id: repoBindingId,
              workspaceId: otherWorkspaceId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: `acme-${id}`,
              name: 'verified',
              defaultTargetBranch: 'main',
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(runs).values(
              [unread, unchecked].map((runId, index) =>
                runRow({
                  id: runId,
                  workspaceId: otherWorkspaceId,
                  status: 'completed',
                  loopId,
                  createdAt: createdAtOf(200 + index)
                })
              )
            )
            yield* db
              .insert(runVerifications)
              .values([
                failed(unread, 'pipeline:profile', { profileOf: 'main' }),
                failed(unchecked, 'verify', { checks: ['test'] })
              ])
          })
        )
      )

      const scope = { workspaceId: otherWorkspaceId, loop: loopId }
      const shown = yield* list(scope)

      const overview = yield* Effect.promise(() =>
        runtime.runPromise(Effect.flatMap(RunOperations, operations => operations.show(unread)))
      )

      expect(shown.items.map(item => [item.run.id, item.display.state, item.display.summary])).toEqual([
        [unchecked, 'partial', 'verify failed'],
        [unread, 'succeeded', undefined]
      ])
      expect(idsOf(yield* list({ ...scope, states: ['partial'] }))).toEqual([unchecked])
      expect(idsOf(yield* list({ ...scope, states: ['succeeded'] }))).toEqual([unread])
      expect(overview.display.state).toBe('succeeded')
    })
  )

  it.live("lists the Workspace's top-level Runs newest first, each labelled, with its Loop, Task and mini graph", () =>
    Effect.gen(function* () {
      const listed = yield* list({ limit: 100 })

      expect(idsOf(listed)).toEqual(newestFirst)
      expect(listed.items.map(item => [item.run.id, item.display.state])).toEqual(
        seeded.map(entry => [runIdOf(entry.state), entry.state]).toReversed()
      )
      expect(listed.items.find(item => item.run.id === runIdOf('succeeded'))).toMatchObject({
        loop: { id: 'build', title: 'build' },
        task: { id: taskId, key: 'LST-1', title: 'Task LST-1' }
      })
      expect(listed.items.find(item => item.run.id === runIdOf('needs_you'))).toMatchObject({
        miniGraph: ['needs_you'],
        steps: ['needs_you']
      })
      expect(listed.next).toBeUndefined()
    })
  )

  it.live('filters by each display state exactly', () =>
    Effect.gen(function* () {
      for (const state of RunDisplayStates) expect(idsOf(yield* list({ states: [state] }))).toEqual([runIdOf(state)])

      expect(idsOf(yield* list({ states: ['failed', 'partial'] }))).toEqual([runIdOf('partial'), runIdOf('failed')])
    })
  )

  it.live('narrows by Loop, Team, Task by id or key, creation time, and who asked for it', () =>
    Effect.gen(function* () {
      expect(idsOf(yield* list({ loop: 'review' }))).toEqual([runIdOf('running')])
      expect(idsOf(yield* list({ teamId: p2 }))).toEqual([runIdOf('stopped'), runIdOf('failed')])
      expect(idsOf(yield* list({ task: taskId }))).toEqual([runIdOf('succeeded')])
      expect(idsOf(yield* list({ task: 'LST-1' }))).toEqual([runIdOf('succeeded')])
      expect(idsOf(yield* list({ task: 'LST-404' }))).toEqual([])
      expect(idsOf(yield* list({ createdAfter: createdAtOf(6).toISOString() }))).toEqual(newestFirst.slice(0, 2))
      expect(idsOf(yield* list({ requestedBy: 'ada', limit: 1 }))).toEqual([runIdOf('running')])
      expect(idsOf(yield* list({ requestedBy: 'ada', states: ['queued'] }))).toEqual([runIdOf('queued')])
    })
  )

  it.live('reads the newest top-level Run of each Loop it names, in a Team when it names one', () =>
    Effect.gen(function* () {
      const latest = (input: Omit<Parameters<RunOperationsValue['latestForLoops']>[0], 'workspaceId'>) =>
        Effect.promise(() =>
          runtime.runPromise(
            Effect.flatMap(RunOperations, operations => operations.latestForLoops({ workspaceId, ...input }))
          )
        )

      const runOfLoop = (read: LatestLoopRuns) => read.items.map(item => [item.loopId, item.runId])

      expect(runOfLoop(yield* latest({ loops: ['build', 'review', 'tidy'] }))).toEqual([
        ['build', runIdOf('paused')],
        ['review', runIdOf('running')]
      ])
      expect(runOfLoop(yield* latest({ loops: ['build', 'review'], teamId: p1 }))).toEqual([
        ['build', runIdOf('queued')],
        ['review', runIdOf('running')]
      ])
      expect(runOfLoop(yield* latest({ loops: ['build', 'review'], teamId: p2 }))).toEqual([
        ['build', runIdOf('stopped')]
      ])
      expect(yield* latest({ loops: [] })).toEqual({ items: [] })
    })
  )

  it.live("searches a Run's Task key and title and its Loop, ignoring case and taking the words literally", () =>
    Effect.gen(function* () {
      expect(idsOf(yield* list({ search: 'lst-1' }))).toEqual([runIdOf('succeeded')])
      expect(idsOf(yield* list({ search: 'TASK lst' }))).toEqual([runIdOf('succeeded')])
      expect(idsOf(yield* list({ search: 'revie' }))).toEqual([runIdOf('running')])
      expect(idsOf(yield* list({ search: 'revie', states: ['queued'] }))).toEqual([])
      expect(idsOf(yield* list({ search: '%' }))).toEqual([])
      expect(idsOf(yield* list({ search: 'LST_1' }))).toEqual([])
    })
  )

  it.live('searches for each word on its own, and by the title the Loop shows as well as its id', () =>
    Effect.gen(function* () {
      const titledWorkspaceId = `${id}-titled-workspace`
      const digest = digestSha256(titledWorkspaceId, 'hex')
      const versionId = `${id}-titled-version`
      const now = toDate(wallClockMillis())

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db
              .insert(organizations)
              .values({ id: titledWorkspaceId, name: titledWorkspaceId, slug: titledWorkspaceId, createdAt: now })
            yield* db.insert(kitBundles).values({ digest, bundle: Buffer.from('') })
            yield* db.insert(kitVersions).values({
              id: versionId,
              workspaceId: titledWorkspaceId,
              number: 1,
              bundleDigest: digest,
              declarationsJson: {
                loops: [
                  { id: 'deliver', title: 'Ship to production' },
                  { id: 'deliver', title: 'Staging' }
                ]
              },
              protocolVersion: 1,
              clean: true,
              deployedByActorType: 'human',
              deployedByActorId: 'ada',
              deployedForUserId: 'ada',
              deployedAt: now,
              status: 'dev'
            })
            yield* db.insert(runs).values([
              runRow({
                id: `${id}-titled`,
                workspaceId: titledWorkspaceId,
                status: 'completed',
                loopId: 'deliver',
                kitVersionId: versionId,
                createdAt: now
              })
            ])
          })
        )
      )

      const scope = { workspaceId: titledWorkspaceId }

      expect(idsOf(yield* list({ ...scope, search: 'ship production' }))).toEqual([`${id}-titled`])
      expect(idsOf(yield* list({ ...scope, search: 'deliver' }))).toEqual([`${id}-titled`])
      expect(idsOf(yield* list({ ...scope, search: 'ship staging' }))).toEqual([])
      expect(idsOf(yield* list({ ...scope, search: 'staging' }))).toEqual([])
      expect(idsOf(yield* list({ search: 'LST-1 task' }))).toEqual([runIdOf('succeeded')])
      expect(idsOf(yield* list({ search: 'LST-1 review' }))).toEqual([])
    })
  )

  const show = (runId: string) =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          return yield* (yield* RunOperations).show(runId)
        })
      )
    )

  it.live(
    'shows a Plan whose Build child needs you, and a Build whose Review child needs you, as needs you, naming the child and its Question',
    () =>
      Effect.gen(function* () {
        const scope = { workspaceId: nestedWorkspaceId, limit: 100 }
        const shown = new Map((yield* list(scope)).items.map(item => [item.run.id, item]))

        expect(shown.get(nestedId('plan'))).toMatchObject({
          display: {
            state: 'needs_you',
            summary: 'build:output-limits asks: Which output limit?',
            childQuestion: {
              runId: nestedId('build:output-limits'),
              name: 'build:output-limits',
              questionId: nestedId('build:output-limits-question'),
              prompt: 'Which output limit?'
            }
          },
          miniGraph: ['needs_you']
        })
        expect(shown.get(nestedId('build'))).toMatchObject({
          display: { state: 'needs_you', summary: 'review asks: Is this finding a blocker?' },
          miniGraph: ['needs_you']
        })
        expect(shown.get(nestedId('deep-plan'))).toMatchObject({
          display: {
            state: 'needs_you',
            summary: 'build:deep › review:deep asks: Keep the old flag?',
            childQuestion: { runId: nestedId('review:deep'), name: 'build:deep › review:deep' }
          },
          miniGraph: ['needs_you']
        })
        expect(shown.get(nestedId('settled-plan'))?.display.state).toBe('running')

        expect((yield* show(nestedId('plan'))).display).toMatchObject({
          state: 'needs_you',
          childQuestion: { runId: nestedId('build:output-limits') }
        })
        expect((yield* show(nestedId('build'))).display).toMatchObject({
          state: 'needs_you',
          childQuestion: { runId: nestedId('review'), questionId: nestedId('review-question') }
        })
        expect((yield* show(nestedId('deep-plan'))).questionsBelow).toMatchObject([
          { name: 'build:deep › review:deep', question: { runId: nestedId('review:deep') } }
        ])
        expect((yield* show(nestedId('settled-plan'))).questionsBelow).toEqual([])

        expect(idsOf(yield* list({ ...scope, states: ['needs_you'] }))).toEqual([
          nestedId('guarded-plan'),
          nestedId('answered-plan'),
          nestedId('deep-plan'),
          nestedId('build'),
          nestedId('plan')
        ])
        expect(idsOf(yield* list({ ...scope, states: ['running'] }))).toEqual([nestedId('settled-plan')])
      })
  )

  it.live("shows a Run the Child Run's open Question as the Child Run's own page shows it, to answer it there", () =>
    Effect.gen(function* () {
      const [question] = (yield* show(nestedId('build:output-limits'))).questions

      expect(question).toMatchObject({
        options: ['4,000', '8,000'],
        optionDescriptions: { '4,000': 'Fits every Harness.' },
        recommended: '4,000',
        recommendationReason: 'No Output came near it.'
      })
      expect((yield* show(nestedId('plan'))).questionsBelow).toEqual([{ name: 'build:output-limits', question }])
    })
  )

  it.live("goes back to the parent's own state once the Child Run's Question is answered", () =>
    Effect.gen(function* () {
      const scope = { workspaceId: nestedWorkspaceId, limit: 100 }

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db
              .update(questions)
              .set({ status: 'answered' })
              .where(eq(questions.id, nestedId('build:answered-question')))
          })
        )
      )

      const shown = (yield* list(scope)).items.find(item => item.run.id === nestedId('answered-plan'))

      expect(shown?.display).toEqual({ state: 'running', retried: false })
      expect(shown?.miniGraph).toEqual(['queued'])
      expect((yield* show(nestedId('answered-plan'))).display).toEqual({ state: 'running', retried: false })
      expect(idsOf(yield* list({ ...scope, states: ['needs_you'] }))).not.toContain(nestedId('answered-plan'))
      expect(idsOf(yield* list({ ...scope, states: ['running'] }))).toContain(nestedId('answered-plan'))
    })
  )

  it.live(
    'hides a Question below a Run from a reader who cannot read the private Team of the Child Run asking it',
    () =>
      Effect.gen(function* () {
        const asOutsider = { person: outsiderId }

        const outsiderList = (input: Parameters<RunOperationsValue['list']>[0]) =>
          Effect.promise(() =>
            runtime.runPromise(
              Effect.provideService(
                Effect.gen(function* () {
                  return yield* (yield* RunOperations).list(input)
                }),
                TeamReader,
                asOutsider
              )
            )
          )

        const outsiderShow = (runId: string) =>
          Effect.promise(() =>
            runtime.runPromise(
              Effect.provideService(
                Effect.gen(function* () {
                  return yield* (yield* RunOperations).show(runId)
                }),
                TeamReader,
                asOutsider
              )
            )
          )

        const scope = { workspaceId: nestedWorkspaceId, limit: 100 }
        const shown = (yield* outsiderList(scope)).items.find(item => item.run.id === nestedId('guarded-plan'))
        const shownAlone = yield* outsiderShow(nestedId('guarded-plan'))

        expect(shown?.display).toEqual({ state: 'running', retried: false })
        expect(shownAlone.display).toEqual({ state: 'running', retried: false })
        expect(shownAlone.questionsBelow).toEqual([])
        expect(idsOf(yield* outsiderList({ ...scope, states: ['needs_you'] }))).not.toContain(nestedId('guarded-plan'))
        expect(idsOf(yield* outsiderList({ ...scope, states: ['running'] }))).toContain(nestedId('guarded-plan'))
        expect(idsOf(yield* outsiderList({ ...scope, states: ['needs_you'] }))).toContain(nestedId('plan'))
      })
  )

  it.live('counts in a reader’s token total only the Child Runs they may read, reached through such Runs', () =>
    Effect.gen(function* () {
      const spent = [
        ['build:settled', 1],
        ['review:settled', 20],
        ['fix:guarded', 300],
        ['check:below-guarded', 4_000]
      ] as const

      const belowSettled = (name: string, parent: string, teamId: string) =>
        runRow({
          id: nestedId(name),
          workspaceId: nestedWorkspaceId,
          teamId,
          status: 'completed',
          parentRunId: nestedId(parent),
          parentDeferredName: `call/${name}`,
          createdAt: createdAtOf(200)
        })

      const attempt = (name: string, inputTokens: number) => ({
        id: nestedId(`${name}-attempt`),
        workspaceId: nestedWorkspaceId,
        runId: nestedId(name),
        stepKey: 'implement',
        sequence: 1,
        required: true,
        attempt: 1,
        deferredName: 'agent_work/implement',
        status: 'completed' as const,
        inputManifestJson: { manifestVersion: 1 as const, assembledAt: createdAtOf(200).toISOString(), entries: [] },
        executionJson: { agent: { id: 'implementer' }, metadata: {} },
        tokensReported: true,
        inputTokens,
        outputTokens: 0,
        cachedTokens: 0
      })

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db.insert(runs).values(belowSettled('fix:guarded', 'build:settled', privateTeamId))
            yield* db.insert(runs).values(belowSettled('check:below-guarded', 'fix:guarded', nestedTeamId))
            yield* db
              .insert(stepAttempts)
              .values([...spent.map(([name, input]) => attempt(name, input)), attempt('build:guarded', 777)])
          })
        )
      )

      const showAs = (runId: string, reader: { readonly person: string } | undefined) =>
        Effect.promise(() =>
          runtime.runPromise(
            Effect.provideService(
              Effect.gen(function* () {
                return yield* (yield* RunOperations).show(runId)
              }),
              TeamReader,
              reader
            )
          )
        )

      const asOutsider = { person: outsiderId }
      const readable = yield* showAs(nestedId('settled-plan'), asOutsider)
      const guarded = yield* showAs(nestedId('guarded-plan'), asOutsider)
      const whole = yield* showAs(nestedId('settled-plan'), undefined)

      expect(readable.tokensWithChildRuns?.input).toBe('21')
      expect(readable.runsBelow).toEqual([
        { runId: nestedId('build:settled'), parentRunId: nestedId('settled-plan') },
        { runId: nestedId('review:settled'), parentRunId: nestedId('build:settled') }
      ])
      expect(guarded.tokensWithChildRuns).toBeUndefined()
      expect(guarded.runsBelow).toEqual([])
      expect(whole.tokensWithChildRuns?.input).toBe('4321')
    })
  )

  const showAs = (runId: string, person: string) =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          return yield* (yield* RunOperations).show(runId)
        }).pipe(Effect.provideService(TeamReader, { person }), Effect.result)
      )
    ).pipe(Effect.flatMap(Effect.fromResult))

  const joinPrivateTeam = Effect.gen(function* () {
    const db = yield* KitmanDb
    const now = toDate(wallClockMillis())

    yield* db
      .insert(users)
      .values({ id: memberId, name: 'Member', email: `${memberId}@example.com`, createdAt: now, updatedAt: now })
      .onConflictDoNothing()
    yield* db
      .insert(teamMembers)
      .values({ id: `${memberId}-member`, teamId: privateTeamId, userId: memberId, createdAt: now })
      .onConflictDoNothing()
  })

  const nestedRun = (
    name: string,
    fields: {
      readonly parent?: string
      readonly teamId?: string
      readonly status?: RunStatus
      readonly loopId?: string
      readonly unsettled?: string
      readonly kitBundleDigest?: string
      readonly createdAt?: Date
    }
  ) =>
    runRow({
      id: nestedId(name),
      workspaceId: nestedWorkspaceId,
      teamId: fields.teamId ?? nestedTeamId,
      status: fields.status ?? 'completed',
      ...(fields.loopId === undefined ? undefined : { loopId: fields.loopId }),
      ...(fields.parent === undefined
        ? undefined
        : { parentRunId: nestedId(fields.parent), parentDeferredName: `call/${name}` }),
      ...(fields.unsettled === undefined ? undefined : { output: { unsettled: [fields.unsettled] } }),
      ...(fields.kitBundleDigest === undefined ? undefined : { kitBundleDigest: fields.kitBundleDigest }),
      createdAt: fields.createdAt ?? createdAtOf(300)
    })

  it.live('shows a reader nothing of a Child Run they may not read, nor of what is below it', () =>
    Effect.gen(function* () {
      const loopId = `${id}-veiled`

      const findings = (name: string, teamId: string) => ({
        id: nestedId(`${name}-findings`),
        workspaceId: nestedWorkspaceId,
        teamId,
        runId: nestedId(name),
        rootRunId: nestedId('veiled-plan'),
        step: 'review',
        kind: 'review-findings',
        title: name,
        text: `${name} found it`
      })

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* joinPrivateTeam
            yield* db.insert(runs).values(nestedRun('veiled-plan', { loopId }))
            yield* db.insert(runs).values([
              nestedRun('build:open', { parent: 'veiled-plan' }),
              nestedRun('build:veiled', {
                parent: 'veiled-plan',
                teamId: privateTeamId,
                status: 'failed',
                unsettled: 'secret merger',
                createdAt: createdAtOf(301)
              })
            ])
            yield* db
              .insert(runs)
              .values(nestedRun('review:below-veiled', { parent: 'build:veiled', unsettled: 'secret below' }))
            yield* db.insert(runJournalActivities).values(
              ['build:open', 'build:veiled'].map(child => ({
                runId: nestedId('veiled-plan'),
                name: `call/${child}`,
                attempt: 1,
                exitJson: journalSuccess(null)
              }))
            )
            yield* db
              .insert(runArtifacts)
              .values([
                findings('build:open', nestedTeamId),
                findings('build:veiled', privateTeamId),
                findings('review:below-veiled', nestedTeamId)
              ])
          })
        )
      )

      const seen = (person: string) =>
        Effect.map(showAs(nestedId('veiled-plan'), person), shown => ({
          children: shown.children.map(child => [child.name, child.unsettled]),
          nodes: shown.graph.columns.flat().map(node => [node.name, node.child?.runId]),
          findings: shown.findings.map(finding => finding.title),
          display: [shown.display.state, shown.display.summary]
        }))

      const listed = (person: string) =>
        Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const { list: listRuns } = yield* RunOperations
              const scope = { workspaceId: nestedWorkspaceId, loop: loopId }
              const [all] = (yield* listRuns(scope)).items
              const partial = yield* listRuns({ ...scope, states: ['partial'] })

              return [all?.display.state, all?.display.summary, partial.items.length]
            }).pipe(Effect.provideService(TeamReader, { person }))
          )
        )

      const summary = 'build:veiled: secret merger; build:veiled: secret below; build:veiled failed'

      expect(yield* seen(memberId)).toEqual({
        children: [
          ['build:open', undefined],
          ['build:veiled', ['secret merger', 'secret below']]
        ],
        nodes: [
          ['build:open', nestedId('build:open')],
          ['build:veiled', nestedId('build:veiled')]
        ],
        findings: ['build:open', 'build:veiled', 'review:below-veiled'],
        display: ['partial', summary]
      })
      expect(yield* listed(memberId)).toEqual(['partial', summary, 1])
      expect(yield* seen(outsiderId)).toEqual({
        children: [['build:open', undefined]],
        nodes: [
          ['build:open', nestedId('build:open')],
          ['build:veiled', undefined]
        ],
        findings: ['build:open'],
        display: ['succeeded', undefined]
      })
      expect(yield* listed(outsiderId)).toEqual(['succeeded', undefined, 0])

      const below = yield* showAs(nestedId('review:below-veiled'), outsiderId)

      expect(below.findings.map(finding => finding.title)).toEqual(['build:open', 'review:below-veiled'])
    })
  )

  it.live('says a Run waits on a Child Run only to a reader who may read it', () =>
    Effect.gen(function* () {
      const loopId = `${id}-waiting`
      const kitBundleDigest = digestSha256(loopId, 'hex')
      const waitingPlan = nestedRun('waiting-plan', { loopId, status: 'running', kitBundleDigest })

      const waitedOn = (name: string) => ({ kind: 'child', name, runId: nestedId(name) })

      const both = [waitedOn('build:waited'), waitedOn('build:hidden')]

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* joinPrivateTeam
            yield* db.insert(kitBundles).values({ digest: kitBundleDigest, bundle: Buffer.from('') })
            yield* db.insert(runs).values(waitingPlan)
            yield* db.insert(runs).values([
              nestedRun('build:waited', { parent: 'waiting-plan', status: 'running' }),
              nestedRun('build:hidden', {
                parent: 'waiting-plan',
                teamId: privateTeamId,
                status: 'running',
                createdAt: createdAtOf(301)
              })
            ])
          })
        )
      )

      const seen = (person: string) =>
        Effect.gen(function* () {
          const shown = yield* showAs(nestedId('waiting-plan'), person)

          const [listed] = yield* Effect.promise(() =>
            runtime.runPromise(
              Effect.gen(function* () {
                const { list: listRuns } = yield* RunOperations

                return (yield* listRuns({ workspaceId: nestedWorkspaceId, loop: loopId })).items
              }).pipe(Effect.provideService(TeamReader, { person }))
            )
          )

          return { waiting: shown.waiting, shown: shown.display.summary, listed: listed?.display.summary }
        })

      const trusted = yield* Effect.promise(() =>
        runtime.runPromise(Effect.flatMap(ProgramRunStore, store => store.waiting(nestedId('waiting-plan'))))
      )

      expect(trusted).toEqual(both)

      const inBoth = 'In build:waited, build:hidden'

      expect(yield* seen(memberId)).toEqual({ waiting: both, shown: inBoth, listed: inBoth })
      expect(yield* seen(outsiderId)).toEqual({
        waiting: [waitedOn('build:waited')],
        shown: 'In build:waited',
        listed: 'In build:waited'
      })
    })
  )

  it.live('reads for a Run’s display only what its status shows, and leaves the display the same', () =>
    Effect.gen(function* () {
      const loopId = `${id}-by-status`
      const kitBundleDigest = digestSha256(loopId, 'hex')
      const statuses = ['running', 'canceled', 'failed', 'completed'] as const

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db.insert(kitBundles).values({ digest: kitBundleDigest, bundle: Buffer.from('') })
            yield* db.insert(runs).values(
              statuses.map((status, index) =>
                nestedRun(`by-${status}`, {
                  loopId: `${loopId}-${status}`,
                  status,
                  kitBundleDigest,
                  createdAt: createdAtOf(310 + index)
                })
              )
            )
            yield* db
              .insert(runs)
              .values(
                statuses.map(status => nestedRun(`review:${status}`, { parent: `by-${status}`, unsettled: 'f1: open' }))
              )
            yield* db.insert(runJournalClocks).values(
              statuses.map(status => ({
                runId: nestedId(`by-${status}`),
                name: 'nap',
                deferredName: 'nap',
                firesAt: createdAtOf(400)
              }))
            )
          })
        )
      )

      const readTables = [
        'questions',
        'run_journal_clocks',
        'work_units',
        'runners',
        'run_verifications',
        'step_attempts'
      ]

      const seen = (status: (typeof statuses)[number]) =>
        Effect.map(
          withJournalReads(read({ workspaceId: nestedWorkspaceId, loop: `${loopId}-${status}`, graph: false })),
          ({ value, sent }) => ({
            display: value.items.map(({ display }) => [display.state, display.summary]),
            tables: readTables.filter(table => sent.some(query => query.includes(` from "${table}"`)))
          })
        )

      expect(yield* seen('running')).toEqual({
        display: [['queued', 'In nap']],
        tables: readTables
      })
      expect(yield* seen('canceled')).toEqual({
        display: [['stopped', 'In nap']],
        tables: ['questions', 'run_journal_clocks', 'run_verifications', 'step_attempts']
      })
      expect(yield* seen('failed')).toEqual({ display: [['failed', undefined]], tables: ['step_attempts'] })
      expect(yield* seen('completed')).toEqual({
        display: [['partial', 'review:completed: f1: open']],
        tables: ['run_verifications', 'step_attempts']
      })
    })
  )

  it.live('names the place of each queued Child Run a Run waits on, to a reader who may read it', () =>
    Effect.gen(function* () {
      const loopId = `${id}-queued`
      const kitBundleDigest = digestSha256(loopId, 'hex')

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const queued = { parent: 'queued-plan', status: 'running' } as const

            const children = [
              nestedRun('build:queued', queued),
              nestedRun('build:veiled-queued', { ...queued, teamId: privateTeamId, createdAt: createdAtOf(301) })
            ]

            yield* joinPrivateTeam
            yield* db.insert(kitBundles).values({ digest: kitBundleDigest, bundle: Buffer.from('') })
            yield* db.insert(runs).values(nestedRun('queued-plan', { loopId, status: 'running', kitBundleDigest }))
            yield* db.insert(runs).values(children)

            for (const child of children) yield* insertOrchestration(db, child, toDate(wallClockMillis()))
          })
        )
      )

      const placesSeenBy = (person: string) =>
        Effect.map(showAs(nestedId('queued-plan'), person), shown => shown.queuedBelow?.map(place => place.name))

      expect(yield* placesSeenBy(memberId)).toEqual(['build:queued › program', 'build:veiled-queued › program'])
      expect(yield* placesSeenBy(outsiderId)).toEqual(['build:queued › program'])
    })
  )

  it.live('keeps a Run’s open Question from a reader who could read the Run only before the display', () =>
    Effect.gen(function* () {
      const asking = nestedRun('asking-plan', { teamId: privateTeamId, status: 'running', loopId: `${id}-asking` })

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* joinPrivateTeam
            yield* db.insert(runs).values(asking)
            yield* db.insert(questions).values({
              id: nestedId('asking-question'),
              workspaceId: nestedWorkspaceId,
              runId: asking.id,
              stepKey: 'implement',
              waitId: createId(),
              prompt: 'Asked once they left?',
              responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true }
            })
          })
        )
      )

      const displayed = (person: string) =>
        Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const db = yield* KitmanDb
              const rows = yield* db.select().from(runs).where(eq(runs.id, asking.id))
              const shown = rows.map(runFromRow)
              const shownOf = yield* runDisplays(db, yield* ProgramRunStore, shown, toDate(wallClockMillis()))

              return shown.map(run => shownOf(run).display.summary)
            }).pipe(Effect.provideService(TeamReader, { person }))
          )
        )

      expect(yield* displayed(memberId)).toEqual(['Asked once they left?'])
      expect(yield* displayed(outsiderId)).not.toEqual(['Asked once they left?'])
    })
  )

  it.live('reads a Run’s overview as one snapshot, whose reader may read the Run in it', () =>
    Effect.gen(function* () {
      const inDb = <A>(work: (db: KitmanDb['Service']) => Effect.Effect<A, Error, KitmanDb>) =>
        Effect.promise(() => runtime.runPromise(Effect.flatMap(KitmanDb, work)))

      const moving = { teamId: privateTeamId, status: 'running' } as const

      yield* inDb(db =>
        Effect.gen(function* () {
          yield* joinPrivateTeam
          yield* db.insert(runs).values(nestedRun('moving-plan', { ...moving, loopId: `${id}-moving` }))
          yield* db.insert(runs).values(nestedRun('build:moving', { ...moving, parent: 'moving-plan' }))
          yield* db.insert(runJournalActivities).values({
            runId: nestedId('moving-plan'),
            name: 'call/build:moving',
            attempt: 1,
            exitJson: journalSuccess(null)
          })
        })
      )

      const overviewWaits = (db: KitmanDb['Service']) =>
        Effect.repeat(
          db.execute(
            sql`select 1 from pg_locks join pg_stat_activity using (pid) where relation = 'task_relations'::regclass and not granted and application_name = current_setting('application_name')`
          ),
          { until: waiting => waiting.rows.length > 0, schedule: Schedule.spaced('20 millis') }
        ).pipe(Effect.timeout('10 seconds'))

      const leaveAndAsk = inDb(db =>
        Effect.gen(function* () {
          yield* db.delete(teamMembers).where(eq(teamMembers.userId, memberId))
          yield* db.insert(questions).values({
            id: createId(),
            workspaceId: nestedWorkspaceId,
            runId: nestedId('build:moving'),
            stepKey: 'implement',
            waitId: createId(),
            prompt: 'Asked once they left?',
            responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true }
          })
        })
      )

      const overview = yield* inDb(db =>
        db.transaction(tx =>
          Effect.gen(function* () {
            yield* tx.execute(sql`lock table ${taskRelations} in access exclusive mode`)

            const reading = yield* Effect.forkDetach(showAs(nestedId('moving-plan'), memberId))

            yield* overviewWaits(db)
            yield* leaveAndAsk

            return reading
          })
        )
      ).pipe(Effect.flatMap(Fiber.join))

      const [node] = overview.graph.columns.flat()

      expect(overview.questionsBelow).toEqual([])
      expect(node?.child?.runId).toBe(nestedId('build:moving'))
      expect(node?.child?.display.state).not.toBe('needs_you')

      const refused = yield* Effect.flip(showAs(nestedId('moving-plan'), memberId))

      expect(refused.message).toBe('Run not found')
    })
  )

  it.live('lists a Task’s Runs only to a reader who may read its Team', () =>
    Effect.gen(function* () {
      const teamOfTask = `${id}-private-task-team`
      const privateTaskId = `${id}-private-task`

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const now = toDate(wallClockMillis())

            yield* joinPrivateTeam
            yield* db.insert(teams).values({
              id: teamOfTask,
              organizationId: workspaceId,
              name: teamOfTask,
              visibility: 'private',
              createdAt: now,
              updatedAt: now
            })
            yield* seedTeam(db, { workspaceId, teamId: teamOfTask, key: 'PRT' })
            yield* db
              .insert(teamMembers)
              .values({ id: `${memberId}-task-member`, teamId: teamOfTask, userId: memberId, createdAt: now })
            yield* seedTask(db, { id: privateTaskId, workspaceId, teamId: teamOfTask, key: 'PRT', number: 1 })
            yield* db.insert(runs).values(
              runRow({
                id: `${id}-private-task-run`,
                workspaceId,
                teamId: teamOfTask,
                taskId: privateTaskId,
                status: 'running',
                createdAt: createdAtOf(400)
              })
            )
          })
        )
      )

      const readAs = (person: string) =>
        Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const operations = yield* RunOperations
              const listed = yield* Effect.exit(operations.forTask({ workspaceId, task: privateTaskId }))
              const latest = yield* operations.latestForTasks({ workspaceId, taskIds: [privateTaskId] })

              return {
                listed: Exit.isSuccess(listed) ? listed.value.items.map(item => item.run.id) : 'not found',
                latest: latest.items.map(item => item.runId)
              }
            }).pipe(Effect.provideService(TeamReader, { person }))
          )
        )

      expect(yield* readAs(memberId)).toEqual({
        listed: [`${id}-private-task-run`],
        latest: [`${id}-private-task-run`]
      })
      expect(yield* readAs(outsiderId)).toEqual({ listed: 'not found', latest: [] })
    }).pipe(
      Effect.ensuring(
        Effect.promise(() =>
          runtime.runPromise(
            Effect.flatMap(KitmanDb, db => db.delete(runs).where(eq(runs.id, `${id}-private-task-run`)))
          )
        )
      )
    )
  )

  it.live('names a Task moved into a private Team only to a reader who may read that Team', () =>
    Effect.gen(function* () {
      const teamOfTask = `${id}-moved-task-team`
      const movedTaskId = `${id}-moved-task`
      const runId = `${id}-moved-task-run`

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const now = toDate(wallClockMillis())

            yield* joinPrivateTeam
            yield* db.insert(teams).values({
              id: teamOfTask,
              organizationId: workspaceId,
              name: teamOfTask,
              visibility: 'private',
              createdAt: now,
              updatedAt: now
            })
            yield* seedTeam(db, { workspaceId, teamId: teamOfTask, key: 'MVD' })
            yield* db
              .insert(teamMembers)
              .values({ id: `${memberId}-moved-member`, teamId: teamOfTask, userId: memberId, createdAt: now })
            yield* seedTask(db, { id: movedTaskId, workspaceId, teamId: teamOfTask, key: 'MVD', number: 1 })
            // The Run stays in the Team it ran in.
            yield* db.insert(runs).values(
              runRow({
                id: runId,
                workspaceId,
                teamId: `${id}-team`,
                taskId: movedTaskId,
                status: 'running',
                createdAt: createdAtOf(500)
              })
            )
          })
        )
      )

      const readAs = (person: string) =>
        Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const operations = yield* RunOperations
              const listed = yield* operations.list({ workspaceId })
              const filtered = yield* operations.list({ workspaceId, task: movedTaskId })
              const latest = yield* operations.latestForTasks({ workspaceId, taskIds: [movedTaskId] })

              return {
                task: listed.items.find(item => item.run.id === runId)?.task?.id ?? 'unnamed',
                filtered: filtered.items.map(item => item.run.id),
                latest: latest.items.map(item => item.runId)
              }
            }).pipe(Effect.provideService(TeamReader, { person }))
          )
        )

      expect(yield* readAs(memberId)).toEqual({ task: movedTaskId, filtered: [runId], latest: [runId] })
      expect(yield* readAs(outsiderId)).toEqual({ task: 'unnamed', filtered: [], latest: [] })
    }).pipe(
      Effect.ensuring(
        Effect.promise(() =>
          runtime.runPromise(Effect.flatMap(KitmanDb, db => db.delete(runs).where(eq(runs.id, `${id}-moved-task-run`))))
        )
      )
    )
  )

  it.live('lists a Task’s Runs and what they made as one snapshot, whose reader may read the Task in it', () =>
    Effect.gen(function* () {
      const teamOfTask = `${id}-snapshot-task-team`
      const taskId = `${id}-snapshot-task`
      const runId = `${id}-snapshot-task-run`

      const inDb = <A>(work: (db: KitmanDb['Service']) => Effect.Effect<A, Error, KitmanDb>) =>
        Effect.promise(() => runtime.runPromise(Effect.flatMap(KitmanDb, work)))

      yield* inDb(db =>
        Effect.gen(function* () {
          const now = toDate(wallClockMillis())

          yield* joinPrivateTeam
          yield* db.insert(teams).values({
            id: teamOfTask,
            organizationId: workspaceId,
            name: teamOfTask,
            visibility: 'private',
            createdAt: now,
            updatedAt: now
          })
          yield* seedTeam(db, {
            workspaceId,
            teamId: teamOfTask,
            key: 'SNP'
          })
          yield* db.insert(teamMembers).values({
            id: `${memberId}-snapshot-member`,
            teamId: teamOfTask,
            userId: memberId,
            createdAt: now
          })
          yield* seedTask(db, {
            id: taskId,
            workspaceId,
            teamId: teamOfTask,
            key: 'SNP',
            number: 1
          })
          yield* db.insert(runs).values(
            runRow({
              id: runId,
              workspaceId,
              teamId: teamOfTask,
              taskId,
              status: 'running',
              createdAt: createdAtOf(410)
            })
          )
        })
      )

      const listingWaits = (db: KitmanDb['Service']) =>
        Effect.repeat(
          db.execute(
            sql`select 1 from pg_locks join pg_stat_activity using (pid) where relation = 'runs'::regclass and not granted and application_name = current_setting('application_name')`
          ),
          {
            until: waiting => waiting.rows.length > 0,
            schedule: Schedule.spaced('20 millis')
          }
        ).pipe(Effect.timeout('10 seconds'))

      const listedAs = Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            return yield* (yield* RunOperations).forTask({
              workspaceId,
              task: taskId
            })
          }).pipe(Effect.provideService(TeamReader, { person: memberId }), Effect.result)
        )
      ).pipe(Effect.flatMap(Effect.fromResult))

      // In the transaction that holds the lock, which a write from another would wait on.
      const leaveAndMake = (tx: Pick<KitmanDb['Service'], 'delete' | 'insert'>) =>
        Effect.gen(function* () {
          yield* tx.delete(teamMembers).where(eq(teamMembers.id, `${memberId}-snapshot-member`))
          yield* tx.insert(runArtifacts).values({
            id: `${runId}-plan`,
            workspaceId,
            teamId: teamOfTask,
            runId,
            rootRunId: runId,
            step: 'plan',
            kind: 'plan',
            title: 'Made once they left',
            text: 'secret plan'
          })
        })

      const listed = yield* inDb(db =>
        db.transaction(tx =>
          Effect.gen(function* () {
            // Its Task is read, and so the snapshot taken, before its Runs.
            yield* tx.execute(sql`lock table ${runs} in access exclusive mode`)

            const reading = yield* Effect.forkDetach(listedAs)

            yield* listingWaits(db)
            yield* leaveAndMake(tx)

            return reading
          })
        )
      ).pipe(Effect.flatMap(Fiber.join))

      expect(listed.items.map(item => [item.run.id, item.artifacts])).toEqual([[runId, []]])
      expect((yield* Effect.flip(listedAs)).message).toBe('Task not found')
    }).pipe(
      Effect.ensuring(
        Effect.promise(() =>
          runtime.runPromise(
            Effect.flatMap(KitmanDb, db =>
              Effect.andThen(
                db.delete(runArtifacts).where(eq(runArtifacts.runId, `${id}-snapshot-task-run`)),
                db.delete(runs).where(eq(runs.id, `${id}-snapshot-task-run`))
              )
            )
          )
        )
      )
    )
  )

  it.live('lists with a Task’s Runs only the linked ChangeRequests of Teams the reader may read', () =>
    Effect.gen(function* () {
      const secretTeam = `${id}-secret-cr-team`
      const visibleTeam = `${id}-team`

      const changeRequestOf = (teamId: string) =>
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const now = toDate(wallClockMillis())

          yield* db.insert(repoBindings).values({
            id: `${teamId}-repo`,
            workspaceId,
            teamId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: `acme-${id}`,
            name: teamId,
            defaultTargetBranch: 'main',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(changeRequests).values({
            id: `${teamId}-cr`,
            workspaceId,
            teamId,
            repoBindingId: `${teamId}-repo`,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: `acme-${id}`,
            repositoryName: teamId,
            providerRepositoryId: teamId,
            url: `https://gitlab.com/acme/${teamId}/-/merge_requests/1`,
            externalId: '1',
            title: `${teamId} change`,
            sourceBranch: 'fix',
            targetBranch: 'main',
            status: 'open',
            lastObservedAt: now,
            createdByActorType: 'human',
            createdByActorId: 'user-1',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(changeRequestTasks).values({
            changeRequestId: `${teamId}-cr`,
            taskId,
            workspaceId,
            linkedByActorType: 'human',
            linkedByActorId: 'user-1',
            createdAt: now,
            updatedAt: now
          })
        })

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const now = toDate(wallClockMillis())

            yield* joinPrivateTeam
            yield* db.insert(teams).values({
              id: secretTeam,
              organizationId: workspaceId,
              name: secretTeam,
              visibility: 'private',
              createdAt: now,
              updatedAt: now
            })
            yield* db
              .insert(teamMembers)
              .values({ id: `${memberId}-cr-member`, teamId: secretTeam, userId: memberId, createdAt: now })
            yield* changeRequestOf(secretTeam)
            yield* changeRequestOf(visibleTeam)
          })
        )
      )

      const linkedFor = (person: string) =>
        Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const operations = yield* RunOperations
              const listed = yield* operations.forTask({ workspaceId, task: taskId })

              return listed.changeRequests.map(change => change.id).toSorted()
            }).pipe(Effect.provideService(TeamReader, { person }))
          )
        )

      expect(yield* linkedFor(memberId)).toEqual([`${secretTeam}-cr`, `${visibleTeam}-cr`].toSorted())
      expect(yield* linkedFor(outsiderId)).toEqual([`${visibleTeam}-cr`])
    }).pipe(
      Effect.ensuring(
        Effect.promise(() =>
          runtime.runPromise(
            Effect.flatMap(KitmanDb, db =>
              Effect.andThen(
                db.delete(changeRequests).where(eq(changeRequests.workspaceId, workspaceId)),
                db.delete(repoBindings).where(eq(repoBindings.workspaceId, workspaceId))
              )
            )
          )
        )
      )
    )
  )

  it.live('pages two at a time through every Run once, newest first', () =>
    Effect.gen(function* () {
      const visited: string[] = []
      let cursor: string | undefined

      do {
        const page = yield* list({ limit: 2, ...(cursor === undefined ? undefined : { cursor }) })

        expect(page.items.length).toBeLessThanOrEqual(2)
        visited.push(...idsOf(page))
        cursor = page.next
      } while (cursor !== undefined && visited.length <= seeded.length)

      expect(visited).toEqual(newestFirst)
    })
  )
  it.live(
    'shows a teamless Run with no Task of a private Mission or Vision only to who may see it, and keeps a Task’s and a Team’s Runs as they were',
    () =>
      Effect.gen(function* () {
        const loopId = `${id}-pm`
        const missionId = nestedId('private-mission')
        const visionId = nestedId('private-vision')
        const pmTeamId = nestedId('pm-team')
        const pmTaskId = nestedId('pm-task')

        const teamless = (
          name: string,
          fields: {
            readonly context?: JsonValue
            readonly parent?: string
            readonly taskId?: string
            readonly teamId?: string
          }
        ) => ({
          ...runRow({
            id: nestedId(name),
            workspaceId: nestedWorkspaceId,
            status: 'running',
            loopId,
            teamId: fields.teamId,
            taskId: fields.taskId,
            ...(fields.parent === undefined
              ? undefined
              : { parentRunId: nestedId(fields.parent), parentDeferredName: `call/${name}` }),
            createdAt: createdAtOf(400)
          }),
          // SAFETY: readers look only at the Run Context's Mission and Vision ids.
          contextJson: (fields.context ?? null) as never
        })

        const asking = (name: string, prompt: string) => ({
          id: nestedId(`${name}-question`),
          workspaceId: nestedWorkspaceId,
          runId: nestedId(name),
          stepKey: 'scope',
          deferredName: `ask/${name}`,
          waitId: nestedId(`${name}-wait`),
          prompt,
          responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true }
        })

        const ofMission = { mission: { id: missionId } }
        const ofVision = { vision: { id: visionId } }

        yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const db = yield* KitmanDb
              const now = toDate(wallClockMillis())

              yield* joinPrivateTeam
              yield* db.insert(visions).values({
                id: visionId,
                workspaceId: nestedWorkspaceId,
                name: 'Private',
                status: 'active',
                visibility: 'private'
              })
              yield* db.insert(missions).values({
                id: missionId,
                workspaceId: nestedWorkspaceId,
                name: 'Private',
                status: 'active',
                visibility: 'private'
              })
              yield* db.insert(visionMembers).values({ visionId, userId: memberId, createdAt: now })
              yield* db.insert(missionMembers).values({ missionId, userId: memberId, createdAt: now })
              yield* seedTeam(db, { workspaceId: nestedWorkspaceId, teamId: pmTeamId, key: 'PMV' })
              yield* seedTask(db, {
                id: pmTaskId,
                workspaceId: nestedWorkspaceId,
                teamId: pmTeamId,
                key: 'PMV',
                number: 1
              })
              yield* db
                .insert(runs)
                .values([
                  teamless('pm-of-mission', { context: ofMission }),
                  teamless('pm-of-vision', { context: ofVision }),
                  teamless('pm-host', {}),
                  teamless('task-of-mission', { context: ofMission, taskId: pmTaskId }),
                  teamless('team-run', { teamId: nestedTeamId })
                ])
              yield* db.insert(runs).values(teamless('pm-host:child', { context: ofMission, parent: 'pm-host' }))
              yield* db.insert(runJournalActivities).values({
                runId: nestedId('pm-host'),
                name: 'call/pm-host:child',
                attempt: 1,
                exitJson: journalSuccess(null)
              })
              yield* db
                .insert(questions)
                .values([asking('pm-of-vision', 'Narrow the Vision?'), asking('pm-host:child', 'Narrow the Mission?')])
            })
          )
        )

        const ours = ['pm-of-mission', 'pm-of-vision', 'pm-host', 'pm-host:child', 'task-of-mission', 'team-run'].map(
          nestedId
        )

        const readsAs = (person: string) =>
          Effect.gen(function* () {
            const reads = <A>(read: (operations: RunOperationsValue) => Effect.Effect<A, Error>) =>
              Effect.promise(() =>
                runtime.runPromise(
                  Effect.flatMap(RunOperations, read).pipe(Effect.provideService(TeamReader, { person }))
                )
              )

            const host = yield* showAs(nestedId('pm-host'), person)

            const shown = yield* Effect.forEach(ours, runId =>
              Effect.promise(() =>
                runtime.runPromise(
                  Effect.flatMap(RunOperations, operations => operations.show(runId)).pipe(
                    Effect.provideService(TeamReader, { person }),
                    Effect.exit
                  )
                )
              ).pipe(Effect.map(exit => (Exit.isSuccess(exit) ? [runId] : [])))
            )

            const listed = yield* reads(operations => operations.list({ workspaceId: nestedWorkspaceId, loop: loopId }))

            const queue = yield* reads(operations =>
              operations.reviewQueue({
                workspaceId: nestedWorkspaceId,
                userId: person,
                workspaceAdmin: true,
                memories: []
              })
            )

            const board = yield* reads(operations =>
              operations.myTeams({ workspaceId: nestedWorkspaceId, userId: person })
            )

            const cards = [...board.needsYou, ...board.waitingOnYou, ...board.working, ...board.finished]

            return {
              shown: shown.flat(),
              listed: listed.items.map(item => item.run.id).toSorted(),
              graph: host.graph.columns.flat().map(node => [node.name, node.child?.runId]),
              children: host.children.map(child => child.name),
              display: host.display.summary,
              queue: queue.items
                .flatMap(item => item.question?.prompt ?? [])
                .filter(prompt => prompt.startsWith('Narrow')),
              board: cards
                .flatMap(card => card.runs.map(run => run.id))
                .filter(runId => ours.includes(runId))
                .toSorted()
            }
          })

        const visibleToAll = ['pm-host', 'task-of-mission', 'team-run'].map(nestedId)

        expect(yield* readsAs(memberId)).toEqual({
          shown: ours,
          listed: ['pm-host', 'pm-of-mission', 'pm-of-vision', 'task-of-mission', 'team-run'].map(nestedId).toSorted(),
          graph: [['pm-host:child', nestedId('pm-host:child')]],
          children: ['pm-host:child'],
          display: 'pm-host:child asks: Narrow the Mission?',
          queue: ['Narrow the Mission?', 'Narrow the Vision?'],
          board: ['pm-host', 'pm-of-mission', 'pm-of-vision'].map(nestedId).toSorted()
        })
        expect(yield* readsAs(outsiderId)).toEqual({
          shown: visibleToAll,
          listed: visibleToAll.toSorted(),
          graph: [['pm-host:child', undefined]],
          children: [],
          display: expect.not.stringContaining('Narrow'),
          queue: [],
          board: [nestedId('pm-host')]
        })
      })
  )
})
