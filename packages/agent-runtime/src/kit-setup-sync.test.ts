import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type { KitSetupEntry } from './kit-setup-materializer'
import { syncKitSetup, type SyncedKits } from './kit-setup-sync'

const escaping: KitSetupEntry = {
  name: '@fixture/escaping',
  version: '1.0.0',
  archive: {
    setup: { skills: [{ name: '../..', policy: 'recommended', source: { kind: 'local_path', path: '' } }] },
    files: {}
  }
}

/** Syncs `kits` into a fresh home, recording every path the sync asks to remove. */
const syncRecording = (kits: readonly KitSetupEntry[], previous?: SyncedKits) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-home-' })
    const removed: string[] = []

    const recording: FileSystem.FileSystem = {
      ...fs,
      remove: (path, options) =>
        Effect.andThen(
          Effect.sync(() => void removed.push(path)),
          fs.remove(path, options)
        )
    }

    const result = yield* syncKitSetup({
      harness: 'claude',
      kits,
      home,
      kitman: { command: 'kitman', args: ['mcp', 'run'] },
      ...(previous === undefined ? undefined : { previous })
    }).pipe(Effect.provideService(FileSystem.FileSystem, recording), Effect.result)

    return { home, removed, result }
  })

describe('syncKitSetup', () => {
  it.live.each([
    ['a Kit skill', [escaping], undefined],
    ['a skill the previous sync recorded', [], { skills: ['../..'], mcpServers: [] }]
  ] as const)(
    'refuses %s whose name leaves the skills directory, and removes nothing outside it',
    ([, kits, previous]) =>
      Effect.gen(function* () {
        const { home, removed, result } = yield* syncRecording(kits, previous)

        expect(result._tag).toBe('Failure')
        expect(removed.filter(path => !path.startsWith(`${home}/`))).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
