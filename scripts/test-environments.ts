// Holds the pinned Engine to the environment suite with real VMs and, once every case has passed, records that beside the
// pin. An ordinary unit test compares the two.
import { environmentObstacle } from '@kitman/agent-runtime/environment/environment-obstacle.test-support'
import {
  EnvironmentSuiteRecord,
  environmentSuiteRecordFile,
  recordedPin
} from '@kitman/agent-runtime/environment/environment-suite'
import { pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import { encodePrettyJsonString } from '@kitman/core/json'
import * as Arr from 'effect/Array'
import * as Console from 'effect/Console'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runScript, ScriptError } from './script'

const Report = Schema.fromJsonString(
  Schema.Struct({
    testResults: Schema.Array(
      Schema.Struct({
        assertionResults: Schema.Array(Schema.Struct({ title: Schema.String, status: Schema.String }))
      })
    )
  })
)

const notRecorded = (reason: string) => new ScriptError({ message: `${reason}. Nothing was recorded.` })

/** Runs the Vitest tests each of `suites` names, one suite after another, and writes `record` if all of them ran and passed. */
export const testEnvironments = <E, R>(options: {
  /** Why this machine cannot run the suite, if it cannot. */
  readonly obstacle: Effect.Effect<string | undefined, E, R>
  readonly suites: readonly (readonly string[])[]
  readonly record: string
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const obstacle = yield* options.obstacle

    if (obstacle !== undefined) return yield* notRecorded(`The environment suite cannot run: ${obstacle}`)

    const report = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-environments-' })}/report.json`

    const resultsOf = Effect.fnUntraced(function* (suite: readonly string[]) {
      const vitest = yield* spawner.spawn(
        ChildProcess.make(
          'bun',
          ['run', 'test:vitest', ...suite, '--reporter=default', '--reporter=json', `--outputFile.json=${report}`],
          {
            cwd: `${import.meta.dir}/..`,
            stdin: 'inherit',
            stdout: 'inherit',
            stderr: 'inherit',
            extendEnv: true,
            env: { KITMAN_TEST_ENVIRONMENTS: 'required' }
          }
        )
      )

      if ((yield* vitest.exitCode) !== 0) return yield* notRecorded('The environment suite failed')

      const { testResults } = yield* Schema.decodeEffect(Report)(yield* fs.readFileString(report))

      return testResults.flatMap(({ assertionResults }) => assertionResults)
    })

    const results = (yield* Effect.forEach(options.suites, resultsOf)).flat()
    const unproven = results.filter(({ status }) => status !== 'passed').map(({ title }) => title)

    if (unproven.length > 0) return yield* notRecorded(`These cases did not run: ${unproven.join(', ')}`)

    const cases = results.map(({ title }) => title)

    if (!Arr.isArrayNonEmpty(cases)) return yield* notRecorded('The environment suite has no cases')

    const record = yield* Schema.encodeEffect(EnvironmentSuiteRecord)({
      ...recordedPin(pinnedEngine),
      date: DateTime.formatIsoDateUtc(yield* DateTime.now),
      architecture: process.arch,
      cases
    })

    yield* fs.writeFileString(options.record, `${yield* encodePrettyJsonString(record)}\n`)
    yield* Console.log(`smolvm ${record.version} passed ${cases.length} cases, recorded in ${options.record}`)
  }).pipe(Effect.scoped)

/** Its figures need a machine without the other files' VMs. */
const measurements = 'environments-measurements.test.ts'

if (import.meta.main)
  runScript(
    testEnvironments({
      obstacle: environmentObstacle(),
      suites: [['apps/cli/src/environments-', '--exclude', `**/${measurements}`], [`apps/cli/src/${measurements}`]],
      record: environmentSuiteRecordFile
    })
  )
