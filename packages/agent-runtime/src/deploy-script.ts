import {
  deployCommandName,
  redactCredentials,
  redactedOutputTail,
  type DeployOutcome,
  type DeployWork,
  type FurtherRepository,
  type ReleasedDeploy,
  type VerificationWorkUnit
} from '@kitman/core'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Path from 'effect/Path'
import { runCommand, runProcess, shellOutputTailChars } from './command'
import type { runCheckouts } from './agent-step-executor'
import { approvedCommand, requireMerged } from './command-repositories'
import { refusedToStart, releasedDeployCommand, type NotStarted } from './released-deploy'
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

/** The deploy command the base branch's Repository Profile gives, read in `checkout`, a checkout of that branch's head. */
const commandInCheckout = (work: VerificationWorkUnit, checkout: string) =>
  Effect.gen(function* () {
    const read = yield* readRepositoryProfile(checkout, work.repoBinding.pathPrefix)

    return {
      line: yield* repositoryCommand(read, deployCommandName),
      listed: profileRepositories(read, deployCommandName),
      approved: undefined
    }
  }).pipe(Effect.catchTag('RepositoryConfigInvalid', error => Effect.succeed<NotStarted>({ failed: error.message })))

/** The deploy command the released tag that supplies the script gives. */
const commandAtRelease = (
  work: VerificationWorkUnit,
  released: ReleasedDeploy,
  checkouts: ReturnType<typeof runCheckouts>
) =>
  releasedDeployCommand(work, released, checkouts).pipe(
    Effect.map(({ line, approved }) => ({ line, listed: approved?.listed ?? [], approved })),
    Effect.catchTag('DeployRefused', refusedToStart)
  )

/**
 * Runs the base branch's Repository Profile's `deploy` command, or for a `released` deploy the one of the tag that
 * supplies its script, with the tag and previous tag as its arguments, with the Runner's own environment and `env`. A
 * Runner that may not run it (`mayRun` false) hands the deploy back when it finds one; a repository without one deploys
 * none. One whose Profile lists further repositories for it runs, unless `released`, the command as the default branch
 * has it, in a clean checkout, and only for a revision and tags merged there. `reach` gives it those the default branch
 * lists; the deploy fails before the script starts when it cannot.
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
    const { released } = deploy
    const revision = released?.script.revision ?? work.revision
    const checkoutWork = { runId: work.runId, id: work.id, baseRevision: revision }

    const checkoutAs = (options?: { readonly seed: false }) =>
      checkouts.checkout(checkoutWork, work.repoBinding, undefined, options)

    const path = yield* Path.Path
    const tags = [deploy.tag, ...(deploy.previousTag === undefined ? [] : [deploy.previousTag])]

    const atRelease = released === undefined ? undefined : yield* commandAtRelease(work, released, checkouts)

    if (atRelease !== undefined && 'failed' in atRelease) return atRelease

    // A warm base holds what unmerged code installed, so a released script starts without one.
    const checkout = yield* checkoutAs(released === undefined ? undefined : { seed: false })
    const found = atRelease ?? (yield* commandInCheckout(work, checkout))

    if ('failed' in found) return found

    if (found.line === undefined) {
      const none: DeployOutcome = {
        status: 'none',
        detail: `${released?.script.tag ?? work.revision} has no deploy command in its kitman.config.ts or conventional tasks`
      }

      return { ranAt: yield* headOf(checkout), deployed: none } as const
    }

    if (!mayRun) return { ranAt: yield* headOf(checkout), found: true } as const

    const { line, listed } = found

    const prepared =
      listed.length === 0
        ? { command: line, reached: unreached }
        : yield* Effect.gen(function* () {
            const approved = found.approved ?? (yield* approvedCommand(work, deployCommandName, listed, checkouts))

            // The checkout above may be seeded from a warm base.
            if (released === undefined) yield* checkoutAs({ seed: false })
            yield* requireMerged(approved, checkout, tags)

            return { command: approved.line, reached: yield* reach(approved.listed) }
          }).pipe(
            Effect.catch(error =>
              Effect.succeed<NotStarted>({ failed: redactCredentials(`deploy did not start: ${error.message}`) })
            )
          )

    if ('failed' in prepared) return prepared

    const { command, reached } = prepared

    return yield* runDeploy(
      ['sh', '-c', `${command.command} "$@"`, 'sh', ...tags],
      path.join(checkout, command.workingDirectory ?? '.'),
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
