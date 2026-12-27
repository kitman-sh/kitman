import { runProcess } from '@kitman/agent-runtime/command'
import { optionalEnv } from '@kitman/agent-runtime/env'
import { HerdrCore, herdrCoreLayer } from '@kitman/agent-runtime/herdr-core-connection'
import * as Config from 'effect/Config'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { CliError } from './errors'

const Status = Schema.fromJsonString(Schema.Struct({ live: Schema.Int, finished: Schema.Int }))

const Started = Schema.fromJsonString(Schema.Struct({ address: Schema.String }))

export type WindowSize = { readonly cols: number; readonly rows: number }

/** What detaches `herdr-core attach`, ctrl+\ */
const detachKey = '\u001C'

/** Whether `file` is a Linux program rather than a script: it starts with ELF's mark. */
const isProgram = (file: string) =>
  Effect.tryPromise(() => Bun.file(file).slice(0, 4).text()).pipe(
    Effect.map(start => start === '\u007FELF'),
    Effect.orElseSucceed(() => false)
  )

/**
 * The herdr-core this machine runs: one static binary, which runs in an Environment too. A script of that name earlier
 * on the PATH, such as a guard that refuses to stop the machine's own core, only starts it, so it is passed over.
 */
export const herdrCoreProgram = Effect.gen(function* () {
  const folders = ((yield* optionalEnv('PATH')) ?? '').split(':').filter(folder => folder !== '')

  for (const folder of folders) {
    const found = Bun.which('herdr-core', { PATH: folder })

    if (found !== null && (yield* isProgram(found))) return found
  }

  return yield* new CliError({ message: 'herdr-core is not installed' })
})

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
      Effect.andThen(run('server', 'stop')),
      Effect.andThen(fs.remove(`${states}/herdr-core/${session}`, { recursive: true, force: true })),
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
