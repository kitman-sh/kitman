import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { buildsPushing } from './builds-pushing.test-support'
import { realEngineTests } from './environments.test-support'

realEngineTests(it => {
  it.effect(
    'builds for the platform of a Runner that found its Docker to build, at the revision its Step names, and pushes it',
    () =>
      Effect.gen(function* () {
        const { build, probe, registry } = yield* buildsPushing
        const found = yield* probe

        if ('unavailable' in found) return yield* Effect.die(found.unavailable)
        expect(found.architecture).toBe(process.arch === 'arm64' ? 'arm64' : 'amd64')

        const result = yield* build(
          [
            'set -e',
            `docker buildx build --push --platform "$KITMAN_BUILD_PLATFORM" --tag ${registry.at}/acme/app:one .`,
            `docker buildx imagetools inspect --format 'for {{.Image.OS}}/{{.Image.Architecture}}' ${registry.at}/acme/app:one`
          ].join('\n'),
          `linux/${found.architecture}`
        )

        expect(result).toMatchObject({
          status: 'exited',
          exitCode: 0,
          lastLine: `for linux/${found.architecture}`,
          images: expect.arrayContaining([
            { host: registry.at, repository: 'acme/app', tag: 'one', digest: registry.digest('acme/app:one') }
          ])
        })
        expect(registry.digest('acme/app:one')).toBeDefined()
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
