import { changedFilesWithGit, selectChangedChecks } from '@kitman/agent-runtime/changed-checks'
import { dockerCheckPostgres, verifyRunOwner } from '@kitman/agent-runtime/check-postgres'
import type { RunnerStatePaths } from '@kitman/agent-runtime/herdr-executor'
import {
  defaultVerifyWaitTimeoutMs,
  localCheckStatus,
  maxListedSkippedTests,
  localVerificationQueueClient,
  verifyQueueProxiedVariable,
  verifyQueueSocketVariable,
  verifyQueueTokenVariable,
  verifyQueueUrlVariable,
  type LocalVerificationJobSnapshot
} from '@kitman/agent-runtime/local-verification-queue'
import { readLocalChecks, type LocalCheck } from '@kitman/agent-runtime/repository-profile'
import { stepAttemptVariable } from '@kitman/agent-runtime/step-processes'
import { runLocalChecks } from '@kitman/agent-runtime/verification-executor'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Logger from 'effect/Logger'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { CliError } from './errors'
import { printJson } from './output'
import { Git } from './repo-binding-setup'

/** Where `kitman verify run` writes what its checks print, as they print it. */
export const CheckOutput = Context.Reference<(text: string) => Effect.Effect<void>>('kitman/cli/CheckOutput', {
  defaultValue: () => text => Effect.sync(() => void process.stdout.write(text))
})

const waitPollChunkMs = 2_000

/** The git checkout the working directory is in, and the working directory's path in it. */
export const workingCheckout = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const git = yield* Git

  const toplevel = yield* git(['rev-parse', '--show-toplevel']).pipe(
    Effect.flatMap(found => fs.realPath(found)),
    Effect.mapError(() => new CliError({ message: 'Run this inside a git checkout' }))
  )

  const here = yield* fs.realPath('.').pipe(Effect.orElseSucceed(() => path.resolve('.')))

  return { checkout: toplevel, prefix: path.relative(toplevel, here) }
})

const resolvedChecks = Effect.gen(function* () {
  const { checkout, prefix } = yield* workingCheckout
  const resolved = yield* readLocalChecks(checkout, prefix)

  return { checkout, prefix, ...resolved }
}).pipe(Effect.catchTag('RepositoryConfigInvalid', error => Effect.fail(new CliError({ message: error.message }))))

const checkLine = (check: LocalCheck) => {
  const details = [
    ...(check.changedCommand === undefined ? [] : [`changed: ${check.changedCommand}`]),
    ...(check.paths === undefined || check.paths.length === 0 ? [] : [`paths: ${check.paths.join(', ')}`]),
    ...(check.workingDirectory === undefined ? [] : [`in ${check.workingDirectory}`]),
    ...(check.pipeline === true ? ['the pipeline'] : []),
    ...(check.readsTarget === true ? ['reads its target'] : []),
    ...(check.tier === undefined ? [] : [`${check.tier} tier`]),
    ...(check.affected === undefined ? [] : [`affected: ${check.affected}`]),
    ...(check.secrets === undefined || check.secrets.length === 0 ? [] : [`secrets ${check.secrets.join(', ')}`])
  ]

  return [
    check.name,
    check.command,
    ...(details.length === 0 ? [] : [details.join(', ')]),
    `from ${check.source}`
  ].join('  ')
}

const parsePositiveSeconds = (raw: string | undefined, flag: string) =>
  Effect.gen(function* () {
    if (raw === undefined) return yield* new CliError({ message: `${flag} requires a value` })

    const parsed = Number(raw)

    if (!Number.isFinite(parsed) || parsed < 0)
      return yield* new CliError({ message: `${flag} must be a non-negative number of seconds` })

    return Math.round(parsed * 1000)
  })

