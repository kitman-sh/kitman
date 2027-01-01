import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { evaluateRepositoryConfig, findRepositoryConfig, listedDeployFiles, RepositoryConfigInvalid } from './evaluate'
import * as repository from './index'
import { sdkModuleExports } from './sandbox'

/**
 * A checkout holding `files`, with no package.json or node_modules unless given, beside `outside.json` and an
 * `outside` directory that are not part of it. Both live in one scoped directory.
 */
const checkout = (files: Readonly<Record<string, string>>, links: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const base = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-repository-' })
    const root = path.join(base, 'checkout')

    yield* fs.makeDirectory(path.join(base, 'outside'), { recursive: true })
    yield* fs.writeFileString(path.join(base, 'outside.json'), '"outside"')
    yield* fs.writeFileString(
      path.join(base, 'outside', 'kitman.config.ts'),
      "import { defineRepository } from '@kitman-sh/sdk/repository'\nexport default defineRepository({})\n"
    )

    for (const [file, content] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
      yield* fs.writeFileString(path.join(root, file), content)
    }

    for (const [link, target] of Object.entries(links)) {
      yield* fs.makeDirectory(path.dirname(path.join(root, link)), { recursive: true })
      yield* fs.symlink(target, path.join(root, link))
    }

    return root
  })

const sdkImport = "import { defineRepository } from '@kitman-sh/sdk/repository'\n"

const pinnedImage = `ghcr.io/acme/dev:1.4.0@sha256:${'a'.repeat(64)}`

const failure = (files: Readonly<Record<string, string>>, links: Readonly<Record<string, string>> = {}) =>
  checkout(files, links).pipe(
    Effect.flatMap(root => Effect.flip(evaluateRepositoryConfig(root, 'kitman.config.ts'))),
    Effect.tap(error => Effect.sync(() => expect(error).toBeInstanceOf(RepositoryConfigInvalid)))
  )

