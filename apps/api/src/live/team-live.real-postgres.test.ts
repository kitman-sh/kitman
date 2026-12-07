import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId, type LiveFrame, type LiveScope } from '@kitman/core'
import { TestFailure } from '@kitman/core/test-failure'
import { wallClockMillis } from '@kitman/core/time'
import { members } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import {
  MissionCommands,
  LabelCommands,
  SavedViewCommands,
  TaskCommands,
  TaskTypeCommands,
  TeamCommands,
  TriageRules
} from '@kitman/tasks/application'
import { presetQuery, UserId, type Actor } from '@kitman/tasks/domain'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { Db, DbLive } from '../infra/db'
import { ForbiddenError } from '../http-error'
import { createLiveEventFanoutRuntime, LiveEventFanoutService } from '../services/live-event-fanout.service'
import { LiveEventService, LiveEventServiceLive } from '../services/live-event.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'

const admin: Actor = { type: 'system', id: 'contract-test' }

const contract = testPostgresUrl === undefined ? describe.skip : describe

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const fanout = Layer.effect(
  LiveEventFanoutService,
  Effect.map(
    Effect.acquireRelease(
      createLiveEventFanoutRuntime({ connectionString: testPostgresUrl ?? 'postgres://unused' }),
      runtime => runtime.dispose()
    ),
    runtime => LiveEventFanoutService.of(runtime)
  )
)

/** Membership as the Workspace's member rows record it. */
const access = Layer.effect(
  WorkspaceAccessService,
  Effect.map(Db, db =>
    WorkspaceAccessService.of({
      requireWorkspaceMember: (actor, workspaceId) =>
        Effect.gen(function* () {
          const userId = actor.actorType === 'human' ? actor.userId : undefined

          const [member] =
            userId === undefined
              ? []
              : yield* db
                  .select()
                  .from(members)
                  .where(and(eq(members.organizationId, workspaceId), eq(members.userId, userId)))

          if (member === undefined) return yield* new ForbiddenError('Not a member of the Workspace')

          return { workspaceRole: 'member' as const }
        })
    })
  )
)

const live = Layer.mergeAll(
  LiveEventServiceLive.pipe(Layer.provide(Layer.mergeAll(access, fanout)), Layer.provideMerge(DbLive)),
  TasksLive
).pipe(Layer.provideMerge(client))

const id = `team-live-${createId()}`

const person = (workspaceId: string, userId: string) => ({
  actorType: 'human' as const,
  actorId: userId,
  userId,
  workspaceId,
  activeWorkspaceId: workspaceId
})

/** A Workspace with Ada in it, its first Team and a Team; Eve is in another Workspace. */
const workspace = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`
    const ada = UserId.make(`${workspaceId}-ada`)
    const eve = `${workspaceId}-eve`

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, 'Live', ${workspaceId}, now())`

    for (const userId of [ada, eve])
      yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
      VALUES (${userId}, ${userId}, ${`${userId}@example.com`}, true, now(), now())`

    yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
    VALUES (${`${ada}-member`}, ${workspaceId}, ${ada}, 'member', now())`

    const team = yield* (yield* TeamCommands).createFirstTeam({
      workspaceId,
      name: 'Live',
      member: ada,
      actor: { type: 'human', id: ada }
    })

    return { workspaceId, ada, eve, team }
  })

/** Subscribes to `scope` and collects the events it delivers live, every one and the Tasks' alone. */
const follow = (actor: ReturnType<typeof person>, scope: LiveScope, afterCursor?: string) =>
  Effect.gen(function* () {
    const service = yield* LiveEventService
    const all: Extract<LiveFrame, { readonly kind: 'live_event' }>['event'][] = []

    const { subscribeWeb, ackWeb } = service

    if (subscribeWeb === undefined || ackWeb === undefined)
      return yield* new TestFailure({ message: 'web subscriptions are unavailable' })

    const subscription = yield* subscribeWeb(
      actor,
      { scope, ...(afterCursor === undefined ? undefined : { afterCursor }) },
      {
        deliverFrame: (frame: LiveFrame) => {
          if (frame.kind === 'live_event') all.push(frame.event)
        }
      }
    )

    const replayed = subscription.frames.flatMap(frame => (frame.kind === 'replay_event' ? [frame.event] : []))
    const complete = subscription.frames.at(-1)

    if (complete?.kind !== 'replay_complete') return yield* new TestFailure({ message: 'the replay did not complete' })

    yield* ackWeb(actor, {
      scope,
      subscriptionId: subscription.subscriptionId,
      cursor: complete.scannedThrough,
      frameSequence: complete.sequence
    })

    return {
      all,
      get delivered() {
        return all.filter(event => event.subject?.startsWith('task:') === true)
      },
      replayed,
      dispose: subscription.dispose
    }
  })

const until = (what: string, predicate: () => boolean) =>
  Effect.gen(function* () {
    const deadline = wallClockMillis() + 20_000

    while (!predicate()) {
      if (wallClockMillis() >= deadline) return yield* new TestFailure({ message: `Timed out waiting for ${what}` })
      yield* Effect.sleep('10 millis')
    }
  })

