import * as BunServices from '@effect/platform-bun/BunServices'
import { applyRunnerPriority } from '@kitman/agent-runtime'
import { CommandFailed } from '@kitman/agent-runtime/command'
import {
  HerdrCore,
  type HerdrCoreIncompatible,
  type HerdrCoreMissing,
  type HerdrCoreValue
} from '@kitman/agent-runtime/herdr-core-connection'
import { makeFakeHerdrCore } from '@kitman/agent-runtime/herdr-core-connection.test-support'
import { digestSha256 } from '@kitman/core/crypto'
import { decodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Config from 'effect/Config'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as PlatformError from 'effect/PlatformError'
import type * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import * as TestConsole from 'effect/testing/TestConsole'
import {
  RunnerDiskSpaceMeter,
  RunnerHostPressureReader,
  RunnerDockerBuildProbe,
  RunnerDockerDaemon,
  RunnerKvmDevice,
  RunnerMachine,
  RunnerSupervision,
  type RunnerMachineValue,
  RunnerStepContainers
} from './commands'
import { OpenHerdrCore, UpdateHerdrCore } from './runner-startup'
import { RunnerWork } from './runner-work'

export type CliTestServices = BunServices.BunServices | Scope.Scope

/**
 * Runs a CLI test in a fresh temp directory that is both HOME and XDG_CONFIG_HOME. `env` is the whole
 * environment, console output is captured by TestConsole, herdr-core is an in-memory fake that never updates, the
 * machine is `plainMachine` and has a KVM device, no Docker is asked, and no disk is measured.
 */
export function cliTest<A, E>(
  body: (root: string) => Effect.Effect<A, E, CliTestServices>,
  env: Readonly<Record<string, string>> = {}
) {
  return Effect.gen(function* () {
    const root = yield* tempDir
    const core = makeFakeHerdrCore()

    return yield* body(root).pipe(
      Effect.provideService(OpenHerdrCore, () => Effect.provide(Effect.service(HerdrCore), core.layer)),
      Effect.provideService(UpdateHerdrCore, () => Effect.undefined),
      Effect.provideService(RunnerMachine, Effect.succeed(plainMachine)),
      Effect.provideService(RunnerSupervision, 'none'),
      Effect.provideService(RunnerDockerDaemon, { kind: 'none' }),
      Effect.provideService(RunnerWork, { running: () => Effect.succeed(0), end: () => Effect.succeed([]) }),
      Effect.provideService(RunnerStepContainers, () => Effect.succeed(noDockerContainers)),
      Effect.provideService(
        RunnerDiskSpaceMeter,
        Effect.succeed(() => Effect.succeed([]))
      ),
      Effect.provideService(RunnerDockerBuildProbe, () => Effect.never),
      Effect.provideService(RunnerKvmDevice, Effect.succeed({ open: Effect.succeed({ kind: 'open' }) })),
      Effect.provideService(RunnerHostPressureReader, () => ({
        memory: {
          totalBytes: 32 * 1024 * 1024 * 1024,
          availableBytes: 24 * 1024 * 1024 * 1024,
          swapTotalBytes: 0,
          swapFreeBytes: 0
        }
      })),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord({ HOME: root, XDG_CONFIG_HOME: root, ...env })
      )
    )
  }).pipe(Effect.scoped, Effect.provide([BunServices.layer, TestConsole.layer]))
}

/**
 * A machine with no systemd user manager and no Docker, on which nothing else runs. Runners of other tests have the same
 * ids, so in the real process table one would stop what another started, and wait for that by a test clock.
 */
export const plainMachine: RunnerMachineValue = {
  processTable: {
    marked: () => Effect.succeed([]),
    signal: () => Effect.void,
    alive: () => Effect.succeed(false),
    startTimes: () => Effect.succeed(new Map())
  },
  scopes: undefined,
  dockerRoot: undefined,
  applyPriority: applyRunnerPriority
}

/** Step containers that reach no Docker. */
const noDockerContainers = {
  environment: () => Effect.succeed({}),
  checkEnvironment: () => Effect.succeed({}),
  remove: () => Effect.succeed(true)
}

/** A herdr-core whose `connect` fails as `error` does. */
export const unconnectable = (error: HerdrCoreMissing | HerdrCoreIncompatible): HerdrCoreValue => ({
  connect: Effect.fail(error),
  stopServer: Effect.void,
  events: () => Stream.fail(error)
})

