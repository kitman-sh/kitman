import { describe, expect, it } from '@effect/vitest'
import { TestFailure } from '@kitman/core/test-failure'
import * as Effect from 'effect/Effect'
import { gateChangeAt, type GateListing, type GateReader } from './repository-gate'

const head = 'a'.repeat(40)

/** A repository whose target branch `main` holds `files`; a key `<head>:path` is a file at the head only. */
const reader = (changed: GateListing | undefined, files: Record<string, string> = {}): GateReader => {
  const onMain = Object.keys(files).filter(key => !key.startsWith(`${head}:`))

  return {
    changedFiles: () => Effect.succeed(changed),
    filesAt: () => Effect.succeed({ paths: onMain }),
    textAt: ({ path, ref }) => Effect.succeed(ref === head ? (files[`${head}:${path}`] ?? files[path]) : files[path])
  }
}

const repositoryConfig = (extendsList: string) =>
  `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository({ extends: [${extendsList}], checks: { test: 'bun test' } })\n`

const kitConfig = "import { defineKit } from '@kitman-sh/sdk/loop'\n\nexport default defineKit({ id: 'docs' })\n"

const at = { head, targetBranch: 'main' }

const gateOf = (paths: readonly string[], files: Record<string, string>) => gateChangeAt(reader({ paths }, files), at)

