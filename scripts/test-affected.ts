// Runs, within two minutes, the tests nearest a change: those that import, through any workspace, a module changed since
// the merge base with the target, uncommitted changes included. Of Vitest's it runs the changed ones, then the nearest
// others its workers have time for, and says what it left to CI. `bun test` follows the imports itself.
import { realVmTests } from '../apps/cli/real-vm-tests'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runCommand, runScript, ScriptError } from './script'
import {
  affectsEveryTest,
  chooseTests,
  distances,
  endsIn,
  importsIn,
  readsIn,
  isCode,
  isTest,
  runSeconds,
  type Choice
} from './test-distance'
import { threadBudget } from './thread-budget'
import { failedTestsFile } from './vitest-kept-report'
import { RUN_FIRST } from './vitest-shard-sequencer'

type Suite = {
  /** One command of `test:suites`, or of the `test:rest` it runs, or a part of one. */
  readonly run: string
  /**
   * Seconds it takes whole on a busy Runner: the most seen in 18 test checks there on 29 December 2026. One those did not
   * show alone has its processor seconds on GitHub's runners (CI run 52545896398), or more.
   */
  readonly seconds: number
  /** Its test files, whose imports say whether a change affects it. A script test is its own. */
  readonly tests?: string
  /** Files its tests use without importing them: a change to one runs the suite whole. */
  readonly reads: readonly string[]
  /** Not a test runner's command, so it runs whole or not at all. */
  readonly whole?: true
  /** Script test file run via `bun-test.sh`, batched into a single `bun test` invocation. */
  readonly scriptTest?: string
}

const vitestSuite = 'bun run test:vitest'

const isVitest = (command: string) => command.startsWith(vitestSuite)

const softwareEngineering = ['kits/software-engineering/**/*.md', 'kits/software-engineering/kitman.config.ts']

