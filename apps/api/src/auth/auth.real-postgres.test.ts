import { createId } from '@kitman/core'
import { currentDate, toDate } from '@kitman/core/time'
import { invitations, members, organizations, taskTypes, teams, users } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { describe, expect, it } from '@effect/vitest'
import { eq, inArray } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { AppConfigLive } from '../infra/config'
import { Db } from '../infra/db'
import { AppLayer } from '../layer'
import { BetterAuthService, createAuth, createBetterAuthDb } from './auth'

const contract = testPostgresUrl === undefined ? describe.skip : describe

contract('Better Auth against Postgres', () => {
  it.effect('reads a session and its user in one statement', () =>
    Effect.gen(function* () {
      const db = createBetterAuthDb(testPostgresUrl ?? '')
      const auth = createAuth({ db, secret: 'test-only-better-auth-secret', baseURL: 'http://localhost:3000' })

      const signedUp = yield* Effect.promise(() =>
        auth.api.signUpEmail({
          body: { email: `joins-${createId()}@example.com`, password: 'correct-horse-battery', name: 'Joins' },
          returnHeaders: true
        })
      )

      const cookies = signedUp.headers.getSetCookie().map(value => value.split(';')[0] ?? '')
      const cookie = cookies.join('; ')
      const sessionOnlyCookie = cookies.filter(pair => !pair.startsWith('better-auth.session_data=')).join('; ')

      const query = db.$client.query.bind(db.$client)
      let statements = 0

      // SAFETY: the wrapper passes every call through unchanged and only counts it.
      db.$client.query = ((...args: Parameters<typeof query>) => {
        statements += 1

        return query(...args)
      }) as typeof query

      const cached = yield* Effect.promise(() => auth.api.getSession({ headers: new Headers({ cookie }) }))

      expect(cached?.user.name).toBe('Joins')
      expect(statements).toBe(0)

      const session = yield* Effect.promise(() =>
        auth.api.getSession({ headers: new Headers({ cookie: sessionOnlyCookie }) })
      )

      expect(session?.user.name).toBe('Joins')
      expect(statements).toBe(1)
      yield* Effect.promise(() => db.$client.end())
    })
  )

  it.effect('keeps serving after Postgres ends an idle connection', () =>
    Effect.gen(function* () {
      const pool = createBetterAuthDb(testPostgresUrl ?? '').$client
      const idle = yield* Effect.promise(() => pool.connect())
      const other = yield* Effect.promise(() => pool.connect())
      const backend = yield* Effect.promise(() => idle.query<{ pid: number }>('select pg_backend_pid() as pid'))
      idle.release()
      // The pool's own listener must outlive this test's one-shot wait for the drop.
      expect(pool.listenerCount('error')).toBe(1)
      const dropped = Deferred.makeUnsafe<void>()
      pool.once('error', () => Deferred.doneUnsafe(dropped, Exit.void))

      yield* Effect.promise(() => other.query('select pg_terminate_backend($1)', [backend.rows[0]?.pid]))
      other.release()
      yield* Deferred.await(dropped)

      const after = yield* Effect.promise(() => pool.query<{ ok: number }>('select 1 as ok'))

      expect(after.rows[0]?.ok).toBe(1)
      yield* Effect.promise(() => pool.end())
    })
  )
})