const options = (args: readonly string[], allowed: readonly string[]) =>
  Effect.gen(function* () {
    const names: string[] = []
    const flags = new Set<string>()
    let apiUrl: string | undefined
    let waitTimeoutMs: number | undefined

    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index] ?? ''

      if (arg === '--api-url') {
        apiUrl = args[++index]

        if (apiUrl === undefined) return yield* new CliError({ message: '--api-url requires a value' })
      } else if ((arg === '--wait-timeout' || arg === '--timeout') && allowed.includes(arg)) {
        waitTimeoutMs = yield* parsePositiveSeconds(args[++index], arg)
      } else if (allowed.includes(arg)) flags.add(arg)
      else if (arg.startsWith('-')) return yield* new CliError({ message: `Unknown option for verify: ${arg}` })
      else names.push(arg)
    }

    return {
      names,
      json: flags.has('--json'),
      sandbox: flags.has('--sandbox'),
      changed: flags.has('--changed'),
      async: flags.has('--async') || flags.has('--detach'),
      apiUrl,
      waitTimeoutMs
    }
  })

const readEnv = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(value => (Option.isSome(value) && value.value.trim() !== '' ? value.value.trim() : undefined)),
    Effect.orElseSucceed(() => undefined)
  )

/** The Secrets `names` that environment variables of the same names give; one no variable gives is left out. */
export const environmentSecrets = (names: readonly string[]) =>
  Effect.map(
    Effect.forEach([...new Set(names)], name =>
      Config.option(Config.String(name)).pipe(
        Effect.map(value => (Option.isSome(value) ? [[name, value.value] as const] : [])),
        Effect.orElseSucceed(() => [])
      )
    ),
    given => Object.fromEntries(given.flat())
  )

const runnerQueueConfig = Effect.gen(function* () {
  const url = yield* readEnv(verifyQueueUrlVariable)
  const token = yield* readEnv(verifyQueueTokenVariable)
  const socket = yield* readEnv(verifyQueueSocketVariable)
  const proxied = (yield* readEnv(verifyQueueProxiedVariable)) === '1'
  const proxy = proxied ? ((yield* readEnv('HTTP_PROXY')) ?? (yield* readEnv('http_proxy'))) : undefined

  if (url === undefined || token === undefined) return undefined

  if (proxied && proxy === undefined)
    return yield* new CliError({
      message: `${verifyQueueProxiedVariable} is set, but no HTTP_PROXY reaches the Runner's verification queue`
    })

  return {
    url,
    token,
    transport: {
      ...(socket === undefined ? undefined : { socket }),
      ...(proxy === undefined ? undefined : { proxy })
    }
  }
})

/** Inside a Runner Step the checks run only through the Runner's queue, never in the agent's own shell. */
const refuseOutsideRunnerQueue = Effect.gen(function* () {
  if ((yield* readEnv(stepAttemptVariable)) === undefined) return

  return yield* new CliError({
    message:
      'This Step was given no Runner verification queue, so its checks cannot run here. Rely on the Kitman verify Step, which runs them for this change.'
  })
})

const defaultWaitTimeout = Effect.gen(function* () {
  const envSeconds = yield* readEnv('KITMAN_VERIFY_WAIT_TIMEOUT_SECONDS')

  if (envSeconds === undefined) return defaultVerifyWaitTimeoutMs
  const parsed = Number(envSeconds)

  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 1000) : defaultVerifyWaitTimeoutMs
})

/**
 * `kitman verify list [--json]`: each check the working tree resolves, and where it comes from. The JSON of a repository
 * without a `kitman.config.ts` also has its conventional commands.
 */
