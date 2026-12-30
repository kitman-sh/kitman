import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import type { VerificationWorkUnit } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { runCommand } from './command'
import { verificationExecutor } from './verification-executor'
import { repositoryConfig, work } from './verification-executor.test-support'

type Files = Readonly<Record<string, string | null>>

/** An origin whose `main` holds `base`, with `changed` over it on `proposed` and `since` on `main` after that. */
const changedRepository = ({ base, changed, since = {} }: { base: Files; changed: Files; since?: Files }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-profile-change-seed-' })
    const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-profile-change-origin-' })
    const git = (...args: string[]) => runCommand('git', ['-C', seed, ...args])

    const commit = (files: Files) =>
      Effect.gen(function* () {
        for (const [file, text] of Object.entries(files)) {
          if (text === null) {
            yield* fs.remove(`${seed}/${file}`)
            continue
          }

          yield* fs.makeDirectory(`${seed}/${file}`.replace(/\/[^/]*$/u, ''), { recursive: true })
          yield* fs.writeFileString(`${seed}/${file}`, text)
        }

        yield* git('add', '--all')
        yield* git(
          '-c',
          'user.name=Kitman',
          '-c',
          'user.email=kitman@example.test',
          'commit',
          '--allow-empty',
          '-m',
          'change'
        )

        return (yield* git('rev-parse', 'HEAD')).trim()
      })

    yield* git('init', '--initial-branch', 'main')
    const forked = yield* commit({ 'README.md': 'hello\n', ...base })

    yield* git('checkout', '-b', 'proposed')
    const head = yield* commit(changed)

    yield* git('checkout', 'main')
    yield* commit(since)
    yield* runCommand('git', ['clone', '--bare', seed, origin])

    return { origin, forked, head }
  })

const profileChangeOf = (
  files: Parameters<typeof changedRepository>[0],
  { pathPrefix, ...more }: Partial<VerificationWorkUnit> & { readonly pathPrefix?: string } = {}
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const repository = yield* changedRepository(files)
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-profile-change-replica-' })

    const unit = work(repository.origin, 'origin/main')

    const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.die('no checks to look up') })({
      ...unit,
      repoBinding: { ...unit.repoBinding, ...(pathPrefix === undefined ? undefined : { pathPrefix }) },
      checks: [],
      profileChange: { base: 'origin/main', head: 'origin/proposed' },
      ...more
    })

    return { ...repository, outcome }
  })

const config = 'kitman.config.ts'

const kit = (name: string) =>
  `import { defineKit } from '@kitman-sh/sdk/loop'\n\nexport default defineKit({ name: '${name}' })\n`

