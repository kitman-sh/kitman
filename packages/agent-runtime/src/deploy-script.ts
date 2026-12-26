import {
  deployCommandName,
  redactCredentials,
  redactedOutputTail,
  type DeployOutcome,
  type DeployWork,
  type FurtherRepository,
  type VerificationWorkUnit
} from '@kitman/core'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Path from 'effect/Path'
import { runCommand, runProcess, shellOutputTailChars } from './command'
import type { runCheckouts } from './agent-step-executor'
import { profileRepositories, readRepositoryProfile, repositoryCommand } from './repository-profile'

const deployCommandRan = 'The deploy command'

/** As long as a deploy may take, backups and rollback included. */
export const deployTimeout: Duration.Input = '3 hours'

const detailLimit = 1200

const reportedStatus = /^kitman-deploy: (deployed|published|failed|rolled_back|rollback_failed|export_failed) /u

/** The script's last `kitman-deploy: <status> <detail>` line, which the other stream's output can follow. */
const reportLine = (output: string) =>
  output
    .split('\n')
    .map(line => line.trim())
    .findLast(line => reportedStatus.test(line)) ?? ''

/**
 * The script's documented exit codes: 0 succeeded, deploying unless it reports it only `published` a release
 * candidate; 1 failed before production changed; 4 deployed when it reports `export_failed`; any other exit, or none,
 * is a failure too.
 */
const statusOfExit = (exitCode: number | undefined, output: string): DeployOutcome['status'] => {
  switch (exitCode) {
    case 0:
      return reportLine(output).startsWith('kitman-deploy: published ') ? 'published' : 'deployed'
    case 2:
      return 'rolled_back'
    case 3:
      return 'rollback_failed'
    case 4:
      return reportLine(output).startsWith('kitman-deploy: export_failed ') ? 'export_failed' : 'failed'
    default:
      return 'failed'
  }
}

/** What a deploy command's further repositories add to its environment, and how their credentials leave its output. */
type Reached = {
  readonly env: Readonly<Record<string, string>>
  readonly redact: (output: string) => string
}

const unreached: Reached = { env: {}, redact: output => output }

const headOf = (checkout: string) =>
  Effect.map(
    Effect.all([
      runCommand('git', ['-C', checkout, 'rev-parse', 'HEAD']),
      runCommand('git', ['-C', checkout, 'rev-parse', 'HEAD^{tree}'])
    ]),
    ([revision, tree]) => ({ revision: revision.trim(), tree: tree.trim(), checks: [] })
  )

/** The detail of the script's `kitman-deploy: <status> <detail>` line, or how it ended and its output's end. */
export const deployDetail = (output: string, exitCode: number | undefined, ran = deployCommandRan) => {
  const last = output.trimEnd().split('\n').at(-1)?.trim() ?? ''
  const report = reportedStatus.test(last) ? last : reportLine(output) || last
  const reported = /^kitman-deploy: \S+ (.+)$/u.exec(report)?.[1]?.trim()

  if (reported !== undefined && reported !== '') return redactedOutputTail(reported, detailLimit)

  const ended = exitCode === undefined ? `${ran} did not exit in time` : `${ran} exited with exit code ${exitCode}`

  return `${ended}: ${redactedOutputTail(output, detailLimit - ended.length - 2)}`
}

/**
 * Runs the base branch's Repository Profile's `deploy` command with the tag and previous tag as its arguments, with the
 * Runner's own environment and `env`. A Runner that may not run it (`mayRun` false) hands the deploy back when it
 * finds one; a repository without one deploys none. `reach` gives the command the further repositories its Profile
 * lists for it; the deploy fails before the script starts when it cannot.
 */
export const deployTag = <E extends { readonly message: string }, R>(
  work: VerificationWorkUnit,
  deploy: DeployWork,
  checkouts: ReturnType<typeof runCheckouts>,
  mayRun: boolean,
  env: Readonly<Record<string, string>>,
  reach: (listed: readonly FurtherRepository[]) => Effect.Effect<Reached, E, R>,
  timeout: Duration.Input = deployTimeout
) =>
  Effect.gen(function* () {
    const checkout = yield* checkouts.checkout(
      { runId: work.runId, id: work.id, baseRevision: work.revision },
      work.repoBinding
    )

    const path = yield* Path.Path
    const tags = [deploy.tag, ...(deploy.previousTag === undefined ? [] : [deploy.previousTag])]

    const fromProfile = yield* readRepositoryProfile(checkout, work.repoBinding.pathPrefix).pipe(
      Effect.flatMap(read =>
        Effect.map(repositoryCommand(read, deployCommandName), command => ({
          command,
          listed: profileRepositories(read, deployCommandName)
        }))
      ),
      Effect.catchTag('RepositoryConfigInvalid', error => Effect.succeed({ failed: error.message }))
    )

    if ('failed' in fromProfile) return { failed: fromProfile.failed } as const

    if (fromProfile.command === undefined) {
      const none: DeployOutcome = {
        status: 'none',
        detail: `${work.revision} has no deploy command in its kitman.config.ts or conventional tasks`
      }

      return { ranAt: yield* headOf(checkout), deployed: none } as const
    }

    if (!mayRun) return { ranAt: yield* headOf(checkout), found: true } as const

    const { listed } = fromProfile

    const reached =
      listed.length === 0
        ? unreached
        : yield* reach(listed).pipe(
            Effect.catch(error =>
              Effect.succeed({ failed: redactCredentials(`deploy did not start: ${error.message}`) })
            )
          )

    if ('failed' in reached) return { failed: reached.failed } as const

    return yield* runDeploy(
      ['sh', '-c', `${fromProfile.command.command} "$@"`, 'sh', ...tags],
      path.join(checkout, fromProfile.command.workingDirectory ?? '.'),
      checkout,
      { env: { ...env, ...reached.env }, redact: reached.redact },
      timeout,
      deployCommandRan
    )
  })

/** Runs a deploy's `argv` in `cwd`, and reads what it came to from its exit code and its report line. */
const runDeploy = (
  argv: readonly [string, ...string[]],
  cwd: string,
  checkout: string,
  { env, redact }: Reached,
  timeout: Duration.Input,
  ran: string
) =>
  Effect.gen(function* () {
    const decoder = new TextDecoder()
    let printed = ''

    const result = yield* runProcess(argv, {
      cwd,
      env: { ...env, GIT_TERMINAL_PROMPT: '0' },
      timeout,
      onOutput: chunk =>
        Effect.sync(() => {
          printed = (printed + decoder.decode(chunk, { stream: true })).slice(-shellOutputTailChars)
        })
    })

    const output = redact(result.exitCode === undefined ? printed : result.output)

    const deployed: DeployOutcome = {
      status: statusOfExit(result.exitCode, output),
      ...(result.exitCode === undefined ? undefined : { exitCode: result.exitCode }),
      detail: deployDetail(output, result.exitCode, ran)
    }

    return { ranAt: yield* headOf(checkout), deployed } as const
  })
