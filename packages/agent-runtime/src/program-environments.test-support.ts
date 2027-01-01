import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- each test's own, as its Runner's would be
import { makeCheckEnvironments } from './check-environments'
import { kitmanTestImage } from './check-engine.test-support'
import { Engine, type EngineValue, type EnvironmentSpec } from './environment/engine'
import { engineFilesIn } from './environment/engine-files'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- a test double, built once for each test
import { type InMemoryCommand, makeInMemoryEngine } from './environment/in-memory-engine.test-support'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- each test's own, as its Runner's would be
import { makeProgramEnvironments } from './program-environments'

/**
 * An in-memory Engine whose Environments run Loop programs on this machine, with `bun` for the mounted `kitman`. It keeps
 * what each was created with. `on` stands before the Engine that the programs' Environments use.
 */
export const programEngine = (
  options: {
    readonly directory?: string
    readonly before?: (command: InMemoryCommand) => Effect.Effect<void>
    readonly on?: (engine: EngineValue) => EngineValue
    /** Whether the VM's kernel ends a program for memory where it would have exited. */
    readonly runsOutOfMemory?: (command: InMemoryCommand) => boolean
  } = {}
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const directory = options.directory ?? (yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-programs-' }))
    const files = engineFilesIn(directory)
    const made: EnvironmentSpec[] = []

    const memory = makeInMemoryEngine({
      run: command =>
        Effect.gen(function* () {
          yield* options.before?.(command) ?? Effect.void
          const [, , , , , bundle = '', stdin = ''] = command.command
          const mounts = memory.spec(command.environment)?.mounts ?? []
          const mount = mounts.find(({ target }) => bundle.startsWith(`${target}/`))
          const work = yield* engine.readFile(command.environment, `/${stdin.slice(1)}`, 1024 ** 2)

          const handle = yield* spawner.spawn(
            ChildProcess.make('bun', [bundle.replace(mount?.target ?? '', () => mount?.source ?? '')], {
              stdin: Stream.make(work),
              extendEnv: true,
              env: { ...command.env },
              forceKillAfter: '1 second'
            })
          )

          yield* Stream.runForEach(Stream.decodeText(handle.all), command.print)

          const exitCode = Number(yield* handle.exitCode)

          return options.runsOutOfMemory?.(command) === true
            ? { exitCode: 137, outOfMemory: true as const }
            : { exitCode }
        }).pipe(Effect.scoped, Effect.orDie)
    })

    const real = Context.get(yield* Layer.build(memory.layer), Engine)

    const engine: EngineValue = {
      ...real,
      create: spec =>
        Effect.andThen(
          Effect.sync(() => void made.push(spec)),
          real.create(spec)
        )
    }

    const used = options.on?.(engine) ?? engine

    /** What one process of the Runner makes its programs' Environments with. */
    const process = Effect.gen(function* () {
      const environments = makeCheckEnvironments({ engine: used, runnerId: 'runner-1', noteKey: 'note-key' })

      const programs = yield* makeProgramEnvironments({
        engine: used,
        runnerId: 'runner-1',
        environments,
        files,
        image: Effect.succeed(kitmanTestImage),
        kitman: Effect.succeed({
          mounts: [{ source: '/nowhere', target: '/opt/kitman' }],
          env: {},
          kitman: '/opt/kitman/kitman/kitman'
        })
      })

      return { environments, programs }
    })

    return { engine, memory, made, files, process }
  })
