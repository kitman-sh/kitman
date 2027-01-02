import { createId, type Memory } from '@kitman/core'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import { memories, members, organizations, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { Notifications } from '@kitman/tasks/application'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { afterAll, assert, beforeAll, describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { BetterAuthLive } from '../auth/auth'
import { AppConfig } from '../infra/config'
import { Db, DbLive } from '../infra/db'
import { silentNotifications } from '../notifications.test-support'
import { AuditServiceLive } from './audit.service'
import { LiveEventServiceLive } from './live-event.service'
import { createLiveEventFanoutRuntime, LiveEventFanoutService } from './live-event-fanout.service'
import { MemoryService, MemoryServiceLive } from './memory.service'
import { createMemoryScopeModule } from './memory-scope'
import { WorkspaceAccessServiceLive } from './workspace-access.service'

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const id = `mk-${wallClockMillis().toString(36)}-${createId().slice(0, 8)}`

const workspaceId = `${id}-workspace`

const admin: ActorContext = {
  actorType: 'human',
  actorId: `${id}-admin`,
  userId: `${id}-admin`,
  credentialType: 'human_session'
}

const agent: ActorContext = { actorType: 'agent', actorId: `${id}-agent`, agentId: `${id}-agent`, workspaceId }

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

const dependencies = Layer.mergeAll(
  database,
  access,
  LiveEventServiceLive.pipe(Layer.provide(Layer.mergeAll(database, access, fanout))),
  AuditServiceLive.pipe(Layer.provide(database)),
  Layer.succeed(Notifications, silentNotifications)
)

const runtime = ManagedRuntime.make(Layer.merge(dependencies, MemoryServiceLive.pipe(Layer.provide(dependencies))))

const memory = <A>(use: (service: MemoryService['Service']) => Effect.Effect<A, Error>) =>
  Effect.promise(() => runtime.runPromise(MemoryService.use(use)))

const contents = (items: readonly Memory[]) => items.map(item => item.content).toSorted()

contract('The kind of Memory on real PostgreSQL', () => {
  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* Db
        const now = yield* currentDate

        yield* db.insert(users).values({ id: admin.actorId, name: 'Admin', email: `${admin.actorId}@example.test` })
        yield* db
          .insert(organizations)
          .values({ id: workspaceId, name: 'Workspace', slug: workspaceId, createdAt: now })
        yield* db.insert(members).values({
          id: `${admin.actorId}-membership`,
          organizationId: workspaceId,
          userId: admin.actorId,
          role: 'admin',
          createdAt: now
        })
      })
    )
  )

  afterAll(() => runtime.dispose())

  it.live('proposes a taste Memory, accepts it, and lists it by kind, apart from rules', () =>
    Effect.gen(function* () {
      const workspace = { scopeType: 'workspace', scopeId: workspaceId } as const

      const taste = yield* memory(service =>
        service.propose(agent, workspaceId, { ...workspace, kind: 'taste', content: 'Plain words over icons.' })
      )

      assert(taste.status !== 'already_proposed')
      expect(taste).toMatchObject({ kind: 'taste', status: 'proposed' })

      const accepted = yield* memory(service => service.approve(admin, taste.id))

      expect(accepted.memory).toMatchObject({ id: taste.id, kind: 'taste', status: 'accepted' })

      const rule = yield* memory(service =>
        service.propose(admin, workspaceId, { ...workspace, content: 'Ship daily.' })
      )

      expect(rule).toMatchObject({ kind: 'rule', status: 'accepted' })

      const rejected = yield* memory(service =>
        service.propose(agent, workspaceId, { ...workspace, kind: 'taste', content: 'Dark mode only.' })
      )

      assert(rejected.status !== 'already_proposed')
      yield* memory(service => service.reject(admin, rejected.id))

      const listed = (query: Parameters<MemoryService['Service']['list']>[2]) =>
        memory(service => service.list(admin, workspaceId, { ...workspace, ...query })).pipe(
          Effect.map(list => contents(list.items))
        )

      expect(yield* listed({ kind: 'taste' })).toEqual(['Plain words over icons.'])
      expect(yield* listed({ kind: 'rule' })).toEqual(['Ship daily.'])
      expect(yield* listed({})).toEqual(['Plain words over icons.', 'Ship daily.'])
      expect(yield* listed({ kind: 'taste', status: 'rejected' })).toEqual(['Dark mode only.'])
      expect((yield* memory(service => service.get(admin, taste.id))).kind).toBe('taste')
    })
  )

  it.live("keeps a Taste Memory out of the accepted Memory a Task's Context Pack reads", () =>
    Effect.gen(function* () {
      const scope = { scopeType: 'task', scopeId: `${id}-task` } as const

      const remembered = (kind: 'rule' | 'taste', content: string) => ({
        id: `${id}-memory-${createId()}`,
        workspaceId,
        ...scope,
        kind,
        content,
        status: 'accepted',
        createdByActorType: 'human',
        createdByActorId: admin.actorId
      })

      const read = yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* Db

            yield* db
              .insert(memories)
              .values([remembered('rule', 'Name the version in full.'), remembered('taste', 'Tables over charts.')])

            return yield* createMemoryScopeModule(db).acceptedMemory(workspaceId, [scope])
          })
        )
      )

      expect(read.map(row => row.content)).toEqual(['Name the version in full.'])
    })
  )
})
