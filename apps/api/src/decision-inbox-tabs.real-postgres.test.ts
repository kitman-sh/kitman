import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId, LiveEventTypes } from '@kitman/core'
import { journalSuccess } from '@kitman/core/run-journal'
import { encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  decisions,
  liveEvents,
  members,
  memories,
  missionMembers,
  missions,
  organizations,
  proposalApplications,
  proposalRevisions,
  proposals,
  questions,
  repoBindings,
  runJournalActivities,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  tasks,
  teamMembers,
  teams,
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

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `dit-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const bea = `${id}-bea`

const cy = `${id}-cy`

const teamId = `${id}-team`

const privateTeamId = `${id}-private-team`

const missionId = `${id}-mission`

const privateMissionId = `${id}-private-mission`

const visionId = `${id}-vision`

const repoId = `${id}-repo`

const secretToken = 'ghp_1234567890abcdefghijklmnopqrstuvwx'

// Tasks
const tOpen = `${id}-task-open`

const tFailed = `${id}-task-failed`

const tStopped = `${id}-task-stopped`

const tReplaced = `${id}-task-replaced`

const tDone = `${id}-task-done`

const tClosedRun = `${id}-task-closed-run`

const tSucceeded = `${id}-task-succeeded`

const tLive = `${id}-task-live`

// Runs
const rUnsettledOld = `${id}-run-old`

const rUnsettledNew = `${id}-run-new`

const rPaused = `${id}-run-paused`

const rChild = `${id}-run-child`

const rOtherOwner = `${id}-run-other-owner`

const rFailed = `${id}-run-failed`

const rStopped = `${id}-run-stopped`

const rReplacedOld = `${id}-run-replaced-old`

const rReplacedNew = `${id}-run-replaced-new`

const rDoneTaskFailed = `${id}-run-done-task-failed`

const rClosedFailed = `${id}-run-closed-failed`

const rSucceeded = `${id}-run-succeeded`

// Precedent entities
const dPrecedent = `${id}-d-precedent`

const dPrivatePrecedent = `${id}-d-private-precedent`

const mTaste = `${id}-mem-taste`

const mPrivateTaste = `${id}-mem-private-taste`

// Questions & Decisions
const qPmOverturnable = `${id}-q-pm-overturnable`

const dPmOverturnable = `${id}-d-pm-overturnable`

const qPmSuperseded = `${id}-q-pm-superseded`

const dPmSuperseded = `${id}-d-pm-superseded`

const qPmOpenOverturn = `${id}-q-pm-open-overturn`

const dPmOpenOverturn = `${id}-d-pm-open-overturn`

const qOverturnOpen = `${id}-q-overturn-open`

const qPmPrivatePrec = `${id}-q-pm-private-prec`

const dPmPrivatePrec = `${id}-d-pm-private-prec`

const qPmTaste = `${id}-q-pm-taste`

const dPmTaste = `${id}-d-pm-taste`

const qPmGuide = `${id}-q-pm-guide`

const dPmGuide = `${id}-d-pm-guide`

const qMine = `${id}-q-mine`

const dMine = `${id}-d-mine`

const qOtherPerson = `${id}-q-other-person`

const dOtherPerson = `${id}-d-other-person`

const qNln = `${id}-q-nln`

const qOpen = `${id}-q-open`

const qNotEligible = `${id}-q-not-eligible`

// Proposals
const pOpen = `${id}-p-open`

const pAppliedByBea = `${id}-p-applied-bea`

const pRejectedByAda = `${id}-p-rejected-ada`

const pAdminOnly = `${id}-p-admin-only`

const pDelegatedAgent = `${id}-p-delegated-agent`

const runtime = ManagedRuntime.make(
  Layer.unwrap(
    Effect.map(scratchDatabaseUrl('decision-inbox-tabs'), url =>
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

const baseTime = toDate(Date.parse('2026-12-30T10:00:00.000Z'))

const at = (minutesOffset: number) => toDate(baseTime.getTime() + minutesOffset * 60_000)

const runValues = (
  runId: string,
  owner: string,
  overrides: Partial<typeof runs.$inferInsert> = {}
): typeof runs.$inferInsert => ({
  id: runId,
  workspaceId,
  teamId,
  taskId: null,
  loopId: 'build',
  resourceVersion: 1,
  claimable: false,
  status: 'running',
  triggerJson: {
    event: 'manual.start',
    eventId: `${runId}-event`,
    occurredAt: at(0).toISOString(),
    metadata: { requestedByUserId: owner }
  },
  stateJson: { stepStates: [], resultMetadata: {} },
  createdAt: at(0),
  updatedAt: at(0),
  ...overrides
})

const decisionQuestionValues = (
  questionId: string,
  runId: string,
  minutes: number,
  overrides: Partial<typeof questions.$inferInsert> = {}
): typeof questions.$inferInsert => ({
  id: questionId,
  workspaceId,
  teamId,
  taskId: tOpen,
  runId,
  stepKey: `step-${questionId}`,
  waitId: `wait-${questionId}`,
  deferredName: `ask/${questionId}`,
  prompt: `Question ${questionId}? Details follow.`,
  contract: 'decision',
  decisionOptionsJson: [
    { id: 'yes', label: 'Yes', consequence: 'Proceed.' },
    { id: 'no', label: 'No', consequence: 'Stop.' }
  ],
  decisionRecommendationJson: { option: 'yes', why: 'Looks right.' },
  responderPolicyJson: { eligibleMemberIds: [bea], allowWorkspaceAdmins: true },
  status: 'answered',
  answerJson: { value: 'yes', answeredAt: at(minutes).toISOString(), idempotencyKey: `ans-${questionId}` },
  createdAt: at(minutes - 5),
  updatedAt: at(minutes),
  resolvedAt: at(minutes),
  ...overrides
})

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Tabs Org', slug: workspaceId, createdAt: at(0) })

  for (const [userId, role] of [
    [ada, 'owner'],
    [bea, 'member'],
    [cy, 'member']
  ] as const) {
    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.test` })
    yield* db.insert(members).values({
      id: `${userId}-member`,
      organizationId: workspaceId,
      userId,
      role,
      createdAt: at(0)
    })
  }

  yield* seedTeam(db, { workspaceId, teamId, key: 'TAB' })
  yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'PRV' })
  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
  yield* db.insert(teamMembers).values([
    { id: `${ada}-tm`, teamId, userId: ada, createdAt: at(0) },
    { id: `${bea}-tm`, teamId, userId: bea, createdAt: at(0) },
    { id: `${cy}-tm`, teamId, userId: cy, createdAt: at(0) },
    { id: `${ada}-ptm`, teamId: privateTeamId, userId: ada, createdAt: at(0) }
  ])

  yield* db.insert(missions).values([
    {
      id: missionId,
      workspaceId,
      name: 'Inbox Tabs',
      status: 'active',
      visibility: 'workspace',
      createdAt: at(0),
      updatedAt: at(0)
    },
    {
      id: privateMissionId,
      workspaceId,
      name: 'Hidden Secret Mission',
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
    name: 'Clear Tabs',
    ownerId: ada,
    status: 'active',
    visibility: 'workspace',
    createdAt: at(0),
    updatedAt: at(0)
  })

  yield* db.insert(repoBindings).values({
    id: repoId,
    workspaceId,
    teamId,
    provider: 'github',
    host: 'github.com',
    owner: 'acme',
    name: 'web',
    defaultTargetBranch: 'main',
    createdAt: at(0),
    updatedAt: at(0)
  })

  for (const [taskId, num, title, state, taskMissionId] of [
    [tOpen, 1, 'Open Task', 'In Progress', missionId],
    [tFailed, 2, 'Failed Task', 'In Progress', missionId],
    [tStopped, 3, 'Stopped Task', 'In Progress', missionId],
    [tReplaced, 4, 'Replaced Task', 'In Progress', missionId],
    [tDone, 5, 'Done Task', 'Done', missionId],
    [tClosedRun, 6, 'Closed Run Task', 'In Progress', missionId],
    [tSucceeded, 7, 'Succeeded Task', 'In Progress', missionId],
    [tLive, 8, 'Live Task', 'In Progress', missionId]
  ] as const) {
    yield* seedTask(db, {
      id: taskId,
      workspaceId,
      teamId,
      key: 'TAB',
      number: num,
      title,
      state
    })
    yield* db.update(tasks).set({ missionId: taskMissionId }).where(eq(tasks.id, taskId))
  }

  // Online workspace Runner so unsettled Runs keep their own projected state/since instead of `blocked`
  const onlineRunnerId = `${id}-runner`
  const now = toDate(wallClockMillis())
  yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: `${onlineRunnerId}-agent`,
    name: 'runner',
    hostId: `${id}-host`,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId: onlineRunnerId }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: onlineRunnerId,
    workspaceId,
    agentIdentityId: `${onlineRunnerId}-agent`,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: 'online-runner',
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
    id: `${onlineRunnerId}-replica`,
    workspaceId,
    runnerId: onlineRunnerId,
    name: onlineRunnerId,
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    liveSince: at(0),
    lastHeartbeatAt: now,
    createdAt: at(0),
    updatedAt: now
  })

  // Runs for In progress
  yield* db.insert(runs).values([
    runValues(rUnsettledOld, bea, {
      taskId: tOpen,
      status: 'blocked',
      displaySinceKind: 'running',
      displaySince: at(10),
      createdAt: at(10),
      updatedAt: at(10)
    }),
    runValues(rUnsettledNew, bea, {
      taskId: null,
      status: 'pending',
      displaySinceKind: 'queued',
      displaySince: at(20),
      admittedAt: at(20),
      createdAt: at(20),
      updatedAt: at(20),
      contextJson: {
        startedBy: { kind: 'person', userId: bea, attended: true },
        releaseTrigger: { trigger: 'manual', layer: 'workspace' },
        mission: { id: privateMissionId, name: 'Hidden Secret Mission' }
      }
    }),
    runValues(rPaused, bea, {
      taskId: null,
      status: 'running',
      kitBundleDigest: null,
      pausedAt: at(15),
      displaySinceKind: 'paused',
      displaySince: at(15),
      createdAt: at(15),
      updatedAt: at(15)
    }),
    runValues(rChild, bea, {
      parentRunId: rUnsettledOld,
      parentDeferredName: 'call/sub',
      status: 'running',
      displaySinceKind: 'running',
      displaySince: at(11)
    }),
    runValues(rOtherOwner, cy, {
      taskId: tOpen,
      status: 'running',
      displaySinceKind: 'running',
      displaySince: at(5)
    }),
    runValues(rFailed, bea, {
      taskId: tFailed,
      status: 'failed',
      failureSummary: 'Build failed on check.',
      kitVersionId: null,
      kitBundleDigest: null,
      displaySinceKind: 'failed',
      displaySince: at(30),
      completedAt: at(30),
      createdAt: at(1),
      updatedAt: at(30)
    }),
    runValues(rStopped, bea, {
      taskId: tStopped,
      status: 'canceled',
      displaySinceKind: 'stopped',
      displaySince: at(40),
      completedAt: at(40),
      createdAt: at(2),
      updatedAt: at(40)
    }),
    runValues(rReplacedOld, bea, {
      taskId: tReplaced,
      status: 'failed',
      displaySinceKind: 'failed',
      displaySince: at(3),
      completedAt: at(3),
      createdAt: at(3),
      updatedAt: at(3)
    }),
    runValues(rReplacedNew, bea, {
      taskId: tReplaced,
      status: 'blocked',
      displaySinceKind: 'running',
      displaySince: at(25),
      createdAt: at(25),
      updatedAt: at(25)
    }),
    runValues(rDoneTaskFailed, bea, {
      taskId: tDone,
      status: 'failed',
      displaySinceKind: 'failed',
      displaySince: at(4),
      completedAt: at(4),
      createdAt: at(4),
      updatedAt: at(4)
    }),
    runValues(rClosedFailed, bea, {
      taskId: tClosedRun,
      status: 'failed',
      displaySinceKind: 'failed',
      displaySince: at(5),
      completedAt: at(5),
      latestClosureJson: {
        kind: 'abandoned',
        reason: 'Closed.',
        closedAt: at(6).toISOString(),
        closedByUserId: bea
      }
    }),
    runValues(rSucceeded, bea, {
      taskId: tSucceeded,
      status: 'completed',
      displaySinceKind: 'succeeded',
      displaySince: at(7),
      completedAt: at(7)
    })
  ])

  // Make rUnsettledOld have a running agent step attempt + journal entry for currentStep display name
  yield* db.insert(runJournalActivities).values({
    runId: rUnsettledOld,
    name: 'agent_work/implement',
    attempt: 1,
    exitJson: journalSuccess(null),
    createdAt: at(10)
  })
  yield* db.insert(stepAttempts).values({
    id: `${id}-attempt-implement`,
    workspaceId,
    teamId,
    taskId: tOpen,
    runId: rUnsettledOld,
    stepKey: 'implement',
    deferredName: 'agent_work/implement',
    sequence: 1,
    required: true,
    outputRejections: 0,
    reviewEvidenceJson: [],
    attempt: 1,
    status: 'running',
    launchJson: { role: 'builder', agentId: 'builder', prompt: 'Build it.', outputSchema: {} },
    inputManifestJson: { manifestVersion: 1, assembledAt: at(10).toISOString(), entries: [] },
    executionJson: { agent: { id: 'builder' }, metadata: { role: 'builder' } },
    createdAt: at(10),
    startedAt: at(10),
    updatedAt: at(10)
  })

  // Precedent Decisions & Memories
  yield* db.insert(decisions).values([
    {
      id: dPrecedent,
      workspaceId,
      scopeType: 'mission',
      scopeId: missionId,
      questionId: `${id}-q-precedent`,
      title: `Always keep tokens safe (${secretToken})`,
      status: 'active',
      decision: 'Keep safe',
      rationale: 'Safety first.',
      approvedByActorType: 'human',
      approvedByActorId: ada,
      createdAt: at(0),
      updatedAt: at(0)
    },
    {
      id: dPrivatePrecedent,
      workspaceId,
      scopeType: 'mission',
      scopeId: privateMissionId,
      questionId: `${id}-q-private-precedent`,
      title: 'Private mission secret title',
      status: 'active',
      decision: 'Secret',
      rationale: 'Secret.',
      approvedByActorType: 'human',
      approvedByActorId: ada,
      createdAt: at(0),
      updatedAt: at(0)
    }
  ])

  yield* db.insert(memories).values([
    {
      id: mTaste,
      workspaceId,
      scopeType: 'mission',
      scopeId: missionId,
      kind: 'taste',
      content: `Prefer terse labels (${secretToken})`,
      status: 'accepted',
      confidence: 'high',
      createdByActorType: 'human',
      createdByActorId: ada,
      createdAt: at(0),
      updatedAt: at(0)
    },
    {
      id: mPrivateTaste,
      workspaceId,
      scopeType: 'team',
      scopeId: privateTeamId,
      kind: 'taste',
      content: 'Private team taste memory',
      status: 'accepted',
      confidence: 'high',
      createdByActorType: 'human',
      createdByActorId: ada,
      createdAt: at(0),
      updatedAt: at(0)
    }
  ])

  // Settled Questions & Decisions for Closed tab
  yield* db.insert(questions).values([
    decisionQuestionValues(qPmOverturnable, rUnsettledOld, 100, {
      prompt: `Ship with ${secretToken}? More detail.`,
      answeredByRunId: rUnsettledOld,
      pmTurnLevel: 'mission'
    }),
    decisionQuestionValues(qPmSuperseded, rUnsettledOld, 95, {
      answeredByRunId: rUnsettledOld,
      pmTurnLevel: 'mission'
    }),
    decisionQuestionValues(qPmOpenOverturn, rUnsettledOld, 90, {
      answeredByRunId: rUnsettledOld,
      pmTurnLevel: 'mission'
    }),
    decisionQuestionValues(qPmPrivatePrec, rUnsettledOld, 85, {
      answeredByRunId: rUnsettledOld,
      pmTurnLevel: 'mission'
    }),
    decisionQuestionValues(qPmTaste, rUnsettledOld, 80, {
      answeredByRunId: rUnsettledOld,
      pmTurnLevel: 'mission'
    }),
    decisionQuestionValues(qPmGuide, rUnsettledOld, 75, {
      answeredByRunId: rUnsettledOld,
      pmTurnLevel: 'mission'
    }),
    decisionQuestionValues(qMine, rUnsettledOld, 70, {
      answerJson: {
        value: 'yes',
        answeredByUserId: bea,
        answeredAt: at(70).toISOString(),
        idempotencyKey: `ans-${qMine}`
      }
    }),
    decisionQuestionValues(qOtherPerson, rUnsettledOld, 65, {
      answerJson: {
        value: 'no',
        answeredByUserId: ada,
        answeredAt: at(65).toISOString(),
        idempotencyKey: `ans-${qOtherPerson}`
      }
    }),
    decisionQuestionValues(qNln, rUnsettledOld, 60, {
      status: 'no_longer_needed',
      closedBecause: 'run_replaced',
      answerJson: null
    }),
    decisionQuestionValues(qOpen, rUnsettledOld, 55, {
      status: 'open',
      answerJson: null,
      resolvedAt: null
    }),
    decisionQuestionValues(qNotEligible, rUnsettledOld, 50, {
      responderPolicyJson: { eligibleMemberIds: [ada], allowWorkspaceAdmins: false }
    })
  ])

  yield* db.insert(decisions).values([
    {
      id: dPmOverturnable,
      workspaceId,
      scopeType: 'mission',
      scopeId: missionId,
      title: 'Overturnable PM decision',
      status: 'active',
      decision: 'Yes',
      rationale: 'Matches precedent.',
      questionId: qPmOverturnable,
      choiceJson: { optionId: 'yes', label: `Yes (${secretToken})` },
      chosenByJson: { pm: { runId: rUnsettledOld, level: 'mission' } },
      kind: 'routine',
      precedentJson: { decision: dPrecedent },
      writeBacksJson: [
        {
          kind: 'mission',
          status: 'refused',
          ids: [],
          reason: `Could not write with ${secretToken}`,
          at: at(101).toISOString()
        }
      ],
      approvedByActorType: 'agent',
      approvedByActorId: rUnsettledOld,
      createdAt: at(100),
      updatedAt: at(100)
    },
    {
      id: dPmSuperseded,
      workspaceId,
      scopeType: 'mission',
      scopeId: missionId,
      title: 'Superseded PM decision',
      status: 'superseded',
      decision: 'Yes',
      rationale: 'Old.',
      questionId: qPmSuperseded,
      choiceJson: { optionId: 'yes', label: 'Yes' },
      chosenByJson: { pm: { runId: rUnsettledOld, level: 'mission' } },
      kind: 'routine',
      precedentJson: { mission: { missionId, part: 'promise' } },
      writeBacksJson: [],
      approvedByActorType: 'agent',
      approvedByActorId: rUnsettledOld,
      createdAt: at(95),
      updatedAt: at(96)
    },
    {
      id: dPmOpenOverturn,
      workspaceId,
      scopeType: 'mission',
      scopeId: missionId,
      title: 'Being overturned PM decision',
      status: 'active',
      decision: 'Yes',
      rationale: 'Pending overturn.',
      questionId: qPmOpenOverturn,
      choiceJson: { optionId: 'yes', label: 'Yes' },
      chosenByJson: { pm: { runId: rUnsettledOld, level: 'mission' } },
      kind: 'routine',
      precedentJson: { mission: { missionId: privateMissionId, part: 'scope' } },
      writeBacksJson: [],
      approvedByActorType: 'agent',
      approvedByActorId: rUnsettledOld,
      createdAt: at(90),
      updatedAt: at(90)
    },
    {
      id: dPmPrivatePrec,
      workspaceId,
      scopeType: 'mission',
      scopeId: missionId,
      title: 'Private precedent PM decision',
      status: 'active',
      decision: 'Yes',
      rationale: 'Cites private.',
      questionId: qPmPrivatePrec,
      choiceJson: { optionId: 'yes', label: 'Yes' },
      chosenByJson: { pm: { runId: rUnsettledOld, level: 'mission' } },
      kind: 'taste',
      precedentJson: { decision: dPrivatePrecedent },
      writeBacksJson: [],
      approvedByActorType: 'agent',
      approvedByActorId: rUnsettledOld,
      createdAt: at(85),
      updatedAt: at(85)
    },
    {
      id: dPmTaste,
      workspaceId,
      scopeType: 'mission',
      scopeId: missionId,
      title: 'Taste precedent PM decision',
      status: 'active',
      decision: 'Yes',
      rationale: 'Matches taste.',
      questionId: qPmTaste,
      choiceJson: { optionId: 'yes', label: 'Yes' },
      chosenByJson: { pm: { runId: rUnsettledOld, level: 'mission' } },
      kind: 'taste',
      precedentJson: { tasteMemory: mTaste },
      writeBacksJson: [],
      approvedByActorType: 'agent',
      approvedByActorId: rUnsettledOld,
      createdAt: at(80),
      updatedAt: at(80)
    },
    {
      id: dPmGuide,
      workspaceId,
      scopeType: 'mission',
      scopeId: missionId,
      title: 'Guide precedent PM decision',
      status: 'active',
      decision: 'Yes',
      rationale: 'Matches guide.',
      questionId: qPmGuide,
      choiceJson: { optionId: 'yes', label: 'Yes' },
      chosenByJson: { pm: { runId: rUnsettledOld, level: 'mission' } },
      kind: 'taste',
      precedentJson: { guide: { repoBindingId: repoId, path: 'docs/surfaces/inbox.md', section: 'Tabs' } },
      writeBacksJson: [],
      approvedByActorType: 'agent',
      approvedByActorId: rUnsettledOld,
      createdAt: at(75),
      updatedAt: at(75)
    },
    {
      id: dMine,
      workspaceId,
      scopeType: 'mission',
      scopeId: missionId,
      title: 'Bea answered this',
      status: 'active',
      decision: 'Yes',
      rationale: 'Answered by a person.',
      questionId: qMine,
      choiceJson: { optionId: 'yes', label: 'Yes' },
      chosenByJson: { person: bea },
      kind: 'direction',
      writeBacksJson: [{ kind: 'task_filed', status: 'applied', ids: [tOpen], at: at(71).toISOString() }],
      approvedByActorType: 'human',
      approvedByActorId: bea,
      createdAt: at(70),
      updatedAt: at(70)
    },
    {
      id: dOtherPerson,
      workspaceId,
      scopeType: 'mission',
      scopeId: missionId,
      title: 'Ada answered this',
      status: 'active',
      decision: 'No',
      rationale: 'Answered by a person.',
      questionId: qOtherPerson,
      choiceJson: { optionId: 'no', label: 'No' },
      chosenByJson: { person: ada },
      kind: 'direction',
      writeBacksJson: [],
      approvedByActorType: 'human',
      approvedByActorId: ada,
      createdAt: at(65),
      updatedAt: at(65)
    }
  ])

  // Open overturn Question blocking dPmOpenOverturn
  yield* db.insert(questions).values({
    id: qOverturnOpen,
    workspaceId,
    teamId,
    taskId: tOpen,
    runId: rUnsettledOld,
    stepKey: `overturn:${dPmOpenOverturn}`,
    waitId: `overturn:${dPmOpenOverturn}:${qOverturnOpen}`,
    prompt: 'Overturn?',
    humanOnly: true,
    contract: 'decision',
    decisionOptionsJson: [
      { id: 'yes', label: 'Yes', consequence: 'Keep.' },
      { id: 'no', label: 'No', consequence: 'Change.' }
    ],
    decisionRecommendationJson: { option: 'yes', why: 'PM chose yes.' },
    responderPolicyJson: { eligibleMemberIds: [ada], allowWorkspaceAdmins: false },
    overturnsJson: { decisionId: dPmOpenOverturn, optionId: 'yes' },
    status: 'open',
    createdAt: at(91),
    updatedAt: at(91)
  })

  // Settled & open Proposals
  yield* db.insert(proposals).values([
    {
      id: pOpen,
      workspaceId,
      teamId,
      targetType: 'memory',
      title: 'Open proposal',
      summary: 'Still open.',
      status: 'proposed',
      riskLevel: 'low',
      approvalPolicyJson: {
        mode: 'require_other_team_member',
        autonomousAgentApprovalAllowed: false,
        deniedViolationCodes: []
      },
      proposedByActorType: 'agent',
      proposedByActorId: 'agent-1',
      createdAt: at(10),
      updatedAt: at(10)
    },
    {
      id: pAppliedByBea,
      workspaceId,
      teamId,
      missionId,
      targetType: 'memory',
      title: 'Applied by Bea',
      summary: 'Already applied.',
      status: 'applied',
      riskLevel: 'low',
      approvalPolicyJson: {
        mode: 'require_other_team_member',
        autonomousAgentApprovalAllowed: false,
        deniedViolationCodes: []
      },
      proposedByActorType: 'agent',
      proposedByActorId: 'agent-1',
      createdAt: at(40),
      updatedAt: at(105)
    },
    {
      id: pRejectedByAda,
      workspaceId,
      teamId,
      targetType: 'memory',
      title: 'Rejected by Ada',
      summary: 'Rejected.',
      status: 'rejected',
      riskLevel: 'low',
      approvalPolicyJson: {
        mode: 'require_other_team_member',
        autonomousAgentApprovalAllowed: false,
        deniedViolationCodes: []
      },
      proposedByActorType: 'agent',
      proposedByActorId: 'agent-1',
      createdAt: at(30),
      updatedAt: at(88)
    },
    {
      id: pAdminOnly,
      workspaceId,
      teamId,
      targetType: 'memory',
      title: 'Admin only settled',
      summary: 'Only admins could decide.',
      status: 'applied',
      riskLevel: 'high',
      approvalPolicyJson: {
        mode: 'require_workspace_owner_or_admin',
        autonomousAgentApprovalAllowed: false,
        deniedViolationCodes: []
      },
      proposedByActorType: 'agent',
      proposedByActorId: 'agent-1',
      createdAt: at(20),
      updatedAt: at(110)
    },
    {
      id: pDelegatedAgent,
      workspaceId,
      teamId,
      targetType: 'memory',
      title: 'Applied by delegated agent',
      summary: 'Delegated agent applied it.',
      status: 'applied',
      riskLevel: 'low',
      approvalPolicyJson: {
        mode: 'require_other_team_member',
        autonomousAgentApprovalAllowed: false,
        deniedViolationCodes: []
      },
      proposedByActorType: 'agent',
      proposedByActorId: 'agent-1',
      createdAt: at(15),
      updatedAt: at(58)
    }
  ])

  for (const [proposalId, atTime] of [
    [pAppliedByBea, 105],
    [pRejectedByAda, 88],
    [pAdminOnly, 110],
    [pDelegatedAgent, 58]
  ] as const) {
    const revId = `${proposalId}-rev-1`

    yield* db.insert(proposalRevisions).values({
      id: revId,
      proposalId,
      revisionNumber: 1,
      payloadJson: { memory: { scopeType: 'team', scopeId: teamId, content: 'Remember this.' } },
      renderedDiffJson: {
        format: 'summary',
        title: 'Memory proposal',
        summary: 'Remember this.',
        sections: [],
        refs: []
      },
      riskSummaryJson: { level: 'low', summary: 'Low risk.', reasons: [] },
      createdByActorType: 'agent',
      createdByActorId: 'agent-1',
      createdAt: at(atTime - 10)
    })

    yield* db.insert(proposalApplications).values({
      id: `${proposalId}-app-1`,
      proposalId,
      revisionId: revId,
      action: proposalId === pRejectedByAda ? 'rejected' : 'applied',
      targetType: 'memory',
      actorType: proposalId === pDelegatedAgent ? 'delegated_agent' : 'human',
      actorId: proposalId === pDelegatedAgent ? `run:${rUnsettledOld}` : proposalId === pAppliedByBea ? bea : ada,
      createdAt: at(atTime)
    })
  }
})

