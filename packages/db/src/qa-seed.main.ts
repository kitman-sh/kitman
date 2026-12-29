import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { PgClient } from '@effect/sql-pg'
import { KitmanDbLive, KitStoreLive } from '@kitman/application'
import { currentDate } from '@kitman/core/time'
import { MissionCompletion } from '@kitman/tasks/application'
import { MissionId } from '@kitman/tasks/domain'
import { SettingsPublisher, TasksDb, TasksDbLive, TasksLive } from '@kitman/tasks/infrastructure'
import type { KitBuild } from '@kitman-sh/sdk/build'
import { hashPassword } from 'better-auth/crypto'
import { sql } from 'drizzle-orm'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import { kitmanPgClientLayer } from './pg'
import { qaWorkspaceExists } from './qa-database'
import { seedDelivery } from './qa-delivery'
import { seedEvidence, storeEvidence } from './qa-evidence'
import { id, member, owner, workspaceId } from './qa-fixtures'
import { seedInbox } from './qa-inbox'
import { buildQaKit, installQaKit } from './qa-kit'
import { seedMissionActivity } from './qa-mission'
import { seedRuns } from './qa-runs'
import { seedSchedules } from './qa-schedules'
import { seedWork } from './qa-work'
import { accounts, liveEvents, members, missions, organizations, users } from './schema'

const seeded = qaWorkspaceExists('seed')

const populate = (password: string, kit: KitBuild) =>
  Effect.gen(function* () {
    if (yield* seeded) return
    const db = yield* TasksDb
    const createdAt = yield* currentDate
    const hash = yield* Effect.promise(() => hashPassword(password))
    yield* db.insert(organizations).values({ id: workspaceId, name: 'QA Workspace', slug: 'qa', createdAt })

    for (const [userId, email, name, role] of [
      [owner, 'qa@kitman.test', 'QA Owner', 'owner'],
      [member, 'qa-member@kitman.test', 'QA Member', 'member']
    ] as const) {
      yield* db.insert(users).values({ id: userId, email, name, emailVerified: true, createdAt })
      yield* db
        .insert(accounts)
        .values({ id: id('account/' + email), accountId: userId, providerId: 'credential', userId, password: hash })
      yield* db.insert(members).values({
        id: id('membership/' + email),
        organizationId: workspaceId,
        userId,
        role,
        createdAt,
        onboardingSeenAt: createdAt
      })
    }

    yield* seedWork(createdAt)
    yield* seedDelivery(createdAt)
    yield* seedSchedules(createdAt)
    yield* seedRuns(createdAt, yield* installQaKit(kit))
    yield* seedMissionActivity
    // After what the Tasks merged, which decides whether their Missions are done.
    const seededMissions = yield* db.select({ id: missions.id }).from(missions)
    yield* (yield* MissionCompletion).settle(seededMissions.map(mission => MissionId.make(mission.id)))
    yield* seedInbox(createdAt)
    yield* seedEvidence(createdAt)
    // Announcements carry random ids, and nobody watched a Workspace that did not exist. Some triggers wait for commit.
    yield* db.execute(sql`set constraints all immediate`)
    yield* db.delete(liveEvents)
  })

const seed = Effect.gen(function* () {
  const pg = yield* PgClient.PgClient
  const exists = yield* pg.withTransaction(seeded)
  const password = Redacted.value(yield* Config.Redacted('QA_PASSWORD'))

  if (!password.trim()) return yield* Effect.fail('QA_PASSWORD is required')

  // Built before the transaction, which locks the Workspaces.
  if (!exists) yield* pg.withTransaction(populate(password, yield* buildQaKit))
  yield* storeEvidence
})

Effect.gen(function* () {
  const url = yield* Config.Redacted('POSTGRES_URL')
  const database = kitmanPgClientLayer({ url })

  yield* seed.pipe(
    Effect.provideService(SettingsPublisher, () => Effect.void),
    Effect.provide(
      Layer.mergeAll(TasksDbLive, TasksLive, KitStoreLive.pipe(Layer.provide(KitmanDbLive))).pipe(
        Layer.provideMerge(Layer.mergeAll(database, BunServices.layer, FetchHttpClient.layer))
      )
    )
  )
}).pipe(BunRuntime.runMain)