const runId = createId()

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${runId}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${runId}-assets`
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

/** What Better Auth's social callback does for a person: create them when new, then start their session. */
const signIn = (person: { readonly email: string; readonly name: string; readonly emailVerified?: boolean }) =>
  inApp(
    Effect.gen(function* () {
      const { auth } = yield* BetterAuthService
      const context = yield* Effect.promise(() => auth.$context)
      const existing = yield* Effect.promise(() => context.internalAdapter.findUserByEmail(person.email))

      const user =
        existing?.user ??
        (yield* Effect.promise(() =>
          context.internalAdapter.createUser(
            { emailVerified: true, ...person, email: person.email.toLowerCase() },
            { method: 'oauth' }
          )
        ))

      yield* Effect.promise(() => context.internalAdapter.createSession(user.id))

      return user.id
    })
  )

const uniqueEmail = (label: string) => `${label}-${createId()}@example.com`

/** A Workspace owned by someone else that has invited `email`. */
const invite = (email: string, { expired = false } = {}) =>
  inApp(
    Effect.gen(function* () {
      const db = yield* Db
      const inviterId = createId()
      const workspaceId = createId()
      const now = yield* currentDate

      yield* db.insert(users).values({ id: inviterId, name: 'Inviter', email: uniqueEmail('inviter') })
      yield* db.insert(organizations).values({ id: workspaceId, name: 'Inviting', slug: workspaceId, createdAt: now })
      yield* db
        .insert(members)
        .values({ id: createId(), organizationId: workspaceId, userId: inviterId, role: 'owner', createdAt: now })
      yield* db.insert(invitations).values({
        id: createId(),
        organizationId: workspaceId,
        email,
        role: 'admin',
        status: 'pending',
        expiresAt: toDate(now.getTime() + (expired ? -1 : 1) * 60 * 60 * 1000),
        inviterId
      })

      return workspaceId
    })
  )

const memberships = (userId: string) =>
  inApp(
    Effect.gen(function* () {
      const db = yield* Db

      return yield* db
        .select({ workspaceId: members.organizationId, role: members.role, name: organizations.name })
        .from(members)
        .innerJoin(organizations, eq(organizations.id, members.organizationId))
        .where(eq(members.userId, userId))
    })
  )

contract('First sign-in', () => {
  it.effect('accepts every pending invitation for the verified email and makes no personal Workspace', () =>
    Effect.gen(function* () {
      const email = uniqueEmail('invited')
      const first = yield* invite(email)
      const second = yield* invite(email)

      const userId = yield* signIn({ email, name: 'Invited Person' })

      const joined = yield* memberships(userId)

      expect(joined.map(membership => membership.workspaceId).sort()).toEqual([first, second].sort())
      expect(joined.every(membership => membership.role === 'admin')).toBe(true)

      const statuses = yield* inApp(
        Effect.flatMap(Db, db =>
          db
            .select({ status: invitations.status })
            .from(invitations)
            .where(inArray(invitations.organizationId, [first, second]))
        )
      )

      expect(statuses).toEqual([{ status: 'accepted' }, { status: 'accepted' }])
    })
  )

  it.effect('makes one personal Workspace, seeded and owned by the person, when nobody invited them', () =>
    Effect.gen(function* () {
      const userId = yield* signIn({ email: uniqueEmail('solo'), name: 'Solo Person' })

      const joined = yield* memberships(userId)

      expect(joined).toEqual([{ workspaceId: expect.any(String), role: 'owner', name: 'Solo Person' }])

      const workspaceId = joined[0]?.workspaceId ?? ''

      const seeded = yield* inApp(
        Effect.gen(function* () {
          const db = yield* Db

          return {
            teams: yield* db.select().from(teams).where(eq(teams.organizationId, workspaceId)),
            taskTypes: yield* db.select().from(taskTypes).where(eq(taskTypes.workspaceId, workspaceId))
          }
        })
      )

      expect(seeded.teams).toHaveLength(1)
      expect(seeded.taskTypes.length).toBeGreaterThan(0)
    })
  )

  it.effect('creates nothing on a later sign-in', () =>
    Effect.gen(function* () {
      const person = { email: uniqueEmail('returning'), name: 'Returning Person' }
      const userId = yield* signIn(person)
      const before = yield* memberships(userId)

      yield* signIn(person)

      expect(yield* memberships(userId)).toEqual(before)
    })
  )

  it.effect('accepts an invitation that arrives after the first sign-in on the next one', () =>
    Effect.gen(function* () {
      const person = { email: uniqueEmail('later'), name: 'Later Person' }
      const userId = yield* signIn(person)
      const workspaceId = yield* invite(person.email)

      yield* signIn(person)

      expect((yield* memberships(userId)).map(membership => membership.workspaceId)).toContain(workspaceId)
    })
  )

  it.effect('leaves invitations for another email, an unverified email or an expired one pending', () =>
    Effect.gen(function* () {
      const email = uniqueEmail('someone')
      const elsewhere = yield* invite(uniqueEmail('someone-else'))
      const unverified = uniqueEmail('unverified')
      const unverifiedInvite = yield* invite(unverified)
      const expired = yield* invite(email, { expired: true })

      const userId = yield* signIn({ email, name: 'Someone' })
      const unverifiedId = yield* signIn({ email: unverified, name: 'Unverified', emailVerified: false })

      const joined = [...(yield* memberships(userId)), ...(yield* memberships(unverifiedId))].map(
        membership => membership.workspaceId
      )

      expect(joined).not.toContain(elsewhere)
      expect(joined).not.toContain(unverifiedInvite)
      expect(joined).not.toContain(expired)
      expect(yield* memberships(userId)).toHaveLength(1)
    })
  )
})
