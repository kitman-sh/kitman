import { encodeJsonStringSync } from '@kitman/core/json'
import type { ForgeConnection } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { ForgeConnectionService } from '../services/forge-connection.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'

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

const connection: ForgeConnection = {
  id: 'connection-1',
  workspaceId: 'ws_1',
  provider: 'gitlab',
  host: 'gitlab.com',
  authKind: 'gitlab_personal_access_token',
  status: 'degraded',
  capabilities: [],
  credentialConfigured: true,
  webhookActive: false,
  eventIngress: 'webhooks',
  tls: {},
  supportEvidence: [],
  createdAt: '2026-08-14T00:00:00.000Z',
  updatedAt: '2026-08-14T00:00:00.000Z'
}

function testApp(workspaceRole: 'admin' | 'member') {
  return Effect.suspend(() => {
    const context = Context.empty().pipe(
      Context.add(
        ForgeConnectionService,
        ForgeConnectionService.of({
          connectToken: () => Effect.die(new Error('not used')),
          list: () => Effect.succeed({ items: [connection] }),
          connect: () => Effect.succeed(connection),
          test: () => Effect.succeed({ ...connection, status: 'connected' }),
          disconnect: () => Effect.succeed({ ...connection, status: 'disconnected', credentialConfigured: false }),
          discoverRepositories: () => Effect.succeed({ items: [] }),
          discoverGroups: () => Effect.succeed([]),
          groupRepositories: () => Effect.succeed([]),
          readRepository: () => Effect.die(new Error('not used')),
          findGithubInstallation: () => Effect.undefined,
          degrade: () => Effect.void,
          access: () => Effect.die(new Error('not used'))
        })
      ),
      Context.add(
        WorkspaceAccessService,
        WorkspaceAccessService.of({
          requireWorkspaceMember: () => Effect.succeed({ workspaceRole })
        })
      )
    )

    return createApp({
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
  })
}

describe('ForgeConnection routes', () => {
  it.effect('lets members inspect redacted connection state but reserves credential writes for admins', () =>
    Effect.gen(function* () {
      const app = yield* testApp('member')

      const list = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws_1/forge-connections'))
      )

      const connect = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/forge-connections', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({
              provider: 'gitlab',
              host: 'gitlab.com',
              authKind: 'gitlab_personal_access_token',
              accessToken: 'secret'
            })
          })
        )
      )

      const listed = yield* Effect.promise(() => list.json())

      expect([list.status, connect.status]).toEqual([200, 403])
      expect(listed).toEqual({ items: [connection] })
      expect(encodeJsonStringSync(listed)).not.toContain('secret')
    })
  )

  it.effect('reserves choosing and binding repositories for admins', () =>
    Effect.gen(function* () {
      const app = yield* testApp('member')

      const listed = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws_1/forge-connections/connection-1/repositories'))
      )

      const bound = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/forge-connections/connection-1/repo-bindings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ repositories: ['acme/web'], team: { name: 'acme' } })
          })
        )
      )

      expect([listed.status, bound.status]).toEqual([403, 403])
    })
  )

  it.effect('allows admins to connect with write-only credentials', () =>
    Effect.gen(function* () {
      const app = yield* testApp('admin')

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/forge-connections', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({
              provider: 'gitlab',
              host: 'gitlab.com',
              authKind: 'gitlab_personal_access_token',
              accessToken: 'secret'
            })
          })
        )
      )

      expect(response.status).toBe(200)
      expect(encodeJsonStringSync(yield* Effect.promise(() => response.json()))).not.toContain('secret')
    })
  )

  it.effect('keeps no alias at the old code host path', () =>
    Effect.gen(function* () {
      const app = yield* testApp('admin')

      const old = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws_1/code-host-connections'))
      )

      expect(old.status).toBe(404)
    })
  )
})
