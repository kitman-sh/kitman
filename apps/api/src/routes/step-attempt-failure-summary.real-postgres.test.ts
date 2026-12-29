import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations, runs, stepAttempts } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schema from 'effect/Schema'
import { tmpdir } from 'node:os'
import { createApp } from '../app'
import { BetterAuthService } from '../auth/auth'
import { AppConfig, AppConfigLive } from '../infra/config'
import { AppLayer } from '../layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `failure-summary-${createId()}`

const apiUrl = 'http://localhost:3000'

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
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

/** Credential-shaped, built at runtime so no scanner takes this file for a leak. */
const token = ['ghp', 'K1tmanTestOnlyNotARealToken0000000000'].join('_')

const queryUrl = `https://git.example.test/clone?private_token=${'q'.repeat(20)}`

const keyBody = 'TUlJRXZBSUJBREFOQmdrcWhraUc5dzBCQVFFRkFBU0NCS1l3Z2dTaUFnRUFBb0lCQVFDNQ'

const refusedSummaries = [
  `The Harness exited 1: git push failed with ${token} in the remote URL`,
  `The check could not fetch ${queryUrl}`,
  `ssh refused the deploy key -----BEGIN PRIVATE KEY-----\n${keyBody}\n-----END PRIVATE KEY-----`
]

const seededRun = Effect.runSync(
  Effect.cached(
    Effect.gen(function* () {
      const workspaceId = `${id}-workspace`
      const runId = `${workspaceId}-run`
      const now = toDate(wallClockMillis())

      const signedUp = yield* inApp(
        Effect.flatMap(BetterAuthService, ({ auth }) =>
          Effect.promise(() =>
            auth.api.signUpEmail({
              body: { email: `${id}@example.test`, password: 'correct-horse-battery', name: 'owner' },
              returnHeaders: true
            })
          )
        )
      )

      const cookie = signedUp.headers
        .getSetCookie()
        .map(value => value.split(';')[0])
        .join('; ')

      const attemptIds = yield* inApp(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db
            .insert(organizations)
            .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
          yield* db.insert(members).values({
            id: createId(),
            organizationId: workspaceId,
            userId: signedUp.response.user.id,
            role: 'owner',
            createdAt: now
          })
          yield* db.insert(runs).values({
            id: runId,
            workspaceId,
            loopId: 'build',
            status: 'failed',
            // SAFETY: the route reads neither the Run's trigger nor its state.
            triggerJson: {
              event: 'manual.requested',
              eventId: `${runId}-event`,
              occurredAt: now.toISOString()
            } as never,
            // SAFETY: as above.
            stateJson: { stepStates: [], resultMetadata: {} } as never,
            resourceVersion: 1,
            claimable: false
          })

          return yield* Effect.forEach(refusedSummaries, (failureSummary, index) =>
            Effect.gen(function* () {
              const attemptId = `${runId}-attempt-${index + 1}`

              yield* db.insert(stepAttempts).values({
                id: attemptId,
                workspaceId,
                runId,
                stepKey: 'build',
                sequence: 1,
                required: true,
                attempt: index + 1,
                inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
                executionJson: { metadata: {} },
                status: 'failed',
                deferredName: 'step/build',
                failureSummary,
                completedAt: now,
                createdAt: now,
                updatedAt: now
              })

              return attemptId
            })
          )
        })
      )

      return { runId, attemptIds, cookie }
    })
  )
)

const listedIds = (text: string) =>
  Schema.decodeEffect(
    Schema.fromJsonString(Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.String })) }))
  )(text).pipe(
    Effect.map(listed => listed.items.map(attempt => attempt.id).toSorted()),
    Effect.orDie
  )

contract('A Run’s StepAttempts whose failure summaries LoopSafeText refuses', () => {
  beforeAll(() => Effect.runPromise(Effect.all([app, seededRun], { discard: true })))
  afterAll(() => runtime.dispose())

  it.live(
    'lists every attempt, and returns no credential from a summary',
    () =>
      Effect.gen(function* () {
        const { runId, attemptIds, cookie } = yield* seededRun
        const handled = yield* app

        const response = yield* Effect.promise(() =>
          handled.handle(new Request(new URL(`/v1/runs/${runId}/step-attempts`, apiUrl), { headers: { cookie } }))
        )

        const text = yield* Effect.promise(() => response.text())

        expect({ status: response.status, text }).toMatchObject({ status: 200 })
        expect(yield* listedIds(text)).toEqual(attemptIds.toSorted())
        expect(text).not.toContain(token)
        expect(text).not.toContain(queryUrl)
        expect(text).not.toContain(keyBody)
      }),
    30_000
  )
})
