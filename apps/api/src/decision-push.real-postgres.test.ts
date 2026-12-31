import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { dispatchPushes, KitmanDb, pushDevices, PushSender } from '@kitman/application'
import { createId, type PushMessage } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  decisionPushOutbox,
  decisions,
  members,
  notifications,
  organizations,
  proposals,
  pushOutbox,
  pushSubscriptions,
  questions,
  runs,
  taskRelations,
  teamMembers,
  teams,
  users,
  visionMembers,
  visions
} from '@kitman/db'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { Notifications } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { and, eq, inArray } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `dp-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const bea = `${id}-bea`

const cy = `${id}-cy`

const teamId = `${id}-team`

const privateTeamId = `${id}-private-team`

const privateVisionId = `${id}-private-vision`

const t1 = `${id}-task-1`

const t2 = `${id}-task-2`

const t3 = `${id}-task-3`

const t4 = `${id}-task-4`

const r1 = `${id}-run-1`

const r2 = `${id}-run-2`

const rPrivate = `${id}-run-private`

const validKeys = {
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg'
}

const runtime = ManagedRuntime.make(
  Layer.unwrap(
    Effect.map(scratchDatabaseUrl('decision-push'), url =>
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

const clientAs = (userId: string) =>
  Effect.succeed(
    new KitmanEffectClient({
      baseUrl: 'http://kitman.test',
      headers: { authorization: `Bearer ${userId}` },
      fetch: Object.assign(
        (input: RequestInfo | URL, init?: RequestInit) =>
          Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
        { preconnect: () => {} }
      )
    })
  )

const triggerJson = (requestedByUserId: string) => ({
  event: 'manual',
  eventId: 'evt-1',
  occurredAt: '2026-12-31T10:00:00.000Z',
  metadata: { requestedByUserId }
})

const stateJson = {
  stepStates: [],
  resultMetadata: {}
}

const responderOf = (userIds: readonly string[], allowWorkspaceAdmins = false) => ({
  eligibleMemberIds: [...userIds],
  allowWorkspaceAdmins
})

type RecordedPush = {
  readonly deviceId: string
  readonly endpoint: string
  readonly message: PushMessage
}

class RollbackError extends Data.TaggedError('RollbackError') {}

const createDispatchHarness = (goneEndpoints: ReadonlySet<string> = new Set()) => {
  const sent: RecordedPush[] = []

  const sender = PushSender.of({
    send: (target, message) =>
      Effect.sync(() => {
        sent.push({ deviceId: target.id, endpoint: target.endpoint, message })

        return goneEndpoints.has(target.endpoint) ? ('gone' as const) : ('sent' as const)
      })
  })

  const runDispatch = () => inApp(dispatchPushes.pipe(Effect.provideService(PushSender, sender)))

  return { sent, runDispatch }
}

const endpointFor = (name: string) => `https://fcm.googleapis.com/fcm/send/${id}-${name}`

