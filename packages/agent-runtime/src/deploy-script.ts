import { redactedOutputTail, type DeployOutcome, type DeployWork, type VerificationWorkUnit } from '@kitman/core'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { runCommand, runProcess, shellOutputTailChars } from './command'
import type { runCheckouts } from './agent-step-executor'
import { isConventions, readRepositoryProfile, repositoryCommand } from './repository-profile'

const deployScript = '.kitman/deploy'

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

const executableAt = (checkout: string, revision: string) =>
  Effect.map(runCommand('git', ['-C', checkout, 'ls-tree', '--end-of-options', revision, '--', deployScript]), listed =>
    listed.startsWith('100755 ')
  )

const tagCommit = (checkout: string, tagRef: string) =>
  Effect.exit(
    runCommand('git', ['-C', checkout, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${tagRef}^{commit}`])
  )

const headOf = (checkout: string) =>
  Effect.map(
    Effect.all([
      runCommand('git', ['-C', checkout, 'rev-parse', 'HEAD']),
      runCommand('git', ['-C', checkout, 'rev-parse', 'HEAD^{tree}'])
    ]),
    ([revision, tree]) => ({ revision: revision.trim(), tree: tree.trim(), checks: [] })
  )

/** The detail of the script's `kitman-deploy: <status> <detail>` line, or how it ended and its output's end. */
export const deployDetail = (output: string, exitCode: number | undefined, ran = deployScript) => {
  const last = output.trimEnd().split('\n').at(-1)?.trim() ?? ''
  const report = reportedStatus.test(last) ? last : reportLine(output) || last
  const reported = /^kitman-deploy: \S+ (.+)$/u.exec(report)?.[1]?.trim()

  if (reported !== undefined && reported !== '') return redactedOutputTail(reported, detailLimit)

  const ended = exitCode === undefined ? `${ran} did not exit in time` : `${ran} exited with exit code ${exitCode}`

  return `${ended}: ${redactedOutputTail(output, detailLimit - ended.length - 2)}`
}

/**
 * Runs the base branch's Repository Profile's `deploy` command with the tag and previous tag as its arguments, or
 * without one `.kitman/deploy <tag> [previousTag]`, with the Runner's own environment and `env`: from the base branch
 * head when it has an executable one, so a rerun of an older tag gets the script's later fixes, else from the tag's
 * own. A conventional `deploy` task runs only when neither has such a script. A Runner that may not run it
 * (`mayRun` false) answers none for a repository without one, and hands the deploy back when it finds one.
 */
export const deployTag = (
  work: VerificationWorkUnit,
  deploy: DeployWork,
  checkouts: ReturnType<typeof runCheckouts>,
  mayRun: boolean,
  env: Readonly<Record<string, string>>,
  timeout: Duration.Input = deployTimeout
) =>
  Effect.gen(function* () {
    const checkout = yield* checkouts.checkout(
      { runId: work.runId, id: work.id, baseRevision: work.revision },
      work.repoBinding
    )

    const path = yield* Path.Path
    const tags = [deploy.tag, ...(deploy.previousTag === undefined ? [] : [deploy.previousTag])]

    const tagRef = `refs/tags/${deploy.tag}`
    const scriptAtHead = yield* executableAt(checkout, 'HEAD')

    // A fetch follows only tags on the branches it fetches.
    const fetchTag = Effect.gen(function* () {
      if (Exit.isSuccess(yield* tagCommit(checkout, tagRef))) return true

      yield* Effect.ignore(
        runCommand('git', ['-C', checkout, 'fetch', '--quiet', 'origin', `+${tagRef}:${tagRef}`], {
          env: yield* checkouts.transferEnv(work.repoBinding, 'fetch'),
          timeout: '5 minutes'
        })
      )

      return Exit.isSuccess(yield* tagCommit(checkout, tagRef))
    })

    // An executable `.kitman/deploy` at the base branch head or the tag keeps deploying until the cutover, ahead of a
    // conventional `deploy` task.
    const scriptDeploys = Effect.gen(function* () {
      return scriptAtHead || ((yield* fetchTag) && (yield* executableAt(checkout, tagRef)))
    })

    const fromProfile = yield* readRepositoryProfile(checkout, work.repoBinding.pathPrefix).pipe(
      Effect.flatMap(read =>
        Effect.flatMap(
          Option.isSome(read) && isConventions(read.value) ? scriptDeploys : Effect.succeed(false),
          deploysByScript => (deploysByScript ? Effect.undefined : repositoryCommand(read, 'deploy', undefined))
        )
      ),
      Effect.map(command => ({ command })),
      Effect.catchTag('RepositoryConfigInvalid', error => Effect.succeed({ failed: error.message }))
    )

    if ('failed' in fromProfile) return { failed: fromProfile.failed } as const

    if (fromProfile.command !== undefined) {
      if (!mayRun) return { ranAt: yield* headOf(checkout), found: true } as const

      return yield* runDeploy(
        ['sh', '-c', `${fromProfile.command.command} "$@"`, 'sh', ...tags],
        path.join(checkout, fromProfile.command.workingDirectory ?? '.'),
        checkout,
        env,
        timeout,
        'The deploy command'
      )
    }

    if (!scriptAtHead) {
      if (!(yield* fetchTag))
        return { failed: `The tag ${deploy.tag} is not in ${work.repoBinding.id}'s clone` } as const

      if (!(yield* executableAt(checkout, tagRef))) {
        const none: DeployOutcome = {
          status: 'none',
          detail: `Neither ${work.revision} nor ${deploy.tag} has an executable ${deployScript}`
        }

        return { ranAt: yield* headOf(checkout), deployed: none } as const
      }

      yield* runCommand('git', ['-C', checkout, 'checkout', '--quiet', '--detach', tagRef])
    }

    if (!mayRun) return { ranAt: yield* headOf(checkout), found: true } as const

    return yield* runDeploy([`${checkout}/${deployScript}`, ...tags], checkout, checkout, env, timeout, deployScript)
  })

/** Runs a deploy's `argv` in `cwd`, and reads what it came to from its exit code and its report line. */
const runDeploy = (
  argv: readonly [string, ...string[]],
  cwd: string,
  checkout: string,
  env: Readonly<Record<string, string>>,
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

    const output = result.exitCode === undefined ? printed : result.output

    const deployed: DeployOutcome = {
      status: statusOfExit(result.exitCode, output),
      ...(result.exitCode === undefined ? undefined : { exitCode: result.exitCode }),
      detail: deployDetail(output, result.exitCode, ran)
    }

    return { ranAt: yield* headOf(checkout), deployed } as const
  })
