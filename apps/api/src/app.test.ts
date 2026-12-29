import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import { TestFailure } from '@kitman/core/test-failure'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { Task, TeamReference, WorkspaceUpdate } from '@kitman/core'
import { betterAuth } from 'better-auth/minimal'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { jwt } from 'better-auth/plugins'
import { connectKitmanLiveRoot } from '@kitman/live/rpc/live-client'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Redacted from 'effect/Redacted'
import * as TestClock from 'effect/testing/TestClock'
import { describe, expect, it } from '@effect/vitest'
import { ApplicationError } from '@kitman/application'
import { createApp, maxRequestBodySize } from './app'
import { postOAuthConsent, type BrowserPost } from './routes/auth-pages'
import { AgentBindings } from './auth/agent-actor'
import { BetterAuthService, ClientAddressHeader, createAgentAuthOnExecute } from './auth/auth'
import { createLiveWebSocketHandlers } from './live/live-websocket'
import { inProcessRpcSockets } from './live/rpc-websocket.fixture'
import { ForbiddenError, NotFoundError } from './http-error'
import type { AppConfigValue } from './infra/config'
import { CurrentWork } from './main-thread-watch'
import { AgentToolService } from './services/agent-tool.service'
import { TeamService } from './services/team-context.service'
import { TaskService } from './services/task.service'
import { LiveEventService, type LiveEventServiceValue } from './services/live-event.service'
import { WorkspaceAccessService } from './services/workspace-access.service'
import { WorkspaceService } from './services/workspace.service'
import { taskFixture } from './test/task-fixtures'

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  webAppUrl: 'http://localhost:3010',
  githubClientId: 'github-client-id',
  // SAFETY: test double; only the members this test exercises are provided.
  githubClientSecret: '<redacted>' as never,
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const localAuthTestConfig: AppConfigValue = {
  postgresUrl: testConfig.postgresUrl,
  betterAuthSecret: testConfig.betterAuthSecret,
  betterAuthUrl: testConfig.betterAuthUrl,
  cliOauthClientId: testConfig.cliOauthClientId,
  corsOrigins: testConfig.corsOrigins,
  port: testConfig.port
}

function createTestApp<R = never>({
  // SAFETY: test double; only the members this test exercises are provided.
  context = Context.empty() as Context.Context<R>,
  config = testConfig,
  auth = {
    handler: () => new Response('auth'),
    api: {
      getSession: () =>
        Promise.resolve({
          user: { id: 'user_1' },
          session: { activeOrganizationId: 'ws_1' }
        }),
      getAgentSession: () => Promise.resolve(null)
    }
  }
}: {
  readonly context?: Context.Context<R>
  readonly config?: AppConfigValue
  readonly auth?: unknown
} = {}) {
  // SAFETY: test double; only the members this test exercises are provided.
  return createApp({ context, config, auth: auth as never })
}

/** Moves `clock` one live watchdog interval at a time, polling every 25ms of wall-clock time, until `predicate` holds. */
function advanceUntil(clock: TestClock.TestClock, predicate: () => boolean, timeoutMs = 7_000) {
  return Effect.gen(function* () {
    const deadline = wallClockMillis() + timeoutMs

    while (!predicate()) {
      if (wallClockMillis() >= deadline)
        return yield* new TestFailure({ message: 'Timed out waiting for live integration watchdog' })
      yield* clock.adjust('5 seconds')
      yield* Effect.sleep('25 millis')
    }
  })
}

type InlineConsentForm = {
  readonly elements?: {
    readonly namedItem: (name: string) => { readonly value: string } | null
  }
}

type LiveTokenSigningPayload = {
  readonly sub: string
  readonly kitmanLiveTokenVersion: number
  readonly workspaceId: string
  readonly clientKind: string
  readonly clientInstanceId: string
  readonly authSessionId: string
  readonly sessionGeneration: string
  readonly permittedScope: {
    readonly kind: string
    readonly workspaceId: string
    readonly teamTeamIds?: readonly string[]
  }
  readonly revocationState: string
  readonly exp?: number
}

/** Submits a served auth page's form through the same handler its inline script runs. */
function submitInlineScript(html: string, form: InlineConsentForm) {
  const fetchCalls: Array<{ url: string; init: Parameters<BrowserPost>[1] }> = []
  const assignedUrls: string[] = []

  const post: BrowserPost = (url, init) => {
    fetchCalls.push({ url, init })

    return Promise.resolve({ json: () => Promise.resolve({ url: 'kitman://oauth/callback?code=abc' }) })
  }

  const assign = (url: string) => {
    assignedUrls.push(url)
  }

  const submitted = postOAuthConsent({ elements: form.elements ?? { namedItem: () => null } }, post, assign)

  expect(html).toContain('postOAuthConsent')

  return Effect.promise(() => submitted).pipe(Effect.as({ assignedUrls, fetchCalls }))
}

const teamValue = (overrides: Partial<TeamReference> = {}): TeamReference => ({
  id: 'team-1',
  workspaceId: 'ws_1',
  name: 'Team One',
  key: 'ONE',
  ...overrides
})

const taskValue = (overrides: Partial<Task> = {}): Task =>
  taskFixture({
    id: 'task-1',
    taskKey: 'KIT-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    title: 'Wire CLI',
    acceptanceCriteria: [],
    labels: [],
    createdAt: toIso(0),
    updatedAt: toIso(0),
    ...overrides
  })

