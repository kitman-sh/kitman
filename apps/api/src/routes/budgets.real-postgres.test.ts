import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { Budget, BudgetDeleted, BudgetHistory, BudgetList, createId } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import { type ActorContext } from '../auth/actor-context'
import { errorStatus, validationMessage, validationStatus } from '../error-status'
import { ForbiddenError, NotFoundError } from '../http-error'
import { Db, DbLive } from '../infra/db'
import { TeamService } from '../services/team-context.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { BudgetRoutes } from './budgets'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `bgtapi-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const workspaceA = `${prefix}-ws-a`

const teamOpen = `${prefix}-team-open`

const teamPrivate = `${prefix}-team-priv`

const ownerUser = `${prefix}-owner`

const memberUser = `${prefix}-member`

const actorOf = (userId: string): ActorContext => ({ actorType: 'human', actorId: userId, userId })

const dbLayer = DbLive.pipe(
  Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
)

const kitmanDbLayer = Layer.effect(
  KitmanDb,
  Effect.map(Db, db => db)
).pipe(Layer.provideMerge(dbLayer))

const accessLayer = Layer.succeed(
  WorkspaceAccessService,
  // SAFETY: test double; BudgetRoutes checks requireWorkspaceMember and hiddenTeamIds.
  {
    requireWorkspaceMember: (actor: ActorContext, workspaceId: string) => {
      if (workspaceId !== workspaceA) return Effect.fail(new ForbiddenError('Workspace access denied'))
      const userId = actor.actorType === 'human' ? actor.userId : ''

      if (userId !== ownerUser && userId !== memberUser)
        return Effect.fail(new ForbiddenError('Workspace access denied'))

      const role = userId === ownerUser ? ('owner' as const) : ('member' as const)

      return Effect.succeed({
        workspaceRole: role,
        hiddenTeamIds: role === 'owner' ? new Set<string>() : new Set<string>([teamPrivate])
      })
    }
  } as never
)

const teamLayer = Layer.succeed(
  TeamService,
  // SAFETY: test double; returns seeded Teams for this Workspace.
  {
    get: (teamId: string, workspaceId: string) => {
      if (workspaceId !== workspaceA) return Effect.fail(new NotFoundError('Team not found'))

      if (teamId === teamOpen) return Effect.succeed({ id: teamOpen, workspaceId: workspaceA })

      if (teamId === teamPrivate) return Effect.succeed({ id: teamPrivate, workspaceId: workspaceA })

      return Effect.fail(new NotFoundError('Team not found'))
    }
  } as never
)

const appLayer = Layer.mergeAll(kitmanDbLayer, accessLayer, teamLayer)

