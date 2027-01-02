import * as Clock from 'effect/Clock'
import * as Cause from 'effect/Cause'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Scope from 'effect/Scope'
import type { ChildProcessSpawner } from 'effect/process'
import type { CheckEnvironments } from './check-environments'
import {
  type EngineError,
  type EngineValue,
  type EnvironmentImage,
  type EnvironmentNetwork,
  type EnvironmentPath,
  GiB
} from './environment/engine'
import type { EngineFiles } from './environment/engine-files'
import type { EnvironmentHarnesses } from './environment/harnesses'
import { lost } from './environment-shell'

/** The memory of a program's Environment unless its Run needs more, which is also what the spare may grow to. */
export const programMemory = GiB.make(1)

const bundleMount = '/opt/kitman-program'

const bundleName = 'loop.js'

/** How often a spare that was lost, or that there was no room for, is looked at again. */
const spareCheckInterval = Duration.seconds(10)

/** How long until a spare that could not be made is tried again. */
const spareRetryAfter = Duration.minutes(1)

type HostServices = FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner

/** A started Environment that holds nothing yet but the `kitman` program. */
type Made = {
  readonly id: string
  /** The directory of this machine that it reads its bundle from. */
  readonly bundles: string
  readonly kitman: EnvironmentPath
}

type Spare = {
  /** Deletes it. */
  readonly scope: Scope.Closeable
  /** Once it has started. */
  made?: Made
  making?: Fiber.Fiber<void, unknown>
}

export type ProgramWork = { readonly runId: string; readonly workUnitId: string }

type ServedProgram = ProgramWork & { readonly kind: 'program'; readonly repoBindingId: undefined }

/** What a program runs with in its Environment. */
export type ProgramEnvironment = {
  readonly id: string
  readonly memoryMib: number
  readonly kitman: EnvironmentPath
  readonly bundle: EnvironmentPath
}

export type ProgramEnvironments = Effect.Success<ReturnType<typeof makeProgramEnvironments>>

/**
 * The Environments of a shared Runner's Loop programs, one for each, and the spare: one that is started before a program
 * needs it, so that the program does not wait for its boot. One process has one of these.
 */
