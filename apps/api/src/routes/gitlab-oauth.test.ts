import { describe, expect, it } from '@effect/vitest'
import type { ForgeConnection } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { createApp } from '../app'
import { AppConfig, type AppConfigValue } from '../infra/config'
import { type ForgeConnectionInput, ForgeConnectionService } from '../services/forge-connection.service'
import { GitlabOAuthService, GitlabOAuthServiceLive } from '../services/gitlab-oauth.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { HostResolver } from '../services/forge-http'
import { withFakeFetch } from '../test/fake-fetch'

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  betterAuthSecret: Redacted.make('state-signing-secret-for-the-gitlab-test'),
  betterAuthUrl: 'https://api.kitman.test',
  webAppUrl: 'https://kitman.test',
  gitlabClientId: 'gitlab-client',
  gitlabClientSecret: Redacted.make('gitlab-client-secret'),
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

/** GitLab.com for the authorization code `good-code`, issued to account `ada`. */
const gitlab = () =>
  withFakeFetch((url, init) => {
    if (url === 'https://gitlab.com/oauth/token') {
      const form = new URLSearchParams(init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : '')

      return form.get('code') === 'good-code' && form.get('redirect_uri') === 'https://kitman.test/connect/gitlab'
        ? Response.json({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 7200, scope: 'api' })
        : Response.json({ error: 'invalid_grant' }, { status: 400 })
    }

    if (url === 'https://gitlab.com/api/v4/user') return Response.json({ id: 7, username: 'ada' })

    return new Response('not faked', { status: 500 })
  })

const connections = () => {
  const writes: { workspaceId: string; input: ForgeConnectionInput }[] = []

  const connection = (workspaceId: string, status: ForgeConnection['status']): ForgeConnection => ({
    id: 'c-1',
    workspaceId,
    provider: 'gitlab',
    host: 'gitlab.com',
    authKind: 'gitlab_oauth',
    status,
    capabilities: [],
    credentialConfigured: true,
    webhookActive: false,
    eventIngress: 'webhooks',
    tls: {},
    supportEvidence: [],
    createdAt: '2026-10-18T12:00:00.000Z',
    updatedAt: '2026-10-18T12:00:00.000Z'
  })

  const service = ForgeConnectionService.of({
    connectToken: () => Effect.die(new Error('not used')),
    connect: (workspaceId, input) =>
      Effect.sync(() => {
        writes.push({ workspaceId, input })

        return connection(workspaceId, 'degraded')
      }),
    test: workspaceId => Effect.succeed(connection(workspaceId, 'connected')),
    list: () => Effect.fail(new TestFailure({ message: 'not used' })),
    disconnect: () => Effect.fail(new TestFailure({ message: 'not used' })),
    discoverRepositories: () => Effect.fail(new TestFailure({ message: 'not used' })),
    discoverGroups: () => Effect.fail(new TestFailure({ message: 'not used' })),
    groupRepositories: () => Effect.fail(new TestFailure({ message: 'not used' })),
    readRepository: () => Effect.fail(new TestFailure({ message: 'not used' })),
    findGithubInstallation: () => Effect.fail(new TestFailure({ message: 'not used' })),
    degrade: () => Effect.fail(new TestFailure({ message: 'not used' })),
    access: () => Effect.fail(new TestFailure({ message: 'not used' }))
  })

  return { writes, service }
}

type World = { readonly store: ReturnType<typeof connections>; readonly fetcher: ReturnType<typeof gitlab> }

const later = (offsetMillis: number) =>
  Effect.map(Clock.Clock, (clock): Clock.Clock => ({
    currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + offsetMillis,
    currentTimeMillis: Effect.sync(() => clock.currentTimeMillisUnsafe() + offsetMillis),
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe() + BigInt(offsetMillis) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => clock.currentTimeNanosUnsafe() + BigInt(offsetMillis) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    sleep: duration => clock.sleep(duration)
  }))

function testApp(
  world: World,
  options: { userId?: string; role?: 'admin' | 'member'; config?: AppConfigValue; clockOffset?: number } = {}
) {
  return Effect.gen(function* () {
    const config = options.config ?? testConfig

    const dependencies = Context.empty().pipe(
      Context.add(AppConfig, config),
      Context.add(ForgeConnectionService, world.store.service),
      Context.add(
        WorkspaceAccessService,
        WorkspaceAccessService.of({
          requireWorkspaceMember: () => Effect.succeed({ workspaceRole: options.role ?? 'owner' })
        })
      )
    )

    const service = yield* GitlabOAuthService.pipe(
      Effect.provide(GitlabOAuthServiceLive.pipe(Layer.provide(Layer.succeedContext(dependencies))))
    )

    const context = dependencies.pipe(
      Context.add(GitlabOAuthService, service),
      Context.add(FetchHttpClient.Fetch, yield* FetchHttpClient.Fetch.pipe(world.fetcher.provide)),
      Context.add(HostResolver, yield* HostResolver.pipe(world.fetcher.provide)),
      Context.add(Clock.Clock, yield* later(options.clockOffset ?? 0))
    )

    return yield* createApp({
      context,
      config,
      // SAFETY: test double; only the members this test exercises are provided.
      auth: {
        handler: () => new Response('auth'),
        api: {
          getSession: () =>
            Promise.resolve({ user: { id: options.userId ?? 'user_1' }, session: { activeOrganizationId: 'ws_1' } }),
          getAgentSession: () => Promise.resolve(null)
        }
      } as never
    })
  })
}