/** Every suite beside Vitest's. A test file is of the first that has it. */
export const suites: readonly Suite[] = [
  {
    run: 'bun apps/api/scripts/generate-code-mode-contracts.ts --check',
    seconds: 5,
    reads: ['apps/api/**', 'packages/**'],
    whole: true
  },
  {
    run: 'bun packages/agent-runtime/scripts/generate-kitman-skill.ts --check',
    seconds: 1,
    reads: ['packages/agent-runtime/**'],
    whole: true
  },
  // The parts of its `test`, which passes no `--changed` on to them.
  {
    run: 'bun run --filter @kitman-sh/software-engineering test:kit-contract',
    seconds: 18,
    tests: 'kits/software-engineering/src/kit.contract.test.ts',
    reads: softwareEngineering
  },
  {
    run: 'bun run --filter @kitman-sh/software-engineering test:release-flows-contract',
    seconds: 30,
    tests: 'kits/software-engineering/src/release-flows.contract.test.ts',
    reads: softwareEngineering
  },
  {
    run: 'bun run --filter @kitman-sh/software-engineering test:unit',
    seconds: 49,
    tests: 'kits/software-engineering/**/*.test.ts',
    reads: softwareEngineering
  },
  {
    run: 'bun run --filter @kitman/npm-release test',
    seconds: 66,
    tests: 'packages/npm-release/**/*.test.ts',
    reads: ['packages/npm-release/**', 'kits/*/kitman.config.ts']
  },
  {
    run: 'bun run --filter @kitman/loop-docs test',
    seconds: 17,
    tests: 'packages/loop-docs/**/*.test.ts',
    reads: [
      'docs/loops/**',
      'apps/web/content/docs/**',
      'kits/**',
      'packages/loop-docs/**',
      'packages/sdk/README.md',
      'packages/sdk/src/loop/**'
    ]
  },
  { run: 'bun run --filter @kitman/api test:bun', seconds: 5, tests: 'apps/api/**/*.bun_test.ts', reads: [] },
  {
    run: 'bun run test:lint-code',
    seconds: 6,
    reads: ['scripts/lint-*.ts', 'scripts/*thread*.ts', '.oxlintrc.json'],
    scriptTest: './scripts/lint-code.test.ts'
  },
  { run: 'bun run test:token-report', seconds: 1, reads: [], scriptTest: './scripts/token-report.test.ts' },
  { run: 'bun run test:test-affected', seconds: 5, reads: [], scriptTest: './scripts/test-affected.test.ts' },
  {
    run: 'bun run test:test-pull-request',
    seconds: 5,
    reads: [],
    scriptTest: './scripts/test-pull-request.test.ts'
  },
  {
    run: 'bun run test:test-rest',
    seconds: 1,
    reads: ['scripts/test-rest.ts', 'scripts/thread-budget.ts'],
    scriptTest: './scripts/test-rest.test.ts'
  },
  { run: 'bun run test:guard-tsc', seconds: 1, reads: [], scriptTest: './scripts/guard-tsc.test.ts' },
  {
    run: 'bun run test:kitman-deploy',
    seconds: 1,
    reads: ['.kitman/deploy'],
    scriptTest: './scripts/kitman-deploy.test.ts'
  },
  {
    run: 'bun run test:platform-images',
    seconds: 3,
    reads: [
      'scripts/platform-images.sh',
      'scripts/platform-release.ts',
      'packages/core/src/{platform-release,runner-trust}.ts'
    ],
    scriptTest: './scripts/platform-images.test.ts'
  },
  {
    run: 'bun run test:images-workflow',
    seconds: 1,
    reads: [
      '.github/**',
      'apps/{api,worker,web,site}/Dockerfile',
      'scripts/{affects-images,image-smoke}.sh',
      'scripts/code-mode-smoke.ts'
    ],
    scriptTest: './scripts/images-workflow.test.ts'
  },
  {
    run: 'bun run test:repository-config-evaluator',
    seconds: 1,
    reads: [],
    scriptTest: './scripts/repository-config-evaluator.test.ts'
  },
  { run: 'bun run test:benchmark-runner', seconds: 1, reads: [], scriptTest: './scripts/benchmark-runner.test.ts' },
  {
    run: 'bun run test:benchmark-environments',
    seconds: 1,
    reads: ['docker/environment/kitman-checks.Dockerfile', 'apps/*/Dockerfile', '.github/actions/platform/action.yml'],
    scriptTest: './scripts/benchmark-environments.test.ts'
  },
  {
    run: 'bun run test:test-environments',
    seconds: 32,
    reads: [
      'scripts/test-environments.ts',
      'scripts/script.ts',
      'scripts/environment-suite-fixture.test.ts',
      'apps/cli/{real-vm-tests,vitest.config}.ts',
      'apps/cli/src/*.ts',
      'packages/agent-runtime/src/{,egress/,environment/}*.ts',
      'packages/agent-runtime/src/environment/*'
    ],
    scriptTest: './scripts/test-environments.test.ts'
  },
  {
    run: 'bun run test:measure-large-repository',
    seconds: 1,
    reads: [],
    scriptTest: './scripts/measure-large-repository.test.ts'
  },
  {
    run: 'bun run test:project-type-hosts',
    seconds: 1,
    reads: ['docs/research/environments/project-types{.md,/*.json}'],
    scriptTest: './scripts/project-type-hosts.test.ts'
  }
]

/** Prefixes that cannot affect database schema or migrations. */
const nonDbPrefixes = ['docs/', '.github/', 'apps/site/', 'apps/desktop/', 'kits/', 'scripts/']

/** Doc paths read directly by tests without importing them, beyond the globs already listed in `suites`. */
const extraDocTestInputs = ['docs/operations/**', 'docs/runbooks/enterprise-forges.md', 'README.md']

const anyMatches = (files: readonly string[], globs: readonly string[]) =>
  globs.some(glob => {
    const pattern = new Bun.Glob(glob)

    return files.some(file => pattern.match(file))
  })

const docTestInputs = [...suites.flatMap(suite => suite.reads), ...extraDocTestInputs]

/** Whether every changed file is documentation that no test or generated-file check reads. */
export const isDocOnlyChange = (changed: readonly string[]) =>
  changed.length > 0 &&
  changed.every(file => (file.startsWith('docs/') || file.endsWith('.md')) && !anyMatches([file], docTestInputs))