export const makeProgramEnvironments = (options: {
  readonly engine: EngineValue
  readonly runnerId: string
  readonly environments: CheckEnvironments
  readonly files: Pick<EngineFiles, 'programs'>
  readonly image: Effect.Effect<EnvironmentImage, Error, FileSystem.FileSystem>
  /** Gives the `kitman` program to mount. */
  readonly kitman: Effect.Effect<Pick<EnvironmentHarnesses, 'mounts' | 'env' | 'kitman'>, Error, HostServices>
}) =>
  Effect.gen(function* () {
    const { engine, environments, runnerId } = options
    const fs = yield* FileSystem.FileSystem
    const parent = options.files.programs
    const bundleDirectories = new Set<string>()
    let spare: Spare | undefined
    let withholders = 0
    let changed = Deferred.makeUnsafe<void>()

    const lookAgain = Effect.suspend(() => {
      const waited = changed
      changed = Deferred.makeUnsafe<void>()

      return Effect.asVoid(Deferred.succeed(waited, undefined))
    })

    const bundleDirectory = Effect.acquireRelease(
      Effect.gen(function* () {
        yield* fs.makeDirectory(parent, { recursive: true })
        const directory = yield* fs.makeTempDirectory({ directory: parent, prefix: 'program-' })
        bundleDirectories.add(directory)
        // Any user of an Environment reads it, whatever this process's umask.
        yield* fs.chmod(directory, 0o755)

        // An Engine gives a mount's source without the links in it.
        return { directory, source: yield* fs.realPath(directory) }
      }),
      ({ directory }) =>
        fs.remove(directory, { recursive: true, force: true }).pipe(
          Effect.catch(({ message }) =>
            Effect.logWarning('program_bundle_not_removed', { directory, reason: message })
          ),
          Effect.ensuring(Effect.sync(() => bundleDirectories.delete(directory)))
        )
    )

    /** One that is deleted, with its bundle after it, once the scope closes. */
    const made = (
      work: ServedProgram | { readonly kind: 'spare'; readonly workUnitId?: undefined },
      network?: EnvironmentNetwork,
      memory = programMemory
    ) =>
      Effect.gen(function* () {
        const { mounts, env, kitman } = yield* options.kitman
        const image = yield* options.image
        const { directory, source } = yield* bundleDirectory

        const id = yield* environments.using(
          { workUnitId: work.workUnitId, kind: work.kind },
          Effect.map(
            lost(
              engine.create({
                runnerId,
                work,
                image,
                cpus: 1,
                memory,
                mounts: [...mounts, { source, target: bundleMount }],
                env,
                ...(network === undefined ? undefined : { network })
              })
            ),
            environment => environment.id
          )
        )

        yield* lost(engine.start(id))

        return { id, bundles: directory, kitman } satisfies Made
      })

    const deleted = ({ making, scope }: Spare) =>
      Effect.andThen(making === undefined ? Effect.void : Fiber.interrupt(making), Scope.close(scope, Exit.void))

    /** Deletes the spare, also one that is being made, and says whether there was one. */
    const withdraw = Effect.uninterruptible(
      Effect.suspend(() => {
        const found = spare
        spare = undefined

        return found === undefined ? Effect.succeed(false) : Effect.as(deleted(found), true)
      })
    )

    /** Has a program's Environment be the spare, unless none is ready; it is deleted with the program's scope. */
    const taken = (work: ServedProgram, network: EnvironmentNetwork) =>
      Effect.gen(function* () {
        const found = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (spare?.made === undefined) return undefined
            const { made: ready, scope } = spare
            spare = undefined
            yield* Effect.addFinalizer(exit => Scope.close(scope, exit))

            return ready
          })
        )

        if (found === undefined) return undefined
        yield* lookAgain

        const given: Effect.Effect<Made, EngineError> = Effect.gen(function* () {
          yield* engine.setNetwork(found.id, network)
          yield* engine.assign(found.id, work)
          // Its VM may have ended while nothing used it.
          yield* engine.sample(found.id)

          return found
        })

        return yield* given.pipe(
          Effect.tap(({ id }) => environments.serves(id, work.workUnitId)),
          Effect.catch(({ message }) =>
            Effect.andThen(
              Effect.logWarning('spare_environment_unusable', { environment: found.id, reason: message }),
              Effect.as(environments.discard(found.id), undefined)
            )
          )
        )
      })

    const makeSpare = Effect.gen(function* () {
      const scope = yield* Scope.make()
      const next: Spare = { scope }
      spare = next

      const making = yield* made({ kind: 'spare' }).pipe(
        Effect.map(ready => void (next.made = ready)),
        Scope.provide(scope),
        Effect.forkDetach
      )

      next.making = making
      const exit = yield* Fiber.await(making)

      if (Exit.isSuccess(exit) || spare !== next) return true
      yield* Effect.logWarning('spare_environment_not_made', { reason: Cause.pretty(exit.cause) })
      yield* withdraw

      return false
    })

    /** False only for one the Engine says is gone. */
    const lives = (id: string) =>
      engine.list({ runnerId, kind: 'spare' }).pipe(
        Effect.timeout('5 seconds'),
        Effect.map(found => found.some(environment => environment.id === id && environment.state === 'running')),
        Effect.orElseSucceed(() => true)
      )

    /** Removes what an earlier process left of its Environments' bundles, once those are gone. */
    const removeLeftBundles = Effect.gen(function* () {
      if (!(yield* fs.exists(parent))) return
      const root = yield* fs.realPath(parent)
      const names = yield* fs.readDirectory(parent)

      const mounted = new Set(
        (yield* engine.list({ runnerId })).flatMap(({ mounts = [] }) => mounts.map(({ source }) => source))
      )

      yield* Effect.forEach(
        names.filter(name => !mounted.has(`${root}/${name}`) && !bundleDirectories.has(`${parent}/${name}`)),
        name => fs.remove(`${parent}/${name}`, { recursive: true, force: true }),
        { discard: true }
      )
    }).pipe(Effect.catch(({ message }) => Effect.logWarning('program_bundles_not_removed', { reason: message })))

    return {
      /**
       * An Environment that is `work`'s alone and holds the bundle `file`, which reaches `network`: the spare if one is
       * ready and has the `memoryMib` it is expected to need, else one made now. It is deleted once the scope closes.
       */
      forProgram: (work: ProgramWork, network: EnvironmentNetwork, file: string, memoryMib = 0) =>
        Effect.gen(function* () {
          const program: ServedProgram = { kind: 'program', ...work, repoBindingId: undefined }
          const memory = GiB.make(Math.max(programMemory, Math.ceil(memoryMib / 1024)))
          const spareOrNone = memory === programMemory ? taken(program, network) : Effect.undefined
          const { id, bundles, kitman } = (yield* spareOrNone) ?? (yield* made(program, network, memory))
          yield* fs.copyFile(file, `${bundles}/${bundleName}`)
          yield* fs.chmod(`${bundles}/${bundleName}`, 0o644)

          return {
            id,
            memoryMib: memory * 1024,
            kitman,
            bundle: `${bundleMount}/${bundleName}`
          } satisfies ProgramEnvironment
        }),
      engine,
      vmLoss: environments.vmLoss,
      withdraw,
      /** Deletes the spare and has none made until the scope closes. */
      withheld: Effect.acquireRelease(
        Effect.suspend(() => {
          withholders += 1

          return withdraw
        }),
        () =>
          Effect.suspend(() => {
            withholders -= 1

            return lookAgain
          })
      ).pipe(Effect.asVoid),
      removeLeftBundles,
      /** Looks at once whether a spare is wanted, rather than at the next interval. */
      lookAgain,
      /**
       * Keeps one spare for as long as `isWanted`, made only once `fits` says that there is room for it, until it is
       * interrupted.
       */
      keepSpare: <R>(input: { readonly isWanted: () => boolean; readonly fits: Effect.Effect<boolean, never, R> }) =>
        Effect.gen(function* () {
          let retryAt = 0

          while (true) {
            const next = changed
            const current = spare?.made

            if (!input.isWanted() || (current !== undefined && !(yield* lives(current.id)) && spare?.made === current))
              yield* withdraw

            const isDue = spare === undefined && withholders === 0 && (yield* Clock.currentTimeMillis) >= retryAt

            if (isDue && input.isWanted() && (yield* input.fits) && withholders === 0 && !(yield* makeSpare))
              retryAt = (yield* Clock.currentTimeMillis) + Duration.toMillis(spareRetryAfter)
            yield* Effect.timeoutOption(Deferred.await(next), spareCheckInterval)
          }
        }).pipe(Effect.ensuring(withdraw))
    }
  })
