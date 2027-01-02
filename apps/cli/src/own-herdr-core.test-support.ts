import { runProcess } from '@kitman/agent-runtime/command'
import { optionalEnv } from '@kitman/agent-runtime/env'
import { HerdrCore, herdrCoreLayer } from '@kitman/agent-runtime/herdr-core-connection'
import { herdrCoreServerShutdown, stopUnreferencedShutdownMarkers } from '@kitman/agent-runtime/step-herdr-core'
import * as Config from 'effect/Config'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { CliError } from './errors'
import { quoteExecStopArg } from './systemd-owner-cleanup.test-support'

const cleanupScript = `${import.meta.dirname}/systemd-owner-cleanup.test-support.ts`

const Status = Schema.fromJsonString(Schema.Struct({ live: Schema.Int, finished: Schema.Int }))

const Started = Schema.fromJsonString(Schema.Struct({ address: Schema.String }))

export type WindowSize = { readonly cols: number; readonly rows: number }

/** What detaches `herdr-core attach`, ctrl+\ */
const detachKey = '\u001C'

/** A `herdr-core attach` in a pseudo-terminal of this machine, as a person's window is one. It ends with the scope. */
const attachedWindow = (env: Readonly<Record<string, string>>, address: string, size: WindowSize) =>
  Effect.gen(function* () {
    const decoder = new TextDecoder()
    let output = ''

    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.spawn(['herdr-core', 'attach', address], {
          env,
          terminal: {
            ...size,
            name: 'xterm-256color',
            data: (_terminal, bytes) => {
              output += decoder.decode(bytes, { stream: true })
            }
          }
        })
      ),
      attached =>
        Effect.gen(function* () {
          attached.kill('SIGKILL')
          yield* Effect.promise(() => attached.exited)
          attached.terminal?.close()
        })
    )

    return {
      /** Waits until the window has been sent `text`. */
      shows: (text: string) =>
        Effect.sync(() => output.includes(text)).pipe(
          Effect.repeat({ until: shown => shown, schedule: Schedule.spaced('50 millis') }),
          Effect.timeoutOrElse({
            duration: '10 seconds',
            orElse: () =>
              Effect.fail(new CliError({ message: `${address} did not show ${text}, but ${JSON.stringify(output)}` }))
          })
        ),
      type: (keys: string) => Effect.sync(() => void child.terminal?.write(keys)),
      resize: ({ cols, rows }: WindowSize) => Effect.sync(() => child.terminal?.resize(cols, rows)),
      /** Leaves the terminal running, and gives the exit code of `attach`. */
      detach: Effect.sync(() => void child.terminal?.write(detachKey)).pipe(
        Effect.andThen(Effect.promise(() => child.exited)),
        Effect.timeout('10 seconds')
      )
    }
  })

/**
 * A herdr-core of this scope's own on this machine. The machine's own core serves the operator and other Steps, so each
 * command here names this session, and a core with a terminal in it is never stopped: these tests start none in it.
 */
export const ownHerdrCore = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const session = `kitman-test-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`

  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        // A core this process runs under sets some, and they can name that core.
        (entry): entry is [string, string] => !entry[0].startsWith('HC_') && entry[1] !== undefined
      )
    ),
    HC_SESSION: session
  }

  const states = (yield* optionalEnv('XDG_STATE_HOME')) ?? `${yield* Config.String('HOME')}/.local/state`
  const stateDir = `${states}/herdr-core/${session}`
  const runtimeHome = yield* optionalEnv('XDG_RUNTIME_DIR')
  const socketPath = runtimeHome === undefined ? undefined : `${runtimeHome}/herdr-core/${session}.sock`
  const herdrCoreBin = Bun.which('herdr-core') ?? 'herdr-core'

  if (process.platform === 'linux' && socketPath !== undefined) {
    const owner = `kitman-herdr-owner-${session}.service`

    const cleanup = [
      quoteExecStopArg(process.execPath),
      quoteExecStopArg(cleanupScript),
      'herdr-core',
      quoteExecStopArg(session),
      quoteExecStopArg(stateDir),
      quoteExecStopArg(socketPath),
      quoteExecStopArg(herdrCoreBin)
    ].join(' ')

    const startedOwner = yield* runProcess(
      [
        'systemd-run',
        '--user',
        '--quiet',
        '--collect',
        `--unit=${owner}`,
        '--property=TimeoutStopSec=30',
        `--property=ExecStopPost=:-${cleanup}`,
        '--',
        '/usr/bin/tail',
        `--pid=${process.pid}`,
        '--follow',
        '/dev/null'
      ],
      { timeout: '10 seconds' }
    ).pipe(
      Effect.map(({ exitCode }) => exitCode === 0),
      Effect.orElseSucceed(() => false)
    )

    if (startedOwner)
      yield* Effect.addFinalizer(() =>
        Effect.ignore(runProcess(['systemctl', '--user', 'stop', owner], { timeout: '10 seconds' }))
      )
  }

  const run = (...args: readonly string[]) =>
    runProcess(['herdr-core', ...args], { env, extendEnv: false, timeout: '1 minute' }).pipe(
      Effect.filterOrFail(
        ({ exitCode }) => exitCode === 0,
        ({ exitCode, output }) => new CliError({ message: `herdr-core ${args[0]} exited with ${exitCode}: ${output}` })
      ),
      Effect.map(({ output }) => output)
    )

  const requireNoTerminals = Effect.gen(function* () {
    const { live, finished } = yield* Schema.decodeEffect(Status)(yield* run('server', 'status', '--json'))

    if (live + finished > 0)
      return yield* new CliError({ message: `herdr-core session ${session} has terminals no test started` })
  })

  yield* Effect.acquireRelease(requireNoTerminals, () =>
    requireNoTerminals.pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const shutdown = yield* herdrCoreServerShutdown(env, session)

          yield* run('server', 'stop').pipe(
            Effect.ensuring(
              shutdown === undefined
                ? Effect.void
                : stopUnreferencedShutdownMarkers(shutdown.markers, { waitForServeUnit: shutdown.serveUnit })
            )
          )
        })
      ),
      Effect.andThen(fs.remove(stateDir, { recursive: true, force: true })),
      Effect.orDie
    )
  )

  // Fails unless the core speaks the generation Kitman does.
  yield* Effect.scoped(Effect.flatMap(HerdrCore, core => core.connect)).pipe(
    Effect.provide(herdrCoreLayer({ session, env }))
  )

  return {
    /** Restarts the core, as `herdr-core update` does when a Runner starts. */
    restart: Effect.andThen(requireNoTerminals, run('server', 'restart')),
    /** Reaches the core of another machine through `via`, which is given a shell line to run there. */
    addMachine: (name: string, via: string) =>
      Effect.acquireRelease(run('machine', 'add', '--temp', '--name', name, '--via', via), () =>
        Effect.orDie(run('machine', 'rm', name))
      ),
    /** Starts a program in a terminal on `machine`, and gives the terminal's address. */
    start: (machine: string, argv: readonly string[]) =>
      run('run', '--bg', '--json', '--on', machine, '--', ...argv).pipe(
        Effect.flatMap(Schema.decodeEffect(Started)),
        Effect.map(({ address }) => address)
      ),
    /** A window on a terminal that shows `text`, once its machine can be reached. */
    attach: (address: string, size: WindowSize, text: string) =>
      attachedWindow(env, address, size).pipe(
        Effect.tap(window => window.shows(text)),
        Effect.retry({ times: 5, schedule: Schedule.spaced('1 second') })
      )
  }
})
