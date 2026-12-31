import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb, ProgramRunStore, type ClaimedOrchestration, type ProgramLease } from '@kitman/application'
import { deployedLoop } from '@kitman/application/deployed-loop'
import { createId, decisionRecordedEvent, type DecisionDeclaration } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  decisions,
  events,
  members,
  memories,
  missions,
  organizations,
  pmRuns,
  questionMessages,
  runnerReplicas,
  runners,
  runs,
  tasks,
  taskTypes,
  teamMembers,
  users,
  visions,
  workflowStates
} from '@kitman/db'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTeam } from '@kitman/db/test-tasks'
import { and, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { tmpdir } from 'node:os'
import { AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { DecisionService } from './services/decision.service'
import { ForgeContentAccess } from './services/forge-content-access.service'
import { MemoryService } from './services/memory.service'
import { programProposals } from './services/program-proposals'
import { ProposalService } from './services/proposal.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `decision-write-back-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const teamId = `${id}-team`

const runnerId = `${id}-runner`

const loopId = 'decide'

const runtime = ManagedRuntime.make(
  Layer.unwrap(
    Effect.map(scratchDatabaseUrl('decision-write-back'), url =>
      Layer.merge(AppLayer, AppConfigLive).pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              POSTGRES_URL: url,
              BETTER_AUTH_SECRET: testBetterAuthSecret,
              BETTER_AUTH_URL: 'http://localhost:3000',
              KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
              KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
            })
          )
        )
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

const inDb = <A, E>(effect: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => inApp(KitmanDb.use(effect))

const leaseOf = (claimed: ClaimedOrchestration): ProgramLease => ({
  workUnitId: claimed.id,
  leaseOwnerId: claimed.lease.leaseOwnerId,
  runnerReplicaId: claimed.lease.runnerReplicaId,
  leaseId: claimed.lease.leaseId,
  attempt: claimed.lease.attempt,
  fencingToken: claimed.lease.fencingToken,
  capacitySlot: claimed.lease.capacitySlot
})

const claimOf = (runId: string) =>
  Effect.gen(function* () {
    let claimed: ClaimedOrchestration | undefined

    for (let slot = 0; slot < 8 && claimed?.runId !== runId; slot += 1)
      claimed = yield* inApp(
        ProgramRunStore.use(store =>
          store.claimOrchestration({
            workspaceId,
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: `${runnerId}-replica`,
            capacitySlot: `slot-${createId()}`,
            idempotencyKey: createId()
          })
        )
      )

    return claimed?.runId === runId ? claimed : yield* Effect.die('the Run was not claimed')
  })

const admitRun = (options: { readonly missionId?: string; readonly taskId?: string } = {}) =>
  Effect.gen(function* () {
    const admitted = yield* inApp(
      ProgramRunStore.use(store =>
        store.admit({
          workspaceId,
          teamId,
          loop: loopId,
          input: {},
          actor: { actorType: 'human', actorId: ada },
          requestedByUserId: ada,
          ...(options.missionId === undefined ? undefined : { missionId: options.missionId }),
          ...(options.taskId === undefined ? undefined : { taskId: options.taskId })
        })
      )
    )

    const claimed = yield* claimOf(admitted.id)

    return { runId: admitted.id, lease: leaseOf(claimed) }
  })

const DecisionRecordedPayload = Schema.Struct({ decisionId: Schema.String })

const payloadHasDecisionId = (payload: (typeof events.$inferSelect)['payloadJson'], decisionId: string) => {
  const decoded = Schema.decodeUnknownOption(DecisionRecordedPayload)(payload)

  return Option.isSome(decoded) && decoded.value.decisionId === decisionId
}

const sampleDecision: DecisionDeclaration = {
  options: [
    { id: 'flat', label: 'Flat borders', consequence: 'Crisper density.' },
    { id: 'shadow', label: 'Shadows', consequence: 'Softer elevation.' }
  ],
  recommendation: { option: 'flat', why: 'Reads better in dark mode.' }
}

const askAndAnswer = (lease: ProgramLease, prompt: string, value = 'flat') =>
  Effect.gen(function* () {
    const step = `decide-${createId()}`

    const asked = yield* inApp(
      ProgramRunStore.use(store =>
        store.putQuestion(lease, {
          step,
          prompt,
          deferredName: `ask/${step}`,
          decision: sampleDecision
        })
      )
    )

    yield* inDb(db =>
      db.insert(questionMessages).values({
        id: createId(),
        questionId: asked.id,
        sequence: 1,
        userId: ada,
        words: 'Let us use flat borders across all cards.',
        idempotencyKey: `msg-${createId()}`,
        createdAt: toDate(wallClockMillis())
      })
    )

    yield* inApp(
      ProgramRunStore.use(store =>
        store.answerQuestion({
          questionId: asked.id,
          value,
          answeredByUserId: ada,
          idempotencyKey: `ans-${createId()}`
        })
      )
    )

    const [decision] = yield* inDb(db => db.select().from(decisions).where(eq(decisions.questionId, asked.id)))

    if (decision === undefined) return yield* Effect.die('Decision was not recorded')

    return { question: asked, decision }
  })

const drivenMission = Effect.gen(function* () {
  const visionId = `${id}-vision-${createId()}`
  const missionId = `${id}-mission-${createId()}`

  yield* inDb(db =>
    db.insert(visions).values({
      id: visionId,
      workspaceId,
      name: 'Calm Workspace',
      description: 'Initial vision description.',
      status: 'active',
      ownerId: ada
    })
  )
  yield* inDb(db =>
    db.insert(missions).values({
      id: missionId,
      workspaceId,
      name: 'Inbox Polish',
      description: 'Initial problem.',
      promise: 'Initial promise.',
      status: 'active',
      visionId,
      leadId: ada
    })
  )

  const pm = yield* admitRun()
  const child = yield* admitRun({ missionId })

  yield* inDb(db =>
    db.insert(pmRuns).values({ runId: pm.runId, workspaceId, visionId, startedBy: ada, idempotencyKey: pm.runId })
  )
  yield* inDb(db => db.update(visions).set({ pmRunId: pm.runId }).where(eq(visions.id, visionId)))
  yield* inDb(db =>
    db
      .update(runs)
      .set({ parentRunId: pm.runId, parentDeferredName: 'call/pm-mission' })
      .where(eq(runs.id, child.runId))
  )
  yield* inDb(db => db.update(missions).set({ pmChildRunId: child.runId }).where(eq(missions.id, missionId)))

  return {
    visionId,
    missionId,
    visionPmRunId: pm.runId,
    visionPmLease: pm.lease,
    pmRunId: child.runId,
    pmLease: child.lease
  }
})

const proposeTasteMemory = () =>
  inApp(
    Effect.gen(function* () {
      return programProposals({
        forgeContent: yield* ForgeContentAccess,
        memories: yield* MemoryService,
        proposals: yield* ProposalService
      }).proposeTasteMemory
    })
  )

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: 'WriteBack WS', slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.test` })
  yield* db
    .insert(members)
    .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, role: 'owner', createdAt: now })
  yield* seedTeam(db, { workspaceId, teamId, key: 'WB' })
  yield* db.insert(teamMembers).values({ id: `${ada}-team`, teamId, userId: ada, createdAt: now })

  yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: `${runnerId}-agent`,
    name: 'runner',
    hostId: `${id}-host`,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: `${runnerId}-agent`,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: runnerId,
    status: 'active',
    capabilitiesJson: {
      harnesses: ['pi'],
      configWriters: [],
      sandboxBackends: ['host'],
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
    id: `${runnerId}-replica`,
    workspaceId,
    runnerId,
    name: runnerId,
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })

  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:${loopId}`, 'hex'),
    loopSlug: loopId,
    manifest: { id: loopId, capabilities: ['ask'], checkout: 'none', input: { type: 'object' } },
    bundle: loopId
  })
})