describe('Kitman API app shell', () => {
  it.effect('serves versioned health checks', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp()

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/health')))

      expect(response.status).toBe(200)
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual({ ok: true, service: 'kitman-api' }))
    })
  )

  it.effect('names the release and commit the image was built from in its health check', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp({ config: { ...testConfig, build: { version: '0.10.58', commit: 'f8f0e4cd' } } })

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/health')))

      yield* Effect.promise(() =>
        expect(response.json()).resolves.toEqual({
          ok: true,
          service: 'kitman-api',
          version: '0.10.58',
          commit: 'f8f0e4cd'
        })
      )
    })
  )

  it.effect("gives Better Auth the client's own address, whatever the client says it is", () =>
    Effect.gen(function* () {
      const app = yield* createTestApp({
        auth: {
          handler: (request: Request) =>
            request.text().then(body => new Response(`${request.headers.get(ClientAddressHeader)} ${body}`)),
          api: {}
        }
      })

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/auth/sign-in/social', {
            method: 'POST',
            headers: { 'x-forwarded-for': '192.0.2.1, 203.0.113.5', [ClientAddressHeader]: '192.0.2.99' },
            body: 'the body'
          })
        )
      )

      expect(yield* Effect.promise(() => response.text())).toBe('203.0.113.5 the body')
    })
  )

  it.effect('decodes a slash in every path param', () =>
    Effect.gen(function* () {
      const app = (yield* createTestApp()).get('/test/loops/:loop', ({ params }) => params.loop)

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/test/loops/acme%2Freview')))

      yield* Effect.promise(() => expect(response.text()).resolves.toBe('acme/review'))
    })
  )

  it.effect('returns a conflict for an active manual Task Run', () =>
    Effect.gen(function* () {
      const app = (yield* createTestApp()).get('/test/manual-task-run-conflict', () => {
        throw new ApplicationError('manual_task_run_active', 'Task already has an active Run.')
      })

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/test/manual-task-run-conflict'))
      )

      expect(response.status).toBe(409)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toEqual({
          error: { code: 'manual_task_run_active', message: 'Task already has an active Run.' }
        })
      )
    })
  )

  it.effect('returns a conflict for a stale Work Unit lease so runners stop instead of retrying', () =>
    Effect.gen(function* () {
      const app = (yield* createTestApp()).get('/test/stale-lease', () => {
        throw new ApplicationError('stale_lease', 'StepAttempt lease does not match')
      })

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/test/stale-lease')))

      expect(response.status).toBe(409)
    })
  )

  it.effect('mounts the live WebSocket endpoint', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp()

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/live', {
            headers: { upgrade: 'websocket' }
          })
        )
      )

      expect(response.status).not.toBe(404)
    })
  )

  it.effect('returns the current authenticated actor', () =>
    Effect.gen(function* () {
      const context = Context.make(
        WorkspaceAccessService,
        WorkspaceAccessService.of({
          requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'owner' })
        })
      )

      const app = yield* createTestApp({
        context,
        auth: {
          handler: () => new Response('auth'),
          api: {
            getSession: () =>
              Promise.resolve({
                user: {
                  id: 'user_1',
                  name: 'Ada Lovelace',
                  email: 'ada@example.test',
                  image: 'https://example.test/ada.png',
                  timezone: 'Europe/London'
                },
                session: { activeOrganizationId: 'ws_1' }
              }),
            getAgentSession: () => Promise.resolve(null)
          }
        }
      })

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/me')))

      expect(response.status).toBe(200)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toEqual({
          actorType: 'human',
          actorId: 'user_1',
          userId: 'user_1',
          displayName: 'Ada Lovelace',
          email: 'ada@example.test',
          avatarUrl: 'https://example.test/ada.png',
          timezone: 'Europe/London',
          workspaceId: 'ws_1',
          activeWorkspaceId: 'ws_1',
          workspaceRole: 'owner',
          credentialType: 'human_session'
        })
      )
    })
  )

  it.effect('returns active workspace role for OAuth bearer whoami calls', () =>
    Effect.gen(function* () {
      let checkedWorkspaceId: string | undefined

      const context = Context.make(
        WorkspaceAccessService,
        WorkspaceAccessService.of({
          requireWorkspaceMember: (_actor, workspaceId) => {
            checkedWorkspaceId = workspaceId

            return Effect.succeed({ workspaceRole: 'admin' })
          }
        })
      )

      const app = yield* createTestApp({
        context,
        auth: {
          handler: () => new Response('auth'),
          api: {
            getAgentSession: () => Promise.resolve(null),
            oauth2UserInfo: () => Promise.resolve({ sub: 'user_1' }),
            getSession: () => Promise.resolve(null)
          }
        }
      })

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/me?workspaceId=ws_2', {
            headers: { authorization: 'Bearer oauth-token' }
          })
        )
      )

      expect(response.status).toBe(200)
      expect(checkedWorkspaceId).toBe('ws_2')
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toEqual({
          actorType: 'human',
          actorId: 'user_1',
          userId: 'user_1',
          workspaceId: 'ws_2',
          activeWorkspaceId: 'ws_2',
          workspaceRole: 'admin',
          credentialType: 'human_oauth'
        })
      )
    })
  )

  it.effect('issues browser live tokens for workspace members', () =>
    Effect.gen(function* () {
      let checkedWorkspaceId: string | undefined
      let signedPayload: LiveTokenSigningPayload | undefined

      const context = Context.make(
        WorkspaceAccessService,
        WorkspaceAccessService.of({
          requireWorkspaceMember: (_actor, workspaceId) => {
            checkedWorkspaceId = workspaceId

            return Effect.succeed({ workspaceRole: 'owner' })
          }
        })
      )

      const app = yield* createTestApp({
        context,
        auth: {
          handler: () => new Response('auth'),
          api: {
            getSession: () =>
              Promise.resolve({
                user: { id: 'user_1' },
                session: {
                  id: 'auth-session-1',
                  userId: 'user_1',
                  updatedAt: toDate('2026-05-30T12:00:00.000Z'),
                  expiresAt: toDate('2099-01-01T00:00:00.000Z'),
                  activeOrganizationId: 'ws_1'
                }
              }),
            getAgentSession: () => Promise.resolve(null),
            signJWT: ({ body }: { readonly body: { readonly payload: LiveTokenSigningPayload } }) => {
              signedPayload = body.payload

              return Promise.resolve({ token: 'jwt-token' })
            }
          }
        }
      })

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/live-token', {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: 'http://localhost:3010', cookie: 'session=abc' },
            body: encodeJsonStringSync({ workspaceId: 'ws_1', clientInstanceId: 'web-client-1' })
          })
        )
      )

      expect(response.status).toBe(200)
      expect(checkedWorkspaceId).toBe('ws_1')
      const expiration = signedPayload?.exp

      if (!RuntimeType.isNumber(expiration)) throw new Error('Expected a numeric live token expiration')
      expect(expiration).toBeGreaterThan(Math.floor(wallClockMillis() / 1000))
      expect(signedPayload).toMatchObject({
        sub: 'user_1',
        kitmanLiveTokenVersion: 1,
        workspaceId: 'ws_1',
        clientKind: 'web',
        clientInstanceId: 'web-client-1',
        authSessionId: 'auth-session-1',
        sessionGeneration: '2026-05-30T12:00:00.000Z',
        permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
        revocationState: 'active',
        exp: expect.any(Number)
      })
      expect(signedPayload?.permittedScope).not.toHaveProperty('teamTeamIds')
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject({
          token: 'kitman_live_jwt-token',
          workspaceId: 'ws_1',
          clientKind: 'web',
          clientInstanceId: 'web-client-1'
        })
      )
    })
  )

  it.live(
    'issues a real Better Auth cookie and rejects generation-changed and deleted WS sessions',
    () =>
      Effect.gen(function* () {
        const auth = betterAuth({
          baseURL: 'http://127.0.0.1:3000',
          basePath: '/v1/auth',
          secret: 'live-auth-integration-secret-012345678901234567890',
          database: memoryAdapter({ user: [], session: [], account: [], verification: [], jwks: [] }),
          emailAndPassword: { enabled: true },
          plugins: [jwt()]
        })

        const disposed: string[] = []
        // The live watchdog sleeps on this clock, so the test moves it instead of waiting out each interval.
        const clock = yield* TestClock.make()
        yield* clock.setTime(wallClockMillis())

        const context = Context.empty().pipe(
          Context.add(Clock.Clock, clock),
          // SAFETY: test double; only the members this test exercises are provided.
          Context.add(BetterAuthService, { auth } as never),
          Context.add(
            LiveEventService,
            LiveEventService.of({
              append: () => Effect.fail(new TestFailure({ message: 'not used' })),
              replay: () => Effect.succeed([]),
              subscribeWeb: () =>
                Effect.succeed({
                  subscriptionId: `sub-${disposed.length + 1}`,
                  frames: [
                    {
                      kind: 'replay_complete' as const,
                      subscriptionId: `sub-${disposed.length + 1}`,
                      sequence: 1,
                      // SAFETY: test double; only the members this test exercises are provided.
                      scannedThrough: 'opaque-cursor' as never
                    }
                  ],
                  // SAFETY: test double; only the members this test exercises are provided.
                  scannedThrough: 'opaque-cursor' as never,
                  status: () => Effect.succeed({ state: 'active' as const }),
                  dispose: () =>
                    Effect.sync(() => {
                      disposed.push(`sub-${disposed.length + 1}`)
                    })
                }),
              withTransaction: operation =>
                operation({
                  // SAFETY: test double; only the members this test exercises are provided.
                  db: {} as never,
                  append: () => Effect.fail(new TestFailure({ message: 'not used' })),
                  appendMany: () => Effect.fail(new TestFailure({ message: 'not used' }))
                })
            } satisfies LiveEventServiceValue)
          ),
          Context.add(
            WorkspaceAccessService,
            WorkspaceAccessService.of({
              requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'owner' })
            })
          )
        )

        // SAFETY: test double; only the members this test exercises are provided.
        const app = yield* createApp({ context, config: testConfig, auth: auth as never })

        let remoteRoot: Disposable | undefined

        yield* Effect.gen(function* () {
          const port = 3000

          const upgradeResponse = yield* Effect.promise(() =>
            app.handle(new Request(`http://127.0.0.1:${port}/v1/live`, { headers: { upgrade: 'websocket' } }))
          )

          expect(upgradeResponse.status).not.toBe(404)
          // SAFETY: test double; only the members this test exercises are provided.
          const liveWebSocketHandlers = createLiveWebSocketHandlers(Effect.runPromiseWith(context as never))

          const sockets = inProcessRpcSockets(
            liveWebSocketHandlers,
            () => new Request(`http://127.0.0.1:${port}/v1/live`)
          )

          const root = connectKitmanLiveRoot(sockets.protocol)
          remoteRoot = root

          const signUpResponse = yield* Effect.promise(() =>
            app.handle(
              new Request(`http://127.0.0.1:${port}/v1/auth/sign-up/email`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: encodeJsonStringSync({
                  email: 'live-integration@example.com',
                  password: 'password-123',
                  name: 'Live User'
                })
              })
            )
          )

          expect(signUpResponse.status).toBe(200)
          // SAFETY: test double; only the members this test exercises are provided.

          const signUp = (yield* Effect.promise(() => signUpResponse.json())) as {
            readonly user: { readonly id: string }
          }

          const setCookie = signUpResponse.headers.get('set-cookie')
          const cookie = setCookie?.split(';', 1)[0]
          expect(cookie).toMatch(/^better-auth\.session_token=/)

          if (cookie === undefined)
            return yield* new TestFailure({ message: 'Better Auth did not issue a session cookie' })

          const issueResponse = yield* Effect.promise(() =>
            app.handle(
              new Request(`http://127.0.0.1:${port}/v1/live-token`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', origin: 'http://localhost:3010', cookie },
                body: encodeJsonStringSync({ workspaceId: 'ws_1', clientInstanceId: 'integration-web-1' })
              })
            )
          )

          expect(issueResponse.status).toBe(200)
          // SAFETY: test double; only the members this test exercises are provided.
          const issued = (yield* Effect.promise(() => issueResponse.json())) as { readonly token: string }
          expect(issued.token).toMatch(/^kitman_live_/)

          const preAuthenticationContext = yield* Effect.promise(() => auth.$context)
          expect(preAuthenticationContext.version).toBe('1.7.18')

          const preAuthenticationSession = (yield* Effect.promise(() =>
            preAuthenticationContext.internalAdapter.listSessions(signUp.user.id)
          ))[0]

          if (preAuthenticationSession === undefined)
            return yield* new TestFailure({ message: 'Expected Better Auth integration session before WS auth' })
          yield* Effect.promise(() =>
            expect(
              preAuthenticationContext.adapter.findOne({
                model: 'session',
                where: [
                  { field: 'id', value: preAuthenticationSession.id },
                  { field: 'userId', value: signUp.user.id }
                ]
              })
            ).resolves.toMatchObject({ id: preAuthenticationSession.id, userId: signUp.user.id })
          )

          const liveSession = yield* Effect.promise(() =>
            root.authenticate({
              token: issued.token,
              workspaceId: 'ws_1',
              clientKind: 'web',
              clientInstanceId: 'integration-web-1'
            })
          )

          yield* Effect.promise(() =>
            liveSession.subscribeWeb(
              { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
              { deliverFrame: () => Promise.resolve() }
            )
          )

          const authContext = yield* Effect.promise(() => auth.$context)

          const storedSession = (yield* Effect.promise(() =>
            authContext.internalAdapter.listSessions(signUp.user.id)
          ))[0]

          if (storedSession === undefined)
            return yield* new TestFailure({ message: 'Expected Better Auth integration session' })
          yield* Effect.promise(() =>
            authContext.internalAdapter.updateSession(storedSession.token, {
              updatedAt: toDate(storedSession.updatedAt.getTime() + 1_000)
            })
          )
          yield* advanceUntil(clock, () => disposed.includes('sub-1'))
          yield* Effect.promise(() =>
            expect(
              Promise.resolve(liveSession.replayWeb({ scope: { kind: 'workspace', workspaceId: 'ws_1' } }))
            ).rejects.toThrow('Live authorization')
          )

          const secondIssueResponse = yield* Effect.promise(() =>
            app.handle(
              new Request(`http://127.0.0.1:${port}/v1/live-token`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', origin: 'http://localhost:3010', cookie },
                body: encodeJsonStringSync({ workspaceId: 'ws_1', clientInstanceId: 'integration-web-2' })
              })
            )
          )

          expect(secondIssueResponse.status).toBe(200)
          // SAFETY: test double; only the members this test exercises are provided.
          const secondIssued = (yield* Effect.promise(() => secondIssueResponse.json())) as { readonly token: string }

          const secondSession = yield* Effect.promise(() =>
            root.authenticate({
              token: secondIssued.token,
              workspaceId: 'ws_1',
              clientKind: 'web',
              clientInstanceId: 'integration-web-2'
            })
          )

          yield* Effect.promise(() =>
            secondSession.subscribeWeb(
              { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
              { deliverFrame: () => Promise.resolve() }
            )
          )

          const currentSession = (yield* Effect.promise(() =>
            authContext.internalAdapter.listSessions(signUp.user.id)
          ))[0]

          if (currentSession === undefined)
            return yield* new TestFailure({ message: 'Expected refreshed Better Auth integration session' })
          yield* Effect.promise(() => authContext.internalAdapter.deleteSession(currentSession.token))
          yield* advanceUntil(clock, () => disposed.includes('sub-2'))
          yield* Effect.promise(() =>
            expect(
              Promise.resolve(secondSession.replayWeb({ scope: { kind: 'workspace', workspaceId: 'ws_1' } }))
            ).rejects.toThrow('Live authorization')
          )
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              remoteRoot?.[Symbol.dispose]()
            })
          )
        )
      }),
    30_000
  )

  it.effect('exposes agent configuration from Better Auth with request headers', () =>
    Effect.gen(function* () {
      const requestHeaders = new Headers({ authorization: 'Bearer token' })
      let receivedHeaders: Headers | undefined

      const app = yield* createTestApp({
        auth: {
          handler: () => new Response('auth'),
          api: {
            getAgentConfiguration: ({ headers }: { headers: Headers }) => {
              receivedHeaders = headers

              return Promise.resolve({ provider: 'Kitman' })
            }
          }
        }
      })

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/.well-known/agent-configuration', { headers: requestHeaders }))
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual({ provider: 'Kitman' }))
      expect(receivedHeaders?.get('authorization')).toBe('Bearer token')
    })
  )

  it.effect('serves its OpenAPI document as data, with no page to read it on', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp()

      expect((yield* Effect.promise(() => app.handle(new Request('http://localhost/openapi')))).status).toBe(404)
      expect((yield* Effect.promise(() => app.handle(new Request('http://localhost/openapi/json')))).status).toBe(200)
    })
  )

  it.effect('serves an OpenAPI document whose every schema ref resolves', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp()

      const read = () =>
        Effect.promise(() => app.handle(new Request('http://localhost/openapi/json')).then(response => response.text()))

      const text = yield* read()
      const components = RuntimeType.jsonProperty(RuntimeType.toJsonObject(decodeJsonStringSync(text)), 'components')
      const schemas = RuntimeType.isJsonObject(components) ? components.schemas : undefined
      const names = new Set(RuntimeType.isJsonObject(schemas) ? Object.keys(schemas) : [])
      const refs = [...text.matchAll(/"\$ref":"([^"]+)"/g)].map(match => match[1] ?? '')

      expect(refs).toContain('#/components/schemas/LoopStepOutputDataValue')
      expect(text).not.toContain('"$defs"')
      expect(refs.filter(ref => !names.has(ref.replace('#/components/schemas/', '')))).toEqual([])
      expect(text).not.toMatch(/"type":\["string","null"\],"enum":\[[^\]]*"\]/)
      expect(text).toContain('"stored":{"type":["string","null"],"enum":["on","off",null]}')
      expect(yield* read()).toBe(text)
    })
  )

  it.effect('exposes OpenID discovery metadata at the auth issuer path', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp({
        auth: {
          handler: () => new Response('auth'),
          api: {
            getOpenIdConfig: () => Promise.resolve({ issuer: 'http://localhost:3000/v1/auth' })
          }
        }
      })

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/auth/.well-known/openid-configuration'))
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual({ issuer: 'http://localhost:3000/v1/auth' }))
    })
  )

  it.effect('exposes OAuth authorization server metadata at the root well-known path', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp({
        auth: {
          handler: () => new Response('auth'),
          api: {
            getOAuthServerConfig: () => Promise.resolve({ issuer: 'http://localhost:3000/v1/auth' })
          }
        }
      })

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/.well-known/oauth-authorization-server/v1/auth'))
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual({ issuer: 'http://localhost:3000/v1/auth' }))
    })
  )

  it.effect('does not allow credentialed CORS requests when origins are unconfigured', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp()

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/health', {
            method: 'OPTIONS',
            headers: {
              origin: 'https://unconfigured.example',
              'access-control-request-method': 'GET'
            }
          })
        )
      )

      expect(response.headers.get('access-control-allow-origin')).not.toBe('*')
      expect(response.headers.get('access-control-allow-origin')).not.toBe('https://unconfigured.example')
    })
  )

  it.effect('lets the configured web origin cache its preflight for two hours', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp({ config: { ...testConfig, corsOrigins: ['https://kitman.example'] } })

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/tasks/task-1', {
            method: 'OPTIONS',
            headers: {
              origin: 'https://kitman.example',
              'access-control-request-method': 'PATCH',
              'access-control-request-headers': 'content-type'
            }
          })
        )
      )

      expect(response.status).toBe(204)
      expect(response.headers.get('access-control-allow-origin')).toBe('https://kitman.example')
      expect(response.headers.get('access-control-max-age')).toBe('7200')
    })
  )

  it.effect('lists team tasks after checking team content access', () =>
    Effect.gen(function* () {
      let listed: { teamId: string; limit?: number } | undefined

      const context = Context.mergeAll(
        Context.make(
          TaskService,
          TaskService.of({
            list: (teamId, options) => {
              listed = { teamId, ...(options?.limit === undefined ? undefined : { limit: options.limit }) }

              return Effect.succeed({ items: [taskValue()] })
            },
            get: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        ),
        Context.make(
          TeamService,
          TeamService.of({
            listDirectory: () => Effect.fail(new TestFailure({ message: 'not used' })),
            get: () => Effect.succeed(teamValue())
          })
        ),
        Context.make(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' })
          })
        )
      )

      const app = yield* createTestApp({ context })

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/teams/team-1/tasks?limit=10'))
      )

      expect(response.status).toBe(200)
      expect(listed).toEqual({ teamId: 'team-1', limit: 10 })
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject({ items: [{ id: 'task-1', title: 'Wire CLI' }] })
      )
    })
  )

  it.effect('gets task details after checking Workspace membership', () =>
    Effect.gen(function* () {
      const context = Context.mergeAll(
        Context.make(
          TaskService,
          TaskService.of({
            list: () => Effect.fail(new TestFailure({ message: 'not used' })),
            get: () => Effect.succeed(taskValue())
          })
        ),
        Context.make(
          TeamService,
          TeamService.of({
            listDirectory: () => Effect.fail(new TestFailure({ message: 'not used' })),
            get: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        ),
        Context.make(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' })
          })
        )
      )

      const app = yield* createTestApp({ context })

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/tasks/task-1')))

      expect(response.status).toBe(200)
      yield* Effect.promise(() => expect(response.json()).resolves.toMatchObject({ id: 'task-1', title: 'Wire CLI' }))
    })
  )

  it.effect("returns 404 for task details outside the actor's Workspace without leaking existence", () =>
    Effect.gen(function* () {
      const context = Context.mergeAll(
        Context.make(
          TaskService,
          TaskService.of({
            list: () => Effect.fail(new TestFailure({ message: 'not used' })),
            get: () => Effect.succeed(taskValue())
          })
        ),
        Context.make(
          TeamService,
          TeamService.of({
            listDirectory: () => Effect.fail(new TestFailure({ message: 'not used' })),
            get: () => Effect.succeed(teamValue())
          })
        ),
        Context.make(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: () => Effect.fail(new ForbiddenError('Workspace membership required'))
          })
        )
      )

      const app = yield* createTestApp({ context })

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/tasks/task-1')))

      expect(response.status).toBe(404)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject({
          error: { code: 'not_found', message: 'Task not found' }
        })
      )
    })
  )

  it.effect('answers 404 at every endpoint of the old Kit model', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp()

      const statuses = yield* Effect.forEach(
        [
          ['POST', '/workspaces/ws_1/kits'],
          ['GET', '/workspaces/ws_1/kits/catalog/source-1'],
          ['POST', '/workspaces/ws_1/kits/lifecycle/preview'],
          ['POST', '/workspaces/ws_1/kits/lifecycle/apply'],
          ['POST', '/workspaces/ws_1/kits/install'],
          ['GET', '/kits/kit-1'],
          ['PATCH', '/kits/kit-1'],
          ['DELETE', '/kits/kit-1'],
          ['GET', '/teams/team-1/kits'],
          ['POST', '/teams/team-1/kits/kit-1'],
          ['DELETE', '/teams/team-1/kits/kit-1'],
          ['GET', '/workspaces/ws_1/policy-kits'],
          ['POST', '/workspaces/ws_1/policy-kits'],
          ['GET', '/workspaces/ws_1/policy-kits/candidates'],
          ['POST', '/workspaces/ws_1/policy-kits/backfills/preview'],
          ['POST', '/workspaces/ws_1/policy-kits/backfills/backfill-1/apply'],
          ['GET', '/workspaces/ws_1/policy-kits/backfills/backfill-1'],
          ['POST', '/workspaces/ws_1/policy-kits/backfills/backfill-1/cancel'],
          ['PATCH', '/workspaces/ws_1/policy-kits/assignment-1'],
          ['DELETE', '/workspaces/ws_1/policy-kits/assignment-1'],
          ['PUT', '/teams/team-1/policy-kits/assignment-1/opt-out'],
          ['DELETE', '/teams/team-1/policy-kits/assignment-1/opt-out'],
          ['POST', '/teams/team-1/policy-kits/reconcile']
        ] as const,
        ([method, path]) =>
          Effect.promise(() =>
            app.handle(
              new Request(`http://localhost/v1${path}`, {
                method,
                ...(method === 'GET' || method === 'DELETE'
                  ? undefined
                  : { headers: { 'content-type': 'application/json' }, body: '{}' })
              })
            )
          ).pipe(Effect.map(response => `${method} ${path} ${response.status}`))
      )

      expect(statuses.filter(status => !status.endsWith(' 404'))).toEqual([])
    })
  )

  it.effect('returns 404 when a workspace is missing', () =>
    Effect.gen(function* () {
      const context = Context.make(
        WorkspaceService,
        WorkspaceService.of({
          list: () => Effect.fail(new TestFailure({ message: 'not used' })),
          create: () => Effect.fail(new TestFailure({ message: 'not used' })),
          get: () => Effect.fail(new NotFoundError('Workspace not found')),
          update: () => Effect.fail(new TestFailure({ message: 'not used' })),
          setActive: () => Effect.fail(new TestFailure({ message: 'not used' })),
          agentFeedback: () => Effect.fail(new TestFailure({ message: 'not used' })),
          setAgentFeedback: () => Effect.fail(new TestFailure({ message: 'not used' })),
          delete: () => Effect.fail(new TestFailure({ message: 'not used' }))
        })
      )

      const app = yield* createTestApp({ context })

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/workspaces/missing')))

      expect(response.status).toBe(404)
      yield* Effect.promise(() => expect(response.json()).resolves.toMatchObject({ error: { code: 'not_found' } }))
    })
  )

  it.effect('returns 403 when workspace membership is missing', () =>
    Effect.gen(function* () {
      const context = Context.make(
        WorkspaceService,
        WorkspaceService.of({
          list: () => Effect.fail(new TestFailure({ message: 'not used' })),
          create: () => Effect.fail(new TestFailure({ message: 'not used' })),
          get: () => Effect.fail(new ForbiddenError('Workspace membership required')),
          update: () => Effect.fail(new TestFailure({ message: 'not used' })),
          setActive: () => Effect.fail(new TestFailure({ message: 'not used' })),
          agentFeedback: () => Effect.fail(new TestFailure({ message: 'not used' })),
          setAgentFeedback: () => Effect.fail(new TestFailure({ message: 'not used' })),
          delete: () => Effect.fail(new TestFailure({ message: 'not used' }))
        })
      )

      const app = yield* createTestApp({ context })

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/workspaces/ws_1')))

      expect(response.status).toBe(403)
      yield* Effect.promise(() => expect(response.json()).resolves.toMatchObject({ error: { code: 'forbidden' } }))
    })
  )

  it.effect('requires workspace membership before listing teams', () =>
    Effect.gen(function* () {
      let listed = false

      const context = Context.merge(
        Context.make(
          TeamService,
          TeamService.of({
            listDirectory: () => {
              listed = true

              return Effect.succeed([])
            },
            get: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        ),
        Context.make(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: () => Effect.fail(new ForbiddenError('Workspace membership required'))
          })
        )
      )

      const app = yield* createTestApp({ context })

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/workspaces/ws_1/teams')))

      expect(response.status).toBe(403)
      expect(listed).toBe(false)
    })
  )

  it.effect('requires workspace membership before creating teams', () =>
    Effect.gen(function* () {
      const context = Context.make(
        WorkspaceAccessService,
        WorkspaceAccessService.of({
          requireWorkspaceMember: () => Effect.fail(new ForbiddenError('Workspace membership required'))
        })
      )

      const app = yield* createTestApp({ context })

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/teams', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ name: 'Private Team' })
          })
        )
      )

      expect(response.status).toBe(403)
    })
  )

  it.effect('lists Kitman workspaces through the workspace service', () =>
    Effect.gen(function* () {
      const context = Context.make(
        WorkspaceService,
        WorkspaceService.of({
          list: () =>
            Effect.succeed({
              items: [
                {
                  id: 'ws_1',
                  name: 'Demo',
                  slug: 'demo',
                  plan: 'free',
                  createdAt: toIso(0),
                  updatedAt: toIso(0)
                }
              ]
            }),
          create: () => Effect.fail(new TestFailure({ message: 'not used' })),
          get: () => Effect.fail(new TestFailure({ message: 'not used' })),
          update: () => Effect.fail(new TestFailure({ message: 'not used' })),
          setActive: () => Effect.undefined,
          agentFeedback: () => Effect.fail(new TestFailure({ message: 'not used' })),
          setAgentFeedback: () => Effect.fail(new TestFailure({ message: 'not used' })),
          delete: () => Effect.fail(new TestFailure({ message: 'not used' }))
        })
      )

      const app = yield* createTestApp({ context })

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/workspaces')))

      expect(response.status).toBe(200)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject({ items: [{ id: 'ws_1', slug: 'demo' }] })
      )
    })
  )

  it.effect('creates Kitman workspaces through the workspace service', () =>
    Effect.gen(function* () {
      let receivedName: string | undefined
      let receivedSlug: string | undefined

      const context = Context.make(
        WorkspaceService,
        WorkspaceService.of({
          list: () => Effect.fail(new TestFailure({ message: 'not used' })),
          create: (_actor, input) => {
            receivedName = input.name
            receivedSlug = input.slug

            return Effect.succeed({
              id: 'ws_2',
              name: input.name,
              slug: input.slug ?? 'demo',
              plan: 'free',
              createdAt: toIso(0),
              updatedAt: toIso(0)
            })
          },
          get: () => Effect.fail(new TestFailure({ message: 'not used' })),
          update: () => Effect.fail(new TestFailure({ message: 'not used' })),
          setActive: () => Effect.undefined,
          agentFeedback: () => Effect.fail(new TestFailure({ message: 'not used' })),
          setAgentFeedback: () => Effect.fail(new TestFailure({ message: 'not used' })),
          delete: () => Effect.fail(new TestFailure({ message: 'not used' }))
        })
      )

      const app = yield* createTestApp({ context })

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ name: 'Demo', slug: 'demo' })
          })
        )
      )

      expect(response.status).toBe(200)
      expect(receivedName).toBe('Demo')
      expect(receivedSlug).toBe('demo')
      yield* Effect.promise(() => expect(response.json()).resolves.toMatchObject({ id: 'ws_2', slug: 'demo' }))
    })
  )

  it.effect('gets Kitman workspaces through the workspace service', () =>
    Effect.gen(function* () {
      let receivedWorkspaceId: string | undefined

      const context = Context.make(
        WorkspaceService,
        WorkspaceService.of({
          list: () => Effect.fail(new TestFailure({ message: 'not used' })),
          create: () => Effect.fail(new TestFailure({ message: 'not used' })),
          get: (_actor, workspaceId) => {
            receivedWorkspaceId = workspaceId

            return Effect.succeed({
              id: 'ws_1',
              name: 'Demo',
              slug: 'demo',
              plan: 'free',
              createdAt: toIso(0),
              updatedAt: toIso(0)
            })
          },
          update: () => Effect.fail(new TestFailure({ message: 'not used' })),
          setActive: () => Effect.undefined,
          agentFeedback: () => Effect.fail(new TestFailure({ message: 'not used' })),
          setAgentFeedback: () => Effect.fail(new TestFailure({ message: 'not used' })),
          delete: () => Effect.fail(new TestFailure({ message: 'not used' }))
        })
      )

      const app = yield* createTestApp({ context })

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/workspaces/ws_1')))

      expect(response.status).toBe(200)
      expect(receivedWorkspaceId).toBe('ws_1')
      yield* Effect.promise(() => expect(response.json()).resolves.toMatchObject({ id: 'ws_1', slug: 'demo' }))
    })
  )

  it.effect('refuses anyone a model routing policy that accepts a provider not on the list', () =>
    Effect.gen(function* () {
      const accepted: WorkspaceUpdate[] = []

      const context = Context.make(
        WorkspaceService,
        WorkspaceService.of({
          list: () => Effect.fail(new TestFailure({ message: 'not used' })),
          create: () => Effect.fail(new TestFailure({ message: 'not used' })),
          get: () => Effect.fail(new TestFailure({ message: 'not used' })),
          update: (_actor, _workspaceId, input) => {
            accepted.push(input)

            return Effect.succeed({
              id: 'ws_1',
              name: 'Demo',
              slug: 'demo',
              plan: 'free',
              createdAt: toIso(0),
              updatedAt: toIso(0)
            })
          },
          setActive: () => Effect.undefined,
          agentFeedback: () => Effect.fail(new TestFailure({ message: 'not used' })),
          setAgentFeedback: () => Effect.fail(new TestFailure({ message: 'not used' })),
          delete: () => Effect.fail(new TestFailure({ message: 'not used' }))
        })
      )

      const app = yield* createTestApp({ context })

      const accept = (provider: string) =>
        Effect.promise(() =>
          app.handle(
            new Request('http://localhost/v1/workspaces/ws_1', {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: encodeJsonStringSync({ modelRouting: { acceptedProviders: [provider] } })
            })
          )
        )

      const refused = yield* accept('opencode/openrouter')

      expect(refused.status).toBe(400)
      yield* Effect.promise(() => expect(refused.json()).resolves.toMatchObject({ error: { code: 'validation' } }))
      expect(accepted).toEqual([])

      expect((yield* accept('opencode/google-ai-plan')).status).toBe(200)
      expect(accepted).toEqual([{ modelRouting: { acceptedProviders: ['opencode/google-ai-plan'] } }])
    })
  )

  it.effect('sets the active Kitman workspace through the workspace service', () =>
    Effect.gen(function* () {
      let receivedWorkspaceId: string | undefined
      let receivedCookie: string | null | undefined

      const context = Context.make(
        WorkspaceService,
        WorkspaceService.of({
          list: () => Effect.fail(new TestFailure({ message: 'not used' })),
          create: () => Effect.fail(new TestFailure({ message: 'not used' })),
          get: () => Effect.fail(new TestFailure({ message: 'not used' })),
          update: () => Effect.fail(new TestFailure({ message: 'not used' })),
          setActive: (_actor, workspaceId, headers) => {
            receivedWorkspaceId = workspaceId
            receivedCookie = headers.get('cookie')

            return Effect.undefined
          },
          agentFeedback: () => Effect.fail(new TestFailure({ message: 'not used' })),
          setAgentFeedback: () => Effect.fail(new TestFailure({ message: 'not used' })),
          delete: () => Effect.fail(new TestFailure({ message: 'not used' }))
        })
      )

      const app = yield* createTestApp({ context })

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/use', {
            method: 'POST',
            headers: { origin: 'http://localhost:3010', cookie: 'session=abc' }
          })
        )
      )

      expect(response.status).toBe(200)
      expect(receivedWorkspaceId).toBe('ws_1')
      expect(receivedCookie).toBe('session=abc')
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual({ ok: true }))
    })
  )

  it.effect('serves no sign-in page of its own; the web signs people in', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp()

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/sign-in?oauth_query=signed-query'))
      )

      expect(response.status).toBe(404)
    })
  )

  it.effect('lists the sign-in providers the deployment configures, without a session', () =>
    Effect.gen(function* () {
      const providers = (config: AppConfigValue) =>
        createTestApp({ config }).pipe(
          Effect.flatMap(app =>
            Effect.promise(() => app.handle(new Request('http://localhost/v1/sign-in-providers')).then(r => r.json()))
          )
        )

      expect(yield* providers(testConfig)).toEqual({ providers: ['github'] })
      expect(yield* providers(localAuthTestConfig)).toEqual({ providers: [] })
      expect(
        yield* providers({
          ...localAuthTestConfig,
          gitlabClientId: 'gitlab-client-id',
          gitlabClientSecret: Redacted.make('gitlab-client-secret')
        })
      ).toEqual({ providers: ['gitlab'] })
    })
  )

  it.effect('serves a minimal oauth consent page without product UI', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp()

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/oauth/consent')))
      const html = yield* Effect.promise(() => response.text())

      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/html')
      expect(html).toContain('Authorize Kitman CLI')
      expect(html).not.toContain('Tasks')
    })
  )

  it.effect('preserves oauth consent parameters for the Better Auth consent endpoint', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp()

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request(
            'http://localhost/oauth/consent?code=abc&client_id=kitman-cli&scope=openid%20kitman%3Acli&oauth_query=signed-query'
          )
        )
      )

      const html = yield* Effect.promise(() => response.text())

      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/html')
      expect(html).toContain('action="/v1/auth/oauth2/consent"')
      expect(html).toContain('<input type="hidden" name="code" value="abc">')
      expect(html).toContain('<input type="hidden" name="client_id" value="kitman-cli">')
      expect(html).toContain('<input type="hidden" name="scope" value="openid kitman:cli">')
      expect(html).toContain('<input type="hidden" name="oauth_query" value="signed-query">')
    })
  )

  it.effect('consent approval submits JSON and follows the Better Auth redirect URL', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp()

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request(
            'http://localhost/oauth/consent?code=abc&client_id=kitman-cli&scope=openid%20kitman%3Acli&oauth_query=signed-query'
          )
        )
      )

      const html = yield* Effect.promise(() => response.text())

      expect(response.status).toBe(200)

      const { assignedUrls, fetchCalls } = yield* submitInlineScript(html, {
        elements: {
          namedItem: (name: string) => {
            const values = new Map([
              ['scope', 'openid kitman:cli'],
              ['oauth_query', 'signed-query']
            ])

            return { value: values.get(name) ?? '' }
          }
        }
      })

      expect(fetchCalls).toHaveLength(1)
      expect(fetchCalls[0]?.url).toBe('/v1/auth/oauth2/consent')
      expect(fetchCalls[0]?.init.method).toBe('POST')
      expect(fetchCalls[0]?.init.headers).toEqual({ 'content-type': 'application/json' })
      expect(decodeJsonStringSync(fetchCalls[0]?.init.body ?? '')).toEqual({
        accept: true,
        scope: 'openid kitman:cli',
        oauth_query: 'signed-query'
      })
      expect(assignedUrls).toEqual(['kitman://oauth/callback?code=abc'])
    })
  )

  it('caps request bodies at 32 MB, or the asset maximum when uploads come through the API', () => {
    expect(maxRequestBodySize({ provider: 's3', maxBytes: 100 * 1024 * 1024 })).toBe(32 * 1024 * 1024)
    expect(maxRequestBodySize({ provider: 'local', maxBytes: 100 * 1024 * 1024 })).toBe(100 * 1024 * 1024)
    expect(maxRequestBodySize({ provider: 'local', maxBytes: 1024 })).toBe(32 * 1024 * 1024)
  })
})