/** Whether `changed` may affect database schema or migrations and therefore needs `db:migrate`. */
export const needsDbMigrate = (changed: readonly string[]) =>
  changed.some(file => !file.endsWith('.md') && !nonDbPrefixes.some(prefix => file.startsWith(prefix)))

/** Files that change what a suite's tests run on, which no test imports: with one of them, the other suites run whole. */
const everySuiteReads = ['bun.lock', '**/package.json', 'tsconfig.base.json', 'vitest.config.ts']

const bunTestPrefix = 'bun test --timeout=60000 '

export type SuiteChoice = {
  /** Those the change affects that run, the changed ones first, then the shortest. */
  readonly run: readonly Suite[]
  /** Those with a changed test file of their own that are left to CI. */
  readonly changedLeft: readonly Suite[]
  /** The others it affects that are left to CI. */
  readonly left: readonly Suite[]
  /** When the last of those that run ends. */
  readonly seconds: number
}

/** How many of the suites beside Vitest's run at once. */
const lanes = (workers: number) => Math.max(1, Math.floor(workers / 2))

/** The suites that hold the test files among `files`. */
const suitesOf = (files: readonly string[]): ReadonlySet<Suite> =>
  new Set(
    files.flatMap(file => {
      const suite = suites.find(({ tests, scriptTest }) =>
        scriptTest === undefined ? tests !== undefined && anyMatches([file], [tests]) : scriptTest === `./${file}`
      )

      return suite === undefined ? [] : [suite]
    })
  )

const runsSuite = (command: string, { run, scriptTest }: Suite) => command.includes(scriptTest ?? run)

/** Whether `command` runs a suite that holds one of the test files among `changed`. */
const runsChanged = (command: string, changed: readonly string[]) =>
  [...suitesOf(changed)].some(suite => runsSuite(command, suite))

/**
 * Chooses among the suites beside Vitest's those `changed` affects that end in time beside it, or, on one worker, in
 * half of the time: those whose own tests changed, then the others, the shortest first in each. The first whose own tests
 * changed may take all of the time, but one that takes longer than that never runs.
 */
export const chooseSuites = (
  changed: readonly string[],
  distanceOf: ReadonlyMap<string, number>,
  workers: number,
  among: readonly Suite[] = suites
): SuiteChoice => {
  const everySuite = anyMatches(changed, everySuiteReads)
  const own = new Set([...suitesOf(changed)].map(({ run }) => run))
  const isOwn = ({ run }: Suite) => own.has(run)
  const reached = new Set([...suitesOf([...distanceOf.keys()])].map(({ run }) => run))
  const limit = workers === 1 ? runSeconds / 2 : runSeconds

  const ending = (some: readonly Suite[]) =>
    endsIn(
      some.map(({ seconds }) => seconds),
      lanes(workers)
    )

  const affected = among
    .filter(suite => everySuite || isOwn(suite) || reached.has(suite.run) || anyMatches(changed, suite.reads))
    .toSorted((one, other) => Number(isOwn(other)) - Number(isOwn(one)) || one.seconds - other.seconds)

  const run: Suite[] = []
  const changedLeft: Suite[] = []
  const left: Suite[] = []

  for (const suite of affected)
    if (ending([...run, suite]) <= (isOwn(suite) && run.length === 0 ? runSeconds : limit)) run.push(suite)
    else if (isOwn(suite)) changedLeft.push(suite)
    else left.push(suite)

  return { run, changedLeft, left, seconds: ending(run) }
}

/**
 * The commands that run `vitestFiles` and, of the other suites, the tests that `changed` affects, but not the suites
 * `chosen` leaves to CI. One it does not have as affected still runs with `--changed`, which ends at once.
 */