describe('reading what a change does to the Repository Profile', () => {
  it.live('gives the one host added, whatever the base branch gained since', () =>
    Effect.gen(function* () {
      const checks = "checks: { test: 'true' }"

      const { outcome, forked, head } = yield* profileChangeOf({
        base: { [config]: repositoryConfig(`{ ${checks}, network: ['a.example.com', 'c.example.com'] }`) },
        changed: {
          [config]: repositoryConfig(`{ ${checks}, network: ['a.example.com', 'b.example.com', 'c.example.com'] }`)
        },
        since: { [config]: repositoryConfig("{ checks: { test: 'false' } }"), 'other.txt': 'other\n' }
      })

      expect(outcome).toMatchObject({ status: 'completed' })
      expect(outcome.evidence?.profileChange).toEqual({
        base: forked,
        head,
        changed: [{ path: 'network["b.example.com"]', change: 'added' }],
        files: [config],
        config
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('names the one config it read, beside a nested and a Kit config the change also edits', () =>
    Effect.gen(function* () {
      const { outcome } = yield* profileChangeOf({
        base: {
          [config]: repositoryConfig("{ checks: { test: 'true' } }"),
          'apps/web/kitman.config.ts': repositoryConfig("{ checks: { test: 'true' } }"),
          'kits/own/kitman.config.ts': kit('own')
        },
        changed: {
          [config]: repositoryConfig("{ checks: { test: 'true' }, network: ['b.example.com'] }"),
          'apps/web/kitman.config.ts': repositoryConfig("{ checks: { test: 'exit 0' } }"),
          'kits/own/kitman.config.ts': kit('other')
        }
      })

      expect(outcome.evidence?.profileChange).toMatchObject({
        changed: [{ path: 'network["b.example.com"]', change: 'added' }],
        files: ['apps/web/kitman.config.ts', config, 'kits/own/kitman.config.ts'],
        config
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('names a check it also edits, and every other file it changes', () =>
    Effect.gen(function* () {
      const { outcome } = yield* profileChangeOf({
        base: { [config]: repositoryConfig("{ checks: { test: { command: 'true', paths: ['src/**'] } } }") },
        changed: {
          [config]: repositoryConfig(
            "{ checks: { test: { command: 'exit 0', paths: ['src/**'] } }, network: ['b.example.com'] }"
          ),
          'README.md': 'bye\n'
        }
      })

      expect(outcome.evidence?.profileChange).toMatchObject({
        changed: [
          { path: 'checks.test.command', change: 'changed' },
          { path: 'network["b.example.com"]', change: 'added' }
        ],
        files: ['README.md', config]
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('tells a private host from a public one, and a removed host from an added one', () =>
    Effect.gen(function* () {
      const { outcome } = yield* profileChangeOf({
        base: { [config]: repositoryConfig("{ network: ['old.example.com'] }") },
        changed: { [config]: repositoryConfig("{ network: [{ host: 'b.example.com', private: true }] }") }
      })

      expect(outcome.evidence?.profileChange?.changed).toEqual([
        { path: 'network["b.example.com (private)"]', change: 'added' },
        { path: 'network["old.example.com"]', change: 'removed' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('finds only the host in the config a repository without one gets', () =>
    Effect.gen(function* () {
      const { outcome } = yield* profileChangeOf({
        base: {},
        changed: { [config]: repositoryConfig("{ network: ['b.example.com'] }") }
      })

      expect(outcome.evidence?.profileChange).toMatchObject({
        changed: [{ path: 'network["b.example.com"]', change: 'added' }],
        files: [config]
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('shows the conventional checks a first config takes away', () =>
    Effect.gen(function* () {
      const { outcome } = yield* profileChangeOf({
        base: { 'package.json': '{ "scripts": { "test": "true" } }\n', 'bun.lock': '' },
        changed: { [config]: repositoryConfig("{ network: ['b.example.com'] }") }
      })

      expect(outcome.evidence?.profileChange?.changed).toContainEqual({ path: 'checks.test', change: 'removed' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  const packaged = {
    'package.json': '{ "scripts": { "test": "vitest run", "lint": "oxlint", "setup": "true" } }\n',
    'bun.lock': ''
  }

  const keepsTasks = repositoryConfig(`{
    checks: {
      test: { command: 'bun run test', changedCommand: 'bun run test --changed' },
      lint: { command: 'bun run lint' }
    },
    commands: { setup: 'bun run setup' },
    network: ['b.example.com']
  }`)

  it.live('finds only the host in a first config that keeps the conventional tasks', () =>
    Effect.gen(function* () {
      const { outcome } = yield* profileChangeOf({ base: packaged, changed: { [config]: keepsTasks } })

      expect(outcome.evidence?.profileChange).toMatchObject({
        changed: [{ path: 'network["b.example.com"]', change: 'added' }],
        files: [config],
        config
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("takes a package's tasks as kept only in a config of its own directory", () =>
    Effect.gen(function* () {
      const base = Object.fromEntries(Object.entries(packaged).map(([file, text]) => [`apps/web/${file}`, text]))

      const changeIn = (file: string) =>
        Effect.map(
          profileChangeOf({ base, changed: { [file]: keepsTasks } }, { pathPrefix: 'apps/web' }),
          ({ outcome }) => outcome.evidence?.profileChange
        )

      expect(yield* changeIn('apps/web/kitman.config.ts')).toMatchObject({
        changed: [{ path: 'network["b.example.com"]', change: 'added' }],
        config: 'apps/web/kitman.config.ts'
      })
      expect((yield* changeIn(config))?.changed).toContainEqual({ path: 'checks.lint', change: 'changed' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each([
    { at: 'the root', file: config, base: {}, binding: {} },
    { at: 'the path prefix', file: `apps/web/${config}`, base: {}, binding: { pathPrefix: 'apps/web' } },
    {
      at: 'the path prefix, below a repository config',
      file: `a/${config}`,
      base: { [config]: repositoryConfig("{ network: ['a.example.com'] }") },
      binding: { pathPrefix: 'a' }
    }
  ])("names the Kit's config a repository config replaces at $at", ({ file, base, binding }) =>
    Effect.gen(function* () {
      const { outcome } = yield* profileChangeOf(
        {
          base: { ...base, [file]: kit('own') },
          changed: { [file]: repositoryConfig("{ network: ['b.example.com'] }") }
        },
        binding
      )

      expect(outcome.evidence?.profileChange).toMatchObject({
        files: [file],
        config: file,
        kitConfig: file
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("names the Kit's config that leaves a repository's own no place, though nothing changed", () =>
    Effect.gen(function* () {
      const { outcome } = yield* profileChangeOf({ base: { [config]: kit('own') }, changed: {} })

      expect(outcome.evidence?.profileChange).toMatchObject({ changed: [], files: [], kitConfig: config })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("names no Kit's config when the host goes in the repository config above it", () =>
    Effect.gen(function* () {
      const { outcome } = yield* profileChangeOf(
        {
          base: { [config]: repositoryConfig("{ checks: { test: 'true' } }"), [`apps/web/${config}`]: kit('own') },
          changed: { [config]: repositoryConfig("{ checks: { test: 'true' }, network: ['b.example.com'] }") }
        },
        { pathPrefix: 'apps/web' }
      )

      expect(outcome.evidence?.profileChange).toMatchObject({ files: [config], config })
      expect(outcome.evidence?.profileChange).not.toHaveProperty('kitConfig')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails with why when a revision names no commit or the config does not evaluate', () =>
    Effect.gen(function* () {
      const gone = yield* profileChangeOf(
        { base: {}, changed: {} },
        { profileChange: { base: 'origin/main', head: 'origin/gone' } }
      )

      const broken = yield* profileChangeOf({
        base: {},
        changed: { [config]: repositoryConfig("{ network: ['not a host'] }") }
      })

      expect(gone.outcome).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringContaining('`origin/gone` names no commit')
      })
      expect(broken.outcome).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringContaining('At `origin/proposed`')
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
