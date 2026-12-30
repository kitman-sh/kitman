import { describe, expect, it } from '@effect/vitest'
import { ForgeProviderError } from '@kitman/application'
import * as Effect from 'effect/Effect'
import { ForgeClient } from '../forge-gateway/client'
import { documented, replayedProvider } from '../forge-gateway/replay.test-support'
import { deployFilesAt, releaseCommandAt } from './deploy-files'

type Entry = { readonly type: 'file' | 'directory' | 'symlink' | 'submodule'; readonly sha?: string }

const revision = 'a'.repeat(40)

const config = (body: string) =>
  `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository(${body})\n`

/** A config that takes 400 milliseconds of its own. */
const busy = (body: string) => `const end = Date.now() + 400\nwhile (Date.now() < end) {}\n${config(body)}`

/** A forge that holds these files, each hashed as `hash of <path>`, with `listed` in place of an entry it would list. */
const forgeOf = (
  files: Readonly<Record<string, string>>,
  {
    entries = {},
    cut = [],
    refuses
  }: {
    readonly entries?: Readonly<Record<string, Entry>>
    readonly cut?: readonly string[]
    readonly refuses?: string
  } = {}
) => ({
  directoryAt: ({ path }: { readonly path: string }) => {
    if (refuses !== undefined) return Effect.fail(new ForgeProviderError('GITHUB_HTTP_500', refuses))
    const under = path === '' ? '' : `${path}/`
    const found = new Map<string, Entry>()

    for (const file of [...Object.keys(files), ...Object.keys(entries)]) {
      if (!file.startsWith(under)) continue
      const [name = '', ...below] = file.slice(under.length).split('/')
      const at = `${under}${name}`
      found.set(name, entries[at] ?? { type: below.length === 0 ? 'file' : 'directory', sha: `hash of ${at}` })
    }

    return Effect.succeed({
      entries: [...found].map(([name, { type, sha }]) => ({ name, type, sha })),
      ...(cut.includes(path) ? { more: true } : undefined)
    })
  },
  textFile: (path: string) => Effect.succeed(files[path])
})

const read = (path: string, kind: 'file' | 'directory' = 'file') => ({
  path,
  status: 'read' as const,
  kind,
  hash: `hash of ${path}`
})

const deployFiles = (forge: ReturnType<typeof forgeOf>, pathPrefix?: string) =>
  Effect.map(deployFilesAt(forge, { revision, ...(pathPrefix === undefined ? undefined : { pathPrefix }) }), files =>
    files.toSorted((left, right) => (left.path < right.path ? -1 : 1))
  )

