import { githubAgentPermissions } from '@kitman/core'
import { decodeJsonStringSync } from '@kitman/core/json'
import { toDate, toIso } from '@kitman/core/time'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as TestClock from 'effect/testing/TestClock'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import { describe, expect, test, it } from '@effect/vitest'
import { withFakeFetch } from '../test/fake-fetch'
import {
  bindingWebhooks,
  forgeApiBase,
  forgeCapabilities,
  forgeProviderAccess,
  toConnection,
  validateProviderAuth
} from './forge-connection.service'
import { forgeFetch, forgeHttpClient, forgeJson, HostResolver, withForgeTls } from './forge-http'
import { ForgeProviderError } from '@kitman/application'
import type { ForgeProvider } from 'forges'
import { forgeProvider, type KitmanForge } from '../forge-gateway/provider'
import { discoverGroups, discoverRepositories, groupRepositories } from '../forge-gateway/repositories'
import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Redacted from 'effect/Redacted'
import type { integrations } from '@kitman/db'
import type { JsonValue } from '@kitman/core/runtime-type'
import { AppConfig } from '../infra/config'
import { Db } from '../infra/db'
import { ForgeConnectionService, ForgeConnectionServiceLive } from './forge-connection.service'
import { CredentialEncryptionService } from './credential-encryption.service'

const answering = Effect.provideService(HostResolver, () => Effect.succeed(['93.184.215.14']))

const withPrivateHosts = (hosts: string) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ KITMAN_FORGE_PRIVATE_HOSTS: hosts })))

describe('bindingWebhooks', () => {
  test("reads only the connection's own webhooks, and an active one outweighs any missing", () => {
    expect(bindingWebhooks('fc-1', [])).toBe('none')
    expect(bindingWebhooks('fc-1', [{ connectionId: 'fc-2', status: 'active' }])).toBe('none')
    expect(bindingWebhooks('fc-1', [{ connectionId: 'fc-1', status: 'unavailable' }])).toBe('none')
    expect(bindingWebhooks('fc-1', [{ connectionId: 'fc-1', status: 'missing' }])).toBe('missing')
    expect(
      bindingWebhooks('fc-1', [
        { connectionId: 'fc-1', status: 'missing' },
        { connectionId: 'fc-1', status: 'active' }
      ])
    ).toBe('active')
  })
})

describe('toConnection', () => {
  const row = (makesRunnerTokens: boolean | null): typeof integrations.$inferSelect => ({
    id: 'fc-1',
    workspaceId: 'workspace-1',
    provider: 'gitlab',
    connectionKey: '7',
    status: 'connected',
    encryptedCredentialsJson: null,
    settingsJson: { host: 'gitlab.com', authKind: 'gitlab_oauth' },
    connectedAt: null,
    disconnectedAt: null,
    makesRunnerTokens,
    runnerTokenNoticeDue: false,
    runnerTokenGraceEndsAt: null,
    createdAt: toDate(0),
    updatedAt: toDate(0)
  })

  test('says whether a GitLab makes Runners tokens only once its version was read', () => {
    expect(toConnection(row(true)).makesRunnerTokens).toBe(true)
    expect(toConnection(row(false)).makesRunnerTokens).toBe(false)
    expect(toConnection(row(null))).not.toHaveProperty('makesRunnerTokens')
  })
})

describe('forgeCapabilities', () => {
  test('grants GitHub App capabilities only for a concrete installation', () => {
    expect(forgeCapabilities({ authKind: 'github_app' })).toEqual([])
    expect(forgeCapabilities({ authKind: 'github_app', installationId: '42' })).toEqual([])
    expect(
      forgeCapabilities({
        authKind: 'github_app',
        installationId: '42',
        scopes: ['contents:write', 'pull_requests:write', 'checks:write', 'webhooks:write']
      })
    ).toEqual([
      'repository_read',
      'repository_write',
      'change_request_read',
      'change_request_write',
      'check_write',
      'webhook_manage'
    ])
  })

  test('normalizes GitLab scopes and fails closed for unknown scopes', () => {
    expect(forgeCapabilities({ authKind: 'gitlab_personal_access_token', scopes: ['unknown'] })).toEqual([])
    expect(forgeCapabilities({ authKind: 'gitlab_group_token', scopes: ['read_repository'] })).toEqual([
      'repository_read',
      'change_request_read'
    ])
    expect(forgeCapabilities({ authKind: 'gitlab_project_token', scopes: ['api'] })).toEqual([
      'repository_read',
      'change_request_read',
      'repository_write',
      'change_request_write',
      'check_write',
      'webhook_manage'
    ])
  })
})

