import { encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { type integrations, repoBindings } from '@kitman/db'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import { documented, recorded, replay } from '../forge-gateway/replay.test-support'
import { AppConfig, type AppConfigValue } from '../infra/config'
import { Db } from '../infra/db'
import { CredentialEncryptionService } from '../services/credential-encryption.service'
import { ForgeConnectionService, ForgeConnectionServiceLive } from '../services/forge-connection.service'
import { HostResolver } from '../services/forge-http'
import { WorkspaceAccessService } from '../services/workspace-access.service'

type Row = typeof integrations.$inferSelect

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const token = 'forgejo-token-4b1d'

/** The integrations table of one Workspace, with credentials "encrypted" to an opaque id. */
function store() {
  const rows: Row[] = []
  const sealed = new Map<string, JsonValue>()

  const selected = () =>
    Object.assign(
      Effect.sync(() => [...rows]),
      { limit: () => Effect.sync(() => rows.slice(0, 1)) }
    )

  const db = {
    select: () => ({
      from: (table: typeof integrations | typeof repoBindings) =>
        table === repoBindings ? { where: () => Effect.succeed([]) } : { where: selected }
    }),
    insert: () => ({
      values: (row: Row) => ({
        onConflictDoUpdate: () => ({ returning: () => Effect.sync(() => (rows.push(row), [row])) })
      })
    })
  }

  const encryption = {
    encryptJson: (value: JsonValue) =>
      Effect.sync(() => {
        const ciphertext = `sealed-${sealed.size}`
        sealed.set(ciphertext, value)

        return { version: 1, algorithm: 'AES-256-GCM', iv: 'iv', ciphertext }
      }),
    decryptJson: (payload: { readonly ciphertext: string }) => Effect.succeed(sealed.get(payload.ciphertext))
  }

  return { rows, sealed, db, encryption }
}

function testApp(
  respond: (url: string, init: RequestInit | undefined) => Promise<Response>,
  addresses: readonly string[]
) {
  return Effect.gen(function* () {
    const tables = store()
    const calls: string[] = []

    const fetch: typeof globalThis.fetch = Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString()
        calls.push(url)

        return respond(url, init)
      },
      { preconnect: () => undefined }
    )

    const connections = yield* ForgeConnectionService.pipe(
      Effect.provide(ForgeConnectionServiceLive),
      Effect.provide(
        Context.empty().pipe(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.add(Db, tables.db as never),
          Context.add(AppConfig, testConfig),
          // SAFETY: test double; only the members this test exercises are provided.
          Context.add(CredentialEncryptionService, tables.encryption as never)
        )
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetch)
    )

    const context = Context.empty().pipe(
      Context.add(ForgeConnectionService, connections),
      Context.add(FetchHttpClient.Fetch, fetch),
      Context.add(HostResolver, () => Effect.succeed(addresses)),
      Context.add(
        WorkspaceAccessService,
        // SAFETY: test double; only the members this test exercises are provided.
        WorkspaceAccessService.of({ requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'admin' }) } as never)
      )
    )

    const app = yield* createApp({
      context,
      config: testConfig,
      // SAFETY: test double; only the members this test exercises are provided.
      auth: {
        handler: () => new Response('auth'),
        api: {
          getSession: () => Promise.resolve({ user: { id: 'user_1' }, session: { activeOrganizationId: 'ws_1' } }),
          getAgentSession: () => Promise.resolve(null)
        }
      } as never
    })

    const connect = (body: JsonValue) =>
      Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/forge-connections/token', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync(body)
          })
        )
      )

    const list = Effect.promise(() => app.handle(new Request('http://localhost/v1/workspaces/ws_1/forge-connections')))

    return { ...tables, calls, connect, list }
  })
}

const forgejo = { provider: 'forgejo', baseUrl: 'https://code.forgejo.org', accessToken: token }

const publicAddress = ['93.184.215.14']

