import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { agentCapabilityGrants, agentHosts, agents, members, organizations } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { createAgentAuthBearerToken } from '@kitman/mcp/agent-auth'
import { and, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { importJWK, SignJWT } from 'jose'
import { tmpdir } from 'node:os'
import { createApp } from '../app'
import { BetterAuthService } from '../auth/auth'
import { AppConfig, AppConfigLive } from '../infra/config'
import { AppLayer } from '../layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `delegated-tools-${process.pid}-${wallClockMillis()}-${createId()}`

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

const started = Effect.runSync(
  Effect.cached(
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const { auth } = yield* BetterAuthService
          const context = yield* Effect.context<never>()

          return yield* createApp({ context, config: yield* AppConfig, auth })
        })
      )
    )
  )
)

const request = (
  path: string,
  init: { readonly headers: { readonly [name: string]: string }; readonly body?: JsonValue }
) =>
  Effect.flatMap(started, api =>
    Effect.promise(() =>
      api.handle(
        new Request(new URL(path, apiUrl), {
          method: init.body === undefined ? 'GET' : 'POST',
          headers: { 'content-type': 'application/json', ...init.headers },
          ...(init.body === undefined ? undefined : { body: encodeJsonStringSync(init.body) })
        })
      )
    )
  )

const text = (response: Response) => Effect.promise(() => response.text())

const json = <A>(response: Response) =>
  // SAFETY: each caller names the shape its route's response schema declares.
  Effect.promise(() => response.json() as Promise<A>)

const exportJwk = (key: CryptoKey) =>
  Effect.map(
    Effect.promise(() => crypto.subtle.exportKey('jwk', key)),
    ({ kty = '', crv = '', x = '', d }): JsonObject => ({ kty, crv, x, ...(d === undefined ? undefined : { d }) })
  )

const keyPair = Effect.gen(function* () {
  // SAFETY: Ed25519 generateKey always returns a key pair.
  const pair = (yield* Effect.promise(() =>
    crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])
  )) as CryptoKeyPair

  return { privateKeyJwk: yield* exportJwk(pair.privateKey), publicKeyJwk: yield* exportJwk(pair.publicKey) }
})

type KeyPair = Effect.Success<typeof keyPair>

type Credential = KeyPair & { readonly agentId: string; readonly hostId: string }

const bearer = (credential: Credential, capabilities: readonly string[] = ['kitman_api'], audience = apiUrl) =>
  createAgentAuthBearerToken({ credential, audience, capabilities: [...capabilities] }).pipe(
    Effect.provide(BunServices.layer),
    Effect.map(token => `Bearer ${token}`)
  )

/** A person who owns a Workspace, and their session cookie. */
const owner = Effect.gen(function* () {
  const workspaceId = `${id}-workspace-${createId()}`

  return yield* inApp(
    Effect.gen(function* () {
      const { auth } = yield* BetterAuthService

      const signedUp = yield* Effect.promise(() =>
        auth.api.signUpEmail({
          body: { email: `owner-${createId()}@example.test`, password: 'correct-horse-battery', name: 'Owner' },
          returnHeaders: true
        })
      )

      const userId = signedUp.response.user.id
      const now = toDate(wallClockMillis())
      const db = yield* KitmanDb

      yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
      yield* db
        .insert(members)
        .values({ id: createId(), organizationId: workspaceId, userId, role: 'owner', createdAt: now })

      const cookie = signedUp.headers
        .getSetCookie()
        .map(value => value.split(';')[0])
        .join('; ')

      return { userId, cookie, workspaceId }
    })
  )
})

/** A delegated agent for `userId` with the rows the plugin's own routes leave, holding `capabilities`. */
const delegatedAgent = (userId: string, capabilities: readonly string[]) =>
  Effect.gen(function* () {
    const keys = yield* keyPair
    const hostId = createId()
    const agentId = createId()
    const now = toDate(wallClockMillis())
    const publicKey = encodeJsonStringSync(keys.publicKeyJwk)

    yield* inApp(
      Effect.gen(function* () {
        const db = yield* KitmanDb

        yield* db.insert(agentHosts).values({
          id: hostId,
          name: 'host',
          userId,
          publicKey,
          status: 'active',
          activatedAt: now,
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(agents).values({
          id: agentId,
          name: 'Third-party tool',
          userId,
          hostId,
          status: 'active',
          mode: 'delegated',
          publicKey,
          activatedAt: now,
          createdAt: now,
          updatedAt: now
        })

        for (const capability of capabilities)
          yield* db.insert(agentCapabilityGrants).values({
            id: createId(),
            agentId,
            capability,
            grantedBy: userId,
            status: 'active',
            createdAt: now,
            updatedAt: now
          })
      })
    )

    return { agentId, hostId, ...keys } satisfies Credential
  })

const grantsOf = (agentId: string, capability: string) =>
  inApp(
    Effect.flatMap(KitmanDb, db =>
      db
        .select()
        .from(agentCapabilityGrants)
        .where(and(eq(agentCapabilityGrants.agentId, agentId), eq(agentCapabilityGrants.capability, capability)))
    )
  )

const mcpToolsCall = (authorization: string) =>
  request('/v1/mcp', {
    headers: { authorization, accept: 'application/json, text/event-stream' },
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'execute', arguments: { code: "async () => 'ok'" } }
    }
  })