export const affectedCommands = (
  base: string,
  changed: readonly string[],
  vitestFiles: readonly string[],
  chosen: Pick<SuiteChoice, 'run' | 'changedLeft' | 'left'> = { run: [], changedLeft: [], left: [] }
): readonly string[] => {
  if (changed.length === 0 || isDocOnlyChange(changed)) return []

  const everySuite = anyMatches(changed, everySuiteReads)
  const vitest = vitestFiles.length > 0 ? [`${vitestSuite} --passWithNoTests ${vitestFiles.join(' ')}`] : []
  const commands: string[] = []
  const wholeScriptTests: string[] = []
  const changedScriptTests: string[] = []
  const toCi = new Set([...chosen.changedLeft, ...chosen.left])
  const ordered = [...new Set([...chosen.run, ...suites])].filter(suite => !toCi.has(suite))

  for (const { run, reads, whole, scriptTest } of ordered) {
    const matchesReads = everySuite || anyMatches(changed, reads)

    if (scriptTest !== undefined) {
      if (matchesReads) wholeScriptTests.push(scriptTest)
      else changedScriptTests.push(scriptTest)
    } else if (matchesReads) commands.push(run)
    else if (whole !== true) commands.push(`${run} --changed=${base}`)
  }

  const scriptTests = [
    ...(wholeScriptTests.length > 0 ? [`${bunTestPrefix}${wholeScriptTests.join(' ')}`] : []),
    ...(changedScriptTests.length > 0 ? [`${bunTestPrefix}--changed=${base} ${changedScriptTests.join(' ')}`] : [])
  ]

  // A changed one must finish, so it does not wait for the longer suites.
  const scriptTestChanged = [...suitesOf(changed)].some(({ scriptTest }) => scriptTest !== undefined)

  return [...vitest, ...(scriptTestChanged ? [...scriptTests, ...commands] : [...commands, ...scriptTests])]
}

export const git = (cwd: string, ...args: readonly string[]) => runCommand('git', ['-C', cwd, ...args])

const targets = ['origin/HEAD', 'origin/main', 'origin/master']

/** The commit to compare with: the merge base with `given`, or, without one, with origin's default branch. */
export const mergeBase = (cwd: string, given: Option.Option<string>) =>
  Effect.firstSuccessOf(
    Option.match(given, { onNone: () => targets, onSome: revision => [revision] }).map(target =>
      git(cwd, 'merge-base', 'HEAD', target)
    )
  ).pipe(Effect.option)

/** Every file that differs from `base`, uncommitted and untracked ones too. */
export const changedFiles = (cwd: string, base: string) =>
  Effect.gen(function* () {
    const tracked = yield* git(cwd, 'diff', '--name-only', '--no-renames', '-z', base)
    const untracked = yield* git(cwd, 'ls-files', '--others', '--exclude-standard', '-z')

    return [...new Set(`${tracked}\0${untracked}`.split('\0').filter(file => file !== ''))]
  })

const failThis = Effect.sync(() => (process.exitCode = 1))

/** Runs a command on this terminal and exits as it does. Interrupted, it ends with all it started. */
export const exitAs = (command: string, args: readonly string[], env: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const child = yield* spawner.spawn(
      ChildProcess.make(command, [...args], {
        stdin: 'ignore',
        stdout: 'inherit',
        stderr: 'inherit',
        env,
        extendEnv: true,
        killSignal: 'SIGKILL'
      })
    )

    const exitCode = yield* child.exitCode

    if (exitCode !== 0) yield* failThis

    return exitCode
  }).pipe(Effect.scoped)

/** Splits a command string into executable and arguments, adding concurrency and JUnit flags for batched `bun test` runs. */
export const commandArgv = (
  command: string,
  runFiles: Option.Option<string>,
  maxConcurrency?: number
): readonly string[] => {
  const [executable = '', ...args] = command.split(' ')

  if (command.startsWith(bunTestPrefix)) {
    const flags: string[] = []

    if (maxConcurrency !== undefined) flags.push(`--max-concurrency=${maxConcurrency}`)

    if (Option.isSome(runFiles) && runFiles.value !== '') {
      const name = args.some(arg => arg.startsWith('--changed=')) ? 'scripts' : 'scripts-reads'
      flags.push('--reporter=junit', `--reporter-outfile=${runFiles.value}/${name}-junit.xml`)
    }

    if (flags.length > 0) return [executable, args[0] ?? '', args[1] ?? '', ...flags, ...args.slice(2)]
  }

  return [executable, ...args]
}

/** As vitest.config.ts has it. */
const defaultWorkers = 8

