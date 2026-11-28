import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { validateContainerClosures } from './verify-container-closure'

describe('validateContainerClosures', () => {
  it.effect('accepts the declared source closures and app-owned Dockerfiles', () =>
    Effect.gen(function* () {
      expect(yield* validateContainerClosures).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('starts the runner image through the canonical runner command', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path

      const dockerfile = yield* fs.readFileString(
        yield* path.fromFileUrl(new URL('../apps/cli/Dockerfile', import.meta.url))
      )

      expect(dockerfile).toContain('ENTRYPOINT ["bun", "src/index.ts", "runner", "start"]')
    }).pipe(Effect.provide(BunServices.layer))
  )
})
