import { describe, expect, it } from '@effect/vitest'
import type { ForgeConnection } from '@kitman/core'
import { hmacSha256 } from '@kitman/core/crypto'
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
import {
  ChangeRequestProviderService,
  type ChangeRequestProviderWebhookInput
} from '../services/change-request-provider.service'
import { type ForgeConnectionInput, ForgeConnectionService } from '../services/forge-connection.service'
import { GithubAppService, GithubAppServiceLive } from '../services/github-app.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { HostResolver } from '../services/forge-http'
import { withFakeFetch } from '../test/fake-fetch'

type Json = Parameters<typeof encodeJsonStringSync>[0]

const githubApp = {
  slug: 'kitman-test',
  appId: '12345',
  privateKey: Redacted.make('app-private-key'),
  clientId: 'Iv1.client',
  clientSecret: Redacted.make('client-secret'),
  webhookSecret: Redacted.make('webhook-secret')
}

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  betterAuthSecret: Redacted.make('state-signing-secret-for-the-github-app-test'),
  betterAuthUrl: 'https://api.kitman.test',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000,
  githubApp
}

/** GitHub as the person `user-token` belongs to sees it: installation 42 on account `ada`. */
const github = () =>
  withFakeFetch((url, init) => {
    if (url === 'https://github.com/login/oauth/access_token') {
      const body = new URLSearchParams(init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : '')

      return Response.json(
        body.get('code') === 'good-code' && body.get('client_secret') === 'client-secret'
          ? { access_token: 'user-token', token_type: 'bearer' }
          : { error: 'bad_verification_code' }
      )
    }

    if (url.startsWith('https://api.github.com/user/installations'))
      return Response.json({ total_count: 1, installations: [{ id: 42, account: { login: 'ada', id: 7 } }] })

    return new Response('not faked', { status: 500 })
  })

/** An in-memory store of connections, keyed as the real one is by Workspace and installation. */
const connections = () => {
  const rows: ForgeConnection[] = []
  const writes: { workspaceId: string; input: ForgeConnectionInput }[] = []
  const now = '2026-10-18T12:00:00.000Z'

  const service = ForgeConnectionService.of({
    connectToken: () => Effect.die(new Error('not used')),
    list: workspaceId => Effect.succeed({ items: rows.filter(row => row.workspaceId === workspaceId) }),
    connect: (workspaceId, input) =>
      Effect.sync(() => {
        writes.push({ workspaceId, input })
        const index = rows.findIndex(row => row.workspaceId === workspaceId && row.id === `c-${input.installationId}`)

        const row: ForgeConnection = {
          id: `c-${input.installationId}`,
          workspaceId,
          provider: input.provider,
          host: input.host,
          authKind: input.authKind,
          status: 'degraded',
          ...(input.externalAccountLogin === undefined
            ? undefined
            : { externalAccountLogin: input.externalAccountLogin }),
          capabilities: [],
          credentialConfigured: true,
          webhookActive: input.webhookActive === true,
          eventIngress: 'webhooks',
          tls: {},
          supportEvidence: [],
          createdAt: now,
          updatedAt: now
        }

        if (index === -1) rows.push(row)
        else rows[index] = row

        return row
      }),
    test: (_workspaceId, connectionId) =>
      Effect.sync(() => {
        const row = rows.find(candidate => candidate.id === connectionId)

        if (row === undefined) throw new Error('no such connection')
        Object.assign(row, { status: 'connected', capabilities: ['repository_read'] })

        return row
      }),
    disconnect: () => Effect.fail(new TestFailure({ message: 'not used' })),
    discoverRepositories: () => Effect.fail(new TestFailure({ message: 'not used' })),
    discoverGroups: () => Effect.fail(new TestFailure({ message: 'not used' })),
    groupRepositories: () => Effect.fail(new TestFailure({ message: 'not used' })),
    readRepository: () => Effect.fail(new TestFailure({ message: 'not used' })),
    findGithubInstallation: installationId =>
      Effect.sync(() =>
        rows.find(row => row.id === `c-${installationId}` && row.host === 'github.com' && row.status !== 'disconnected')
      ),
    degrade: (connectionId, healthMessage) =>
      Effect.sync(() => {
        const row = rows.find(candidate => candidate.id === connectionId)

        if (row !== undefined) Object.assign(row, { status: 'degraded', capabilities: [], healthMessage })
      }),
    access: () => Effect.fail(new TestFailure({ message: 'not used' }))
  })

  return { rows, writes, service }
}

const webhooks = () => {
  const received: ChangeRequestProviderWebhookInput[] = []

  const service = ChangeRequestProviderService.of({
    receiveWebhook: input =>
      Effect.sync(() => {
        received.push(input)

        return {
          provider: input.provider,
          eventName: 'pull_request',
          changeRequestCount: 1,
          admittedLoopDispatchCount: 0
        }
      })
  })

  return { received, service }
}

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

