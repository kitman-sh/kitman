import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { organizations, runs, stepAttempts, transcriptEntries } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { describe, expect, it } from '@effect/vitest'
import { asc, eq, inArray } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { BetterAuthService } from './auth/auth'
import { AppConfigLive } from './infra/config'
import { Db } from './infra/db'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = createId()

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

const workspaceId = `${id}-workspace`

const password = 'correct-horse-battery'

/** A person with a password, and the cookie of their fresh session. */
const signUp = (name: string) =>
  inApp(
    Effect.gen(function* () {
      const { auth } = yield* BetterAuthService

      const signedUp = yield* Effect.promise(() =>
        auth.api.signUpEmail({
          body: { email: `${name}-${id}@example.com`, password, name },
          returnHeaders: true
        })
      )

      const cookie = signedUp.headers
        .getSetCookie()
        .map(value => value.split(';')[0])
        .join('; ')

      return { userId: signedUp.response.user.id, cookie }
    })
  )

/** A Run `userId` asked for, with one agent StepAttempt holding `events`, each written by its author. */
const runWith = (
  userId: string,
  events: readonly { readonly event: typeof transcriptEntries.$inferInsert.eventJson; readonly author?: string }[]
) =>
  inApp(
    Effect.gen(function* () {
      const db = yield* Db
      const runId = createId()
      const attemptId = createId()
      const now = toDate(wallClockMillis())

      yield* db.insert(runs).values({
        id: runId,
        workspaceId,
        loopId: 'build',
        resourceVersion: 1,
        status: 'running',
        claimable: false,
        triggerJson: {
          event: 'manual.requested',
          eventId: `${runId}-event`,
          occurredAt: now.toISOString(),
          metadata: { requestedByUserId: userId }
        },
        stateJson: { stepStates: [], resultMetadata: {} },
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(stepAttempts).values({
        id: attemptId,
        workspaceId,
        runId,
        stepKey: 'write',
        sequence: 0,
        required: false,
        outputRejections: 0,
        reviewEvidenceJson: [],
        attempt: 1,
        status: 'waiting',
        inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
        executionJson: { agent: { id: 'writer' }, metadata: {} },
        deferredName: 'write-1',
        checkout: 'none',
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(transcriptEntries).values(
        events.map((entry, index) => ({
          stepAttemptId: attemptId,
          sequence: index + 1,
          runId,
          workspaceId,
          eventJson: entry.event,
          authorUserId: entry.author ?? null,
          createdAt: now
        }))
      )

      return runId
    })
  )

const eventsOf = (runIds: readonly string[]) =>
  inApp(
    Effect.flatMap(Db, db =>
      db
        .select({ runId: transcriptEntries.runId, event: transcriptEntries.eventJson })
        .from(transcriptEntries)
        .where(inArray(transcriptEntries.runId, [...runIds]))
        .orderBy(asc(transcriptEntries.sequence))
    )
  )

contract('Deleting an account', () => {
  it.effect("erases the person's Transcripts and their words in other people's", () =>
    Effect.gen(function* () {
      yield* inApp(
        Effect.flatMap(Db, db =>
          db.insert(organizations).values({ id: workspaceId, name: 'Acme', slug: workspaceId, createdAt: toDate(0) })
        )
      )

      const ada = yield* signUp('ada')
      const bea = yield* signUp('bea')

      const adas = yield* runWith(ada.userId, [{ event: { kind: 'message', role: 'assistant', text: 'Ada asked' } }])

      const beas = yield* runWith(bea.userId, [
        { event: { kind: 'message', role: 'assistant', text: 'working' } },
        { event: { kind: 'answer', text: 'ship it on Friday' }, author: ada.userId }
      ])

      const deleted = yield* inApp(
        Effect.gen(function* () {
          const { auth } = yield* BetterAuthService

          return yield* Effect.promise(() =>
            auth.api.deleteUser({ body: { password }, headers: new Headers({ cookie: ada.cookie }) })
          )
        })
      )

      expect(deleted).toMatchObject({ success: true })
      expect(yield* eventsOf([adas, beas])).toEqual([
        { runId: beas, event: { kind: 'message', role: 'assistant', text: 'working' } },
        { runId: beas, event: { kind: 'answer', text: 'removed' } }
      ])

      yield* inApp(Effect.flatMap(Db, db => db.delete(runs).where(inArray(runs.id, [adas, beas]))))
      yield* inApp(Effect.flatMap(Db, db => db.delete(organizations).where(eq(organizations.id, workspaceId))))
      yield* Effect.promise(() => runtime.dispose())
    })
  )
})
