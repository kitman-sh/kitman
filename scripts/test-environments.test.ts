import * as BunServices from '@effect/platform-bun/BunServices'
import { expect, setDefaultTimeout, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'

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
        record: '${recordFile}'
      }))`

    const ran = Bun.spawnSync(['bun', '-e', program], {
      cwd: `${import.meta.dir}/..`,
      env: { ...Bun.env, FIXTURE_CASE: options.fixtureCase }
    })

    return {
      exitCode: ran.exitCode,
      said: Bun.stripANSI(`${ran.stdout.toString()}${ran.stderr.toString()}`),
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
