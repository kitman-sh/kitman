import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  kitmanFeedback,
  members,
  organizations,
  tasks,
  taskThreadEntries,
  teamMembers,
  teams,
  users,
  type StateCategoryColumn
} from '@kitman/db'
import { seededStateId, seedTeam } from '@kitman/db/test-tasks'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import type { ActorContext } from './auth/actor-context'
import { AppLayer } from './layer'
import { AgentToolService } from './services/agent-tool.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kitman-feedback-status-${process.pid}-${wallClockMillis()}-${createId()}`

const kitmanWorkspace = `${id}-kitman`

const kitmanTeam = `${id}-kitman-team`

const senderWorkspace = `${id}-sender`

const otherWorkspace = `${id}-other`

const privateTeam = `${id}-private-team`

const otherTeam = `${id}-other-team`

const ada = `${id}-ada`

const tess = `${id}-tess`

const eve = `${id}-eve`

const bo = `${id}-bo`

const kim = `${id}-kim`

const olga = `${id}-olga`

const settings = (triageTeam: string) => ({
  POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
  BETTER_AUTH_SECRET: testBetterAuthSecret,
  BETTER_AUTH_URL: 'http://localhost:3000',
  KITMAN_HOSTING: 'cloud',
  KITMAN_VERSION: '0.12.3',
  KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
  KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`,
  NPM_CONFIG_REGISTRY: 'http://127.0.0.1:9',
  KITMAN_FEEDBACK_WORKSPACE_ID: kitmanWorkspace,
  KITMAN_FEEDBACK_TEAM_ID: triageTeam
})

const runtimeOf = (triageTeam: string) =>
  ManagedRuntime.make(
    Layer.merge(AppLayer, AppConfigLive).pipe(
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(settings(triageTeam))))
    )
  )

const configured = runtimeOf(kitmanTeam)

const misconfigured = runtimeOf(otherTeam)

type Runtime = typeof configured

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

const startedOf = (runtime: Runtime) =>
  Effect.runSync(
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

const started = startedOf(configured)

const misconfiguredStarted = startedOf(misconfigured)

const clientOf = (api: typeof started) => (userId: string) =>
  new KitmanEffectClient({
    baseUrl: 'http://kitman.test',
    headers: { authorization: `Bearer ${userId}` },
    fetch: Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) =>
        Effect.runPromise(api).then(app => app.handle(new Request(input, init))),
      { preconnect: () => {} }
    )
  })

const as = clientOf(started)

const asMisconfigured = clientOf(misconfiguredStarted)

const inApp = <A, E>(effect: Effect.Effect<A, E, ManagedRuntime.ManagedRuntime.Services<Runtime>>) =>
  Effect.promise(() => configured.runPromise(effect))

const db = <A, E>(change: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => inApp(Effect.flatMap(KitmanDb, change))

const statusOf = <A, E>(effect: Effect.Effect<A, E>) => Effect.map(Effect.flip(effect), error => error)

const dispatch = (actor: ActorContext, operation: string, args: JsonObject) =>
  Effect.flatten(
    Effect.promise(() =>
      configured.runPromiseExit(Effect.flatMap(AgentToolService, tools => tools.dispatch(actor, operation, args)))
    )
  )

const person = (userId: string): ActorContext => ({ actorType: 'human', actorId: userId, userId })

const delegatedBy = (userId: string): ActorContext => ({
  actorType: 'delegated_agent',
  actorId: `${userId}-tool`,
  delegatedByUserId: userId,
  toolName: 'kitman-mcp'
})

const moveTask = (taskId: string, stateCategory: StateCategoryColumn) =>
  db(d => d.update(tasks).set({ stateCategory }).where(eq(tasks.id, taskId)))

const taskOf = (feedbackId: string) =>
  db(d =>
    d
      .select({ taskId: kitmanFeedback.taskId })
      .from(kitmanFeedback)
      .where(eq(kitmanFeedback.id, feedbackId))
      .pipe(Effect.map(rows => rows[0]?.taskId ?? ''))
  )

contract('Kitman Feedback status and resolution on real PostgreSQL', () => {
  beforeAll(() => Effect.runPromise(Effect.all([started, misconfiguredStarted], { discard: true })))

  it.effect(
    "shows each sender its own Feedback's mapped status and published resolution, and nothing of the Task, other senders or other Workspaces",
    () =>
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
              .values(
                [ada, bo, tess, kim, olga, eve].map(user => ({ id: user, name: user, email: `${user}@example.test` }))
              )
            yield* d.insert(members).values([
              { id: `${ada}-member`, organizationId: senderWorkspace, userId: ada, role: 'member', createdAt: now },
              { id: `${bo}-member`, organizationId: senderWorkspace, userId: bo, role: 'owner', createdAt: now },
              { id: `${tess}-member`, organizationId: kitmanWorkspace, userId: tess, role: 'member', createdAt: now },
              { id: `${kim}-member`, organizationId: kitmanWorkspace, userId: kim, role: 'member', createdAt: now },
              { id: `${olga}-member`, organizationId: kitmanWorkspace, userId: olga, role: 'owner', createdAt: now },
              { id: `${eve}-member`, organizationId: otherWorkspace, userId: eve, role: 'owner', createdAt: now }
            ])
            yield* seedTeam(d, { workspaceId: kitmanWorkspace, teamId: kitmanTeam, key: 'KFS' })
            yield* seedTeam(d, { workspaceId: kitmanWorkspace, teamId: privateTeam, key: 'KFP' })
            yield* d.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam))
            yield* seedTeam(d, { workspaceId: otherWorkspace, teamId: otherTeam, key: 'KFO' })
            yield* d.insert(teamMembers).values([
              { id: `${tess}-team`, teamId: kitmanTeam, userId: tess, createdAt: now },
              { id: `${tess}-other-team`, teamId: otherTeam, userId: tess, createdAt: now }
            ])
          })
        )

        const send = (userId: string, workspaceId: string, kind: 'bug' | 'idea', text: string) =>
          Effect.gen(function* () {
            const preview = yield* as(userId).previewFeedback(workspaceId, { kind, text })

            return yield* as(userId).sendFeedback(workspaceId, { previewToken: preview.previewToken })
          })

        const bug = yield* send(ada, senderWorkspace, 'bug', 'Sync hangs')
        const idea = yield* send(ada, senderWorkspace, 'idea', 'Let me pin a Loop')
        const bosBug = yield* send(bo, senderWorkspace, 'bug', "Bo's own evidence")
        const elsewhere = yield* send(eve, otherWorkspace, 'bug', "Eve's own evidence")
        const bugTask = yield* taskOf(bug.id)
        const ideaTask = yield* taskOf(idea.id)

        const statusOfBug = Effect.map(as(ada).getFeedback(senderWorkspace, bug.id), item => item.status)

        const mapping: readonly (readonly [StateCategoryColumn, string])[] = [
          ['triage', 'received'],
          ['backlog', 'triaged'],
          ['unstarted', 'triaged'],
          ['started', 'in_progress'],
          ['canceled', 'declined'],
          ['duplicate', 'declined'],
          ['completed', 'in_progress']
        ]

        for (const [category, status] of mapping) {
          yield* moveTask(bugTask, category)
          expect([category, yield* statusOfBug]).toEqual([category, status])
        }

        const internal = 'Internal note: the root cause is in the claim query'

        yield* db(d =>
          d.insert(taskThreadEntries).values({
            id: createId(),
            workspaceId: kitmanWorkspace,
            taskId: bugTask,
            kind: 'comment',
            content: internal,
            actorType: 'human',
            actorId: tess
          })
        )

        const resolution = { resolution: 'Fixed: sync no longer hangs after login', fixReleaseTag: '0.12.4' }

        // Kitman's Workspace members and owner outside the triage Team are refused like everyone else.
        for (const who of [ada, bo, eve, kim, olga])
          expect(yield* statusOf(as(who).resolveFeedback(bugTask, resolution))).toMatchObject({ status: 403 })

        for (const actor of [
          delegatedBy(kim),
          { actorType: 'agent', actorId: `${id}-agent`, agentId: `${id}-agent` } as const
        ])
          expect(
            yield* statusOf(dispatch(actor, 'resolveFeedback', { taskId: bugTask, input: resolution }))
          ).toMatchObject({ status: 403 })
        expect(yield* statusOf(as(tess).resolveFeedback(bugTask, { resolution: '' }))).toMatchObject({ status: 400 })
        expect(yield* statusOf(as(tess).resolveFeedback('no-such-task', { resolution: 'Fixed' }))).toMatchObject({
          status: 404
        })
        expect(yield* statusOf(asMisconfigured(tess).resolveFeedback(bugTask, resolution))).toMatchObject({
          status: 503
        })

        const moveToTeam = (teamId: string) =>
          db(d =>
            d
              .update(tasks)
              .set({ teamId, stateId: seededStateId(teamId, 'Backlog') })
              .where(eq(tasks.id, bugTask))
          )

        yield* moveToTeam(privateTeam)
        expect(yield* statusOf(as(tess).resolveFeedback(bugTask, resolution))).toMatchObject({ status: 404 })
        yield* moveToTeam(kitmanTeam)
        expect(yield* statusOfBug).toBe('in_progress')

        expect(yield* dispatch(delegatedBy(tess), 'resolveFeedback', { taskId: bugTask, input: resolution })).toEqual({
          taskId: bugTask,
          feedback: 1
        })
        expect(yield* as(tess).resolveFeedback(bugTask, resolution)).toEqual({ taskId: bugTask, feedback: 1 })

        const resolvedBug = yield* as(ada).getFeedback(senderWorkspace, bug.id)

        expect(resolvedBug).toMatchObject({
          id: bug.id,
          kind: 'bug',
          status: 'resolved',
          ...resolution,
          payload: { kind: 'bug', text: 'Sync hangs' }
        })

        const listed = yield* as(ada).listFeedback(senderWorkspace)
        const listedHosted = yield* dispatch(person(ada), 'listFeedback', { workspaceId: senderWorkspace })
        const othersView = yield* as(bo).listFeedback(senderWorkspace)
        const othersBug = yield* as(bo).getFeedback(senderWorkspace, bug.id)

        expect(listed.items.map(item => item.id).toSorted()).toEqual([bug.id, idea.id, bosBug.id].toSorted())
        expect(listedHosted).toEqual(listed)
        expect(listed.items.find(item => item.id === bosBug.id)).not.toHaveProperty('payload')
        expect(othersView.items.find(item => item.id === bosBug.id)?.payload).toMatchObject({
          text: "Bo's own evidence"
        })
        expect(othersBug).toEqual({ ...resolvedBug, payload: undefined })
        expect(othersBug).not.toHaveProperty('payload')

        for (const shown of [encodeJsonStringSync(listed), encodeJsonStringSync(resolvedBug)]) {
          expect(shown).not.toContain(internal)
          expect(shown).not.toContain(bugTask)
          expect(shown).not.toContain("Bo's own evidence")
          expect(shown).not.toContain("Eve's own evidence")
        }

        for (const shown of [encodeJsonStringSync(othersView), encodeJsonStringSync(othersBug)]) {
          expect(shown).not.toContain('Sync hangs')
          expect(shown).not.toContain('Let me pin a Loop')
        }

        const firstPage = yield* as(ada).listFeedback(senderWorkspace, { limit: 2 })

        const secondPage = yield* as(ada).listFeedback(senderWorkspace, {
          limit: 2,
          cursor: firstPage.nextCursor ?? ''
        })

        expect([...firstPage.items, ...secondPage.items].map(item => item.id)).toEqual(
          listed.items.map(item => item.id)
        )
        expect(secondPage).not.toHaveProperty('nextCursor')
        expect(
          yield* statusOf(as(eve).listFeedback(otherWorkspace, { cursor: firstPage.nextCursor ?? '' }))
        ).toMatchObject({
          status: 400
        })

        const yearZero = Buffer.from(
          encodeJsonStringSync([1, senderWorkspace, '0000-01-01T00:00:00.000000Z', bug.id])
        ).toString('base64url')

        expect(yield* statusOf(as(ada).listFeedback(senderWorkspace, { cursor: yearZero }))).toMatchObject({
          status: 400
        })

        yield* moveTask(ideaTask, 'completed')
        expect((yield* as(ada).getFeedback(senderWorkspace, idea.id)).status).toBe('in_progress')
        yield* as(tess).resolveFeedback(ideaTask, { resolution: 'Shipped as Loop pinning in 0.12.4' })

        const resolvedIdea = yield* as(ada).getFeedback(senderWorkspace, idea.id)

        expect(resolvedIdea).toMatchObject({
          kind: 'idea',
          status: 'resolved',
          resolution: 'Shipped as Loop pinning in 0.12.4'
        })
        expect(resolvedIdea).not.toHaveProperty('fixReleaseTag')

        expect(yield* statusOf(as(eve).listFeedback(senderWorkspace))).toMatchObject({ status: 403 })
        expect(yield* statusOf(as(eve).getFeedback(senderWorkspace, bug.id))).toMatchObject({ status: 403 })
        expect(yield* statusOf(as(ada).getFeedback(senderWorkspace, elsewhere.id))).toMatchObject({ status: 404 })
        expect((yield* as(eve).listFeedback(otherWorkspace)).items.map(item => item.id)).toEqual([elsewhere.id])
      })
  )
})
