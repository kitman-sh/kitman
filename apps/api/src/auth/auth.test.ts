import * as Effect from 'effect/Effect'
import * as RuntimeType from '@kitman/core/runtime-type'
import { describe, expect, test, it } from '@effect/vitest'
import { Pool } from 'pg'
import { APIError } from 'better-auth/api'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { betterAuth } from 'better-auth/minimal'
import {
  createAuth,
  createAgentAuthOnExecute,
  createAgentAuthPluginOptions,
  createAuthOptions,
  createBetterAuthDb,
  createCliOAuthClientValues,
  createCliOAuthProviderOptions
} from './auth'
import { NotFoundError } from '../http-error'
import { encodeJsonStringSync } from '@kitman/core/json'

const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('Better Auth database adapter', () => {
  it.effect('uses a standard node-postgres Drizzle database', () =>
    Effect.gen(function* () {
      const db = createBetterAuthDb('postgres://kitman:kitman@localhost:5432/kitman')

      createAuth({
        db,
        secret: 'test-only-better-auth-secret',
        baseURL: 'http://localhost:3000'
      })

      expect(db.$client).toBeInstanceOf(Pool)
      expect(db.$client.options.max).toBe(10)
      expect(db.$client.options.connectionTimeoutMillis).toBe(5_000)
      expect(db.$client.options.options).toBe(
        '-c jit=off -c statement_timeout=15000 -c lock_timeout=5000 -c idle_in_transaction_session_timeout=30000'
      )
      yield* Effect.promise(() => db.$client.end())
    })
  )

  it.effect('configures Better Auth to generate raw uuidv7 IDs', () =>
    Effect.gen(function* () {
      const db = createBetterAuthDb('postgres://kitman:kitman@localhost:5432/kitman')

      try {
        const options = createAuthOptions({
          db,
          secret: 'test-only-better-auth-secret',
          baseURL: 'http://localhost:3000'
        })

        const generatedId = options.advanced.database.generateId()

        expect(generatedId).toMatch(UUID_V7_PATTERN)
        expect(generatedId).not.toContain('_')
      } finally {
        yield* Effect.promise(() => db.$client.end())
      }
    })
  )
})

describe('Better Auth session cookie domain', () => {
  const sessionCookie = (cookieDomain: string | undefined) =>
    Effect.gen(function* () {
      const auth = betterAuth({
        ...createAuthOptions({
          // SAFETY: test double; the memory adapter below replaces it.
          db: {} as never,
          secret: 'x'.repeat(32),
          baseURL: 'https://api.kitman.sh',
          ...(cookieDomain === undefined ? undefined : { cookieDomain })
        }),
        database: memoryAdapter({ user: [], session: [], account: [], verification: [] })
      })

      const signedUp = yield* Effect.promise(() =>
        auth.api.signUpEmail({
          body: { email: 'cookie@example.com', password: 'correct-horse-battery', name: 'Cookie' },
          returnHeaders: true
        })
      )

      return signedUp.headers.getSetCookie().find(cookie => cookie.includes('session_token=')) ?? ''
    })

  it.effect('scopes the session cookie to the configured domain', () =>
    Effect.gen(function* () {
      expect(yield* sessionCookie('kitman.sh')).toMatch(/;\s*Domain=kitman\.sh(;|$)/i)
    })
  )

  it.effect('sets no Domain attribute when no domain is configured', () =>
    Effect.gen(function* () {
      for (const cookieDomain of [undefined, '']) {
        const cookie = yield* sessionCookie(cookieDomain)

        expect(cookie).toContain('session_token=')
        expect(cookie).not.toMatch(/Domain=/i)
      }
    })
  )
})

