import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { FeedbackConfirmQuestion, FeedbackDraft, PreparedBug } from '@kitman/core/kitman-feedback'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  feedbackDrafts,
  kitmanFeedback,
  members,
  organizations,
  runs,
  tasks,
  teamMembers,
  teams,
  users,
  workUnits
} from '@kitman/db'
import { seedTeam } from '@kitman/db/test-tasks'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schema from 'effect/Schema'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import type { ActorContext } from './auth/actor-context'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { AgentToolService } from './services/agent-tool.service'
import { ProgramRunStore } from '@kitman/application'
import { KitmanFeedbackService } from './services/kitman-feedback.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kitman-feedback-drafts-${process.pid}-${wallClockMillis()}-${createId()}`

const kitmanWorkspace = `${id}-kitman`

const kitmanTeam = `${id}-kitman-team`

const senderWorkspace = `${id}-sender`

const privateTeam = `${id}-private-team`

/** The drafting Run's Delivery Owner, in its private Team. */
const ada = `${id}-ada`

/** In the private Team too. */
const tess = `${id}-tess`

/** The Workspace's owner, outside the private Team. */
const bo = `${id}-bo`

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_HOSTING: 'cloud',
          KITMAN_VERSION: '0.12.3',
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

const agentRunner = `${id}-runner`

const agent: ActorContext = {
  actorType: 'agent',
  actorId: `${id}-agent`,
  agentId: `${id}-agent`,
  runnerId: agentRunner,
  workspaceId: senderWorkspace,
  activeWorkspaceId: senderWorkspace
}

const otherRunnerAgent: ActorContext = { ...agent, runnerId: `${id}-other-runner` }

const standaloneAgent: ActorContext = {
  actorType: 'agent',
  actorId: `${id}-standalone`,
  agentId: `${id}-standalone`,
  workspaceId: senderWorkspace,
  activeWorkspaceId: senderWorkspace
}

const delegatedForBo: ActorContext = {
  actorType: 'delegated_agent',
  actorId: `${id}-delegated`,
  delegatedByUserId: bo,
  toolName: 'kitman',
  workspaceId: senderWorkspace,
  activeWorkspaceId: senderWorkspace
}

const dispatch = (actor: ActorContext, operation: string, args: JsonObject) =>
  Effect.flatten(
    Effect.promise(() =>
      runtime.runPromiseExit(Effect.flatMap(AgentToolService, tools => tools.dispatch(actor, operation, args)))
    )
  )

const service = <A>(call: (feedback: KitmanFeedbackService['Service']) => Effect.Effect<A, Error>) =>
  Effect.flatten(Effect.promise(() => runtime.runPromiseExit(Effect.flatMap(KitmanFeedbackService, call))))

const filedFeedback = db(d =>
  d.select().from(kitmanFeedback).where(eq(kitmanFeedback.senderWorkspaceId, senderWorkspace))
)

const kitmanTasks = db(d => d.select().from(tasks).where(eq(tasks.workspaceId, kitmanWorkspace)))

const draftNotices = (userId: string) =>
  Effect.map(as(userId).listInbox(senderWorkspace), inbox =>
    inbox.items.flatMap(item => item.notifications.filter(notification => notification.kind === 'idea_drafted'))
  )

const draftRun = createId()

const failedRun = createId()