describe('repository discovery', () => {
  test('uses declared cloud and self-managed API bases', () => {
    expect(forgeApiBase('github', 'github.com')).toBe('https://api.github.com')
    expect(forgeApiBase('github', 'github.enterprise.example')).toBe('https://github.enterprise.example/api/v3')
    expect(forgeApiBase('gitlab', 'gitlab.com')).toBe('https://gitlab.com/api/v4')
    expect(forgeApiBase('gitlab', 'gitlab.enterprise.example')).toBe('https://gitlab.enterprise.example/api/v4')
  })

  test('takes a self-managed host with no self-asserted ownership, and only a KITMAN_FORGE_CA_ CA reference', () => {
    const input = {
      provider: 'gitlab' as const,
      host: 'gitlab.enterprise.example',
      authKind: 'gitlab_personal_access_token' as const,
      accessToken: 'token'
    }

    expect(() => validateProviderAuth(input)).not.toThrow()
    expect(() => validateProviderAuth({ ...input, tls: { customCaRef: 'KITMAN_FORGE_CA_ENTERPRISE' } })).not.toThrow()
    expect(() => validateProviderAuth({ ...input, tls: { customCaRef: 'KITMAN_SECRET_KEYRING' } })).toThrow(
      'CUSTOM_CA_REF_INVALID'
    )
    expect(() => validateProviderAuth({ ...input, host: '127.0.0.1' })).toThrow('LOOPBACK_FORBIDDEN')
  })

  it.effect('resolves custom CA references into verified provider fetches without exposing CA contents', () =>
    Effect.gen(function* () {
      const fetcher = withFakeFetch(() => Response.json({}))
      const projects = HttpClientRequest.get('https://gitlab.enterprise.example/api/v4/projects')

      yield* forgeJson(projects, status => `failed ${status}`).pipe(
        withForgeTls({ customCaRef: 'KITMAN_FORGE_CA_ENTERPRISE' }),
        fetcher.provide,
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ KITMAN_FORGE_CA_ENTERPRISE: '-----BEGIN CERTIFICATE-----\nfixture' })
          )
        )
      )
      expect(fetcher.calls[0]).toMatchObject({
        url: 'https://gitlab.enterprise.example/api/v4/projects',
        init: { tls: { ca: expect.stringContaining('BEGIN CERTIFICATE'), rejectUnauthorized: true } }
      })

      const missing = yield* Effect.flip(
        forgeJson(projects, status => `failed ${status}`).pipe(
          withForgeTls({ customCaRef: 'KITMAN_FORGE_CA_MISSING' }),
          fetcher.provide,
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({})))
        )
      )

      expect(missing.message).toContain('unavailable')

      const outsidePrefix = yield* Effect.flip(
        forgeJson(projects, status => `failed ${status}`).pipe(
          withForgeTls({ customCaRef: 'KITMAN_SECRET_KEYRING' }),
          fetcher.provide,
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ KITMAN_SECRET_KEYRING: 'secret' })))
        )
      )

      expect(outsidePrefix.message).toContain('KITMAN_FORGE_CA_')
      expect(fetcher.calls).toHaveLength(1)
    })
  )

  it.effect('gives up on a forge that does not answer, aborting its request', () =>
    Effect.gen(function* () {
      const signals: (AbortSignal | null | undefined)[] = []

      const silent: typeof globalThis.fetch = Object.assign(
        (_input: RequestInfo | URL, init?: RequestInit) => {
          signals.push(init?.signal)

          return Promise.withResolvers<Response>().promise
        },
        { preconnect: () => undefined }
      )

      const projects = HttpClientRequest.get('https://gitlab.enterprise.example/api/v4/projects')

      const pending = yield* forgeJson(projects, status => `failed ${status}`).pipe(
        Effect.provideService(FetchHttpClient.Fetch, silent),
        answering,
        Effect.flip,
        Effect.forkChild
      )

      yield* TestClock.adjust('30 seconds')
      const error = yield* Fiber.join(pending)

      expect(error.message).toContain('did not answer in 30 seconds')
      expect(signals[0]?.aborted).toBe(true)
    })
  )

  it.effect('gives up on a forge that answers and then stops sending its body', () =>
    Effect.gen(function* () {
      const stalled: typeof globalThis.fetch = Object.assign(
        () =>
          Promise.resolve(
            new Response(new ReadableStream({ start: controller => controller.enqueue(new Uint8Array([91])) }))
          ),
        { preconnect: () => undefined }
      )

      const projects = HttpClientRequest.get('https://gitlab.enterprise.example/api/v4/projects')

      const pending = yield* forgeJson(projects, status => `failed ${status}`).pipe(
        Effect.provideService(FetchHttpClient.Fetch, stalled),
        answering,
        Effect.flip,
        Effect.forkChild
      )

      yield* TestClock.adjust('30 seconds')

      expect((yield* Fiber.join(pending)).message).toContain('did not answer in 30 seconds')
    })
  )

  it.effect('normalizes GitLab projects without leaking the access token', () =>
    Effect.gen(function* () {
      const fetcher = withFakeFetch(() =>
        Response.json([
          {
            id: 7,
            path_with_namespace: 'acme/platform',
            web_url: 'https://gitlab.com/acme/platform',
            default_branch: 'master'
          }
        ])
      )

      expect(
        yield* viaGateway('gitlab', 'write-only-token', provider => discoverRepositories(provider, 'gitlab.com')).pipe(
          fetcher.provide
        )
      ).toEqual({
        items: [
          {
            providerRepositoryId: '7',
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: 'acme',
            name: 'platform',
            fullPath: 'acme/platform',
            repositoryUrl: 'https://gitlab.com/acme/platform',
            defaultTargetBranch: 'master'
          }
        ]
      })
      expect(fetcher.calls[0]?.init?.headers).toMatchObject({ authorization: 'Bearer write-only-token' })
    })
  )

  it.effect('leaves out archived repositories and empty GitLab projects, still paging on what the host sent', () =>
    Effect.gen(function* () {
      const gitlabProject = (id: number, defaultBranch: string | null) => ({
        id,
        path_with_namespace: `acme/project-${id}`,
        web_url: `https://gitlab.com/acme/project-${id}`,
        default_branch: defaultBranch,
        archived: id === 1
      })

      const projects = Array.from({ length: 150 }, (_, index) => gitlabProject(index, index === 0 ? null : 'main'))
      const gitlab = withFakeFetch(url => pageOf(projects, url))

      const gitlabPage = yield* viaGateway('gitlab', 'token', provider =>
        discoverRepositories(provider, 'gitlab.com')
      ).pipe(gitlab.provide)

      expect(gitlabPage.items).toHaveLength(98)
      expect(gitlabPage.items[0]?.name).toBe('project-2')
      expect(gitlabPage.nextPage).toBe(2)

      const secondPage = yield* viaGateway('gitlab', 'token', provider =>
        discoverRepositories(provider, 'gitlab.com', 2)
      ).pipe(gitlab.provide)

      expect(secondPage).toEqual({ items: expect.any(Array) })
      expect(secondPage.items).toHaveLength(50)

      const githubRepository = (name: string, archived: boolean) => ({
        id: name,
        name,
        full_name: `acme/${name}`,
        owner: { login: 'acme' },
        html_url: `https://github.com/acme/${name}`,
        default_branch: 'main',
        archived
      })

      const github = withFakeFetch(() =>
        Response.json({ repositories: [githubRepository('web', false), githubRepository('old', true)] })
      )

      expect(
        yield* viaGateway('github', 'token', provider => discoverRepositories(provider, 'github.com'), true).pipe(
          github.provide
        )
      ).toEqual({ items: [expect.objectContaining({ fullPath: 'acme/web' })] })
      expect(new URL(github.calls[0]?.url ?? '').pathname).toBe('/installation/repositories')
    })
  )

  it.effect('counts only bindable projects toward a group limit, and lists every group', () =>
    Effect.gen(function* () {
      const project = (id: number) => ({
        id,
        path_with_namespace: `acme/project-${id}`,
        web_url: `https://gitlab.com/acme/project-${id}`,
        default_branch: id < 200 ? null : 'main'
      })

      const projects = Array.from({ length: 350 }, (_, id) => project(id))
      const groupProjects = withFakeFetch(url => pageOf(projects, url))

      expect(
        yield* viaGateway('gitlab', 'token', provider => groupRepositories(provider, 'gitlab.com', 'acme', 200)).pipe(
          groupProjects.provide
        )
      ).toHaveLength(150)
      expect(new URL(groupProjects.calls[0]?.url ?? '').searchParams.get('include_subgroups')).toBe('true')

      const groups = Array.from({ length: 1_001 }, (_, id) => ({ full_path: `g${id}`, full_name: `G${id}` }))
      const groupListing = withFakeFetch(url => pageOf(groups, url))

      expect(yield* viaGateway('gitlab', 'token', discoverGroups).pipe(groupListing.provide)).toHaveLength(1_001)
    })
  )

  it.effect('fails closed on malformed provider responses', () =>
    Effect.gen(function* () {
      const fetcher = withFakeFetch(() => Response.json({ projects: [] }))

      const failure = yield* Effect.flip(
        viaGateway('gitlab', 'token', provider => discoverRepositories(provider, 'gitlab.com')).pipe(fetcher.provide)
      )

      expect(failure).toBeInstanceOf(ForgeProviderError)
    })
  )
})

