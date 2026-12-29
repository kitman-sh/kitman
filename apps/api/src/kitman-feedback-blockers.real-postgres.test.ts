import { beforeAll, describe, expect, it } from '@effect/vitest'
import { feedbackFixedEvent, KitmanDb, reconcileFeedbackFixes } from '@kitman/application'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  events,
  feedbackDrafts,
  kitmanFeedback,
  members,
  organizations,
  runs,
  tasks,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { seedTeam } from '@kitman/db/test-tasks'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { MissionCommands, TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { and, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { afterAll } from 'vitest'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kitman-feedback-blockers-${process.pid}-${wallClockMillis()}-${createId()}`

const kitmanWorkspace = `${id}-kitman`

const kitmanTeam = `${id}-kitman-team`

const senderWorkspace = `${id}-sender`

const otherWorkspace = `${id}-other`

const ada = `${id}-ada`

const tess = `${id}-tess`

const eve = `${id}-eve`

/** In the sender's Workspace, outside its private Team. */
const bo = `${id}-bo`

const privateTeam = `${id}-private-team`

const runningVersion = '0.12.3'

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_HOSTING: 'cloud',
          KITMAN_VERSION: runningVersion,
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`,
          NPM_CONFIG_REGISTRY: 'http://127.0.0.1:9',
          KITMAN_FEEDBACK_WORKSPACE_ID: kitmanWorkspace,
          KITMAN_FEEDBACK_TEAM_ID: kitmanTeam
        })
      )
    )
  )
)

afterAll(() => runtime.dispose())

/** Sign-in stubbed: the bearer token is the person's id. */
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

const as = (userId: string) =>
  new KitmanEffectClient({
    baseUrl: 'http://kitman.test',
    headers: { authorization: `Bearer ${userId}` },
    fetch: Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) =>
        Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
      { preconnect: () => {} }
    )
  })

const inApp = <A, E>(effect: Effect.Effect<A, E, ManagedRuntime.ManagedRuntime.Services<typeof runtime>>) =>
  Effect.promise(() => runtime.runPromise(effect))

const db = <A, E>(change: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => inApp(Effect.flatMap(KitmanDb, change))

const statusOf = <A, E>(effect: Effect.Effect<A, E>) => Effect.flip(effect)

const seeded = Effect.runSync(
  Effect.cached(
    Effect.gen(function* () {
      const now = toDate(wallClockMillis())

      yield* db(d =>
        Effect.gen(function* () {
          yield* d.insert(organizations).values([
            { id: kitmanWorkspace, name: 'Kitman', slug: kitmanWorkspace, createdAt: now },
            { id: senderWorkspace, name: 'Sender', slug: senderWorkspace, createdAt: now },
            { id: otherWorkspace, name: 'Other', slug: otherWorkspace, createdAt: now }
          ])
          yield* d
            .insert(users)
            .values([ada, tess, eve, bo].map(user => ({ id: user, name: user, email: `${user}@example.test` })))
          yield* d.insert(members).values([
            { id: `${ada}-member`, organizationId: senderWorkspace, userId: ada, role: 'member', createdAt: now },
            { id: `${tess}-member`, organizationId: kitmanWorkspace, userId: tess, role: 'member', createdAt: now },
            { id: `${eve}-member`, organizationId: otherWorkspace, userId: eve, role: 'owner', createdAt: now },
            { id: `${bo}-member`, organizationId: senderWorkspace, userId: bo, role: 'member', createdAt: now }
          ])
          yield* seedTeam(d, { workspaceId: kitmanWorkspace, teamId: kitmanTeam, key: 'KFB' })
          yield* d.insert(teamMembers).values({ id: `${tess}-team`, teamId: kitmanTeam, userId: tess, createdAt: now })
        })
      )

      const actor = { type: 'human', id: UserId.make(ada) } as const

      return yield* inApp(
        Effect.flatMap(TeamCommands, teams =>
          teams.createFirstTeam({ workspaceId: senderWorkspace, name: 'Sender', member: UserId.make(ada), actor })
        )
      )
    })
  )
)

/** A Task of a new Mission in the sender's Workspace. */
const missionTask = (name: string) =>
  Effect.gen(function* () {
    const team = yield* seeded
    const actor = { type: 'human', id: UserId.make(ada) } as const

    return yield* inApp(
      Effect.gen(function* () {
        const mission = yield* (yield* MissionCommands).create({ workspaceId: senderWorkspace, name, actor })

        const task = yield* (yield* TaskCommands).create({
          workspaceId: senderWorkspace,
          teamId: team.id,
          title: `${name} waits on Kitman`,
          projectId: mission.id,
          origin: { kind: 'manual' },
          actor
        })

        return { missionId: mission.id, taskId: task.id }
      })
    )
  })

const fixedEvents = (missionId: string) =>
  db(d =>
    d
      .select({ data: events.payloadJson })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, senderWorkspace),
          eq(events.eventType, feedbackFixedEvent),
          eq(events.subjectJson, { kind: 'mission', id: missionId })
        )
      )
  )

const categoryOf = (taskId: string) =>
  db(d => d.select({ category: tasks.stateCategory }).from(tasks).where(eq(tasks.id, taskId))).pipe(
    Effect.map(([row]) => row?.category)
  )

