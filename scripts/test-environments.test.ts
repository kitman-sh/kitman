import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { realVmTests } from '../apps/cli/real-vm-tests'
import { coveredByRealVmTests, realVmJobs, realVmTestFile } from './real-vm-jobs'
import { allSuites, workersFor } from './test-environments'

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
      env: {
        ...Bun.env,
        FIXTURE_CASE: options.fixtureCase,
        ...(options.check === true ? { VITEST_MAX_WORKERS: '6', FIXTURE_WORKERS: '1' } : undefined)
      }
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

test('records nothing as a check, keeps to its workers whatever the caller has, and reports each suite', () =>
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

/** What `file` names in its `../fixtures`: a file, or all of a directory. */
const fixturesNamedBy = Effect.fnUntraced(function* (file: string, text: string) {
  if (!text.includes("'../fixtures'")) return []
  const path = yield* Path.Path
  const fixtures = path.join(path.dirname(file), '../fixtures')
  const names = [...text.matchAll(/'(\w[\w./-]*)'/gu)].map(([, name]) => `${fixtures}/${name}`)

  return filesOf(`${fixtures}/**`).filter(fixture =>
    names.some(name => fixture === name || fixture.startsWith(`${name}/`))
  )
})

/** The repository's files that `file` imports, or names by a path from it or the root, beside it or in its fixtures. */
const namedBy = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(`${root}/${file}`)
  const beside = [...text.matchAll(/import\.meta\.dirname\}\/([\w./-]+\.\w+)/gu)].map(([, path]) => `./${path}`)
  const fromRoot = [...text.matchAll(/root\}\/([\w./-]+\.\w+)/gu)].map(([, path]) => `${root}/${path}`)
  const neighbours = [...text.matchAll(/'([\w-]+\.ts)'/gu)].map(([, path]) => `./${path}`)
  const imported = new Bun.Transpiler({ loader: 'ts' }).scanImports(text).map(({ path }) => path)
  const directory = `${root}/${file}`.replace(/\/[^/]*$/u, '')

  const named = [...imported, ...beside, ...fromRoot, ...neighbours].flatMap(path => {
    try {
      const found = Bun.resolveSync(path, directory)

      return found.startsWith(`${root}/`) && !found.includes('/node_modules/') ? [found.slice(root.length + 1)] : []
    } catch {
      return []
    }
  })

  return [...named, ...(yield* fixturesNamedBy(file, text))]
})

const isOnlyForTests = (file: string) => /(?:\.test|\.test-support|\.fixture|-for-tests)\.ts$/u.test(file)

/** `tests`, and every file they reach through the files that `follows` says to read. */
const reachedFrom = Effect.fnUntraced(function* (
  tests: readonly string[],
  follows: (file: string) => boolean = isOnlyForTests
) {
  const reached = new Set(tests)

  // A Set gives what is added to it while it is read.
  for (const file of reached)
    if (file.endsWith('.ts') && follows(file)) for (const named of yield* namedBy(file)) reached.add(named)

  return [...reached]
})

/** What the real-VM tests reach that almost every change does, or that decides nothing about a VM. */
const notCovered = [
  /^(?:packages\/(?:core|live|oversight|sdk)|apps\/mcp)\//u,
  /^packages\/agent-runtime\/src\/(?:env|repository-conventions)\.ts$/u,
  /^apps\/cli\/src\/(?:auth|commands|errors|herdr-runner-credential|index|init|mcp-auth|running-kitman-version|test-support)\.ts$/u
]

const isLeft = (file: string) => notCovered.some(pattern => pattern.test(file))

/** They bring together every part of the Runner. Of what only they name, the list has what they run VMs with. */
const gathering =
  /^packages\/agent-runtime\/src\/(?:agent-step-executor|herdr-executor|runner-host-cause|verification-executor)\.ts$/u

