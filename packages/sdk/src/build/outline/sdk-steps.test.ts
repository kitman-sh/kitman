import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { outlineSteps, readOutlines } from './index'
import { sdkSteps } from './sdk-steps.generated'
import { readSdkSteps } from './sdk-steps'

const loopSources = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.resolve(import.meta.dirname, '../../loop')
  const sources: Record<string, string> = {}

  for (const file of (yield* fs.readDirectory(directory)).toSorted())
    if (file.endsWith('.ts') && !file.endsWith('.test.ts'))
      sources[file] = yield* fs.readFileString(path.join(directory, file))

  return { directory, sources }
})

const kitConfig = `import { defineKit, defineLoop, level } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'

export default defineKit({
  loops: [
    defineLoop({
      id: 'catch-up',
      agents: { implementer: 'implementer' },
      run: () =>
        Effect.gen(function* () {
          yield* level({ changeRequestId: 'c', head: 'h', agent: 'implementer', target: 't', unreviewed: [] })
        })
    })
  ]
})
`

describe('sdkSteps', () => {
  it.effect('holds what the SDK source defines now: run packages/sdk/scripts/generate-sdk-steps.ts when not', () =>
    Effect.gen(function* () {
      const { sources } = yield* loopSources

      expect(Object.keys(sdkSteps)).not.toEqual([])
      expect(readSdkSteps(sources)).toEqual(sdkSteps)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect("reads a Step the SDK defines for a Kit built against the bundled SDK, as against the SDK's source", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { directory } = yield* loopSources
      const kit = yield* fs.makeTempDirectoryScoped()
      const sdk = path.join(kit, 'node_modules', '@kitman-sh', 'sdk')

      const built = yield* Effect.promise(() =>
        Bun.build({
          entrypoints: [path.join(directory, 'index.ts')],
          root: path.resolve(directory, '..'),
          outdir: path.join(sdk, 'dist'),
          target: 'bun',
          define: { 'process.env.NODE_ENV': 'process.env.NODE_ENV' },
          format: 'esm',
          splitting: true,
          packages: 'external'
        })
      )

      expect(built.success).toBe(true)
      yield* fs.writeFileString(
        path.join(sdk, 'package.json'),
        `{ "name": "@kitman-sh/sdk", "type": "module", "exports": { "./loop": { "types": "./types/loop/index.d.ts", "default": "./dist/loop/index.js" } } }`
      )
      yield* fs.writeFileString(path.join(kit, 'package.json'), '{ "name": "catch-up-kit", "type": "module" }')
      yield* fs.writeFileString(path.join(kit, 'kitman.config.ts'), kitConfig)

      const bundled = (yield* readOutlines(kit)).get('catch-up') ?? []
      const level = bundled[0]

      expect(level).toMatchObject({ kind: 'step', step: 'level', defined: true, at: 'kitman.config.ts:11' })
      expect(level?.kind === 'step' ? level.outline : undefined).toEqual(sdkSteps.level?.outline)
      expect(outlineSteps(bundled).map(step => step.step)).toContain('syncBase')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('readSdkSteps', () => {
  it('keys a defined Step by its export name, not by the name its step call gives', () => {
    const steps = readSdkSteps({
      'index.ts': "export * from './step'\nexport * from './catch-up'\n",
      'step.ts': 'export const step = (name, options) => options\n',
      'catch-up.ts': `import * as Effect from 'effect/Effect'
import { step } from './step'

export const catchUp = step('catch-up', { run: () => Effect.void })
`
    })

    expect(Object.keys(steps)).toEqual(['catchUp'])
  })
})