/** Whether the change affects tests, but none that ends in time. */
export const nothingFits = (choice: Choice, others: SuiteChoice) =>
  choice.run.length + others.run.length === 0 &&
  choice.changedLeft.length + choice.left.length + others.changedLeft.length + others.left.length > 0

/** Says which tests a change runs, and which it leaves to CI. */
export const choiceLines = (changed: readonly string[], choice: Choice, others: SuiteChoice) => {
  const isChanged = new Set(changed)
  const own = choice.run.filter(file => isChanged.has(file)).length

  return [
    `Of Vitest's test files, ${choice.run.length + choice.changedLeft.length + choice.left.length} may be affected by the ${changed.length} changed files. Running ${choice.run.length}: ${own} changed, and the ${choice.run.length - own} nearest by imports.`,
    ...(affectsEveryTest(changed)
      ? ['A change to the dependencies or the test setup can affect any test, so this is a choice among all of them.']
      : []),
    ...(choice.left.length === 0
      ? []
      : [
          `Left out to end within two minutes: ${choice.left.length}, which CI runs before the merge. The nearest: ${choice.left.slice(0, 5).join(', ')}`
        ]),
    ...(others.left.length === 0
      ? []
      : [
          `Other suites the change may affect, left to CI for the same reason: ${others.left.map(({ run }) => run).join(', ')}`
        ]),
    ...(choice.changedLeft.length === 0
      ? []
      : [
          `CHANGED TEST FILES LEFT TO CI, as they take longer than this run has: ${choice.changedLeft.join(', ')}. CI runs them before the merge. Run each one you worked on yourself, with \`bun run test:vitest <path>\`.`
        ]),
    ...(others.changedLeft.length === 0
      ? []
      : [
          `CHANGED SUITES LEFT TO CI, as they take longer than this run has. CI runs them before the merge. Run each one you worked on yourself: ${others.changedLeft.map(({ run }) => `\`${run}\``).join(', ')}`
        ]),
    ...(nothingFits(choice, others)
      ? [
          'NO TEST RUNS HERE: each one the change may affect takes longer than this run has. This passes without a test, as CI runs every test before the merge.'
        ]
      : [])
  ]
}

/** Below the two minutes a check may take, with room to end the run and say what it did. */
const timeLimit = Duration.seconds(110)

type FileResult = {
  readonly file: string
  readonly seconds: number
  readonly passed: boolean
}

/** What Vitest's JUnit report has of each test file it finished. */
export const resultsIn = (report: string): readonly FileResult[] =>
  Array.from(report.matchAll(/<testsuite ([^>]*)>/gu), ([, attributes = '']) => {
    const of = (name: string) => new RegExp(`\\b${name}="([^"]*)"`, 'u').exec(attributes)?.[1] ?? ''

    return {
      file: of('name'),
      seconds: Number(of('time')),
      passed: Number(of('failures')) === 0 && Number(of('errors')) === 0
    }
  })

/**
 * What to say of a run its time limit ended, and whether it still passes. A test file that did not finish is left to CI,
 * like those the run did not choose, a changed one too: some take longer than the limit. So is another suite,
 * unless a test file of its own changed. A test that failed in a file that did not finish counts.
 */
