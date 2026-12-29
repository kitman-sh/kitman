// Holds the pinned Engine to the environment suite with real VMs and, once every case has passed, records that beside the
// pin. An ordinary unit test compares the two.
//   bun scripts/test-environments.ts              runs every case and records it
//   bun scripts/test-environments.ts --check      runs every case and writes nothing in the checkout
//   bun scripts/test-environments.ts --affected   does the same when a change since the merge base touches what the
//                                                 cases cover, and otherwise says so and ends
import { realVmTests, realVmTestsAsked } from '../apps/cli/real-vm-tests'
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
import { runCommand, runScript, ScriptError } from './script'
import { changedFiles, mergeBase } from './test-affected'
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
 * What the real-VM tests cover: themselves and their support files, the CLI's and the Runner's code they reach, and the
 * files they read. It leaves out what almost every change reaches, such as `@kitman/core`.
 */
export const realVmTestInputs = [
  `apps/cli/${realVmTests}`,
  'apps/cli/{real-vm-tests,vitest.config}.ts',
  'apps/cli/src/{checkout,checks-in-vm,docker-build,egress-decider,engine-downloads,engine-service,environment-checks,environments,fake-model-server,fake-sign-in,harnesses,lookup-recorder,mediated-machines,own-herdr-core,own-network,runner-service,runner-start,secret-proxy-decider,trusted-host}.test-support.ts',
  'apps/cli/src/{egress-for-tests,engine-service.fixture,runner-process.fixture,shared-images.test-global-setup}.ts',
  'apps/cli/src/{runner-egress,runner-engine,runner-settings,runner-startup,service-switch,user-unit}.ts',
  'packages/agent-runtime/src/{egress,environment}/*',
  'packages/agent-runtime/src/{agent-step-executor,certificate-trust,check-docker,check-environment,check-environments,check-files,check-postgres,check-postgres-container,check-stall,checkout-files,checkout-git,checks-under-way,command,docker-command,docker-sandbox,docker-secret-proxy,egress-proxy,environment-shell,environment-snapshots}.ts',
  'packages/agent-runtime/src/{half-close-relay,helper-scripts,herdr-core-connection,herdr-executor,jsonc,kvm-host,loop-bundles,loopback-tunnel,package-cache,process-identity,program-environments,program-process,project-image,resource-budget,runner-authority,runner-host-cause,runner-slice,runner-storage,sandbox-command,secret-proxy,srt-sandbox,srt-step,step-containers,step-herdr-core,step-processes,tag-versions,tcp-forwarder,temp-directory,thread-budget,unresolved-dependencies,verification-executor,warm-bases}.ts',
  'packages/agent-runtime/src/{checked-origin,client-hello,detached-process,half-close,kit-program,real-work,unix-sockets,unlinked-workspace}.test-support.ts',
  'docker/environment/*',
  'docs/research/environments/project-types/*.json',
  'scripts/{compile-kitman.ts,platform-images.sh,test-environments.ts}'
]

const covered = realVmTestInputs.map(glob => new Bun.Glob(glob))

/** The files of `changed` that the real-VM tests cover. */
export const coveredByRealVmTests = (changed: readonly string[]) =>
  changed.filter(file => covered.some(glob => glob.match(file)))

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
            ...(options.workers === undefined ? [] : [`--maxWorkers=${options.workers}`]),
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
            env: realVmTestsAsked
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

/** Its figures need a machine without the other files' VMs. */
const measurements = 'environments-measurements.test.ts'

/**
 * How many of the files a check runs at once. Each holds VMs of 2 GiB or more, which the check's own memory limit does
 * not cover, so more of them would take the memory of whatever else runs on the machine.
 */
const checkWorkers = 2

export const workersFor = (budget: number | undefined) => Math.min(budget ?? checkWorkers, checkWorkers)

/**
 * Whether the change in the checkout at `root` since its merge base with `given`, or with origin's default branch,
 * touches what the cases cover, which it says. Without a merge base, it may.
 */
export const isAffected = Effect.fnUntraced(function* (root: string, given: Option.Option<string>) {
  const base = yield* mergeBase(root, given)

  if (Option.isNone(base)) {
    yield* Console.log('No merge base to compare with, so the real-VM tests run.')

    return true
  }

  const changed = yield* changedFiles(root, base.value)
  const [first, ...others] = coveredByRealVmTests(changed)

  yield* Console.log(
    first === undefined
      ? `Not run: the real-VM tests. None of the ${changed.length} files changed since ${base.value} is one they cover.`
      : `The real-VM tests run, as they cover ${first}${others.length === 0 ? '' : ` and ${others.length} more`} of the files changed since ${base.value}.`
  )

  return first !== undefined
})

const main = Effect.gen(function* () {
  const [mode, ...rest] = process.argv.slice(2)

  if (rest.length > 0 || (mode !== undefined && mode !== '--check' && mode !== '--affected'))
    return yield* new ScriptError({ message: 'usage: bun scripts/test-environments.ts [--check | --affected]' })

  if (
    mode === '--affected' &&
    !(yield* isAffected(
      yield* runCommand('git', ['rev-parse', '--show-toplevel']),
      yield* Config.option(Config.String('KITMAN_BASE_REVISION'))
    ))
  )
    return

  const runFiles = yield* Config.option(Config.String('KITMAN_RUN_FILES_DIR'))
  const budget = threadBudget(Option.getOrUndefined(yield* Config.option(Config.String('VITEST_MAX_WORKERS'))))

  yield* testEnvironments({
    obstacle: environmentObstacle(),
    suites: [['apps/cli/src/environments-', '--exclude', `**/${measurements}`], [`apps/cli/src/${measurements}`]],
    ...(mode === undefined ? { record: environmentSuiteRecordFile } : { workers: workersFor(budget) }),
    ...(Option.isSome(runFiles) && runFiles.value !== '' ? { runFiles: runFiles.value } : undefined)
  })
})

if (import.meta.main) runScript(main)
