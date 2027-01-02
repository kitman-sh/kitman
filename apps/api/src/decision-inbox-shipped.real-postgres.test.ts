import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId, defaultCaughtUpDays } from '@kitman/core'
import { toDate, wallClockDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequests,
  changeRequestTasks,
  decisions,
  members,
  missionMembers,
  missions,
  organizations,
  proposalApplications,
  proposalRevisions,
  proposals,
  questions,
  repoBindings,
  runs,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { eq, sql } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { updateOrganizationIn } from './services/workspace.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `dis-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada` // Asia/Tokyo (UTC+9), owner

const bea = `${id}-bea` // America/New_York (UTC-5), member

const cy = `${id}-cy` // null timezone (falls back to UTC), member

const teamId = `${id}-team`

const privateTeamId = `${id}-private-team`

const publicMissionId = `${id}-mission-public`

const privateMissionId = `${id}-mission-private`

const repoId = `${id}-repo`

const tPublic1 = `${id}-task-public-1`

const tPublic2 = `${id}-task-public-2`

const tPrivateMission = `${id}-task-private-mission`

const tPrivateTeam = `${id}-task-private-team`

const tNoMission = `${id}-task-no-mission`

const tUnlinked = `${id}-task-unlinked`

const tReverted = `${id}-task-reverted`

const tOpen = `${id}-task-open`

const tDecision = `${id}-task-decision`

const runId = `${id}-run`

const proposalId = `${id}-proposal`

const proposalRevId = `${id}-proposal-rev`

const shiftUtcDate = (isoDate: string, deltaDays: number): string => {
  const [year = 1970, month = 1, day = 1] = isoDate.split('-').map(Number)

  return toDate(Date.UTC(year, month - 1, day + deltaDays))
    .toISOString()
    .slice(0, 10)
}

const utcToday = wallClockDate().toISOString().slice(0, 10)

// Always 23:30Z two days ago:
// - Asia/Tokyo (UTC+9): 08:30 the next day (one day ago in UTC terms)
// - America/New_York (UTC-5): 18:30 the same day (two days ago in UTC terms)
// - UTC: 23:30 the same day (two days ago in UTC terms)
const boundaryDateUtc = shiftUtcDate(utcToday, -2)

const boundaryDateTokyo = shiftUtcDate(utcToday, -1)

const boundaryInstant = toDate(`${boundaryDateUtc}T23:30:00.000Z`)

// A separate day strictly inside even a 7-day window for distinct decided/merged checks.
const midDateUtc = shiftUtcDate(utcToday, -4)

const midInstant = toDate(`${midDateUtc}T12:00:00.000Z`)

const qDateUtc = shiftUtcDate(utcToday, -5)

const qInstant = toDate(`${qDateUtc}T12:00:00.000Z`)

const pDateUtc = shiftUtcDate(utcToday, -3)

const pInstant = toDate(`${pDateUtc}T12:00:00.000Z`)

const autoDateUtc = shiftUtcDate(utcToday, -6)

const autoInstant = toDate(`${autoDateUtc}T12:00:00.000Z`)

const runtime = ManagedRuntime.make(
  Layer.unwrap(
    Effect.map(scratchDatabaseUrl('decision-inbox-shipped'), url =>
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

const seedChangeRequest = (
  db: KitmanDb['Service'],
  crId: string,
  taskId: string,
  mergedAt: Date | null,
  overrides: {
    readonly teamId?: string
    readonly status?: 'open' | 'merged'
    readonly revertedAt?: Date | null
    readonly unlinkedAt?: Date | null
  } = {}
) =>
  Effect.gen(function* () {
    const crTeamId = overrides.teamId ?? teamId

    yield* db.insert(changeRequests).values({
      id: crId,
      workspaceId,
      teamId: crTeamId,
      repoBindingId: repoId,
      provider: 'github',
      host: 'github.com',
      owner: 'acme',
      repositoryName: 'web',
      providerRepositoryId: '1',
      url: `https://github.com/acme/web/pull/${crId}`,
      externalId: crId,
      title: `PR ${crId}`,
      sourceBranch: `feat/${crId}`,
      targetBranch: 'main',
      status: overrides.status ?? 'merged',
      mergedAt,
      revertedAt: overrides.revertedAt ?? null,
      lastObservedAt: mergedAt ?? midInstant,
      createdByActorType: 'human',
      createdByActorId: ada,
      createdAt: mergedAt ?? midInstant,
      updatedAt: mergedAt ?? midInstant
    })

    yield* db.insert(changeRequestTasks).values({
      changeRequestId: crId,
      taskId,
      workspaceId,
      linkedByActorType: 'human',
      linkedByActorId: ada,
      unlinkedAt: overrides.unlinkedAt ?? null,
      createdAt: mergedAt ?? midInstant,
      updatedAt: mergedAt ?? midInstant
    })
  })

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb

  yield* db.insert(organizations).values({
    id: workspaceId,
    name: 'Shipped Org',
    slug: workspaceId,
    createdAt: autoInstant
  })

  for (const [userId, role, timezone] of [
    [ada, 'owner', 'Asia/Tokyo'],
    [bea, 'member', 'America/New_York'],
    [cy, 'member', null]
  ] as const) {
    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.test`, timezone })
    yield* db.insert(members).values({
      id: `${userId}-member`,
      organizationId: workspaceId,
      userId,
      role,
      createdAt: autoInstant
    })
  }

  yield* seedTeam(db, { workspaceId, teamId, key: 'SHP' })
  yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'SEC' })
  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
  yield* db.insert(teamMembers).values([
    { id: `${ada}-tm`, teamId, userId: ada, createdAt: autoInstant },
    { id: `${bea}-tm`, teamId, userId: bea, createdAt: autoInstant },
    { id: `${cy}-tm`, teamId, userId: cy, createdAt: autoInstant },
    { id: `${ada}-ptm`, teamId: privateTeamId, userId: ada, createdAt: autoInstant }
  ])

  yield* db.insert(missions).values([
    {
      id: publicMissionId,
      workspaceId,
      name: 'Alpha Mission',
      status: 'active',
      visibility: 'workspace',
      createdAt: autoInstant,
      updatedAt: autoInstant
    },
    {
      id: privateMissionId,
      workspaceId,
      name: 'Secret Mission',
      status: 'active',
      visibility: 'private',
      createdAt: autoInstant,
      updatedAt: autoInstant
    }
  ])
  yield* db.insert(missionMembers).values({ missionId: privateMissionId, userId: ada, createdAt: autoInstant })

  yield* db.insert(repoBindings).values({
    id: repoId,
    workspaceId,
    teamId,
    provider: 'github',
    host: 'github.com',
    owner: 'acme',
    name: 'web',
    defaultTargetBranch: 'main',
    createdAt: autoInstant,
    updatedAt: autoInstant
  })

  for (const [taskId, num, title, taskTeamId, missionId] of [
    [tPublic1, 1, 'Public Task 1', teamId, publicMissionId],
    [tPublic2, 2, 'Public Task 2', teamId, publicMissionId],
    [tPrivateMission, 3, 'Private Mission Task', teamId, privateMissionId],
    [tPrivateTeam, 4, 'Private Team Task', privateTeamId, publicMissionId],
    [tNoMission, 5, 'No Mission Task', teamId, null],
    [tUnlinked, 6, 'Unlinked Task', teamId, publicMissionId],
    [tReverted, 7, 'Reverted Task', teamId, publicMissionId],
    [tOpen, 8, 'Open CR Task', teamId, publicMissionId],
    [tDecision, 9, 'Decision Task', teamId, publicMissionId]
  ] as const) {
    yield* seedTask(db, {
      id: taskId,
      workspaceId,
      teamId: taskTeamId,
      key: taskTeamId === privateTeamId ? 'SEC' : 'SHP',
      number: num,
      title,
      state: 'Done'
    })

    if (missionId !== null) {
      yield* db.execute(sql`UPDATE tasks SET mission_id = ${missionId} WHERE id = ${taskId}`)
    }
  }

  // Two merged CRs for the same task on boundaryInstant should count once.
  yield* seedChangeRequest(db, `${id}-cr-pub-1a`, tPublic1, boundaryInstant)
  yield* seedChangeRequest(db, `${id}-cr-pub-1b`, tPublic1, boundaryInstant)

  // A second public task merged on midInstant.
  yield* seedChangeRequest(db, `${id}-cr-pub-2`, tPublic2, midInstant)

  // Private mission task merged on midInstant (only Ada sees Secret Mission).
  yield* seedChangeRequest(db, `${id}-cr-priv-mission`, tPrivateMission, midInstant)

  // Private team task merged on midInstant (only Ada is in private team).
  yield* seedChangeRequest(db, `${id}-cr-priv-team`, tPrivateTeam, midInstant)

  // Excluded CRs on midInstant.
  yield* seedChangeRequest(db, `${id}-cr-no-mission`, tNoMission, midInstant)
  yield* seedChangeRequest(db, `${id}-cr-unlinked`, tUnlinked, midInstant, { unlinkedAt: midInstant })
  yield* seedChangeRequest(db, `${id}-cr-reverted`, tReverted, midInstant, { revertedAt: midInstant })
  yield* seedChangeRequest(db, `${id}-cr-open`, tOpen, null, { status: 'open' })

  // Run for questions.
  yield* db.insert(runs).values({
    id: runId,
    workspaceId,
    teamId,
    taskId: tDecision,
    loopId: 'build',
    resourceVersion: 1,
    claimable: false,
    status: 'running',
    triggerJson: {
      event: 'manual.start',
      eventId: `${runId}-event`,
      occurredAt: autoInstant.toISOString(),
      metadata: { requestedByUserId: ada }
    },
    stateJson: { stepStates: [], resultMetadata: {} },
    createdAt: autoInstant,
    updatedAt: autoInstant
  })

  // Decision settled by Ada at boundaryInstant -> Tokyo date = boundaryDateTokyo, NY/UTC date = boundaryDateUtc.
  yield* db.insert(decisions).values([
    {
      id: `${id}-dec-ada`,
      workspaceId,
      scopeType: 'team',
      scopeId: teamId,
      title: 'Ada decision at boundary',
      status: 'active',
      decision: 'Use A',
      rationale: 'Because A',
      chosenByJson: { person: ada },
      approvedByActorType: 'human',
      approvedByActorId: ada,
      createdAt: boundaryInstant,
      updatedAt: boundaryInstant
    },
    {
      id: `${id}-dec-pm`,
      workspaceId,
      scopeType: 'team',
      scopeId: teamId,
      title: 'PM decision on mid day',
      status: 'active',
      decision: 'Use B',
      rationale: 'Because B',
      chosenByJson: { pm: { runId } },
      approvedByActorType: 'agent',
      approvedByActorId: `run:${runId}`,
      createdAt: midInstant,
      updatedAt: midInstant
    }
  ])

  // Question answered by Ada without a decisions row -> marks qDateUtc for Ada only.
  // Auto-answered question on autoDateUtc -> marks decided=false.
  yield* db.insert(questions).values([
    {
      id: `${id}-q-ada`,
      workspaceId,
      teamId,
      taskId: tDecision,
      runId,
      stepKey: 'ask-ada',
      waitId: `wait-${id}-q-ada`,
      deferredName: `ask/${id}-q-ada`,
      prompt: 'Pick one?',
      contract: 'decision',
      decisionOptionsJson: [{ id: 'a', label: 'A', consequence: 'A' }],
      decisionRecommendationJson: { option: 'a', why: 'Good' },
      responderPolicyJson: { eligibleMemberIds: [ada], allowWorkspaceAdmins: true },
      status: 'answered',
      answerJson: {
        value: 'a',
        answeredAt: qInstant.toISOString(),
        answeredByUserId: ada,
        idempotencyKey: `key-${id}-q-ada`
      },
      createdAt: qInstant,
      updatedAt: qInstant,
      resolvedAt: qInstant
    },
    {
      id: `${id}-q-auto`,
      workspaceId,
      teamId,
      taskId: tDecision,
      runId,
      stepKey: 'ask-auto',
      waitId: `wait-${id}-q-auto`,
      deferredName: `ask/${id}-q-auto`,
      prompt: 'Auto?',
      contract: 'decision',
      decisionOptionsJson: [{ id: 'a', label: 'A', consequence: 'A' }],
      decisionRecommendationJson: { option: 'a', why: 'Auto' },
      responderPolicyJson: { eligibleMemberIds: [ada], allowWorkspaceAdmins: true },
      status: 'answered',
      answerJson: {
        value: 'a',
        answeredAt: autoInstant.toISOString(),
        answeredByUserId: ada,
        byAuto: true,
        idempotencyKey: `key-${id}-q-auto`
      },
      createdAt: autoInstant,
      updatedAt: autoInstant,
      resolvedAt: autoInstant
    }
  ])

  // Proposal settled by Ada on pDateUtc -> marks pDateUtc for Ada only.
  yield* db.insert(proposals).values({
    id: proposalId,
    workspaceId,
    teamId,
    taskId: tDecision,
    targetType: 'task',
    targetId: tDecision,
    title: 'Proposal',
    summary: 'Summary',
    status: 'applied',
    riskLevel: 'low',
    approvalPolicyJson: {
      mode: 'require_other_team_member',
      autonomousAgentApprovalAllowed: false,
      deniedViolationCodes: []
    },
    proposedByActorType: 'agent',
    proposedByActorId: `run:${runId}`,
    createdAt: pInstant,
    updatedAt: pInstant
  })
  yield* db.insert(proposalRevisions).values({
    id: proposalRevId,
    proposalId,
    revisionNumber: 1,
    payloadJson: { memory: { scopeType: 'team', scopeId: teamId, content: 'Proposal' } },
    renderedDiffJson: {
      format: 'summary',
      title: 'Proposal',
      summary: 'Summary',
      sections: [],
      refs: []
    },
    riskSummaryJson: { level: 'low', summary: 'Low risk.', reasons: [] },
    createdByActorType: 'agent',
    createdByActorId: `run:${runId}`,
    createdAt: pInstant
  })
  yield* db.insert(proposalApplications).values({
    id: `${id}-pa`,
    proposalId,
    revisionId: proposalRevId,
    action: 'applied',
    targetType: 'task',
    targetId: tDecision,
    actorType: 'human',
    actorId: ada,
    createdAt: pInstant
  })
})

beforeAll(() => runtime.runPromise(inApp(seed)))

afterAll(() => runtime.dispose())

contract('Decision Inbox shipped & caughtUpDays real PostgreSQL', () => {
  it.live('defaults caughtUpDays to 14, updates it through organizations, and rejects out-of-range values', () =>
    Effect.gen(function* () {
      const [initial] = yield* inDb(db =>
        db
          .select({ caughtUpDays: organizations.caughtUpDays })
          .from(organizations)
          .where(eq(organizations.id, workspaceId))
      )

      expect(initial?.caughtUpDays).toBe(defaultCaughtUpDays)
      expect(initial?.caughtUpDays).toBe(14)

      const initialShipped = yield* inApp(asAda.getDecisionInboxShipped(workspaceId))

      expect(initialShipped.days).toHaveLength(14)

      // Oldest-first ordering.
      for (let i = 1; i < initialShipped.days.length; i += 1) {
        const previous = initialShipped.days[i - 1]?.date ?? ''
        const current = initialShipped.days[i]?.date ?? ''

        expect(previous < current).toBe(true)
      }

      // Check DB constraint rejects 0 and 366.
      const zeroFailed = yield* inDb(db =>
        Effect.flip(db.update(organizations).set({ caughtUpDays: 0 }).where(eq(organizations.id, workspaceId)))
      )

      expect(zeroFailed).toBeDefined()

      const tooHighFailed = yield* inDb(db =>
        Effect.flip(db.update(organizations).set({ caughtUpDays: 366 }).where(eq(organizations.id, workspaceId)))
      )

      expect(tooHighFailed).toBeDefined()

      // Update caughtUpDays to 7 via updateOrganizationIn (preserving metadata).
      const updated = yield* inDb(db => updateOrganizationIn(db, { organizationId: workspaceId, caughtUpDays: 7 }))

      expect(updated.caughtUpDays).toBe(7)

      const sevenDayShipped = yield* inApp(asAda.getDecisionInboxShipped(workspaceId))

      expect(sevenDayShipped.days).toHaveLength(7)

      // Restore default for clean state.
      yield* inDb(db => updateOrganizationIn(db, { organizationId: workspaceId, caughtUpDays: 14 }))
    })
  )

  it.live('buckets merged Tasks and decided flags in the viewer time zone and deduplicates per Task', () =>
    Effect.gen(function* () {
      const adaShipped = yield* inApp(asAda.getDecisionInboxShipped(workspaceId))
      const beaShipped = yield* inApp(asBea.getDecisionInboxShipped(workspaceId))
      const cyShipped = yield* inApp(asCy.getDecisionInboxShipped(workspaceId))

      const byDate = (result: typeof adaShipped) => new Map(result.days.map(day => [day.date, day]))
      const adaDays = byDate(adaShipped)
      const beaDays = byDate(beaShipped)
      const cyDays = byDate(cyShipped)

      // boundaryInstant = boundaryDateUtc 23:30Z -> Tokyo sees boundaryDateTokyo; NY & UTC see boundaryDateUtc.
      expect(adaDays.get(boundaryDateTokyo)).toEqual({
        date: boundaryDateTokyo,
        missions: [{ id: publicMissionId, name: 'Alpha Mission', merged: 1 }],
        decided: true
      })
      expect(adaDays.get(boundaryDateUtc)?.missions).toEqual([])
      expect(adaDays.get(boundaryDateUtc)?.decided).toBe(false)

      expect(beaDays.get(boundaryDateUtc)).toEqual({
        date: boundaryDateUtc,
        missions: [{ id: publicMissionId, name: 'Alpha Mission', merged: 1 }],
        decided: false
      })
      expect(beaDays.get(boundaryDateTokyo)?.missions).toEqual([])

      expect(cyDays.get(boundaryDateUtc)).toEqual({
        date: boundaryDateUtc,
        missions: [{ id: publicMissionId, name: 'Alpha Mission', merged: 1 }],
        decided: false
      })
    })
  )

  it.live('filters out private Missions and private Teams the viewer cannot see, and excludes invalid CRs', () =>
    Effect.gen(function* () {
      const adaShipped = yield* inApp(asAda.getDecisionInboxShipped(workspaceId))
      const beaShipped = yield* inApp(asBea.getDecisionInboxShipped(workspaceId))

      const adaMid = adaShipped.days.find(day => day.date === midDateUtc)
      const beaMid = beaShipped.days.find(day => day.date === midDateUtc)

      // Ada sees tPublic2 + tPrivateTeam in Alpha Mission (2), and tPrivateMission in Secret Mission (1).
      // Excludes tNoMission, tUnlinked, tReverted, tOpen.
      expect(adaMid).toEqual({
        date: midDateUtc,
        missions: [
          { id: publicMissionId, name: 'Alpha Mission', merged: 2 },
          { id: privateMissionId, name: 'Secret Mission', merged: 1 }
        ],
        decided: false // PM decision on midInstant does not count as viewer deciding.
      })

      // Bea sees only tPublic2 in Alpha Mission (1); neither private Team task nor private Mission.
      expect(beaMid).toEqual({
        date: midDateUtc,
        missions: [{ id: publicMissionId, name: 'Alpha Mission', merged: 1 }],
        decided: false
      })
    })
  )

  it.live('marks decided for decisions, answered questions, and settled proposals, but not auto-answers', () =>
    Effect.gen(function* () {
      const adaShipped = yield* inApp(asAda.getDecisionInboxShipped(workspaceId))
      const beaShipped = yield* inApp(asBea.getDecisionInboxShipped(workspaceId))

      const adaByDate = new Map(adaShipped.days.map(day => [day.date, day]))
      const beaByDate = new Map(beaShipped.days.map(day => [day.date, day]))

      // Question answered by Ada (no decision row) -> true for Ada, false for Bea.
      expect(adaByDate.get(qDateUtc)?.decided).toBe(true)
      expect(beaByDate.get(qDateUtc)?.decided).toBe(false)

      // Proposal settled by Ada -> true for Ada, false for Bea.
      expect(adaByDate.get(pDateUtc)?.decided).toBe(true)
      expect(beaByDate.get(pDateUtc)?.decided).toBe(false)

      // Auto-answered question -> false for everyone.
      expect(adaByDate.get(autoDateUtc)?.decided).toBe(false)
      expect(beaByDate.get(autoDateUtc)?.decided).toBe(false)
    })
  )
})
