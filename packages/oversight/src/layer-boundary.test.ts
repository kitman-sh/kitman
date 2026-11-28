import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'

const layers = ['domain', 'application', 'infrastructure'] as const

type Layer = (typeof layers)[number]

const isEffect = (specifier: string) => specifier === 'effect' || specifier.startsWith('effect/')

/** What each layer may import besides itself: an inner layer never imports an outer one. */
const allowed: Record<Layer, (specifier: string, target: Layer | undefined) => boolean> = {
  domain: specifier => isEffect(specifier),
  application: (specifier, target) => isEffect(specifier) || target === 'domain',
  infrastructure: () => true
}

const importPattern = /(?:import|export)[^'"]*?from\s+['"]([^'"]+)['"]|import\s+['"]([^'"]+)['"]/g

/** Each import that crosses a layer boundary the wrong way, as `file imports specifier`. */
const layerBoundaryViolations = (src: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const layerOf = (file: string) => layers.find(layer => !path.relative(path.join(src, layer), file).startsWith('..'))

    const files = (yield* fs.readDirectory(src, { recursive: true })).filter(
      file => file.endsWith('.ts') && !file.endsWith('.test.ts')
    )

    const violations = yield* Effect.forEach(files, file =>
      Effect.map(fs.readFileString(path.join(src, file)), source => {
        const layer = layerOf(path.join(src, file))

        return [...source.matchAll(importPattern)].flatMap(match => {
          const specifier = match[1] ?? match[2] ?? ''

          const target = specifier.startsWith('.')
            ? layerOf(path.resolve(path.dirname(path.join(src, file)), specifier))
            : undefined

          return layer === undefined || target === layer || allowed[layer](specifier, target)
            ? []
            : [`${file} imports ${specifier}`]
        })
      })
    )

    return violations.flat().sort()
  })

describe('Oversight layers', () => {
  it.effect('keeps each inner layer from importing an outer one', () =>
    Effect.gen(function* () {
      expect(yield* layerBoundaryViolations(import.meta.dirname)).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('catches a domain that imports anything but effect, and an application that imports infrastructure', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const src = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-oversight-layers-' })

      for (const layer of layers) yield* fs.makeDirectory(`${src}/${layer}`)
      yield* fs.writeFileString(
        `${src}/domain/intent.ts`,
        "import * as Schema from 'effect/Schema'\nimport { runs } from '@kitman/db'\n"
      )
      yield* fs.writeFileString(`${src}/domain/brief.ts`, "export * from '../application/intents'\n")
      yield* fs.writeFileString(
        `${src}/application/intents.ts`,
        "import { intentStore } from '../infrastructure/intent-store'\n"
      )
      yield* fs.writeFileString(`${src}/infrastructure/intent-store.ts`, "import { Intent } from '../domain/intent'\n")

      expect(yield* layerBoundaryViolations(src)).toEqual([
        'application/intents.ts imports ../infrastructure/intent-store',
        'domain/brief.ts imports ../application/intents',
        'domain/intent.ts imports @kitman/db'
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