export const verifyListCommand = (args: readonly string[]) =>
  Effect.gen(function* () {
    const { names, json } = yield* options(args, ['--json'])

    if (names.length > 0) return yield* new CliError({ message: 'verify list takes no names' })

    const { checks, conventionalCommands } = yield* resolvedChecks

    if (json)
      return yield* printJson({
        checks,
        ...(conventionalCommands === undefined ? undefined : { conventionalCommands })
      })

    if (checks.length === 0) return yield* Console.log('This repository resolves no checks')

    yield* Effect.forEach(checks, check => Console.log(checkLine(check)), { discard: true })
  })

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`

const isTerminalJob = (status: LocalVerificationJobSnapshot['status']) =>
  status === 'passed' || status === 'failed' || status === 'canceled'

const resumeHandleMessage = (snapshot: LocalVerificationJobSnapshot) => {
  const queueDetails = [
    ...(snapshot.queuePosition === undefined ? [] : [`queue position ${snapshot.queuePosition}`]),
    ...(snapshot.pausedReason === undefined ? [] : [`paused: ${snapshot.pausedReason}`])
  ]

  const position = queueDetails.length === 0 ? '' : ` (${queueDetails.join('; ')})`
  const current = snapshot.currentCheck === undefined ? '' : ` (running ${snapshot.currentCheck})`

  return [
    `Verification job ${snapshot.jobId} is ${snapshot.status}${position}${current} and continues running in the Runner.`,
    `Resume with: kitman verify wait ${snapshot.jobId}`,
    `Check status: kitman verify status ${snapshot.jobId}`
  ].join('\n')
}

const checkResultLine = (result: {
  readonly name: string
  readonly status: 'passed' | 'failed' | 'skipped'
  readonly exitCode?: number | undefined
  readonly durationMs: number
  readonly skippedTestCount: number
}) => {
  const took = seconds(result.durationMs)
  const skippedTests = `${result.skippedTestCount} ${result.skippedTestCount === 1 ? 'test' : 'tests'} skipped`

  if (result.status === 'skipped') return `skipped ${result.name} (all ${skippedTests}, ${took})`

  const skipped = result.skippedTestCount === 0 ? '' : `, ${skippedTests}`

  if (result.status === 'passed') return `passed ${result.name} (${took}${skipped})`

  return `failed ${result.name} (${result.exitCode === undefined ? '' : `exit ${result.exitCode}, `}${took}${skipped})`
}

const printSkippedTests = (result: { readonly skippedTestCount: number; readonly skippedTests: readonly string[] }) =>
  Effect.gen(function* () {
    yield* Effect.forEach(
      result.skippedTests.slice(0, maxListedSkippedTests),
      test => Console.log(`  skipped test ${test}`),
      { discard: true }
    )

    if (result.skippedTestCount > maxListedSkippedTests)
      yield* Console.log(`  and ${result.skippedTestCount - maxListedSkippedTests} more`)
  })

/** Says which checks `--changed` left out, and why. */
const printLeftOut = (skipped: readonly string[], gates: readonly string[]) =>
  Effect.forEach(
    skipped,
    name =>
      Console.log(
        gates.includes(name)
          ? `skipped ${name} (a gate check, which --changed leaves out; \`kitman verify run ${name}\` runs it)`
          : `skipped ${name} (no matching changed files)`
      ),
    { discard: true }
  )

const noneRan = (gates: readonly string[]) =>
  gates.length === 0
    ? 'No checks affected by changed files'
    : 'No checks ran: each is a gate check or has no matching changed files'

/** The checks left out, as `--json` prints them. */
const leftOut = ({
  skipped,
  gates = []
}: {
  readonly skipped: readonly string[]
  readonly gates?: readonly string[] | undefined
}) => ({
  ...(skipped.length === 0 ? undefined : { skipped }),
  ...(gates.length === 0 ? undefined : { gates })
})

