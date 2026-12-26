import * as BunServices from '@effect/platform-bun/BunServices'
import { encodeJsonStringSync } from '@kitman/core/json'
import { afterEach, describe, expect, it, vi } from '@effect/vitest'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { runCommand } from './command'
import {
  detectChangedCommand,
  detectChecks,
  lockfileInstalls,
  readConventions,
  setupSteps
} from './repository-conventions'

/** The PATH this process started with, which stand-in tools go before. */
const inheritedPath = await Effect.runPromise(
  Effect.map(Config.option(Config.String('PATH')), path => Option.getOrElse(path, () => ''))
)

afterEach(() => {
  vi.unstubAllEnvs()
})

/** A checkout holding `files`, with stand-ins for `tools` first on PATH, each printing its listing. */
const checkout = (files: Record<string, string>, tools: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-conventions-' })
    const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-conventions-bin-' })

    for (const [name, content] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(directory, name)), { recursive: true })
      yield* fs.writeFileString(path.join(directory, name), content)
    }

    for (const [tool, listing] of Object.entries(tools)) {
      yield* fs.writeFileString(path.join(bin, `${tool}.json`), listing.replaceAll('$CHECKOUT', directory))
      yield* fs.writeFileString(path.join(bin, tool), `#!/bin/sh\ncat "${path.join(bin, `${tool}.json`)}"\n`)
      yield* fs.chmod(path.join(bin, tool), 0o755)
    }

    vi.stubEnv('PATH', `${bin}:${inheritedPath}`)

    return directory
  })

const justListing = (
  recipes: readonly string[],
  aliases: Record<string, string> = {},
  parameters: Record<string, readonly string[]> = {}
) =>
  encodeJsonStringSync({
    aliases: Object.fromEntries(Object.entries(aliases).map(([name, target]) => [name, { name, target }])),
    recipes: Object.fromEntries(
      recipes.map(name => [
        name,
        { name, private: false, parameters: (parameters[name] ?? []).map(parameter => ({ name: parameter })) }
      ])
    )
  })

