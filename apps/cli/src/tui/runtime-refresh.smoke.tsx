import * as BunServices from '@effect/platform-bun/BunServices'
import { KitmanAgentCapabilityNames } from '@kitman/core'
import { TestFailure } from '@kitman/core/test-failure'
import { toIso } from '@kitman/core/time'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import { readAuthStore, writeAuthStore } from '../auth'
import { writeUserConfig } from '../config'
import { chdirScoped, fakeFetch, tempDir, withFetch } from '../test-support'
import { createDefaultTuiRuntime } from './app'

type RecordedRequest = { readonly url: string; readonly authorization: string | null; readonly body?: string }

const requests: RecordedRequest[] = []

const fetch = fakeFetch((url, init) => {
  requests.push({
    url,
    authorization: new Headers(init?.headers).get('authorization'),
    ...(init?.body instanceof URLSearchParams ? { body: init.body.toString() } : undefined)
  })

  if (url.endsWith('/v1/auth/oauth2/token'))
    return Response.json({ access_token: 'new-token', refresh_token: 'new-refresh', expires_in: 3600 })

  return Response.json({
    delegatedToolCredential: {
      credentialId: 'credential-1',
      hostId: 'host-1',
      status: 'active',
      capabilityNames: [...KitmanAgentCapabilityNames]
    }
  })
})

/** Fails the smoke with `label` when `check` does not hold. */
const expectThat = (check: boolean, label: string) => (check ? Effect.void : new TestFailure({ message: label }))

const program = Effect.gen(function* () {
  const root = yield* tempDir
  yield* chdirScoped(root)

  yield* Effect.gen(function* () {
    yield* writeUserConfig({
      apiUrl: 'https://api.kitman.test',
      activeWorkspaceId: 'workspace-1',
      activeTeamId: 'team-1'
    })
    yield* writeAuthStore({
      sessions: {
        'https://api.kitman.test': { accessToken: 'old-token', refreshToken: 'old-refresh', expiresAt: toIso(0) }
      }
    })

    const setupMcp = createDefaultTuiRuntime().setupMcp

    if (!setupMcp) return yield* new TestFailure({ message: 'TUI MCP setup is unavailable' })

    yield* setupMcp({ id: 'opencode', name: 'OpenCode', verified: true })

    const urls = requests.map(request => request.url).join(' ')

    yield* expectThat(
      urls === 'https://api.kitman.test/v1/auth/oauth2/token https://api.kitman.test/v1/delegated-tool-credentials',
      `request sequence mismatch: ${urls}`
    )
    yield* expectThat(requests[0]?.body?.includes('refresh_token=old-refresh') === true, 'refresh request body')
    yield* expectThat(requests[1]?.authorization === 'Bearer new-token', 'delegated credential authorization')

    const session = (yield* readAuthStore()).sessions['https://api.kitman.test']

    yield* expectThat(session?.accessToken === 'new-token', 'persisted access token')
    yield* expectThat(session?.refreshToken === 'new-refresh', 'persisted refresh token')
    yield* Console.log('KitmanTuiRuntime refresh ok')
  }).pipe(
    withFetch(fetch),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnvRecord({ HOME: root, XDG_CONFIG_HOME: root })
    )
  )
})

await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(BunServices.layer)))