const printTerminalJob = (snapshot: LocalVerificationJobSnapshot, json: boolean, streamed: boolean) =>
  Effect.gen(function* () {
    if (snapshot.status === 'canceled')
      return yield* new CliError({
        message: `Verification job ${snapshot.jobId} was canceled`,
        details: { jobId: snapshot.jobId, status: snapshot.status, checks: snapshot.results, skipped: snapshot.skipped }
      })

    if (json) {
      if (snapshot.status === 'passed')
        return yield* printJson({
          jobId: snapshot.jobId,
          status: snapshot.status,
          checks: snapshot.results,
          ...leftOut(snapshot)
        })

      return yield* new CliError({
        message: snapshot.error ?? `Verification job ${snapshot.jobId} failed`,
        details: {
          jobId: snapshot.jobId,
          status: snapshot.status,
          checks: snapshot.results,
          ...leftOut(snapshot)
        }
      })
    }

    yield* printLeftOut(snapshot.skipped, snapshot.gates ?? [])

    if (snapshot.results.length === 0 && snapshot.skipped.length > 0 && snapshot.status === 'passed') {
      yield* Console.log(noneRan(snapshot.gates ?? []))

      return
    }

    yield* Effect.forEach(
      snapshot.results,
      result =>
        Effect.gen(function* () {
          const skipped = { skippedTestCount: result.skippedTestCount ?? 0, skippedTests: result.skippedTests ?? [] }

          yield* Console.log(checkResultLine({ ...result, ...skipped }))
          yield* printSkippedTests({ ...result, ...skipped })

          if (result.status !== 'failed') return

          yield* Effect.forEach(result.failedTests ?? [], test => Console.log(`  failed test ${test}`), {
            discard: true
          })

          if (!streamed && result.outputTail !== '') yield* Console.log(result.outputTail)
        }),
      { discard: true }
    )

    if (snapshot.status === 'failed')
      return yield* new CliError({
        message: snapshot.error ?? `Verification job ${snapshot.jobId} failed`,
        details: { jobId: snapshot.jobId, status: snapshot.status, checks: snapshot.results }
      })
  })

const waitForQueuedJob = (
  client: ReturnType<typeof localVerificationQueueClient>,
  jobId: string,
  timeoutMs: number,
  json: boolean,
  initialOffset = 0
) =>
  Effect.gen(function* () {
    const write = yield* CheckOutput
    const deadline = (yield* Clock.currentTimeMillis) + timeoutMs
    let offset = initialOffset
    let streamed = false
    let latest: LocalVerificationJobSnapshot

    for (;;) {
      const now = yield* Clock.currentTimeMillis
      const remaining = Math.max(0, deadline - now)
      const chunk = Math.min(remaining, waitPollChunkMs)

      latest = yield* client.wait(jobId, { timeoutMs: chunk, offset }).pipe(Effect.mapError(cliErrorOf))
      offset = latest.outputOffset

      if (!json && latest.output !== '') {
        streamed = true
        yield* write(latest.output)
      }

      if (isTerminalJob(latest.status) || remaining <= 0) break
    }

    if (isTerminalJob(latest.status)) return yield* printTerminalJob(latest, json, streamed)

    if (json)
      return yield* printJson({
        ...latest,
        pending: true,
        resumeCommand: `kitman verify wait ${latest.jobId}`,
        statusCommand: `kitman verify status ${latest.jobId}`
      })

    yield* Console.log(resumeHandleMessage(latest))
  })

/**
 * `kitman verify run [names…] [--changed] [--sandbox] [--async] [--wait-timeout <seconds>] [--json]`:
 * runs the checks the working tree resolves, or the ones named. Inside a Runner Step, routes through the Runner's
 * local verification queue (respecting `computeConcurrency`) with non-blocking/resumable execution. Logs go to
 * stderr: stdout holds only the results.
 */
export const verifyRunCommand = <
  E1 extends { readonly message: string },
  R1,
  E2 extends { readonly message: string },
  R2