describe('signing up with a password', () => {
  const signUpAt = (config: { readonly passwordSignUp?: boolean }) => {
    const auth = betterAuth({
      ...createAuthOptions({
        // SAFETY: test double; the memory adapter below replaces it.
        db: {} as never,
        secret: 'x'.repeat(32),
        baseURL: 'https://api.kitman.example',
        ...config
      }),
      database: memoryAdapter({ user: [], session: [], account: [], verification: [] })
    })

    const post = (path: string, body: Record<string, string>) =>
      Effect.promise(() =>
        auth.handler(
          new Request(`https://api.kitman.example/v1/auth${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync(body)
          })
        )
      )

    return { auth, post }
  }

  const person = { email: 'someone@example.com', password: 'correct-horse-battery', name: 'Someone' }

  it.effect('is refused unless the deployment asks for it, and leaves accounts that have a password', () =>
    Effect.gen(function* () {
      const { auth, post } = signUpAt({})

      expect((yield* post('/sign-up/email', person)).status).toBe(404)

      yield* Effect.promise(() => auth.api.signUpEmail({ body: person }))
      expect((yield* post('/sign-in/email', { email: person.email, password: person.password })).status).toBe(200)
    })
  )

  it.effect('works where the deployment asks for it', () =>
    Effect.gen(function* () {
      expect((yield* signUpAt({ passwordSignUp: true }).post('/sign-up/email', person)).status).toBe(200)
    })
  )
})

describe('Better Auth CLI OAuth configuration', () => {
  test('configures GitHub social login for browser CLI auth', () => {
    const options = createAuthOptions({
      // SAFETY: test double; only the members this test exercises are provided.
      db: {} as never,
      secret: 'x'.repeat(32),
      baseURL: 'http://localhost:3000',
      githubClientId: 'github-client-id',
      githubClientSecret: 'github-client-secret'
    })

    expect(options.socialProviders).toEqual({
      github: {
        clientId: 'github-client-id',
        clientSecret: 'github-client-secret',
        mapProfileToUser: expect.any(Function)
      }
    })
  })

  test.each([
    { environment: 'nothing configured', config: {}, providers: undefined },
    {
      environment: 'GitHub only',
      config: { githubClientId: 'gh-id', githubClientSecret: 'gh-secret' },
      providers: { github: { clientId: 'gh-id', clientSecret: 'gh-secret', mapProfileToUser: expect.any(Function) } }
    },
    {
      environment: 'GitLab.com only',
      config: { gitlabClientId: 'gl-id', gitlabClientSecret: 'gl-secret' },
      providers: { gitlab: { clientId: 'gl-id', clientSecret: 'gl-secret', mapProfileToUser: expect.any(Function) } }
    },
    {
      environment: 'a self-managed GitLab',
      config: { gitlabClientId: 'gl-id', gitlabClientSecret: 'gl-secret', gitlabBaseUrl: 'https://gitlab.example.com' },
      providers: {
        gitlab: {
          clientId: 'gl-id',
          clientSecret: 'gl-secret',
          issuer: 'https://gitlab.example.com',
          mapProfileToUser: expect.any(Function)
        }
      }
    },
    {
      environment: 'both',
      config: {
        githubClientId: 'gh-id',
        githubClientSecret: 'gh-secret',
        gitlabClientId: 'gl-id',
        gitlabClientSecret: 'gl-secret'
      },
      providers: {
        github: { clientId: 'gh-id', clientSecret: 'gh-secret', mapProfileToUser: expect.any(Function) },
        gitlab: { clientId: 'gl-id', clientSecret: 'gl-secret', mapProfileToUser: expect.any(Function) }
      }
    },
    { environment: 'a GitLab id without its secret', config: { gitlabClientId: 'gl-id' }, providers: undefined }
  ])('enables the social sign-in providers configured: $environment', ({ config, providers }) => {
    const options = createAuthOptions({
      // SAFETY: test double; only the members this test exercises are provided.
      db: {} as never,
      secret: 'x'.repeat(32),
      baseURL: 'http://localhost:3000',
      ...config
    })

    expect(options.socialProviders).toEqual(providers)
  })

  test('trusts the attention origin when it is served separately from the API', () => {
    const options = createAuthOptions({
      // SAFETY: test double; only the members this test exercises are provided.
      db: {} as never,
      secret: 'x'.repeat(32),
      baseURL: 'http://localhost:3002',
      trustedOrigins: ['http://localhost:3010', 'http://localhost:8080', 'http://localhost:3010']
    })

    expect(options.trustedOrigins).toEqual(['http://localhost:3010', 'http://localhost:8080'])
  })

  test('trusts the origin of a web app served below the root, and signs people in below it', () => {
    const config = {
      // SAFETY: test double; only the members this test exercises are provided.
      db: {} as never,
      secret: 'x'.repeat(32),
      baseURL: 'https://api.kitman.example',
      webAppUrl: 'https://kitman.example/app',
      trustedOrigins: ['https://kitman.example/app']
    }

    expect(createAuthOptions(config).trustedOrigins).toEqual(['https://kitman.example'])
    expect(createCliOAuthProviderOptions(config).loginPage).toBe('https://kitman.example/app/login')
  })

  test('omits redundant auth base URL from trusted origins', () => {
    const options = createAuthOptions({
      // SAFETY: test double; only the members this test exercises are provided.
      db: {} as never,
      secret: 'x'.repeat(32),
      baseURL: 'http://localhost:3002',
      trustedOrigins: [' http://localhost:3002 ', '  ']
    })

    expect(options.trustedOrigins).toBeUndefined()
  })

  test('configures the first-party CLI OAuth provider client', () => {
    const options = createCliOAuthProviderOptions({
      cliOauthClientId: 'custom-cli',
      baseURL: 'http://localhost:3000',
      webAppUrl: 'http://localhost:3010'
    })

    expect(options.loginPage).toBe('http://localhost:3010/login')
    expect(options.consentPage).toBe('/oauth/consent')
    expect(options.scopes).toEqual(['openid', 'profile', 'email', 'offline_access', 'kitman:cli'])
    expect(options.cachedTrustedClients).toEqual(new Set(['custom-cli']))
    expect(options.refreshTokenReuseInterval).toBe(60)
    expect(options.accessTokenExpiresIn).toBe(28_800)
  })

  test('enables Better Auth session cookie caching', () => {
    const options = createAuthOptions({
      // SAFETY: test double; only the members this test exercises are provided.
      db: {} as never,
      secret: 'x'.repeat(32),
      baseURL: 'http://localhost:3000'
    })

    expect(options.session).toEqual({
      cookieCache: {
        enabled: true,
        maxAge: 300
      }
    })
  })

  test('provisions a public native CLI OAuth client', () => {
    expect(createCliOAuthClientValues({ cliOauthClientId: 'custom-cli' })).toMatchObject({
      clientId: 'custom-cli',
      name: 'Kitman CLI',
      redirectUris: ['http://127.0.0.1/auth/callback'],
      tokenEndpointAuthMethod: 'none',
      grantTypes: ['authorization_code', 'refresh_token'],
      responseTypes: ['code'],
      public: true,
      type: 'native',
      requirePKCE: true,
      scopes: ['openid', 'profile', 'email', 'offline_access', 'kitman:cli']
    })
  })
})

describe('Agent Auth capability execution bridge', () => {
  const delegatedAgentSession = {
    user: { id: 'user-1' },
    agent: { id: 'agent-1', name: 'OpenCode', mode: 'delegated', metadata: { workspaceId: 'ws_1' } }
  }

  test('exposes Kitman capabilities with an onExecute handler', () => {
    const options = createAgentAuthPluginOptions(() => undefined)

    expect(options.capabilities.map(capability => capability.name)).toContain('kitman_get_task')
    expect(RuntimeType.kindOf(options.onExecute)).toBe('function')
  })

  it.effect('hands the Agent Auth session to the configured executor', () =>
    Effect.gen(function* () {
      const calls: unknown[] = []

      const onExecute = createAgentAuthOnExecute(() => input => {
        calls.push(input)

        return Promise.resolve({ ok: true })
      })

      const input = {
        capability: 'kitman_get_task',
        arguments: { taskId: 'task-1' },
        agentSession: delegatedAgentSession
      }

      yield* Effect.promise(() => expect(onExecute(input)).resolves.toEqual({ ok: true }))
      expect(calls).toEqual([input])
    })
  )

  it.effect('rejects execution when the API boundary has not installed an executor', () =>
    Effect.gen(function* () {
      const onExecute = createAgentAuthOnExecute(() => undefined)

      yield* Effect.promise(() =>
        expect(
          onExecute({ capability: 'kitman_get_task', arguments: {}, agentSession: delegatedAgentSession })
        ).rejects.toMatchObject({ body: { error: 'agent_tool_executor_unavailable' }, statusCode: 503 })
      )
    })
  )

  it.effect('maps expected service errors to stable capability errors', () =>
    Effect.gen(function* () {
      const onExecute = createAgentAuthOnExecute(() => () => Promise.reject(new NotFoundError('Task not found')))

      yield* Effect.promise(() =>
        expect(
          onExecute({ capability: 'kitman_get_task', arguments: {}, agentSession: delegatedAgentSession })
        ).rejects.toMatchObject({ body: { error: 'not_found', message: 'Task not found' }, statusCode: 404 })
      )
      yield* Effect.promise(() =>
        expect(
          onExecute({ capability: 'kitman_get_task', arguments: {}, agentSession: delegatedAgentSession })
        ).rejects.toThrow(APIError)
      )
    })
  )

  it.effect('maps unexpected executor errors without leaking details', () =>
    Effect.gen(function* () {
      const onExecute = createAgentAuthOnExecute(
        () => () => Promise.reject(new Error('database password leaked in stack'))
      )

      yield* Effect.promise(() =>
        expect(
          onExecute({ capability: 'kitman_get_task', arguments: {}, agentSession: delegatedAgentSession })
        ).rejects.toMatchObject({
          body: {
            error: 'agent_tool_execution_failed',
            message: 'Agent capability execution failed'
          },
          statusCode: 500
        })
      )
    })
  )
})
