import * as BunServices from '@effect/platform-bun/BunServices'
import { officialMarketplaceReferences } from '@kitman/core'
import { describe, expect, it } from '@effect/vitest'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import { MarketplaceCatalog, MarketplaceCatalogLive } from './marketplace.service'

const triage = `{
  "id": "sentry-triage",
  "kind": "kit",
  "name": "Sentry triage",
  "publisher": "Acme",
  "description": "Files a Task for each new Sentry issue.",
  "category": "Operations",
  "package": "@acme/sentry-triage",
  "source": { "type": "npm" },
  "loops": [{ "id": "sentry-triage", "export": "sentryTriage" }]
}`

const broken = triage
  .replace('"id": "sentry-triage"', '"id": "broken"')
  .replace(/"loops": .*/u, '"loops": [{ "id": "broken", "export": "not an identifier" }]')

/** Starts the catalog with `KITMAN_MARKETPLACE_REFERENCES` naming a file holding `contents`, or unset. */
const start = (contents?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = `${yield* fs.makeTempDirectoryScoped()}/references.json`

    if (contents !== undefined) yield* fs.writeFileString(path, contents)

    return yield* Layer.build(MarketplaceCatalogLive).pipe(
      Effect.map(context => Context.get(context, MarketplaceCatalog)),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown(contents === undefined ? {} : { KITMAN_MARKETPLACE_REFERENCES: path })
        )
      ),
      Effect.exit
    )
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

describe('Marketplace catalog', () => {
  it.effect('is the shipped references when no file is named', () =>
    Effect.gen(function* () {
      expect(yield* start()).toEqual(Exit.succeed(officialMarketplaceReferences))
    })
  )

  it.effect('adds the references the named file lists', () =>
    Effect.gen(function* () {
      const catalog = yield* start(`[${triage}]`)

      expect(Exit.isSuccess(catalog) && catalog.value.map(reference => reference.id)).toEqual([
        ...officialMarketplaceReferences.map(reference => reference.id),
        'sentry-triage'
      ])
    })
  )

  it.effect('stops the start on an invalid entry, naming it, rather than listing nothing', () =>
    Effect.gen(function* () {
      const catalog = yield* start(`[${triage}, ${broken}]`)

      expect(Exit.isFailure(catalog)).toBe(true)
      expect(String(catalog)).toMatch(/KITMAN_MARKETPLACE_REFERENCES names .*references\.json.*\[1\]\["loops"\]/su)
    })
  )

  it.effect('stops the start on a file it cannot read, and on an id listed twice', () =>
    Effect.gen(function* () {
      expect(String(yield* start('not json'))).toContain('is not a list of Marketplace references')
      expect(String(yield* start(`[${triage}, ${triage}]`))).toContain('lists sentry-triage more than once')
    })
  )
})