describe('connecting a forge with an access token', () => {
  it.effect(
    'checks a Forgejo token against the account it belongs to and stores the capabilities Forgejo reports',
    () =>
      Effect.gen(function* () {
        const forge = replay(...recorded('forgejo', 'version'), ...recorded('forgejo', 'me'))
        const app = yield* testApp(forge.fetch, publicAddress)

        const response = yield* app.connect(forgejo)
        const connection = yield* Effect.promise(() => response.json())

        expect(response.status).toBe(200)
        expect(connection).toMatchObject({
          provider: 'forgejo',
          host: 'code.forgejo.org',
          baseUrl: 'https://code.forgejo.org',
          authKind: 'access_token',
          status: 'connected',
          externalAccountLogin: 'danielroe',
          eventIngress: 'webhooks',
          capabilities: [
            'repository_read',
            'repository_write',
            'change_request_read',
            'change_request_write',
            'check_write',
            'webhook_manage'
          ]
        })
        expect(forge.sent.map(request => request.url)).toContain('https://code.forgejo.org/api/v1/user')
        expect(app.rows).toHaveLength(1)
        expect(app.rows[0]).toMatchObject({ provider: 'forgejo', connectionKey: '3121', status: 'connected' })
        expect(encodeUnknownJsonStringSync(app.rows)).not.toContain(token)
        expect([...app.sealed.values()]).toEqual([{ accessToken: token }])
      })
  )

  it.effect('refuses a token Forgejo rejects with its reason, and stores nothing', () =>
    Effect.gen(function* () {
      const forge = replay(
        ...recorded('forgejo', 'version'),
        documented('GET', 'https://code.forgejo.org/api/v1/user', 401, { message: 'user does not exist' })
      )

      const app = yield* testApp(forge.fetch, publicAddress)

      const response = yield* app.connect(forgejo)
      const failure = yield* Effect.promise(() => response.json())

      expect(response.status).toBe(400)
      expect(failure).toMatchObject({ error: { message: 'Forgejo refused the access token (401)' } })
      expect(app.rows).toEqual([])
      expect(app.sealed.size).toBe(0)
    })
  )

  it.effect('refuses a forge at a private address before sending it anything', () =>
    Effect.gen(function* () {
      const forge = replay(...recorded('forgejo', 'version'), ...recorded('forgejo', 'me'))
      const app = yield* testApp(forge.fetch, ['10.0.0.7'])

      const response = yield* app.connect({ ...forgejo, baseUrl: 'https://forgejo.internal.example' })
      const failure = yield* Effect.promise(() => response.json())

      expect(response.status).toBe(400)
      expect(failure).toMatchObject({
        error: { message: expect.stringContaining('resolves to a non-public address (10.0.0.7)') }
      })
      expect(app.calls).toEqual([])
      expect(app.rows).toEqual([])
    })
  )

  it.effect('never returns the token, from connecting or from listing', () =>
    Effect.gen(function* () {
      const forge = replay(...recorded('forgejo', 'version'), ...recorded('forgejo', 'me'))
      const app = yield* testApp(forge.fetch, publicAddress)

      const connected = yield* Effect.flatMap(app.connect(forgejo), response => Effect.promise(() => response.text()))
      const listed = yield* Effect.flatMap(app.list, response => Effect.promise(() => response.text()))

      expect(connected).toContain('"provider":"forgejo"')
      expect(listed).toContain('"provider":"forgejo"')
      expect(connected).not.toContain(token)
      expect(listed).not.toContain(token)
    })
  )

  it.effect('connects a forge that makes no webhooks with its events off, for reading and delivery only', () =>
    Effect.gen(function* () {
      const forge = replay(
        documented('GET', 'https://dev.azure.com/acme/_apis/git/repositories?api-version=7.1', 200, {
          count: 1,
          value: [{ id: 'r1', name: 'web', project: { id: 'p1', name: 'platform' }, defaultBranch: 'refs/heads/main' }]
        })
      )

      const app = yield* testApp(forge.fetch, publicAddress)

      const response = yield* app.connect({
        provider: 'azure-devops',
        baseUrl: 'https://dev.azure.com/acme',
        accessToken: token
      })

      const connection = yield* Effect.promise(() => response.json())

      expect(response.status).toBe(200)
      expect(connection).toMatchObject({ provider: 'azure-devops', host: 'dev.azure.com', eventIngress: 'off' })
      expect(connection.capabilities).not.toContain('webhook_manage')
      expect(app.rows[0]).toMatchObject({ connectionKey: 'https://dev.azure.com/acme' })
    })
  )
})