/** A temp directory removed when the test's scope closes. */
export const tempDir = Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectoryScoped({ prefix: 'kcli-' }))

/** Runs with `dir` as the working directory, restoring the previous one when the scope closes. */
export function chdirScoped(dir: string) {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const previous = process.cwd()
      process.chdir(dir)

      return previous
    }),
    previous => Effect.sync(() => process.chdir(previous))
  )
}

/** A fetch that answers every request from `handler`, and, as fetch does, sends none whose signal is aborted. */
export function fakeFetch(
  handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>
): typeof globalThis.fetch {
  return Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)

      if (signal?.aborted === true) return Promise.reject(signal.reason)

      return input instanceof Request
        ? Promise.resolve(handler(input.url, init ?? input))
        : Promise.resolve(handler(input.toString(), init))
    },
    { preconnect: () => undefined }
  )
}

/** Runs `effect` with `fetch` behind every HTTP call. */
export function withFetch(fetch: typeof globalThis.fetch | undefined) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    fetch === undefined ? effect : effect.pipe(Effect.provideService(FetchHttpClient.Fetch, fetch))
}

/** Each Console.log call so far. */
export const loggedLines = Effect.map(TestConsole.logLines, lines => lines.filter(RuntimeType.isString))

/** Everything logged so far as one text. */
export const logged = Effect.map(loggedLines, lines => lines.join('\n'))

/** Each Console.error call so far. */
export const loggedErrorLines = Effect.map(TestConsole.errorLines, lines => lines.filter(RuntimeType.isString))

/** Everything written to stderr so far as one text. */
export const loggedErrors = Effect.map(loggedErrorLines, lines => lines.join('\n'))

export const readText = (path: string) => Effect.flatMap(FileSystem.FileSystem, fs => fs.readFileString(path))

export const writeText = (path: string, data: string, options?: { readonly mode?: number }) =>
  Effect.flatMap(FileSystem.FileSystem, fs => fs.writeFileString(path, data, options))

export const makeDir = (path: string, options?: { readonly recursive?: boolean; readonly mode?: number }) =>
  Effect.flatMap(FileSystem.FileSystem, fs => fs.makeDirectory(path, options))

/** Puts each version in the managed install's `versions` and links `~/.local/bin/kitman` to `linked` as written. */
export const installKitmanVersions = ({
  home,
  versions,
  names,
  linked
}: {
  readonly home: string
  readonly versions: string
  readonly names: readonly string[]
  readonly linked: string
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    for (const name of names) {
      yield* makeDir(`${versions}/${name}`, { recursive: true })
      yield* writeText(`${versions}/${name}/kitman`, `#!/bin/sh\necho ${name}\n`, { mode: 0o755 })
    }

    yield* makeDir(`${home}/.local/bin`, { recursive: true })
    yield* fs.symlink(linked, `${home}/.local/bin/kitman`)
  })

export const exists = (path: string) => Effect.flatMap(FileSystem.FileSystem, fs => fs.exists(path))

/** Joins POSIX path segments; tests run on POSIX hosts. */
export function join(...segments: readonly string[]) {
  return segments.join('/').replace(/\/+/g, '/')
}

/** The message an effect fails or dies with, or undefined when it succeeds. */
export function failureMessage<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return Effect.map(Effect.exit(effect), exit => {
    if (Exit.isSuccess(exit)) return undefined

    const error = Cause.squash(exit.cause)

    return error instanceof Error ? error.message : String(error)
  })
}

/** A fake-fetch request's JSON object body, or undefined when it has none. */
export function jsonBody(init: RequestInit | undefined): JsonObject | undefined {
  const body = init?.body

  if (!RuntimeType.isString(body)) return undefined

  const value = decodeJsonStringSync(body)

  return RuntimeType.isJsonObject(value) ? value : undefined
}

/** `{ body }` for a request with a JSON object body, for spreading into a recorded request. */
export function withBody(init: RequestInit | undefined) {
  const body = jsonBody(init)

  return body === undefined ? undefined : { body }
}

/** A JSON file the CLI wrote, typed as the shape the test asserts on. */
export function readJsonFile<FileContent>(path: string) {
  return Effect.map(
    readText(path),
    // SAFETY: test-only; the assertions that follow check every field they read.
    text => decodeJsonStringSync(text) as FileContent
  )
}