contract('Decision Inbox In progress and Closed tabs (real Postgres)', () => {
  beforeAll(() => inApp(seed))
  afterAll(() => Effect.runPromise(Effect.promise(() => runtime.dispose())))

  it.effect('returns viewer-owned top-level In progress Runs ordered by projected since with Task and Step', () =>
    Effect.gen(function* () {
      const result = yield* asBea.getDecisionInboxInProgress(workspaceId)
      const ids = result.items.map(item => item.runId)

      expect(ids).toEqual([rPaused, rUnsettledNew, rReplacedNew, rFailed, rStopped, rUnsettledOld])

      // Excluded: child, other owner, replaced failed, done-task failed, closed failed, succeeded
      for (const excluded of [rChild, rOtherOwner, rReplacedOld, rDoneTaskFailed, rClosedFailed, rSucceeded]) {
        expect(ids).not.toContain(excluded)
      }

      const oldItem = result.items.find(item => item.runId === rUnsettledOld)
      expect(oldItem?.task).toEqual({ id: tOpen, key: 'TAB-1', title: 'Open Task' })
      expect(oldItem?.mission).toEqual({ id: missionId, name: 'Inbox Tabs' })
      expect(oldItem?.currentStep).toBe('builder')

      // Private mission hidden from bea
      const newItem = result.items.find(item => item.runId === rUnsettledNew)
      expect(newItem?.mission).toBeUndefined()

      // Failed & stopped status kinds
      const failedItem = result.items.find(item => item.runId === rFailed)
      expect(failedItem?.status.kind).toBe('failed')

      const stoppedItem = result.items.find(item => item.runId === rStopped)
      expect(stoppedItem?.status.kind).toBe('stopped')
    })
  )

  it.effect(
    'returns Closed decisions with filters, cursor pagination, precedent names, writeBacks, and overturnable',
    () =>
      Effect.gen(function* () {
        // Invalid cursor returns 400
        const badCursor = yield* Effect.flip(asBea.getDecisionInboxClosed(workspaceId, { cursor: 'not-a-cursor' }))
        expect(badCursor.status).toBe(400)

        const all = yield* asBea.getDecisionInboxClosed(workspaceId)

        expect(all.items.map(item => item.id)).toEqual([
          pAppliedByBea,
          qPmOverturnable,
          qPmSuperseded,
          qPmOpenOverturn,
          pRejectedByAda,
          qPmPrivatePrec,
          qPmTaste,
          qPmGuide,
          qMine,
          qOtherPerson,
          qNln,
          pDelegatedAgent
        ])

        const delegatedItem = all.items.find(item => item.id === pDelegatedAgent)
        expect(delegatedItem?.chosenBy).toBeUndefined()

        // Excluded: open question, not-eligible question, open proposal, admin-only proposal
        for (const excluded of [qOpen, qNotEligible, pOpen, pAdminOnly]) {
          expect(all.items.map(item => item.id)).not.toContain(excluded)
        }

        // Admin sees admin-only proposal
        const adaAll = yield* asAda.getDecisionInboxClosed(workspaceId)
        expect(adaAll.items.map(item => item.id)).toContain(pAdminOnly)

        // Cursor pagination yields every row with no gaps or duplicates
        const seen: string[] = []
        let cursor: string | undefined

        for (let page = 0; page < 10; page += 1) {
          const res = yield* asBea.getDecisionInboxClosed(workspaceId, {
            limit: 3,
            ...(cursor === undefined ? undefined : { cursor })
          })

          seen.push(...res.items.map(item => item.id))
          cursor = res.nextCursor

          if (cursor === undefined) break
        }

        expect(seen).toEqual(all.items.map(item => item.id))

        // Check overturnable rules + redaction + precedent names + writeBacks
        const overturnable = all.items.find(item => item.id === qPmOverturnable)
        expect(overturnable?.overturnable).toBe(true)
        expect(overturnable?.decisionId).toBe(dPmOverturnable)
        expect(overturnable?.ask).not.toContain(secretToken)
        expect(overturnable?.choice?.label).not.toContain(secretToken)
        expect(overturnable?.writeBacks[0]?.reason).not.toContain(secretToken)
        expect(overturnable?.precedent).toEqual({
          decision: dPrecedent,
          title: expect.not.stringContaining(secretToken)
        })

        const superseded = all.items.find(item => item.id === qPmSuperseded)
        expect(superseded?.overturnable).toBe(false)
        expect(superseded?.precedent).toEqual({
          mission: { missionId, missionName: 'Inbox Tabs', part: 'promise' }
        })

        const beingOverturned = all.items.find(item => item.id === qPmOpenOverturn)
        expect(beingOverturned?.overturnable).toBe(false)
        expect(beingOverturned?.precedent).toEqual({
          mission: { missionId: privateMissionId, part: 'scope' }
        })

        const privatePrec = all.items.find(item => item.id === qPmPrivatePrec)
        expect(privatePrec?.precedent).toEqual({ decision: dPrivatePrecedent })

        const taste = all.items.find(item => item.id === qPmTaste)
        expect(taste?.precedent).toEqual({
          tasteMemory: mTaste,
          content: expect.not.stringContaining(secretToken)
        })

        const guide = all.items.find(item => item.id === qPmGuide)
        expect(guide?.precedent).toEqual({
          guide: {
            repoBindingId: repoId,
            repoName: 'acme/web',
            path: 'docs/surfaces/inbox.md',
            section: 'Tabs'
          }
        })

        // Filters
        const pmOnly = yield* asBea.getDecisionInboxClosed(workspaceId, { filter: 'pm' })
        expect(pmOnly.items.map(item => item.id)).toEqual([
          qPmOverturnable,
          qPmSuperseded,
          qPmOpenOverturn,
          qPmPrivatePrec,
          qPmTaste,
          qPmGuide
        ])

        const mineOnly = yield* asBea.getDecisionInboxClosed(workspaceId, { filter: 'mine' })
        expect(mineOnly.items.map(item => item.id)).toEqual([pAppliedByBea, qMine])

        const nlnOnly = yield* asBea.getDecisionInboxClosed(workspaceId, { filter: 'no_longer_needed' })
        expect(nlnOnly.items.map(item => item.id)).toEqual([qNln])
        expect(nlnOnly.items[0]?.closedBecause).toBe('run_replaced')
        expect(nlnOnly.items[0]?.overturnable).toBe(false)
      })
  )

  it.effect('pushes user-scoped live events for In progress Runs, Decisions, overturns, and task completion', () =>
    Effect.gen(function* () {
      const latestPosition = () =>
        inDb(db =>
          db
            .select({ commitPosition: liveEvents.commitPosition })
            .from(liveEvents)
            .where(eq(liveEvents.workspaceId, workspaceId))
            .orderBy(sql`${liveEvents.commitPosition} desc`)
            .limit(1)
            .pipe(Effect.map(([row]) => row?.commitPosition ?? 0n))
        )

      const eventsSince = (userId: string, since: bigint) =>
        inDb(db =>
          db
            .select({
              type: liveEvents.type,
              keys: liveEvents.invalidationKeys,
              recipient: liveEvents.recipientUserId,
              data: liveEvents.dataJson
            })
            .from(liveEvents)
            .where(
              and(
                eq(liveEvents.workspaceId, workspaceId),
                eq(liveEvents.recipientUserId, userId),
                eq(liveEvents.type, LiveEventTypes.DecisionInboxChanged),
                gt(liveEvents.commitPosition, since)
              )
            )
            .orderBy(asc(liveEvents.commitPosition))
        )

      // 1) Inserting a top-level Run notifies its owner (cy) and NOT bea, with zero Run ID leak
      let marker = yield* latestPosition()
      const liveRunId = `${id}-live-run`
      const liveChildId = `${id}-live-child`

      yield* inDb(db => db.insert(runs).values(runValues(liveRunId, cy, { taskId: tLive, status: 'failed' })))

      const cyRunEvents = yield* eventsSince(cy, marker)
      expect(cyRunEvents).toHaveLength(1)
      expect(cyRunEvents[0]?.keys).toEqual([`decisionInbox:${cy}`])
      expect(encodeUnknownJsonStringSync(cyRunEvents[0]?.data)).not.toContain(liveRunId)
      expect(yield* eventsSince(bea, marker)).toEqual([])

      // 2) Inserting a Child Run emits nothing
      marker = yield* latestPosition()
      yield* inDb(db =>
        db.insert(runs).values(runValues(liveChildId, cy, { parentRunId: liveRunId, parentDeferredName: 'call/live' }))
      )
      expect(yield* eventsSince(cy, marker)).toEqual([])

      // 2b) Inserting a newer top-level Run by ada on the same Task notifies cy (owner of the older failed Run)
      marker = yield* latestPosition()
      yield* inDb(db =>
        db.insert(runs).values(runValues(`${id}-live-run-replacement`, ada, { taskId: tLive, status: 'pending' }))
      )
      expect(yield* eventsSince(cy, marker)).toHaveLength(1)
      expect(yield* eventsSince(ada, marker)).toHaveLength(1)
      expect(yield* eventsSince(bea, marker)).toEqual([])

      // 3) Completing a Task with a failed top-level Run notifies that Run's owner (cy)
      marker = yield* latestPosition()
      yield* inDb(db => db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, tLive)))
      expect(yield* eventsSince(cy, marker)).toHaveLength(1)
      expect(yield* eventsSince(bea, marker)).toEqual([])

      // 4) Updating a Decision's writeBacks notifies original Question responders (bea, ada), NOT cy
      marker = yield* latestPosition()
      yield* inDb(db =>
        db
          .update(decisions)
          .set({
            writeBacksJson: [{ kind: 'mission', status: 'applied', ids: [missionId], at: at(120).toISOString() }]
          })
          .where(eq(decisions.id, dPmOverturnable))
      )
      const beaDecisionEvents = yield* eventsSince(bea, marker)
      expect(beaDecisionEvents).toHaveLength(1)
      expect(encodeUnknownJsonStringSync(beaDecisionEvents[0]?.data)).not.toContain(dPmOverturnable)
      expect(yield* eventsSince(ada, marker)).toHaveLength(1)
      expect(yield* eventsSince(cy, marker)).toEqual([])

      // 5) Opening an overturn Question notifies original Question responders (bea, ada) so overturnable flips live
      marker = yield* latestPosition()
      yield* inDb(db =>
        db.insert(questions).values({
          id: `${id}-live-overturn`,
          workspaceId,
          teamId,
          taskId: tOpen,
          runId: rUnsettledOld,
          stepKey: `overturn:${dPmOverturnable}`,
          waitId: `overturn:${dPmOverturnable}:live`,
          prompt: 'Overturn?',
          humanOnly: true,
          contract: 'decision',
          decisionOptionsJson: [{ id: 'yes', label: 'Yes', consequence: 'Keep.' }],
          decisionRecommendationJson: { option: 'yes', why: 'PM.' },
          responderPolicyJson: { eligibleMemberIds: [ada], allowWorkspaceAdmins: false },
          overturnsJson: { decisionId: dPmOverturnable, optionId: 'yes' },
          status: 'open',
          createdAt: at(125),
          updatedAt: at(125)
        })
      )
      expect(yield* eventsSince(bea, marker)).toHaveLength(1)
      expect(yield* eventsSince(cy, marker)).toEqual([])

      // 6) Settled Proposal status transition (approved -> applied) notifies eligible viewers
      marker = yield* latestPosition()
      yield* inDb(db => db.update(proposals).set({ status: 'applied' }).where(eq(proposals.id, pRejectedByAda)))
      expect(yield* eventsSince(bea, marker)).toHaveLength(1)

      // 7) No workspace-scoped decision_inbox events exist
      const wsEvents = yield* inDb(db =>
        db
          .select({ id: liveEvents.id })
          .from(liveEvents)
          .where(
            and(
              eq(liveEvents.workspaceId, workspaceId),
              eq(liveEvents.type, LiveEventTypes.DecisionInboxChanged),
              sql`${liveEvents.recipientUserId} is null`
            )
          )
      )

      expect(wsEvents).toEqual([])
    })
  )
})