type World = {
  readonly store: ReturnType<typeof connections>
  readonly events: ReturnType<typeof webhooks>
  readonly fetcher: ReturnType<typeof github>
}

function testApp(
  world: World,
  options: { userId?: string; role?: 'admin' | 'member'; config?: AppConfigValue; clockOffset?: number } = {}
) {
  return Effect.gen(function* () {
    const config = options.config ?? testConfig

    const dependencies = Context.empty().pipe(
      Context.add(AppConfig, config),
      Context.add(ForgeConnectionService, world.store.service),
      Context.add(ChangeRequestProviderService, world.events.service),
      Context.add(
        WorkspaceAccessService,
        WorkspaceAccessService.of({
          requireWorkspaceMember: () => Effect.succeed({ workspaceRole: options.role ?? 'owner' })
        })
      )
    )

    const service = yield* GithubAppService.pipe(
      Effect.provide(GithubAppServiceLive.pipe(Layer.provide(Layer.succeedContext(dependencies))))
    )

    const fetch = yield* FetchHttpClient.Fetch.pipe(world.fetcher.provide)

    const context = dependencies.pipe(
      Context.add(GithubAppService, service),
      Context.add(FetchHttpClient.Fetch, fetch),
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

const world = (): World => ({ store: connections(), events: webhooks(), fetcher: github() })

type App = Effect.Success<ReturnType<typeof testApp>>

const call = (app: App, path: string, body?: Json, headers: Record<string, string> = {}) =>
  Effect.promise(() =>
    app
      .handle(
        new Request(`http://localhost/v1${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          ...(body === undefined ? undefined : { body: encodeJsonStringSync(body) })
        })
      )
      .then(response => response.json().then(json => ({ status: response.status, body: json })))
  )

const startConnect = (app: App) =>
  Effect.gen(function* () {
    const started = yield* call(app, '/workspaces/ws_1/forge-connections/github')
    const url = new URL(started.body.url)

    return { url, state: url.searchParams.get('state') ?? '' }
  })

const complete = (app: App, input: Json) => call(app, '/forge-connections/github', input)

describe('Connecting GitHub through the Kitman GitHub App', () => {
  it.effect("sends the person to the App's installation page with a signed state, and connects once", () =>
    Effect.gen(function* () {
      const github = world()
      const app = yield* testApp(github)

      const { url, state } = yield* startConnect(app)

      expect(`${url.origin}${url.pathname}`).toBe('https://github.com/apps/kitman-test/installations/new')
      expect(state).not.toBe('')

      const connected = yield* complete(app, { state, code: 'good-code', installationId: '42' })

      expect(connected.status).toBe(200)
      expect(connected.body).toMatchObject({ workspaceId: 'ws_1', provider: 'github', status: 'connected' })
      expect(github.store.writes).toEqual([
        {
          workspaceId: 'ws_1',
          input: {
            provider: 'github',
            host: 'github.com',
            authKind: 'github_app',
            appId: '12345',
            installationId: '42',
            privateKey: 'app-private-key',
            webhookSecret: 'webhook-secret',
            externalAccountId: '7',
            externalAccountLogin: 'ada',
            webhookActive: true
          }
        }
      ])

      const repeated = yield* complete(app, { state, code: 'good-code', installationId: '42' })

      expect(repeated).toMatchObject({ status: 200, body: { id: connected.body.id, status: 'connected' } })
      expect(github.store.rows).toHaveLength(1)
      expect(github.store.writes).toHaveLength(1)
    })
  )

  it.effect('refuses a missing, tampered, expired or someone else’s state before asking GitHub anything', () =>
    Effect.gen(function* () {
      const github = world()
      const app = yield* testApp(github)
      const { state } = yield* startConnect(app)
      const [payload, signature] = state.split('.')

      const otherWorkspace = Buffer.from(encodeJsonStringSync({ w: 'ws_2', u: 'user_1', e: 9e15 })).toString(
        'base64url'
      )

      const refusal = (target: App, input: Json) =>
        Effect.map(complete(target, input), ({ status, body }) => [status, body.error?.code])

      expect(yield* refusal(app, { code: 'good-code', installationId: '42' })).toEqual([400, 'github_state_missing'])
      expect(
        yield* refusal(app, { state: `${payload}.${signature}x`, code: 'good-code', installationId: '42' })
      ).toEqual([403, 'github_state_invalid'])
      expect(
        yield* refusal(app, { state: `${otherWorkspace}.${signature}`, code: 'good-code', installationId: '42' })
      ).toEqual([403, 'github_state_invalid'])
      expect(
        yield* refusal(yield* testApp(github, { clockOffset: 11 * 60 * 1000 }), {
          state,
          code: 'good-code',
          installationId: '42'
        })
      ).toEqual([410, 'github_state_expired'])
      expect(
        yield* refusal(yield* testApp(github, { userId: 'user_2' }), { state, code: 'good-code', installationId: '42' })
      ).toEqual([403, 'github_state_invalid'])
      expect(github.fetcher.calls).toEqual([])
      expect(github.store.rows).toEqual([])
    })
  )

  it.effect('refuses an installation the person cannot see on GitHub, and a code GitHub does not accept', () =>
    Effect.gen(function* () {
      const github = world()
      const app = yield* testApp(github)
      const { state } = yield* startConnect(app)

      const forged = yield* complete(app, { state, code: 'good-code', installationId: '999' })

      expect(forged).toMatchObject({ status: 403, body: { error: { code: 'github_installation_not_visible' } } })

      const badCode = yield* complete(app, { state, code: 'stale-code', installationId: '42' })

      expect(badCode).toMatchObject({ status: 400, body: { error: { code: 'github_code_invalid' } } })
      expect(github.store.rows).toEqual([])
    })
  )

  it.effect('refuses an installation another Workspace is connected to', () =>
    Effect.gen(function* () {
      const github = world()
      const app = yield* testApp(github)
      const { state } = yield* startConnect(app)

      yield* github.store.service.connect('ws_other', {
        provider: 'github',
        host: 'github.com',
        authKind: 'github_app',
        installationId: '42'
      })

      expect(yield* complete(app, { state, code: 'good-code', installationId: '42' })).toMatchObject({
        status: 409,
        body: { error: { code: 'github_installation_taken' } }
      })
    })
  )

  it.effect('reserves connecting to Workspace admins and to deployments with the App configured', () =>
    Effect.gen(function* () {
      const github = world()
      const member = yield* testApp(github, { role: 'member' })

      expect((yield* call(member, '/workspaces/ws_1/forge-connections/github')).status).toBe(403)

      const { githubApp: _, ...withoutApp } = testConfig
      const unconfigured = yield* testApp(github, { config: withoutApp })

      expect(yield* call(unconfigured, '/workspaces/ws_1/forge-connections/github')).toMatchObject({
        status: 404,
        body: { error: { code: 'github_app_not_configured' } }
      })
    })
  )
})

describe('GitHub App webhook', () => {
  const deliver = (app: App, event: string, payload: Json, secret = 'webhook-secret') => {
    const body = encodeJsonStringSync(payload)

    return Effect.promise(() =>
      app
        .handle(
          new Request('http://localhost/v1/github-app/events', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-github-event': event,
              'x-github-delivery': `delivery-${event}`,
              'x-hub-signature-256': `sha256=${hmacSha256(secret, body, 'hex')}`
            },
            body
          })
        )
        .then(response => response.json().then(json => ({ status: response.status, body: json })))
    )
  }

  const connected = Effect.gen(function* () {
    const github = world()
    const app = yield* testApp(github)
    const { state } = yield* startConnect(app)
    yield* complete(app, { state, code: 'good-code', installationId: '42' })

    return { github, app }
  })

  it.effect("routes an installation's Events to its Workspace's connection with the App's secret", () =>
    Effect.gen(function* () {
      const { github, app } = yield* connected

      const delivered = yield* deliver(app, 'pull_request', { action: 'opened', installation: { id: 42 } })

      expect(delivered).toMatchObject({ status: 200, body: { changeRequestCount: 1 } })
      expect(github.events.received).toMatchObject([
        {
          workspaceId: 'ws_1',
          connectionId: 'c-42',
          provider: 'github',
          host: 'github.com',
          headers: { eventName: 'pull_request', deliveryId: 'delivery-pull_request' }
        }
      ])

      expect((yield* deliver(app, 'pull_request', { installation: { id: 42 } }, 'forged')).status).toBe(403)
      expect((yield* deliver(app, 'pull_request', { installation: { id: 77 } })).body).toMatchObject({
        changeRequestCount: 0
      })
      expect(github.events.received).toHaveLength(1)
    })
  )

  it.effect('degrades the connection when the App is uninstalled on GitHub', () =>
    Effect.gen(function* () {
      const { github, app } = yield* connected

      const delivered = yield* deliver(app, 'installation', { action: 'deleted', installation: { id: 42 } })

      expect(delivered.status).toBe(200)
      expect(github.store.rows[0]).toMatchObject({ status: 'degraded', capabilities: [] })
      expect(github.store.rows[0]?.healthMessage).toContain('uninstalled')
      expect(github.events.received).toEqual([])
    })
  )
})
