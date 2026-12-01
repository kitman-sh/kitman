import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { fixture, kitBuildTimeout } from './build.test-support'
import { buildKit, DeclarationsInvalid } from './index'

/** The greeting fixture Kit, its `kitman.config.ts` replaced by one whose Schedule names `schedule`. */
const greetingWith = (schedule: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fixture('packages', 'greeting')

    yield* fs.writeFileString(
      `${directory}/kitman.config.ts`,
      `import { defineKit } from '@kitman-sh/sdk/loop'
import greet from './loops/greet'

export default defineKit({
  loops: [greet],
  schedules: {
    morning: { name: 'Morning', loop: 'greet', ${schedule}, rule: { frequency: 'daily', hour: 8, minute: 0 }, timezone: 'UTC' }
  }
})
`
    )

    return directory
  })

describe('kitman.config.ts keys', () => {
  it.live(
    'loads a config that names Teams',
    () =>
      Effect.gen(function* () {
        const built = yield* Effect.flatMap(greetingWith("team: 'api'"), buildKit)

        expect(built.declarations.schedules?.['morning']).toMatchObject({ team: 'api' })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'refuses a Schedule that still names a project, or a codebase, naming team',
    () =>
      Effect.gen(function* () {
        const project = yield* Effect.flip(Effect.flatMap(greetingWith("project: 'api'"), buildKit))
        const codebase = yield* Effect.flip(Effect.flatMap(greetingWith("codebase: 'api'"), buildKit))

        expect(project).toBeInstanceOf(DeclarationsInvalid)
        expect(project).toMatchObject({ reason: expect.stringContaining('`project`, which is now `team`') })
        expect(codebase).toMatchObject({ reason: expect.stringContaining('`codebase`, which is now `team`') })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )
})
