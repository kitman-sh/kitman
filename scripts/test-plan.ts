import { bunTestWorkspaces } from './test-workspaces'
import { threadBudget } from './thread-budget'

// The Runner's thread and resource budgets set these; uncapped, one worker per core starves the test Postgres.
const workerCapVariables = ['TEST_MAX_WORKERS', 'VITEST_MAX_WORKERS', 'GOMAXPROCS'] as const

const defaultWorkers = 8

type Environment = Readonly<Partial<Record<string, string>>>

export const workerCap = (env: Environment) =>
  threadBudget(workerCapVariables.map(name => env[name]).find(value => value !== undefined && value !== '')) ??
  defaultWorkers

const readsFileList = (args: readonly string[]) =>
  args.some(arg => arg === '--files-from' || arg.startsWith('--files-from='))

const namesPaths = (args: readonly string[]) => args.some(arg => !arg.startsWith('-'))

const noEnvFile = '--no-env-file'

const holdsNoEnvFile = (bunOptions: string | undefined) => bunOptions?.split(/\s+/).includes(noEnvFile) ?? false

/** The files Bun loads from its working directory at startup unless told --no-env-file. */
export const envFilesBunReads = [
  '.env',
  '.env.local',
  ...['development', 'production', 'test'].flatMap(mode => [`.env.${mode}`, `.env.${mode}.local`])
]

const choosesEnvFile = (execArgv: readonly string[]) =>
  execArgv.some(arg => arg === '--env-file' || arg.startsWith('--env-file='))

/**
 * Whether this Bun loaded no .env at startup. execArgv carries the command line's and the shell's BUN_OPTIONS flags,
 * never a value a .env set, so it is trusted where process.env is not.
 */
export const startedWithoutEnvFile = (execArgv: readonly string[], presentEnvFiles: readonly string[]) =>
  !choosesEnvFile(execArgv) && (execArgv.includes(noEnvFile) || presentEnvFiles.length === 0)

// A .env's POSTGRES_URL is a dev database, not the disposable one the tests may drop tables in.
const withoutEnvFile = (bunOptions: string | undefined) =>
  holdsNoEnvFile(bunOptions) ? bunOptions : [bunOptions, noEnvFile].filter(Boolean).join(' ')

const defaultPaths = (root: string, cwd: string) =>
  cwd === root ? bunTestWorkspaces.map(dir => `${root}/${dir}`) : [cwd]

/** bun test's arguments and environment for the harness's own: paths, `--files-from=<file>` or `--flag=value`s. */
export const bunTestPlan = (args: readonly string[], env: Environment, root: string, cwd = root) => {
  // bun test would run the default paths' tests as well as the listed or named ones.
  const paths = readsFileList(args) || namesPaths(args) ? [] : defaultPaths(root, cwd)
  const runFiles = env.KITMAN_RUN_FILES_DIR

  const junit =
    runFiles === undefined || runFiles === ''
      ? []
      : ['--reporter=junit', `--reporter-outfile=${runFiles}/bun-test-junit.xml`]

  return {
    args: [
      'test',
      `--parallel=${workerCap(env)}`,
      '--isolate=modules',
      '--timeout=60000',
      `--preload=${root}/scripts/test-preload.ts`,
      ...junit,
      ...args,
      ...paths
    ],
    env: { BUN_OPTIONS: withoutEnvFile(env.BUN_OPTIONS) }
  }
}
