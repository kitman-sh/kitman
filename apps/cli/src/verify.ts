import { dockerCheckPostgres } from '@kitman/agent-runtime/check-postgres'
import type { RunnerStatePaths } from '@kitman/agent-runtime/herdr-executor'
import { readLocalChecks, type LocalCheck } from '@kitman/agent-runtime/repository-profile'
import { runLocalChecks } from '@kitman/agent-runtime/verification-executor'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { CliError } from './errors'
import { printJson } from './output'
import { Git } from './repo-binding-setup'

/** Where `kitman verify run` writes what its checks print, as they print it. */
export const CheckOutput = Context.Reference<(text: string) => Effect.Effect<void>>('kitman/cli/CheckOutput', {
  defaultValue: () => text => Effect.sync(() => void process.stdout.write(text))
})

/** The git checkout the working directory is in, and the working directory's path in it. */
const workingCheckout = Effect.gen(function* () {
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

  return { checkout, ...resolved }
}).pipe(Effect.catchTag('RepositoryConfigInvalid', error => Effect.fail(new CliError({ message: error.message }))))

const checkLine = (check: LocalCheck) => {
  const details = [
    ...(check.workingDirectory === undefined ? [] : [`in ${check.workingDirectory}`]),
    ...(check.pipeline === true ? ['the pipeline'] : []),
    ...(check.readsTarget === true ? ['reads its target'] : []),
    ...(check.secrets === undefined || check.secrets.length === 0 ? [] : [`secrets ${check.secrets.join(', ')}`])
  ]

  return [
    check.name,
    check.command,
    ...(details.length === 0 ? [] : [details.join(', ')]),
    `from ${check.source}`
  ].join('  ')
}

const options = (args: readonly string[], allowed: readonly string[]) =>
  Effect.gen(function* () {
    const names: string[] = []
    const flags = new Set<string>()
    let apiUrl: string | undefined

    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index] ?? ''

      if (arg === '--api-url') {
        apiUrl = args[++index]

        if (apiUrl === undefined) return yield* new CliError({ message: '--api-url requires a value' })
      } else if (allowed.includes(arg)) flags.add(arg)
      else if (arg.startsWith('-')) return yield* new CliError({ message: `Unknown option for verify: ${arg}` })
      else names.push(arg)
    }

    return { names, json: flags.has('--json'), sandbox: flags.has('--sandbox'), apiUrl }
  })

/** `kitman verify list [--json]`: each check the working tree resolves, and where it comes from. */
export const verifyListCommand = (args: readonly string[]) =>
  Effect.gen(function* () {
    const { names, json } = yield* options(args, ['--json'])

    if (names.length > 0) return yield* new CliError({ message: 'verify list takes no names' })

    const { checks } = yield* resolvedChecks

    if (json) return yield* printJson({ checks })

    if (checks.length === 0) return yield* Console.log('This repository resolves no checks')

    yield* Effect.forEach(checks, check => Console.log(checkLine(check)), { discard: true })
  })

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`

/**
 * `kitman verify run [names…] [--sandbox] [--json]`: runs the checks the working tree resolves, or the ones named, as a
 * verification runs them, on the host unless `--sandbox` asks for srt. It needs no login: a check's Secrets are the
 * environment variables of the same names.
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
    const given = yield* options(args, ['--json', '--sandbox'])
    const resolved = yield* resolvedChecks
    const unknown = given.names.filter(name => !resolved.checks.some(check => check.name === name))

    if (unknown.length > 0)
      return yield* new CliError({
        message: `This repository gives no check ${unknown.join(', ')}; it gives ${resolved.checks.map(check => check.name).join(', ') || 'none'}`
      })

    const checks =
      given.names.length === 0 ? resolved.checks : resolved.checks.filter(check => given.names.includes(check.name))

    if (checks.length === 0) return yield* new CliError({ message: 'This repository resolves no checks' })

    const secretNames = [...new Set(checks.flatMap(check => check.secrets ?? []))]

    const secrets = Object.fromEntries(
      (yield* Effect.forEach(secretNames, name =>
        Config.option(Config.String(name)).pipe(
          Effect.map(value => (Option.isSome(value) ? [[name, value.value] as const] : [])),
          Effect.orElseSucceed(() => [])
        )
      )).flat()
    )

    const git = yield* Git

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
      postgres: dockerCheckPostgres('kitman-verify-run', SecureRandom.uuidV4Unsafe()),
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
      source: checks.find(check => check.name === evidence.name)?.source
    }))

    const failed = results.filter(result => result.status === 'failed')

    if (given.json) {
      if (failed.length === 0) return yield* printJson({ checks: results })
    } else
      yield* Effect.forEach(
        results,
        result =>
          Effect.gen(function* () {
            const exit = result.exitCode === undefined ? '' : `exit ${result.exitCode}, `

            yield* Console.log(
              result.status === 'passed'
                ? `passed ${result.name} (${seconds(result.durationMs)})`
                : `failed ${result.name} (${exit}${seconds(result.durationMs)})`
            )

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
        details: { checks: results }
      })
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