describe('deployFilesAt', () => {
  it.live('reads the script, the config with the files it is made of, and each listed file or directory', () =>
    Effect.gen(function* () {
      const files = yield* deployFiles(
        forgeOf({
          '.kitman/deploy': '#!/bin/sh',
          'kitman.config.ts': `import { charts } from './deploy/files'\n${config("{ extends: ['./shared/base.ts'], commands: { deploy: { command: '.kitman/deploy', files: [charts, 'infra/values.yaml'] } } }")}`,
          'deploy/files.ts': "export const charts = 'infra/charts/'\n",
          'shared/base.ts': config("{ checks: { test: 'true' } }"),
          'infra/charts/app/Chart.yaml': 'name: app',
          'infra/values.yaml': 'a: 1',
          'src/index.ts': 'export {}'
        })
      )

      expect(files).toEqual([
        read('.kitman/deploy'),
        read('deploy/files.ts'),
        read('infra/charts', 'directory'),
        read('infra/values.yaml'),
        read('kitman.config.ts'),
        read('shared/base.ts')
      ])
    })
  )

  it.live('reads the deploy command a config of the repository that it extends lists files for', () =>
    Effect.gen(function* () {
      const files = yield* deployFiles(
        forgeOf({
          'kitman.config.ts': config("{ extends: ['./base'] }"),
          'base/kitman.config.ts': config("{ commands: { deploy: { command: 'make deploy', files: ['Makefile'] } } }"),
          'base/Makefile': 'deploy:'
        })
      )

      expect(files).toEqual([
        { path: '.kitman/deploy', status: 'absent' },
        read('base/Makefile'),
        read('base/kitman.config.ts'),
        read('kitman.config.ts')
      ])
    })
  )

  it.live(
    'resolves inherited deploy directory and files from a non-root consumer config without doubling prefixes',
    () =>
      Effect.gen(function* () {
        const files = yield* deployFiles(
          forgeOf({
            'apps/web/kitman.config.ts': config("{ extends: ['../shared/kitman.config.ts'] }"),
            'apps/web/.kitman/deploy': '#!/bin/sh',
            'apps/shared/kitman.config.ts': config(
              "{ commands: { deploy: { command: './.kitman/deploy', directory: 'ops', files: ['chart.yaml', '../../infra/common.yaml'] } } }"
            ),
            'apps/shared/ops/.kitman/deploy': '#!/bin/sh',
            'apps/shared/chart.yaml': 'name: web',
            'infra/common.yaml': 'common: true'
          }),
          'apps/web'
        )

        expect(files).toEqual([
          read('apps/shared/chart.yaml'),
          read('apps/shared/kitman.config.ts'),
          read('apps/shared/ops/.kitman/deploy'),
          read('apps/web/.kitman/deploy'),
          read('apps/web/kitman.config.ts'),
          read('infra/common.yaml')
        ])
      })
  )

  it.live('leaves a non-root consumer config unread when an extended config deploy path escapes the repository', () =>
    Effect.gen(function* () {
      const files = yield* deployFiles(
        forgeOf({
          'apps/web/kitman.config.ts': config("{ extends: ['../shared/kitman.config.ts'] }"),
          'apps/shared/kitman.config.ts': config(
            "{ commands: { deploy: { command: './go', files: ['../../../outside'] } } }"
          )
        }),
        'apps/web'
      )

      expect(files).toContainEqual({
        path: 'apps/web/kitman.config.ts',
        status: 'unread',
        reason: 'apps/shared/kitman.config.ts: commands.deploy.files[0]: ../../../outside leads outside the checkout'
      })
    })
  )

  it.live('reads from the directory of the config that applies at the path prefix', () =>
    Effect.gen(function* () {
      const files = yield* deployFiles(
        forgeOf({
          'kitman.config.ts': config('{}'),
          'apps/shop/kitman.config.ts': config("{ commands: { deploy: { command: './go', files: ['../chart'] } } }"),
          'apps/shop/.kitman/deploy': '#!/bin/sh',
          'apps/chart/Chart.yaml': 'name: shop'
        }),
        'apps/shop'
      )

      expect(files).toEqual([
        read('apps/chart', 'directory'),
        read('apps/shop/.kitman/deploy'),
        read('apps/shop/kitman.config.ts')
      ])
    })
  )

  it.live('reads the script in the directory the deploy command runs in too', () =>
    Effect.gen(function* () {
      const files = yield* deployFiles(
        forgeOf({
          'apps/shop/kitman.config.ts': config(
            "{ commands: { deploy: { command: './.kitman/deploy', directory: '../api', files: ['chart.yaml'] } } }"
          ),
          'apps/shop/.kitman/deploy': '#!/bin/sh',
          'apps/shop/chart.yaml': 'name: shop',
          'apps/api/.kitman/deploy': '#!/bin/sh'
        }),
        'apps/shop'
      )

      expect(files).toEqual([
        read('apps/api/.kitman/deploy'),
        read('apps/shop/.kitman/deploy'),
        read('apps/shop/chart.yaml'),
        read('apps/shop/kitman.config.ts')
      ])
    })
  )

  it.live('says a listed file whose hash cannot be known, and keeps the others', () =>
    Effect.gen(function* () {
      const files = yield* deployFiles(
        forgeOf(
          {
            'kitman.config.ts': config(
              "{ commands: { deploy: { command: 'x', files: ['link', 'link/below', 'vendored', 'cut/chart', 'nameless', '../out', '.'] } } }"
            ),
            'cut/chart/Chart.yaml': 'name: app'
          },
          {
            cut: ['cut'],
            entries: {
              link: { type: 'symlink', sha: 'x' },
              vendored: { type: 'submodule', sha: 'x' },
              nameless: { type: 'file' }
            }
          }
        )
      )

      expect(files).toEqual([
        { path: '.', status: 'unread', reason: 'it is the whole repository, which has no hash of its own here' },
        { path: '../out', status: 'unread', reason: 'it leads outside the repository' },
        { path: '.kitman/deploy', status: 'absent' },
        { path: 'cut/chart', status: 'unread', reason: 'the forge lists only a part of cut' },
        read('kitman.config.ts'),
        { path: 'link', status: 'unread', reason: 'link is a symbolic link' },
        { path: 'link/below', status: 'unread', reason: 'link is a symbolic link' },
        { path: 'nameless', status: 'unread', reason: 'the forge gives no hash of nameless' },
        { path: 'vendored', status: 'unread', reason: 'vendored is a submodule' }
      ])
    })
  )

  it.live.each<[string, Readonly<Record<string, string>>, RegExp]>([
    ['there is no config', { Makefile: 'deploy:' }, /the repository has no kitman\.config\.ts/u],
    [
      'the config does not evaluate',
      { 'kitman.config.ts': config('{ commands: { deploy: 1 } }') },
      /commands\.deploy/u
    ],
    [
      'the config never ends',
      { 'kitman.config.ts': `for (;;) {}\n${config('{}')}` },
      /it did not finish within a second/u
    ],
    [
      'the configs it is made of together take too long',
      {
        'kitman.config.ts': busy("{ extends: ['./one.ts', './two.ts'] }"),
        'one.ts': busy('{}'),
        'two.ts': busy('{}')
      },
      // Each has time enough alone. Which one the shared second ends in depends on the machine.
      /it did not finish within a second/u
    ],
    [
      'it extends a git tag, which can move',
      { 'kitman.config.ts': config("{ extends: ['github:acme/base#v1'], commands: { deploy: 'x' } }") },
      /github:acme\/base#v1, a tag, which can move; pin it to a commit/u
    ],
    [
      'its deploy command may come from a package',
      { 'kitman.config.ts': config("{ extends: ['@acme/base@1.2.3'] }") },
      /its deploy command may come from @acme\/base@1\.2\.3/u
    ]
  ])('leaves the config unread when %s', ([, files, reason]) =>
    Effect.gen(function* () {
      expect(yield* deployFiles(forgeOf(files))).toContainEqual({
        path: 'kitman.config.ts',
        status: 'unread',
        reason: expect.stringMatching(reason)
      })
    })
  )

  it.live('needs nothing of a pinned config elsewhere once the repository declares its own deploy command', () =>
    Effect.gen(function* () {
      const files = yield* deployFiles(
        forgeOf({
          'kitman.config.ts': config(
            `{ extends: ['@acme/base@1.2.3', 'github:acme/base#${'b'.repeat(40)}'], commands: { deploy: '.kitman/deploy' } }`
          )
        })
      )

      expect(files).toEqual([{ path: '.kitman/deploy', status: 'absent' }, read('kitman.config.ts')])
    })
  )

  it.live('leaves every file unread when the forge refuses', () =>
    Effect.gen(function* () {
      const files = yield* deployFiles(forgeOf({ 'kitman.config.ts': config('{}') }, { refuses: 'the forge is away' }))

      expect(files.map(file => file.status)).toEqual(['unread', 'unread'])
    })
  )
})