contract('Task changes on the live channel', () => {
  layer(live, { timeout: 60_000, excludeTestServices: true })(it => {
    it.effect(
      'reach Team subscribers with their keys, refuse a non-member, and resume from a cursor',
      () =>
        Effect.gen(function* () {
          const { workspaceId, ada, eve, team } = yield* workspace('ws')
          const commands = yield* TaskCommands
          const actor = { type: 'human', id: ada } as const
          const teamScope: LiveScope = { kind: 'team', workspaceId, teamId: team.id }

          const teamFeed = yield* follow(person(workspaceId, ada), teamScope)

          const task = yield* commands.create({
            workspaceId,
            teamId: team.id,
            title: 'Go live',
            origin: { kind: 'manual' },
            actor
          })

          yield* until('the Team subscriber', () => teamFeed.delivered.length === 1)
          expect(teamFeed.delivered[0]).toMatchObject({
            type: 'dev.kitman.task.created.v1',
            teamid: team.id,
            taskid: task.id,
            keys: [`task:${task.id}`, `team:${team.id}:tasks`, `workspace:${workspaceId}:tasks`, `user:${ada}:tasks`],
            data: { kind: 'task', operation: 'created', taskId: task.id }
          })

          const refused = yield* Effect.flip(follow(person(workspaceId, eve), teamScope))
          expect(refused.message).toBe('Not a member of the Workspace')

          const cursor = teamFeed.delivered[0]?.cursor
          yield* teamFeed.dispose()

          yield* commands.edit({ workspaceId, taskId: task.id, title: 'Gone live', actor })
          yield* commands.setPriority({ workspaceId, taskId: task.id, priority: 'high', actor })

          const resumed = yield* follow(person(workspaceId, ada), teamScope, cursor)

          expect(resumed.replayed.map(event => event.data)).toMatchObject([
            { changedFields: ['content'], title: 'Gone live' },
            { changedFields: ['priority'] }
          ])

          yield* resumed.dispose()
        }),
      45_000
    )

    it.effect(
      'reach the Team a Task leaves and the Team it joins',
      () =>
        Effect.gen(function* () {
          const { workspaceId, ada, team } = yield* workspace('leaving')
          const commands = yield* TaskCommands
          const actor = { type: 'human', id: ada } as const
          const other = yield* (yield* TeamCommands).create({ workspaceId, name: 'Other', creator: ada, actor })

          const task = yield* commands.create({
            workspaceId,
            teamId: team.id,
            title: 'Moving on',
            origin: { kind: 'manual' },
            actor
          })

          const leftFeed = yield* follow(person(workspaceId, ada), { kind: 'team', workspaceId, teamId: team.id })
          const joinedFeed = yield* follow(person(workspaceId, ada), { kind: 'team', workspaceId, teamId: other.id })

          // The Task's creation may still arrive live, so each wait picks out the change it expects.
          const moves = (feed: typeof leftFeed) =>
            feed.delivered.filter(event => event.keys?.includes(`team:${other.id}:tasks`) === true)

          yield* commands.moveToTeam({ workspaceId, taskId: task.id, teamId: other.id, actor })
          yield* until('the Team it left', () => moves(leftFeed).length === 1)
          expect(moves(leftFeed)[0]?.keys).toContain(`team:${team.id}:tasks`)
          yield* until('the Team it joined', () => moves(joinedFeed).length === 1)
          expect(moves(joinedFeed)[0]).toMatchObject({ taskid: task.id })

          yield* leftFeed.dispose()
          yield* joinedFeed.dispose()
        }),
      45_000
    )

    it.effect(
      'reach Workspace subscribers when Teams, Task Types, Labels, Triage Rules, Projects and Saved Views change',
      () =>
        Effect.gen(function* () {
          const { workspaceId, ada, team } = yield* workspace('settings')
          const actor = { type: 'human', id: ada } as const
          const feed = yield* follow(person(workspaceId, ada), { kind: 'workspace', workspaceId })

          const keysAfter = <A, E, R>(change: Effect.Effect<A, E, R>) =>
            Effect.gen(function* () {
              const seen = feed.all.length

              yield* change
              yield* until('the change', () => feed.all.length > seen)

              return feed.all.slice(seen).flatMap(event => event.keys ?? [])
            })

          expect(
            yield* keysAfter((yield* TeamCommands).update({ workspaceId, teamId: team.id, name: 'Renamed', actor }))
          ).toEqual(expect.arrayContaining([`teams:${workspaceId}`, `team:${team.id}`, `workspace:${workspaceId}`]))
          expect(yield* keysAfter((yield* TaskTypeCommands).create({ workspaceId, name: 'Chore', actor }))).toEqual(
            expect.arrayContaining([`workspace:${workspaceId}:task-types`, `workspace:${workspaceId}`])
          )
          expect(
            yield* keysAfter((yield* LabelCommands).create({ actor: admin, workspaceId, name: 'Live' }))
          ).toContain(`workspace:${workspaceId}:labels`)
          expect(
            yield* keysAfter(
              (yield* TriageRules).create({
                actor: admin,
                workspaceId,
                teamId: team.id,
                rule: {
                  name: 'Urgent',
                  enabled: true,
                  match: 'all',
                  conditions: [{ field: 'text', text: 'urgent', negate: false }],
                  actions: [{ kind: 'setPriority', priority: 'urgent' }]
                }
              })
            )
          ).toContain(`triage-rules:${team.id}`)
          expect(yield* keysAfter((yield* MissionCommands).create({ workspaceId, name: 'Launch', actor }))).toContain(
            `workspace:${workspaceId}:projects`
          )
          expect(
            yield* keysAfter(
              (yield* SavedViewCommands).create({
                workspaceId,
                person: ada,
                name: 'Active',
                scope: 'workspace',
                query: presetQuery('active')
              })
            )
          ).toContain(`workspace:${workspaceId}:saved-views`)

          yield* feed.dispose()
        }),
      45_000
    )
  })
})