describe('Agent Auth capability execution', () => {
  it.effect("acts as the actor Kitman's rows give the session, never its metadata", () =>
    Effect.gen(function* () {
      const dispatched: unknown[] = []

      const context = Context.make(
        AgentBindings,
        AgentBindings.of({
          holdsRunner: () => Effect.succeed(true),
          find: () => Effect.succeed({ workspaceId: 'ws_bound' })
        })
      ).pipe(
        Context.add(
          AgentToolService,
          AgentToolService.of({
            dispatch: actor => Effect.map(CurrentWork, work => (dispatched.push([work, actor]), { items: [] }))
          })
        )
      )

      yield* createTestApp({ context })
      const onExecute = createAgentAuthOnExecute()

      yield* Effect.promise(() =>
        expect(
          onExecute({
            capability: 'kitman_get_task',
            arguments: {},
            agentSession: {
              agent: {
                id: 'agent-1',
                mode: 'autonomous',
                metadata: { workspaceId: 'ws_other', workspaceRole: 'owner', runnerId: 'runner-1' }
              }
            }
          })
        ).resolves.toEqual({ items: [] })
      )
      expect(dispatched).toEqual([
        [
          'agent tool call kitman_get_task',
          {
            actorType: 'agent',
            actorId: 'agent-1',
            agentId: 'agent-1',
            credentialType: 'agent_auth',
            workspaceId: 'ws_bound',
            activeWorkspaceId: 'ws_bound'
          }
        ]
      ])

      yield* Effect.promise(() =>
        expect(onExecute({ capability: 'kitman_get_task', arguments: {}, agentSession: {} })).rejects.toMatchObject({
          body: { error: 'invalid_agent_session', message: 'Agent session could not be resolved' },
          statusCode: 401
        })
      )
      expect(dispatched).toHaveLength(1)
    })
  )
})
