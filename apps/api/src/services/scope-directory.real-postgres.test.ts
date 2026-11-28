import { currentDate, wallClockMillis } from '@kitman/core/time'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { createId } from '@kitman/core'
import { members, organizations, teams, teamMembers, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { afterAll, describe, expect, it } from '@effect/vitest'
import { AppConfig } from '../infra/config'
import { Db, DbLive } from '../infra/db'
import { ScopeDirectoryService, ScopeDirectoryServiceLive } from './scope-directory.service'

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const suffix = `${wallClockMillis().toString(36)}-${createId().slice(0, 8)}`

const workspaceA = `sd-wa-${suffix}`

const workspaceB = `sd-wb-${suffix}`

const userA = `sd-ua-${suffix}`

const userB = `sd-ub-${suffix}`

const teamA = `sd-ta-${suffix}`

const teamB = `sd-tb-${suffix}`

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

const service = ScopeDirectoryServiceLive.pipe(Layer.provide(Layer.merge(database, config)))

const runtime = ManagedRuntime.make(Layer.merge(database, service))

contract('ScopeDirectoryService real PostgreSQL authorization', () => {
  it.effect("lists every Team in the Workspace whatever the member's teams, and refuses a non-member", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* Db
            yield* db.insert(users).values([
              { id: userA, name: 'Actor A', email: `${userA}@example.test` },
              { id: userB, name: 'Actor B', email: `${userB}@example.test` }
            ])
            yield* db.insert(organizations).values([
              {
                id: workspaceA,
                name: 'Workspace A',
                slug: workspaceA,
                createdAt: yield* currentDate
              },
              {
                id: workspaceB,
                name: 'Workspace B',
                slug: workspaceB,
                createdAt: yield* currentDate
              }
            ])
            yield* db.insert(members).values([
              {
                id: `sd-ma-${suffix}`,
                organizationId: workspaceA,
                userId: userA,
                role: 'member',
                createdAt: yield* currentDate
              },
              {
                id: `sd-mb-${suffix}`,
                organizationId: workspaceA,
                userId: userB,
                role: 'member',
                createdAt: yield* currentDate
              }
            ])
            yield* db.insert(teams).values([
              {
                id: teamA,
                organizationId: workspaceA,
                name: 'Team A',
                createdAt: yield* currentDate,
                updatedAt: yield* currentDate
              },
              {
                id: teamB,
                organizationId: workspaceA,
                name: 'Team B',
                createdAt: yield* currentDate,
                updatedAt: yield* currentDate
              }
            ])
            yield* db.insert(teamMembers).values([
              {
                id: `sd-tma-${suffix}`,
                teamId: teamA,
                userId: userA,
                createdAt: yield* currentDate
              },
              {
                id: `sd-tmb-${suffix}`,
                teamId: teamB,
                userId: userB,
                createdAt: yield* currentDate
              }
            ])
          })
        )
      )

      const directory = yield* Effect.promise(() => runtime.runPromise(ScopeDirectoryService))

      const actorA = {
        actorType: 'human',
        actorId: userA,
        userId: userA,
        credentialType: 'human_session'
      } as const

      const actorB = {
        actorType: 'human',
        actorId: userB,
        userId: userB,
        credentialType: 'human_session'
      } as const

      const [pageA, pageB] = yield* Effect.promise(() =>
        Promise.all([
          runtime.runPromise(directory.listTeams(actorA, workspaceA, { includeIds: [teamB] })),
          runtime.runPromise(directory.listTeams(actorB, workspaceA, { includeIds: [teamA] }))
        ])
      )

      const both = [teamA, teamB].toSorted()
      expect([...pageA.items, ...pageA.included].map(item => item.id).toSorted()).toEqual(both)
      expect([...pageB.items, ...pageB.included].map(item => item.id).toSorted()).toEqual(both)

      yield* Effect.promise(() =>
        expect(runtime.runPromise(directory.listTeams(actorA, workspaceB))).rejects.toThrow(
          'Workspace membership required'
        )
      )
    })
  )

  it.effect('rejects role-drifted team cursors after membership role changes', () =>
    Effect.gen(function* () {
      const actorA = {
        actorType: 'human',
        actorId: userA,
        userId: userA,
        credentialType: 'human_session'
      } as const

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* Db
            yield* db
              .update(members)
              .set({ role: 'admin' })
              .where(and(eq(members.organizationId, workspaceA), eq(members.userId, userA)))
          })
        )
      )

      const directory = yield* Effect.promise(() => runtime.runPromise(ScopeDirectoryService))

      const firstPage = yield* Effect.promise(() =>
        runtime.runPromise(directory.listTeams(actorA, workspaceA, { limit: 1 }))
      )

      const cursor = firstPage.pageInfo.hasNextPage ? firstPage.pageInfo.endCursor : undefined
      expect(cursor).toBeDefined()

      if (cursor === undefined) throw new Error('Expected a team continuation cursor')

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* Db
            yield* db
              .update(members)
              .set({ role: 'member' })
              .where(and(eq(members.organizationId, workspaceA), eq(members.userId, userA)))
          })
        )
      )

      yield* Effect.promise(() =>
        expect(runtime.runPromise(directory.listTeams(actorA, workspaceA, { limit: 1, cursor }))).rejects.toThrow(
          'Invalid scope directory cursor role'
        )
      )
    })
  )

  it.effect('rejects team cursors after membership record replacement for the same user', () =>
    Effect.gen(function* () {
      const actorA = {
        actorType: 'human',
        actorId: userA,
        userId: userA,
        credentialType: 'human_session'
      } as const

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* Db
            yield* db
              .update(members)
              .set({ role: 'admin' })
              .where(and(eq(members.organizationId, workspaceA), eq(members.userId, userA)))
          })
        )
      )

      const directory = yield* Effect.promise(() => runtime.runPromise(ScopeDirectoryService))

      const firstPage = yield* Effect.promise(() =>
        runtime.runPromise(directory.listTeams(actorA, workspaceA, { limit: 1 }))
      )

      const cursor = firstPage.pageInfo.hasNextPage ? firstPage.pageInfo.endCursor : undefined
      expect(cursor).toBeDefined()

      if (cursor === undefined) throw new Error('Expected a team continuation cursor')

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* Db
            yield* db.delete(members).where(and(eq(members.organizationId, workspaceA), eq(members.userId, userA)))
            yield* db.insert(members).values({
              id: `sd-repl-${suffix}`,
              organizationId: workspaceA,
              userId: userA,
              role: 'admin',
              createdAt: yield* currentDate
            })
          })
        )
      )

      yield* Effect.promise(() =>
        expect(runtime.runPromise(directory.listTeams(actorA, workspaceA, { limit: 1, cursor }))).rejects.toThrow(
          'Invalid scope directory cursor role'
        )
      )
    })
  )

  afterAll(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        if (postgresUrl !== undefined) {
          yield* Effect.promise(() =>
            runtime.runPromise(
              Effect.gen(function* () {
                const db = yield* Db
                yield* db.delete(teams).where(eq(teams.organizationId, workspaceA))
                yield* db.delete(teamMembers).where(eq(teamMembers.userId, userA))
                yield* db.delete(teamMembers).where(eq(teamMembers.userId, userB))
                yield* db.delete(teams).where(eq(teams.organizationId, workspaceA))
                yield* db.delete(teams).where(eq(teams.organizationId, workspaceB))
                yield* db.delete(members).where(eq(members.userId, userA))
                yield* db.delete(members).where(eq(members.userId, userB))
                yield* db.delete(organizations).where(eq(organizations.id, workspaceA))
                yield* db.delete(organizations).where(eq(organizations.id, workspaceB))
                yield* db.delete(users).where(eq(users.id, userA))
                yield* db.delete(users).where(eq(users.id, userB))
              })
            )
          )
        }

        yield* Effect.promise(() => runtime.dispose())
      })
    )
  )
})
