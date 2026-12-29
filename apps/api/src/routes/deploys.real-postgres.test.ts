import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  deploys,
  members,
  organizations,
  repoBindings,
  runners,
  teamMembers,
  teams
} from '@kitman/db'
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

const id = `deploy-routes-${createId()}`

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

/** An open repository and one of a private Team, each with a Deploy to production; only `insider` is in that Team. */
const seeded = Effect.runSync(
  Effect.cached(
    Effect.gen(function* () {
      const insider = yield* signUp('insider')
      const member = yield* signUp('member')
      const stranger = yield* signUp('stranger')
      const admin = yield* signUp('admin')
      const now = toDate(wallClockMillis())

      yield* inApp(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db.insert(organizations).values({ id, name: id, slug: id, createdAt: now })
          yield* db.insert(members).values(
            [insider, member, admin].map(person => ({
              id: createId(),
              organizationId: id,
              userId: person.userId,
              role: person === admin ? 'admin' : 'member',
              createdAt: now
            }))
          )
          yield* db.insert(teams).values({
            id: `${id}-private`,
            organizationId: id,
            name: 'Private',
            visibility: 'private',
            createdAt: now,
            updatedAt: now
          })
          yield* db
            .insert(teamMembers)
            .values({ id: createId(), teamId: `${id}-private`, userId: insider.userId, createdAt: now })

          yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: now, updatedAt: now })
          yield* db.insert(agents).values({
            id: `${id}-agent`,
            name: 'runner',
            hostId: `${id}-host`,
            mode: 'autonomous',
            publicKey: '{}',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(runners).values({
            id: `${id}-runner`,
            workspaceId: id,
            agentIdentityId: `${id}-agent`,
            scopeKind: 'workspace',
            teamAccessMode: 'all',
            name: 'fleet-eu',
            role: 'deploy',
            status: 'active',
            capabilitiesJson: {
              harnesses: [],
              configWriters: [],
              sandboxBackends: [],
              deliveryTools: [],
              bun: { available: true },
              secretProviderTypes: [],
              resourceLimits: {}
            },
            createdAt: now,
            updatedAt: now
          })

          for (const [name, teamId] of [
            ['open', null],
            ['private', `${id}-private`]
          ] as const) {
            yield* db.insert(repoBindings).values({
              id: `${id}-${name}-repo`,
              workspaceId: id,
              teamId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: 'acme',
              name,
              defaultTargetBranch: 'main',
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(deploys).values({
              id: `${id}-${name}-deploy`,
              workspaceId: id,
              teamId,
              repoBindingId: `${id}-${name}-repo`,
              target: 'production',
              tag: 'v1.0.0',
              status: 'deployed',
              source: 'event',
              eventId: `${id}-${name}`,
              sourceKey: `event:${id}-${name}`,
              deployedAt: now
            })
          }
        })
      )

      return { insider, member, stranger, admin }
    })
  )
)

const call = (cookie: string, method: 'GET' | 'PUT', path: string, body?: JsonValue) =>
  Effect.gen(function* () {
    const handled = yield* app

    const response = yield* Effect.promise(() =>
      handled.handle(
        new Request(new URL(`/v1/workspaces/${id}/${path}`, apiUrl), {
          method,
          headers: { 'content-type': 'application/json', origin: apiUrl, cookie },
          ...(body === undefined ? undefined : { body: encodeJsonStringSync(body) })
        })
      )
    )

    return { status: response.status, text: yield* Effect.promise(() => response.text()) }
  })

const targetsOf = (name: string) => `repo-bindings/${id}-${name}-repo/deploy-targets`

