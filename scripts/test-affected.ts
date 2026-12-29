// Runs the tests a change affects: those that import, through any workspace, a module changed since the merge base with
// the target, uncommitted changes included. Vitest and `bun test` each follow the imports themselves. It runs every test
// when it cannot tell which are affected, and none when none is.
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runCommand, runScript, ScriptError } from './script'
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

export const suites: readonly Suite[] = [
  { run: 'bun run test:vitest', reads: [] },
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

/** Files that change how every test runs, which no test imports. */
const everyTestReads = ['bun.lock', '**/package.json', 'tsconfig.base.json', 'vitest.config.ts']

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

const bunTestPrefix = 'bun test --timeout=60000 '

/** The commands that run the tests `changed` affects, or `all` when any test may be. */
export const affectedCommands = (base: string, changed: readonly string[]): readonly string[] | 'all' => {
  if (anyMatches(changed, everyTestReads)) return 'all'

  if (changed.length === 0 || isDocOnlyChange(changed)) return []

  const commands: string[] = []
  const wholeScriptTests: string[] = []
  const changedScriptTests: string[] = []

  for (const { run, reads, whole, scriptTest } of suites) {
    const matchesReads = anyMatches(changed, reads)

    if (scriptTest !== undefined) {
      if (matchesReads) wholeScriptTests.push(scriptTest)
      else changedScriptTests.push(scriptTest)

      continue
    }

    if (matchesReads) commands.push(run)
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

/** Runs a command on this terminal and exits as it does. */
const exitAs = (command: string, args: readonly string[]) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const child = yield* spawner.spawn(
      ChildProcess.make(command, [...args], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit', detached: false })
    )

    const exitCode = yield* child.exitCode

    if (exitCode !== 0) yield* Effect.sync(() => (process.exitCode = exitCode))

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

const main = Effect.gen(function* () {
  const root = yield* git('.', 'rev-parse', '--show-toplevel')
  const base = yield* mergeBase(root, yield* Config.option(Config.String('KITMAN_BASE_REVISION')))

  if (Option.isNone(base)) {
    yield* Console.log('No merge base to compare with, so every test runs.')

    return yield* exitAs('bun', ['run', 'test'])
  }

  const changed = yield* changedFiles(root, base.value)
  const commands = affectedCommands(base.value, changed)

  if (commands === 'all') {
    yield* Console.log('A change to the workspaces or their test setup can affect any test, so every test runs.')

    return yield* exitAs('bun', ['run', 'test'])
  }

  if (commands.length === 0)
    return yield* Console.log(
      changed.length === 0
        ? `Nothing changed since ${base.value}, so no test runs.`
        : `Only unreferenced docs changed since ${base.value}, so no test runs.`
    )

  yield* Console.log(`Running the tests ${changed.length} changed files affect since ${base.value}.`)

  const postgres = yield* Config.option(Config.String('POSTGRES_URL'))

  if (Option.isSome(postgres) && needsDbMigrate(changed) && (yield* exitAs('bun', ['run', 'db:migrate'])) !== 0)
    return yield* new ScriptError({ message: 'The test database could not be migrated' })

  const runFiles = yield* Config.option(Config.String('KITMAN_RUN_FILES_DIR'))
  const vitestMaxWorkers = yield* Config.option(Config.String('VITEST_MAX_WORKERS'))
  const goMaxProcs = yield* Config.option(Config.String('GOMAXPROCS'))
  const budget = threadBudget(Option.getOrUndefined(Option.orElse(vitestMaxWorkers, () => goMaxProcs)))

  yield* Effect.forEach(
    commands,
    command => {
      const [executable = '', ...args] = commandArgv(command, runFiles, budget)

      return exitAs(executable, args)
    },
    { concurrency: budget ?? 'unbounded' }
  )

  if (Option.isNone(postgres))
    yield* Console.log('Not run: POSTGRES_URL is not set, so the real-Postgres tests skipped.')
})

if (import.meta.main) runScript(main)