describe('the real-VM tests', () => {
  test('are run by a change to any code of the CLI and the Runner they reach', () =>
    Effect.gen(function* () {
      const tests = filesOf(`apps/cli/${realVmTests}`)
      const reached = yield* reachedFrom(tests, file => !isLeft(file) && !gathering.test(file))

      expect(tests.length).toBeGreaterThan(5)
      expect(reached).toContain('packages/agent-runtime/src/certificate-trust.ts')
      expect(reached).toEqual(
        expect.arrayContaining([
          'scripts/platform-images.sh',
          'scripts/compile-kitman.ts',
          'packages/agent-runtime/src/tcp-forwarder.ts',
          'packages/agent-runtime/src/unresolved-dependencies.ts',
          'packages/agent-runtime/fixtures/program-rpc-server.ts',
          'packages/agent-runtime/fixtures/packages/relay/loops/prober.ts'
        ])
      )
      expect(reached.filter(file => !isLeft(file) && coveredByRealVmTests([file]).length === 0)).toEqual([])
    }).pipe(Effect.provide(BunServices.layer), Effect.runPromise))

  test('are run by a change to the image, and not by one they do not cover', () => {
    expect(
      coveredByRealVmTests([
        'docker/environment/Dockerfile',
        'docs/adr/0128-verify-in-an-inner-and-a-gate-tier.md',
        'packages/core/src/index.ts',
        'packages/db/src/schema/run.ts',
        'packages/agent-runtime/src/environment/engine.ts',
        'packages/agent-runtime/src/check-environment.ts'
      ])
    ).toEqual([
      'docker/environment/Dockerfile',
      'packages/agent-runtime/src/environment/engine.ts',
      'packages/agent-runtime/src/check-environment.ts'
    ])
  })

  test('each run in exactly one job of CI', () => {
    const inJobs = realVmJobs.flat().flatMap(files => files.split(' ').map(realVmTestFile))

    expect(inJobs.toSorted()).toEqual(filesOf(`apps/cli/${realVmTests}`).toSorted())
  })

  test('run in CI for a change that touches what they cover, and all when it cannot tell what changed', () => {
    // In a directory without the repository's packages, as CI runs it before it installs them.
    const jobs = (changed: string, ...args: readonly string[]) =>
      Bun.spawnSync(['bun', '--no-install', `${root}/scripts/real-vm-jobs.ts`, ...args], {
        cwd: '/',
        stdin: new TextEncoder().encode(changed)
      }).stdout.toString()

    expect(jobs('packages/db/src/schema/run.ts\n')).toBe('[]\n')
    expect(JSON.parse(jobs('README.md\ndocker/environment/Dockerfile\n'))).toEqual(realVmJobs)
    expect(JSON.parse(jobs('', '--all'))).toEqual(realVmJobs)

    // Of these, a pull request starts VMs only for the tests themselves and the workflow.
    expect(jobs('docker/environment/Dockerfile\napps/cli/src/shared-images.test-support.ts\n', '--pull-request')).toBe(
      '[]\n'
    )
    expect(JSON.parse(jobs('apps/cli/src/environments-egress.test.ts\n', '--pull-request'))).toEqual(realVmJobs)
    expect(JSON.parse(jobs('.github/workflows/ci.yml\n', '--pull-request'))).toEqual(realVmJobs)
  })

  test('refuse a job with no file or one there is not, and a mode that is none', () => {
    for (const args of [
      ['--job'],
      ['--job', ''],
      ['--job', 'engine  egress'],
      ['--job', 'none'],
      ['--chek'],
      ['--check', 'engine']
    ])
      expect(Bun.spawnSync(['bun', `${root}/scripts/test-environments.ts`, ...args]).exitCode).not.toBe(0)
  })

  test('each run once when all do, with those that measure alone and last', () => {
    const inPackage = filesOf(`apps/cli/${realVmTests}`).map(file => file.replace('apps/cli/', ''))
    const [[given, ...exclusions] = [], ...alone] = allSuites
    const excluded = exclusions.filter(word => word !== '--exclude').map(glob => new Bun.Glob(glob))
    const together = inPackage.filter(file => !excluded.some(glob => glob.match(file)))

    expect(given).toBe('apps/cli/src/environments-')
    expect(alone).toEqual([
      ['apps/cli/src/environments-measurements.test.ts'],
      ['apps/cli/src/environments-snapshot-starts.test.ts']
    ])
    expect([...together, ...alone.flat().map(file => file.replace('apps/cli/', ''))].toSorted()).toEqual(
      inPackage.toSorted()
    )
  })

  test('run at most two files at once in a check, and one on a budget of one', () => {
    expect([undefined, 1, 6].map(workersFor)).toEqual([2, 1, 2])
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