contract('Decision push notifications against Postgres', () => {
  beforeAll(() =>
    runtime.runPromise(
      KitmanDb.use(db =>
        Effect.gen(function* () {
          const now = toDate('2026-12-31T10:00:00.000Z')

          yield* db
            .insert(organizations)
            .values({ id: workspaceId, name: 'Decision Push', slug: workspaceId, createdAt: now })

          yield* db.insert(users).values([
            { id: ada, name: 'Ada', email: `${ada}@example.test`, createdAt: now, updatedAt: now },
            { id: bea, name: 'Bea', email: `${bea}@example.test`, createdAt: now, updatedAt: now },
            { id: cy, name: 'Cy', email: `${cy}@example.test`, createdAt: now, updatedAt: now }
          ])

          yield* db.insert(members).values([
            { id: `${id}-m-ada`, organizationId: workspaceId, userId: ada, role: 'owner', createdAt: now },
            { id: `${id}-m-bea`, organizationId: workspaceId, userId: bea, role: 'member', createdAt: now },
            { id: `${id}-m-cy`, organizationId: workspaceId, userId: cy, role: 'member', createdAt: now }
          ])

          yield* seedTeam(db, { teamId, workspaceId, key: 'DP', name: 'Decision Push Team' })
          yield* seedTeam(db, { teamId: privateTeamId, workspaceId, key: 'PRV', name: 'Private Team' })
          yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))

          yield* db.insert(teamMembers).values([
            { id: `${id}-tm-ada`, teamId, userId: ada, createdAt: now },
            { id: `${id}-tm-bea`, teamId, userId: bea, createdAt: now },
            { id: `${id}-tm-cy`, teamId, userId: cy, createdAt: now },
            { id: `${id}-tm-bea-priv`, teamId: privateTeamId, userId: bea, createdAt: now }
          ])

          yield* db.insert(visions).values({
            id: privateVisionId,
            workspaceId,
            name: 'Private Vision',
            description: 'Hidden',
            status: 'active',
            visibility: 'private',
            ownerId: bea,
            createdAt: now,
            updatedAt: now
          })

          yield* db.insert(visionMembers).values({
            visionId: privateVisionId,
            userId: bea,
            createdAt: now
          })

          yield* seedTask(db, {
            id: t1,
            workspaceId,
            teamId,
            key: 'DP',
            number: 1,
            title: 'Ship decision push',
            state: 'In Progress'
          })
          yield* seedTask(db, {
            id: t2,
            workspaceId,
            teamId,
            key: 'DP',
            number: 2,
            title: 'Downstream blocked task',
            state: 'Todo'
          })
          yield* seedTask(db, {
            id: t3,
            workspaceId,
            teamId,
            key: 'DP',
            number: 3,
            title: 'Explicitly held task',
            state: 'Todo'
          })
          yield* seedTask(db, {
            id: t4,
            workspaceId,
            teamId: privateTeamId,
            key: 'PRV',
            number: 1,
            title: 'Secret private task',
            state: 'In Progress'
          })

          yield* db.insert(taskRelations).values({
            id: `${id}-rel-1`,
            workspaceId,
            taskId: t1,
            relatedTaskId: t2,
            kind: 'blocks',
            createdByActorType: 'human',
            createdByActorId: ada,
            createdAt: now
          })

          yield* db.insert(runs).values([
            {
              id: r1,
              workspaceId,
              teamId,
              taskId: t1,
              loopId: 'build',
              loopVersion: '1.0.0',
              resourceVersion: 1,
              claimable: false,
              status: 'running',
              triggerJson: triggerJson(ada),
              stateJson,
              createdAt: now,
              updatedAt: now
            },
            {
              id: r2,
              workspaceId,
              teamId,
              loopId: 'pm',
              loopVersion: '1.0.0',
              resourceVersion: 1,
              claimable: false,
              status: 'running',
              triggerJson: triggerJson(ada),
              stateJson,
              createdAt: now,
              updatedAt: now
            },
            {
              id: rPrivate,
              workspaceId,
              teamId: privateTeamId,
              taskId: t4,
              loopId: 'build',
              loopVersion: '1.0.0',
              resourceVersion: 1,
              claimable: false,
              status: 'running',
              triggerJson: triggerJson(bea),
              stateJson,
              createdAt: now,
              updatedAt: now
            }
          ])
        })
      )
    )
  )

  afterAll(() => Effect.runPromise(Effect.promise(() => runtime.dispose())))

  const clearDevices = () =>
    inDb(db => db.delete(pushSubscriptions).where(inArray(pushSubscriptions.userId, [ada, bea, cy])))

  it.live('exposes decisions: boolean through API/SDK and defaults to true', () =>
    Effect.gen(function* () {
      yield* clearDevices()

      const sdk = yield* clientAs(ada)

      const registered = yield* inApp(
        sdk.registerPushDevice({
          endpoint: endpointFor('api-default'),
          keys: validKeys,
          label: 'Laptop'
        })
      )

      expect(registered.decisions).toBe(true)

      const listed = yield* inApp(sdk.getPushSettings())

      expect(listed.devices).toEqual([expect.objectContaining({ id: registered.id, decisions: true })])

      const turnedOff = yield* inApp(sdk.updatePushDevice(registered.id, { decisions: false }))

      expect(turnedOff.decisions).toBe(false)

      const turnedOn = yield* inApp(sdk.updatePushDevice(registered.id, { decisions: true }))

      expect(turnedOn.decisions).toBe(true)

      const removed = yield* inApp(sdk.removePushDevice(registered.id))

      expect(removed).toEqual({ removed: true })
    })
  )

  it.live('queues a Question push transactionally and rolls back with its transaction', () =>
    Effect.gen(function* () {
      yield* clearDevices()

      const device = yield* inApp(
        pushDevices.register(ada, {
          endpoint: endpointFor('tx'),
          keys: validKeys,
          label: 'Ada Phone',
          events: ['run_failed']
        })
      )

      const rolledBackId = `${id}-q-rollback`

      yield* inDb(db =>
        db
          .transaction(tx =>
            Effect.gen(function* () {
              yield* tx.insert(questions).values({
                id: rolledBackId,
                workspaceId,
                teamId,
                taskId: t1,
                runId: r1,
                stepKey: 'scope',
                waitId: `wait:${rolledBackId}`,
                deferredName: 'ask/scope',
                prompt: 'Should roll back?',
                responderPolicyJson: responderOf([ada])
              })

              const [queued] = yield* tx
                .select()
                .from(decisionPushOutbox)
                .where(and(eq(decisionPushOutbox.deviceId, device.id), eq(decisionPushOutbox.decisionId, rolledBackId)))

              expect(queued).toBeDefined()

              return yield* new RollbackError()
            })
          )
          .pipe(Effect.ignore)
      )

      const remaining = yield* inDb(db =>
        db.select().from(decisionPushOutbox).where(eq(decisionPushOutbox.decisionId, rolledBackId))
      )

      expect(remaining).toEqual([])
    })
  )

  it.live('pushes open Questions with title, Holds N Tasks, /inbox/<id>, and dedupes per decision per device', () =>
    Effect.gen(function* () {
      yield* clearDevices()

      const phone = yield* inApp(
        pushDevices.register(ada, {
          endpoint: endpointFor('ada-phone'),
          keys: validKeys,
          label: 'Ada Phone',
          // events omits question_asked — push must read ONLY decisions.
          events: ['run_failed']
        })
      )

      const tablet = yield* inApp(
        pushDevices.register(ada, {
          endpoint: endpointFor('ada-tablet'),
          keys: validKeys,
          label: 'Ada Tablet',
          decisions: true,
          events: []
        })
      )

      const disabled = yield* inApp(
        pushDevices.register(ada, {
          endpoint: endpointFor('ada-off'),
          keys: validKeys,
          label: 'Ada Decisions Off',
          decisions: false,
          events: ['question_asked']
        })
      )

      const qNoPm = `${id}-q-no-pm`
      const qTasklessOne = `${id}-q-taskless-one`
      const qPmTurn = `${id}-q-pm-turn`

      yield* inDb(db =>
        db.insert(questions).values([
          {
            id: qNoPm,
            workspaceId,
            teamId,
            taskId: t1,
            runId: r1,
            stepKey: 'scope',
            waitId: `wait:${qNoPm}`,
            deferredName: 'ask/scope',
            prompt: 'Which rollout plan? Extra details here.',
            contract: 'decision',
            decisionOptionsJson: [{ id: 'a', label: 'A', consequence: 'Ships A.' }],
            decisionRecommendationJson: { option: 'a', why: 'Best.' },
            holdsTaskIds: [t3],
            responderPolicyJson: responderOf([ada])
          },
          {
            id: qTasklessOne,
            workspaceId,
            teamId,
            runId: r2,
            stepKey: 'one-held',
            waitId: `wait:${qTasklessOne}`,
            deferredName: 'ask/one-held',
            prompt: 'Approve single held task? More context.',
            contract: 'decision',
            decisionOptionsJson: [{ id: 'a', label: 'A', consequence: 'Ships A.' }],
            decisionRecommendationJson: { option: 'a', why: 'Best.' },
            holdsTaskIds: [t3],
            responderPolicyJson: responderOf([ada])
          },
          {
            id: qPmTurn,
            workspaceId,
            teamId,
            taskId: t1,
            runId: r1,
            stepKey: 'pm-first',
            waitId: `wait:${qPmTurn}`,
            deferredName: 'ask/pm-first',
            prompt: 'Should the PM decide this first?',
            pmTurn: 'open',
            responderPolicyJson: responderOf([ada])
          }
        ])
      )

      const harness = createDispatchHarness()

      yield* harness.runDispatch()

      // qPmTurn must NOT be pushed while pm_turn is open; disabled device must get NONE.
      expect(harness.sent.filter(item => item.deviceId === disabled.id)).toEqual([])
      expect(harness.sent.filter(item => item.message.url === `/inbox/${qPmTurn}`)).toEqual([])

      // Each enabled decisions=true device receives qNoPm (holds t1, t2 via blocks, t3 via holdsTaskIds = 3)
      // and qTasklessOne (holds t3 = 1).
      expect(harness.sent).toHaveLength(4)
      expect(harness.sent).toEqual(
        expect.arrayContaining([
          {
            deviceId: phone.id,
            endpoint: endpointFor('ada-phone'),
            message: {
              title: 'Ship decision push',
              body: 'Holds 3 Tasks',
              tag: `decision:question:${qNoPm}`,
              url: `/inbox/${qNoPm}`
            }
          },
          {
            deviceId: tablet.id,
            endpoint: endpointFor('ada-tablet'),
            message: {
              title: 'Ship decision push',
              body: 'Holds 3 Tasks',
              tag: `decision:question:${qNoPm}`,
              url: `/inbox/${qNoPm}`
            }
          },
          {
            deviceId: phone.id,
            endpoint: endpointFor('ada-phone'),
            message: {
              title: 'Approve single held task?',
              body: 'Holds 1 Task',
              tag: `decision:question:${qTasklessOne}`,
              url: `/inbox/${qTasklessOne}`
            }
          },
          {
            deviceId: tablet.id,
            endpoint: endpointFor('ada-tablet'),
            message: {
              title: 'Approve single held task?',
              body: 'Holds 1 Task',
              tag: `decision:question:${qTasklessOne}`,
              url: `/inbox/${qTasklessOne}`
            }
          }
        ])
      )

      // Ending qPmTurn's PM turn puts it in Needs you and queues its push.
      // Updating qNoPm's responder policy must NOT duplicate an already-sent push.
      yield* inDb(db =>
        Effect.all([
          db.update(questions).set({ pmTurn: 'ended' }).where(eq(questions.id, qPmTurn)),
          db
            .update(questions)
            .set({ responderPolicyJson: responderOf([ada, bea]) })
            .where(eq(questions.id, qNoPm))
        ])
      )

      harness.sent.length = 0
      yield* harness.runDispatch()

      expect(harness.sent).toHaveLength(2)

      const byDevice = (a: readonly [string, string, string], b: readonly [string, string, string]) =>
        a[0].localeCompare(b[0])

      expect(
        harness.sent.map(item => [item.deviceId, item.message.url, item.message.body] as const).toSorted(byDevice)
      ).toEqual(
        (
          [
            [phone.id, `/inbox/${qPmTurn}`, 'Holds 2 Tasks'],
            [tablet.id, `/inbox/${qPmTurn}`, 'Holds 2 Tasks']
          ] as const
        ).toSorted(byDevice)
      )

      // Running dispatch again sends nothing (deduped).
      harness.sent.length = 0
      yield* harness.runDispatch()

      expect(harness.sent).toEqual([])
    })
  )

  it.live('pushes an overturn Question and a Proposal waiting on a person', () =>
    Effect.gen(function* () {
      yield* clearDevices()

      const beaPhone = yield* inApp(
        pushDevices.register(bea, { endpoint: endpointFor('bea-phone'), keys: validKeys, label: 'Bea Phone' })
      )

      const cyPhone = yield* inApp(
        pushDevices.register(cy, { endpoint: endpointFor('cy-phone'), keys: validKeys, label: 'Cy Phone' })
      )

      const decisionId = `${id}-dec-1`
      const overturnQ = `${id}-q-overturn`
      const propWaiting = `${id}-prop-waiting`
      const propPrivateVision = `${id}-prop-private-vision`

      yield* inDb(db =>
        Effect.gen(function* () {
          yield* db.insert(decisions).values({
            id: decisionId,
            workspaceId,
            scopeType: 'workspace',
            scopeId: workspaceId,
            title: 'Previous PM choice',
            status: 'active',
            decision: 'Use option A',
            rationale: 'PM chose A',
            alternativesJson: [],
            consequencesJson: [],
            approvedByActorType: 'agent',
            approvedByActorId: 'pm'
          })

          // Overturn Question has deferred_name = null and step_attempt_id = null.
          yield* db.insert(questions).values({
            id: overturnQ,
            workspaceId,
            teamId,
            taskId: t1,
            runId: r1,
            stepKey: `overturn:${decisionId}`,
            waitId: `overturn:${decisionId}:${overturnQ}`,
            deferredName: null,
            stepAttemptId: null,
            prompt: 'Overturn previous PM choice?',
            humanOnly: true,
            pmTurn: null,
            overturnsJson: { decisionId, optionId: 'a' },
            responderPolicyJson: responderOf([bea])
          })

          // Proposal authored by bea: cy should be pushed, bea should NOT be pushed.
          yield* db.insert(proposals).values([
            {
              id: propWaiting,
              workspaceId,
              teamId,
              targetType: 'task',
              targetId: t1,
              title: 'Split rollout task',
              summary: 'Split into two smaller tasks',
              status: 'proposed',
              riskLevel: 'low',
              approvalPolicyJson: {
                mode: 'require_other_team_member',
                autonomousAgentApprovalAllowed: false,
                deniedViolationCodes: []
              },
              proposedByActorType: 'human',
              proposedByActorId: bea
            },
            // Private Vision mission proposal: non-member cy must NOT be pushed; vision owner bea IS pushed.
            {
              id: propPrivateVision,
              workspaceId,
              targetType: 'mission',
              targetId: privateVisionId,
              title: 'Secret mission proposal',
              summary: 'Private vision',
              status: 'proposed',
              riskLevel: 'low',
              approvalPolicyJson: {
                mode: 'require_workspace_owner_or_admin',
                autonomousAgentApprovalAllowed: false,
                deniedViolationCodes: []
              },
              proposedByActorType: 'human',
              proposedByActorId: ada
            }
          ])
        })
      )

      const harness = createDispatchHarness()

      yield* harness.runDispatch()

      expect(harness.sent).toHaveLength(3)
      expect(harness.sent).toEqual(
        expect.arrayContaining([
          {
            deviceId: beaPhone.id,
            endpoint: endpointFor('bea-phone'),
            message: {
              title: 'Ship decision push',
              body: 'Holds 2 Tasks',
              tag: `decision:question:${overturnQ}`,
              url: `/inbox/${overturnQ}`
            }
          },
          {
            deviceId: cyPhone.id,
            endpoint: endpointFor('cy-phone'),
            message: {
              title: 'Split rollout task',
              body: 'Holds 0 Tasks',
              tag: `decision:proposal:${propWaiting}`,
              url: `/inbox/${propWaiting}`
            }
          },
          {
            deviceId: beaPhone.id,
            endpoint: endpointFor('bea-phone'),
            message: {
              title: 'Secret mission proposal',
              body: 'Holds 0 Tasks',
              tag: `decision:proposal:${propPrivateVision}`,
              url: `/inbox/${propPrivateVision}`
            }
          }
        ])
      )
    })
  )

  it.live('skips decisions that leave Needs you before send and honors decisions=false toggled before send', () =>
    Effect.gen(function* () {
      yield* clearDevices()

      const phone = yield* inApp(
        pushDevices.register(ada, { endpoint: endpointFor('skip-phone'), keys: validKeys, label: 'Skip Phone' })
      )

      const toggledLater = yield* inApp(
        pushDevices.register(bea, { endpoint: endpointFor('toggle-later'), keys: validKeys, label: 'Toggle Later' })
      )

      const qAnswered = `${id}-q-answered`
      const qReopenedPm = `${id}-q-reopened-pm`
      const qToggledOff = `${id}-q-toggled-off`
      const pApproved = `${id}-p-approved`

      yield* inDb(db =>
        Effect.gen(function* () {
          yield* db.insert(questions).values([
            {
              id: qAnswered,
              workspaceId,
              teamId,
              runId: r1,
              stepKey: 'answered',
              waitId: `wait:${qAnswered}`,
              deferredName: 'ask/answered',
              prompt: 'Already answered?',
              responderPolicyJson: responderOf([ada])
            },
            {
              id: qReopenedPm,
              workspaceId,
              teamId,
              runId: r1,
              stepKey: 'reopened',
              waitId: `wait:${qReopenedPm}`,
              deferredName: 'ask/reopened',
              prompt: 'PM took it back?',
              responderPolicyJson: responderOf([ada])
            },
            {
              id: qToggledOff,
              workspaceId,
              teamId,
              runId: r1,
              stepKey: 'toggled',
              waitId: `wait:${qToggledOff}`,
              deferredName: 'ask/toggled',
              prompt: 'Device toggled off before send?',
              responderPolicyJson: responderOf([bea])
            }
          ])

          yield* db.insert(proposals).values({
            id: pApproved,
            workspaceId,
            teamId,
            targetType: 'task',
            targetId: t1,
            title: 'Already approved proposal',
            summary: 'Settled before send',
            status: 'proposed',
            riskLevel: 'low',
            approvalPolicyJson: {
              mode: 'require_other_team_member',
              autonomousAgentApprovalAllowed: false,
              deniedViolationCodes: []
            },
            proposedByActorType: 'human',
            proposedByActorId: cy
          })
        })
      )

      // Leave Needs you before dispatch runs; turn off decisions on toggledLater before dispatch.
      yield* inDb(db =>
        Effect.all([
          db.update(questions).set({ status: 'answered' }).where(eq(questions.id, qAnswered)),
          db.update(questions).set({ pmTurn: 'open' }).where(eq(questions.id, qReopenedPm)),
          db.update(proposals).set({ status: 'approved' }).where(eq(proposals.id, pApproved))
        ])
      )
      yield* inApp(pushDevices.change(bea, toggledLater.id, { decisions: false }))

      const harness = createDispatchHarness()

      yield* harness.runDispatch()

      // Only ada's phone might have been eligible for non-skipped items — wait: all four were skipped or toggled off!
      expect(
        harness.sent.filter(item =>
          [qAnswered, qReopenedPm, qToggledOff, pApproved].some(decId => item.message.url === `/inbox/${decId}`)
        )
      ).toEqual([])

      // Skipped outbox rows are deleted so they do not linger.
      const left = yield* inDb(db =>
        db
          .select()
          .from(decisionPushOutbox)
          .where(
            and(
              inArray(decisionPushOutbox.deviceId, [phone.id, toggledLater.id]),
              inArray(decisionPushOutbox.decisionId, [qAnswered, qReopenedPm, qToggledOff, pApproved])
            )
          )
      )

      expect(left).toEqual([])
    })
  )

  it.live('does not push non-decision Notifications or private Team Questions to non-members', () =>
    Effect.gen(function* () {
      yield* clearDevices()

      const adaPhone = yield* inApp(
        pushDevices.register(ada, {
          endpoint: endpointFor('non-dec'),
          keys: validKeys,
          label: 'Ada All Events',
          decisions: true,
          events: ['question_asked', 'run_failed', 'run_done']
        })
      )

      // Insert non-decision Notifications through the real NotificationRepositoryLive bound to AppLayer.
      yield* inApp(
        Notifications.use(svc =>
          Effect.all([
            svc.notify({
              kind: 'run_failed',
              workspaceId,
              subject: { kind: 'run', id: r1 },
              cause: `non-dec-failed-${id}`,
              payload: { loopTitle: 'Build', cause: 'failed' },
              deliveryOwner: UserId.make(ada)
            }),
            svc.notify({
              kind: 'review_ready',
              workspaceId,
              subject: { kind: 'run', id: r1 },
              cause: `non-dec-review-${id}`,
              payload: { loopTitle: 'Build', cause: 'completed' },
              deliveryOwner: UserId.make(ada)
            })
          ])
        )
      )

      // Even a row sitting in legacy push_outbox must NOT be dispatched.
      const legacyNotifId = `${id}-legacy-notif`

      yield* inDb(db =>
        Effect.gen(function* () {
          yield* db.insert(notifications).values({
            id: legacyNotifId,
            recipientUserId: ada,
            workspaceId,
            kind: 'run_failed',
            subjectKind: 'run',
            subjectId: r1,
            cause: legacyNotifId,
            payloadJson: { loopTitle: 'Build', cause: 'failed' }
          })
          yield* db.insert(pushOutbox).values({
            notificationId: legacyNotifId,
            recipientUserId: ada,
            kind: 'run_failed',
            subjectKind: 'run',
            subjectId: r1,
            dueAt: toDate('2026-12-31T09:00:00.000Z')
          })
        })
      )

      const qPrivate = `${id}-q-private`

      yield* inDb(db =>
        db.insert(questions).values({
          id: qPrivate,
          workspaceId,
          teamId: privateTeamId,
          taskId: t4,
          runId: rPrivate,
          stepKey: 'secret',
          waitId: `wait:${qPrivate}`,
          deferredName: 'ask/secret',
          prompt: 'Private question?',
          // Even with allowWorkspaceAdmins=true, ada (owner) is NOT in privateTeamId.
          responderPolicyJson: responderOf([], true)
        })
      )

      const legacyQueued = yield* inDb(db =>
        db.select({ id: pushOutbox.notificationId }).from(pushOutbox).where(eq(pushOutbox.subjectId, r1))
      )

      const privateQueued = yield* inDb(db =>
        db.select().from(decisionPushOutbox).where(eq(decisionPushOutbox.decisionId, qPrivate))
      )

      // Only the manually inserted legacy row exists; NotificationRepositoryLive queued none.
      expect(legacyQueued).toEqual([{ id: legacyNotifId }])
      expect(privateQueued).toEqual([])

      const harness = createDispatchHarness()

      yield* harness.runDispatch()
      expect(harness.sent.filter(item => item.deviceId === adaPhone.id)).toEqual([])
    })
  )

  it.live('removes a device whose push service returns gone and cascades its outbox rows', () =>
    Effect.gen(function* () {
      yield* clearDevices()

      const goneEndpoint = endpointFor('gone')

      const gone = yield* inApp(
        pushDevices.register(ada, { endpoint: goneEndpoint, keys: validKeys, label: 'Gone Phone' })
      )

      const qGone = `${id}-q-gone`

      yield* inDb(db =>
        db.insert(questions).values({
          id: qGone,
          workspaceId,
          teamId,
          runId: r1,
          stepKey: 'gone',
          waitId: `wait:${qGone}`,
          deferredName: 'ask/gone',
          prompt: 'Device is gone?',
          responderPolicyJson: responderOf([ada])
        })
      )

      const harness = createDispatchHarness(new Set([goneEndpoint]))

      yield* harness.runDispatch()
      expect(harness.sent).toEqual([expect.objectContaining({ deviceId: gone.id })])

      const devicesAfter = yield* inDb(db =>
        db.select().from(pushSubscriptions).where(eq(pushSubscriptions.id, gone.id))
      )

      const outboxAfter = yield* inDb(db =>
        db.select().from(decisionPushOutbox).where(eq(decisionPushOutbox.deviceId, gone.id))
      )

      expect(devicesAfter).toEqual([])
      expect(outboxAfter).toEqual([])
    })
  )

  it.live('does not send a queued decision push to a new user who takes over the same device before dispatch', () =>
    Effect.gen(function* () {
      yield* clearDevices()

      const sharedEndpoint = endpointFor('takeover')

      const adaDevice = yield* inApp(
        pushDevices.register(ada, { endpoint: sharedEndpoint, keys: validKeys, label: 'Shared Browser' })
      )

      const qTakeover = `${id}-q-takeover`

      yield* inDb(db =>
        db.insert(questions).values({
          id: qTakeover,
          workspaceId,
          teamId,
          taskId: t1,
          runId: r1,
          stepKey: 'takeover',
          waitId: `wait:${qTakeover}`,
          deferredName: 'ask/takeover',
          prompt: 'Ada private decision before takeover?',
          responderPolicyJson: responderOf([ada])
        })
      )

      // Bea takes over the same browser endpoint; push_subscriptions.id stays adaDevice.id.
      const beaDevice = yield* inApp(
        pushDevices.register(bea, { endpoint: sharedEndpoint, keys: validKeys, label: 'Shared Browser' })
      )

      expect(beaDevice.id).toBe(adaDevice.id)

      const harness = createDispatchHarness()

      yield* harness.runDispatch()
      expect(harness.sent.filter(item => item.message.url === `/inbox/${qTakeover}`)).toEqual([])

      const staleRows = yield* inDb(db =>
        db
          .select()
          .from(decisionPushOutbox)
          .where(and(eq(decisionPushOutbox.deviceId, adaDevice.id), eq(decisionPushOutbox.decisionId, qTakeover)))
      )

      expect(staleRows).toEqual([])
    })
  )
})