export const endedEarly = (options: {
  readonly files: readonly string[]
  readonly changed: readonly string[]
  readonly results: readonly FileResult[]
  /** The tests that failed, as `file > test`, also of a file that did not finish. */
  readonly failed: readonly string[]
  /** The other suites' commands that had not ended, whose results are lost. */
  readonly suites: readonly string[]
  /** The other suites the change affects that the run started. Any other command had no test to run. */
  readonly chosen: readonly Suite[]
}) => {
  const finished = new Set(options.results.map(({ file }) => file))
  const unfinished = options.files.filter(file => !finished.has(file))
  const changed = unfinished.filter(file => options.changed.includes(file))
  const others = unfinished.filter(file => !options.changed.includes(file))

  const noneFinished =
    options.results.length === 0 &&
    (options.files.length > 0 ||
      options.chosen.every(suite => options.suites.some(command => runsSuite(command, suite))))

  const lost = options.suites.filter(command => runsChanged(command, options.changed))
  const suitesLeft = options.suites.filter(command => !lost.includes(command))
  const named = (commands: readonly string[]) => commands.map(run => run.replace(/ --changed=\S+/u, '')).join(', ')

  const slowest = options.results.toSorted((one, other) => other.seconds - one.seconds).slice(0, 5)

  return {
    passed:
      !noneFinished &&
      lost.length === 0 &&
      options.failed.length === 0 &&
      options.results.every(({ passed }) => passed),
    lines: [
      `Stopped after ${Duration.toSeconds(timeLimit)} s, within the two minutes a check may take. The results so far count.`,
      ...(slowest.length === 0
        ? []
        : [`Slowest: ${slowest.map(({ file, seconds }) => `${file} (${Math.round(seconds)} s)`).join(', ')}`]),
      ...(changed.length === 0
        ? []
        : [
            `CHANGED TEST FILES LEFT TO CI, which runs every test before the merge, as they did not finish here: ${changed.join(', ')}. That is no failure, so there is nothing to fix.`
          ]),
      ...(others.length === 0 ? [] : [`Also left to CI, as they did not finish: ${others.join(', ')}`]),
      ...(suitesLeft.length === 0 ? [] : [`Other suites left to CI, as they did not finish: ${named(suitesLeft)}`]),
      ...(lost.length === 0
        ? []
        : [`This fails, because these did not finish and a test file of theirs changed: ${named(lost)}`]),
      ...(noneFinished ? ['This fails, because no test file finished.'] : []),
      ...(options.failed.length === 0 ? [] : [`This fails, because these tests failed: ${options.failed.join(', ')}`])
    ]
  }
}

/** The files at `root`, uncommitted ones too, with what each code file says. */
export const repositoryAt = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const listed = yield* git(root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z')
  const files = [...new Set(listed.split('\0').filter(file => file !== ''))]

  // A file deleted since the last commit is still listed.
  const deleted = new Set((yield* git(root, 'ls-files', '--deleted', '-z')).split('\0'))
  const present = files.filter(file => !deleted.has(file))

  const texts = yield* Effect.forEach(
    present.filter(isCode),
    file => Effect.map(fs.readFileString(`${root}/${file}`), text => [file, text] as const),
    { concurrency: 32 }
  )

  return { files: present, texts: new Map(texts) }
})

/**
 * Runs `commands` side by side and gives those that had not ended within `limit`, which end then with all they started.
 */
export const runWithin = Effect.fnUntraced(function* (
  commands: readonly string[],
  options: {
    readonly limit: Duration.Duration
    readonly runFiles: string
    readonly budget: number | undefined
    /** The Vitest files in the order to start them. */
    readonly first?: readonly string[]
  }
) {
  const running = new Set(commands)

  const env = { KITMAN_RUN_FILES_DIR: options.runFiles, [RUN_FIRST]: (options.first ?? []).join('\n') }

  const runAll = (some: readonly string[], concurrency: number | 'unbounded') =>
    Effect.forEach(
      some,
      command => {
        const [executable = '', ...args] = commandArgv(command, Option.some(options.runFiles), options.budget)

        return Effect.tap(exitAs(executable, args, env), () => Effect.sync(() => running.delete(command)))
      },
      { concurrency, discard: true }
    )

  // Vitest runs beside the others, but on one processor after them: it can end early and still count.
  yield* Effect.all(
    [
      runAll(
        commands.filter(command => !isVitest(command)),
        options.budget === undefined ? 'unbounded' : lanes(options.budget)
      ),
      runAll(commands.filter(isVitest), 1)
    ],
    { concurrency: options.budget === 1 ? 1 : 2, discard: true }
  ).pipe(Effect.timeoutOption(options.limit))

  return commands.filter(command => running.has(command))
})

const realVmTestFiles = new Bun.Glob(`apps/cli/${realVmTests}`)

