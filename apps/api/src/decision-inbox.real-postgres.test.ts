import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId, LiveEventTypes } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  decisions,
  liveEvents,
  members,
  missionMembers,
  missions,
  missionUpdates,
  organizations,
  proposalComments,
  proposalRevisions,
  proposals,
  questionMessages,
  questions,
  runs,
  stepAttempts,
  taskRelations,
  tasks,
  teamMembers,
  users,
  visions
} from '@kitman/db'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { and, asc, eq, gt, sql } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { LiveEventService } from './services/live-event.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `di-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const bea = `${id}-bea`

const cy = `${id}-cy`

const teamId = `${id}-team`

const missionId = `${id}-mission`

const privateMissionId = `${id}-private-mission`

const visionId = `${id}-vision`

const t1 = `${id}-task-1`

const t2 = `${id}-task-2`

const t3 = `${id}-task-3`

const t4 = `${id}-task-4`

const r1 = `${id}-run-1`

const r2 = `${id}-run-2`

const r3 = `${id}-run-3`

const rPrivate = `${id}-run-private`

const attempt1 = `${id}-attempt-1`

const qHeldMost = `${id}-q-held-most`

const qOldestZero = `${id}-q-oldest-zero`

const qNewerZero = `${id}-q-newer-zero`

const qPmOpen = `${id}-q-pm-open`

const qPrivate = `${id}-q-private`

const pOpenForBea = `${id}-p-open-bea`

const pAdminOnly = `${id}-p-admin-only`

const pSelfAuthored = `${id}-p-self-authored`

const draftForAda = `${id}-draft-ada`

const draftForBea = `${id}-draft-bea`

