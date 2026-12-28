import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  interface ProvidedContext {
    /** Where the test files of one run share the images they build. */
    readonly sharedImages: string
  }
}

export const setup = ({ provide }: Pick<TestProject, 'provide'>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const runPromise = Effect.runPromiseWith(yield* Effect.context())
    const directory = yield* fs.makeTempDirectory({ prefix: 'kitman-shared-images-' })
    provide('sharedImages', directory)

    return () => runPromise(fs.remove(directory, { recursive: true, force: true }))
  }).pipe(Effect.provide(BunServices.layer), Effect.runPromise)