describe('gateChangeAt', () => {
  it.effect('leaves a change that touches no repository config to the Review', () =>
    Effect.gen(function* () {
      const gate = yield* gateOf(['src/a.ts', 'README.md'], { 'kitman.config.ts': repositoryConfig('') })

      expect(gate).toBeUndefined()
    })
  )

  it.effect('names kitman.config.ts as a gate change, a bumped extends pin among them', () =>
    Effect.gen(function* () {
      const gate = yield* gateOf(['kitman.config.ts', 'src/a.ts'], {
        'kitman.config.ts': repositoryConfig("'@acme/kitman-go@1.4.0'"),
        [`${head}:kitman.config.ts`]: repositoryConfig("'@acme/kitman-go@1.5.0'")
      })

      expect(gate).toContain('kitman.config.ts')
      expect(gate).toContain('only a person approves')
    })
  )

  it.effect('leaves a change of sandbox.image to a person, in the config itself or in one it extends', () =>
    Effect.gen(function* () {
      const inImage = (digit: string) =>
        `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository({ sandbox: { image: 'ghcr.io/acme/dev@sha256:${digit.repeat(64)}' } })\n`

      const own = yield* gateOf(['kitman.config.ts'], {
        'kitman.config.ts': inImage('a'),
        [`${head}:kitman.config.ts`]: inImage('b')
      })

      const inherited = yield* gateOf(['presets/image.ts'], {
        'kitman.config.ts': repositoryConfig("'./presets/image.ts'"),
        'presets/image.ts': inImage('a'),
        [`${head}:presets/image.ts`]: inImage('b')
      })

      expect(own).toContain('only a person approves')
      expect(inherited).toContain('presets/image.ts')
      expect(inherited).toContain('only a person approves')
    })
  )

  it.effect('leaves a change of the further repositories a command may use to a person', () =>
    Effect.gen(function* () {
      const using = (access: string) =>
        `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository({ commands: { export: 'make export' }, repositories: [{ repository: 'acme/site', access: '${access}', command: 'export' }] })\n`

      const gate = yield* gateOf(['kitman.config.ts'], {
        'kitman.config.ts': using('read'),
        [`${head}:kitman.config.ts`]: using('push')
      })

      expect(gate).toContain('let commands use further repositories')
      expect(gate).toContain('only a person approves it, even in full auto')
    })
  )

  it.effect("names a nested repository config, but not a Kit's kitman.config.ts", () =>
    Effect.gen(function* () {
      expect(
        yield* gateOf(['packages/api/kitman.config.ts'], { 'packages/api/kitman.config.ts': repositoryConfig('') })
      ).toContain('packages/api/kitman.config.ts')

      expect(yield* gateOf(['kits/docs/kitman.config.ts'], { 'kits/docs/kitman.config.ts': kitConfig })).toBeUndefined()
    })
  )

  it.effect('reads a config that re-exports a repository config as one, whatever else it names', () =>
    Effect.gen(function* () {
      const files = {
        'kitman.config.ts': "// not a defineKit\nexport { default } from './repo'\n",
        'repo.ts': repositoryConfig('')
      }

      expect(yield* gateOf(['kitman.config.ts'], files)).toContain('kitman.config.ts')
      expect(yield* gateOf(['repo.ts'], files)).toContain('repo.ts')
    })
  )

  it.effect('names a file a config extends or imports, however it names it, read at the target branch', () =>
    Effect.gen(function* () {
      const files = {
        'packages/api/kitman.config.ts': [
          "import { defineRepository } from '@kitman-sh/sdk/repository'",
          "import { checks } from './checks'",
          "const presets = ['../../presets/go.ts', '../../presets/rust']",
          "export default defineRepository({ extends: [...presets, 'github:acme/presets/go#v2.1.0'], checks })"
        ].join('\n'),
        'presets/go.ts':
          "import shared from './shared.json'\nexport default { ...shared, more: await import('./lazy') }",
        'presets/shared.json': '{}',
        'presets/lazy.ts': "module.exports = require('./required')",
        'presets/required.ts': 'export {}',
        'presets/rust/kitman.config.ts': "import { checks } from './checks/index.js'\nexport default { checks }",
        'presets/rust/checks/index.ts': 'export const checks = {}',
        'packages/api/checks.ts': "export const checks = { test: 'go test ./...' }",
        'packages/api/src/main.go': 'package main'
      }

      for (const used of [
        'presets/shared.json',
        'presets/required.ts',
        'presets/rust/checks/index.ts',
        'packages/api/checks.ts'
      ])
        expect(yield* gateOf([used], files)).toContain(used)

      expect(yield* gateOf(['packages/api/src/main.go'], files)).toBeUndefined()
    })
  )

  it.effect('names a file that would shadow one a config imports', () =>
    Effect.gen(function* () {
      const files = {
        'kitman.config.ts': "import checks from './checks'\nexport default defineRepository({ checks })",
        'checks/index.ts': 'export default {}'
      }

      expect(yield* gateOf(['checks.ts'], files)).toContain('checks.ts')
    })
  )

  it.effect("names a file another RepoBinding's config uses, wherever it is", () =>
    Effect.gen(function* () {
      const files = {
        'kitman.config.ts': repositoryConfig(''),
        'packages/b/kitman.config.ts':
          "import ci from './ci'\nimport shared from '../../shared/env'\nexport default defineRepository({ ...ci, ...shared })",
        'packages/b/ci.ts': 'export default {}',
        'shared/env.ts': 'export default {}'
      }

      expect(yield* gateOf(['packages/b/ci.ts'], files)).toContain('packages/b/ci.ts')
      expect(yield* gateOf(['shared/env.ts'], files)).toContain('shared/env.ts')
    })
  )

  it.effect('follows a config through as many files as its evaluator, and leaves more to a person', () =>
    Effect.gen(function* () {
      const importing = (count: number) => ({
        'kitman.config.ts': Array.from({ length: count }, (_, index) => `import f${index} from './c/f${index}'`).join(
          '\n'
        ),
        ...Object.fromEntries(Array.from({ length: count }, (_, index) => [`c/f${index}.ts`, 'export default {}']))
      })

      expect(yield* gateOf(['c/f39.ts'], importing(40))).toContain('c/f39.ts')

      const chained = Object.fromEntries(
        Array.from({ length: 300 }, (_, index) => [`c/f${index}.ts`, `import next from './f${index + 1}'`])
      )

      expect(yield* gateOf(['src/a.ts'], { ...chained, 'kitman.config.ts': "import f from './c/f0'" })).toContain(
        'more than 256 files'
      )
    })
  )

  it.effect('leaves the change to a person when it cannot tell what the change or the repository holds', () =>
    Effect.gen(function* () {
      expect(yield* gateChangeAt(reader(undefined), at)).toContain('cannot list the files it changes')
      expect(yield* gateChangeAt(reader({ paths: ['src/a.ts'], more: true }), at)).toContain('more files')

      const listsSome: GateReader = {
        ...reader({ paths: ['src/a.ts'] }),
        filesAt: () => Effect.succeed({ paths: [], more: true })
      }

      expect(yield* gateChangeAt(listsSome, at)).toContain('only some')

      const listsNone: GateReader = { ...reader({ paths: ['src/a.ts'] }), filesAt: () => Effect.undefined }
      expect(yield* gateChangeAt(listsNone, at)).toContain("cannot list the repository's files")
    })
  )

  it.effect('fails when the forge fails, so the step is tried again', () =>
    Effect.gen(function* () {
      const failing: GateReader = {
        ...reader({ paths: ['src/a.ts'] }),
        changedFiles: () => Effect.fail(new TestFailure({ message: 'GitLab is unavailable' }))
      }

      const failure = yield* Effect.flip(gateChangeAt(failing, at))

      expect(failure.message).toBe('GitLab is unavailable')
    })
  )
})