contract('Decision write-back on Postgres', () => {
  beforeAll(() => inApp(seed), 60_000)
  afterAll(() => runtime.dispose())

  it.live('records writeBacks: [] and noPm: true with no decision.recorded event when no owning PM is running', () =>
    Effect.gen(function* () {
      const missionId = `${id}-nopm-mission-${createId()}`

      yield* inDb(db => db.insert(missions).values({ id: missionId, workspaceId, name: 'Solo', status: 'active' }))

      const asker = yield* admitRun({ missionId })
      const { decision } = yield* askAndAnswer(asker.lease, 'Use flat borders?')

      expect(decision.writeBacksJson).toEqual([])
      expect(decision.noPm).toBe(true)

      const view = yield* inApp(DecisionService.use(service => service.get(decision.id)))

      expect(view.noPm).toBe(true)
      expect(view.writeBacks).toEqual([])

      const recordedEvents = yield* inDb(db =>
        db
          .select()
          .from(events)
          .where(and(eq(events.workspaceId, workspaceId), eq(events.eventType, decisionRecordedEvent)))
      )

      expect(recordedEvents.some(event => payloadHasDecisionId(event.payloadJson, decision.id))).toBe(false)
    })
  )

  it.live('emits decision.recorded, serves grounds with conversation/tasks/taste memories, and enforces warrants', () =>
    Effect.gen(function* () {
      const driven = yield* drivenMission
      const asker = yield* admitRun({ missionId: driven.missionId })
      const tasteId = `${id}-taste-${createId()}`
      const openTaskId = `${id}-task-open-${createId()}`
      const closedTaskId = `${id}-task-closed-${createId()}`

      const [unstarted] = yield* inDb(db =>
        db
          .select({ id: workflowStates.id })
          .from(workflowStates)
          .where(and(eq(workflowStates.teamId, teamId), eq(workflowStates.category, 'unstarted')))
          .limit(1)
      )

      const [completed] = yield* inDb(db =>
        db
          .select({ id: workflowStates.id })
          .from(workflowStates)
          .where(and(eq(workflowStates.teamId, teamId), eq(workflowStates.category, 'completed')))
          .limit(1)
      )

      const [taskType] = yield* inDb(db =>
        db.select({ id: taskTypes.id }).from(taskTypes).where(eq(taskTypes.workspaceId, workspaceId)).limit(1)
      )

      if (unstarted === undefined || completed === undefined || taskType === undefined)
        return yield* Effect.die('Missing seeded workflow states or task type')

      const now = toDate(wallClockMillis())

      yield* inDb(db =>
        db.insert(tasks).values([
          {
            id: openTaskId,
            taskKey: 'WB-101',
            workspaceId,
            teamId,
            number: 101,
            title: 'Card styling',
            description: 'Old description',
            stateId: unstarted.id,
            stateCategory: 'unstarted',
            typeId: taskType.id,
            priority: 2,
            missionId: driven.missionId,
            creatorActorType: 'human',
            creatorActorId: ada,
            originJson: { kind: 'manual' },
            sortKey: '1',
            createdAt: now,
            updatedAt: now
          },
          {
            id: closedTaskId,
            taskKey: 'WB-102',
            workspaceId,
            teamId,
            number: 102,
            title: 'Done card work',
            stateId: completed.id,
            stateCategory: 'completed',
            typeId: taskType.id,
            priority: 2,
            missionId: driven.missionId,
            creatorActorType: 'human',
            creatorActorId: ada,
            originJson: { kind: 'manual' },
            sortKey: '1',
            createdAt: now,
            updatedAt: now
          }
        ])
      )

      yield* inDb(db =>
        db.insert(memories).values({
          id: tasteId,
          workspaceId,
          scopeType: 'workspace',
          scopeId: workspaceId,
          kind: 'taste',
          content: 'Prefer 1px hairline borders in dark mode.',
          status: 'accepted',
          createdByActorType: 'human',
          createdByActorId: ada,
          createdAt: now,
          updatedAt: now
        })
      )

      const { decision } = yield* askAndAnswer(asker.lease, 'Use flat borders on cards?')

      expect(decision.noPm).toBe(false)

      const recordedEvents = yield* inDb(db =>
        db
          .select()
          .from(events)
          .where(and(eq(events.workspaceId, workspaceId), eq(events.eventType, decisionRecordedEvent)))
      )

      expect(recordedEvents.some(event => payloadHasDecisionId(event.payloadJson, decision.id))).toBe(true)

      const grounds = yield* inApp(
        ProgramRunStore.use(store => store.decisionWriteBackGrounds(driven.pmLease, { decisionId: decision.id }))
      )

      expect(grounds.decision.id).toBe(decision.id)
      expect(grounds.conversation?.[0]?.words).toBe('Let us use flat borders across all cards.')
      expect(grounds.mission?.tasks.map(task => task.id).toSorted()).toEqual([openTaskId, closedTaskId].toSorted())
      expect(grounds.tasteMemories.map(memory => memory.id)).toContain(tasteId)

      const notPm = yield* inApp(
        Effect.flip(
          ProgramRunStore.use(store => store.decisionWriteBackGrounds(asker.lease, { decisionId: decision.id }))
        )
      )

      expect(String(notPm)).toContain('PM')

      const proposeTaste = yield* proposeTasteMemory()
      const tasteContent = 'Use crisp flat hairline borders on card edges.'

      const applied = yield* inApp(
        ProgramRunStore.use(store =>
          store.applyDecisionWriteBacks(
            driven.pmLease,
            {
              step: `apply_write_back:${decision.id}`,
              decisionId: decision.id,
              items: [
                {
                  kind: 'mission',
                  problem: 'Updated problem.',
                  promise: 'Updated promise.',
                  scope: { in: ['Flat borders'], out: ['Drop shadows'] }
                },
                {
                  kind: 'vision',
                  description: 'Should be refused on a mission decision.'
                },
                {
                  kind: 'task_replanned',
                  taskId: openTaskId,
                  description: 'Use flat borders.',
                  acceptanceCriteria: ['1px border'],
                  toBacklog: true
                },
                {
                  kind: 'task_replanned',
                  taskId: closedTaskId,
                  description: 'Cannot edit closed task.'
                },
                {
                  kind: 'task_filed',
                  title: 'Update card border guide',
                  promise: 'Docs match flat borders.',
                  outOfScope: ['Runtime changes'],
                  acceptanceCriteria: ['Guide updated'],
                  domain: 'design'
                },
                {
                  kind: 'taste_memory_proposed',
                  content: tasteContent
                },
                {
                  kind: 'taste_memory_proposed',
                  content: tasteContent
                }
              ]
            },
            proposeTaste
          )
        )
      )

      expect(applied.map(entry => [entry.kind, entry.status, entry.code])).toEqual([
        ['mission', 'applied', undefined],
        ['vision', 'refused', 'write_back_warrant_required'],
        ['task_replanned', 'applied', undefined],
        ['task_replanned', 'refused', 'task_closed'],
        ['task_filed', 'applied', undefined],
        ['taste_memory_proposed', 'applied', undefined],
        ['taste_memory_proposed', 'refused', 'already_proposed']
      ])

      const [updatedMission] = yield* inDb(db => db.select().from(missions).where(eq(missions.id, driven.missionId)))

      expect(updatedMission?.description).toBe('Updated problem.')
      expect(updatedMission?.promise).toBe('Updated promise.')
      expect(updatedMission?.scopeJson).toEqual({ in: ['Flat borders'], out: ['Drop shadows'] })

      const refreshedGrounds = yield* inApp(
        ProgramRunStore.use(store => store.decisionWriteBackGrounds(driven.pmLease, { decisionId: decision.id }))
      )

      expect(refreshedGrounds.mission?.scope).toEqual({ in: ['Flat borders'], out: ['Drop shadows'] })

      const [replanned] = yield* inDb(db => db.select().from(tasks).where(eq(tasks.id, openTaskId)))

      expect(replanned?.description).toBe('Use flat borders.')
      expect(replanned?.acceptanceCriteriaJson).toEqual(['1px border'])
      expect(replanned?.stateCategory).toBe('backlog')

      const filedTaskId = applied[4]?.ids[0]

      expect(filedTaskId).toBeDefined()

      const [filedTask] = yield* inDb(db =>
        db
          .select()
          .from(tasks)
          .where(eq(tasks.id, filedTaskId ?? ''))
      )

      expect(filedTask?.stateCategory).toBe('backlog')
      expect(filedTask?.domain).toBe('design')

      const [savedDecision] = yield* inDb(db => db.select().from(decisions).where(eq(decisions.id, decision.id)))

      expect(savedDecision?.writeBacksJson).toHaveLength(7)

      const proposedMemoryId = applied[5]?.ids[0]

      expect(proposedMemoryId).toBeDefined()

      const [proposedMemory] = yield* inDb(db =>
        db
          .select()
          .from(memories)
          .where(eq(memories.id, proposedMemoryId ?? ''))
      )

      expect(proposedMemory?.kind).toBe('taste')
      expect(proposedMemory?.sourceType).toBe('decision')
      expect(proposedMemory?.sourceId).toBe(decision.id)
    })
  )

  it.live('enforces Vision Decision warrant: allows vision.description, refuses mission promise/scope', () =>
    Effect.gen(function* () {
      const driven = yield* drivenMission
      const visionDecisionId = `${id}-vdec-${createId()}`
      const now = toDate(wallClockMillis())

      yield* inDb(db =>
        db.insert(decisions).values({
          id: visionDecisionId,
          workspaceId,
          scopeType: 'vision',
          scopeId: driven.visionId,
          title: 'Prioritize calm readability',
          status: 'active',
          decision: 'Keep UI quiet',
          rationale: 'Answered by a person.',
          alternativesJson: [],
          consequencesJson: [],
          questionId: `q-${visionDecisionId}`,
          choiceJson: { label: 'Keep UI quiet' },
          chosenByJson: { person: ada },
          kind: 'direction',
          writeBacksJson: [],
          noPm: false,
          approvedByActorType: 'human',
          approvedByActorId: ada,
          createdAt: now,
          updatedAt: now
        })
      )

      const proposeTaste = yield* proposeTasteMemory()

      const applied = yield* inApp(
        ProgramRunStore.use(store =>
          store.applyDecisionWriteBacks(
            driven.visionPmLease,
            {
              step: `apply_write_back:${visionDecisionId}`,
              decisionId: visionDecisionId,
              items: [
                { kind: 'vision', description: 'Updated calm vision description.' },
                { kind: 'mission', missionId: driven.missionId, promise: 'Forbidden promise change.' },
                {
                  kind: 'mission',
                  missionId: driven.missionId,
                  scope: { in: ['Forbidden'], out: [] }
                }
              ]
            },
            proposeTaste
          )
        )
      )

      expect(applied.map(entry => [entry.kind, entry.status, entry.code])).toEqual([
        ['vision', 'applied', undefined],
        ['mission', 'refused', 'write_back_warrant_required'],
        ['mission', 'refused', 'write_back_warrant_required']
      ])

      const [updatedVision] = yield* inDb(db => db.select().from(visions).where(eq(visions.id, driven.visionId)))

      expect(updatedVision?.description).toBe('Updated calm vision description.')

      const [untouchedMission] = yield* inDb(db => db.select().from(missions).where(eq(missions.id, driven.missionId)))

      expect(untouchedMission?.promise).toBe('Initial promise.')
      expect(untouchedMission?.scopeJson).toBeNull()
    })
  )
})
