import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId, feedbackPayloadText, type FeedbackReceipt } from '@kitman/core'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { hmacSha256 } from '@kitman/core/crypto'
import {
  kitmanFeedback,
  members,
  organizations,
  runs,
  tasks,
  taskTypes,
  users,
  workspaceFeedbackSettings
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
import type { ActorContext } from './auth/actor-context'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { KitmanFeedbackService } from './services/kitman-feedback.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kitman-feedback-${process.pid}-${wallClockMillis()}-${createId()}`

const kitmanWorkspace = `${id}-kitman`

const kitmanTeam = `${id}-kitman-team`

const senderWorkspace = `${id}-sender`

const senderTeam = `${id}-sender-team`

const ada = `${id}-ada`

const settings = (feedback: boolean) => ({
  POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
  BETTER_AUTH_SECRET: testBetterAuthSecret,
  BETTER_AUTH_URL: 'http://localhost:3000',
  KITMAN_HOSTING: 'cloud',
  KITMAN_VERSION: '0.12.3',
  KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
  KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`,
  NPM_CONFIG_REGISTRY: 'http://127.0.0.1:9',
  ...(feedback
    ? { KITMAN_FEEDBACK_WORKSPACE_ID: kitmanWorkspace, KITMAN_FEEDBACK_TEAM_ID: kitmanTeam }
    : { KITMAN_FEEDBACK_INTAKE_URL: 'none' })
})

const runtimeOf = (feedback: boolean) =>
  ManagedRuntime.make(
    Layer.merge(AppLayer, AppConfigLive).pipe(
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(settings(feedback))))
    )
  )

const configured = runtimeOf(true)

const unconfigured = runtimeOf(false)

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

const unconfiguredStarted = startedOf(unconfigured)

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

const asUnconfigured = clientOf(unconfiguredStarted)

const inApp = <A, E>(effect: Effect.Effect<A, E, ManagedRuntime.ManagedRuntime.Services<Runtime>>) =>
  Effect.promise(() => configured.runPromise(effect))

const db = <A, E>(change: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => inApp(Effect.flatMap(KitmanDb, change))

const agent: ActorContext = {
  actorType: 'agent',
  actorId: `${id}-agent`,
  agentId: `${id}-agent`,
  workspaceId: senderWorkspace,
  activeWorkspaceId: senderWorkspace
}

const feedbackRows = db(d =>
  d.select().from(kitmanFeedback).where(eq(kitmanFeedback.senderWorkspaceId, senderWorkspace))
)

const tasksIn = (workspaceId: string) => db(d => d.select().from(tasks).where(eq(tasks.workspaceId, workspaceId)))

const statusOf = <A, E>(effect: Effect.Effect<A, E>) => Effect.map(Effect.flip(effect), error => error)

contract('Kitman Feedback sending on real PostgreSQL', () => {
  beforeAll(() => Effect.runPromise(Effect.all([started, unconfiguredStarted], { discard: true })))

  it.effect(
    "files a person's previewed idea and bug as Tasks in Kitman's Workspace only, and refuses what was not previewed",
    () =>
      Effect.gen(function* () {
        const now = toDate(wallClockMillis())

        yield* db(d =>
          Effect.gen(function* () {
            yield* d.insert(organizations).values([
              { id: kitmanWorkspace, name: 'Kitman', slug: kitmanWorkspace, createdAt: now },
              { id: senderWorkspace, name: 'Sender', slug: senderWorkspace, createdAt: now }
            ])
            yield* d.insert(users).values({ id: ada, name: ada, email: `${ada}@example.test` })
            yield* d.insert(members).values({
              id: `${ada}-member`,
              organizationId: senderWorkspace,
              userId: ada,
              role: 'owner',
              createdAt: now
            })
            yield* seedTeam(d, { workspaceId: kitmanWorkspace, teamId: kitmanTeam, key: 'KFB' })
            yield* seedTeam(d, { workspaceId: senderWorkspace, teamId: senderTeam, key: 'SND' })
          })
        )

        const idea = yield* as(ada).previewFeedback(senderWorkspace, { kind: 'idea', text: 'Let me pin a Loop' })

        const bug = yield* as(ada).previewFeedback(senderWorkspace, {
          kind: 'bug',
          text: 'Sync hangs; see https://example.test/acme/repo/-/issues/7'
        })

        expect(yield* as(ada).sendFeedback(senderWorkspace, { previewToken: idea.previewToken })).toMatchObject({
          kind: 'idea',
          status: 'received'
        })

        yield* as(ada).sendFeedback(senderWorkspace, { previewToken: bug.previewToken })
        // The same preview sent again files nothing more.
        yield* as(ada).sendFeedback(senderWorkspace, { previewToken: bug.previewToken })

        const filed = yield* tasksIn(kitmanWorkspace)

        expect(
          filed
            .map(task => ({ teamId: task.teamId, stateId: task.stateId, body: task.description }))
            .toSorted((a, b) => (a.body ?? '').localeCompare(b.body ?? ''))
        ).toEqual(
          [bug.payload, idea.payload]
            .map(payload => ({
              teamId: kitmanTeam,
              stateId: seededStateId(kitmanTeam, 'Triage'),
              body: feedbackPayloadText(payload)
            }))
            .toSorted((a, b) => a.body.localeCompare(b.body))
        )
        expect(yield* tasksIn(senderWorkspace)).toEqual([])

        const rows = yield* feedbackRows

        expect(rows).toHaveLength(2)
        expect(rows.map(row => row.payload)).toEqual(expect.arrayContaining([idea.payload, bug.payload]))
        expect(
          rows.every(row => row.status === 'received' && row.senderType === 'person' && row.senderId === ada)
        ).toBe(true)
        expect(new Set(rows.map(row => row.taskId))).toEqual(new Set(filed.map(task => task.id)))

        const [body, signature] = bug.previewToken.split('.')

        // SAFETY: the token's body is the JSON this preview just signed.
        const changed = decodeJsonStringSync(Buffer.from(body ?? '', 'base64url').toString('utf8')) as {
          payload: { text: string }
        }

        const edited = encodeJsonStringSync({ ...changed, payload: { ...changed.payload, text: 'Something else' } })

        for (const previewToken of ['never-previewed', `${Buffer.from(edited).toString('base64url')}.${signature}`])
          expect(yield* statusOf(as(ada).sendFeedback(senderWorkspace, { previewToken }))).toMatchObject({
            status: 400
          })

        const credential = yield* statusOf(
          as(ada).previewFeedback(senderWorkspace, { kind: 'bug', text: 'key\napi_key=Q9w8E7r6T5y4' })
        )

        expect(credential).toMatchObject({ status: 400 })
        expect(credential.message).toContain('Line 2 holds what looks like a credential; remove it before sending')
        expect(credential.message).not.toContain('Q9w8E7r6T5y4')
        // Without Kitman's Workspace and with forwarding none, feedback.send says nothing was sent.
        expect(
          yield* statusOf(asUnconfigured(ada).sendFeedback(senderWorkspace, { previewToken: idea.previewToken }))
        ).toMatchObject({
          status: 503,
          message: expect.stringContaining('does not forward Kitman Feedback (KITMAN_FEEDBACK_INTAKE_URL is none)')
        })

        // A validly signed payload holding a credential, as an older control plane could have issued, is refused at filing.
        const withCredential = Buffer.from(
          encodeJsonStringSync({ ...changed, payload: { ...changed.payload, text: 'ok\npassword=Hunter2Hunter2' } })
        ).toString('base64url')

        const atFiling = yield* statusOf(
          as(ada).sendFeedback(senderWorkspace, {
            previewToken: `${withCredential}.${hmacSha256(testBetterAuthSecret, `kitman-feedback-preview.v1:${withCredential}`, 'base64url')}`
          })
        )

        expect(atFiling).toMatchObject({ status: 400 })
        expect(atFiling.message).toContain('Line 2 holds what looks like a credential')
        expect(atFiling.message).not.toContain('Hunter2Hunter2')
        expect(yield* feedbackRows).toHaveLength(2)

        // The same text previewed again is new Feedback, not a retry of the first.
        const ideaAgain = yield* as(ada).previewFeedback(senderWorkspace, { kind: 'idea', text: 'Let me pin a Loop' })

        yield* as(ada).sendFeedback(senderWorkspace, { previewToken: ideaAgain.previewToken })
        expect(yield* feedbackRows).toHaveLength(3)
        expect(yield* tasksIn(kitmanWorkspace)).toHaveLength(3)

        // An agent: never an idea, and no bug while the Workspace's setting is off.
        const service = (call: (feedback: KitmanFeedbackService['Service']) => Effect.Effect<FeedbackReceipt, Error>) =>
          inApp(Effect.flip(Effect.flatMap(KitmanFeedbackService, call)))

        expect((yield* service(f => f.send(agent, senderWorkspace, { previewToken: idea.previewToken }))).message).toBe(
          'Agents do not send ideas; draft one for a person'
        )

        // An agent's structured bug, while its Workspace allows it.
        const expiredRun = createId()

        yield* db(d =>
          d.insert(runs).values({
            id: expiredRun,
            workspaceId: senderWorkspace,
            loopId: 'build',
            resourceVersion: 1,
            claimable: false,
            status: 'expired',
            // SAFETY: evidence reads neither the Run's trigger nor its state.
            triggerJson: {} as never,
            // SAFETY: as above.
            stateJson: {} as never,
            createdAt: now,
            updatedAt: now
          })
        )

        const agentBug = yield* inApp(
          Effect.flatMap(KitmanFeedbackService, f => f.sendBug(agent, senderWorkspace, { runIds: [expiredRun] }))
        )

        expect(agentBug).toMatchObject({ kind: 'bug', status: 'received' })

        const agentRow = (yield* feedbackRows).find(row => row.id === agentBug.id)

        expect(agentRow).toMatchObject({
          kind: 'bug',
          senderType: 'agent',
          senderId: agent.actorId,
          senderRunId: expiredRun,
          status: 'received',
          payload: {
            kind: 'bug',
            evidence: { kitmanVersion: '0.12.3', failures: [{ runId: expiredRun }] },
            kitmanVersion: '0.12.3',
            hosting: 'cloud'
          }
        })
        expect(agentRow?.payload).not.toHaveProperty('text')

        const agentTask = (yield* tasksIn(kitmanWorkspace)).find(task => task.id === agentRow?.taskId)

        expect(agentTask).toMatchObject({ teamId: kitmanTeam, stateId: seededStateId(kitmanTeam, 'Triage') })
        expect(decodeJsonStringSync(agentTask?.description ?? '')).toEqual(agentRow?.payload)

        const [agentTaskType] = yield* db(d =>
          d
            .select({ outcome: taskTypes.outcome })
            .from(taskTypes)
            .where(eq(taskTypes.id, agentTask?.typeId ?? ''))
        )

        expect(agentTaskType).toEqual({ outcome: 'bug' })
        expect(yield* tasksIn(senderWorkspace)).toEqual([])

        // A person does not send a bug without its preview.
        expect(
          (yield* service(f =>
            f.sendBug({ actorType: 'human', actorId: ada, userId: ada }, senderWorkspace, {
              runIds: [expiredRun]
            })
          )).message
        ).toBe('People send Kitman Feedback they have previewed, with feedback.preview and feedback.send')
        yield* db(d =>
          d.insert(workspaceFeedbackSettings).values({ workspaceId: senderWorkspace, agentFeedbackBugs: 'off' })
        )
        expect(
          (yield* service(f => f.sendBug(agent, senderWorkspace, { runIds: ['01a24bdb-0dcb-7686-9a3a-1326da9e0995'] })))
            .message
        ).toBe('This Workspace does not let agents send Kitman Feedback')

        expect(yield* feedbackRows).toHaveLength(4)
        expect(yield* tasksIn(kitmanWorkspace)).toHaveLength(4)
      })
  )
})
