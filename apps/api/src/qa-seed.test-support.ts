import * as BunServices from '@effect/platform-bun/BunServices'
import { encodeJsonStringSync } from '@kitman/core/json'
import { testBetterAuthSecret } from '@kitman/db/test-postgres'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { fileURLToPath } from 'node:url'
import { createApp } from './app'
import { BetterAuthService } from './auth/auth'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const password = 'test-qa-password'

export const root = fileURLToPath(new URL('../../../', import.meta.url))

/** Where a seed stores Run Files and the API serves them from. */
export const scratchAssets = Effect.flatMap(FileSystem.FileSystem, fs =>
  fs.makeTempDirectoryScoped({ prefix: 'kitman-qa-assets-' })
)

export const spawn = (script: string, env: Record<string, string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    return yield* spawner.spawn(ChildProcess.make('bun', ['run', script], { cwd: root, env, extendEnv: true }))
  })

export const seed = (url: string, assets?: string) =>
  Effect.gen(function* () {
    const child = yield* spawn('db:seed:qa', {
      POSTGRES_URL: url,
      QA_PASSWORD: password,
      KITMAN_ASSET_LOCAL_DIR: assets ?? (yield* scratchAssets)
    })

    const [status, stdout, stderr] = yield* Effect.all(
      [
        child.exitCode,
        Stream.mkString(Stream.decodeText(child.stdout)),
        Stream.mkString(Stream.decodeText(child.stderr))
      ],
      { concurrency: 3 }
    )

    return { status, stdout, stderr }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

export const seeded = (url: string, assets?: string) =>
  Effect.gen(function* () {
    const result = yield* seed(url, assets)

    if (result.status !== 0) return yield* Effect.die(result.stdout + result.stderr)
  })

export const keepAlive = (url: string, interval: number) =>
  spawn('db:seed:qa:keep-alive', { POSTGRES_URL: url, KITMAN_QA_KEEP_ALIVE_INTERVAL_MS: String(interval) })

export const baseUrl = 'http://localhost:3000'

/** The API over a seeded database; every request reads as the autonomous `agentId` when one is given. */
export const appFor = (url: string, assets = '.kitman/assets', agentId?: string) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      Layer.merge(AppLayer, AppConfigLive).pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              POSTGRES_URL: url,
              BETTER_AUTH_SECRET: testBetterAuthSecret,
              BETTER_AUTH_URL: baseUrl,
              KITMAN_CREDENTIAL_ENCRYPTION_KEY: 'test-qa-credential-key-long-enough',
              KITMAN_ASSET_LOCAL_DIR: assets
            })
          )
        )
      )
    )

    return yield* Effect.provide(
      Effect.gen(function* () {
        const { auth } = yield* BetterAuthService
        const getAgentSession = () => Promise.resolve({ agent: { id: agentId, mode: 'autonomous' } })

        return yield* createApp({
          context,
          config: yield* AppConfig,
          // SAFETY: the routes read only the agent's id and mode from its session.
          auth: agentId === undefined ? auth : ({ ...auth, api: { ...auth.api, getAgentSession } } as typeof auth)
        })
      }),
      context
    )
  })

export type App = Effect.Success<ReturnType<typeof appFor>>

/** Signs in as a person and answers their session's cookies. */
export const signIn = (app: App, email: string) =>
  Effect.gen(function* () {
    const response = yield* Effect.promise(() =>
      app.handle(
        new Request(baseUrl + '/v1/auth/sign-in/email', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: encodeJsonStringSync({ email, password })
        })
      )
    )

    if (response.status !== 200) return yield* Effect.die(new Error(`Sign-in answered ${response.status}`))

    return response.headers
      .getSetCookie()
      .map(c => c.split(';')[0])
      .join('; ')
  })

/** What an SDK client needs to call `app` in this process: with a cookie, as Kitman's own pages do. */
export const connectionTo = (app: App, headers: Record<string, string>) => ({
  baseUrl,
  headers: { ...(headers['cookie'] === undefined ? undefined : { origin: baseUrl }), ...headers },
  fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => app.handle(new Request(input, init)), {
    preconnect: () => {}
  })
})

export const clientOf = (app: App, headers: Record<string, string>) =>
  new KitmanEffectClient(connectionTo(app, headers))

export const login = (app: App, email: string) => Effect.map(signIn(app, email), cookie => clientOf(app, { cookie }))