contract('Deploy routes', () => {
  beforeAll(() => Effect.runPromise(Effect.all([app, seeded], { discard: true })))
  afterAll(() => runtime.dispose())

  it.live('lists the Deploys of the repositories the reader may see', () =>
    Effect.gen(function* () {
      const { insider, member, stranger } = yield* seeded

      const listed = (cookie: string, query = '') =>
        call(cookie, 'GET', `deploys${query}`).pipe(Effect.map(read => decodeJsonStringSync(read.text)))

      const open = { id: `${id}-open-deploy`, repository: 'acme/open', target: 'production', tag: 'v1.0.0' }

      expect(yield* listed(member.cookie)).toMatchObject({ items: [open] })
      expect(yield* listed(insider.cookie)).toMatchObject({ items: [{ repository: 'acme/private' }, open] })
      expect(yield* listed(member.cookie, `?repoBindingId=${id}-open-repo&target=production&limit=1`)).toMatchObject({
        items: [open]
      })
      expect(yield* listed(member.cookie, `?repoBindingId=${id}-private-repo`)).toEqual({ items: [] })
      expect(yield* listed(member.cookie, '?target=staging')).toEqual({ items: [] })
      expect((yield* call(stranger.cookie, 'GET', 'deploys')).status).toBe(403)
    })
  )

  it.live("sets and reads a repository's ordered Deploy Targets, only for one the reader may see", () =>
    Effect.gen(function* () {
      const { insider, member, admin, stranger } = yield* seeded
      const targets = { targets: ['staging', 'production'] }
      const saved = yield* call(admin.cookie, 'PUT', targetsOf('open'), targets)

      expect((yield* call(member.cookie, 'PUT', targetsOf('open'), targets)).status).toBe(403)
      expect(saved.status).toBe(200)

      const read = yield* call(member.cookie, 'GET', targetsOf('open'))

      expect(decodeJsonStringSync(read.text)).toEqual(decodeJsonStringSync(saved.text))
      expect(decodeJsonStringSync(read.text)).toMatchObject({
        repository: 'acme/open',
        order: ['staging', 'production'],
        targets: [
          { target: 'staging', listed: true },
          { target: 'production', listed: true, running: { tag: 'v1.0.0' } }
        ]
      })
      expect((yield* call(admin.cookie, 'PUT', targetsOf('open'), { targets: ['two words'] })).status).toBe(400)

      expect((yield* call(member.cookie, 'GET', targetsOf('private'))).status).toBe(404)
      expect((yield* call(admin.cookie, 'PUT', targetsOf('private'), targets)).status).toBe(404)
      expect((yield* call(stranger.cookie, 'PUT', targetsOf('open'), targets)).status).toBe(403)
      expect((yield* call(insider.cookie, 'GET', targetsOf('private'))).status).toBe(200)
    })
  )

  it.live("names a Deploy Target's Runners for a Workspace owner or admin only", () =>
    Effect.gen(function* () {
      const { member, stranger, admin } = yield* seeded
      const path = `repo-bindings/${id}-open-repo/deploy-target-runners`
      const named = { target: 'fleet', runners: [`${id}-runner`] }

      const fleetOf = (text: string) =>
        // SAFETY: the route answers with DeployTargets.
        (decodeJsonStringSync(text) as { targets: { target: string }[] }).targets.filter(
          target => target.target === 'fleet'
        )

      expect((yield* call(member.cookie, 'PUT', path, named)).status).toBe(403)
      expect((yield* call(stranger.cookie, 'PUT', path, named)).status).toBe(403)
      expect((yield* call(admin.cookie, 'PUT', path, { target: 'fleet', runners: ['another-runner'] })).status).toBe(
        400
      )

      const saved = yield* call(admin.cookie, 'PUT', path, named)

      expect(saved.status).toBe(200)
      expect(fleetOf(saved.text)).toEqual([
        {
          target: 'fleet',
          listed: false,
          runners: [{ id: `${id}-runner`, name: 'fleet-eu', role: 'deploy' }],
          consent: { repository: 'gitlab.com/acme/open', variables: [] }
        }
      ])
      expect(fleetOf((yield* call(member.cookie, 'GET', targetsOf('open'))).text)).toEqual(fleetOf(saved.text))

      expect(fleetOf((yield* call(admin.cookie, 'PUT', path, { target: 'fleet', runners: [] })).text)).toEqual([])
    })
  )

  it.live("shows a repository's Deploy Targets view, only for one the reader may see", () =>
    Effect.gen(function* () {
      const { insider, member, stranger } = yield* seeded
      const viewOf = (name: string) => `${targetsOf(name)}/view`
      const read = yield* call(member.cookie, 'GET', viewOf('open'))

      expect(read.status).toBe(200)
      expect(decodeJsonStringSync(read.text)).toMatchObject({
        repository: 'acme/open',
        targets: expect.arrayContaining([
          expect.objectContaining({
            target: 'production',
            running: expect.objectContaining({ tag: 'v1.0.0' }),
            waiting: [],
            waitingTruncated: false,
            history: [expect.objectContaining({ id: `${id}-open-deploy`, status: 'deployed' })],
            historyTruncated: false
          })
        ])
      })
      expect((yield* call(member.cookie, 'GET', viewOf('private'))).status).toBe(404)
      expect((yield* call(stranger.cookie, 'GET', viewOf('open'))).status).toBe(403)
      expect((yield* call(insider.cookie, 'GET', viewOf('private'))).status).toBe(200)
    })
  )
})