const seeded = Effect.runSync(
  Effect.cached(
    Effect.gen(function* () {
      const now = toDate(wallClockMillis())

      yield* db(d =>
        Effect.gen(function* () {
          yield* d.insert(organizations).values([
            { id: kitmanWorkspace, name: 'Kitman', slug: kitmanWorkspace, createdAt: now },
            { id: senderWorkspace, name: 'Sender', slug: senderWorkspace, createdAt: now }
          ])
          yield* d
            .insert(users)
            .values([ada, tess, bo].map(user => ({ id: user, name: user, email: `${user}@example.test` })))
          yield* d.insert(members).values([
            { id: `${ada}-member`, organizationId: senderWorkspace, userId: ada, role: 'member', createdAt: now },
            { id: `${tess}-member`, organizationId: senderWorkspace, userId: tess, role: 'member', createdAt: now },
            { id: `${bo}-member`, organizationId: senderWorkspace, userId: bo, role: 'owner', createdAt: now }
          ])
          yield* seedTeam(d, { workspaceId: kitmanWorkspace, teamId: kitmanTeam, key: 'KFD' })
          yield* seedTeam(d, { workspaceId: senderWorkspace, teamId: privateTeam, key: 'KFQ' })
          yield* d.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam))
          yield* d.insert(teamMembers).values([
            { id: `${ada}-team`, teamId: privateTeam, userId: ada, createdAt: now },
            { id: `${tess}-team`, teamId: privateTeam, userId: tess, createdAt: now }
          ])
          yield* d.insert(runs).values({
            id: draftRun,
            workspaceId: senderWorkspace,
            teamId: privateTeam,
            loopId: 'build',
            resourceVersion: 1,
            claimable: false,
            status: 'running',
            // SAFETY: drafting reads only the Run's requester from its trigger.
            triggerJson: { metadata: { requestedByUserId: ada } } as never,
            // SAFETY: drafting never reads the Run's state.
            stateJson: {} as never,
            createdAt: now,
            updatedAt: now
          })
          yield* d.insert(runs).values({
            id: failedRun,
            workspaceId: senderWorkspace,
            teamId: privateTeam,
            loopId: 'build',
            resourceVersion: 1,
            claimable: false,
            status: 'failed',
            // SAFETY: evidence reads no trigger.
            triggerJson: { metadata: { requestedByUserId: ada } } as never,
            // SAFETY: evidence never reads the Run's state.
            stateJson: {} as never,
            createdAt: now,
            updatedAt: now,
            completedAt: now
          })
          // The agent's Runner executes the drafting Run's Step.
          yield* d.insert(workUnits).values({
            id: createId(),
            workspaceId: senderWorkspace,
            teamId: privateTeam,
            runId: draftRun,
            kind: 'agent_step',
            leaseOwnerId: agentRunner,
            leaseId: createId(),
            fencingToken: '1',
            leaseExpiresAt: toDate(wallClockMillis() + 3_600_000)
          })
        })
      )
    })
  )
)

