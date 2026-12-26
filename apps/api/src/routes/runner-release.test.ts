import * as BunServices from '@effect/platform-bun/BunServices'
import * as RuntimeType from '@kitman/core/runtime-type'
import { describe, expect, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { digestSha256 } from '@kitman/core/crypto'
import { Elysia } from 'elysia'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { clientAddress } from '../infra/client-address'
import { createRunnerReleaseRoutes } from './runner-release'

const testConfig = (runnerBinariesDir?: string): AppConfigValue => ({
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'https://api.kitman.test',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000,
  ...(runnerBinariesDir === undefined ? undefined : { runnerBinariesDir })
})

const anonymous = {
  handler: () => new Response('auth'),
  api: { getSession: () => Promise.resolve(null), getAgentSession: () => Promise.resolve(null) }
}

const platforms = ['linux/amd64', 'linux/arm64', 'darwin/amd64', 'darwin/arm64']

const sha256 = (bytes: Uint8Array) => digestSha256(bytes, 'hex')

/** A binaries directory as the API image ships it, each binary different bytes. */
const binariesDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-runner-binaries-' })
  const sums: string[] = []

  for (const platform of platforms) {
    const name = `kitman-${platform.replace('/', '-')}`
    const bytes = new TextEncoder().encode(`#!/bin/sh\n# ${platform}\n`)

    yield* fs.writeFile(path.join(directory, name), bytes)
    sums.push(`${sha256(bytes)}  ${name}\n`)
  }

  yield* fs.writeFileString(path.join(directory, 'SHA256SUMS'), sums.join(''))
  yield* fs.writeFileString(path.join(directory, 'VERSION'), '1.2.3\n')

  return directory
})

const get = (runnerBinariesDir: string | undefined, url: string) =>
  Effect.gen(function* () {
    const app = yield* createApp({
      context: Context.empty(),
      config: testConfig(runnerBinariesDir),
      // SAFETY: test double; only the members this test exercises are provided.
      auth: anonymous as never
    })

    return yield* Effect.promise(() => app.handle(new Request(`http://localhost${url}`)))
  })

type Manifest = {
  readonly version: string
  readonly platforms: readonly {
    readonly os: string
    readonly architecture: string
    readonly sha256: string
    readonly url: string
  }[]
}

describe('Runner release routes', () => {
  it.live('list the version and every platform, each sha256 that of the bytes its URL serves', () =>
    Effect.gen(function* () {
      const directory = yield* binariesDirectory
      const response = yield* get(directory, '/v1/runner-release')
      // SAFETY: the assertions below check the shape.
      const manifest = (yield* Effect.promise(() => response.json())) as Manifest

      expect(response.status).toBe(200)
      expect(manifest.version).toBe('1.2.3')
      expect(manifest.platforms.map(({ os, architecture }) => `${os}/${architecture}`).toSorted()).toEqual(
        platforms.toSorted()
      )

      for (const platform of manifest.platforms) {
        expect(platform.url).toBe(`https://api.kitman.test/v1/runner-release/${platform.os}/${platform.architecture}`)

        const binary = yield* get(directory, new URL(platform.url).pathname)
        const bytes = new Uint8Array(yield* Effect.promise(() => binary.arrayBuffer()))

        expect(binary.status).toBe(200)
        expect(new TextDecoder().decode(bytes)).toBe(`#!/bin/sh\n# ${platform.os}/${platform.architecture}\n`)
        expect(platform.sha256).toBe(sha256(bytes))
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each(['/v1/runner-release/windows/amd64', '/v1/runner-release/linux/riscv64'])(
    'answers 404 naming the supported platforms for %s',
    url =>
      Effect.gen(function* () {
        const response = yield* get(yield* binariesDirectory, url)
        const body = yield* Effect.promise(() => response.text())

        expect(response.status).toBe(404)

        for (const platform of platforms) expect(body).toContain(platform)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('says the control plane serves no Runner binaries when it has none', () =>
    Effect.gen(function* () {
      for (const url of ['/v1/runner-release', '/v1/runner-release/linux/amd64']) {
        const response = yield* get(undefined, url)
        const body = yield* Effect.promise(() => response.text())

        expect(response.status).toBe(404)
        expect(body).toContain('This control plane serves no Runner binaries')
      }
    })
  )

  it.live('sends ETag and Cache-Control, responds 304 for matching If-None-Match, and rate limits bursts', () =>
    Effect.gen(function* () {
      const directory = yield* binariesDirectory

      const app = new Elysia()
        .onError(({ error, set }) => {
          if (error instanceof Error && 'status' in error && RuntimeType.isNumber(error.status))
            set.status = error.status

          return { error: error instanceof Error ? error.message : 'error' }
        })
        .use(createRunnerReleaseRoutes('https://api.kitman.test', directory, clientAddress(), { binaryLimit: 2 }))

      const first = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/runner-release/linux/amd64', {
            headers: { 'x-forwarded-for': '203.0.113.10' }
          })
        )
      )

      const etag = first.headers.get('etag')
      expect(first.status).toBe(200)
      expect(first.headers.get('cache-control')).toBe('public, max-age=300')
      expect(etag).toMatch(/^"[0-9a-f]{64}"$/)

      const notModified = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/runner-release/linux/amd64', {
            headers: { 'x-forwarded-for': '203.0.113.10', 'if-none-match': etag ?? '' }
          })
        )
      )

      expect(notModified.status).toBe(304)
      expect(notModified.headers.get('etag')).toBe(etag)

      const rateLimited = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/runner-release/linux/amd64', {
            headers: { 'x-forwarded-for': '203.0.113.10' }
          })
        )
      )

      expect(rateLimited.status).toBe(429)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
