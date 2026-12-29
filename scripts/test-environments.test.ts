import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import { realVmTests } from '../apps/cli/real-vm-tests'
import { coveredByRealVmTests } from './test-environments'

// Each case starts Vitest, which is slow on a busy machine.
setDefaultTimeout(60_000)

const decodeRecord = Schema.decodeEffect(Schema.fromJsonString(Schema.Json))

const fixtureSuite = "['--root', 'scripts', 'environment-suite-fixture']"

/** Runs the script as its own process, on the fixture suite, with `obstacle` as the source of its `obstacle` option. */
const run = (options: {
  readonly obstacle: (directory: string) => string
  readonly fixtureCase: 'passes' | 'fails' | 'skips'
  /** How many times the fixture suite is among the suites. */
  readonly suites?: number
  /** Run as a check, which records nothing and reports each suite. */
  readonly check?: true
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const recordFile = `${directory}/record.json`

    const program = `
      import * as Effect from 'effect/Effect'
      import { environmentObstacle } from '${import.meta.dir}/../packages/agent-runtime/src/environment/environment-obstacle.test-support'
      import { runScript } from '${import.meta.dir}/script'
      import { testEnvironments } from '${import.meta.dir}/test-environments'
      runScript(testEnvironments({
        obstacle: ${options.obstacle(directory)},
        suites: [${Array.from({ length: options.suites ?? 1 }, () => fixtureSuite).join(', ')}],
        ${options.check === true ? `runFiles: '${directory}', workers: 1` : `record: '${recordFile}'`}
      }))`

    const ran = Bun.spawnSync(['bun', '-e', program], {
      cwd: `${import.meta.dir}/..`,
      env: { ...Bun.env, FIXTURE_CASE: options.fixtureCase }
    })

    return {
      exitCode: ran.exitCode,
      said: Bun.stripANSI(`${ran.stdout.toString()}${ran.stderr.toString()}`),
      reports: (yield* fs.readDirectory(directory)).filter(name => name.endsWith('-junit.xml')).toSorted(),
      record: (yield* fs.exists(recordFile)) ? yield* decodeRecord(yield* fs.readFileString(recordFile)) : undefined
    }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

const noObstacle = () => 'Effect.succeed(undefined)'

test('records the Engine and the cases once all have passed', () =>
  run({ obstacle: noObstacle, fixtureCase: 'passes' }).then(({ exitCode, record }) => {
    expect(exitCode).toBe(0)
    expect(record).toEqual({
      version: expect.stringMatching(/^\d+\.\d+\.\d+$/u),
      archives: { x64: expect.stringMatching(/^[\da-f]{64}$/u), arm64: expect.stringMatching(/^[\da-f]{64}$/u) },
      date: expect.stringMatching(/^\d{4}-\d\d-\d\d$/u),
      architecture: process.arch,
      cases: ['passes', 'ends as it is told']
    })
  }))

test('records the cases of every suite', () =>
  run({ obstacle: noObstacle, fixtureCase: 'passes', suites: 2 }).then(({ exitCode, record }) => {
    expect(exitCode).toBe(0)
    expect(record).toMatchObject({ cases: ['passes', 'ends as it is told', 'passes', 'ends as it is told'] })
  }))

test('starts no further suite after one that failed', () =>
  run({ obstacle: noObstacle, fixtureCase: 'fails', suites: 2 }).then(({ exitCode, said, record }) => {
    expect(exitCode).not.toBe(0)
    expect(said.split('1 failed | 1 passed')).toHaveLength(2)
    expect(record).toBeUndefined()
  }))

test('records nothing when one case fails', () =>
  run({ obstacle: noObstacle, fixtureCase: 'fails' }).then(({ exitCode, said, record }) => {
    expect(exitCode).not.toBe(0)
    expect(said).toContain('The environment suite failed')
    expect(said).toContain('1 failed | 1 passed')
    expect(record).toBeUndefined()
  }))

test('records nothing when one case is skipped', () =>
  run({ obstacle: noObstacle, fixtureCase: 'skips' }).then(({ exitCode, said, record }) => {
    expect(exitCode).not.toBe(0)
    expect(said).toContain('These cases did not run: ends as it is told')
    expect(record).toBeUndefined()
  }))

test('exits non-zero and says why on a machine without KVM', () =>
  run({
    obstacle: directory => `environmentObstacle({ kvm: '${directory}/kvm', platform: 'linux' })`,
    fixtureCase: 'passes'
  }).then(({ exitCode, said, record }) => {
    expect(exitCode).not.toBe(0)
    expect(said).toMatch(/this machine has no KVM: \S+\/kvm is missing/u)
    expect(record).toBeUndefined()
  }))

test('records nothing as a check, and reports each suite for Kitman to read', () =>
  run({ obstacle: noObstacle, fixtureCase: 'passes', suites: 2, check: true }).then(
    ({ exitCode, said, record, reports }) => {
      expect(exitCode).toBe(0)
      expect(said).toContain('4 cases passed with real VMs')
      expect(record).toBeUndefined()
      expect(reports).toEqual(['environments-1-junit.xml', 'environments-2-junit.xml'])
    }
  ))

const root = import.meta.dir.slice(0, -'/scripts'.length)

const filesOf = (pattern: string) => [...new Bun.Glob(pattern).scanSync(root)]

/** The repository's files that `file` imports, or starts by a path beside it. */
const namedBy = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(`${root}/${file}`)
  const beside = [...text.matchAll(/import\.meta\.dirname\}\/([\w./-]+\.\w+)/gu)].map(([, path]) => `./${path}`)
  const imported = new Bun.Transpiler({ loader: 'ts' }).scanImports(text).map(({ path }) => path)
  const directory = `${root}/${file}`.replace(/\/[^/]*$/u, '')

  return [...imported, ...beside].flatMap(path => {
    try {
      const found = Bun.resolveSync(path, directory)

      return found.startsWith(`${root}/`) && !found.includes('/node_modules/') ? [found.slice(root.length + 1)] : []
    } catch {
      return []
    }
  })
})