type App = Effect.Success<ReturnType<typeof testApp>>

const call = (app: App, path: string, body?: Parameters<typeof encodeJsonStringSync>[0]) =>
  Effect.promise(() =>
    app
      .handle(
        new Request(`http://localhost/v1${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          ...(body === undefined ? undefined : { body: encodeJsonStringSync(body) })
        })
      )
      .then(response => response.json().then(json => ({ status: response.status, body: json })))
  )

const started = (app: App) =>
  Effect.map(call(app, '/workspaces/ws_1/forge-connections/gitlab'), ({ body }) => new URL(body.url))

const complete = (app: App, state: string, code = 'good-code') =>
  call(app, '/forge-connections/gitlab', { state, code })

const world = (): World => ({ store: connections(), fetcher: gitlab() })

describe('Connecting GitLab.com through OAuth', () => {
  it.effect('authorizes the api scope with a signed state, then stores both tokens encrypted as a connection', () =>
    Effect.gen(function* () {
      const gitlabCom = world()
      const app = yield* testApp(gitlabCom)
      const url = yield* started(app)

      expect(`${url.origin}${url.pathname}`).toBe('https://gitlab.com/oauth/authorize')
      expect(Object.fromEntries(url.searchParams)).toMatchObject({
        client_id: 'gitlab-client',
        redirect_uri: 'https://kitman.test/connect/gitlab',
        response_type: 'code',
        scope: 'api'
      })

      const connected = yield* complete(app, url.searchParams.get('state') ?? '')

      expect(connected).toMatchObject({ status: 200, body: { workspaceId: 'ws_1', status: 'connected' } })
      expect(gitlabCom.store.writes).toEqual([
        {
          workspaceId: 'ws_1',
          input: {
            provider: 'gitlab',
            host: 'gitlab.com',
            authKind: 'gitlab_oauth',
            accessToken: 'access-1',
            refreshToken: 'refresh-1',
            expiresAt: expect.any(String),
            scopes: ['api'],
            externalAccountId: '7',
            externalAccountLogin: 'ada'
          }
        }
      ])
    })
  )

  it.effect('refuses a tampered, expired or someone else’s state before calling GitLab', () =>
    Effect.gen(function* () {
      const gitlabCom = world()
      const state = (yield* started(yield* testApp(gitlabCom))).searchParams.get('state') ?? ''

      expect(yield* complete(yield* testApp(gitlabCom), `${state}x`)).toMatchObject({
        status: 403,
        body: { error: { code: 'gitlab_state_invalid' } }
      })
      expect(yield* complete(yield* testApp(gitlabCom, { userId: 'user_2' }), state)).toMatchObject({
        status: 403,
        body: { error: { code: 'gitlab_state_invalid' } }
      })
      expect(yield* complete(yield* testApp(gitlabCom, { clockOffset: 11 * 60 * 1000 }), state)).toMatchObject({
        status: 410,
        body: { error: { code: 'gitlab_state_expired' } }
      })
      expect(gitlabCom.fetcher.calls).toHaveLength(0)
      expect(gitlabCom.store.writes).toHaveLength(0)
    })
  )

  it.effect('refuses a code GitLab does not accept', () =>
    Effect.gen(function* () {
      const gitlabCom = world()
      const app = yield* testApp(gitlabCom)
      const state = (yield* started(app)).searchParams.get('state') ?? ''

      expect(yield* complete(app, state, 'bad-code')).toMatchObject({
        status: 400,
        body: { error: { code: 'gitlab_code_invalid' } }
      })
      expect(gitlabCom.store.writes).toHaveLength(0)
    })
  )

  it.effect('is for Workspace owners and admins, and only where the deployment has a GitLab.com application', () =>
    Effect.gen(function* () {
      expect(
        (yield* call(yield* testApp(world(), { role: 'member' }), '/workspaces/ws_1/forge-connections/gitlab')).status
      ).toBe(403)

      const { gitlabClientId: _id, gitlabClientSecret: _secret, ...withoutGitlab } = testConfig

      for (const config of [withoutGitlab, { ...testConfig, gitlabBaseUrl: 'https://gitlab.example.com' }])
        expect(
          yield* call(yield* testApp(world(), { config }), '/workspaces/ws_1/forge-connections/gitlab')
        ).toMatchObject({ status: 404, body: { error: { code: 'gitlab_oauth_not_configured' } } })
    })
  )
})
