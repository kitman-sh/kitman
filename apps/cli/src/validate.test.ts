import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import { KitBuilder, runEffect } from './commands'
import { CliError } from './errors'
import { Git } from './repo-binding-setup'
import { cliTest, exists, failureMessage, logged, makeDir, writeText } from './test-support'

const repositoryConfig = (value: string) =>
  `import { defineRepository } from '@kitman-sh/sdk/repository'\nexport default defineRepository(${value})\n`

const pinnedImage = `ghcr.io/acme/dev@sha256:${'a'.repeat(64)}`

/** Writes `files` under `root`. */
const files = (root: string, written: Readonly<Record<string, string>>) =>
  Effect.forEach(
    Object.entries(written),
    ([file, content]) =>
      Effect.gen(function* () {
        yield* makeDir(`${root}/${file}`.replace(/\/[^/]+$/u, ''), { recursive: true })
        yield* writeText(`${root}/${file}`, content)
      }),
    { discard: true }
  )

const web = {
  up: { command: 'bun run --cwd apps/web dev --port $PORT' },
  ports: ['PORT'],
  ready: { module: './tools/surfaces/ready.ts' },
  address: 'http://localhost:$PORT',
  prepare: { module: './tools/surfaces/qa-sign-in.ts', secrets: ['QA_PASSWORD'] },
  capture: { module: '@kitman-sh/capture-agent-browser' },
  paths: ['apps/web/**', 'packages/ui/**'],
  guide: 'apps/web/DESIGN.md',
  variants: {
    desktop: { width: 1440, height: 900 },
    phone: { width: 390, height: 844 },
    dark: { colorScheme: 'dark' }
  },
  skills: ['agent-browser']
}

const extending = {
  'kitman.config.ts': repositoryConfig(
    "{ extends: ['./shared'], checks: { test: { command: 'go test ./...', directory: 'cmd', secrets: ['TEST_TOKEN'] }, lint: false }, commands: { start: 'go run .' } }"
  ),
  'shared/kitman.config.ts': repositoryConfig(
    `{ surfaces: { web: ${encodeJsonStringSync(web)} }, checks: { test: 'make test', lint: 'make lint', vet: 'go vet ./...' }, commands: { seed: 'make seed' }, constraints: ['Keep it small.'] }`
  )
}

/** Runs `kitman ${args}` outside any git checkout, or in the one at `checkout`. */
const validate = (args: readonly string[], checkout?: string) =>
  runEffect(['validate', ...args]).pipe(
    Effect.provideService(Git, gitArgs =>
      checkout !== undefined && gitArgs.includes('--show-toplevel')
        ? Effect.succeed(checkout)
        : Effect.fail(new CliError({ message: 'not a git repository' }))
    )
  )