/** Serves `rows` a hundred to a page, linking the next page while one follows. */
function pageOf<T>(rows: readonly T[], url: string) {
  const page = Number(new URL(url).searchParams.get('page') ?? '1')
  const next = new URL(url)
  next.searchParams.set('page', String(page + 1))

  return Response.json(rows.slice((page - 1) * 100, page * 100), {
    headers: page * 100 < rows.length ? { link: `<${next}>; rel="next"` } : {}
  })
}

function viaGateway<A, E>(
  forge: KitmanForge,
  token: string,
  call: (provider: ForgeProvider) => Effect.Effect<A, E>,
  installation = false
) {
  return Effect.gen(function* () {
    const host = forge === 'github' ? 'github.com' : 'gitlab.com'

    return yield* call(forgeProvider({ forge, host, token, installation }, yield* forgeFetch(forge, undefined)))
  })
}

describe('the guarded provider client', () => {
  const projects = (host: string) => HttpClientRequest.get(`https://${host}/api/v4/projects`)

  it.effect(
    'refuses a host that resolves to a private, loopback, link-local or CGNAT address, naming the setting',
    () =>
      Effect.gen(function* () {
        for (const address of [
          '10.0.0.5',
          '127.0.0.1',
          '169.254.169.254',
          '100.64.0.1',
          '::1',
          'fd00::1',
          '::ffff:10.0.0.5'
        ]) {
          const fetcher = withFakeFetch(() => Response.json([]), {
            'gitlab.internal.example': ['93.184.215.14', address]
          })

          const refused = yield* Effect.flip(
            forgeJson(projects('gitlab.internal.example'), status => `failed ${status}`).pipe(fetcher.provide)
          )

          expect(refused.message).toContain('KITMAN_FORGE_PRIVATE_HOSTS')
          expect(fetcher.calls).toHaveLength(0)
        }

        const fetcher = withFakeFetch(() => Response.json([]))

        for (const literal of ['10.0.0.5', '[::1]', '[::ffff:7f00:1]']) {
          const refused = yield* Effect.flip(
            forgeJson(projects(literal), status => `failed ${status}`).pipe(fetcher.provide)
          )

          expect(refused.message).toContain('KITMAN_FORGE_PRIVATE_HOSTS')
        }

        expect(fetcher.calls).toHaveLength(0)
      })
  )

  it.effect('refuses a redirect to a private address, and strips credentials from a hop to another origin', () =>
    Effect.gen(function* () {
      const redirecting = (url: string) =>
        url.startsWith('https://gitlab.example')
          ? new Response(null, { status: 302, headers: { location: 'https://metadata.internal.example/latest' } })
          : Response.json([])

      const fetcher = withFakeFetch(redirecting, { 'metadata.internal.example': ['169.254.169.254'] })

      const request = HttpClientRequest.get('https://gitlab.example/api/v4/projects', {
        headers: { authorization: 'Bearer token' }
      })

      const refused = yield* Effect.flip(forgeJson(request, status => `failed ${status}`).pipe(fetcher.provide))

      expect(refused.message).toContain('KITMAN_FORGE_PRIVATE_HOSTS')
      expect(fetcher.calls.map(call => call.url)).toEqual(['https://gitlab.example/api/v4/projects'])

      const publicHop = withFakeFetch(redirecting)

      yield* forgeJson(request, status => `failed ${status}`).pipe(publicHop.provide)

      expect(publicHop.calls[1]?.url).toBe('https://metadata.internal.example/latest')
      expect(publicHop.calls[1]?.init?.headers).not.toHaveProperty('authorization')
    })
  )

  it.effect('follows at most 5 redirects', () =>
    Effect.gen(function* () {
      const fetcher = withFakeFetch(url => {
        const hop = Number(new URL(url).searchParams.get('hop') ?? 0)

        return new Response(null, { status: 302, headers: { location: `https://gitlab.example/?hop=${hop + 1}` } })
      })

      const failure = yield* Effect.flip(
        forgeJson(projects('gitlab.example'), status => `failed ${status}`).pipe(fetcher.provide)
      )

      expect(failure.message).toContain('redirect')
      expect(fetcher.calls).toHaveLength(6)
    })
  )

  it.effect('refuses http, and sends with verified TLS', () =>
    Effect.gen(function* () {
      const fetcher = withFakeFetch(() => Response.json([]))

      const refused = yield* Effect.flip(
        forgeJson(HttpClientRequest.get('http://gitlab.example/api/v4/projects'), status => `failed ${status}`).pipe(
          fetcher.provide
        )
      )

      expect(refused.message).toContain('https')
      expect(fetcher.calls).toHaveLength(0)

      yield* forgeJson(projects('gitlab.example'), status => `failed ${status}`).pipe(fetcher.provide)

      expect(fetcher.calls[0]?.init).toMatchObject({ redirect: 'manual', tls: { rejectUnauthorized: true } })
    })
  )

  it.effect('lets a host in KITMAN_FORGE_PRIVATE_HOSTS use its private address', () =>
    Effect.gen(function* () {
      const fetcher = withFakeFetch(() => Response.json([]), { 'gitlab.internal.example': ['10.0.0.5'] })

      yield* forgeJson(projects('gitlab.internal.example'), status => `failed ${status}`).pipe(
        fetcher.provide,
        withPrivateHosts('git.other.example, GitLab.Internal.Example')
      )

      expect(fetcher.calls.map(call => call.url)).toEqual(['https://gitlab.internal.example/api/v4/projects'])
    })
  )

  it.effect('passes an answer with no body through to the delivery adapters', () =>
    Effect.gen(function* () {
      const fetcher = withFakeFetch(() => new Response(null, { status: 204 }))
      const client = yield* forgeHttpClient(undefined)
      const response = yield* client.execute(projects('gitlab.example')).pipe(fetcher.provide)

      expect(response.status).toBe(204)
    })
  )

  it.effect('fails a body over 10 MiB, and a declared Content-Length over it before reading the body', () =>
    Effect.gen(function* () {
      const megabyte = new Uint8Array(1024 * 1024)
      let pulls = 0
      let cancelled = false

      const endless = withFakeFetch(
        () =>
          new Response(
            new ReadableStream({
              pull: controller => {
                pulls += 1
                controller.enqueue(megabyte)
              },
              cancel: () => {
                cancelled = true
              }
            })
          )
      )

      const oversized = yield* Effect.flip(
        forgeJson(projects('gitlab.example'), status => `failed ${status}`).pipe(endless.provide)
      )

      expect(oversized.message).toContain('10 MiB')
      expect(pulls).toBeLessThan(13)
      expect(cancelled).toBe(true)

      pulls = 0

      const declared = withFakeFetch(
        () =>
          new Response(new ReadableStream({ pull: () => void (pulls += 1) }), {
            headers: { 'content-length': `${11 * 1024 * 1024}` }
          })
      )

      const refused = yield* Effect.flip(
        forgeJson(projects('gitlab.example'), status => `failed ${status}`).pipe(declared.provide)
      )

      expect(refused.message).toContain('10 MiB')
      expect(pulls).toBeLessThanOrEqual(1)
    })
  )
})

