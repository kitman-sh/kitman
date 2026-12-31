import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb, ProgramRunStore, type ClaimedOrchestration, type ProgramLease } from '@kitman/application'
import { deployedLoop } from '@kitman/application/deployed-loop'
import {
  createId,
  decisionRecordedEvent,
  journalSuccess,
  recordsDecision,
  type DecisionDeclaration
} from '@kitman/core'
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
  questions,
  runJournalDeferreds,
  runnerReplicas,
  runners,
  runs,
  teamMembers,
  users,
  visions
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
import { readDecisionInboxNeedsYou, resolveDecisionInboxViewer } from './services/decision-inbox.service'
import { DecisionService } from './services/decision.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `decision-overturns-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const bea = `${id}-bea`

const cy = `${id}-cy`

const teamId = `${id}-team`

const runnerId = `${id}-runner`

const loopId = 'decide'

const runtime = ManagedRuntime.make(
  Layer.unwrap(
    Effect.map(scratchDatabaseUrl('decision-overturns'), url =>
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

const admitRun = (options: { readonly missionId?: string; readonly requestedByUserId?: string } = {}) =>
  Effect.gen(function* () {
    const requestedBy = options.requestedByUserId ?? ada

    const admitted = yield* inApp(
      ProgramRunStore.use(store =>
        store.admit({
          workspaceId,
          teamId,
          loop: loopId,
          input: {},
          actor: { actorType: 'human', actorId: requestedBy },
          requestedByUserId: requestedBy,
          ...(options.missionId === undefined ? undefined : { missionId: options.missionId })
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

const sampleBlocks = [
  {
    kind: 'table' as const,
    columns: ['Option', 'Border'],
    rows: [
      ['Flat', '1px'],
      ['Shadow', 'elevation']
    ]
  }
]

const sampleDecision: DecisionDeclaration = {
  options: [
    { id: 'flat', label: 'Flat borders', consequence: 'Crisper density.' },
    { id: 'shadow', label: 'Shadows', consequence: 'Softer elevation.' },
    { id: 'none', label: 'No border', consequence: 'Minimal separation.' }
  ],
  recommendation: { option: 'flat', why: 'Reads better in dark mode.' },
  blocks: sampleBlocks
}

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

/** Seeds a settled Question answered by the PM and its active PM Decision on the Mission. */
const seedPmDecision = (input: {
  readonly missionId: string
  readonly pmRunId: string
  readonly askerRunId: string
  readonly kind?: 'routine' | 'taste'
  readonly chosenOptionId?: string
  readonly eligibleMemberIds?: readonly string[]
  readonly allowWorkspaceAdmins?: boolean
  readonly status?: 'active' | 'superseded' | 'deprecated'
  readonly chosenBy?: 'pm' | 'person'
}) =>
  Effect.gen(function* () {
    const now = toDate(wallClockMillis())
    const questionId = createId()
    const decisionId = createId()
    const stepKey = `ask-${createId()}`
    const deferredName = `ask/${stepKey}`
    const chosenOptionId = input.chosenOptionId ?? 'flat'
    const chosenLabel = sampleDecision.options?.find(option => option.id === chosenOptionId)?.label ?? chosenOptionId
    const chosenBy = input.chosenBy ?? 'pm'

    yield* inDb(db =>
      db.insert(runJournalDeferreds).values({
        runId: input.askerRunId,
        name: deferredName,
        exitJson: journalSuccess(chosenOptionId)
      })
    )

    yield* inDb(db =>
      db.insert(questions).values({
        id: questionId,
        workspaceId,
        teamId,
        runId: input.askerRunId,
        stepKey,
        waitId: `${input.askerRunId}:${deferredName}`,
        deferredName,
        prompt: 'Which card border style should we use?',
        contract: 'decision',
        ...(sampleDecision.options === undefined ? undefined : { decisionOptionsJson: sampleDecision.options }),
        decisionRecommendationJson: sampleDecision.recommendation,
        ...(sampleDecision.blocks === undefined ? undefined : { decisionBlocksJson: sampleDecision.blocks }),
        ...(input.kind === 'taste' ? { decisionKind: 'taste' as const } : undefined),
        responderPolicyJson: {
          eligibleMemberIds: [...(input.eligibleMemberIds ?? [bea])],
          allowWorkspaceAdmins: input.allowWorkspaceAdmins ?? true
        },
        status: 'answered',
        answerJson: {
          value: chosenOptionId,
          ...(chosenBy === 'person' ? { answeredByUserId: bea } : { answeredByAgent: 'pm' }),
          answeredAt: now.toISOString(),
          idempotencyKey: `ans-${questionId}`
        },
        resolvedAt: now,
        createdAt: now,
        updatedAt: now
      })
    )

    yield* inDb(db =>
      db.insert(decisions).values({
        id: decisionId,
        workspaceId,
        scopeType: 'mission',
        scopeId: input.missionId,
        title: 'Which card border style should we use?',
        status: input.status ?? 'active',
        decision: chosenLabel,
        rationale: chosenBy === 'pm' ? 'Matches Mission policy.' : 'Chosen by a person.',
        alternativesJson: [],
        consequencesJson: [],
        sourceProposalId: null,
        sourceTaskId: null,
        supersedesDecisionId: null,
        questionId,
        choiceJson: { optionId: chosenOptionId, label: chosenLabel },
        chosenByJson: chosenBy === 'pm' ? { pm: { runId: input.pmRunId, level: 'mission' } } : { person: bea },
        kind: input.kind ?? 'routine',
        precedentJson: null,
        writeBacksJson: [],
        noPm: false,
        approvedByActorType: chosenBy === 'pm' ? 'agent' : 'human',
        approvedByActorId: chosenBy === 'pm' ? input.pmRunId : bea,
        createdAt: now,
        updatedAt: now
      })
    )

    return { questionId, decisionId, deferredName }
  })

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Overturns WS', slug: workspaceId, createdAt: now })
  yield* db.insert(users).values([
    { id: ada, name: 'Ada', email: `${ada}@example.test` },
    { id: bea, name: 'Bea', email: `${bea}@example.test` },
    { id: cy, name: 'Cy', email: `${cy}@example.test` }
  ])
  yield* db.insert(members).values([
    { id: `${id}-m-ada`, organizationId: workspaceId, userId: ada, role: 'owner', createdAt: now },
    { id: `${id}-m-bea`, organizationId: workspaceId, userId: bea, role: 'member', createdAt: now },
    { id: `${id}-m-cy`, organizationId: workspaceId, userId: cy, role: 'member', createdAt: now }
  ])
  yield* seedTeam(db, { workspaceId, teamId, key: 'OV' })
  yield* db.insert(teamMembers).values([
    { id: `${ada}-team`, teamId, userId: ada, createdAt: now },
    { id: `${bea}-team`, teamId, userId: bea, createdAt: now },
    { id: `${cy}-team`, teamId, userId: cy, createdAt: now }
  ])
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

contract('Decision overturns on Postgres', () => {
  beforeAll(() => inApp(seed), 60_000)
  afterAll(() => runtime.dispose())

  it.live('enforces all refusal rules and concurrent duplicate guard', () =>
    Effect.gen(function* () {
      const driven = yield* drivenMission
      const asker = yield* admitRun({ missionId: driven.missionId })

      const personDecision = yield* seedPmDecision({
        missionId: driven.missionId,
        pmRunId: driven.pmRunId,
        askerRunId: asker.runId,
        chosenBy: 'person'
      })

      const notPm = yield* inApp(
        Effect.flip(
          ProgramRunStore.use(store =>
            store.overturnDecision({ decisionId: personDecision.decisionId, userId: bea, isWorkspaceAdmin: false })
          )
        )
      )

      expect(String(notPm)).toContain('PM')

      const supersededDecision = yield* seedPmDecision({
        missionId: driven.missionId,
        pmRunId: driven.pmRunId,
        askerRunId: asker.runId,
        status: 'superseded'
      })

      const superseded = yield* inApp(
        Effect.flip(
          ProgramRunStore.use(store =>
            store.overturnDecision({ decisionId: supersededDecision.decisionId, userId: bea, isWorkspaceAdmin: false })
          )
        )
      )

      expect(String(superseded)).toContain('superseded')

      const deprecatedDecision = yield* seedPmDecision({
        missionId: driven.missionId,
        pmRunId: driven.pmRunId,
        askerRunId: asker.runId,
        status: 'deprecated'
      })

      const deprecated = yield* inApp(
        Effect.flip(
          ProgramRunStore.use(store =>
            store.overturnDecision({ decisionId: deprecatedDecision.decisionId, userId: bea, isWorkspaceAdmin: false })
          )
        )
      )

      expect(String(deprecated)).toContain('active')

      const active = yield* seedPmDecision({
        missionId: driven.missionId,
        pmRunId: driven.pmRunId,
        askerRunId: asker.runId,
        eligibleMemberIds: [bea],
        allowWorkspaceAdmins: false
      })

      const wrongPerson = yield* inApp(
        Effect.flip(
          ProgramRunStore.use(store =>
            store.overturnDecision({ decisionId: active.decisionId, userId: cy, isWorkspaceAdmin: false })
          )
        )
      )

      expect(String(wrongPerson)).toContain('answered')

      const adminDisallowed = yield* inApp(
        Effect.flip(
          ProgramRunStore.use(store =>
            store.overturnDecision({ decisionId: active.decisionId, userId: ada, isWorkspaceAdmin: true })
          )
        )
      )

      expect(String(adminDisallowed)).toContain('answered')

      const taskRefused = yield* inApp(
        Effect.flip(
          ProgramRunStore.use(store =>
            store.overturnDecision({
              decisionId: active.decisionId,
              userId: bea,
              isWorkspaceAdmin: false,
              taskCanAnswer: false
            })
          )
        )
      )

      expect(String(taskRefused)).toContain('answered')

      // Concurrent duplicate guard: only one open overturn Question may be created.
      const attempts = yield* Effect.promise(() =>
        Promise.allSettled([
          runtime.runPromise(
            ProgramRunStore.use(store =>
              store.overturnDecision({ decisionId: active.decisionId, userId: bea, isWorkspaceAdmin: false })
            )
          ),
          runtime.runPromise(
            ProgramRunStore.use(store =>
              store.overturnDecision({ decisionId: active.decisionId, userId: bea, isWorkspaceAdmin: false })
            )
          )
        ])
      )

      const fulfilled = attempts.filter(attempt => attempt.status === 'fulfilled')
      const rejected = attempts.filter(attempt => attempt.status === 'rejected')

      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)

      const first = fulfilled[0]

      if (first === undefined) return yield* Effect.die('expected one fulfilled overturn')

      const opened = first.value

      expect(opened.runId).toBe(driven.pmRunId)
      expect(opened.stepKey).toBe(`overturn:${active.decisionId}`)
      expect(opened.humanOnly).toBe(true)
      expect(opened.overturns).toEqual({ decisionId: active.decisionId, optionId: 'flat' })
      expect(opened.decision?.options).toEqual(sampleDecision.options)
      expect(opened.decision?.blocks).toEqual(sampleBlocks)
      expect(opened.responderPolicy).toEqual({ eligibleMemberIds: [bea], allowWorkspaceAdmins: false })
      expect(recordsDecision(opened)).toBe(false)

      // Appears in Needs you for Bea, NOT for Ada or Cy.
      const beaNeedsYou = yield* inApp(
        Effect.gen(function* () {
          const actor = { actorType: 'human' as const, actorId: bea, userId: bea }
          const viewer = yield* resolveDecisionInboxViewer(actor, workspaceId)

          return yield* readDecisionInboxNeedsYou(actor, viewer, {})
        })
      )

      const adaNeedsYou = yield* inApp(
        Effect.gen(function* () {
          const actor = { actorType: 'human' as const, actorId: ada, userId: ada }
          const viewer = yield* resolveDecisionInboxViewer(actor, workspaceId)

          return yield* readDecisionInboxNeedsYou(actor, viewer, {})
        })
      )

      expect(beaNeedsYou.items.some(item => item.ref === 'question' && item.id === opened.id)).toBe(true)
      expect(adaNeedsYou.items.some(item => item.ref === 'question' && item.id === opened.id)).toBe(false)
    })
  )

  it.live('choosing another option replaces the PM decision, triggers write-back, and never rewinds the asker', () =>
    Effect.gen(function* () {
      const driven = yield* drivenMission
      const asker = yield* admitRun({ missionId: driven.missionId })

      const original = yield* seedPmDecision({
        missionId: driven.missionId,
        pmRunId: driven.pmRunId,
        askerRunId: asker.runId,
        eligibleMemberIds: [bea]
      })

      const [askerBefore] = yield* inDb(db => db.select().from(runs).where(eq(runs.id, asker.runId)))

      const [deferredBefore] = yield* inDb(db =>
        db
          .select()
          .from(runJournalDeferreds)
          .where(and(eq(runJournalDeferreds.runId, asker.runId), eq(runJournalDeferreds.name, original.deferredName)))
      )

      const opened = yield* inApp(
        ProgramRunStore.use(store =>
          store.overturnDecision({ decisionId: original.decisionId, userId: bea, isWorkspaceAdmin: false })
        )
      )

      yield* inApp(
        ProgramRunStore.use(store =>
          store.answerQuestion({
            questionId: opened.id,
            value: 'shadow',
            answeredByUserId: bea,
            idempotencyKey: `ans-${createId()}`
          })
        )
      )

      const recorded = yield* inDb(db => db.select().from(decisions).where(eq(decisions.questionId, opened.id)))

      // General recorder skipped it; overturn recorder wrote exactly one replacing Decision.
      expect(recorded).toHaveLength(1)

      const replacement = recorded[0]

      if (replacement === undefined) return yield* Effect.die('expected replacing Decision')

      expect(replacement.supersedesDecisionId).toBe(original.decisionId)
      expect(replacement.status).toBe('active')
      expect(replacement.chosenByJson).toEqual({ person: bea })
      expect(replacement.choiceJson).toEqual({ optionId: 'shadow', label: 'Shadows' })
      expect(replacement.noPm).toBe(false)

      const replacementView = yield* inApp(DecisionService.use(service => service.get(replacement.id)))

      expect(replacementView.replacesDecisionId).toBe(original.decisionId)

      const [oldAfter] = yield* inDb(db => db.select().from(decisions).where(eq(decisions.id, original.decisionId)))

      expect(oldAfter?.status).toBe('superseded')

      const recordedEvents = yield* inDb(db =>
        db
          .select()
          .from(events)
          .where(and(eq(events.workspaceId, workspaceId), eq(events.eventType, decisionRecordedEvent)))
      )

      expect(recordedEvents.some(event => payloadHasDecisionId(event.payloadJson, replacement.id))).toBe(true)

      // Original Run and its deferred were never rewound.
      const [askerAfter] = yield* inDb(db => db.select().from(runs).where(eq(runs.id, asker.runId)))

      const [deferredAfter] = yield* inDb(db =>
        db
          .select()
          .from(runJournalDeferreds)
          .where(and(eq(runJournalDeferreds.runId, asker.runId), eq(runJournalDeferreds.name, original.deferredName)))
      )

      expect(askerAfter?.updatedAt).toEqual(askerBefore?.updatedAt)
      expect(deferredAfter).toEqual(deferredBefore)
    })
  )

  it.live('choosing the PM own option or closing as no_longer_needed records no Decision', () =>
    Effect.gen(function* () {
      const driven = yield* drivenMission
      const asker = yield* admitRun({ missionId: driven.missionId })

      // Case 1: choosing the PM's own option.
      const same = yield* seedPmDecision({
        missionId: driven.missionId,
        pmRunId: driven.pmRunId,
        askerRunId: asker.runId,
        eligibleMemberIds: [bea]
      })

      const openedSame = yield* inApp(
        ProgramRunStore.use(store =>
          store.overturnDecision({ decisionId: same.decisionId, userId: bea, isWorkspaceAdmin: false })
        )
      )

      const answeredSame = yield* inApp(
        ProgramRunStore.use(store =>
          store.answerQuestion({
            questionId: openedSame.id,
            value: 'flat',
            answeredByUserId: bea,
            idempotencyKey: `ans-${createId()}`
          })
        )
      )

      expect(answeredSame.status).toBe('answered')
      expect(
        yield* inDb(db => db.select().from(decisions).where(eq(decisions.questionId, openedSame.id)))
      ).toHaveLength(0)

      const [sameOld] = yield* inDb(db => db.select().from(decisions).where(eq(decisions.id, same.decisionId)))

      expect(sameOld?.status).toBe('active')

      // Case 2: closing as no_longer_needed.
      const closedCase = yield* seedPmDecision({
        missionId: driven.missionId,
        pmRunId: driven.pmRunId,
        askerRunId: asker.runId,
        eligibleMemberIds: [bea]
      })

      const openedClosed = yield* inApp(
        ProgramRunStore.use(store =>
          store.overturnDecision({ decisionId: closedCase.decisionId, userId: bea, isWorkspaceAdmin: false })
        )
      )

      yield* inApp(ProgramRunStore.use(store => store.stop(driven.pmRunId, 'pm stopped', ada)))

      const [closedRow] = yield* inDb(db => db.select().from(questions).where(eq(questions.id, openedClosed.id)))

      expect(closedRow?.status).toBe('no_longer_needed')
      expect(
        yield* inDb(db => db.select().from(decisions).where(eq(decisions.questionId, openedClosed.id)))
      ).toHaveLength(0)

      const [closedOld] = yield* inDb(db => db.select().from(decisions).where(eq(decisions.id, closedCase.decisionId)))

      expect(closedOld?.status).toBe('active')

      // Can reopen after previous overturn closed as no_longer_needed.
      const reopened = yield* inApp(
        ProgramRunStore.use(store =>
          store.overturnDecision({ decisionId: closedCase.decisionId, userId: bea, isWorkspaceAdmin: false })
        )
      )

      expect(reopened.status).toBe('open')
    })
  )

  it.live('taste overturn proposes a Taste Memory with choice and conversation words without auto-approving', () =>
    Effect.gen(function* () {
      const driven = yield* drivenMission
      const asker = yield* admitRun({ missionId: driven.missionId })

      const taste = yield* seedPmDecision({
        missionId: driven.missionId,
        pmRunId: driven.pmRunId,
        askerRunId: asker.runId,
        kind: 'taste',
        eligibleMemberIds: [ada],
        allowWorkspaceAdmins: true
      })

      // Ada is workspace owner/reviewer — proposing must STILL never auto-approve!
      const opened = yield* inApp(
        ProgramRunStore.use(store =>
          store.overturnDecision({ decisionId: taste.decisionId, userId: ada, isWorkspaceAdmin: true })
        )
      )

      yield* inDb(db =>
        db.insert(questionMessages).values({
          id: createId(),
          questionId: opened.id,
          sequence: 1,
          userId: ada,
          words: 'Use soft shadows on elevated cards so hierarchy stays clear.',
          idempotencyKey: `msg-${createId()}`,
          createdAt: toDate(wallClockMillis())
        })
      )

      yield* inApp(
        ProgramRunStore.use(store =>
          store.answerQuestion({
            questionId: opened.id,
            value: 'shadow',
            answeredByUserId: ada,
            idempotencyKey: `ans-${createId()}`
          })
        )
      )

      const [replacement] = yield* inDb(db => db.select().from(decisions).where(eq(decisions.questionId, opened.id)))

      expect(replacement).toBeDefined()
      expect(replacement?.supersedesDecisionId).toBe(taste.decisionId)
      expect(replacement?.kind).toBe('taste')
      expect(replacement?.writeBacksJson).toHaveLength(1)

      const writeBack = replacement?.writeBacksJson[0]

      expect(writeBack?.kind).toBe('taste_memory_proposed')
      expect(writeBack?.status).toBe('applied')
      expect(writeBack?.ids).toHaveLength(1)

      const memoryId = writeBack?.ids[0]

      if (memoryId === undefined) return yield* Effect.die('expected proposed Taste Memory id')

      const [memory] = yield* inDb(db => db.select().from(memories).where(eq(memories.id, memoryId)))

      expect(memory?.kind).toBe('taste')
      expect(memory?.status).toBe('proposed')
      expect(memory?.approvedByUserId).toBeNull()
      expect(memory?.sourceType).toBe('decision')
      expect(memory?.sourceId).toBe(replacement?.id)
      expect(memory?.content).toContain('Shadows')
      expect(memory?.content).toContain('Use soft shadows on elevated cards so hierarchy stays clear.')
    })
  )
})
