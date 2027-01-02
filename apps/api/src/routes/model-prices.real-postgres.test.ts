import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import {
  createId,
  MODEL_PRICE_CATALOGUE_VERSION,
  ModelPriceHistory,
  ModelPriceList,
  ModelPriceShow
} from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import type { JsonObject } from '@kitman/core/runtime-type'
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
import { ModelPriceRoutes } from './model-prices'
import { ModelProfileRoutes } from './model-profiles'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `mpr-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const workspaceA = `${prefix}-ws-a`

const teamOpen = `${prefix}-team-open`

const teamPrivate = `${prefix}-team-priv`

const ownerUser = `${prefix}-owner`

const memberUser = `${prefix}-member`

const outsiderUser = `${prefix}-outsider`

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
  // SAFETY: test double; ModelPriceRoutes checks requireWorkspaceMember and hiddenTeamIds.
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

contract('model-prices API real-postgres contract', () => {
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
      .group('/v1', app => app.use(ModelProfileRoutes).use(ModelPriceRoutes))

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

  const decodeList = Schema.decodeUnknownEffect(ModelPriceList)
  const decodeShow = Schema.decodeUnknownEffect(ModelPriceShow)
  const decodeHistory = Schema.decodeUnknownEffect(ModelPriceHistory)

  beforeAll(() =>
    runtime.runPromise(
      KitmanDb.use(db =>
        Effect.gen(function* () {
          const now = yield* currentDate

          yield* db.insert(organizations).values({ id: workspaceA, name: 'WS A', slug: workspaceA, createdAt: now })
          yield* db.insert(users).values([
            {
              id: ownerUser,
              name: 'Owner',
              email: `${ownerUser}@example.test`,
              emailVerified: true,
              createdAt: now,
              updatedAt: now
            },
            {
              id: memberUser,
              name: 'Member',
              email: `${memberUser}@example.test`,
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
            { id: teamOpen, name: 'Open', organizationId: workspaceA, visibility: 'workspace', createdAt: now },
            { id: teamPrivate, name: 'Priv', organizationId: workspaceA, visibility: 'private', createdAt: now }
          ])
        })
      )
    )
  )

  afterAll(() =>
    runtime
      .runPromise(KitmanDb.use(db => db.delete(organizations).where(eq(organizations.id, workspaceA))))
      .finally(() => runtime.dispose())
  )

  it.live('lists, shows, overrides (including 0, partial fields, aliases, encoded slashes), and tracks history', () =>
    Effect.gen(function* () {
      const ownerApp = makeApp(actorOf(ownerUser))

      const listRes = yield* req(ownerApp, 'GET', `/v1/workspaces/${workspaceA}/prices?harness=antigravity`)

      expect(listRes.status).toBe(200)
      const list = yield* decodeList(listRes.json)

      expect(list.catalogueVersion).toBe(MODEL_PRICE_CATALOGUE_VERSION)
      expect(list.items.every(item => item.harness === 'antigravity')).toBe(true)

      const showAliasRes = yield* req(
        ownerApp,
        'GET',
        `/v1/workspaces/${workspaceA}/prices/gemini-4-neon-high?harness=antigravity`
      )

      expect(showAliasRes.status).toBe(200)
      const shownAlias = yield* decodeShow(showAliasRes.json)

      expect(shownAlias.canonicalModel).toBe('gemini-4-neon')
      expect(shownAlias.effective.input?.layer).toBe('catalogue')

      // URL-encoded slash model id (Pi provider/model).
      const piRes = yield* req(
        ownerApp,
        'GET',
        `/v1/workspaces/${workspaceA}/prices/${encodeURIComponent('openai-codex/gpt-6.3-astra')}?harness=pi`
      )

      expect(piRes.status).toBe(200)
      expect((yield* decodeShow(piRes.json)).catalogue?.id).toBe('pi/openai-codex/gpt-6.3-astra')

      // Create profile and set Workspace Profile override (0 allowed).
      const profRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
        name: 'neon-prof',
        harness: 'antigravity',
        model: 'gemini-4-neon'
      })

      expect(profRes.status).toBe(200)

      const wsOverrideRes = yield* req(ownerApp, 'PUT', `/v1/workspaces/${workspaceA}/prices/gemini-4-neon`, {
        harness: 'antigravity',
        profile: 'neon-prof',
        input: 0,
        cache: 0.12
      })

      expect(wsOverrideRes.status).toBe(200)
      const wsOverride = yield* decodeShow(wsOverrideRes.json)

      expect(wsOverride.effective.input?.usdPerMillion).toBe(0)
      expect(wsOverride.effective.input?.layer).toBe('workspace_profile')
      expect(wsOverride.effective.output?.layer).toBe('catalogue')
      expect(wsOverride.effective.cache?.usdPerMillion).toBe(0.12)

      // Team model override sets only output.
      const teamOverrideRes = yield* req(ownerApp, 'PUT', `/v1/workspaces/${workspaceA}/prices/gemini-4-neon-high`, {
        teamId: teamOpen,
        harness: 'antigravity',
        output: 9.0
      })

      expect(teamOverrideRes.status).toBe(200)

      const combinedRes = yield* req(
        ownerApp,
        'GET',
        `/v1/workspaces/${workspaceA}/prices/gemini-4-neon?teamId=${teamOpen}&harness=antigravity&profile=neon-prof`
      )

      expect(combinedRes.status).toBe(200)
      const combined = yield* decodeShow(combinedRes.json)

      expect(combined.effective.input?.usdPerMillion).toBe(0)
      expect(combined.effective.input?.layer).toBe('workspace_profile')
      expect(combined.effective.output?.usdPerMillion).toBe(9.0)
      expect(combined.effective.output?.layer).toBe('team_model')
      expect(combined.effective.cache?.usdPerMillion).toBe(0.12)
      expect(combined.effective.cache?.layer).toBe('workspace_profile')

      const historyRes = yield* req(
        ownerApp,
        'GET',
        `/v1/workspaces/${workspaceA}/prices/gemini-4-neon/history?teamId=${teamOpen}&harness=antigravity`
      )

      expect(historyRes.status).toBe(200)
      const history = yield* decodeHistory(historyRes.json)

      expect(history.items).toHaveLength(1)
      expect(history.items[0]?.prices.output).toBe(9.0)
      expect(history.items[0]?.revision).toBe(1)
    })
  )

  it.live('enforces owner/admin write auth, private Team hiding, and cross-workspace isolation', () =>
    Effect.gen(function* () {
      const ownerApp = makeApp(actorOf(ownerUser))
      const memberApp = makeApp(actorOf(memberUser))
      const outsiderApp = makeApp(actorOf(outsiderUser))

      // Member can read Workspace prices, cannot write Workspace overrides.
      expect((yield* req(memberApp, 'GET', `/v1/workspaces/${workspaceA}/prices`)).status).toBe(200)
      expect(
        (yield* req(memberApp, 'PUT', `/v1/workspaces/${workspaceA}/prices/gemini-4-neon`, {
          input: 1
        })).status
      ).toBe(403)

      // Member can write open Team override, cannot access private Team override.
      expect(
        (yield* req(memberApp, 'PUT', `/v1/workspaces/${workspaceA}/prices/gemini-4-neon`, {
          teamId: teamOpen,
          input: 1
        })).status
      ).toBe(200)
      expect(
        (yield* req(ownerApp, 'PUT', `/v1/workspaces/${workspaceA}/prices/gemini-4-neon`, {
          teamId: teamPrivate,
          input: 0
        })).status
      ).toBe(200)
      expect(
        (yield* req(memberApp, 'GET', `/v1/workspaces/${workspaceA}/prices/gemini-4-neon?teamId=${teamPrivate}`)).status
      ).toBe(404)
      expect(
        (yield* req(
          memberApp,
          'GET',
          `/v1/workspaces/${workspaceA}/prices/gemini-4-neon/history?teamId=${teamPrivate}`
        )).status
      ).toBe(404)

      // Outsider denied.
      expect((yield* req(outsiderApp, 'GET', `/v1/workspaces/${workspaceA}/prices`)).status).toBe(403)

      // Negative price refused.
      expect(
        (yield* req(ownerApp, 'PUT', `/v1/workspaces/${workspaceA}/prices/gemini-4-neon`, {
          input: -1
        })).status
      ).toBe(400)

      // Malformed percent-encoding in :model returns 400 (never URIError / 500).
      expect((yield* req(ownerApp, 'GET', `/v1/workspaces/${workspaceA}/prices/%E0%A4%A`)).status).toBe(400)
      expect((yield* req(ownerApp, 'PUT', `/v1/workspaces/${workspaceA}/prices/%ZZ`, { input: 1 })).status).toBe(400)
      expect((yield* req(ownerApp, 'GET', `/v1/workspaces/${workspaceA}/prices/%E0%A4%A/history`)).status).toBe(400)
    })
  )
})