/** The Vitest test files among `files`; the workspaces left out have a suite of their own. */
export const vitestFilesOf = (files: readonly string[]) =>
  files.filter(
    file =>
      isTest(file) &&
      /^(?:(?:apps|packages)\/|scripts\/(?:vitest-|test-proven\.))/u.test(file) &&
      !/^packages\/(?:npm-release|loop-docs)\//u.test(file) &&
      !realVmTestFiles.match(file)
  )

/** The tests at `root` that `workers` run in time for a change to `changed`: the other suites', then Vitest's. */
export const choiceAt = Effect.fnUntraced(function* (root: string, changed: readonly string[], workers: number) {
  const { files, texts } = yield* repositoryAt(root)

  const tests = vitestFilesOf(files)
  const readers = readsIn(files, texts, tests)
  const distanceOf = distances(files, importsIn(root, files, texts), changed, readers)
  const others = chooseSuites(changed, distanceOf, workers)

  return {
    vitest: chooseTests({
      tests,
      readers,
      distanceOf,
      changed,
      workers,
      // One worker runs them after the suites.
      seconds: workers === 1 ? runSeconds - others.seconds : runSeconds
    }),
    others
  }
})

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* git('.', 'rev-parse', '--show-toplevel')
  const base = yield* mergeBase(root, yield* Config.option(Config.String('KITMAN_BASE_REVISION')))

  if (Option.isNone(base)) {
    yield* Console.log('No merge base to compare with, so every test runs.')

    return yield* exitAs('bun', ['run', 'test'])
  }

  const changed = yield* changedFiles(root, base.value)

  if (changed.length === 0 || isDocOnlyChange(changed))
    return yield* Console.log(
      changed.length === 0
        ? `Nothing changed since ${base.value}, so no test runs.`
        : `Only unreferenced docs changed since ${base.value}, so no test runs.`
    )

  const vitestMaxWorkers = yield* Config.option(Config.String('VITEST_MAX_WORKERS'))
  const goMaxProcs = yield* Config.option(Config.String('GOMAXPROCS'))
  const budget = threadBudget(Option.getOrUndefined(Option.orElse(vitestMaxWorkers, () => goMaxProcs)))

  const { vitest: choice, others } = yield* choiceAt(
    root,
    changed,
    threadBudget(Option.getOrUndefined(vitestMaxWorkers)) ?? defaultWorkers
  )

  yield* Effect.forEach(choiceLines(changed, choice, others), line => Console.log(line), { discard: true })

  if (nothingFits(choice, others)) return

  const commands = affectedCommands(base.value, changed, choice.run, others)
  const postgres = yield* Config.option(Config.String('POSTGRES_URL'))

  if (Option.isSome(postgres) && needsDbMigrate(changed) && (yield* exitAs('bun', ['run', 'db:migrate'])) !== 0)
    return yield* new ScriptError({ message: 'The test database could not be migrated' })

  const runFiles = yield* Effect.filterOrElse(
    Effect.map(
      Config.option(Config.String('KITMAN_RUN_FILES_DIR')),
      Option.getOrElse(() => '')
    ),
    directory => directory !== '',
    () => fs.makeTempDirectoryScoped({ prefix: 'kitman-test-affected-' })
  )

  const running = yield* runWithin(commands, {
    limit: Duration.subtract(timeLimit, Duration.millis(performance.now())),
    runFiles,
    budget,
    first: choice.run
  })

  if (running.length > 0) {
    const reportFile = `${runFiles}/vitest-junit.xml`
    const report = yield* Effect.orElseSucceed(fs.readFileString(reportFile), () => '')
    const failed = yield* Effect.orElseSucceed(fs.readFileString(failedTestsFile(reportFile)), () => '')

    const { passed, lines } = endedEarly({
      files: running.some(isVitest) ? choice.run : [],
      changed,
      results: resultsIn(report),
      failed: failed.split('\n').filter(test => test !== ''),
      suites: running.filter(command => !isVitest(command)),
      chosen: others.run
    })

    yield* Effect.forEach(lines, line => Console.log(line), { discard: true })

    if (!passed) yield* failThis
  }

  if (Option.isNone(postgres))
    yield* Console.log('Not run: POSTGRES_URL is not set, so the real-Postgres tests skipped.')
}).pipe(Effect.scoped)

if (import.meta.main) runScript(main)