describe('kitman validate', () => {
  it.live("prints a repository config's checks, commands and surfaces with the config each comes from", () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* files(root, { ...extending, 'cmd/main.go': 'package main\n' })
        yield* validate([`${root}/cmd`])

        const output = yield* logged

        expect(output).toContain('kitman.config.ts is a valid repository config')
        expect(output).toContain('test  go test ./...  in cmd, secrets TEST_TOKEN  from kitman.config.ts')
        expect(output).toContain('vet  go vet ./...  from shared/kitman.config.ts')
        expect(output).not.toContain('lint')
        expect(output).toContain('start  go run .  from kitman.config.ts')
        expect(output).toContain('web  http://localhost:$PORT  from shared/kitman.config.ts')
        expect(output).toContain('seed  make seed  from shared/kitman.config.ts')
        expect(output).toContain('Keep it small.  from shared/kitman.config.ts')
      })
    )
  )

  it.live('prints a build command with the platforms it builds for', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* files(root, {
          'kitman.config.ts': repositoryConfig("{ extends: ['./shared'] }"),
          'shared/kitman.config.ts': repositoryConfig(
            "{ commands: { build: { command: 'make images', directory: 'ops', platforms: ['linux/amd64', 'linux/arm64'], emulate: true } } }"
          )
        })
        yield* validate([root])

        expect(yield* logged).toContain(
          'build  make images  in shared/ops, for linux/amd64 and linux/arm64, under emulation where needed  from shared/kitman.config.ts'
        )
      })
    )
  )

  it.live('prints each private host as one, with the config it comes from', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* files(root, {
          'kitman.config.ts': repositoryConfig("{ network: ['github.com', { host: '10.0.0.4:5432', private: true }] }")
        })
        yield* validate([root])

        const output = yield* logged

        expect(output).toContain('github.com  from kitman.config.ts')
        expect(output).toContain('10.0.0.4:5432 (private)  from kitman.config.ts')
      })
    )
  )

  it.live('prints the resolved value with --json', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* files(root, extending)
        yield* validate([root, '--json'])

        expect(decodeJsonStringSync(yield* logged)).toEqual({
          kind: 'repository',
          file: `${root}/kitman.config.ts`,
          profile: {
            surfaces: { web },
            checks: {
              test: { command: 'go test ./...', directory: 'cmd', secrets: ['TEST_TOKEN'] },
              vet: 'go vet ./...'
            },
            commands: { start: 'go run .', seed: 'make seed' },
            constraints: ['Keep it small.']
          },
          sources: {
            surfaces: { web: 'shared/kitman.config.ts' },
            checks: { test: 'kitman.config.ts', vet: 'shared/kitman.config.ts' },
            commands: { start: 'kitman.config.ts', seed: 'shared/kitman.config.ts' },
            constraints: { 'Keep it small.': 'shared/kitman.config.ts' },
            network: {},
            repositories: {},
            settings: {},
            services: {},
            sandbox: {}
          }
        })
      })
    )
  )

  it.live('prints the further repositories of each command with the config each comes from', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* files(root, {
          'kitman.config.ts': repositoryConfig(
            "{ extends: ['./shared'], repositories: [{ repository: 'acme/Site', access: 'push', command: 'export' }] }"
          ),
          'shared/kitman.config.ts': repositoryConfig(
            "{ commands: { export: 'make export' }, repositories: [{ repository: 'acme/docs', access: 'read', command: 'export' }] }"
          )
        })
        yield* validate([root])

        const output = yield* logged

        expect(output).toContain('acme/Site  push for export  from kitman.config.ts')
        expect(output).toContain('acme/docs  read for export  from shared/kitman.config.ts')
      })
    )
  )

  it.live('prints the image or Dockerfile and the platform with the config each comes from', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* files(root, {
          'kitman.config.ts': repositoryConfig(`{ extends: ['./shared'], sandbox: { image: '${pinnedImage}' } }`),
          'shared/kitman.config.ts': repositoryConfig("{ sandbox: { dockerfile: 'Dockerfile', platform: 'macos' } }")
        })
        yield* validate([root])

        const output = yield* logged

        expect(output).toContain(`Image: ${pinnedImage}  from kitman.config.ts`)
        expect(output).toContain('Platform: macos  from shared/kitman.config.ts')
        expect(output).not.toContain('Dockerfile')
      })
    )
  )

  it.live('prints each policy it blocks with the config that does', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* files(root, {
          'kitman.config.ts': repositoryConfig("{ extends: ['./shared'], sandbox: { subscriptions: 'blocked' } }"),
          'shared/kitman.config.ts': repositoryConfig("{ sandbox: { webSearch: 'blocked' } }")
        })
        yield* validate([root])

        const output = yield* logged

        expect(output).toContain('Web search: blocked  from shared/kitman.config.ts')
        expect(output).toContain('Subscription logins: blocked  from kitman.config.ts')
      })
    )
  )

  it.live('prints a Dockerfile, and linux as the platform when no config names one', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* files(root, { 'kitman.config.ts': repositoryConfig("{ sandbox: { dockerfile: 'Dockerfile' } }") })
        yield* validate([root])

        const output = yield* logged

        expect(output).toContain('Dockerfile: Dockerfile  from kitman.config.ts')
        expect(output).toContain('Platform: linux  by default')
        expect(output).not.toContain('Image:')
      })
    )
  )

  it.live('fails naming sandbox.image when its digest is missing', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* files(root, { 'kitman.config.ts': repositoryConfig("{ sandbox: { image: 'node:24' } }") })

        expect(yield* failureMessage(validate([root]))).toContain('sandbox.image: Expected an image pinned by digest')
      })
    )
  )

  it.live('lets a package of a git checkout extend the config at its root', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* files(root, {
          'kitman.config.ts': repositoryConfig("{ checks: { lint: 'make lint' } }"),
          'packages/api/kitman.config.ts': repositoryConfig(
            "{ extends: ['../../kitman.config.ts'], checks: { test: 'go test ./...' }, signOff: true }"
          )
        })
        yield* validate([`${root}/packages/api`], root)

        const output = yield* logged

        expect(output).toContain('packages/api/kitman.config.ts is a valid repository config')
        expect(output).toContain('test  go test ./...  from packages/api/kitman.config.ts')
        expect(output).toContain('lint  make lint  from kitman.config.ts')
        expect(output).toContain("Signs off Kitman's commits: yes  from packages/api/kitman.config.ts")
      })
    )
  )

  it.live('fails naming the key path of each error', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* files(root, {
          'kitman.config.ts': repositoryConfig(
            "{ checks: { test: '' }, commands: { start: { command: 'go run .', url: 'localhost' } }, colour: 'blue' }"
          )
        })

        const message = yield* failureMessage(validate([root]))

        expect(message).toContain('checks.test')
        expect(message).toContain('commands.start.url')
        expect(message).toContain('colour: is not a key Kitman knows')
      })
    )
  )

  it.live('fails when no kitman.config.ts is at or above the path', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* makeDir(`${root}/empty`)

        expect(yield* failureMessage(validate([`${root}/empty`]))).toContain('No kitman.config.ts at or above')
      })
    )
  )

  it.live('validates a Kit as kitman kit build does, and writes no bundle', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const kit = `${root}/acme-kit`
        const built: string[] = []

        yield* files(kit, {
          'package.json': '{ "name": "@acme/loops", "version": "1.0.0" }\n',
          'kitman.config.ts': "import { defineKit } from '@kitman-sh/sdk/loop'\nexport default defineKit({})\n"
        })
        yield* validate([kit]).pipe(
          Effect.provideService(KitBuilder, directory =>
            Effect.sync(() => {
              built.push(directory)

              return {
                name: '@acme/loops',
                version: '1.0.0',
                bundle: new TextEncoder().encode('bundle'),
                digest: 'a'.repeat(64),
                declarations: {
                  loops: [],
                  agents: {},
                  carried: [
                    { name: '@acme/loops', version: '1.0.0', setup: 'b'.repeat(64), loops: ['release'], agents: [] },
                    {
                      name: '@acme/base',
                      version: '2.0.0',
                      setup: 'c'.repeat(64),
                      loops: ['triage'],
                      agents: ['reviewer']
                    }
                  ]
                },
                setupArchives: [],
                protocolVersion: 1,
                provenance: { clean: true },
                overrides: [{ what: 'skill' as const, name: 'research', winner: '@acme/loops', replaced: '@acme/base' }]
              }
            })
          )
        )

        const output = yield* logged

        expect(built).toEqual([kit])
        expect(output).toContain('kitman.config.ts is a valid Kit: @acme/loops 1.0.0')
        expect(output).toContain('release  from @acme/loops 1.0.0')
        expect(output).toContain('triage  from @acme/base 2.0.0')
        expect(output).toContain('reviewer  from @acme/base 2.0.0')
        expect(output).toContain('@acme/loops overrides skill research of @acme/base')
        expect(yield* exists(`${kit}/dist`)).toBe(false)
      })
    )
  )
})