contract('budgets API real-postgres contract', () => {
  const runtime = ManagedRuntime.make(appLayer)

  const makeApp = (actor: ActorContext) =>
    new Elysia()
      .onError(({ error, set }) => {
        if (error instanceof Error && 'code' in error && error.code === 'VALIDATION') {
          set.status = validationStatus(error)

          return { error: { code: 'validation_failed', message: validationMessage(error) } }
        }

        set.status = errorStatus(error)

        return {
          error: {
            code: error instanceof Error && 'code' in error ? String(error.code) : 'internal',
            message: error instanceof Error ? error.message : 'Internal error'
          }
        }
      })
      .derive(() => ({
        actor,
        run: <A, E>(effect: Effect.Effect<A, E, KitmanDb | TeamService | WorkspaceAccessService>) =>
          runtime.runPromise(effect)
      }))
      .use(BudgetRoutes)

  const req = (app: ReturnType<typeof makeApp>, method: string, path: string, body?: JsonObject) =>
    Effect.promise(() =>
      app
        .handle(
          new Request(`http://localhost${path}`, {
            method,
            ...(body === undefined
              ? undefined
              : { headers: { 'content-type': 'application/json' }, body: encodeUnknownJsonStringSync(body) })
          })
        )
        .then(response => response.json().then(json => ({ status: response.status, json })))
    )

  const decodeBudget = Schema.decodeUnknownEffect(Budget)
  const decodeList = Schema.decodeUnknownEffect(BudgetList)
  const decodeDeleted = Schema.decodeUnknownEffect(BudgetDeleted)
  const decodeHistory = Schema.decodeUnknownEffect(BudgetHistory)

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const now = yield* currentDate

        yield* db.insert(organizations).values({ id: workspaceA, name: 'WS A', slug: workspaceA, createdAt: now })
        yield* db.insert(users).values([
          {
            id: ownerUser,
            name: 'Owner',
            email: `${ownerUser}@example.com`,
            emailVerified: true,
            createdAt: now,
            updatedAt: now
          },
          {
            id: memberUser,
            name: 'Member',
            email: `${memberUser}@example.com`,
            emailVerified: true,
            createdAt: now,
            updatedAt: now
          }
        ])
        yield* db.insert(members).values([
          { id: `${prefix}-m1`, organizationId: workspaceA, userId: ownerUser, role: 'owner', createdAt: now },
          { id: `${prefix}-m2`, organizationId: workspaceA, userId: memberUser, role: 'member', createdAt: now }
        ])
        yield* db.insert(teams).values([
          { id: teamOpen, name: 'open', organizationId: workspaceA, visibility: 'workspace', createdAt: now },
          { id: teamPrivate, name: 'private', organizationId: workspaceA, visibility: 'private', createdAt: now }
        ])
      })
    )
  )

  afterAll(() =>
    runtime
      .runPromise(KitmanDb.use(db => db.delete(organizations).where(eq(organizations.id, workspaceA))))
      .then(() => runtime.dispose())
  )

  it.effect('enforces Workspace admin writes, Team content writes, private Team 404, and positive amountUsd', () =>
    Effect.gen(function* () {
      const ownerApp = makeApp(actorOf(ownerUser))
      const memberApp = makeApp(actorOf(memberUser))

      // Reject amountUsd <= 0
      const badRes = yield* req(ownerApp, 'PUT', `/workspaces/${workspaceA}/budgets/daily`, {
        amountUsd: 0,
        period: 'day'
      })

      expect(badRes.status).toBeGreaterThanOrEqual(400)
      expect(badRes.status).toBeLessThan(500)

      // Member cannot write Workspace budget
      const memberWsWrite = yield* req(memberApp, 'PUT', `/workspaces/${workspaceA}/budgets/daily`, {
        amountUsd: 10,
        period: 'day'
      })

      expect(memberWsWrite.status).toBe(403)

      // Owner sets Workspace budget
      const setRes = yield* req(ownerApp, 'PUT', `/workspaces/${workspaceA}/budgets/daily`, {
        amountUsd: 25,
        period: 'day',
        match: { loop: 'build' }
      })

      expect(setRes.status).toBe(200)
      const created = yield* decodeBudget(setRes.json)

      expect(created.name).toBe('daily')
      expect(created.amountUsd).toBe(25)
      expect(created.revision).toBe(1)

      // Member can read Workspace budget
      const listRes = yield* req(memberApp, 'GET', `/workspaces/${workspaceA}/budgets`)

      expect(listRes.status).toBe(200)
      const list = yield* decodeList(listRes.json)

      expect(list.items.map(item => item.name)).toEqual(['daily'])

      // Member can write Open Team budget shadowing Workspace budget
      const teamSetRes = yield* req(memberApp, 'PUT', `/workspaces/${workspaceA}/budgets/daily`, {
        teamId: teamOpen,
        amountUsd: 5,
        period: 'day'
      })

      expect(teamSetRes.status).toBe(200)

      // Private Team is hidden (404) from non-member on read/write
      expect((yield* req(memberApp, 'GET', `/workspaces/${workspaceA}/budgets?teamId=${teamPrivate}`)).status).toBe(404)
      expect(
        (yield* req(memberApp, 'PUT', `/workspaces/${workspaceA}/budgets/secret`, {
          teamId: teamPrivate,
          amountUsd: 10,
          period: 'day'
        })).status
      ).toBe(404)

      // History and delete work for owner
      const delRes = yield* req(ownerApp, 'DELETE', `/workspaces/${workspaceA}/budgets/daily`)

      expect(delRes.status).toBe(200)
      expect((yield* decodeDeleted(delRes.json)).deleted).toBe(true)

      const histRes = yield* req(ownerApp, 'GET', `/workspaces/${workspaceA}/budgets/daily/history`)

      expect(histRes.status).toBe(200)
      const hist = yield* decodeHistory(histRes.json)

      expect(hist.deleted).toBe(true)
      expect(hist.items.map(item => item.action)).toEqual(['created', 'deleted'])
    })
  )
})