>(
  args: readonly string[],
  sandbox: {
    readonly apiUrl: (flag: string | undefined) => Effect.Effect<string, E1, R1>
    readonly runner: Effect.Effect<RunnerStatePaths, E2, R2>
  }
) =>
  Effect.gen(function* () {
    const given = yield* options(args, ['--json', '--sandbox', '--changed', '--async', '--detach', '--wait-timeout'])

    const resolved = yield* resolvedChecks
    const unknown = given.names.filter(name => !resolved.checks.some(check => check.name === name))

    if (unknown.length > 0)
      return yield* new CliError({
        message: `This repository gives no check ${unknown.join(', ')}; it gives ${resolved.checks.map(check => check.name).join(', ') || 'none'}`
      })

    const selected =
      given.names.length === 0 ? resolved.checks : resolved.checks.filter(check => given.names.includes(check.name))

    if (selected.length === 0) return yield* new CliError({ message: 'This repository resolves no checks' })

    const secrets = yield* environmentSecrets(selected.flatMap(check => check.secrets ?? []))

    const queue = yield* runnerQueueConfig

    if (queue !== undefined) {
      const client = localVerificationQueueClient(queue.url, queue.token, queue.transport)
      const attemptId = yield* readEnv(stepAttemptVariable)

      const submitted = yield* client
        .submit({
          checkout: resolved.checkout,
          ...(resolved.prefix === '' ? undefined : { pathPrefix: resolved.prefix }),
          ...(given.names.length === 0 ? undefined : { names: given.names }),
          ...(given.changed ? { changed: true } : undefined),
          ...(given.sandbox ? { sandbox: true } : undefined),
          ...(Object.keys(secrets).length === 0 ? undefined : { secrets }),
          ...(attemptId === undefined ? undefined : { attemptId })
        })
        .pipe(Effect.mapError(cliErrorOf))

      if (given.async) {
        if (given.json)
          return yield* printJson({
            ...submitted,
            pending: !isTerminalJob(submitted.status),
            resumeCommand: `kitman verify wait ${submitted.jobId}`,
            statusCommand: `kitman verify status ${submitted.jobId}`
          })

        return yield* Console.log(resumeHandleMessage(submitted))
      }

      const waitTimeoutMs = given.waitTimeoutMs ?? (yield* defaultWaitTimeout)

      return yield* waitForQueuedJob(client, submitted.jobId, waitTimeoutMs, given.json, 0)
    }

    yield* refuseOutsideRunnerQueue

    if (given.async)
      return yield* new CliError({
        message: `--async requires a Runner verification queue (${verifyQueueUrlVariable})`
      })

    const git = yield* Git

    const {
      run: checks,
      skipped,
      gates
    } = given.changed
      ? selectChangedChecks(
          selected,
          yield* changedFilesWithGit((...gitArgs) => git(['-C', resolved.checkout, ...gitArgs])),
          given.names
        )
      : { run: selected, skipped: [], gates: [] }

    const skippedNames = skipped.map(check => check.name)

    if (!given.json) yield* printLeftOut(skippedNames, gates)

    if (checks.length === 0) {
      if (given.json) return yield* printJson({ checks: [], ...leftOut({ skipped: skippedNames, gates }) })

      return yield* Console.log(noneRan(gates))
    }

    const origin = yield* git(['-C', resolved.checkout, 'remote', 'get-url', 'origin']).pipe(
      Effect.orElseSucceed(() => '')
    )

    const verificationSandbox = given.sandbox
      ? {
          backend: 'srt' as const,
          apiUrl: yield* sandbox.apiUrl(given.apiUrl).pipe(Effect.mapError(cliErrorOf)),
          runner: yield* sandbox.runner.pipe(Effect.mapError(cliErrorOf)),
          readable: [
            yield* git(['-C', resolved.checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir']).pipe(
              Effect.mapError(cliErrorOf)
            )
          ]
        }
      : undefined

    const write = yield* CheckOutput
    const printed = new Set<string>()
    let current: string | undefined

    const ran = yield* runLocalChecks({
      checkout: resolved.checkout,
      checks,
      setup: resolved.setup,
      postgresChecks: resolved.postgresChecks,
      network: resolved.network,
      secrets,
      repositoryHost: remoteHost(origin),
      postgres: dockerCheckPostgres(verifyRunOwner, SecureRandom.uuidV4Unsafe()),
      ...(verificationSandbox === undefined ? undefined : { sandbox: verificationSandbox }),
      ...(given.json
        ? undefined
        : {
            onCheck: check =>
              Effect.andThen(
                Effect.sync(() => {
                  current = check.name
                }),
                Console.log(`Running ${check.name}: ${check.command}`)
              ),
            onOutput: text =>
              Effect.andThen(
                Effect.sync(() => {
                  if (current !== undefined) printed.add(current)
                }),
                write(text)
              )
          })
    }).pipe(Effect.mapError(cliErrorOf))

    const results = ran.map(evidence => ({
      ...evidence,
      status: localCheckStatus(evidence),
      source: checks.find(check => check.name === evidence.name)?.source
    }))

    const failed = results.filter(result => result.status === 'failed')

    if (given.json) {
      if (failed.length === 0)
        return yield* printJson({
          checks: results,
          ...leftOut({ skipped: skippedNames, gates })
        })
    } else
      yield* Effect.forEach(
        results,
        result =>
          Effect.gen(function* () {
            const skipped = { skippedTestCount: result.tests.skipped, skippedTests: result.tests.skippedTests }

            yield* Console.log(checkResultLine({ ...result, ...skipped }))
            yield* printSkippedTests({ ...result, ...skipped })

            if (result.status !== 'failed') return

            yield* Effect.forEach(result.tests.failedTests ?? [], test => Console.log(`  failed test ${test}`), {
              discard: true
            })

            if (!printed.has(result.name)) yield* Console.log(result.outputTail)
          }),
        { discard: true }
      )

    if (failed.length > 0)
      return yield* new CliError({
        message: `${failed.length} of ${results.length} checks failed: ${failed.map(result => result.name).join(', ')}`,
        details: { checks: results, ...leftOut({ skipped: skippedNames, gates }) }
      })
  }).pipe(Effect.provideService(Logger.LogToStderr, true))

const requireRunnerQueue = Effect.gen(function* () {
  const queue = yield* runnerQueueConfig

  if (queue === undefined)
    return yield* new CliError({
      message: `No Runner verification queue is configured (${verifyQueueUrlVariable} is not set)`
    })

  return localVerificationQueueClient(queue.url, queue.token, queue.transport)
})

/** `kitman verify status <jobId> [--json]`: checks the state of a Runner-queued verification job. */
export const verifyStatusCommand = (args: readonly string[]) =>
  Effect.gen(function* () {
    const given = yield* options(args, ['--json'])
    const [jobId] = given.names

    if (jobId === undefined || given.names.length !== 1)
      return yield* new CliError({ message: 'verify status requires a single job id' })

    const client = yield* requireRunnerQueue
    const snapshot = yield* client.status(jobId).pipe(Effect.mapError(cliErrorOf))

    if (given.json) return yield* printJson(snapshot)

    if (isTerminalJob(snapshot.status)) return yield* printTerminalJob(snapshot, false, false)

    yield* Console.log(resumeHandleMessage(snapshot))
  })

/** `kitman verify wait <jobId> [--timeout <seconds>] [--json]`: resumes waiting on a Runner-queued verification job. */
export const verifyWaitCommand = (args: readonly string[]) =>
  Effect.gen(function* () {
    const given = yield* options(args, ['--json', '--timeout', '--wait-timeout'])
    const [jobId] = given.names

    if (jobId === undefined || given.names.length !== 1)
      return yield* new CliError({ message: 'verify wait requires a single job id' })

    const client = yield* requireRunnerQueue
    const waitTimeoutMs = given.waitTimeoutMs ?? (yield* defaultWaitTimeout)

    return yield* waitForQueuedJob(client, jobId, waitTimeoutMs, given.json, 0)
  })

/** `kitman verify cancel <jobId> [--json]`: cancels a queued or running Runner verification job. */
export const verifyCancelCommand = (args: readonly string[]) =>
  Effect.gen(function* () {
    const given = yield* options(args, ['--json'])
    const [jobId] = given.names

    if (jobId === undefined || given.names.length !== 1)
      return yield* new CliError({ message: 'verify cancel requires a single job id' })

    const client = yield* requireRunnerQueue
    const snapshot = yield* client.cancel(jobId).pipe(Effect.mapError(cliErrorOf))

    if (given.json) return yield* printJson(snapshot)

    yield* Console.log(`Verification job ${snapshot.jobId} is ${snapshot.status}`)
  })

const cliErrorOf = (error: { readonly message: string }) =>
  error instanceof CliError ? error : new CliError({ message: error.message })

/** The host of a git remote's URL, `https://host/…` or `user@host:…`; none for no remote. */
const remoteHost = (remote: string) => {
  const trimmed = remote.trim()

  if (trimmed === '') return undefined

  try {
    return new URL(trimmed).hostname || undefined
  } catch {
    return trimmed.match(/^(?:[^@/]+@)?([^:/]+):/u)?.[1]
  }
}