describe('defineRepository', () => {
  it.live('gives a check a tier and an affected command, and refuses a pipeline check in the inner tier', () =>
    Effect.gen(function* () {
      const root = yield* checkout({
        'kitman.config.ts': `${sdkImport}export default defineRepository({ checks: { test: { command: 'make test', tier: 'inner', affected: 'make affected' } } })`
      })

      expect((yield* evaluateRepositoryConfig(root, 'kitman.config.ts')).checks).toEqual({
        test: { command: 'make test', tier: 'inner', affected: 'make affected' }
      })

      const refused = yield* failure({
        'kitman.config.ts': `${sdkImport}export default defineRepository({ checks: { ci: { command: 'make ci', pipeline: true, tier: 'inner' } } })`
      })

      expect(refused.message).toContain('A pipeline check is always a `gate` check')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it('types start like any other command', () => {
    const config = repository.defineRepository({
      commands: {
        start: { command: 'go run .' },
        setup: 'go mod download',
        seed: 'go run ./seed'
      }
    })

    expect(config.commands?.start).toEqual({ command: 'go run .' })
  })

  it('types a build command with the platforms it builds images for', () => {
    const config = repository.defineRepository({
      commands: { build: { command: 'make images', platforms: ['linux/arm64'], emulate: true }, seed: 'make seed' }
    })

    expect(config.commands?.build).toEqual({ command: 'make images', platforms: ['linux/arm64'], emulate: true })
  })

  it('exports at runtime what the evaluator supplies as @kitman-sh/sdk/repository', () => {
    expect(Object.keys(repository).sort()).toEqual([...sdkModuleExports].sort())
  })
})

describe('evaluateRepositoryConfig', () => {
  const surface = "{ up: { command: 'dev $PORT' }, ports: ['PORT'], address: 'localhost:$PORT', paths: ['web/**'] }"

  for (const [field, value] of [
    ['up', "'dev'"],
    ['ready', "{ command: 'wait', module: './wait' }"],
    ['capture', '{}'],
    ['prepare', "{ module: './prepare', directory: 'web' }"],
    ['paths', '[]'],
    ['guide', "'/absolute/guide.md'"],
    ['address', "'localhost:$OTHER'"],
    ['address', "'localhost:${OTHER}'"],
    ['up.command', "{ command: 'dev $OTHER' }"],
    ['up.command', "{ command: 'dev --port ${OTHER}' }"],
    ['ports', "['PORT', 'PORT']"],
    ['ports', "['port']"],
    ['variants', "{ 'bad name': {} }"],
    ['variants', '{ phone: [] }']
  ] as const)
    it.live(`rejects surfaces.web.${field} = ${value}`, () =>
      Effect.gen(function* () {
        const key = field.split('.')[0]

        const error = yield* failure({
          'kitman.config.ts':
            sdkImport + `export default defineRepository({ surfaces: { web: { ...${surface}, ${key}: ${value} } } })`
        })

        expect(error.reason).toContain(`surfaces.web.${field}`)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

  for (const [missing, expected] of [
    ['paths', 'paths'],
    ['ports', 'ready']
  ])
    it.live(`rejects a surface without ${missing}`, () =>
      Effect.gen(function* () {
        const error = yield* failure({
          'kitman.config.ts':
            sdkImport +
            `const web = ${surface}; delete web.${missing}; export default defineRepository({ surfaces: { web } })`
        })

        expect(error.reason).toContain(`surfaces.web.${expected}:`)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

  it.live('evaluates a config with no package.json or node_modules to its Repository Profile', () =>
    Effect.gen(function* () {
      const root = yield* checkout({
        'kitman.config.ts': [
          "import { defineRepository, reservedCommandNames } from '@kitman-sh/sdk/repository'",
          "import type { RepositoryCheck } from '@kitman-sh/sdk/repository'",
          "import { testCommand } from './kitman/commands'",
          "import hosts from './..tools/hosts.json'",
          '',
          "const lint: RepositoryCheck = { command: 'golangci-lint run', directory: 'cmd', secrets: ['LINT_TOKEN'] }",
          '',
          'export default defineRepository({',
          '  checks: { test: testCommand, lint },',
          '  commands: { setup: "go mod download", start: "bun dev", seed: "go run ./seed" },',
          '  constraints: [`Reserved commands: ${reservedCommandNames.join(", ")}`],',
          '  network: hosts,',
          '  sandbox: { services: [{ kind: "postgres", checks: ["test"] }], registry: "images" }',
          '})',
          ''
        ].join('\n'),
        'kitman/commands.ts': "export const testCommand: string = ['go', 'test', './...'].join(' ')\n",
        '..tools/hosts.json': '["proxy.golang.org"]'
      })

      expect(yield* evaluateRepositoryConfig(root, 'kitman.config.ts')).toEqual({
        checks: {
          test: 'go test ./...',
          lint: { command: 'golangci-lint run', directory: 'cmd', secrets: ['LINT_TOKEN'] }
        },
        commands: {
          setup: 'go mod download',
          start: 'bun dev',
          seed: 'go run ./seed'
        },
        constraints: ['Reserved commands: setup, after-merge, deploy, release'],
        network: ['proxy.golang.org'],
        sandbox: { services: [{ kind: 'postgres', checks: ['test'] }], registry: 'images' }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each<readonly [string, string, RegExp]>([
    ['reaches the network', "fetch('https://example.com')\nexport default defineRepository({})", /reaches for fetch/],
    [
      'imports from the network',
      "import x from 'https://example.com/x.js'\nexport default defineRepository({ constraints: [x] })",
      /imports https:\/\/example\.com\/x\.js/
    ],
    [
      'reads the environment',
      'export default defineRepository({ constraints: [process.env.HOME] })',
      /reaches for process/
    ],
    [
      'reads NODE_ENV',
      'export default defineRepository({ constraints: [process.env.NODE_ENV] })',
      /reaches for process/
    ],
    [
      'reads the environment through Bun',
      'export default defineRepository({ constraints: [Bun.env.HOME] })',
      /reaches for Bun/
    ],
    [
      'reaches the host through the global object',
      "export default defineRepository({ constraints: [globalThis.constructor.constructor('return process')().env.HOME] })",
      /reaches for process/
    ],
    [
      'reads the environment in work it discards',
      'Promise.resolve().then(() => process.env.HOME).catch(() => undefined)\nexport default defineRepository({})',
      /reaches for process/
    ],
    [
      'reads the environment in a catch block',
      'let home = "none"\ntry { home = process.env.HOME } catch {}\nexport default defineRepository({ constraints: [home] })',
      /reaches for process/
    ],
    [
      'imports a runtime module',
      "import { writeFileSync } from 'node:fs'\nwriteFileSync('written', 'x')\nexport default defineRepository({})",
      /imports node:fs/
    ],
    [
      'imports a runtime module it does not use',
      "import { writeFileSync } from 'node:fs'\nexport default defineRepository({})",
      /imports node:fs/
    ],
    [
      'imports a package',
      "import * as Effect from 'effect/Effect'\nexport default defineRepository({ constraints: [String(Effect)] })",
      /imports effect\/Effect/
    ],
    [
      'imports an absolute path',
      "import x from '/etc/hostname'\nexport default defineRepository({ constraints: [x] })",
      /imports \/etc\/hostname/
    ],
    [
      'imports a file outside the checkout',
      "import x from '../outside.json'\nexport default defineRepository({ constraints: [x] })",
      /outside the checkout/
    ],
    [
      'imports a link that leads outside the checkout',
      "import x from './linked.json'\nexport default defineRepository({ constraints: [x] })",
      /linked\.json leads outside the checkout/
    ],
    [
      'imports with import()',
      "const x = await import('./write.ts')\nexport default defineRepository({})",
      /imports \.\/write\.ts with import\(\)/
    ],
    [
      'imports a computed specifier at runtime',
      'eval(\'imp\' + \'ort("./wri" + "te.ts")\').catch(() => undefined)\nexport default defineRepository({})',
      /imports \.\/write\.ts/
    ],
    [
      'runs a macro',
      "import { write } from './write.ts' with { type: 'macro' }\nexport default defineRepository({ constraints: [write()] })",
      /Macros are disabled/
    ],
    ['never finishes', 'while (true) {}\nexport default defineRepository({})', /did not finish/],
    [
      'queues promise jobs without end',
      'const again = () => Promise.resolve().then(again)\nagain()\nexport default defineRepository({})',
      /queues more than 100000 promise jobs/
    ],
    ['awaits forever', 'await new Promise(() => {})\nexport default defineRepository({})', /never settles/],
    [
      'exhausts its memory',
      'const held = []\nfor (;;) held.push(new Array(100_000).fill(held.length))\nexport default defineRepository({})',
      /out of memory|did not finish/
    ],
    ['has no default export', 'export const config = defineRepository({})', /no default export/],
    [
      'default-exports a value defineRepository did not return',
      'export default { checks: { test: "go test ./..." } }',
      /not what defineRepository from @kitman-sh\/sdk\/repository returns/
    ],
    [
      'holds a function',
      'export default defineRepository({ commands: { seed: () => "go run ./seed" } })',
      /^commands\.seed is a function, not a plain value$/
    ],
    [
      'holds a symbol key',
      "export default defineRepository({ checks: { [Symbol('test')]: 'go test' } })",
      /^checks has a symbol key/
    ],
    [
      'holds a named key on an array',
      "const constraints = Object.assign(['Keep it stable'], { extra: 'x' })\nexport default defineRepository({ constraints })",
      /^constraints\.extra is a named key of an array/
    ]
  ])(
    'fails when the config %s',
    ([, config, reason]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path

        const root = yield* checkout(
          {
            'kitman.config.ts': sdkImport + config,
            'write.ts':
              "import { writeFileSync } from 'node:fs'\nexport const write = () => { writeFileSync('written', 'x'); return 'x' }\n"
          },
          { 'linked.json': '../outside.json' }
        )

        const error = yield* Effect.flip(evaluateRepositoryConfig(root, 'kitman.config.ts'))

        expect(error).toBeInstanceOf(RepositoryConfigInvalid)
        expect(error.reason).toMatch(reason)
        expect(yield* fs.exists(path.join(root, 'written'))).toBe(false)
        expect(yield* fs.exists('written')).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    20_000
  )

  it.live('fails with the key path of each unknown key and wrong type', () =>
    Effect.gen(function* () {
      const error = yield* failure({
        'kitman.config.ts': [
          sdkImport,
          'const config = {',
          '  checks: { test: { command: "go test ./...", retries: 2 }, lint: 3, "unit.api": { command: "go test", directory: 3 } },',
          '  commands: { start: { command: "go run .", url: "http://localhost" }, seed: { command: "go run ./seed", cwd: "seed" }, "after-merge": 4 },',
          '  sandbox: { services: [{ kind: "mysql", checks: ["test"] }], registry: "registry.gitlab.com/acme" },',
          '  network: ["not a host"],',
          '  constraints: undefined,',
          '  colour: "red",',
          '  shade: undefined,',
          '  "": "empty"',
          '}',
          'Object.defineProperty(config, "__proto__", { value: "x", enumerable: true })',
          'export default defineRepository(config)'
        ].join('\n')
      })

      expect(error.reason.split('; ')).toEqual(
        expect.arrayContaining([
          'colour: is not a key Kitman knows',
          'shade: is not a key Kitman knows',
          '[""]: is not a key Kitman knows',
          '__proto__: is not a key Kitman knows',
          expect.stringMatching(/^constraints: Expected/),
          'checks.test.retries: is not a key Kitman knows',
          expect.stringMatching(/^checks\.lint: Expected/),
          expect.stringMatching(/^checks\["unit\.api"\]\.directory: Expected/),
          expect.stringMatching(/^commands\.start\.url: /),
          'commands.seed.cwd: is not a key Kitman knows',
          expect.stringMatching(/^commands\["after-merge"\]: Expected/),
          expect.stringMatching(/^sandbox\.services\[0\]\.kind: Expected "postgres"/),
          expect.stringMatching(/^sandbox\.registry: A Registry Connection name is/),
          expect.stringMatching(/^network\[0\]: /)
        ])
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('takes private hosts beside plain ones, each a name or an address with its port', () =>
    Effect.gen(function* () {
      const network = [
        'github.com',
        { host: 'db.internal', private: true },
        { host: '10.0.0.4:5432', private: true },
        { host: '[fd12::4]:5432', private: true }
      ]

      const root = yield* checkout({
        'kitman.config.ts': `${sdkImport}export default defineRepository({ network: ${encodeUnknownJsonStringSync(network)} })`
      })

      expect((yield* evaluateRepositoryConfig(root, 'kitman.config.ts')).network).toEqual(network)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each([
    ['a range', "{ host: '10.0.0.0/8', private: true }"],
    ['a range with a port', "{ host: '10.0.0.0/8:5432', private: true }"],
    ['a wildcard', "{ host: '*.internal.example', private: true }"],
    ['an address without a port', "{ host: '10.0.0.4', private: true }"],
    ['an IPv6 address without a port', "{ host: '[fd12::4]', private: true }"]
  ])('refuses %s as a private host', ([, entry]) =>
    Effect.gen(function* () {
      const error = yield* failure({
        'kitman.config.ts': `${sdkImport}export default defineRepository({ network: ['github.com', ${entry}] })`
      })

      expect(error.reason).toMatch(
        /^network\[1\]\.host: A private host is one name with a dot.* never a range or a wildcard$/u
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each([
    ['not marked private', "{ host: 'db.internal' }", /^network\[0\]: Expected string \| \{ readonly "private": true/u],
    [
      'marked private false',
      "{ host: 'db.internal', private: false }",
      /^network\[0\]: Expected string \| \{ readonly "private": true/u
    ],
    ['with another key', "{ host: 'db.internal', private: true, port: 5432 }", /^network\[0\]\.port: is not a key/u]
  ] as const)('refuses a network entry %s', ([, entry, reason]) =>
    Effect.gen(function* () {
      const error = yield* failure({
        'kitman.config.ts': `${sdkImport}export default defineRepository({ network: [${entry}] })`
      })

      expect(error.reason).toMatch(reason)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails on more standing constraints, or longer ones, than a Run holds', () =>
    Effect.gen(function* () {
      const defined = (constraints: string) =>
        failure({ 'kitman.config.ts': `${sdkImport}export default defineRepository({ constraints: ${constraints} })` })

      const tooMany = yield* defined('Array.from({ length: 101 }, (_, i) => `No ${i}`)')
      const tooLong = yield* defined('["x".repeat(1001)]')

      expect(tooMany.reason).toMatch(/^constraints: Expected a value with a length of at most 100$/u)
      expect(tooLong.reason).toMatch(/^constraints\[0\]: Expected a value with a length of at most 1000$/u)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('accepts an image pinned by digest, a Dockerfile and each platform', () =>
    Effect.gen(function* () {
      const sandboxOf = (sandbox: string) =>
        Effect.gen(function* () {
          const root = yield* checkout({
            'kitman.config.ts': `${sdkImport}export default defineRepository({ sandbox: ${sandbox} })`
          })

          return (yield* evaluateRepositoryConfig(root, 'kitman.config.ts')).sandbox
        })

      expect(yield* sandboxOf(`{ image: "${pinnedImage}", platform: "linux" }`)).toEqual({
        image: pinnedImage,
        platform: 'linux'
      })
      expect(yield* sandboxOf('{ dockerfile: "docker/dev.Dockerfile" }')).toEqual({
        dockerfile: 'docker/dev.Dockerfile'
      })
      expect(yield* sandboxOf('{ platform: "macos" }')).toEqual({ platform: 'macos' })
      expect(yield* sandboxOf('{ platform: "windows" }')).toEqual({ platform: 'windows' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each<readonly [string, string, RegExp]>([
    [
      'an image without a digest',
      '{ image: "ghcr.io/acme/dev:1.4.0" }',
      /^sandbox\.image: Expected an image pinned by digest/u
    ],
    [
      'an image with a short digest',
      '{ image: "ghcr.io/acme/dev@sha256:abc" }',
      /^sandbox\.image: Expected an image pinned by digest/u
    ],
    [
      'both an image and a Dockerfile',
      `{ image: "${pinnedImage}", dockerfile: "Dockerfile" }`,
      /^sandbox: names both image and dockerfile/u
    ],
    ['an empty Dockerfile path', '{ dockerfile: "" }', /^sandbox\.dockerfile: /u],
    ['an absolute Dockerfile path', '{ dockerfile: "/srv/Dockerfile" }', /^sandbox\.dockerfile: /u],
    [
      'a Dockerfile outside the checkout',
      '{ dockerfile: "../Dockerfile" }',
      /^sandbox\.dockerfile: \.\.\/Dockerfile leads outside the checkout$/u
    ],
    ['an unknown platform', '{ platform: "freebsd" }', /^sandbox\.platform: Expected "linux" \| "macos" \| "windows"/u]
  ])('refuses %s, naming its key path', ([, sandbox, reason]) =>
    Effect.gen(function* () {
      const error = yield* failure({
        'kitman.config.ts': `${sdkImport}export default defineRepository({ sandbox: ${sandbox} })`
      })

      expect(error.reason).toMatch(reason)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("takes a Dockerfile above a package's config, inside the checkout", () =>
    Effect.gen(function* () {
      const root = yield* checkout({
        'packages/api/kitman.config.ts': `${sdkImport}export default defineRepository({ sandbox: { dockerfile: "../../Dockerfile" } })`
      })

      expect((yield* evaluateRepositoryConfig(root, 'packages/api/kitman.config.ts')).sandbox).toEqual({
        dockerfile: '../../Dockerfile'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('rejects the former start command URL', () =>
    Effect.gen(function* () {
      const error = yield* failure({
        'kitman.config.ts':
          sdkImport +
          'export default defineRepository({ commands: { start: { command: "go run .", url: "http://localhost" } } })'
      })

      expect(error.reason).toContain('commands.start.url: is not a key Kitman knows')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('reads a build command with the platforms it builds images for', () =>
    Effect.gen(function* () {
      const root = yield* checkout({
        'kitman.config.ts':
          sdkImport +
          'export default defineRepository({ commands: { build: { command: "make images", directory: "ops", platforms: ["linux/amd64", "linux/arm64"], emulate: true } } })'
      })

      expect(yield* evaluateRepositoryConfig(root, 'kitman.config.ts')).toEqual({
        commands: {
          build: {
            command: 'make images',
            directory: 'ops',
            platforms: ['linux/amd64', 'linux/arm64'],
            emulate: true
          }
        }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each([['"make"'], ['{ command: "make", directory: "app" }']])(
    'reads a build without platforms, %s, as an ordinary command',
    ([build]) =>
      Effect.gen(function* () {
        const evaluated = (name: string) =>
          Effect.gen(function* () {
            const root = yield* checkout({
              'kitman.config.ts': `${sdkImport}export default defineRepository({ commands: { ${name}: ${build} } })`
            })

            return (yield* evaluateRepositoryConfig(root, 'kitman.config.ts')).commands?.[name]
          })

        expect(yield* evaluated('build')).toEqual(yield* evaluated('seed'))
        expect(repository.reservedCommandNames).not.toContain('build')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each<readonly [string, string, string]>([
    [
      'an empty list of platforms',
      'build: { command: "make images", platforms: [] }',
      'commands.build.platforms: Expected a value with a length of at least 1'
    ],
    [
      'an unknown platform',
      'build: { command: "make images", platforms: ["linux/amd64", "windows/amd64"] }',
      'commands.build.platforms[1]: Expected "linux/amd64" | "linux/arm64"'
    ],
    [
      'emulation that is not a boolean',
      'build: { command: "make images", platforms: ["linux/amd64"], emulate: "yes" }',
      'commands.build.emulate: Expected boolean'
    ],
    [
      'an unknown key beside platforms',
      'build: { command: "make images", platforms: ["linux/amd64"], registry: "ghcr.io" }',
      'commands.build.registry: is not a key Kitman knows'
    ],
    [
      'emulation without platforms',
      'build: { command: "make images", emulate: true }',
      'commands.build.emulate: Expected platforms beside it'
    ],
    [
      'platforms on another command',
      'seed: { command: "make seed", platforms: ["linux/amd64"] }',
      'commands.seed.platforms: is not a key Kitman knows'
    ]
  ])('refuses %s, naming its key path', ([, command, reason]) =>
    Effect.gen(function* () {
      const error = yield* failure({
        'kitman.config.ts': `${sdkImport}export default defineRepository({ commands: { ${command} } })`
      })

      expect(error.reason).toBe(reason)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('accepts commands.release in string and object form', () =>
    Effect.gen(function* () {
      const asString = yield* checkout({
        'kitman.config.ts': `${sdkImport}export default defineRepository({ commands: { release: '.kitman/release' } })`
      })

      expect((yield* evaluateRepositoryConfig(asString, 'kitman.config.ts')).commands).toEqual({
        release: '.kitman/release'
      })

      const asObject = yield* checkout({
        'kitman.config.ts': `${sdkImport}export default defineRepository({ commands: { release: { command: '.kitman/release', directory: 'ops' } } })`
      })

      expect((yield* evaluateRepositoryConfig(asObject, 'kitman.config.ts')).commands).toEqual({
        release: { command: '.kitman/release', directory: 'ops' }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each<readonly [string, string, string]>([
    [
      'sshAgent on commands.release',
      'release: { command: ".kitman/release", sshAgent: true }',
      'commands.release.sshAgent: is not a key Kitman knows'
    ],
    [
      'inline repositories on commands.release',
      'release: { command: ".kitman/release", repositories: [{ repository: "acme/site", access: "push" }] }',
      'commands.release.repositories: is not a key Kitman knows'
    ]
  ])('refuses %s', ([, command, reason]) =>
    Effect.gen(function* () {
      const error = yield* failure({
        'kitman.config.ts': `${sdkImport}export default defineRepository({ commands: { ${command} } })`
      })

      expect(error.reason).toBe(reason)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails when another command carries a URL', () =>
    Effect.gen(function* () {
      const error = yield* failure({
        'kitman.config.ts':
          sdkImport +
          'export default defineRepository({ commands: { seed: { command: "go run ./seed", url: "http://localhost" } } })'
      })

      expect(error.reason).toContain('commands.seed.url')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('further repositories', () => {
  const evaluated = (body: string, files: Readonly<Record<string, string>> = {}) =>
    checkout({ 'kitman.config.ts': `${sdkImport}export default defineRepository(${body})`, ...files }).pipe(
      Effect.flatMap(root => evaluateRepositoryConfig(root, 'kitman.config.ts'))
    )

  it.live('names the repositories one command may read or push to', () =>
    Effect.gen(function* () {
      const repositories = [
        { repository: 'acme/site', access: 'push', command: 'export' },
        { repository: 'gitlab.com/acme/tools/lint', access: 'read', command: 'deploy' }
      ]

      const profile = yield* evaluated(
        `{ commands: { export: 'make export', deploy: 'make deploy' }, repositories: ${encodeUnknownJsonStringSync(repositories)} }`
      )

      expect(profile.repositories).toEqual(repositories)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('takes a command the config inherits, and its own entry over an inherited one', () =>
    Effect.gen(function* () {
      const profile = yield* evaluated(
        "{ extends: ['./shared'], repositories: [{ repository: 'acme/site', access: 'read', command: 'export' }] }",
        {
          'shared/kitman.config.ts': `${sdkImport}export default defineRepository({ commands: { export: 'make export' }, repositories: [{ repository: 'acme/site', access: 'push', command: 'export' }, { repository: 'acme/docs', access: 'push', command: 'export' }] })`
        }
      )

      expect(profile.repositories).toEqual([
        { repository: 'acme/site', access: 'read', command: 'export' },
        { repository: 'acme/docs', access: 'push', command: 'export' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each<readonly [string, string, RegExp]>([
    [
      'a command the config does not define',
      "{ commands: { build: 'make' }, repositories: [{ repository: 'acme/site', access: 'push', command: 'export' }] }",
      /repositories: acme\/site names the command export, which the config does not define/u
    ],
    [
      'a check in place of a command',
      "{ checks: { test: 'make test' }, repositories: [{ repository: 'acme/site', access: 'read', command: 'test' }] }",
      /names the command test, which the config does not define/u
    ],
    [
      'a command agent Steps and checks run',
      "{ commands: { setup: 'make setup' }, repositories: [{ repository: 'acme/site', access: 'read', command: 'setup' }] }",
      /repositories\[0\]\.command: Kitman runs setup for agent Steps and checks/u
    ],
    [
      'further repositories on commands.release',
      "{ commands: { release: '.kitman/release' }, repositories: [{ repository: 'acme/site', access: 'push', command: 'release' }] }",
      /repositories\[0\]\.command: commands\.release does not support further repositories yet/u
    ],
    [
      'the same repository twice for one command',
      "{ commands: { export: 'make' }, repositories: [{ repository: 'acme/site', access: 'read', command: 'export' }, { repository: 'acme/site', access: 'push', command: 'export' }] }",
      /repositories: names acme\/site for export twice/u
    ],
    [
      'a URL',
      "{ commands: { export: 'make' }, repositories: [{ repository: 'https://github.com/acme/site.git', access: 'read', command: 'export' }] }",
      /repositories\[0\]\.repository: Expected owner\/name/u
    ],
    [
      'another access',
      "{ commands: { export: 'make' }, repositories: [{ repository: 'acme/site', access: 'write', command: 'export' }] }",
      /repositories\[0\]\.access: Expected "read" \| "push"/u
    ]
  ])('refuses %s', ([, body, reason]) =>
    Effect.gen(function* () {
      expect((yield* Effect.flip(evaluated(body))).message).toMatch(reason)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('findRepositoryConfig', () => {
  const repositoryConfig = sdkImport + 'export default defineRepository({})\n'

  const kitConfig = "import { defineKit } from '@kitman-sh/sdk/loop'\nexport default defineKit({ loops: [] })\n"

  it.live.each([
    ['the root', '', 'kitman.config.ts'],
    ['a package with its own config', 'packages/api', 'packages/api/kitman.config.ts'],
    ['a directory inside a package with a config', 'packages/api/src/routes', 'packages/api/kitman.config.ts'],
    ['a package without one, under the root', 'packages/web', 'kitman.config.ts'],
    ['a Kit, whose config is skipped', 'kits/house/loops', 'kitman.config.ts'],
    ['a Kit that re-exports its default from a helper', 'kits/reexported', 'kitman.config.ts'],
    ['a Kit that default-exports an imported declaration', 'kits/imported', 'kitman.config.ts'],
    ['a Kit that calls defineKit through a namespace', 'kits/namespaced', 'kitman.config.ts'],
    ['a config that quotes the Kit import in a comment', 'packages/quoted', 'packages/quoted/kitman.config.ts'],
    ['a directory whose name starts with two dots', '..tools/sub', '..tools/kitman.config.ts']
  ])('applies the nearest config at or above %s', ([, prefix, expected]) =>
    Effect.gen(function* () {
      const root = yield* checkout({
        'kitman.config.ts': repositoryConfig,
        'packages/api/kitman.config.ts': repositoryConfig,
        'packages/api/src/routes/index.ts': '',
        'packages/web/index.ts': '',
        'packages/quoted/kitman.config.ts':
          "// Not a Kit: import { defineKit } from '@kitman-sh/sdk/loop'; export default defineKit()\n" +
          repositoryConfig,
        'kits/house/kitman.config.ts': kitConfig,
        'kits/house/loops/index.ts': '',
        'kits/reexported/kitman.config.ts': "export { default } from './kit'\n",
        'kits/reexported/kit.ts': kitConfig,
        'kits/imported/kitman.config.ts': "import kit from './kit'\nexport default kit\n",
        'kits/imported/kit.ts':
          "import { defineKit } from '@kitman-sh/sdk/loop'\nconst kit = defineKit({})\nexport default kit\n",
        'kits/namespaced/kitman.config.ts':
          "import * as sdk from '@kitman-sh/sdk/loop'\nexport default sdk.defineKit({})\n",
        '..tools/kitman.config.ts': repositoryConfig,
        '..tools/sub/index.ts': ''
      })

      expect(yield* findRepositoryConfig(root, prefix)).toEqual(Option.some(expected))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('finds none when only a Kit declares itself at or above the prefix', () =>
    Effect.gen(function* () {
      const root = yield* checkout({ 'kitman.config.ts': kitConfig, 'loops/index.ts': '' })

      expect(yield* findRepositoryConfig(root, 'loops')).toEqual(Option.none())
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('refuses a prefix outside the checkout', () =>
    Effect.gen(function* () {
      const root = yield* checkout({ 'kitman.config.ts': repositoryConfig })

      expect(yield* Effect.flip(findRepositoryConfig(root, '../elsewhere'))).toBeInstanceOf(RepositoryConfigInvalid)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each<readonly [string, Readonly<Record<string, string>>, string, RegExp]>([
    [
      'a config that links outside the checkout',
      { 'packages/api/kitman.config.ts': '../../../outside/kitman.config.ts' },
      'packages/api',
      /leads outside the checkout/
    ],
    [
      'a prefix directory that links outside the checkout',
      { 'packages/linked': '../../outside' },
      'packages/linked',
      /leads outside the checkout/
    ],
    [
      'a config that cannot be read',
      { 'packages/api/kitman.config.ts': 'kitman.config.ts' },
      'packages/api',
      /cannot be read/
    ]
  ])('fails, rather than applying an ancestor, at %s', ([, links, prefix, reason]) =>
    Effect.gen(function* () {
      const root = yield* checkout({ 'kitman.config.ts': repositoryConfig }, links)
      const error = yield* Effect.flip(findRepositoryConfig(root, prefix))

      expect(error).toBeInstanceOf(RepositoryConfigInvalid)
      expect(error.reason).toMatch(reason)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('listedDeployFiles', () => {
  const config = (body: string) => `${sdkImport}export default defineRepository(${body})`

  const listed = (files: Readonly<Record<string, string>>) =>
    checkout(files).pipe(Effect.flatMap(root => listedDeployFiles(root, 'kitman.config.ts')))

  it.live("lists the deploy command's files, its own config's before those of one it extends", () =>
    Effect.gen(function* () {
      const base = config("{ commands: { deploy: { command: '.kitman/deploy', files: ['infra'] } } }")

      expect(yield* listed({ 'kitman.config.ts': config("{ extends: ['./base.ts'] }"), 'base.ts': base })).toEqual({
        files: ['infra']
      })
      expect(
        yield* listed({
          'kitman.config.ts': config(
            "{ extends: ['./base.ts'], commands: { deploy: { command: '.kitman/deploy', files: ['Dockerfile'] } } }"
          ),
          'base.ts': base
        })
      ).toEqual({ files: ['Dockerfile'] })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('lists none for a deploy command that names none, and for a config without one', () =>
    Effect.gen(function* () {
      expect(yield* listed({ 'kitman.config.ts': config("{ commands: { deploy: '.kitman/deploy' } }") })).toEqual({
        files: []
      })
      expect(yield* listed({ 'kitman.config.ts': config('{}') })).toEqual({ files: [] })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gives the directory the deploy command runs in', () =>
    Effect.gen(function* () {
      expect(
        yield* listed({ 'kitman.config.ts': config("{ commands: { deploy: { command: './go', directory: 'ops' } } }") })
      ).toEqual({ files: [], directory: 'ops' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails for a deploy command that may come from a package, and for an absolute path', () =>
    Effect.gen(function* () {
      const elsewhere = yield* Effect.flip(
        listed({ 'kitman.config.ts': config("{ extends: ['@acme/config@1.2.3'] }") })
      )

      expect(elsewhere.message).toContain('may come from @acme/config@1.2.3')

      const absolute = yield* Effect.flip(
        listed({
          'kitman.config.ts': config("{ commands: { deploy: { command: '.kitman/deploy', files: ['/etc/secrets'] } } }")
        })
      )

      expect(absolute.message).toContain('commands.deploy')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
