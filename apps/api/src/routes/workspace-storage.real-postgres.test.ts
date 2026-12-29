import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from '../app'
import { BetterAuthService } from '../auth/auth'
import { AppConfig, AppConfigLive } from '../infra/config'
import { AppLayer } from '../layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `workspace-storage-${createId()}`

const apiUrl = 'http://localhost:3000'

const runtime = ManagedRuntime.make(
  Layer.mergeAll(AppLayer, AppConfigLive, BunServices.layer).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: apiUrl,
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

const app = Effect.runSync(
  Effect.cached(
    inApp(
      Effect.gen(function* () {
        const { auth } = yield* BetterAuthService

        return yield* createApp({ context: yield* Effect.context<never>(), config: yield* AppConfig, auth })
      })
    )
  )
)

const signUp = (name: string) =>
  inApp(
    Effect.gen(function* () {
      const { auth } = yield* BetterAuthService

      const signedUp = yield* Effect.promise(() =>
        auth.api.signUpEmail({
          body: { email: `${name}-${createId()}@example.test`, password: 'correct-horse-battery', name },
          returnHeaders: true
        })
      )

      return {
        userId: signedUp.response.user.id,
        cookie: signedUp.headers
          .getSetCookie()
          .map(value => value.split(';')[0])
          .join('; ')
      }
    })
  )

/** Workspace A with an owner and a plain member, and Workspace B with its owner. */
const seeded = Effect.runSync(
  Effect.cached(
    Effect.gen(function* () {
      const ownerA = yield* signUp('owner-a')
      const memberA = yield* signUp('member-a')
      const ownerB = yield* signUp('owner-b')
      const now = toDate(wallClockMillis())

      yield* inApp(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          for (const workspace of ['a', 'b'])
            yield* db
              .insert(organizations)
              .values({ id: `${id}-${workspace}`, name: workspace, slug: `${id}-${workspace}`, createdAt: now })

          yield* db.insert(members).values([
            { id: createId(), organizationId: `${id}-a`, userId: ownerA.userId, role: 'owner', createdAt: now },
            { id: createId(), organizationId: `${id}-a`, userId: memberA.userId, role: 'member', createdAt: now },
            { id: createId(), organizationId: `${id}-b`, userId: ownerB.userId, role: 'owner', createdAt: now }
          ])
        })
      )

      return { ownerA, memberA, ownerB }
    })
  )
)

const call = (cookie: string, method: 'GET' | 'PUT', body?: JsonValue) =>
  Effect.gen(function* () {
    const handled = yield* app

    const response = yield* Effect.promise(() =>
      handled.handle(
        new Request(new URL(`/v1/workspaces/${id}-a/storage`, apiUrl), {
          method,
          headers: { 'content-type': 'application/json', origin: apiUrl, cookie },
          ...(body === undefined ? undefined : { body: encodeJsonStringSync(body) })
        })
      )
    )

    return { status: response.status, text: yield* Effect.promise(() => response.text()) }
  })

contract('Workspace storage settings through the API', () => {
  beforeAll(() => Effect.runPromise(Effect.all([app, seeded], { discard: true })))
  afterAll(() => runtime.dispose())

  it.live("shows A's storage to A's members, and lets only an owner or admin change its retention", () =>
    Effect.gen(function* () {
      const { ownerA, memberA } = yield* seeded

      const read = yield* call(memberA.cookie, 'GET')

      expect(read.status).toBe(200)
      expect(decodeJsonStringSync(read.text)).toMatchObject({
        usedBytes: 0,
        byPurpose: { runFile: 0, taskAsset: 0, checkpoint: 0 },
        runFileRetentionDays: null
      })
      expect((yield* call(memberA.cookie, 'PUT', { runFileRetentionDays: 30 })).status).toBe(403)

      const saved = yield* call(ownerA.cookie, 'PUT', { runFileRetentionDays: 30 })

      expect(saved.status).toBe(200)
      expect(decodeJsonStringSync(saved.text)).toMatchObject({ runFileRetentionDays: 30, willExpire: 0 })
    })
  )

  it.live("answers B's owner with 404 on A's storage, reading or changing it", () =>
    Effect.gen(function* () {
      const { ownerB } = yield* seeded

      expect((yield* call(ownerB.cookie, 'GET')).status).toBe(404)
      expect((yield* call(ownerB.cookie, 'PUT', { runFileRetentionDays: 30 })).status).toBe(404)
    })
  )

  it.live('refuses 0 and 3651 days, naming the field', () =>
    Effect.gen(function* () {
      const { ownerA } = yield* seeded

      for (const days of [0, 3651, 1.5]) {
        const refused = yield* call(ownerA.cookie, 'PUT', { runFileRetentionDays: days })

        expect(refused.status).toBe(400)
        expect(refused.text).toContain('runFileRetentionDays')
      }
    })
  )
})