describe('releaseCommandAt', () => {
  it.live('returns none when no kitman.config.ts or no commands.release exists', () =>
    Effect.gen(function* () {
      expect(yield* releaseCommandAt(forgeOf({}), { revision })).toEqual({ status: 'none' })
      expect(yield* releaseCommandAt(forgeOf({ 'kitman.config.ts': config('{}') }), { revision })).toEqual({
        status: 'none'
      })
    })
  )

  it.live('reads a string or object commands.release declaration', () =>
    Effect.gen(function* () {
      expect(
        yield* releaseCommandAt(
          forgeOf({ 'kitman.config.ts': config("{ commands: { release: 'bun run release' } }") }),
          { revision }
        )
      ).toEqual({ status: 'configured', command: 'bun run release', configFile: 'kitman.config.ts' })

      expect(
        yield* releaseCommandAt(
          forgeOf({
            'apps/web/kitman.config.ts': config(
              "{ commands: { release: { command: './scripts/release.sh', directory: 'ops' } } }"
            )
          }),
          { revision, pathPrefix: 'apps/web' }
        )
      ).toEqual({
        status: 'configured',
        command: './scripts/release.sh',
        directory: 'ops',
        configFile: 'apps/web/kitman.config.ts'
      })
    })
  )

  it.live('follows relative extends and anchors directory onto the consumer config directory', () =>
    Effect.gen(function* () {
      expect(
        yield* releaseCommandAt(
          forgeOf({
            'apps/web/kitman.config.ts': config("{ extends: ['../shared/kitman.config.ts'] }"),
            'apps/shared/kitman.config.ts': config(
              "{ commands: { release: { command: './scripts/release.sh', directory: 'ops' } } }"
            )
          }),
          { revision, pathPrefix: 'apps/web' }
        )
      ).toEqual({
        status: 'configured',
        command: './scripts/release.sh',
        directory: '../shared/ops',
        configFile: 'apps/web/kitman.config.ts'
      })
    })
  )

  it.live('returns unread when commands.release may come from an external extends source or the forge refuses', () =>
    Effect.gen(function* () {
      expect(
        yield* releaseCommandAt(forgeOf({ 'kitman.config.ts': config("{ extends: ['@acme/base@1.2.3'] }") }), {
          revision
        })
      ).toMatchObject({
        status: 'unread',
        reason: expect.stringMatching(/its release command may come from @acme\/base@1\.2\.3/u)
      })

      expect(
        yield* releaseCommandAt(forgeOf({ 'kitman.config.ts': config('{}') }, { refuses: 'the forge is away' }), {
          revision
        })
      ).toMatchObject({ status: 'unread', reason: expect.stringMatching(/the forge is away/u) })
    })
  )

  it.live('respects extends precedence for external vs local configs and refuses movable refs', () =>
    Effect.gen(function* () {
      expect(
        yield* releaseCommandAt(
          forgeOf({
            'kitman.config.ts': config("{ extends: ['@acme/base@1.2.3', './local.ts'] }"),
            'local.ts': config("{ commands: { release: 'bun run release' } }")
          }),
          { revision }
        )
      ).toMatchObject({
        status: 'unread',
        reason: expect.stringMatching(/its release command may come from @acme\/base@1\.2\.3/u)
      })

      expect(
        yield* releaseCommandAt(
          forgeOf({
            'kitman.config.ts': config("{ extends: ['./local.ts', '@acme/base@1.2.3'] }"),
            'local.ts': config("{ commands: { release: 'bun run release' } }")
          }),
          { revision }
        )
      ).toEqual({
        status: 'configured',
        command: 'bun run release',
        configFile: 'kitman.config.ts'
      })

      expect(
        yield* releaseCommandAt(forgeOf({ 'kitman.config.ts': config("{ extends: ['github:acme/base#v1'] }") }), {
          revision
        })
      ).toMatchObject({
        status: 'unread',
        reason: expect.stringMatching(/github:acme\/base#v1, a tag, which can move; pin it to a commit/u)
      })
    })
  )
})

describe('a forge directory at a commit', () => {
  const repo = { owner: 'acme', name: 'shop', id: '7' }

  it.live('is asked of GitHub by its own hash', () =>
    Effect.gen(function* () {
      const { provider } = replayedProvider('github', [
        documented('GET', 'https://api.github.com/repos/acme/shop/git/trees/t1', 200, {
          sha: 't1',
          truncated: false,
          tree: [
            { path: 'charts', mode: '040000', type: 'tree', sha: 't2' },
            { path: 'link', mode: '120000', type: 'blob', sha: 'b1' }
          ]
        })
      ])

      expect(yield* new ForgeClient(provider, repo).directoryAt({ revision, path: 'infra', hash: 't1' })).toEqual({
        entries: [
          { name: 'charts', type: 'directory', sha: 't2' },
          { name: 'link', type: 'symlink', sha: 'b1' }
        ]
      })
    })
  )

  it.live('is said to be cut short when GitHub leaves some out', () =>
    Effect.gen(function* () {
      const { provider } = replayedProvider('github', [
        documented('GET', `https://api.github.com/repos/acme/shop/git/trees/${revision}`, 200, {
          sha: 't1',
          truncated: true,
          tree: []
        })
      ])

      expect(yield* new ForgeClient(provider, repo).directoryAt({ revision, path: '' })).toEqual({
        entries: [],
        more: true
      })
    })
  )

  it.live('is asked of GitLab by its path', () =>
    Effect.gen(function* () {
      const { provider } = replayedProvider('gitlab', [
        documented(
          'GET',
          `https://gitlab.com/api/v4/projects/acme%2Fshop/repository/tree?ref=${revision}&path=infra`,
          200,
          [{ id: 't2', name: 'charts', type: 'tree', path: 'infra/charts', mode: '040000' }]
        )
      ])

      expect(yield* new ForgeClient(provider, repo).directoryAt({ revision, path: 'infra', hash: 't1' })).toEqual({
        entries: [{ name: 'charts', type: 'directory', sha: 't2' }]
      })
    })
  )
})
