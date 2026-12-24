import { createId } from '@kitman/core'
import {
  agentHosts,
  agents,
  missionMembers,
  missions,
  organizations,
  runners,
  runnerWorkspaceAttachments,
  users,
  visionMembers,
  visions
} from '@kitman/db'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { afterAll, describe, expect, it } from '@effect/vitest'
import { eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { createAuth, createBetterAuthDb } from './auth'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const db = createBetterAuthDb(testPostgresUrl ?? 'postgres://unused')

const departures: { readonly userId: string; readonly organizationId: string }[] = []

const auth = createAuth({
  db,
  secret: testBetterAuthSecret,
  baseURL: 'http://localhost:3000',
  departure: {
    current: member => {
      departures.push(member)

      return Promise.resolve()
    }
  }
})

const emails: string[] = []

const workspaceIds: string[] = []

afterAll(() =>
  emails.length === 0
    ? Promise.resolve()
    : db
        .delete(organizations)
        .where(inArray(organizations.id, workspaceIds))
        .then(() => db.delete(users).where(inArray(users.email, emails)))
)

const signUp = (name: string) =>
  Effect.gen(function* () {
    const email = `profile-${createId()}@example.com`

    emails.push(email)

    const signedUp = yield* Effect.promise(() =>
      auth.api.signUpEmail({ body: { email, password: 'correct-horse-battery', name }, returnHeaders: true })
    )

    const cookie = signedUp.headers
      .getSetCookie()
      .map(value => value.split(';')[0])
      .join('; ')

    return { email, cookie, userId: signedUp.response.user.id }
  })

const updateUser = (cookie: string, body: Record<string, string | null>) =>
  Effect.promise(() =>
    auth.api
      .updateUser({ body, headers: new Headers({ cookie }) })
      .then(() => 'saved' as const)
      .catch((error: { readonly statusCode?: number }) => error.statusCode)
  )

const storedProfile = (email: string) =>
  Effect.promise(() =>
    db
      .select({ name: users.name, image: users.image, timezone: users.timezone })
      .from(users)
      .where(eq(users.email, email))
      .then(([stored]) => stored)
  )

contract('Editing a profile', () => {
  it.effect('stores a time zone, an avatar and a display name, and refuses a time zone that does not exist', () =>
    Effect.gen(function* () {
      const { email, cookie } = yield* signUp('Ada')

      const saved = yield* updateUser(cookie, {
        name: 'Ada Lovelace',
        image: 'https://example.test/ada.png',
        timezone: 'Europe/London'
      })

      const refused = yield* updateUser(cookie, { timezone: 'Mars/Olympus_Mons' })

      expect(saved).toBe('saved')
      expect(refused).toBe(400)
      expect(yield* storedProfile(email)).toEqual({
        name: 'Ada Lovelace',
        image: 'https://example.test/ada.png',
        timezone: 'Europe/London'
      })
    })
  )

  it.effect('clears the avatar, and refuses an avatar that is not an image address or a name over 240 characters', () =>
    Effect.gen(function* () {
      const { email, cookie } = yield* signUp('Grace')

      yield* updateUser(cookie, { image: 'https://example.test/grace.png' })

      const cleared = yield* updateUser(cookie, { image: null })
      const scriptImage = yield* updateUser(cookie, { image: 'javascript:alert(1)' })
      const longName = yield* updateUser(cookie, { name: 'G'.repeat(241) })
      const emptyName = yield* updateUser(cookie, { name: '' })

      expect([cleared, scriptImage, longName, emptyName]).toEqual(['saved', 400, 400, 400])
      expect(yield* storedProfile(email)).toEqual({ name: 'Grace', image: null, timezone: null })
    })
  )

  it.effect('refuses a sign-up whose name or avatar GET /v1/me could not read back', () =>
    Effect.gen(function* () {
      const signUpWith = (body: { name: string; image?: string }) => {
        const email = `profile-${createId()}@example.com`

        emails.push(email)

        return Effect.promise(() =>
          auth.api
            .signUpEmail({ body: { email, password: 'correct-horse-battery', ...body } })
            .then(() => 'signed up' as const)
            .catch((error: { readonly statusCode?: number }) => error.statusCode)
        )
      }

      const longName = yield* signUpWith({ name: 'G'.repeat(241) })
      const longImage = yield* signUpWith({ name: 'Grace', image: `https://example.test/${'g'.repeat(2048)}` })

      expect([longName, longImage]).toEqual([400, 400])
    })
  )
})

contract('Leaving a Workspace', () => {
  it.effect("removes the person's Project and Vision memberships in it, and only in it, also on a retry", () =>
    Effect.gen(function* () {
      const owner = yield* signUp('Owner')
      const leaver = yield* signUp('Leaver')

      const created = yield* Effect.promise(() =>
        auth.api.createOrganization({
          body: { name: 'Left', slug: `left-${createId().toLowerCase()}` },
          headers: new Headers({ cookie: owner.cookie })
        })
      )

      const other = yield* Effect.promise(() =>
        auth.api.createOrganization({
          body: { name: 'Kept', slug: `kept-${createId().toLowerCase()}` },
          headers: new Headers({ cookie: owner.cookie })
        })
      )

      if (!created || !other) throw new Error('Workspaces were not created')

      workspaceIds.push(created.id, other.id)

      for (const organizationId of [created.id, other.id])
        yield* Effect.promise(() =>
          auth.api.addMember({ body: { userId: leaver.userId, organizationId, role: 'member' } })
        )

      const [leftProject, keptProject, leftVision] = [createId(), createId(), createId()]

      yield* Effect.promise(() =>
        db.insert(missions).values([
          { id: leftProject, workspaceId: created.id, name: 'Private', status: 'active', visibility: 'private' },
          { id: keptProject, workspaceId: other.id, name: 'Private', status: 'active', visibility: 'private' }
        ])
      )
      yield* Effect.promise(() =>
        db.insert(visions).values({
          id: leftVision,
          workspaceId: created.id,
          name: 'Private',
          status: 'active',
          visibility: 'private'
        })
      )
      yield* Effect.promise(() =>
        db.insert(missionMembers).values([
          { missionId: leftProject, userId: leaver.userId },
          { missionId: keptProject, userId: leaver.userId },
          { missionId: leftProject, userId: owner.userId }
        ])
      )
      yield* Effect.promise(() => db.insert(visionMembers).values({ visionId: leftVision, userId: leaver.userId }))

      const at = toDate(wallClockMillis())
      const [hostId, agentId, runnerId] = [createId(), createId(), createId()]
      yield* Effect.promise(() => db.insert(agentHosts).values({ id: hostId, createdAt: at, updatedAt: at }))
      yield* Effect.promise(() =>
        db.insert(agents).values({
          id: agentId,
          name: 'runner',
          hostId,
          mode: 'autonomous',
          publicKey: '{}',
          createdAt: at,
          updatedAt: at
        })
      )
      yield* Effect.promise(() =>
        db.insert(runners).values({
          id: runnerId,
          workspaceId: other.id,
          agentIdentityId: agentId,
          scopeKind: 'personal',
          ownerUserId: leaver.userId,
          teamAccessMode: 'all',
          name: 'laptop',
          capabilitiesJson: {
            harnesses: [],
            configWriters: [],
            sandboxBackends: [],
            deliveryTools: [],
            bun: { available: true },
            secretProviderTypes: []
          }
        })
      )
      yield* Effect.promise(() => db.insert(runnerWorkspaceAttachments).values({ runnerId, workspaceId: created.id }))

      yield* Effect.promise(() =>
        auth.api.leaveOrganization({
          body: { organizationId: created.id },
          headers: new Headers({ cookie: leaver.cookie })
        })
      )

      const projectRows = yield* Effect.promise(() =>
        db
          .select({ projectId: missionMembers.missionId, userId: missionMembers.userId })
          .from(missionMembers)
          .where(inArray(missionMembers.missionId, [leftProject, keptProject]))
      )

      const visionRows = yield* Effect.promise(() =>
        db.select().from(visionMembers).where(eq(visionMembers.visionId, leftVision))
      )

      expect(projectRows).toEqual(
        expect.arrayContaining([
          { projectId: keptProject, userId: leaver.userId },
          { projectId: leftProject, userId: owner.userId }
        ])
      )
      expect(projectRows).toHaveLength(2)
      expect(visionRows).toEqual([])

      const [left] = yield* Effect.promise(() =>
        db
          .select({ runnerReachChangedAt: organizations.runnerReachChangedAt })
          .from(organizations)
          .where(eq(organizations.id, created.id))
      )

      expect(left?.runnerReachChangedAt).toBeInstanceOf(Date)
      yield* Effect.promise(() => db.delete(agents).where(eq(agents.id, agentId)))

      // As if the cleanup had failed after the member was removed: the retry finishes it.
      yield* Effect.promise(() => db.insert(missionMembers).values({ missionId: leftProject, userId: leaver.userId }))

      const retried = yield* Effect.promise(() =>
        auth.api
          .leaveOrganization({ body: { organizationId: created.id }, headers: new Headers({ cookie: leaver.cookie }) })
          .then(() => 'left' as const)
          .catch((error: { readonly statusCode?: number }) => error.statusCode)
      )

      const afterRetry = yield* Effect.promise(() =>
        db.select().from(missionMembers).where(eq(missionMembers.userId, leaver.userId))
      )

      expect(retried).toBe(400)
      expect(afterRetry.map(row => row.missionId)).toEqual([keptProject])
      expect(departures.filter(departure => departure.userId === leaver.userId)).toEqual([
        { userId: leaver.userId, organizationId: created.id },
        { userId: leaver.userId, organizationId: created.id }
      ])
    })
  )
})