const isOnlyForTests = (file: string) => /(?:\.test|\.test-support|\.fixture|-for-tests)\.ts$/u.test(file)

/** `tests`, their support files, and what any of those name. */
const reachedFrom = Effect.fnUntraced(function* (tests: readonly string[]) {
  const reached = new Set(tests)

  // A Set gives what is added to it while it is read.
  for (const file of reached) if (isOnlyForTests(file)) for (const named of yield* namedBy(file)) reached.add(named)

  return [...reached]
})

/** What the real-VM tests name that almost every change reaches, or that decides nothing about a VM. */
const leftToTheRelease = [
  /^packages\/(?:core|live|sdk)\//u,
  /^packages\/agent-runtime\/src\/env\.ts$/u,
  /^apps\/cli\/src\/(?:auth|commands|errors|herdr-runner-credential|index|mcp-auth|test-support)\.ts$/u
]

describe('the real-VM tests', () => {
  test('are run by a change to anything they or their support files name', () =>
    Effect.gen(function* () {
      const tests = filesOf(`apps/cli/${realVmTests}`)
      const named = yield* reachedFrom(tests)
      const left = named.filter(file => !leftToTheRelease.some(pattern => pattern.test(file)))

      expect(tests.length).toBeGreaterThan(5)
      expect(named).toContain('packages/agent-runtime/src/environment/engine-http.ts')
      expect(named).toContain('scripts/platform-images.sh')
      expect(left.filter(file => coveredByRealVmTests([file]).length === 0)).toEqual([])
    }).pipe(Effect.provide(BunServices.layer), Effect.runPromise))

  test('are run by a change to the image, and not by one they do not cover', () => {
    expect(
      coveredByRealVmTests([
        'docker/environment/Dockerfile',
        'docs/adr/0128-verify-in-an-inner-and-a-gate-tier.md',
        'packages/core/src/index.ts',
        'packages/db/src/schema/run.ts',
        'packages/agent-runtime/src/environment/engine.ts'
      ])
    ).toEqual(['docker/environment/Dockerfile', 'packages/agent-runtime/src/environment/engine.ts'])
  })

  test('are the only test files that start an Engine, so no ordinary run starts a VM', () =>
    Effect.gen(function* () {
      const real = new Set(filesOf(`apps/cli/${realVmTests}`))

      const others = filesOf('{apps,packages,kits,scripts}/**/*.test.{ts,tsx}').filter(
        file => !real.has(file) && !file.includes('node_modules/')
      )

      const starting = yield* Effect.filter(others, file =>
        Effect.map(reachedFrom([file]), reached => reached.includes('apps/cli/src/engine-service.test-support.ts'))
      )

      expect(others.length).toBeGreaterThan(500)
      expect(starting).toEqual([])
    }).pipe(Effect.provide(BunServices.layer), Effect.runPromise))

  test('are left out of an ordinary run, which says so', () => {
    const ran = Bun.spawnSync(['bun', '--bun', 'vitest', 'run', 'apps/cli/src/environments-'], {
      cwd: root,
      env: { ...Bun.env, KITMAN_TEST_ENVIRONMENTS: '', KITMAN_RUN_FILES_DIR: '', BUN_OPTIONS: '--no-env-file' }
    })

    expect(ran.stdout.toString()).not.toContain('environments-egress')
    expect(ran.stderr.toString()).toContain('No test files found')
    expect(ran.stderr.toString()).toContain('Not run: the real-VM tests, apps/cli/src/environments-*.test.ts')
  })
})
