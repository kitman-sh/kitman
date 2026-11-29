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

  it.live("syncs Antigravity's skills into ~/.agents/skills and replaces only the plugins it wrote", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-home-' })
      const plugins = `${home}/.gemini/config/plugins`

      const kit = (plugin: string): KitSetupEntry => ({
        name: '@fixture/kit',
        version: '1.0.0',
        archive: {
          setup: {
            instructions: 'INSTRUCTIONS.md',
            skills: [{ name: 'tdd', policy: 'recommended', source: { kind: 'local_path', path: 'skills/tdd' } }],
            plugins: [{ name: plugin, policy: 'required', sources: [{ kind: 'local_path', path: 'plugins/guard' }] }]
          },
          files: {
            'INSTRUCTIONS.md': { utf8: 'Test first.\n' },
            'skills/tdd/SKILL.md': { utf8: '# tdd\n' },
            'plugins/guard/skills/guard/SKILL.md': { utf8: '# guard\n' }
          }
        }
      })

      const sync = (plugin: string, previous?: SyncedKits) =>
        syncKitSetup({
          harness: 'antigravity',
          kits: [kit(plugin)],
          home,
          kitman: { command: 'kitman', args: ['mcp', 'run'] },
          ...(previous === undefined ? undefined : { previous })
        })

      yield* fs.makeDirectory(`${plugins}/mine`, { recursive: true })
      yield* fs.writeFileString(`${home}/.gemini/config/mcp_config.json`, '')
      const first = yield* sync('guard')

      expect(first.synced).toEqual({ skills: ['tdd', 'kitman'], mcpServers: [], plugins: ['guard'] })
      expect(yield* fs.readFileString(`${home}/.agents/skills/tdd/SKILL.md`)).toBe('# tdd\n')
      expect(yield* fs.readFileString(`${plugins}/guard/plugin.json`)).toContain('"name": "guard"')
      expect(yield* fs.readFileString(`${home}/.gemini/config/AGENTS.md`)).toContain('Test first.')
      expect(yield* fs.readFileString(`${home}/.gemini/config/mcp_config.json`)).toBe(
        '{\n  "mcpServers": {\n    "kitman": {\n      "command": "kitman",\n      "args": [\n        "mcp",\n        "run"\n      ]\n    }\n  }\n}\n'
      )

      yield* sync('guard-2', first.synced)

      expect((yield* fs.readDirectory(plugins)).toSorted()).toEqual(['guard-2', 'mine'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