describe('forgeProviderAccess', () => {
  const privateKey = Effect.promise(() =>
    crypto.subtle
      .generateKey(
        { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
        true,
        ['sign']
      )
      .then(pair => crypto.subtle.exportKey('pkcs8', pair.privateKey))
      .then(pkcs8 => `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString('base64')}\n-----END PRIVATE KEY-----`)
  )

  const connection = (id: string, iv: string) => ({
    id,
    workspaceId: 'workspace-1',
    provider: 'github',
    connectionKey: 'default',
    status: 'connected',
    encryptedCredentialsJson: { version: 1 as const, algorithm: 'AES-256-GCM' as const, iv, ciphertext: 'sealed' },
    settingsJson: { host: 'github.com', authKind: 'github_app', appId: '7', installationId: '42' },
    connectedAt: null,
    disconnectedAt: null,
    makesRunnerTokens: null,
    runnerTokenNoticeDue: false,
    runnerTokenGraceEndsAt: null,
    createdAt: toDate(0),
    updatedAt: toDate(0)
  })

  it.effect('keeps a GitHub installation token until it nears expiry, and not past a credential change', () =>
    Effect.gen(function* () {
      const credentials = { privateKey: yield* privateKey }
      const expiresAt = toIso((yield* Clock.currentTimeMillis) + 60 * 60 * 1_000)

      const fetcher = withFakeFetch(() =>
        Response.json({ token: 'installation-token', permissions: {}, expires_at: expiresAt })
      )

      const first = connection('integration-kept', 'iv-1')

      yield* forgeProviderAccess(first, credentials).pipe(fetcher.provide)
      const kept = yield* forgeProviderAccess(first, credentials).pipe(fetcher.provide)

      expect(kept.token).toBe('installation-token')
      expect(fetcher.calls).toHaveLength(1)

      yield* forgeProviderAccess(connection('integration-kept', 'iv-2'), credentials).pipe(fetcher.provide)
      expect(fetcher.calls).toHaveLength(2)
    })
  )

  it.effect("asks GitHub for one repository and only the purpose's permission, and keeps each token apart", () =>
    Effect.gen(function* () {
      const credentials = { privateKey: yield* privateKey }
      const row = connection('integration-narrowed', 'iv-1')
      let minted = 0

      const fetcher = withFakeFetch(() =>
        Response.json({
          token: `token-${++minted}`,
          permissions: {},
          repositories: [{ full_name: 'Acme/platform' }],
          expires_at: '1970-01-01T01:00:00Z'
        })
      )

      const tokenFor = (repository?: Parameters<typeof forgeProviderAccess>[2]) =>
        forgeProviderAccess(row, credentials, repository).pipe(
          fetcher.provide,
          Effect.map(access => access.token)
        )

      const read = { owner: 'acme', name: 'platform', contents: 'read' } as const
      const write = { ...read, contents: 'write' } as const

      expect([yield* tokenFor(read), yield* tokenFor(write), yield* tokenFor()]).toEqual([
        'token-1',
        'token-2',
        'token-3'
      ])
      expect([yield* tokenFor(read), yield* tokenFor(write)]).toEqual(['token-1', 'token-2'])

      const bodies = fetcher.calls.map(({ init }) =>
        init?.body instanceof Uint8Array ? decodeJsonStringSync(new TextDecoder().decode(init.body)) : undefined
      )

      expect(bodies).toEqual([
        { repositories: ['platform'], permissions: { contents: 'read' } },
        { repositories: ['platform'], permissions: { contents: 'write' } },
        undefined
      ])

      yield* TestClock.adjust('54 minutes')
      expect(yield* tokenFor(read)).toBe('token-1')
      yield* TestClock.adjust('1 minute')
      expect(yield* tokenFor(read)).toBe('token-4')
    })
  )

  it.effect("asks GitHub for exactly an agent's permissions, and for no less where the installation lacks one", () =>
    Effect.gen(function* () {
      const credentials = { privateKey: yield* privateKey }
      const row = connection('integration-agent', 'iv-1')
      const bodies: unknown[] = []
      let granted = true

      const fetcher = withFakeFetch((_url, init) => {
        bodies.push(init?.body instanceof Uint8Array ? decodeJsonStringSync(new TextDecoder().decode(init.body)) : null)

        return granted
          ? Response.json({
              token: `token-${bodies.length}`,
              permissions: {},
              repositories: [{ full_name: 'acme/platform' }],
              expires_at: '1970-01-01T01:00:00Z'
            })
          : new Response('The permissions requested are not granted to this installation.', { status: 422 })
      })

      const tokenOf = (name: string, forAgent: boolean) => {
        const { contents, ...also } = githubAgentPermissions

        return forgeProviderAccess(row, credentials, {
          owner: 'acme',
          name,
          contents,
          ...(forAgent ? { also } : undefined)
        }).pipe(
          fetcher.provide,
          Effect.map(access => access.token)
        )
      }

      expect([yield* tokenOf('platform', false), yield* tokenOf('platform', true)]).toEqual(['token-1', 'token-2'])
      expect(bodies[1]).toEqual({
        repositories: ['platform'],
        permissions: { contents: 'read', issues: 'write', pull_requests: 'read', checks: 'read', actions: 'read' }
      })

      granted = false
      const refused = yield* Effect.flip(tokenOf('other', true))

      expect(refused).toMatchObject({ code: 'forge_permission_missing' })
      expect(refused.message).toContain('issues:write')
      expect(bodies).toHaveLength(3)
    })
  )

  it.effect('asks for the workflows permission where it is wanted, and pushes without it until GitHub grants it', () =>
    Effect.gen(function* () {
      const credentials = { privateKey: yield* privateKey }
      const row = connection('integration-workflows', 'iv-1')
      const asked: string[] = []
      let granted = false

      const fetcher = withFakeFetch((_url, init) => {
        const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : ''
        const wanted = body.includes('"workflows":"write"')
        asked.push(wanted ? 'workflows' : 'contents')

        return wanted && !granted
          ? new Response('The permissions requested are not granted to this installation.', { status: 422 })
          : Response.json({
              token: wanted ? 'with-workflows' : 'contents-only',
              permissions: { contents: 'write', ...(wanted ? { workflows: 'write' } : undefined) },
              repositories: [{ full_name: 'acme/platform' }],
              expires_at: '1970-01-01T01:00:00Z'
            })
      })

      const pushToken = forgeProviderAccess(row, credentials, {
        owner: 'acme',
        name: 'platform',
        contents: 'write',
        workflows: true
      }).pipe(
        fetcher.provide,
        Effect.map(access => access.token)
      )

      expect(yield* pushToken).toBe('contents-only')
      granted = true
      expect([yield* pushToken, yield* pushToken]).toEqual(['with-workflows', 'with-workflows'])
      expect(asked).toEqual(['workflows', 'contents', 'workflows'])
    })
  )

  it.effect('refuses a token that is not for exactly the repository asked for', () =>
    Effect.gen(function* () {
      const credentials = { privateKey: yield* privateKey }

      for (const repositories of [
        [{ full_name: 'other/platform' }],
        [{ full_name: 'acme/platform' }, { full_name: 'acme/other' }],
        [],
        undefined
      ]) {
        const fetcher = withFakeFetch(() => Response.json({ token: 'theirs', permissions: {}, repositories }))

        const failure = yield* Effect.flip(
          forgeProviderAccess(connection('integration-other', 'iv-1'), credentials, {
            owner: 'acme',
            name: 'platform',
            contents: 'read'
          }).pipe(fetcher.provide)
        )

        expect(failure.message).toContain('acme/platform')
      }
    })
  )

  it.effect('tells a GitHub that is down or busy from one that refuses the token', () =>
    Effect.gen(function* () {
      const credentials = { privateKey: yield* privateKey }

      const failureOn = (status: number) =>
        forgeProviderAccess(connection('integration-failing', 'iv-1'), credentials).pipe(
          withFakeFetch(() => new Response('no', { status })).provide,
          Effect.flip
        )

      for (const [answered, status] of [
        [503, 503],
        [429, 503],
        [404, 400],
        [422, 400]
      ] as const)
        expect(yield* failureOn(answered)).toMatchObject({
          status,
          message: `GitHub installation token request failed with status ${answered}`
        })
    })
  )

  it.effect('mints a token on every call when GitHub gives no expiry', () =>
    Effect.gen(function* () {
      const credentials = { privateKey: yield* privateKey }
      const fetcher = withFakeFetch(() => Response.json({ token: 'installation-token', permissions: {} }))
      const row = connection('integration-unkept', 'iv-1')

      yield* forgeProviderAccess(row, credentials).pipe(fetcher.provide)
      yield* forgeProviderAccess(row, credentials).pipe(fetcher.provide)

      expect(fetcher.calls).toHaveLength(2)
    })
  )
})

describe('GitLab OAuth token refresh', () => {
  /** A GitLab.com OAuth connection whose stored credentials are its plaintext JSON. */
  const oauthConnection = (expiresAt: string): typeof integrations.$inferSelect => ({
    id: 'connection-1',
    workspaceId: 'ws-1',
    provider: 'gitlab',
    connectionKey: '7',
    status: 'connected',
    encryptedCredentialsJson: {
      version: 1,
      algorithm: 'AES-256-GCM',
      iv: 'iv',
      ciphertext: 'stored'
    },
    settingsJson: { host: 'gitlab.com', authKind: 'gitlab_oauth', scopes: ['api'], expiresAt },
    connectedAt: toDate(0),
    disconnectedAt: null,
    makesRunnerTokens: null,
    runnerTokenNoticeDue: false,
    runnerTokenGraceEndsAt: null,
    createdAt: toDate(0),
    updatedAt: toDate(0)
  })

  /** The connection service over one stored row, recording each update. */
  const service = (stored: typeof integrations.$inferSelect) =>
    Effect.gen(function* () {
      const updates: Partial<typeof integrations.$inferSelect>[] = []

      const credentials = new Map<string, JsonValue>([
        ['stored', { accessToken: 'access-1', refreshToken: 'refresh-1' }]
      ])

      const locked = Object.assign(Effect.succeed([stored]), {
        for: () => Effect.succeed([stored])
      })

      const tx = {
        select: () => ({ from: () => ({ where: () => ({ limit: () => locked }) }) }),
        update: () => ({
          set: (values: Partial<typeof integrations.$inferSelect>) => ({
            where: () => Effect.sync(() => updates.push(values))
          })
        })
      }

      const connections = yield* ForgeConnectionService.pipe(
        Effect.provide(ForgeConnectionServiceLive),
        // SAFETY: test double; only the members this test exercises are provided.
        Effect.provide(
          Context.empty().pipe(
            Context.add(Db, { transaction: <A>(run: (db: typeof tx) => A) => run(tx) } as never),
            Context.add(AppConfig, {
              gitlabClientId: 'gitlab-client',
              gitlabClientSecret: Redacted.make('gitlab-client-secret')
            } as never),
            Context.add(CredentialEncryptionService, {
              encryptJson: (value: JsonValue) =>
                Effect.sync(() => {
                  credentials.set('rotated', value)

                  return { version: 1, algorithm: 'AES-256-GCM', iv: 'iv-2', ciphertext: 'rotated' }
                }),
              decryptJson: (payload: { readonly ciphertext: string }) =>
                Effect.succeed(credentials.get(payload.ciphertext))
            } as never)
          )
        )
      )

      return { connections, updates, credentials }
    })

  const refreshBody = (call: { readonly init: RequestInit | undefined } | undefined) =>
    Object.fromEntries(
      new URLSearchParams(call?.init?.body instanceof Uint8Array ? new TextDecoder().decode(call.init.body) : '')
    )

  it.effect('refreshes a token about to expire and stores both rotated tokens', () =>
    Effect.gen(function* () {
      const { connections, updates, credentials } = yield* service(oauthConnection('1970-01-01T00:04:00.000Z'))

      const gitlab = withFakeFetch(() =>
        Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 7200 })
      )

      const access = yield* connections.access(oauthConnection('1970-01-01T00:04:00.000Z')).pipe(gitlab.provide)

      expect(access.token).toBe('access-2')
      expect(gitlab.calls[0]?.url).toBe('https://gitlab.com/oauth/token')
      expect(refreshBody(gitlab.calls[0])).toEqual({
        client_id: 'gitlab-client',
        client_secret: 'gitlab-client-secret',
        grant_type: 'refresh_token',
        refresh_token: 'refresh-1'
      })
      expect(updates[0]?.encryptedCredentialsJson?.ciphertext).toBe('rotated')
      expect(credentials.get('rotated')).toEqual({
        accessToken: 'access-2',
        refreshToken: 'refresh-2'
      })
      expect(updates[0]?.settingsJson).toMatchObject({ expiresAt: '1970-01-01T02:00:00.000Z' })
    })
  )

  it.effect('uses a token that is not about to expire without refreshing it', () =>
    Effect.gen(function* () {
      const { connections, updates } = yield* service(oauthConnection('1970-01-01T02:00:00.000Z'))
      const gitlab = withFakeFetch(() => new Response('not faked', { status: 500 }))

      const access = yield* connections.access(oauthConnection('1970-01-01T02:00:00.000Z')).pipe(gitlab.provide)

      expect(access.token).toBe('access-1')
      expect(gitlab.calls).toHaveLength(0)
      expect(updates).toHaveLength(0)
    })
  )

  it.effect('degrades the connection and asks for a reconnect when GitLab refuses the refresh', () =>
    Effect.gen(function* () {
      const { connections, updates } = yield* service(oauthConnection('1970-01-01T00:04:00.000Z'))
      const gitlab = withFakeFetch(() => Response.json({ error: 'invalid_grant' }, { status: 400 }))

      const failure = yield* Effect.flip(
        connections.access(oauthConnection('1970-01-01T00:04:00.000Z')).pipe(gitlab.provide)
      )

      expect(failure).toMatchObject({ status: 400, code: 'forge_reconnect_required' })
      expect(updates).toEqual([
        expect.objectContaining({
          status: 'degraded',
          settingsJson: expect.objectContaining({ healthMessage: expect.stringContaining('connect GitLab again') })
        })
      ])
    })
  )

  it.effect('keeps the connection when GitLab fails for its own reasons', () =>
    Effect.gen(function* () {
      const { connections, updates } = yield* service(oauthConnection('1970-01-01T00:04:00.000Z'))
      const gitlab = withFakeFetch(() => new Response('unavailable', { status: 503 }))

      const failure = yield* Effect.sandbox(
        connections.access(oauthConnection('1970-01-01T00:04:00.000Z')).pipe(gitlab.provide)
      ).pipe(Effect.flip)

      expect(Cause.squash(failure)).toMatchObject({
        status: 503,
        message: 'GitLab token refresh failed with status 503'
      })
      expect(updates).toHaveLength(0)
    })
  )

  it.effect('fails as unavailable, keeping the connection, when GitLab cannot be reached', () =>
    Effect.gen(function* () {
      const { connections, updates } = yield* service(oauthConnection('1970-01-01T00:04:00.000Z'))
      const gitlab = withFakeFetch(() => Promise.reject(new TypeError('connection refused')))

      const failure = yield* Effect.flip(
        connections.access(oauthConnection('1970-01-01T00:04:00.000Z')).pipe(gitlab.provide)
      )

      expect(failure).toMatchObject({ status: 503, code: 'forge_unavailable' })
      expect(updates).toHaveLength(0)
    })
  )
})