const runtime = ManagedRuntime.make(
  Layer.unwrap(
    Effect.map(scratchDatabaseUrl('decision-inbox'), url =>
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
      const token = headers.get('authorization')?.replace('Bearer ', '')

      return Promise.resolve(token === undefined ? null : { sub: token, name: token })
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

const asCy = clientOf(cy)

const baseTime = toDate(Date.parse('2026-12-30T10:00:00.000Z'))

const at = (minutesOffset: number) => toDate(baseTime.getTime() + minutesOffset * 60_000)

const runValues = (runId: string, loopId: string, taskId: string | null, owner: string, mission?: string) => ({
  id: runId,
  workspaceId,
  teamId,
  taskId,
  loopId,
  resourceVersion: 1,
  claimable: false,
  status: 'blocked' as const,
  triggerJson: {
    event: 'manual.start',
    eventId: `${runId}-event`,
    occurredAt: at(0).toISOString(),
    metadata: { requestedByUserId: owner }
  },
  stateJson: { stepStates: [], resultMetadata: {} },
  contextJson:
    mission === undefined
      ? null
      : {
          startedBy: { kind: 'person' as const, userId: owner, attended: true },
          releaseTrigger: { trigger: 'manual' as const, layer: 'workspace' as const },
          mission: { id: mission, name: 'Public Mission' }
        },
  createdAt: at(0),
  updatedAt: at(0)
})

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Inbox Org', slug: workspaceId, createdAt: at(0) })

  for (const [userId, role, onboardingSeenAt] of [
    [ada, 'owner', at(1)],
    [bea, 'member', at(2)],
    [cy, 'member', at(3)]
  ] as const) {
    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.test` })
    yield* db.insert(members).values({
      id: `${userId}-member`,
      organizationId: workspaceId,
      userId,
      role,
      createdAt: at(0),
      onboardingSeenAt
    })
  }

  yield* seedTeam(db, { workspaceId, teamId, key: 'DIX' })
  yield* db.insert(teamMembers).values([
    { id: `${ada}-tm`, teamId, userId: ada, createdAt: at(0) },
    { id: `${bea}-tm`, teamId, userId: bea, createdAt: at(0) },
    { id: `${cy}-tm`, teamId, userId: cy, createdAt: at(0) }
  ])

  yield* db.insert(missions).values([
    {
      id: missionId,
      workspaceId,
      name: 'Decision Inbox',
      status: 'active',
      visibility: 'workspace',
      createdAt: at(0),
      updatedAt: at(0)
    },
    {
      id: privateMissionId,
      workspaceId,
      name: 'Secret Mission',
      status: 'active',
      visibility: 'private',
      createdAt: at(0),
      updatedAt: at(0)
    }
  ])
  yield* db.insert(missionMembers).values({ missionId: privateMissionId, userId: ada, createdAt: at(0) })

  yield* db.insert(visions).values({
    id: visionId,
    workspaceId,
    name: 'People Decide',
    ownerId: ada,
    status: 'active',
    visibility: 'workspace',
    createdAt: at(0),
    updatedAt: at(0)
  })

  yield* seedTask(db, { id: t1, workspaceId, teamId, key: 'DIX', number: 1 })
  yield* seedTask(db, { id: t2, workspaceId, teamId, key: 'DIX', number: 2 })
  yield* seedTask(db, { id: t3, workspaceId, teamId, key: 'DIX', number: 3 })
  yield* seedTask(db, { id: t4, workspaceId, teamId, key: 'DIX', number: 4 })

  yield* db.update(tasks).set({ missionId, title: 'Ship queue endpoint' }).where(eq(tasks.id, t1))
  yield* db.update(tasks).set({ missionId, title: 'Render held meter' }).where(eq(tasks.id, t2))
  yield* db.update(tasks).set({ missionId, title: 'Update desktop badge' }).where(eq(tasks.id, t3))
  yield* db.update(tasks).set({ missionId, title: 'Independent task' }).where(eq(tasks.id, t4))

  // t1 blocks t2, t2 blocks t3 -> qHeldMost on r1 (t1) holds 3 tasks (t1, t2, t3)
  yield* db.insert(taskRelations).values([
    {
      id: `${id}-rel-1`,
      workspaceId,
      kind: 'blocks',
      taskId: t1,
      relatedTaskId: t2,
      createdByActorType: 'system',
      createdByActorId: 'seed',
      createdAt: at(0)
    },
    {
      id: `${id}-rel-2`,
      workspaceId,
      kind: 'blocks',
      taskId: t2,
      relatedTaskId: t3,
      createdByActorType: 'system',
      createdByActorId: 'seed',
      createdAt: at(0)
    }
  ])

  yield* db
    .insert(runs)
    .values([
      runValues(r1, 'build', t1, ada),
      runValues(r2, 'review', null, bea, missionId),
      runValues(r3, 'plan', t4, ada),
      runValues(rPrivate, 'build', null, ada, privateMissionId)
    ])

  yield* db.insert(stepAttempts).values({
    id: attempt1,
    workspaceId,
    teamId,
    runId: r1,
    stepKey: 'design:1',
    sequence: 1,
    required: true,
    outputRejections: 0,
    reviewEvidenceJson: [],
    attempt: 1,
    status: 'running',
    launchJson: { role: 'designer', agentId: 'ui-agent', prompt: 'Pick meter place', outputSchema: {} },
    inputManifestJson: { manifestVersion: 1, assembledAt: at(10).toISOString(), entries: [] },
    executionJson: { agent: { id: 'ui-agent' }, metadata: { role: 'designer' } },
    createdAt: at(10),
    updatedAt: at(10)
  })

  // Open decision-schema question holding 3 tasks (t1, t2, t3), PM turn ended with hand-on reasons, bea holds pendingAnswer
  yield* db.insert(questions).values({
    id: qHeldMost,
    workspaceId,
    teamId,
    taskId: t1,
    runId: r1,
    stepKey: 'design:1',
    waitId: `${id}-wait-1`,
    stepAttemptId: attempt1,
    prompt: 'Where should the held meter sit? It controls the top of the queue.',
    contract: 'decision',
    decisionOptionsJson: [
      { id: 'top', label: 'Top of queue', consequence: 'Shows held work above rows.', action: 'Put at top' },
      { id: 'bottom', label: 'Bottom of queue', consequence: 'Keeps rows first.', action: 'Put at bottom' }
    ],
    decisionRecommendationJson: { option: 'top', why: 'Held work leads the Inbox.' },
    decisionBlocksJson: [{ kind: 'table', columns: ['Place', 'Fits'], rows: [['Top', 'Yes']] }],
    decisionKind: 'taste',
    holdsTaskIds: [t3],
    responderPolicyJson: { eligibleMemberIds: [ada, bea], allowWorkspaceAdmins: true },
    pmTurn: 'ended',
    pmTurnEndedAt: at(12),
    handedOnJson: [
      {
        level: 'mission',
        kind: 'taste',
        recommendation: 'top',
        reason: 'No guide section specifies meter placement.',
        runId: r1
      },
      {
        level: 'vision',
        kind: 'direction',
        recommendation: 'top',
        reason: 'Needs a person to settle Inbox hierarchy.',
        runId: r1
      }
    ],
    askerWriting: true,
    pendingAnswerJson: {
      value: 'top',
      answeredByUserId: bea,
      idempotencyKey: `${id}-pending-bea`,
      answeredAt: at(23).toISOString(),
      settlesAt: at(120).toISOString()
    },
    pendingAnswerSettlesAt: at(120),
    status: 'open',
    createdAt: at(20),
    updatedAt: at(20)
  })

  yield* db.insert(questionMessages).values([
    {
      id: `${id}-msg-1`,
      questionId: qHeldMost,
      sequence: 1,
      userId: ada,
      words: 'Why not put it in the sidebar?',
      idempotencyKey: `${id}-m1`,
      createdAt: at(21)
    },
    {
      id: `${id}-msg-2`,
      questionId: qHeldMost,
      sequence: 2,
      runId: r1,
      stepKey: 'design:1',
      words: 'The sidebar is too narrow on phones.',
      idempotencyKey: `${id}-m2`,
      createdAt: at(22)
    }
  ])

  // Older question holding 0 tasks, no PM turn
  yield* db.insert(questions).values({
    id: qOldestZero,
    workspaceId,
    teamId,
    taskId: null,
    runId: r2,
    stepKey: 'ask-oldest',
    waitId: `${id}-wait-2`,
    deferredName: 'ask/oldest',
    prompt: 'Confirm the release channel. We will use beta otherwise.',
    contract: 'decision',
    decisionOptionsJson: [{ id: 'beta', label: 'Beta', consequence: 'Ships to beta users.' }],
    decisionRecommendationJson: { option: 'beta', why: 'Standard rollout.' },
    responderPolicyJson: { eligibleMemberIds: [ada, bea], allowWorkspaceAdmins: false },
    pmTurn: null,
    status: 'open',
    createdAt: at(5),
    updatedAt: at(5)
  })

  // Newer question holding 1 task (t4), no PM turn
  yield* db.insert(questions).values({
    id: qNewerZero,
    workspaceId,
    teamId,
    taskId: t4,
    runId: r3,
    stepKey: 'ask-newer',
    waitId: `${id}-wait-3`,
    deferredName: 'ask/newer',
    prompt: 'Should we archive the unused flag?',
    contract: 'decision',
    decisionOptionsJson: [{ id: 'archive', label: 'Archive', consequence: 'Removes the flag.' }],
    decisionRecommendationJson: { option: 'archive', why: 'No callers remain.' },
    responderPolicyJson: { eligibleMemberIds: [ada, bea], allowWorkspaceAdmins: false },
    pmTurn: null,
    status: 'open',
    createdAt: at(30),
    updatedAt: at(30)
  })

  // Question whose PM turn is STILL OPEN -> must NOT appear in Needs you!
  yield* db.insert(questions).values({
    id: qPmOpen,
    workspaceId,
    teamId,
    taskId: t4,
    runId: r3,
    stepKey: 'ask-pm-open',
    waitId: `${id}-wait-4`,
    deferredName: 'ask/pm-open',
    prompt: 'Still waiting on the PM turn.',
    contract: 'decision',
    decisionOptionsJson: [{ id: 'wait', label: 'Wait', consequence: 'Waits for PM.' }],
    decisionRecommendationJson: { option: 'wait', why: 'PM owns it.' },
    responderPolicyJson: { eligibleMemberIds: [ada, bea], allowWorkspaceAdmins: true },
    pmTurn: 'open',
    pmTurnLevel: 'mission',
    pmTurnRunId: r3,
    status: 'open',
    createdAt: at(1),
    updatedAt: at(1)
  })

  // Question on a private mission readable only by ada (not bea)
  yield* db.insert(questions).values({
    id: qPrivate,
    workspaceId,
    teamId,
    taskId: null,
    runId: rPrivate,
    stepKey: 'ask-private',
    waitId: `${id}-wait-5`,
    deferredName: 'ask/private',
    prompt: 'Private mission decision?',
    contract: 'decision',
    decisionOptionsJson: [{ id: 'yes', label: 'Yes', consequence: 'Continues private mission.' }],
    decisionRecommendationJson: { option: 'yes', why: 'Private.' },
    responderPolicyJson: { eligibleMemberIds: [ada, bea], allowWorkspaceAdmins: false },
    pmTurn: null,
    status: 'open',
    createdAt: at(2),
    updatedAt: at(2)
  })

  // Proposals
  yield* db.insert(proposals).values([
    {
      id: pOpenForBea,
      workspaceId,
      teamId,
      targetType: 'memory',
      targetId: `${id}-mem-1`,
      title: 'Remember button rules',
      summary: 'One solid button per page.',
      status: 'proposed',
      riskLevel: 'low',
      approvalPolicyJson: {
        mode: 'require_other_team_member',
        autonomousAgentApprovalAllowed: false,
        deniedViolationCodes: []
      },
      proposedByActorType: 'human',
      proposedByActorId: ada,
      askerWriting: false,
      createdAt: at(6),
      updatedAt: at(6)
    },
    {
      id: pAdminOnly,
      workspaceId,
      teamId,
      targetType: 'decision',
      title: 'Change workspace policy',
      summary: 'Admin-only policy proposal.',
      status: 'proposed',
      riskLevel: 'high',
      approvalPolicyJson: {
        mode: 'require_workspace_owner_or_admin',
        autonomousAgentApprovalAllowed: false,
        deniedViolationCodes: []
      },
      proposedByActorType: 'delegated_agent',
      proposedByActorId: `run:${r1}`,
      delegatedByUserId: cy,
      askerWriting: false,
      createdAt: at(7),
      updatedAt: at(7)
    },
    {
      id: pSelfAuthored,
      workspaceId,
      teamId,
      targetType: 'memory',
      title: 'Self authored by Bea',
      summary: 'Bea cannot approve her own proposal.',
      status: 'proposed',
      riskLevel: 'low',
      approvalPolicyJson: {
        mode: 'require_other_team_member',
        autonomousAgentApprovalAllowed: false,
        deniedViolationCodes: []
      },
      proposedByActorType: 'human',
      proposedByActorId: bea,
      askerWriting: false,
      createdAt: at(8),
      updatedAt: at(8)
    }
  ])

  yield* db.insert(proposalRevisions).values([
    {
      id: `${pOpenForBea}-rev1`,
      proposalId: pOpenForBea,
      revisionNumber: 1,
      payloadJson: { memory: { scopeType: 'team', scopeId: teamId, content: 'One solid button per page.' } },
      renderedDiffJson: {
        format: 'summary',
        title: 'Remember button rules',
        summary: 'Adds rule.',
        sections: [],
        refs: []
      },
      riskSummaryJson: { level: 'low', summary: 'Low risk.', reasons: [] },
      createdByActorType: 'human',
      createdByActorId: ada,
      createdAt: at(6)
    }
  ])

  yield* db.insert(proposalComments).values({
    id: `${id}-pc-1`,
    proposalId: pOpenForBea,
    revisionId: `${pOpenForBea}-rev1`,
    body: 'Looks clear to me.',
    actorType: 'human',
    actorId: ada,
    createdAt: at(7)
  })

  // Mission update drafts
  yield* db.insert(missionUpdates).values([
    {
      id: draftForAda,
      workspaceId,
      missionId,
      authorId: ada,
      health: 'on_track',
      note: 'Queue endpoint is ready for review.',
      draftedAt: at(9),
      draftedByRunId: r1,
      draftedByAgent: 'pm-agent',
      addresseeUserId: ada,
      writtenFromJson: { runs: 2, taskChanges: 3 }
    },
    {
      id: draftForBea,
      workspaceId,
      missionId,
      authorId: bea,
      health: 'at_risk',
      note: 'Waiting on layout choice.',
      draftedAt: at(11),
      draftedByRunId: r2,
      draftedByAgent: 'pm-agent',
      addresseeUserId: bea
    }
  ])

  // Decisions for pmAnsweredSince:
  // - ada's last decision at at(15)
  // - PM decision before at(15) at at(10) -> must NOT count for ada, MUST count for bea (since onboardingSeenAt=at(2))
  // - PM decision after at(15) at at(25) -> MUST count for both ada and bea
  // - PM decision on private mission at at(26) -> MUST count for ada only, NOT bea
  yield* db.insert(decisions).values([
    {
      id: `${id}-dec-pm-early`,
      workspaceId,
      scopeType: 'mission',
      scopeId: missionId,
      title: 'Early PM choice',
      status: 'active',
      decision: 'Use retry',
      rationale: 'Routine retry.',
      alternativesJson: [],
      consequencesJson: [],
      questionId: `${id}-old-q-1`,
      chosenByJson: { pm: { runId: r1, level: 'mission' } },
      kind: 'routine',
      approvedByActorType: 'agent',
      approvedByActorId: r1,
      createdAt: at(10),
      updatedAt: at(10)
    },
    {
      id: `${id}-dec-ada-last`,
      workspaceId,
      scopeType: 'mission',
      scopeId: missionId,
      title: 'Ada decided',
      status: 'active',
      decision: 'Keep layout',
      rationale: 'User choice.',
      alternativesJson: [],
      consequencesJson: [],
      questionId: `${id}-old-q-2`,
      chosenByJson: { person: ada },
      approvedByActorType: 'human',
      approvedByActorId: ada,
      createdAt: at(15),
      updatedAt: at(15)
    },
    {
      id: `${id}-dec-pm-late`,
      workspaceId,
      scopeType: 'mission',
      scopeId: missionId,
      title: 'Late PM choice',
      status: 'active',
      decision: 'Auto retry',
      rationale: 'Routine.',
      alternativesJson: [],
      consequencesJson: [],
      questionId: `${id}-old-q-3`,
      chosenByJson: { pm: { runId: r1, level: 'mission' } },
      kind: 'routine',
      approvedByActorType: 'agent',
      approvedByActorId: r1,
      createdAt: at(25),
      updatedAt: at(25)
    },
    {
      id: `${id}-dec-pm-private`,
      workspaceId,
      scopeType: 'mission',
      scopeId: privateMissionId,
      title: 'Private PM choice',
      status: 'active',
      decision: 'Secret',
      rationale: 'Routine.',
      alternativesJson: [],
      consequencesJson: [],
      questionId: `${id}-old-q-4`,
      chosenByJson: { pm: { runId: rPrivate, level: 'mission' } },
      kind: 'routine',
      approvedByActorType: 'agent',
      approvedByActorId: rPrivate,
      createdAt: at(26),
      updatedAt: at(26)
    }
  ])
})

contract('decisionInbox API, ranking, detail, count, and live triggers', () => {
  beforeAll(() => runtime.runPromise(seed))
  afterAll(() => runtime.dispose())

  it.effect('ranks needsYou by heldCount desc then askedAt asc, returns header metrics and exact count', () =>
    Effect.gen(function* () {
      const adaNeeds = yield* asAda.getDecisionInboxNeedsYou(workspaceId)
      const adaCount = yield* asAda.getDecisionInboxCount(workspaceId)

      // ada sees: qHeldMost (3), qNewerZero (1), qPrivate (0, at 2), qOldestZero (0, at 5), pAdminOnly (0, at 7), pSelfAuthored (0, at 8), draftForAda (0, at 9)
      // ada does NOT see: qPmOpen (pm_turn='open'), pOpenForBea (ada authored it), draftForBea (addressed to bea)
      expect(adaNeeds.items.map(item => [item.ref, item.id, item.heldCount])).toEqual([
        ['question', qHeldMost, 3],
        ['question', qNewerZero, 1],
        ['question', qPrivate, 0],
        ['question', qOldestZero, 0],
        ['proposal', pAdminOnly, 0],
        ['proposal', pSelfAuthored, 0],
        ['proposal', draftForAda, 0]
      ])
      expect(adaCount).toEqual({ count: 7 })
      expect(adaNeeds.header.heldTotal).toBe(4)
      expect(adaNeeds.header.segments).toEqual([
        { id: qHeldMost, heldCount: 3, missionId },
        { id: qNewerZero, heldCount: 1, missionId },
        { id: qPrivate, heldCount: 0, missionId: privateMissionId },
        { id: qOldestZero, heldCount: 0, missionId },
        { id: pAdminOnly, heldCount: 0 },
        { id: pSelfAuthored, heldCount: 0 },
        { id: draftForAda, heldCount: 0, missionId }
      ])
      // ada's last decision was at(15): only dec-pm-late (at 25) and dec-pm-private (at 26) count
      expect(adaNeeds.header.pmAnsweredSince).toEqual({ count: 2, since: at(15).toISOString() })

      const [first] = adaNeeds.items
      expect(first).toEqual({
        ref: 'question',
        id: qHeldMost,
        title: 'Ship queue endpoint',
        ask: 'Where should the held meter sit?',
        mission: { id: missionId, name: 'Decision Inbox' },
        kind: 'direction',
        heldCount: 3,
        askedAt: at(20).toISOString(),
        askedBy: { runId: r1, loop: 'build', agent: 'ui-agent' },
        handedOn: [
          { level: 'mission', kind: 'taste', reason: 'No guide section specifies meter placement.' },
          { level: 'vision', kind: 'direction', reason: 'Needs a person to settle Inbox hierarchy.' }
        ]
      })

      // Pagination preserves global header metrics
      const page1 = yield* asAda.getDecisionInboxNeedsYou(workspaceId, { limit: 2 })
      expect(page1.items.map(item => item.id)).toEqual([qHeldMost, qNewerZero])
      expect(page1.nextCursor).toBeDefined()
      expect(page1.header.heldTotal).toBe(4)
      expect(page1.header.segments).toHaveLength(7)

      const page2 = yield* asAda.getDecisionInboxNeedsYou(
        workspaceId,
        page1.nextCursor === undefined ? { limit: 10 } : { limit: 10, cursor: page1.nextCursor }
      )

      expect(page2.items.map(item => item.id)).toEqual([qPrivate, qOldestZero, pAdminOnly, pSelfAuthored, draftForAda])
      expect(page2.nextCursor).toBeUndefined()

      // bea has no decisions yet -> since = onboardingSeenAt (at 2); sees early + late public PM decisions (NOT private)
      const beaNeeds = yield* asBea.getDecisionInboxNeedsYou(workspaceId)
      const beaCount = yield* asBea.getDecisionInboxCount(workspaceId)

      expect(beaNeeds.items.map(item => [item.ref, item.id, item.heldCount])).toEqual([
        ['question', qHeldMost, 3],
        ['question', qNewerZero, 1],
        ['question', qOldestZero, 0],
        ['proposal', pOpenForBea, 0],
        ['proposal', draftForBea, 0]
      ])
      expect(beaCount).toEqual({ count: 5 })
      expect(beaNeeds.header.pmAnsweredSince).toEqual({ count: 2, since: at(2).toISOString() })

      // cy is a member not listed on the questions -> sees pOpenForBea and pSelfAuthored only
      const cyCount = yield* asCy.getDecisionInboxCount(workspaceId)
      expect(cyCount).toEqual({ count: 2 })
    })
  )

  it.effect(
    'returns decision details with viewer-only pendingAnswer, projected heldTasks, and first page of messages',
    () =>
      Effect.gen(function* () {
        const beaView = yield* asBea.getDecisionInboxDecision(workspaceId, 'question', qHeldMost, { messagesLimit: 1 })
        expect(beaView.ref).toBe('question')

        if (beaView.ref !== 'question') return

        expect(beaView.acceptsDrafts).toBe(true)
        expect(beaView.askerWriting).toBe(true)
        expect(beaView.handedOn).toEqual([
          { level: 'mission', kind: 'taste', reason: 'No guide section specifies meter placement.' },
          { level: 'vision', kind: 'direction', reason: 'Needs a person to settle Inbox hierarchy.' }
        ])
        // Owner sees their own pendingAnswer
        expect(beaView.pendingAnswer).toEqual({
          value: 'top',
          answeredByUserId: bea,
          idempotencyKey: `${id}-pending-bea`,
          answeredAt: at(23).toISOString(),
          settlesAt: at(120).toISOString()
        })
        expect(beaView.question.pendingAnswer).toEqual(beaView.pendingAnswer)
        expect(beaView.question.decision?.options).toHaveLength(2)
        expect(beaView.question.decision).not.toHaveProperty('holds')
        // First page of messages respects messagesLimit
        expect(beaView.messages.items.map(message => message.words)).toEqual(['Why not put it in the sidebar?'])
        expect(beaView.messages.nextCursor).toBeDefined()
        // Held tasks carry KIT-1106 projections
        expect(beaView.heldCount).toBe(3)
        expect(
          beaView.heldTasks.map(task => ({ id: task.id, key: task.key, title: task.title, entity: task.status.entity }))
        ).toEqual([
          { id: t1, key: 'DIX-1', title: 'Ship queue endpoint', entity: 'task' },
          { id: t2, key: 'DIX-2', title: 'Render held meter', entity: 'task' },
          { id: t3, key: 'DIX-3', title: 'Update desktop badge', entity: 'task' }
        ])

        // Another viewer (ada) MUST NEVER see bea's pendingAnswer!
        const adaView = yield* asAda.getDecisionInboxDecision(workspaceId, 'question', qHeldMost)
        expect(adaView.ref).toBe('question')

        if (adaView.ref !== 'question') return

        expect(adaView.pendingAnswer).toBeUndefined()
        expect(adaView.question.pendingAnswer).toBeUndefined()
        expect(adaView.messages.items).toHaveLength(2)

        // Proposal decision with comments
        const propView = yield* asBea.getDecisionInboxDecision(workspaceId, 'proposal', pOpenForBea)
        expect(propView.ref).toBe('proposal')

        if (propView.ref !== 'proposal') return

        expect(propView.acceptsDrafts).toBe(false)
        expect(propView.heldCount).toBe(0)
        expect(propView.heldTasks).toEqual([])
        expect(propView.proposal.question).toBe('Accept this Memory?')
        expect(propView.messages.items.map(message => message.words)).toEqual(['Looks clear to me.'])

        // Mission draft decision visible only to addressee
        const draftView = yield* asAda.getDecisionInboxDecision(workspaceId, 'proposal', draftForAda)
        expect(draftView.ref).toBe('proposal')

        if (draftView.ref !== 'proposal') return

        expect(draftView.mission).toEqual({ id: missionId, name: 'Decision Inbox' })
        expect(draftView.proposal.question).toBe('Post this update for Decision Inbox?')
        expect(draftView.messages.items).toEqual([])

        const hiddenDraft = yield* Effect.flip(asBea.getDecisionInboxDecision(workspaceId, 'proposal', draftForAda))
        expect(hiddenDraft.status).toBe(404)
      })
  )

  it.effect('pushes decision_inbox.changed live events to each affected viewer user scope only', () =>
    Effect.gen(function* () {
      const marker = yield* inDb(db =>
        db
          .select({ commitPosition: liveEvents.commitPosition })
          .from(liveEvents)
          .where(eq(liveEvents.workspaceId, workspaceId))
          .orderBy(sql`${liveEvents.commitPosition} desc`)
          .limit(1)
          .pipe(Effect.map(([row]) => row))
      )

      const qLivePm = `${id}-q-live-pm`
      const draftLive = `${id}-draft-live`

      // 1) Inserting a question with pm_turn='open' must NOT notify bea yet
      yield* inDb(db =>
        db.insert(questions).values({
          id: qLivePm,
          workspaceId,
          teamId,
          taskId: t4,
          runId: r3,
          stepKey: 'ask-live',
          waitId: `${id}-wait-live`,
          deferredName: 'ask/live',
          prompt: 'Live test question?',
          contract: 'decision',
          decisionOptionsJson: [{ id: 'go', label: 'Go', consequence: 'Proceeds.' }],
          decisionRecommendationJson: { option: 'go', why: 'Ready.' },
          responderPolicyJson: { eligibleMemberIds: [bea], allowWorkspaceAdmins: false },
          pmTurn: 'open',
          pmTurnLevel: 'mission',
          pmTurnRunId: r3,
          status: 'open',
          createdAt: at(40),
          updatedAt: at(40)
        })
      )

      const afterOpen = (userId: string) =>
        inDb(db =>
          db
            .select({ type: liveEvents.type, keys: liveEvents.invalidationKeys, recipient: liveEvents.recipientUserId })
            .from(liveEvents)
            .where(
              and(
                eq(liveEvents.workspaceId, workspaceId),
                eq(liveEvents.recipientUserId, userId),
                eq(liveEvents.type, LiveEventTypes.DecisionInboxChanged),
                marker === undefined ? undefined : gt(liveEvents.commitPosition, marker.commitPosition)
              )
            )
            .orderBy(asc(liveEvents.commitPosition))
        )

      expect(yield* afterOpen(bea)).toEqual([])
      expect(yield* afterOpen(cy)).toEqual([])

      // 2) Ending the PM turn MUST notify bea (and NOT cy!)
      yield* inDb(db =>
        db
          .update(questions)
          .set({ pmTurn: 'ended', pmTurnEndedAt: at(41), updatedAt: at(41) })
          .where(eq(questions.id, qLivePm))
      )

      expect(yield* afterOpen(bea)).toEqual([
        { type: LiveEventTypes.DecisionInboxChanged, keys: [`decisionInbox:${bea}`], recipient: bea }
      ])
      expect(yield* afterOpen(cy)).toEqual([])

      // 3) Count increased for bea
      expect(yield* asBea.getDecisionInboxCount(workspaceId)).toEqual({ count: 6 })

      // 4) Mission update draft insert + discard notifies only its addressee (cy)
      yield* inDb(db =>
        db.insert(missionUpdates).values({
          id: draftLive,
          workspaceId,
          missionId,
          authorId: cy,
          health: 'on_track',
          note: 'Live draft update.',
          draftedAt: at(42),
          addresseeUserId: cy
        })
      )
      expect(yield* afterOpen(cy)).toEqual([
        { type: LiveEventTypes.DecisionInboxChanged, keys: [`decisionInbox:${cy}`], recipient: cy }
      ])

      yield* inDb(db => db.delete(missionUpdates).where(eq(missionUpdates.id, draftLive)))

      expect(yield* afterOpen(cy)).toHaveLength(2)

      // 5) Workspace scope never receives user-scoped decision_inbox events
      const wsEvents = yield* inDb(db =>
        db
          .select({ id: liveEvents.id })
          .from(liveEvents)
          .where(
            and(
              eq(liveEvents.workspaceId, workspaceId),
              eq(liveEvents.type, LiveEventTypes.DecisionInboxChanged),
              sql`${liveEvents.recipientUserId} is null`,
              gt(liveEvents.createdAt, at(0))
            )
          )
      )

      expect(wsEvents).toEqual([])

      // Confirm LiveEventService is wired
      const liveService = yield* inApp(LiveEventService)
      expect(liveService).toBeDefined()
    })
  )
})
