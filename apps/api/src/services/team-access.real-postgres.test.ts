import { currentDate, wallClockMillis } from '@kitman/core/time'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { Notifications } from '@kitman/tasks/application'
import { silentNotifications } from '../notifications.test-support'
import { createId } from '@kitman/core'
import { contextPacks, members, memories, organizations, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { BetterAuthLive } from '../auth/auth'
import { ForbiddenError } from '../http-error'
import { AppConfig } from '../infra/config'
import { Db, DbLive } from '../infra/db'
import { AuditServiceLive } from './audit.service'
import { ContextPackService, ContextPackServiceLive } from './context-pack.service'
import { ForgeContentAccessLive } from './forge-content-access.service'
import { LiveEventServiceLive } from './live-event.service'
import { createLiveEventFanoutRuntime, LiveEventFanoutService } from './live-event-fanout.service'
import { MemoryService, MemoryServiceLive } from './memory.service'
import { SessionService, SessionServiceLive } from './session.service'
import { createDbTaskAccessModule } from './task-access'
import { WorkspaceAccessService, WorkspaceAccessServiceLive } from './workspace-access.service'

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const id = `pa-${wallClockMillis().toString(36)}-${createId().slice(0, 8)}`

const workspaceId = `${id}-workspace`

const legacyTeamId = `${id}-legacy-team`

const teamId = `${id}-team`

const taskId = `${id}-task`

const acceptedMemoryId = `${id}-memory`

const human = (userId: string): ActorContext => ({
  actorType: 'human',
  actorId: userId,
  userId,
  credentialType: 'human_session'
})

const member = human(`${id}-member`)

const outsider = human(`${id}-outsider`)

const database = DbLive.pipe(
  Layer.provide(kitmanPgClientLayer({ url: Redacted.make(postgresUrl ?? 'postgres://unused') }))
)

const config = Layer.succeed(
  AppConfig,
  AppConfig.of({
    postgresUrl: Redacted.make(postgresUrl ?? 'postgres://unused'),
    betterAuthSecret: Redacted.make(testBetterAuthSecret),
    betterAuthUrl: 'http://localhost:3000',
    cliOauthClientId: 'kitman-cli',
    corsOrigins: [],
    port: 3000
  })
)

const access = WorkspaceAccessServiceLive.pipe(
  Layer.provide(Layer.mergeAll(database, BetterAuthLive.pipe(Layer.provide(config))))
)

const fanout = Layer.effect(
  LiveEventFanoutService,
  Effect.acquireRelease(
    createLiveEventFanoutRuntime({ connectionString: postgresUrl ?? 'postgres://unused' }),
    runtime => runtime.dispose()
  ).pipe(Effect.map(runtime => LiveEventFanoutService.of(runtime)))
)

const liveEvents = LiveEventServiceLive.pipe(Layer.provide(Layer.mergeAll(database, access, fanout)))

const dependencies = Layer.mergeAll(
  database,
  access,
  liveEvents,
  AuditServiceLive.pipe(Layer.provide(database)),
  ForgeContentAccessLive.pipe(Layer.provide(access)),
  Layer.succeed(Notifications, silentNotifications)
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(
    dependencies,
    MemoryServiceLive.pipe(Layer.provide(dependencies)),
    SessionServiceLive.pipe(Layer.provide(dependencies)),
    ContextPackServiceLive.pipe(Layer.provide(dependencies))
  )
)

const run = <A, E>(
  effect: Effect.Effect<A, E, Db | WorkspaceAccessService | MemoryService | SessionService | ContextPackService>
) => runtime.runPromise(effect)

const teamReads = (actor: ActorContext) =>
  Effect.gen(function* () {
    const taskAccess = createDbTaskAccessModule(yield* Db, yield* WorkspaceAccessService)

    return {
      content: taskAccess.require(actor, taskId),
      sessions: (yield* SessionService).list(actor, taskId),
      contextPacks: (yield* ContextPackService).generate(actor, taskId, {}),
      memories: (yield* MemoryService).list(actor, workspaceId, { status: 'accepted' })
    }
  })

contract('Team access is Workspace membership on real PostgreSQL', () => {
  beforeAll(() =>
    run(
      Effect.gen(function* () {
        const db = yield* Db
        const now = yield* currentDate
        yield* db.insert(users).values([
          { id: member.actorId, name: 'Member', email: `${member.actorId}@example.test` },
          { id: outsider.actorId, name: 'Outsider', email: `${outsider.actorId}@example.test` }
        ])
        yield* db
          .insert(organizations)
          .values({ id: workspaceId, name: 'Workspace', slug: workspaceId, createdAt: now })
        yield* db.insert(members).values({
          id: `${id}-membership`,
          organizationId: workspaceId,
          userId: member.actorId,
          role: 'member',
          createdAt: now
        })
        yield* db.insert(teams).values({ id: teamId, organizationId: workspaceId, name: 'Platform', createdAt: now })
        yield* seedTeam(db, { workspaceId, teamId: legacyTeamId, key: 'LEG' })
        yield* seedTask(db, {
          id: taskId,
          workspaceId,
          teamId: legacyTeamId,
          key: 'LEG',
          number: 1,
          title: 'Open'
        })
        yield* db.insert(memories).values({
          id: acceptedMemoryId,
          workspaceId,
          scopeType: 'team',
          scopeId: teamId,
          content: 'Deploys go through the release train.',
          status: 'accepted',
          createdByActorType: 'human',
          createdByActorId: member.actorId
        })
      })
    )
  )

  afterAll(() => runtime.dispose())

  it.effect("opens a Team's content, sessions, context packs and Memory to a member of no team", () =>
    Effect.gen(function* () {
      const listed = yield* Effect.promise(() => run(Effect.flatMap(teamReads(member), reads => Effect.all(reads))))

      expect(listed.memories.items.map(item => item.id)).toContain(acceptedMemoryId)
    })
  )

  it.effect('refuses someone outside the Workspace', () =>
    Effect.gen(function* () {
      const refusals = yield* Effect.promise(() =>
        run(
          Effect.flatMap(teamReads(outsider), ({ content, sessions, contextPacks, memories }) =>
            Effect.forEach([content, sessions, contextPacks, memories] as const, (read: Effect.Effect<void, Error>) =>
              Effect.flip(read)
            )
          )
        )
      )

      expect(refusals.map(error => error.constructor)).toEqual([
        ForbiddenError,
        ForbiddenError,
        ForbiddenError,
        ForbiddenError
      ])
    })
  )

  it.effect("stores a Task's ContextPack under the Task's Team", () =>
    Effect.gen(function* () {
      const legacyTask = `${id}-legacy-task`

      const generated = yield* Effect.promise(() =>
        run(
          Effect.gen(function* () {
            const db = yield* Db

            yield* seedTask(db, { id: legacyTask, workspaceId, teamId: legacyTeamId, key: 'LEG', number: 2 })

            const pack = yield* (yield* ContextPackService).generate(member, legacyTask, {})

            const [stored] = yield* db
              .select({ teamId: contextPacks.teamId })
              .from(contextPacks)
              .where(eq(contextPacks.id, pack.contextPackId))

            return { stored }
          })
        )
      )

      expect(generated.stored).toEqual({ teamId: legacyTeamId })
    })
  )

  it.effect(
    'gives back the latest ContextPack while its inputs are unchanged, and stores a new one once they change',
    () =>
      Effect.gen(function* () {
        const generated = yield* Effect.promise(() =>
          run(
            Effect.gen(function* () {
              const db = yield* Db
              const packs = yield* ContextPackService
              const stored = db.$count(contextPacks, eq(contextPacks.taskId, taskId))
              const first = yield* packs.generate(member, taskId, {})
              const afterFirst = yield* stored
              const again = yield* packs.generate(member, taskId, {})
              const afterAgain = yield* stored

              yield* db.insert(memories).values({
                id: `${id}-task-memory`,
                workspaceId,
                scopeType: 'task',
                scopeId: taskId,
                content: 'The pager rotates on Mondays.',
                status: 'accepted',
                createdByActorType: 'human',
                createdByActorId: member.actorId
              })

              const changed = yield* packs.generate(member, taskId, {})

              return { first, again, changed, afterFirst, afterAgain, afterChanged: yield* stored }
            })
          )
        )

        expect(generated.again.contextPackId).toBe(generated.first.contextPackId)
        expect(generated.afterAgain).toBe(generated.afterFirst)
        expect(generated.changed.contextPackId).not.toBe(generated.first.contextPackId)
        expect(generated.changed.contentMarkdown).toContain('The pager rotates on Mondays.')
        expect(generated.afterChanged).toBe(generated.afterFirst + 1)
      })
  )
})