contract("An agent's idea drafts on real PostgreSQL", () => {
  beforeAll(() => Effect.runPromise(Effect.all([started, seeded], { discard: true })))

  it.effect(
    'keeps an agent idea as a local draft that only people who may read its Run read, edit, discard or send as their own',
    () =>
      Effect.gen(function* () {
        yield* seeded

        const draft = yield* Effect.flatMap(
          dispatch(agent, 'draftFeedbackIdea', {
            workspaceId: senderWorkspace,
            input: { text: 'Let a Loop pin its Kit version', runId: draftRun }
          }),
          Schema.decodeUnknownEffect(FeedbackDraft)
        )

        expect(draft).toMatchObject({ kind: 'idea', text: 'Let a Loop pin its Kit version', runId: draftRun })
        expect(yield* filedFeedback).toEqual([])
        expect(yield* kitmanTasks).toEqual([])
        expect(
          yield* db(d => d.select().from(feedbackDrafts).where(eq(feedbackDrafts.workspaceId, senderWorkspace)))
        ).toMatchObject([{ text: 'Let a Loop pin its Kit version', runId: draftRun, sentFeedbackId: null }])

        expect(
          (yield* statusOf(as(ada).draftFeedbackIdea(senderWorkspace, { text: 'Mine', runId: draftRun }))).message
        ).toContain('People send their own ideas')
        expect((yield* statusOf(service(f => f.drafts(agent, senderWorkspace)))).message).toContain(
          'Agents only draft ideas'
        )
        expect(
          (yield* statusOf(
            service(f => f.preview(agent, senderWorkspace, { kind: 'idea', text: draft.text, draftId: draft.id }))
          )).message
        ).toBe('Agents do not send ideas; draft one for a person')

        expect((yield* draftNotices(ada)).map(notice => notice.title)).toEqual(['An agent drafted an idea for Kitman'])
        expect(yield* draftNotices(bo)).toEqual([])

        expect((yield* as(bo).listFeedbackDrafts(senderWorkspace)).items).toEqual([])
        expect(
          yield* statusOf(as(bo).editFeedbackDraft(senderWorkspace, draft.id, { text: 'Hijacked' }))
        ).toMatchObject({
          status: 404
        })
        expect(yield* statusOf(as(bo).discardFeedbackDraft(senderWorkspace, draft.id))).toMatchObject({ status: 404 })
        expect(
          yield* statusOf(
            as(bo).previewFeedback(senderWorkspace, { kind: 'idea', text: draft.text, draftId: draft.id })
          )
        ).toMatchObject({ status: 404 })

        expect((yield* as(tess).listFeedbackDrafts(senderWorkspace)).items.map(item => item.id)).toEqual([draft.id])
        expect(
          yield* as(tess).editFeedbackDraft(senderWorkspace, draft.id, { text: 'Let a Loop pin its Kit, to 0.62.0' })
        ).toMatchObject({ text: 'Let a Loop pin its Kit, to 0.62.0' })

        const preview = yield* as(ada).previewFeedback(senderWorkspace, {
          kind: 'idea',
          text: 'Let a Loop pin its Kit to a version, such as 0.62.0',
          draftId: draft.id
        })

        expect(
          yield* statusOf(as(bo).sendFeedback(senderWorkspace, { previewToken: preview.previewToken }))
        ).toMatchObject({
          status: 400
        })
        expect(
          (yield* statusOf(service(f => f.send(agent, senderWorkspace, { previewToken: preview.previewToken }))))
            .message
        ).toBe('Agents do not send ideas; draft one for a person')
        expect(yield* filedFeedback).toEqual([])

        const tessPreview = yield* as(tess).previewFeedback(senderWorkspace, {
          kind: 'idea',
          text: 'Pin Kits',
          draftId: draft.id
        })

        const receipt = yield* as(ada).sendFeedback(senderWorkspace, { previewToken: preview.previewToken })
        expect(yield* as(ada).sendFeedback(senderWorkspace, { previewToken: preview.previewToken })).toEqual(receipt)

        expect(yield* filedFeedback).toMatchObject([
          {
            id: receipt.id,
            kind: 'idea',
            senderType: 'person',
            senderId: ada,
            payload: { kind: 'idea', text: 'Let a Loop pin its Kit to a version, such as 0.62.0' }
          }
        ])
        expect(yield* kitmanTasks).toHaveLength(1)
        expect(
          yield* statusOf(as(tess).sendFeedback(senderWorkspace, { previewToken: tessPreview.previewToken }))
        ).toMatchObject({ status: 404 })
        expect(yield* filedFeedback).toHaveLength(1)
        expect(yield* kitmanTasks).toHaveLength(1)
        expect(yield* db(d => d.select().from(feedbackDrafts).where(eq(feedbackDrafts.id, draft.id)))).toMatchObject([
          { sentFeedbackId: receipt.id }
        ])

        expect((yield* as(ada).listFeedbackDrafts(senderWorkspace)).items).toEqual([])
        expect(yield* draftNotices(ada)).toEqual([])
        expect(
          yield* statusOf(as(tess).previewFeedback(senderWorkspace, { kind: 'idea', text: 'Again', draftId: draft.id }))
        ).toMatchObject({ status: 404 })

        const discarded = yield* service(f =>
          f.draftIdea(agent, senderWorkspace, { text: 'Show Run costs', runId: draftRun })
        )

        const newer = yield* service(f =>
          f.draftIdea(agent, senderWorkspace, { text: 'Show Run tokens', runId: draftRun })
        )

        const firstPage = yield* as(ada).listFeedbackDrafts(senderWorkspace, { limit: 1 })

        expect(firstPage.items.map(item => item.id)).toEqual([newer.id])
        expect(
          (yield* as(ada).listFeedbackDrafts(senderWorkspace, {
            limit: 1,
            cursor: firstPage.nextCursor ?? ''
          })).items.map(item => item.id)
        ).toEqual([discarded.id])

        expect(yield* as(tess).discardFeedbackDraft(senderWorkspace, discarded.id)).toEqual({ discarded: true })
        expect(yield* as(tess).discardFeedbackDraft(senderWorkspace, newer.id)).toEqual({ discarded: true })
        expect((yield* as(ada).listFeedbackDrafts(senderWorkspace)).items).toEqual([])
        expect(yield* draftNotices(ada)).toEqual([])
        expect(yield* filedFeedback).toHaveLength(1)

        expect(
          yield* statusOf(service(f => f.draftIdea(agent, senderWorkspace, { text: 'Elsewhere', runId: createId() })))
        ).toMatchObject({ status: 404 })

        for (const outsider of [standaloneAgent, delegatedForBo])
          expect(
            yield* statusOf(service(f => f.draftIdea(outsider, senderWorkspace, { text: 'Probe', runId: draftRun })))
          ).toMatchObject({ status: 404, message: 'Run not found' })
        expect(
          yield* db(d => d.select().from(feedbackDrafts).where(eq(feedbackDrafts.workspaceId, senderWorkspace)))
        ).toHaveLength(1)
      })
  )

  it.effect('files a bug an agent prepared as the person who answers Send to its Question, once', () =>
    Effect.gen(function* () {
      yield* seeded

      const before = (yield* filedFeedback).length

      const prepared = yield* Effect.flatMap(
        dispatch(agent, 'prepareFeedbackBug', {
          workspaceId: senderWorkspace,
          input: { runIds: [failedRun], runId: draftRun }
        }),
        Schema.decodeUnknownEffect(PreparedBug)
      )

      expect(prepared).toMatchObject({
        kind: 'bug',
        runId: draftRun,
        payload: {
          kind: 'bug',
          evidence: { kitmanVersion: '0.12.3', failures: [{ runId: failedRun }] },
          kitmanVersion: '0.12.3',
          hosting: 'cloud'
        }
      })
      expect(yield* db(d => d.select().from(feedbackDrafts).where(eq(feedbackDrafts.id, prepared.id)))).toMatchObject([
        { kind: 'bug', text: '', payload: prepared.payload, sentFeedbackId: null }
      ])
      expect(yield* filedFeedback).toHaveLength(before)

      const draftId = prepared.id

      expect(
        (yield* statusOf(
          service(f =>
            f.prepareBug({ actorType: 'human', actorId: ada, userId: ada }, senderWorkspace, {
              runIds: [failedRun],
              runId: draftRun
            })
          )
        )).message
      ).toContain('agents prepare one for a person')
      expect(
        yield* statusOf(service(f => f.confirmQuestion(otherRunnerAgent, senderWorkspace, draftId, { to: ada })))
      ).toMatchObject({ status: 404 })
      // A prepared bug is no idea draft.
      expect((yield* as(ada).listFeedbackDrafts(senderWorkspace)).items).toEqual([])
      expect(
        yield* statusOf(service(f => f.confirmQuestion(agent, senderWorkspace, createId(), { to: ada })))
      ).toMatchObject({ status: 404 })
      expect(
        yield* statusOf(service(f => f.confirmQuestion(agent, senderWorkspace, draftId, { to: bo })))
      ).toMatchObject({ code: 'question_addressee_refused', message: expect.stringContaining('cannot see Run') })

      const asked = yield* Effect.flatMap(
        dispatch(agent, 'confirmFeedbackQuestion', { workspaceId: senderWorkspace, draftId, input: { to: ada } }),
        Schema.decodeUnknownEffect(FeedbackConfirmQuestion)
      )

      expect(asked.draftId).toBe(draftId)
      const { questionId } = asked

      const answer = (key: string) =>
        inApp(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.answerQuestion({ questionId, value: 'Send', answeredByUserId: ada, idempotencyKey: key })
          )
        )

      const answered = yield* answer(createId())
      expect(yield* answer(createId())).toMatchObject({ answer: { feedbackId: answered.answer?.feedbackId } })

      const filed = (yield* filedFeedback).filter(row => row.id === answered.answer?.feedbackId)
      expect(filed).toMatchObject([{ kind: 'bug', senderType: 'person', senderId: ada, payload: prepared.payload }])
      expect(yield* filedFeedback).toHaveLength(before + 1)
    })
  )
})
