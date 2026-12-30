import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb, ProgramRunStore, type ClaimedOrchestration, type ProgramLease } from '@kitman/application'
import { deployedLoop } from '@kitman/application/deployed-loop'
import { createId, type DecisionDeclaration } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  decisions,
  members,
  missionMembers,
  missions,
  notifications,
  organizations,
  pmRuns,
  questions,
  runnerReplicas,
  runners,
  runs,
  teamDeliverySettings,
  teamMembers,
  users,
  visions
} from '@kitman/db'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTeam } from '@kitman/db/test-tasks'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { and, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { inspect } from 'node:util'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `mission-decisions-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const bea = `${id}-bea`

const teamId = `${id}-team`

const runnerId = `${id}-runner`

const loopId = 'decide'

const runtime = ManagedRuntime.make(
  Layer.unwrap(
    Effect.map(scratchDatabaseUrl('mission-decisions'), url =>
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

const auth = {
  handler: () => new Response('auth'),
  api: {
    oauth2UserInfo: ({ headers }: { readonly headers: Headers }) => {
      const userId = headers.get('authorization')?.replace('Bearer ', '')

      return Promise.resolve(userId === undefined ? null : { sub: userId, name: userId })
    },
    getSession: () => Promise.resolve(null),
    getAgentSession: () => Promise.resolve(null)
  }
}

const started = Effect.runSync(
  Effect.cached(
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const context = yield* Effect.context<never>()

          // SAFETY: the stub covers the auth calls the routes under test make.
          return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
        })
      )
    )
  )
)

const clientOf = (person: string) =>
  new KitmanEffectClient({
    baseUrl: 'http://kitman.test',
    headers: { authorization: `Bearer ${person}` },
    fetch: Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) =>
        Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
      { preconnect: () => {} }
    )
  })

const asAda = clientOf(ada)

const asBea = clientOf(bea)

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

const asking = (options: { readonly missionId?: string } = {}) =>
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
          ...(options.missionId === undefined ? undefined : { missionId: options.missionId })
        })
      )
    )

    const claimed = yield* claimOf(admitted.id)

    return { runId: admitted.id, lease: leaseOf(claimed) }
  })

const drivenMission = Effect.gen(function* () {
  const visionId = `${id}-vision-${createId()}`
  const missionId = `${id}-mission-${createId()}`

  yield* inDb(db =>
    db.insert(visions).values({ id: visionId, workspaceId, name: 'Calm delivery', status: 'active', ownerId: ada })
  )
  yield* inDb(db =>
    db
      .insert(missions)
      .values({ id: missionId, workspaceId, name: 'Checkout', status: 'active', visionId, leadId: ada })
  )

  const pm = yield* asking()
  const child = yield* asking({ missionId })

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

const mergeDecision = (overrides: Partial<DecisionDeclaration> = {}): DecisionDeclaration => ({
  options: [
    { id: 'merge', label: 'Merge it', consequence: 'The change lands.', action: 'Merge' },
    { id: 'hold', label: 'Hold it', consequence: 'Nothing lands until you say so.' }
  ],
  recommendation: { option: 'merge', why: 'Review approved it and the checks pass.' },
  ...overrides
})

const ask = (lease: ProgramLease, prompt: string, decision: DecisionDeclaration) => {
  const step = `decide-${createId()}`

  return inApp(
    ProgramRunStore.use(store =>
      store.putQuestion(lease, {
        step,
        prompt,
        deferredName: `ask/${step}`,
        decision
      })
    )
  )
}

const decisionsForQuestion = (questionId: string) =>
  inDb(db => db.select().from(decisions).where(eq(decisions.questionId, questionId)))

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Decisions', slug: workspaceId, createdAt: now })

  for (const [person, role] of [
    [ada, 'owner'],
    [bea, 'member']
  ] as const) {
    yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.test` })
    yield* db
      .insert(members)
      .values({ id: `${person}-member`, organizationId: workspaceId, userId: person, role, createdAt: now })
  }

  yield* seedTeam(db, { workspaceId, teamId, key: 'DEC' })
  yield* db.insert(teamMembers).values([
    { id: `${ada}-team`, teamId, userId: ada, createdAt: now },
    { id: `${bea}-team`, teamId, userId: bea, createdAt: now }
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

contract('Mission Decision recording on Postgres', () => {
  beforeAll(() => inApp(seed), 60_000)
  afterAll(() => runtime.dispose())

  it.live("records a person's answer on a Mission Run's Question with choice, chooser, kind and empty writeBacks", () =>
    Effect.gen(function* () {
      const missionId = `${id}-person-mission-${createId()}`

      yield* inDb(db => db.insert(missions).values({ id: missionId, workspaceId, name: 'Ship', status: 'active' }))

      const { lease } = yield* asking({ missionId })
      const asked = yield* ask(lease, 'Use the new checkout copy?', mergeDecision({ kind: 'taste' }))

      yield* inApp(
        ProgramRunStore.use(store =>
          store.answerQuestion({
            questionId: asked.id,
            value: 'merge',
            answeredByUserId: ada,
            idempotencyKey: createId()
          })
        )
      )

      const rows = yield* decisionsForQuestion(asked.id)

      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        workspaceId,
        scopeType: 'mission',
        scopeId: missionId,
        title: 'Use the new checkout copy?',
        status: 'active',
        decision: 'Merge it',
        questionId: asked.id,
        choiceJson: { optionId: 'merge', label: 'Merge it' },
        chosenByJson: { person: ada },
        kind: 'taste',
        precedentJson: null,
        writeBacksJson: [],
        approvedByActorType: 'human',
        approvedByActorId: ada
      })
    })
  )

  it.live("records a Mission PM's answer with answeredByRunId, level 'mission', reason, kind, and precedent", () =>
    Effect.gen(function* () {
      const { missionId, pmRunId, pmLease } = yield* drivenMission
      yield* inDb(db =>
        db.update(missions).set({ promise: 'Only verified changes merge.' }).where(eq(missions.id, missionId))
      )
      const { lease } = yield* asking({ missionId })
      const asked = yield* ask(lease, 'Merge this change?', mergeDecision())
      const precedent = { mission: { missionId, part: 'promise' as const } }

      expect(asked.pmTurn).toEqual({ level: 'mission', state: 'open' })

      yield* inApp(
        ProgramRunStore.use(store =>
          store.pmAnswer(pmLease, {
            questionId: asked.id,
            value: 'hold',
            reason: 'Wait for staging verification.',
            kind: 'routine',
            precedent
          })
        )
      )

      const rows = yield* decisionsForQuestion(asked.id)

      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        scopeType: 'mission',
        scopeId: missionId,
        title: 'Merge this change?',
        decision: 'Hold it',
        rationale: 'Wait for staging verification.',
        questionId: asked.id,
        choiceJson: { optionId: 'hold', label: 'Hold it' },
        chosenByJson: { pm: { runId: pmRunId, level: 'mission' } },
        kind: 'routine',
        precedentJson: precedent,
        writeBacksJson: []
      })
      expect(rows[0]?.chosenByJson).toEqual({ pm: { runId: pmRunId, level: 'mission' } })
    })
  )

  it.live(
    "opens the Vision PM's turn on Mission PM hand-on, tells no person, and records the Vision PM's answer on the Vision with level 'vision'",
    () =>
      Effect.gen(function* () {
        const { visionId, missionId, visionPmRunId, visionPmLease, pmLease } = yield* drivenMission
        const visionDecisionId = `${id}-vision-decision-${createId()}`
        const visionQuestionId = `${id}-vision-q-${createId()}`

        yield* inDb(db =>
          db.insert(decisions).values({
            id: visionDecisionId,
            workspaceId,
            scopeType: 'vision',
            scopeId: visionId,
            title: 'Calm tone',
            status: 'active',
            decision: 'Keep copy concise and calm.',
            rationale: 'Set by Vision owner.',
            questionId: visionQuestionId,
            approvedByActorType: 'human',
            approvedByActorId: ada
          })
        )

        const { lease, runId } = yield* asking({ missionId })

        const asked = yield* ask(lease, 'Use concise copy?', {
          options: [
            { id: 'concise', label: 'Concise', consequence: 'Matches calm tone.' },
            { id: 'verbose', label: 'Verbose', consequence: 'Adds explanation.' }
          ],
          recommendation: { option: 'concise', why: 'Shorter is easier to scan.' },
          kind: 'taste'
        })

        const handedOn = yield* inApp(
          ProgramRunStore.use(store =>
            store.handOn(pmLease, {
              questionId: asked.id,
              kind: 'taste',
              recommendation: 'concise',
              reason: 'No Mission-level precedent covers this copy.'
            })
          )
        )

        expect(handedOn.pmTurn).toEqual({ level: 'vision', state: 'open' })
        expect(handedOn.handedOn).toEqual([
          { level: 'mission', kind: 'taste', reason: 'No Mission-level precedent covers this copy.' }
        ])

        const missionNotices = yield* inDb(db =>
          db
            .select({ id: notifications.id })
            .from(notifications)
            .where(and(eq(notifications.subjectId, runId), eq(notifications.kind, 'question_waiting')))
        )

        expect(missionNotices).toEqual([])

        // Mission PM can no longer answer or read grounds once the turn passed to the Vision PM.
        const refusedMission = yield* inApp(
          Effect.flip(
            ProgramRunStore.use(store =>
              store.pmAnswer(pmLease, {
                questionId: asked.id,
                value: 'concise',
                reason: 'Trying after hand-on.',
                kind: 'taste',
                precedent: { decision: visionDecisionId }
              })
            )
          )
        )

        expect(refusedMission).toMatchObject({ code: 'not_the_pm' })

        // Vision PM receives Vision Decisions and Mission PM's recommendation/reason in grounds.
        const grounds = yield* inApp(
          ProgramRunStore.use(store => store.pmQuestionGrounds(visionPmLease, { questionId: asked.id }))
        )

        expect(grounds.vision?.id).toBe(visionId)
        expect(grounds.visionDecisions?.map(d => d.id)).toContain(visionDecisionId)
        expect(grounds.handedOn).toEqual([
          {
            level: 'mission',
            kind: 'taste',
            recommendation: 'concise',
            reason: 'No Mission-level precedent covers this copy.'
          }
        ])

        // Vision PM reads the run.question_asked event, starting its turn clock.
        const eventsRead = yield* inApp(
          ProgramRunStore.use(store =>
            store.readEvents(visionPmLease, { step: 'vision-events', types: ['run.question_asked'], after: 0 })
          )
        )

        expect(eventsRead.events.some(e => e.data.questionId === asked.id && e.data.handedOnTo === 'vision')).toBe(true)

        const [afterRead] = yield* inDb(db => db.select().from(questions).where(eq(questions.id, asked.id)))

        expect(afterRead?.pmTurnReadAt).toBeInstanceOf(Date)

        // Vision PM answers citing the Vision Decision.
        const answered = yield* inApp(
          ProgramRunStore.use(store =>
            store.pmAnswer(visionPmLease, {
              questionId: asked.id,
              value: 'concise',
              reason: 'Matches the Vision decision on calm tone.',
              kind: 'taste',
              precedent: { decision: visionDecisionId }
            })
          )
        )

        expect(answered.pmTurn).toBe('ended')

        const rows = yield* decisionsForQuestion(asked.id)

        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({
          scopeType: 'vision',
          scopeId: visionId,
          title: 'Use concise copy?',
          decision: 'Concise',
          rationale: 'Matches the Vision decision on calm tone.',
          questionId: asked.id,
          choiceJson: { optionId: 'concise', label: 'Concise' },
          chosenByJson: { pm: { runId: visionPmRunId, level: 'vision' } },
          kind: 'taste',
          precedentJson: { decision: visionDecisionId },
          writeBacksJson: []
        })
      })
  )

  it.live('sends a Mission PM hand-on straight to the person when the Mission has no Vision PM', () =>
    Effect.gen(function* () {
      const missionId = `${id}-solo-mission-${createId()}`

      yield* inDb(db =>
        db.insert(missions).values({ id: missionId, workspaceId, name: 'Solo', status: 'active', leadId: ada })
      )

      const pm = yield* asking()
      const child = yield* asking({ missionId })

      yield* inDb(db =>
        db.insert(pmRuns).values({ runId: pm.runId, workspaceId, missionId, startedBy: ada, idempotencyKey: pm.runId })
      )
      yield* inDb(db =>
        db
          .update(runs)
          .set({ parentRunId: pm.runId, parentDeferredName: 'call/pm-mission' })
          .where(eq(runs.id, child.runId))
      )
      yield* inDb(db =>
        db.update(missions).set({ pmRunId: pm.runId, pmChildRunId: child.runId }).where(eq(missions.id, missionId))
      )

      const { lease, runId } = yield* asking({ missionId })
      const asked = yield* ask(lease, 'Change the plan?', mergeDecision())

      const handedOn = yield* inApp(
        ProgramRunStore.use(store =>
          store.handOn(child.lease, {
            questionId: asked.id,
            kind: 'direction',
            recommendation: 'hold',
            reason: 'Changes the long-term direction.'
          })
        )
      )

      expect(handedOn.pmTurn).toBe('ended')
      expect(handedOn.handedOn).toEqual([
        { level: 'mission', kind: 'direction', reason: 'Changes the long-term direction.' }
      ])

      const notices = yield* inDb(db =>
        db
          .select({ id: notifications.id })
          .from(notifications)
          .where(and(eq(notifications.subjectId, runId), eq(notifications.kind, 'question_waiting')))
      )

      expect(notices).toHaveLength(1)
    })
  )

  it.live('records an unanswered rule applied by the clock, and records nothing for a Run with no Mission', () =>
    Effect.gen(function* () {
      const missionId = `${id}-unanswered-mission-${createId()}`

      yield* inDb(db => db.insert(missions).values({ id: missionId, workspaceId, name: 'Clock', status: 'active' }))

      const inMission = yield* asking({ missionId })
      const noMission = yield* asking()
      const on = toIso(wallClockMillis() + 60_000)

      const missionQuestion = yield* ask(
        inMission.lease,
        'Hold if nobody answers?',
        mergeDecision({ unanswered: { on, applies: 'hold' } })
      )

      const standaloneQuestion = yield* ask(noMission.lease, 'Standalone question?', mergeDecision())

      yield* inApp(ProgramRunStore.use(store => store.answerDueDefaults(toDate(wallClockMillis() + 120_000))))

      const missionRows = yield* decisionsForQuestion(missionQuestion.id)

      expect(missionRows).toHaveLength(1)
      expect(missionRows[0]).toMatchObject({
        scopeType: 'mission',
        scopeId: missionId,
        questionId: missionQuestion.id,
        decision: 'Hold it',
        choiceJson: { optionId: 'hold', label: 'Hold it' },
        chosenByJson: { unanswered: true },
        writeBacksJson: []
      })

      yield* inApp(
        ProgramRunStore.use(store =>
          store.answerQuestion({
            questionId: standaloneQuestion.id,
            value: 'merge',
            answeredByUserId: ada,
            idempotencyKey: createId()
          })
        )
      )

      expect(yield* decisionsForQuestion(standaloneQuestion.id)).toEqual([])
    })
  )

  it.live('records a full-auto settle with chosenBy auto and the auto option', () =>
    Effect.gen(function* () {
      const missionId = `${id}-auto-mission-${createId()}`

      yield* inDb(db => db.insert(missions).values({ id: missionId, workspaceId, name: 'Auto', status: 'active' }))
      yield* inDb(db =>
        db
          .insert(teamDeliverySettings)
          .values({ teamId, workspaceId, delivery: 'auto' })
          .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { delivery: 'auto' } })
      )

      const { lease } = yield* asking({ missionId })
      const asked = yield* ask(lease, 'Auto-merge this patch?', mergeDecision({ auto: 'merge' }))

      expect(asked.answer).toMatchObject({ value: 'merge', byAuto: true })

      const rows = yield* decisionsForQuestion(asked.id)

      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        scopeType: 'mission',
        scopeId: missionId,
        questionId: asked.id,
        decision: 'Merge it',
        choiceJson: { optionId: 'merge', label: 'Merge it' },
        chosenByJson: { auto: true },
        writeBacksJson: []
      })
    }).pipe(Effect.ensuring(inDb(db => db.delete(teamDeliverySettings).where(eq(teamDeliverySettings.teamId, teamId)))))
  )

  it.live('records a drafted choice with its label and no optionId', () =>
    Effect.gen(function* () {
      const missionId = `${id}-drafted-mission-${createId()}`

      yield* inDb(db => db.insert(missions).values({ id: missionId, workspaceId, name: 'Drafted', status: 'active' }))

      const { lease } = yield* asking({ missionId })
      const asked = yield* ask(lease, 'How should we proceed?', mergeDecision())

      yield* inDb(db =>
        db
          .update(questions)
          .set({
            draftedOptionsJson: [
              {
                id: 'drafted-1',
                label: 'Ship behind a flag',
                consequence: 'Only internal users see it.',
                drafted: { fromMessageId: 'msg-1' }
              }
            ]
          })
          .where(eq(questions.id, asked.id))
      )

      yield* inApp(
        ProgramRunStore.use(store =>
          store.answerQuestion({
            questionId: asked.id,
            value: 'drafted-1',
            answeredByUserId: ada,
            idempotencyKey: createId()
          })
        )
      )

      const rows = yield* decisionsForQuestion(asked.id)

      expect(rows).toHaveLength(1)
      expect(rows[0]?.decision).toBe('Ship behind a flag')
      expect(rows[0]?.choiceJson).toEqual({ label: 'Ship behind a flag' })
      expect('optionId' in (rows[0]?.choiceJson ?? {})).toBe(false)
    })
  )

  it.live('pages Mission Decisions newest first by cursor and refuses a person who cannot see a private Mission', () =>
    Effect.gen(function* () {
      const privateMissionId = `${id}-private-mission-${createId()}`

      yield* inDb(db =>
        db
          .insert(missions)
          .values({ id: privateMissionId, workspaceId, name: 'Secret', status: 'active', visibility: 'private' })
      )
      yield* inDb(db =>
        db.insert(missionMembers).values({
          missionId: privateMissionId,
          userId: ada,
          createdAt: toDate(wallClockMillis())
        })
      )

      const createdIds: string[] = []

      for (const [index, label] of ['First', 'Second', 'Third'].entries()) {
        const decisionId = `${id}-paged-${index}-${createId()}`
        const at = toDate(1_700_000_000_000 + index * 1000)

        createdIds.push(decisionId)
        yield* inDb(db =>
          db.insert(decisions).values({
            id: decisionId,
            workspaceId,
            scopeType: 'mission',
            scopeId: privateMissionId,
            title: `${label} decision`,
            status: 'active',
            decision: label,
            rationale: 'Recorded.',
            questionId: `${id}-q-${index}`,
            choiceJson: { label },
            chosenByJson: { person: ada },
            writeBacksJson: [],
            approvedByActorType: 'human',
            approvedByActorId: ada,
            createdAt: at,
            updatedAt: at
          })
        )
      }

      const firstPage = yield* asAda.listDecisions('mission', privateMissionId, { limit: 2 })

      expect(firstPage.items.map(item => item.id)).toEqual([createdIds[2], createdIds[1]])
      expect(firstPage.nextCursor).toBeDefined()

      const firstCursor = firstPage.nextCursor ?? ''

      const secondPage = yield* asAda.listDecisions('mission', privateMissionId, {
        limit: 2,
        cursor: firstCursor
      })

      expect(secondPage.items.map(item => item.id)).toEqual([createdIds[0]])
      expect(secondPage.nextCursor).toBeUndefined()

      const refusedList = yield* Effect.flip(asBea.listDecisions('mission', privateMissionId))

      expect(refusedList.status).toBe(404)

      const refusedGet = yield* Effect.flip(asBea.getDecision(createdIds[0] ?? ''))

      expect(refusedGet.status).toBe(404)

      const privateVisionId = `${id}-private-vision-${createId()}`

      yield* inDb(db =>
        db
          .insert(visions)
          .values({ id: privateVisionId, workspaceId, name: 'Secret Vision', status: 'active', visibility: 'private' })
      )

      const refusedVision = yield* Effect.flip(asBea.listDecisions('vision', privateVisionId))

      expect(refusedVision.status).toBe(404)
    })
  )

  it.live('enforces that mission and vision Decisions carry a questionId', () =>
    Effect.gen(function* () {
      for (const scopeType of ['mission', 'vision'] as const) {
        const error = yield* inApp(
          Effect.flip(
            KitmanDb.use(db =>
              db.insert(decisions).values({
                id: `${id}-missing-q-${scopeType}-${createId()}`,
                workspaceId,
                scopeType,
                scopeId: `${id}-any-${scopeType}`,
                title: 'Missing question',
                status: 'active',
                decision: 'Yes',
                rationale: 'No question link.',
                approvedByActorType: 'human',
                approvedByActorId: ada
              })
            )
          )
        )

        expect(inspect(error, { depth: 8 })).toMatch(/decisions_mission_vision_question_check/u)
      }
    })
  )
})