contract('blocking a Mission on Kitman Feedback on real PostgreSQL', () => {
  beforeAll(() => Effect.runPromise(Effect.all([started, seeded], { discard: true })))

  it.effect('records feedback.fixed at link time for a Feedback whose fix already runs, with no poll or restart', () =>
    Effect.gen(function* () {
      const { missionId, taskId } = yield* missionTask('Link time')
      const feedbackId = createId()

      yield* db(d =>
        d.insert(kitmanFeedback).values({
          id: feedbackId,
          submissionId: `submission-${feedbackId}`,
          kind: 'bug',
          payload: {},
          senderWorkspaceId: senderWorkspace,
          senderType: 'person',
          senderId: ada,
          status: 'received',
          resolution: 'Fixed in the Runner',
          fixReleaseTag: runningVersion
        })
      )

      // Another Workspace's member sees neither the Task nor the Feedback.
      expect(yield* statusOf(as(eve).blockOnFeedback(senderWorkspace, feedbackId, { taskId }))).toMatchObject({
        status: 403
      })

      expect(yield* as(ada).blockOnFeedback(senderWorkspace, feedbackId, { taskId })).toMatchObject({
        feedbackId,
        missionId,
        blockerTaskId: taskId,
        fixed: true
      })
      expect(yield* fixedEvents(missionId)).toEqual([
        { data: { missionId, feedbackId, blockerTaskId: taskId, fixReleaseTag: runningVersion } }
      ])
      expect(yield* categoryOf(taskId)).toBe('completed')

      // Linking again records nothing more.
      expect(yield* as(ada).blockOnFeedback(senderWorkspace, feedbackId, { taskId })).toMatchObject({ fixed: true })
      expect(yield* fixedEvents(missionId)).toHaveLength(1)
    })
  )

  it.effect('records feedback.fixed as a triager resolves the Feedback with a fix tag the cloud already runs', () =>
    Effect.gen(function* () {
      const { missionId, taskId } = yield* missionTask('On resolve')
      const preview = yield* as(ada).previewFeedback(senderWorkspace, { kind: 'bug', text: 'Sync hangs on resume' })
      const sent = yield* as(ada).sendFeedback(senderWorkspace, { previewToken: preview.previewToken })

      const [filed] = yield* db(d =>
        d.select({ taskId: kitmanFeedback.taskId }).from(kitmanFeedback).where(eq(kitmanFeedback.id, sent.id))
      )

      expect(yield* as(ada).blockOnFeedback(senderWorkspace, sent.id, { taskId })).toMatchObject({ fixed: false })

      // A fix in a Release the cloud does not run yet records nothing.
      yield* as(tess).resolveFeedback(filed?.taskId ?? '', { resolution: 'Fixed', fixReleaseTag: '0.12.4' })
      expect(yield* fixedEvents(missionId)).toEqual([])

      yield* as(tess).resolveFeedback(filed?.taskId ?? '', { resolution: 'Fixed', fixReleaseTag: runningVersion })
      expect(yield* fixedEvents(missionId)).toEqual([
        { data: { missionId, feedbackId: sent.id, blockerTaskId: taskId, fixReleaseTag: runningVersion } }
      ])
      expect(yield* categoryOf(taskId)).toBe('completed')
    })
  )

  it.effect(
    'links a blocker to an idea draft only for who may read its Run, and records one Event once it is sent as Feedback linked again',
    () =>
      Effect.gen(function* () {
        const { missionId, taskId } = yield* missionTask('By draft')
        const runId = createId()
        const draftId = createId()
        const now = toDate(wallClockMillis())

        yield* db(d =>
          Effect.gen(function* () {
            yield* seedTeam(d, { workspaceId: senderWorkspace, teamId: privateTeam, key: 'KFP' })
            yield* d.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam))
            yield* d
              .insert(teamMembers)
              .values({ id: `${ada}-private`, teamId: privateTeam, userId: ada, createdAt: now })
            yield* d.insert(runs).values({
              id: runId,
              workspaceId: senderWorkspace,
              teamId: privateTeam,
              loopId: 'build',
              resourceVersion: 1,
              claimable: false,
              status: 'running',
              // SAFETY: linking a blocker never reads the Run's trigger.
              triggerJson: {} as never,
              // SAFETY: linking a blocker never reads the Run's state.
              stateJson: {} as never,
              createdAt: now,
              updatedAt: now
            })
            yield* d
              .insert(feedbackDrafts)
              .values({ id: draftId, workspaceId: senderWorkspace, text: 'An idea', runId })
          })
        )

        // Bo may edit the Task but not read the draft's private Team.
        expect(yield* statusOf(as(bo).blockOnFeedback(senderWorkspace, draftId, { taskId }))).toMatchObject({
          status: 404
        })

        expect(yield* as(ada).blockOnFeedback(senderWorkspace, draftId, { taskId })).toMatchObject({
          draftId,
          missionId,
          blockerTaskId: taskId,
          fixed: false
        })

        const feedbackId = createId()

        yield* db(d =>
          Effect.gen(function* () {
            yield* d.insert(kitmanFeedback).values({
              id: feedbackId,
              submissionId: `submission-${feedbackId}`,
              kind: 'idea',
              payload: {},
              senderWorkspaceId: senderWorkspace,
              senderType: 'person',
              senderId: ada,
              status: 'received',
              resolution: 'Shipped',
              fixReleaseTag: runningVersion
            })
            yield* d.update(feedbackDrafts).set({ sentFeedbackId: feedbackId }).where(eq(feedbackDrafts.id, draftId))
          })
        )

        // The sent Feedback linked again is a second blocker row for the same Feedback and Task.
        expect(yield* as(ada).blockOnFeedback(senderWorkspace, feedbackId, { taskId })).toMatchObject({ fixed: true })
        expect(yield* inApp(reconcileFeedbackFixes(runningVersion, { feedbackIds: [feedbackId] }))).toBe(0)
        expect(yield* fixedEvents(missionId)).toEqual([
          { data: { missionId, feedbackId, blockerTaskId: taskId, fixReleaseTag: runningVersion } }
        ])
      })
  )
})
