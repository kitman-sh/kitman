// Holds the pinned Engine to the environment suite with real VMs and, once every case has passed, records that beside the
// pin. An ordinary unit test compares the two.
//   bun scripts/test-environments.ts              runs every case and records it
//   bun scripts/test-environments.ts --check      runs every case and writes nothing in the checkout
//   bun scripts/test-environments.ts --job 'engine egress'   does the same for those files alone, as a job of CI does
import { realVmTestsAsked } from '../apps/cli/real-vm-tests'
import { environmentObstacle } from '@kitman/agent-runtime/environment/environment-obstacle.test-support'
import {
  EnvironmentSuiteRecord,
  environmentSuiteRecordFile,
  recordedPin
} from '@kitman/agent-runtime/environment/environment-suite'
import { pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import { encodePrettyJsonString } from '@kitman/core/json'
import * as Arr from 'effect/Array'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { measuringFiles, realVmJobs, realVmTestFile } from './real-vm-jobs'
import { runScript, ScriptError } from './script'
import { threadBudget } from './thread-budget'

const Report = Schema.fromJsonString(
  Schema.Struct({
    testResults: Schema.Array(
      Schema.Struct({
        assertionResults: Schema.Array(Schema.Struct({ title: Schema.String, status: Schema.String }))
      })
    )
  })
)

/**
 * Runs the Vitest tests each of `suites` names, one suite after another, and writes `record`, when given one, if all of
 * them ran and passed.
 */
export const testEnvironments = <E, R>(options: {
  /** Why this machine cannot run the suite, if it cannot. */
  readonly obstacle: Effect.Effect<string | undefined, E, R>
  readonly suites: readonly (readonly string[])[]
  readonly record?: string
  /** Where each suite leaves a JUnit report of its own. */
  readonly runFiles?: string
  /** How many files run at once. */
  readonly workers?: number
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const failed = (reason: string) =>
      new ScriptError({ message: options.record === undefined ? reason : `${reason}. Nothing was recorded.` })

    const obstacle = yield* options.obstacle

    if (obstacle !== undefined) return yield* failed(`The environment suite cannot run: ${obstacle}`)

    const report = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-environments-' })}/report.json`

    const resultsOf = Effect.fnUntraced(function* (suite: readonly string[], index: number) {
      const junit =
        options.runFiles === undefined
          ? []
          : ['--reporter=junit', `--outputFile.junit=${options.runFiles}/environments-${index + 1}-junit.xml`]

      const vitest = yield* spawner.spawn(
        ChildProcess.make(
          'bun',
          [
            'run',
            'test:vitest',
            ...suite,
            '--reporter=default',
            '--reporter=json',
            `--outputFile.json=${report}`,
            ...junit
          ],
          {
            cwd: `${import.meta.dir}/..`,
            stdin: 'inherit',
            stdout: 'inherit',
            stderr: 'inherit',
            extendEnv: true,
            // The variable, as one the caller has would win over --maxWorkers.
            env: {
              ...realVmTestsAsked,
              ...(options.workers === undefined ? undefined : { VITEST_MAX_WORKERS: String(options.workers) })
            }
          }
        )
      )

      if ((yield* vitest.exitCode) !== 0) return yield* failed('The environment suite failed')

      const { testResults } = yield* Schema.decodeEffect(Report)(yield* fs.readFileString(report))

      return testResults.flatMap(({ assertionResults }) => assertionResults)
    })

    const results = (yield* Effect.forEach(options.suites, resultsOf)).flat()
    const unproven = results.filter(({ status }) => status !== 'passed').map(({ title }) => title)

    if (unproven.length > 0) return yield* failed(`These cases did not run: ${unproven.join(', ')}`)

    const cases = results.map(({ title }) => title)

    if (!Arr.isArrayNonEmpty(cases)) return yield* failed('The environment suite has no cases')

    if (options.record === undefined) return yield* Console.log(`${cases.length} cases passed with real VMs`)

    const record = yield* Schema.encodeEffect(EnvironmentSuiteRecord)({
      ...recordedPin(pinnedEngine),
      date: DateTime.formatIsoDateUtc(yield* DateTime.now),
      architecture: process.arch,
      cases
    })

    yield* fs.writeFileString(options.record, `${yield* encodePrettyJsonString(record)}\n`)
    yield* Console.log(`smolvm ${record.version} passed ${cases.length} cases, recorded in ${options.record}`)
  }).pipe(Effect.scoped)

/**
 * How many of the files a check runs at once. Each holds VMs of 2 GiB or more, which the check's own memory limit does
 * not cover, so more of them would take the memory of whatever else runs on the machine.
 */
const checkWorkers = 2

export const workersFor = (budget: number | undefined) => Math.min(budget ?? checkWorkers, checkWorkers)

/** What Vitest is given to run every file, those that measure after the others. */
export const allSuites: readonly (readonly string[])[] = [
  // Vitest matches an exclusion with a path in the file's package.
  ['apps/cli/src/environments-', ...measuringFiles.flatMap(name => ['--exclude', `**/environments-${name}.test.ts`])],
  ...measuringFiles.map(name => [realVmTestFile(name)])
]

const knownFiles = new Set(realVmJobs.flat().flatMap(files => files.split(' ')))

const main = Effect.gen(function* () {
  const [mode, names, ...rest] = process.argv.slice(2)
  const files = names?.split(' ') ?? []

  if (
    rest.length > 0 ||
    !(
      mode === undefined ||
      (mode === '--check' && names === undefined) ||
      (mode === '--job' && files.length > 0 && files.every(file => knownFiles.has(file)))
    )
  )
    return yield* new ScriptError({ message: "usage: bun scripts/test-environments.ts [--check | --job '<files>']" })

  const runFiles = yield* Config.option(Config.String('KITMAN_RUN_FILES_DIR'))
  const budget = threadBudget(Option.getOrUndefined(yield* Config.option(Config.String('VITEST_MAX_WORKERS'))))

  yield* testEnvironments({
    obstacle: environmentObstacle(),
    suites: mode === '--job' ? [files.map(realVmTestFile)] : allSuites,
    ...(mode === undefined ? { record: environmentSuiteRecordFile } : { workers: workersFor(budget) }),
    ...(Option.isSome(runFiles) && runFiles.value !== '' ? { runFiles: runFiles.value } : undefined)
  })
})

if (import.meta.main) runScript(main)