/**
 * systemd (linux) or launchd (darwin) as a user-service manager that records each command it is given. `shown`: what
 * `systemctl show` or `launchctl print` prints for a service before its state, and before the file under HOME that Kitman
 * writes a loaded one to, which it is loaded from unless `shown` names another.
 */
export function fakeServiceManager(platform: 'linux' | 'darwin') {
  const calls: string[] = []
  const loaded = new Set<string>()
  const shown = new Map<string, string>()
  const home = Config.String('HOME').pipe(Effect.orElseSucceed(() => ''))
  const service = (target: string) => target.replace(/^gui\/501\//u, '').replace(/^.*\/(.+)\.plist$/u, '$1')

  const run = (command: string, args: readonly string[]) =>
    Effect.suspend(() => {
      calls.push([command, ...args].join(' '))

      const [verb = '', target = ''] = command === 'systemctl' ? args.slice(1) : args
      const notLoaded = Effect.fail(new CommandFailed({ command, reason: `${target} is not loaded` }))

      if (command === 'id') return Effect.succeed('501\n')

      if (verb === 'restart') return Effect.sync(() => (loaded.add(target), ''))

      if (verb === 'bootstrap') return Effect.sync(() => (loaded.add(service(args[2] ?? '')), ''))

      if (verb === 'bootout') return loaded.delete(service(target)) ? Effect.succeed('') : notLoaded

      if (verb === 'is-active') return loaded.has(target) ? Effect.succeed('active\n') : notLoaded

      if (verb === 'show')
        return Effect.map(home, root =>
          [
            shown.get(target) ?? '',
            `ActiveState=${loaded.has(target) ? 'active' : 'inactive'}`,
            loaded.has(target) ? `FragmentPath=${root}/.config/systemd/user/${target}` : 'FragmentPath='
          ].join('\n')
        )

      if (verb === 'print')
        return loaded.has(service(target))
          ? Effect.map(
              home,
              root =>
                `${shown.get(service(target)) ?? ''}\tpath = ${root}/Library/LaunchAgents/${service(target)}.plist\n\tstate = running\n`
            )
          : notLoaded

      return Effect.succeed('')
    })

  return {
    calls,
    shown,
    manager: { platform, run, attach: (command: string, args: readonly string[]) => Effect.asVoid(run(command, args)) }
  }
}

/** Runs `effect` as a user who may not read the file `path`. */
export const withUnreadable =
  (path: string) =>
  <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
    Effect.flatMap(FileSystem.FileSystem, fs =>
      Effect.provideService(effect, FileSystem.FileSystem, {
        ...fs,
        readFileString: (file, encoding) =>
          file === path
            ? Effect.fail(
                PlatformError.badArgument({
                  module: 'FileSystem',
                  method: 'readFileString',
                  description: `EACCES: ${path}`
                })
              )
            : fs.readFileString(file, encoding)
      })
    )

/** This host's architecture as the Runner release names it. */
export const hostArchitecture = process.arch === 'arm64' ? 'arm64' : 'amd64'

/**
 * The control plane's Runner release `version`: a manifest and one binary per platform that prints its version, or
 * exits 1 unless it `starts`. With `runs`, its Runner runs on once started. `answer` serves both and leaves every other path to the caller.
 */
export function runnerRelease(apiUrl: string, version = 'v1.2.3', sha256?: string, starts = true, runs = false) {
  const platforms = ['linux/amd64', 'linux/arm64', 'darwin/amd64', 'darwin/arm64']

  const binary = (platform: string) =>
    `#!/bin/sh\n# kitman ${version} for ${platform}\n${runs ? '[ "$1" = runner ] && exec sleep 600\n' : ''}${starts ? `echo ${version}` : 'exit 1'}\n`

  const manifest = {
    version,
    platforms: platforms.map(platform => {
      const [os, architecture] = platform.split('/')

      return {
        os,
        architecture,
        sha256: sha256 ?? digestSha256(binary(platform), 'hex'),
        url: new URL(`/v1/runner-release/${platform}`, apiUrl).toString()
      }
    })
  }

  const answer = (path: string) => {
    if (path === '/v1/runner-release') return Response.json(manifest)

    const platform = path.replace(/^\/v1\/runner-release\//u, '')

    return platforms.includes(platform) ? new Response(binary(platform)) : undefined
  }

  return { version, binary, answer }
}
