import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { decodeJsonStringOption } from '@kitman/core/json'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import { organizations } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq, inArray, sql } from 'drizzle-orm'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schedule from 'effect/Schedule'
import { Db, DbLive, type DbValue } from '../infra/db'
import { ConflictError } from '../http-error'
import { updateOrganizationIn } from './workspace.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const workspaceId = `ws-settings-${wallClockMillis().toString(36)}-${createId().slice(0, 8)}`

const otherWorkspaceId = `${workspaceId}-other`

const runtime = ManagedRuntime.make(
  DbLive.pipe(Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })))
)

const inDb = <A, E>(effect: (db: DbValue) => Effect.Effect<A, E>) =>
  Effect.promise(() => runtime.runPromise(Db.use(effect)))

afterAll(() =>
  runtime
    .runPromise(
      Db.use(db => db.delete(organizations).where(inArray(organizations.id, [workspaceId, otherWorkspaceId])))
    )
    .finally(() => runtime.dispose())
)

contract('Workspace settings real PostgreSQL', () => {
  it.live('keeps each concurrently updated setting, and the metadata neither names', () =>
    Effect.gen(function* () {
      yield* inDb(db =>
        Effect.flatMap(currentDate, createdAt =>
          db.insert(organizations).values({
            id: workspaceId,
            name: 'Settings',
            slug: workspaceId,
            createdAt,
            metadata: JSON.stringify({ plan: 'team_starter' })
          })
        )
      )

      const notificationPreferences = { decisionsRequiringAttention: false, workReadyForReview: true }
      const rowHeld = yield* Deferred.make<number>()
      const updatesWait = yield* Deferred.make<void>()

      // Both updates start while another transaction holds the row, so without their own lock both read it first.
      const holder = yield* Effect.forkChild(
        inDb(db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              const [backend] = yield* tx
                .select({ pid: sql<number>`pg_backend_pid()` })
                .from(organizations)
                .where(eq(organizations.id, workspaceId))
                .for('update')

              yield* Deferred.succeed(rowHeld, backend?.pid ?? 0)
              yield* Deferred.await(updatesWait)
            })
          )
        )
      )

      const pid = yield* Deferred.await(rowHeld)

      const updates = yield* Effect.forkChild(
        Effect.all(
          [
            inDb(db => updateOrganizationIn(db, { organizationId: workspaceId, settings: { releaseChannel: 'next' } })),
            inDb(db => updateOrganizationIn(db, { organizationId: workspaceId, settings: { notificationPreferences } }))
          ],
          { concurrency: 'unbounded' }
        )
      )

      yield* inDb(db =>
        db.execute<{ waiting: number }>(
          // A second waiter on a row lock queues behind the first, not the holder.
          sql`select count(*)::int as waiting from pg_stat_activity waiter
            where ${pid}::int = any(pg_blocking_pids(waiter.pid))
              or exists (
                select 1 from pg_stat_activity first
                where first.pid = any(pg_blocking_pids(waiter.pid)) and ${pid}::int = any(pg_blocking_pids(first.pid))
              )`
        )
      ).pipe(Effect.repeat({ until: result => result.rows[0]?.waiting === 2, schedule: Schedule.spaced('20 millis') }))

      yield* Deferred.succeed(updatesWait, undefined)
      yield* Fiber.join(holder)
      yield* Fiber.join(updates)

      const [stored] = yield* inDb(db =>
        db.select({ metadata: organizations.metadata }).from(organizations).where(eq(organizations.id, workspaceId))
      )

      expect(Option.getOrUndefined(decodeJsonStringOption(stored?.metadata ?? ''))).toEqual({
        plan: 'team_starter',
        releaseChannel: 'next',
        notificationPreferences
      })
    })
  )

  it.live('stores and clears a logo, and refuses the slug of another Workspace', () =>
    Effect.gen(function* () {
      yield* inDb(db =>
        Effect.flatMap(currentDate, createdAt =>
          db.insert(organizations).values({ id: otherWorkspaceId, name: 'Other', slug: otherWorkspaceId, createdAt })
        )
      )

      const withLogo = yield* inDb(db =>
        updateOrganizationIn(db, { organizationId: workspaceId, logo: 'https://example.test/logo.png' })
      )

      const cleared = yield* inDb(db => updateOrganizationIn(db, { organizationId: workspaceId, logo: null }))

      const taken = yield* inDb(db =>
        Effect.flip(updateOrganizationIn(db, { organizationId: workspaceId, slug: otherWorkspaceId }))
      )

      expect(withLogo.logo).toBe('https://example.test/logo.png')
      expect(cleared.logo).toBeNull()
      expect(taken).toBeInstanceOf(ConflictError)
    })
  )

  it.live('defaults caughtUpDays to 14 and updates it without clobbering metadata', () =>
    Effect.gen(function* () {
      const [before] = yield* inDb(db =>
        db
          .select({ caughtUpDays: organizations.caughtUpDays })
          .from(organizations)
          .where(eq(organizations.id, workspaceId))
      )

      expect(before?.caughtUpDays).toBe(14)

      const updated = yield* inDb(db => updateOrganizationIn(db, { organizationId: workspaceId, caughtUpDays: 30 }))

      expect(updated.caughtUpDays).toBe(30)

      const [stored] = yield* inDb(db =>
        db
          .select({ caughtUpDays: organizations.caughtUpDays, metadata: organizations.metadata })
          .from(organizations)
          .where(eq(organizations.id, workspaceId))
      )

      expect(stored?.caughtUpDays).toBe(30)
      expect(Option.getOrUndefined(decodeJsonStringOption(stored?.metadata ?? ''))).toMatchObject({
        plan: 'team_starter',
        releaseChannel: 'next'
      })
    })
  )
})
