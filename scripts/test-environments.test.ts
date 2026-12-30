import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import { realVmTests } from '../apps/cli/real-vm-tests'
import { commandsPerJob, coveredByRealVmTests, realVmJobs, realVmJobsOf, realVmTestFile } from './real-vm-jobs'
import { isCovered, reachedFrom, resolved, specifiersIn } from './real-vm-reach'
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

const textOf = (file: string) => Bun.spawnSync(['cat', `${root}/${file}`]).stdout.toString()

const isOnlyForTests = (file: string) => /(?:\.test|\.test-support|\.fixture|-for-tests)\.ts$/u.test(file)

const filesOf = (pattern: string) => [...new Bun.Glob(pattern).scanSync(root)]

/** The file of this repository Bun takes `specifier` in `file` for. */
const resolvedByBun = (file: string, specifier: string) => {
  try {
    const found = Bun.resolveSync(specifier, `${root}/${file.slice(0, file.lastIndexOf('/'))}`)

    return found.startsWith(`${root}/`) && !found.includes('/node_modules/') ? found.slice(root.length + 1) : undefined
  } catch {
    return undefined
  }
}

describe('the real-VM tests', () => {
  test('are run by a change to any code of the CLI and the Runner they reach, without a list of it', () => {
    const reached = [
      'apps/cli/src/runner-engine.ts',
      'apps/cli/src/environments.test-support.ts',
      'scripts/platform-images.sh',
      'scripts/compile-kitman.ts',
      'packages/agent-runtime/src/certificate-trust.ts',
      'packages/agent-runtime/src/catch-up.ts',
      'packages/agent-runtime/src/conflict-resolution.ts',
      'packages/agent-runtime/src/merged-change.ts',
      'packages/agent-runtime/src/transcript-relay.ts',
      'packages/agent-runtime/src/step-secrets.ts',
      'packages/agent-runtime/src/tcp-forwarder.ts',
      'packages/agent-runtime/src/unresolved-dependencies.ts',
      'packages/agent-runtime/fixtures/program-rpc-server.ts',
      'packages/agent-runtime/fixtures/packages/relay/loops/prober.ts'
    ]

    expect(coveredByRealVmTests(reached)).toEqual(reached)
  })

  test('are followed to the same files Bun resolves the imports to', () => {
    const wrong = [...reachedFrom(filesOf(`apps/cli/${realVmTests}`))]
      .filter(file => file.endsWith('.ts'))
      .flatMap(file =>
        specifiersIn(textOf(file)).flatMap(specifier => {
          const expected = resolvedByBun(file, specifier)
          const isRight = resolved(file, specifier) === expected || (expected !== undefined && !isCovered(expected))

          return isRight ? [] : [`${file}: ${specifier}`]
        })
      )

    expect(wrong).toEqual([])
  })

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

  test('have a place in CI without an entry in the list, so two changes can each add one', () => {
    const names = realVmJobs.flat().flatMap(files => files.split(' '))
    const added = realVmJobsOf([...names, 'one-more', 'another'])

    // In commands of their own, as nobody knows yet how long they take.
    expect(added.flat()).toEqual(expect.arrayContaining(['one-more', 'another']))
    expect(added.flat().toSorted()).toEqual([...realVmJobs.flat(), 'one-more', 'another'].toSorted())

    // They fill the jobs there are before they get one of their own.
    const room = realVmJobs.reduce((sum, commands) => sum + commandsPerJob - commands.length, 0)
    expect(added).toHaveLength(realVmJobs.length + (room < 2 ? 1 : 0))

    const many = realVmJobsOf([...names, ...Array.from({ length: 30 }, (_, index) => `new-${index}`)])

    expect(Math.max(...many.map(commands => commands.length))).toBe(commandsPerJob)
    expect(many.flat().flatMap(files => files.split(' '))).toHaveLength(names.length + 30)
  })

  test('fill the last step of a job before a new file opens another', () => {
    const files = ['lint', 'harness-agents']

    expect(realVmJobsOf([...files, 'one-more'])).toEqual([[...files, 'one-more']])
    expect(realVmJobsOf([...files, 'one-more', 'another'])).toEqual([[...files, 'another'], ['one-more']])
  })

  test('have no command for a file that is gone', () => {
    const names = realVmJobs.flat().flatMap(files => files.split(' '))

    expect(realVmJobsOf(names.filter(name => name !== 'measurements')).flat()).not.toContain('')
    expect(realVmJobsOf(['engine'])).toEqual([['engine']])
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

  test('are the only test files that start an Engine, so no ordinary run starts a VM', () => {
    const real = new Set(filesOf(`apps/cli/${realVmTests}`))

    const others = filesOf('{apps,packages,kits,scripts}/**/*.test.{ts,tsx}').filter(
      file => !real.has(file) && !file.includes('node_modules/')
    )

    const starting = others.filter(file =>
      reachedFrom([file], isOnlyForTests, () => true).has('apps/cli/src/engine-service.test-support.ts')
    )

    expect(others.length).toBeGreaterThan(500)
    expect(starting).toEqual([])
  })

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