describe('readConventions', () => {
  it.effect("offers a Go repository's justfile test recipe as its test check", () =>
    Effect.gen(function* () {
      const directory = yield* checkout(
        { 'go.mod': 'module demo\n', justfile: 'test:\n\tgo test ./...\n' },
        { just: justListing(['test', 'build'], { t: 'test' }) }
      )

      expect(yield* readConventions(directory, '')).toEqual({
        checks: [{ name: 'test', command: 'just test', source: 'justfile' }],
        commands: {}
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("reads mise's tasks from its config files and task directories without running mise", () =>
    Effect.gen(function* () {
      const directory = yield* checkout(
        {
          'mise.toml': '[env]\nX = "{{ exec(command=\'touch ran\') }}"\n\n[tasks.test]\nrun = "pytest"\n',
          '.config/mise/config.toml': '[tasks]\nlint = "ruff check"\nunit = { run = "pytest", alias = "check" }\n',
          'mise-tasks/setup.sh': '#!/bin/sh\nuv sync\n',
          'apps/api/mise.toml': '[tasks.deploy]\nrun = "./ship"\n'
        },
        { mise: 'touch ran' }
      )

      yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.chmod(`${directory}/mise-tasks/setup.sh`, 0o755))

      expect(yield* readConventions(directory, 'apps/api')).toEqual({
        checks: [
          { name: 'lint', command: 'mise run lint', source: '.config/mise/config.toml' },
          { name: 'test', command: 'mise run test', source: 'mise.toml' },
          { name: 'check', command: 'mise run check', source: '.config/mise/config.toml' }
        ],
        commands: {
          setup: { command: 'mise run setup', source: 'mise-tasks/setup.sh' },
          deploy: { command: 'mise run deploy', source: 'apps/api/mise.toml' }
        }
      })
      expect(yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.exists(`${directory}/ran`))).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('takes after-merge and deploy only from a task that takes the arguments Kitman appends', () =>
    Effect.gen(function* () {
      const directory = yield* checkout(
        {
          justfile: '',
          Makefile: 'deploy:\n\t./ship\nafter-merge:\n\t./regenerate\nsetup:\n\t./prepare\n',
          'package.json': encodeJsonStringSync({ scripts: { deploy: './ship.sh' } })
        },
        { just: justListing(['after-merge', 'start'], {}, { 'after-merge': ['target'] }) }
      )

      expect(yield* readConventions(directory, '')).toEqual({
        checks: [],
        commands: {
          setup: { command: 'make setup', source: 'Makefile' },
          start: { command: 'just start', source: 'justfile' },
          'after-merge': { command: 'just after-merge', source: 'justfile' },
          deploy: { command: 'npm run deploy', source: 'package.json' }
        }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('skips a mise task file that is not executable, as mise does', () =>
    Effect.gen(function* () {
      const directory = yield* checkout({
        'mise-tasks/lint': '#!/bin/sh\nruff check\n',
        'mise-tasks/test.sh': '#!/bin/sh\npytest\n',
        'package.json': encodeJsonStringSync({ scripts: { lint: 'eslint .' } })
      })

      yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.chmod(`${directory}/mise-tasks/test.sh`, 0o755))

      expect(yield* readConventions(directory, '')).toMatchObject({
        checks: [
          { name: 'lint', command: 'npm run lint', source: 'package.json' },
          { name: 'test', command: 'mise run test', source: 'mise-tasks/test.sh' }
        ]
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("reads a justfile's text on a Runner without just", () =>
    Effect.gen(function* () {
      const directory = yield* checkout({
        justfile:
          'set shell := ["bash", "-c"]\nversion := "1"\nalias t := test\n\n[private]\ntest:\n\tgo test ./...\n@deploy tag previous="":\n\t./ship {{tag}}\nafter-merge: test\n\t./regenerate\n'
      })

      vi.stubEnv('PATH', '/nonexistent')

      expect(yield* readConventions(directory, '')).toEqual({
        checks: [{ name: 'test', command: 'just test', source: 'justfile' }],
        commands: { deploy: { command: 'just deploy', source: 'justfile' } }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('reads a task file only where it is a file inside the checkout', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const outside = yield* checkout({ 'package.json': '{ "scripts": { "test": "outside" } }' })
      const directory = yield* checkout({ 'shared/Makefile': 'lint:\n' })

      yield* fs.symlink(`${outside}/package.json`, `${directory}/package.json`)
      yield* fs.symlink('shared/Makefile', `${directory}/Makefile`)
      yield* runCommand('mkfifo', [`${directory}/mise.toml`])

      expect((yield* readConventions(directory, '')).checks).toEqual([
        { name: 'lint', command: 'make lint', source: 'Makefile' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('takes each name from the first task runner that has it: mise, just, make, then package.json', () =>
    Effect.gen(function* () {
      const directory = yield* checkout(
        {
          'mise.toml': '[tasks.test]\nrun = "pytest"\n',
          justfile: '',
          Makefile:
            '.PHONY: lint check\nlint:\n\tgolangci-lint run\ncheck lint2: deps\n\techo\nVAR := x\nOTHER ::= y\ndeploy::\n\t./ship\n',
          'package.json': encodeJsonStringSync({ scripts: { typecheck: 'tsc', lint: 'oxlint', start: 'vite' } }),
          'pnpm-lock.yaml': ''
        },
        { just: justListing(['test', 'after-merge'], {}, { 'after-merge': ['target'] }) }
      )

      expect(yield* readConventions(directory, '')).toEqual({
        checks: [
          { name: 'typecheck', command: 'pnpm run typecheck', source: 'package.json' },
          { name: 'lint', command: 'make lint', source: 'Makefile' },
          { name: 'test', command: 'mise run test', source: 'mise.toml' },
          { name: 'check', command: 'make check', source: 'Makefile' }
        ],
        commands: {
          start: { command: 'pnpm run start', source: 'package.json' },
          'after-merge': { command: 'just after-merge', source: 'justfile' }
        }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("reads a RepoBinding's directory, with its commands run there", () =>
    Effect.gen(function* () {
      const directory = yield* checkout({
        'package.json': encodeJsonStringSync({ scripts: { lint: 'oxlint' } }),
        'apps/web/package.json': encodeJsonStringSync({ scripts: { test: 'vitest' } }),
        'bun.lock': ''
      })

      expect(yield* readConventions(directory, 'apps/web')).toEqual({
        checks: [
          {
            name: 'test',
            command: 'bun run test',
            changedCommand: 'bun run test --changed',
            source: 'apps/web/package.json'
          }
        ],
        commands: {}
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('offers nothing where no task runner declares a conventional task', () =>
    Effect.gen(function* () {
      const directory = yield* checkout({
        justfile: 'build:\n',
        'mise.toml': '[tasks',
        'package.json': '{not json',
        'Cargo.lock': ''
      })

      vi.stubEnv('PATH', '/nonexistent')

      expect(yield* readConventions(directory, '')).toEqual({ checks: [], commands: {} })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('lockfileInstalls', () => {
  it('installs from each lockfile at the root', () => {
    expect(lockfileInstalls(['package.json', 'bun.lock'])).toEqual(['bun install --frozen-lockfile'])
    expect(lockfileInstalls(['pnpm-lock.yaml'])).toEqual(['pnpm install --frozen-lockfile'])
    expect(lockfileInstalls(['yarn.lock'])).toEqual(['yarn install'])
    expect(lockfileInstalls(['package-lock.json'])).toEqual(['npm ci'])
    expect(lockfileInstalls(['package.json'])).toEqual(['npm install'])
    expect(lockfileInstalls(['pyproject.toml', 'uv.lock'])).toEqual(['uv sync --frozen'])
    expect(lockfileInstalls(['go.mod', 'go.sum'])).toEqual(['go mod download'])
    expect(lockfileInstalls(['Cargo.toml', 'Cargo.lock'])).toEqual(['cargo fetch --locked'])
    expect(lockfileInstalls(['bun.lock', 'go.mod'])).toEqual(['bun install --frozen-lockfile', 'go mod download'])
    expect(lockfileInstalls(['README.md'])).toEqual([])
  })
})

describe('setupSteps', () => {
  it.effect(
    "runs the setup task when there is one, else the devcontainer's create commands, else the lockfiles' installs",
    () =>
      Effect.gen(function* () {
        const withDevcontainer = yield* checkout({
          'Cargo.lock': '',
          '.devcontainer/devcontainer.json':
            '{\n  // created once\n  "onCreateCommand": ["make", "a b"],\n  "postCreateCommand": { "one": "echo 1", "two": ["echo", "2"] },\n}'
        })

        expect(yield* setupSteps(withDevcontainer, undefined)).toEqual([
          { command: "make 'a b'" },
          { command: 'echo 1' },
          { command: 'echo 2' }
        ])
        expect(yield* setupSteps(withDevcontainer, { command: 'mise run setup' })).toEqual([
          { command: 'mise run setup' }
        ])

        const rust = yield* checkout({ 'Cargo.toml': '', 'Cargo.lock': '' })

        expect(yield* setupSteps(rust, undefined)).toEqual([{ command: 'cargo fetch --locked' }])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('detectChecks', () => {
  it.effect('offers task-runner tasks named for a check but not conventionally, leaving out watchers and fixers', () =>
    Effect.gen(function* () {
      const directory = yield* checkout({
        'package.json': encodeJsonStringSync({
          scripts: {
            build: 'tsc',
            dev: 'vite',
            'test:unit': 'vitest run',
            'test:watch': 'vitest',
            'lint:fix': 'oxlint --fix',
            'format:check': 'oxfmt --check',
            'test e2e': 'playwright test',
            'build:types': 'tsc --emitDeclarationOnly',
            'generate:types': 'openapi-typescript',
            'lint-staged': 'lint-staged'
          }
        }),
        'bun.lock': ''
      })

      expect(yield* detectChecks(directory, '')).toEqual([
        {
          name: 'test:unit',
          command: 'bun run test:unit',
          changedCommand: 'bun run test:unit --changed',
          source: 'package.json'
        },
        { name: 'format:check', command: 'bun run format:check', source: 'package.json' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("offers a Go module's own test and vet beside a task-runner check of another name", () =>
    Effect.gen(function* () {
      const directory = yield* checkout({
        'go.mod': 'module demo\n',
        'package.json': encodeJsonStringSync({ scripts: { 'lint:md': 'markdownlint .', 'vet:all': 'go vet' } })
      })

      expect((yield* detectChecks(directory, '')).map(check => check.name)).toEqual([
        'lint:md',
        'vet:all',
        'test',
        'vet'
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("offers a Go module's own test and vet where no task runner declares a check", () =>
    Effect.gen(function* () {
      const directory = yield* checkout({ 'go.mod': 'module demo\n' })

      expect(yield* detectChecks(directory, '')).toEqual([
        { name: 'test', command: 'go test ./...', source: 'go.mod' },
        { name: 'vet', command: 'go vet ./...', source: 'go.mod' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('detectChangedCommand', () => {
  it('auto-detects Vitest --changed and Turbo --affected for package scripts', () => {
    expect(detectChangedCommand('bun run test', 'vitest run', 'bun run')).toBe('bun run test --changed')
    expect(detectChangedCommand('npm run test', 'vitest run', 'npm run')).toBe('npm run test -- --changed')
    expect(detectChangedCommand('pnpm run test', 'turbo run test', 'pnpm run')).toBe('pnpm run test --affected')
    expect(detectChangedCommand('npm run lint', 'turbo run lint', 'npm run')).toBe('npm run lint -- --affected')
    expect(detectChangedCommand('bun run test', 'vitest run --changed', 'bun run')).toBeUndefined()
    expect(detectChangedCommand('bun run test', 'turbo run test --affected', 'bun run')).toBeUndefined()
    expect(detectChangedCommand('bun run test', 'vitest run && echo done', 'bun run')).toBeUndefined()
  })

  it.effect('populates changedCommand in readConventions for Vitest and Turbo package.json scripts', () =>
    Effect.gen(function* () {
      const directory = yield* checkout({
        'bun.lock': '',
        'package.json': encodeJsonStringSync({
          scripts: {
            test: 'vitest run',
            typecheck: 'turbo run typecheck',
            lint: 'oxlint'
          }
        })
      })

      expect(yield* readConventions(directory, '')).toEqual({
        checks: [
          {
            name: 'typecheck',
            command: 'bun run typecheck',
            changedCommand: 'bun run typecheck --affected',
            source: 'package.json'
          },
          { name: 'lint', command: 'bun run lint', source: 'package.json' },
          {
            name: 'test',
            command: 'bun run test',
            changedCommand: 'bun run test --changed',
            source: 'package.json'
          }
        ],
        commands: {}
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
