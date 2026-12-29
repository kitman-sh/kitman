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
import { affectsEveryTest, chooseTests, distances, importsIn, isCode, isTest, type Choice } from './test-distance'
import { threadBudget } from './thread-budget'

type Suite = {
  /** One command of `test:suites`, or of the `test:rest` it runs. */
  readonly run: string
  /** Files its tests use without importing them: a change to one runs the suite whole. */
  readonly reads: readonly string[]
  /** Not a test runner's command, so it runs whole or not at all. */
  readonly whole?: true
  /** Script test file run via `bun-test.sh`, batched into a single `bun test` invocation. */
  readonly scriptTest?: string
}

const vitestSuite = 'bun run test:vitest'

const isVitest = (command: string) => command.startsWith(vitestSuite)

export const suites: readonly Suite[] = [
  { run: vitestSuite, reads: [] },
  {
    run: 'bun apps/api/scripts/generate-code-mode-contracts.ts --check',
    reads: ['apps/api/**', 'packages/**'],
    whole: true
  },
  {
    run: 'bun packages/agent-runtime/scripts/generate-kitman-skill.ts --check',
    reads: ['packages/agent-runtime/**'],
    whole: true
  },
  {
    run: 'bun run --filter @kitman-sh/software-engineering test',
    reads: ['kits/software-engineering/**/*.md', 'kits/software-engineering/kitman.config.ts']
  },
  { run: 'bun run --filter @kitman/npm-release test', reads: ['packages/npm-release/**', 'kits/*/kitman.config.ts'] },
  {
    run: 'bun run --filter @kitman/loop-docs test',
    reads: [
      'docs/loops/**',
      'apps/web/content/docs/**',
      'kits/**',
      'packages/loop-docs/**',
      'packages/sdk/README.md',
      'packages/sdk/src/loop/**'
    ]
  },
  { run: 'bun run --filter @kitman/api test:bun', reads: [] },
  {
    run: 'bun run test:lint-code',
    reads: ['scripts/lint-*.ts', 'scripts/*thread*.ts', '.oxlintrc.json'],
    scriptTest: './scripts/lint-code.test.ts'
  },
  { run: 'bun run test:token-report', reads: [], scriptTest: './scripts/token-report.test.ts' },
  { run: 'bun run test:test-affected', reads: [], scriptTest: './scripts/test-affected.test.ts' },
  {
    run: 'bun run test:test-rest',
    reads: ['scripts/test-rest.ts', 'scripts/thread-budget.ts'],
    scriptTest: './scripts/test-rest.test.ts'
  },
  { run: 'bun run test:guard-tsc', reads: [], scriptTest: './scripts/guard-tsc.test.ts' },
  { run: 'bun run test:kitman-deploy', reads: ['.kitman/deploy'], scriptTest: './scripts/kitman-deploy.test.ts' },
  {
    run: 'bun run test:platform-images',
    reads: [
      'scripts/platform-images.sh',
      'scripts/platform-release.ts',
      'packages/core/src/{platform-release,runner-trust}.ts'
    ],
    scriptTest: './scripts/platform-images.test.ts'
  },
  {
    run: 'bun run test:images-workflow',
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
    reads: [],
    scriptTest: './scripts/repository-config-evaluator.test.ts'
  },
  { run: 'bun run test:benchmark-runner', reads: [], scriptTest: './scripts/benchmark-runner.test.ts' },
  {
    run: 'bun run test:benchmark-environments',
    reads: ['docker/environment/kitman-checks.Dockerfile', 'apps/*/Dockerfile', '.github/actions/platform/action.yml'],
    scriptTest: './scripts/benchmark-environments.test.ts'
  },
  {
    run: 'bun run test:test-environments',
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
    reads: [],
    scriptTest: './scripts/measure-large-repository.test.ts'
  },
  {
    run: 'bun run test:project-type-hosts',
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

/** The commands that run `vitestFiles` and the other suites' tests that `changed` affects. */
export const affectedCommands = (
  base: string,
  changed: readonly string[],
  vitestFiles: readonly string[]
): readonly string[] => {
  if (changed.length === 0 || isDocOnlyChange(changed)) return []

  const everySuite = anyMatches(changed, everySuiteReads)
  const commands: string[] = []
  const wholeScriptTests: string[] = []
  const changedScriptTests: string[] = []

  for (const { run, reads, whole, scriptTest } of suites) {
    const matchesReads = everySuite || anyMatches(changed, reads)

    if (scriptTest !== undefined) {
      if (matchesReads) wholeScriptTests.push(scriptTest)
      else changedScriptTests.push(scriptTest)

      continue
    }

    if (run === vitestSuite) {
      if (vitestFiles.length > 0) commands.push(`${run} --passWithNoTests ${vitestFiles.join(' ')}`)
    } else if (matchesReads) commands.push(run)
    else if (whole !== true) commands.push(`${run} --changed=${base}`)
  }

  if (wholeScriptTests.length > 0) commands.push(`${bunTestPrefix}${wholeScriptTests.join(' ')}`)

  if (changedScriptTests.length > 0) commands.push(`${bunTestPrefix}--changed=${base} ${changedScriptTests.join(' ')}`)

  return commands
}

const git = (cwd: string, ...args: readonly string[]) => runCommand('git', ['-C', cwd, ...args])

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
const exitAs = (command: string, args: readonly string[], env: Readonly<Record<string, string>> = {}) =>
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

/** Says which of Vitest's tests a change runs, and which it leaves to CI. */
export const choiceLines = (changed: readonly string[], choice: Choice) => {
  const isChanged = new Set(changed)
  const own = choice.run.filter(file => isChanged.has(file)).length

  return [
    `Of Vitest's test files, ${choice.run.length + choice.left.length} may be affected by the ${changed.length} changed files. Running ${choice.run.length}: ${own} changed, and the ${choice.run.length - own} nearest by imports.`,
    ...(affectsEveryTest(changed)
      ? ['A change to the dependencies or the test setup can affect any test, so this is a choice among all of them.']
      : []),
    ...(choice.left.length === 0
      ? []
      : [
          `Left out to end within two minutes: ${choice.left.length}, which CI runs before the merge. The nearest: ${choice.left.slice(0, 5).join(', ')}`
        ]),
    ...(choice.changedSeconds > choice.budget
      ? [
          `The changed test files alone take ${Math.round(choice.changedSeconds)} s of one worker, more than two minutes hold. They run whatever that takes, up to the limit.`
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
 * What to say of a run its time limit ended, and whether it still passes. A test file the change only affects may be left
 * to CI, like those the run did not choose. A changed one must have run.
 */
export const endedEarly = (options: {
  readonly files: readonly string[]
  readonly changed: readonly string[]
  readonly results: readonly FileResult[]
  /** The other suites' commands that had not ended, whose results are lost. */
  readonly suites: readonly string[]
}) => {
  const finished = new Set(options.results.map(({ file }) => file))
  const unfinished = options.files.filter(file => !finished.has(file))
  const changed = unfinished.filter(file => options.changed.includes(file))
  const slowest = options.results.toSorted((one, other) => other.seconds - one.seconds).slice(0, 5)

  return {
    passed:
      changed.length === 0 &&
      options.suites.length === 0 &&
      (options.files.length === 0 || options.results.length > 0) &&
      options.results.every(({ passed }) => passed),
    lines: [
      `Stopped after ${Duration.toSeconds(timeLimit)} s, within the two minutes a check may take. The results so far count.`,
      ...(slowest.length === 0
        ? []
        : [`Slowest: ${slowest.map(({ file, seconds }) => `${file} (${Math.round(seconds)} s)`).join(', ')}`]),
      ...(unfinished.length === 0
        ? []
        : [`Not finished, so left to CI, which runs every test before the merge: ${unfinished.join(', ')}`]),
      ...(options.files.length > 0 && options.results.length === 0
        ? ['This fails, because no test file finished.']
        : []),
      ...(changed.length === 0
        ? []
        : [`This fails, because these changed tests did not finish: ${changed.join(', ')}`]),
      ...(options.suites.length === 0 ? [] : [`This fails, because these did not finish: ${options.suites.join(', ')}`])
    ]
  }
}

/** The files at `root`, uncommitted ones too, with what each code file says. */
const repositoryAt = Effect.fnUntraced(function* (root: string) {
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
  options: { readonly limit: Duration.Duration; readonly runFiles: string; readonly budget: number | undefined }
) {
  const running = new Set(commands)

  // Vitest starts beside the others, but on one processor after them: it can end early and still count.
  const inOrder =
    options.budget === 1 ? commands.toSorted((one, other) => Number(isVitest(one)) - Number(isVitest(other))) : commands

  yield* Effect.forEach(
    inOrder,
    command => {
      const [executable = '', ...args] = commandArgv(command, Option.some(options.runFiles), options.budget)

      return Effect.tap(exitAs(executable, args, { KITMAN_RUN_FILES_DIR: options.runFiles }), () =>
        Effect.sync(() => running.delete(command))
      )
    },
    { concurrency: options.budget ?? 'unbounded', discard: true }
  ).pipe(Effect.timeoutOption(options.limit))

  return inOrder.filter(command => running.has(command))
})

const realVmTestFiles = new Bun.Glob(`apps/cli/${realVmTests}`)

/** The Vitest test files among `files`; the workspaces left out have a suite of their own. */
export const vitestFilesOf = (files: readonly string[]) =>
  files.filter(
    file =>
      isTest(file) &&
      (/^(?:apps|packages)\//u.test(file) || file.startsWith('scripts/vitest-')) &&
      !/^packages\/(?:npm-release|loop-docs)\//u.test(file) &&
      !realVmTestFiles.match(file)
  )

/** The Vitest test files at `root` that `workers` run in time for a change to `changed`. */
export const choiceAt = Effect.fnUntraced(function* (root: string, changed: readonly string[], workers: number) {
  const { files, texts } = yield* repositoryAt(root)

  return chooseTests({
    tests: vitestFilesOf(files),
    distanceOf: distances(files, importsIn(root, files, texts), changed),
    changed,
    workers
  })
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
  const choice = yield* choiceAt(root, changed, threadBudget(Option.getOrUndefined(vitestMaxWorkers)) ?? defaultWorkers)

  yield* Effect.forEach(choiceLines(changed, choice), line => Console.log(line), { discard: true })

  const commands = affectedCommands(base.value, changed, choice.run)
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
    budget
  })

  if (running.length > 0) {
    const report = yield* Effect.orElseSucceed(fs.readFileString(`${runFiles}/vitest-junit.xml`), () => '')

    const { passed, lines } = endedEarly({
      files: running.some(isVitest) ? choice.run : [],
      changed,
      results: resultsIn(report),
      suites: running.filter(command => !isVitest(command))
    })

    yield* Effect.forEach(lines, line => Console.log(line), { discard: true })

    if (!passed) yield* failThis
  }

  if (Option.isNone(postgres))
    yield* Console.log('Not run: POSTGRES_URL is not set, so the real-Postgres tests skipped.')
}).pipe(Effect.scoped)

if (import.meta.main) runScript(main)