type Issued = {
  readonly delegatedToolCredential: {
    readonly credentialId: string
    readonly hostId: string
    readonly status: string
    readonly capabilityNames: readonly string[]
  }
}

contract('Delegated tools and the kitman_api grant', () => {
  afterAll(() => runtime.dispose())

  it.live(
    'a delegated tool without the kitman_api grant reaches neither REST nor hosted MCP, and with it does',
    () =>
      Effect.gen(function* () {
        const person = yield* owner
        const tool = yield* delegatedAgent(person.userId, ['kitman_list_accessible_teams'])
        const teams = `/v1/workspaces/${person.workspaceId}/teams`

        const refused = yield* request(teams, { headers: { authorization: yield* bearer(tool) } })

        expect(refused.status).toBe(403)
        expect(yield* text(refused)).toContain('kitman mcp setup')

        const refusedMcp = yield* mcpToolsCall(yield* bearer(tool))

        expect(refusedMcp.status).toBe(403)
        expect(yield* text(refusedMcp)).toContain('kitman mcp setup')

        const granted = yield* delegatedAgent(person.userId, ['kitman_api'])

        expect((yield* request(teams, { headers: { authorization: yield* bearer(granted) } })).status).toBe(200)
        expect((yield* mcpToolsCall(yield* bearer(granted))).status).toBe(200)
      }),
    60_000
  )

  it.live(
    'a delegated tool runs the capabilities granted to it without kitman_api',
    () =>
      Effect.gen(function* () {
        const person = yield* owner
        const tool = yield* delegatedAgent(person.userId, ['kitman_list_accessible_teams'])
        const execute = `${apiUrl}/v1/auth/capability/execute`

        const executed = yield* request(execute, {
          headers: { authorization: yield* bearer(tool, ['kitman_list_accessible_teams'], execute) },
          body: { capability: 'kitman_list_accessible_teams', arguments: { workspaceId: person.workspaceId } }
        })

        expect(executed.status).toBe(200)

        const ungranted = yield* request(execute, {
          headers: { authorization: yield* bearer(tool, ['kitman_get_task'], execute) },
          body: { capability: 'kitman_get_task', arguments: { taskId: 'task-1' } }
        })

        expect(ungranted.status).toBe(403)
      }),
    60_000
  )

  it.live(
    'no Agent Auth plugin route grants kitman_api',
    () =>
      Effect.gen(function* () {
        const person = yield* owner
        const tool = yield* delegatedAgent(person.userId, ['kitman_list_accessible_teams'])

        const granted = yield* request('/v1/auth/agent/grant-capability', {
          headers: { cookie: person.cookie },
          body: { agent_id: tool.agentId, capabilities: ['kitman_api'] }
        })

        expect(granted.status).toBe(400)
        expect(yield* text(granted)).toContain('invalid_capabilities')

        const requested = yield* request('/v1/auth/agent/request-capability', {
          headers: { authorization: yield* bearer(tool, []) },
          body: { capabilities: ['kitman_api'] }
        })

        expect(requested.status).toBe(400)
        expect(yield* text(requested)).toContain('invalid_capabilities')

        const agentKeys = yield* keyPair
        const hostKey = yield* Effect.promise(() => importJWK(tool.privateKeyJwk, 'EdDSA'))

        const hostJwt = yield* Effect.promise(() =>
          new SignJWT({ agent_public_key: agentKeys.publicKeyJwk })
            .setProtectedHeader({ alg: 'EdDSA', typ: 'host+jwt' })
            .setIssuer(tool.hostId)
            .setAudience(apiUrl)
            .setJti(createId())
            .setIssuedAt()
            .setExpirationTime('1m')
            .sign(hostKey)
        )

        const registered = yield* request('/v1/auth/agent/register', {
          headers: { authorization: `Bearer ${hostJwt}` },
          body: { name: 'Another tool', mode: 'delegated', capabilities: ['kitman_api'] }
        })

        expect(registered.status).toBe(400)
        expect(yield* text(registered)).toContain('invalid_capabilities')

        expect(yield* grantsOf(tool.agentId, 'kitman_api')).toEqual([])
      }),
    60_000
  )

  it.live(
    'MCP setup issues one credential per person, tool and key, with one kitman_api grant',
    () =>
      Effect.gen(function* () {
        const person = yield* owner
        const keys = yield* keyPair

        const setup = (publicKey: JsonObject) =>
          request('/v1/delegated-tool-credentials', {
            headers: { cookie: person.cookie },
            body: { toolName: 'OpenCode', publicKey, capabilityNames: ['kitman_get_task'] }
          })

        const first = yield* setup(keys.publicKeyJwk)

        expect(first.status).toBe(200)

        const issued = yield* json<Issued>(first)

        expect(issued.delegatedToolCredential).toMatchObject({ status: 'active', capabilityNames: ['kitman_get_task'] })

        const again = yield* json<Issued>(yield* setup(keys.publicKeyJwk))

        expect(again.delegatedToolCredential.credentialId).toBe(issued.delegatedToolCredential.credentialId)
        expect(yield* grantsOf(issued.delegatedToolCredential.credentialId, 'kitman_api')).toHaveLength(1)
        expect(yield* grantsOf(issued.delegatedToolCredential.credentialId, 'kitman_get_task')).toHaveLength(1)

        const credential = {
          agentId: issued.delegatedToolCredential.credentialId,
          hostId: issued.delegatedToolCredential.hostId,
          ...keys
        }

        expect(
          (yield* request(`/v1/workspaces/${person.workspaceId}/teams`, {
            headers: { authorization: yield* bearer(credential) }
          })).status
        ).toBe(200)

        const rotated = yield* json<Issued>(yield* setup((yield* keyPair).publicKeyJwk))

        expect(rotated.delegatedToolCredential.credentialId).not.toBe(issued.delegatedToolCredential.credentialId)

        expect((yield* setup(keys.privateKeyJwk)).status).toBe(400)

        const unknown = yield* request('/v1/delegated-tool-credentials', {
          headers: { cookie: person.cookie },
          body: { toolName: 'OpenCode', publicKey: keys.publicKeyJwk, capabilityNames: ['kitman_api'] }
        })

        expect(unknown.status).toBeGreaterThanOrEqual(400)
        expect(unknown.status).toBeLessThan(500)

        const asAgent = yield* request('/v1/delegated-tool-credentials', {
          headers: { authorization: yield* bearer(credential) },
          body: { toolName: 'Other', publicKey: (yield* keyPair).publicKeyJwk }
        })

        expect(asAgent.status).toBe(403)
      }),
    60_000
  )

  it.live(
    'a tool keeps kitman_api through a lapsed agent session, and a revoked one stays refused',
    () =>
      Effect.gen(function* () {
        const person = yield* owner
        const keys = yield* keyPair
        const teams = `/v1/workspaces/${person.workspaceId}/teams`

        const issued = yield* json<Issued>(
          yield* request('/v1/delegated-tool-credentials', {
            headers: { cookie: person.cookie },
            body: { toolName: 'OpenCode', publicKey: keys.publicKeyJwk, capabilityNames: ['kitman_get_task'] }
          })
        )

        const { credentialId: agentId, hostId } = issued.delegatedToolCredential
        const credential = { agentId, hostId, ...keys }

        const lapse = (status: 'active' | 'revoked') =>
          inApp(
            Effect.flatMap(KitmanDb, db =>
              db
                .update(agents)
                .set({ status, expiresAt: toDate(wallClockMillis() - 60_000) })
                .where(eq(agents.id, agentId))
            )
          )

        yield* lapse('active')

        expect((yield* request(teams, { headers: { authorization: yield* bearer(credential) } })).status).toBe(200)
        expect(yield* grantsOf(agentId, 'kitman_api')).toHaveLength(1)
        expect(yield* grantsOf(agentId, 'kitman_get_task')).toHaveLength(1)

        yield* lapse('revoked')

        expect((yield* request(teams, { headers: { authorization: yield* bearer(credential) } })).status).toBe(403)
      }),
    60_000
  )

  it.live(
    'concurrent MCP setups for one person, tool and key issue one credential and one grant each',
    () =>
      Effect.gen(function* () {
        const person = yield* owner
        const keys = yield* keyPair

        const setups = (capabilityNames: readonly string[]) =>
          Effect.forEach(
            Array.from({ length: 6 }),
            () =>
              Effect.flatMap(
                request('/v1/delegated-tool-credentials', {
                  headers: { cookie: person.cookie },
                  body: { toolName: 'OpenCode', publicKey: keys.publicKeyJwk, capabilityNames: [...capabilityNames] }
                }),
                response => json<Issued>(response)
              ),
            { concurrency: 'unbounded' }
          )

        const issued = new Set(
          (yield* setups(['kitman_get_task'])).map(each => each.delegatedToolCredential.credentialId)
        )

        expect(issued.size).toBe(1)

        const [credentialId = ''] = issued
        const reused = yield* setups(['kitman_get_task', 'kitman_list_accessible_teams'])

        expect(reused.map(each => each.delegatedToolCredential.credentialId)).toEqual(Array(6).fill(credentialId))
        expect(yield* grantsOf(credentialId, 'kitman_api')).toHaveLength(1)
        expect(yield* grantsOf(credentialId, 'kitman_get_task')).toHaveLength(1)
        expect(yield* grantsOf(credentialId, 'kitman_list_accessible_teams')).toHaveLength(1)
      }),
    60_000
  )
})
