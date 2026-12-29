import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'
import * as Stream from 'effect/Stream'
import {
  type Command,
  CommandEvent,
  type CommandExit,
  Engine,
  type EngineValue,
  type Environment,
  type EnvironmentUsage
} from './engine'
import { type Sighting, SizeRecord, SizeReports, sizesFrom } from './environment-sizes'

const sampleInterval = '1 second'

/** One Environment that does not answer holds the samples of the others up for no longer than this. */
const sampleTimeout = '2 seconds'

/** The most that measuring may hold work up, where a size begins or ends. */
const boundaryTimeout = '1 second'

/** Until sizes that were not taken are offered again. */
const reportRetryInterval = '30 seconds'

const SizeFile = Schema.fromJsonString(SizeRecord)

/** Reads and replaces the file that keeps the sizes. Neither ever fails: work goes on without its sizes. */
const sizeFile = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const writing = Semaphore.makeUnsafe(1)

    const kept = yield* fs.readFileString(file).pipe(
      Effect.catchReason('PlatformError', 'NotFound', () => Effect.undefined),
      Effect.flatMap(text => (text === undefined ? Effect.undefined : Schema.decodeEffect(SizeFile)(text))),
      Effect.catch(error =>
        Effect.logWarning('environment_sizes_unreadable', { file, reason: error.message }).pipe(
          Effect.andThen(Effect.ignore(fs.rename(file, `${file}.unreadable`))),
          Effect.as(undefined)
        )
      )
    )

    // Without anything to keep, there is no file to make.
    let written = yield* Effect.orDie(Schema.encodeEffect(SizeFile)(kept ?? { environments: [], finished: [] }))

    const save = (record: () => SizeRecord) =>
      Effect.gen(function* () {
        const text = yield* Schema.encodeEffect(SizeFile)(record())

        if (text === written) return
        yield* fs.makeDirectory(path.dirname(file), { recursive: true })
        yield* fs.writeFileString(`${file}.next`, text, { mode: 0o600 })
        yield* fs.rename(`${file}.next`, file)
        written = text
      }).pipe(writing.withPermits(1), Effect.uninterruptible, Effect.ignoreCause({ log: 'Warn' }))

    return { kept, save }
  })

const measure = (engine: EngineValue, options: { readonly runnerId: string; readonly file: string }) =>
  Effect.gen(function* () {
    const { kept, save: write } = yield* sizeFile(options.file)
    const reports = Option.getOrUndefined(yield* Effect.serviceOption(SizeReports))
    const sizes = sizesFrom(kept)
    const save = write(sizes.record)
    /** Environments being removed, or removed: their VMs stop because they were asked to. */
    const removed = new Set<string>()
    /** The latest look that said something of each Environment; an earlier one that is slower knows less. */
    const lastLook = new Map<string, number>()
    let looks = 0

    const list = engine.list({ runnerId: options.runnerId })

    const sampled = (id: string) =>
      engine.sample(id).pipe(
        Effect.timeoutOption(sampleTimeout),
        Effect.map(Option.getOrUndefined),
        Effect.catchCause(() => Effect.undefined)
      )

    /** Whether the Engine counts less than before, without a pause that explains it. */
    const fellBack = (id: string, { cpuMillis, pausedCpuMillis }: EnvironmentUsage) => {
      const seen = sizes.find(id)

      return seen !== undefined && pausedCpuMillis <= seen.pausedCpuMillis && cpuMillis < seen.countedCpuMillis
    }

    const sighting = (environment: Environment): Effect.Effect<Sighting, Effect.Error<typeof list>> =>
      Effect.gen(function* () {
        const { id, state } = environment
        const nothing = { environment, startedAnew: false }

        if (state !== 'running' && state !== 'paused') return nothing
        const usage = yield* sampled(id)

        if (usage === undefined) return nothing

        // A paused VM may show a lower count than was last seen, and did not start anew.
        if (state === 'paused' || !fellBack(id, usage)) return { ...nothing, usage }

        // It may have been paused since it was listed.
        const again = (yield* list).find(listed => listed.id === id)

        if (again?.state !== 'running') return nothing
        const confirmed = yield* sampled(id)

        return confirmed === undefined
          ? nothing
          : { environment: again, usage: confirmed, startedAnew: fellBack(id, confirmed) }
      })

    /** Sees which Environments there are, and samples them, or only `one`. */
    const look = (one?: string) =>
      Effect.gen(function* () {
        looks += 1
        const order = looks
        const latest = (id: string) => (lastLook.get(id) ?? 0) <= order && !removed.has(id)
        const listed = yield* list
        const listedAt = yield* Clock.currentTimeMillis

        for (const { id } of sizes.record().environments)
          if (latest(id) && !listed.some(environment => environment.id === id)) {
            sizes.gone(id, listedAt)
            lastLook.set(id, order)
          }

        yield* Effect.forEach(
          listed.filter(({ id }) => one === undefined || id === one),
          environment =>
            Effect.gen(function* () {
              if (!latest(environment.id)) return
              lastLook.set(environment.id, order)
              // Its size begins now, however long the sample takes.
              sizes.see({ environment, startedAnew: false }, listedAt)
              const seen = yield* sighting(environment)
              const now = yield* Clock.currentTimeMillis

              if (latest(environment.id)) sizes.see(seen, now)
            }),
          { concurrency: 'unbounded', discard: true }
        )
        sizes.looked(listedAt)
      })

    /** A look at one Environment where a size of it begins or ends, given up when it takes too long. */
    const boundary = (id: string) => look(id).pipe(Effect.timeoutOption(boundaryTimeout), Effect.ignoreCause)

    const begin = (id: string, name: string) =>
      Effect.gen(function* () {
        yield* boundary(id)
        const size = sizes.begin(id, name, yield* Clock.currentTimeMillis)
        yield* save

        return size
      })

    const run: EngineValue['run'] = (id, spec) => {
      const { name } = spec

      if (name === undefined) return engine.run(id, spec)

      return Effect.gen(function* () {
        const size = yield* begin(id, name)
        const unseen = sizes.find(id) === undefined

        const command = yield* engine
          .run(id, spec)
          .pipe(
            Effect.onExit(exit =>
              size === undefined
                ? Effect.void
                : Effect.sync(() => sizes.started(id, size, Exit.isSuccess(exit) ? exit.value.id : undefined))
            )
          )

        // The Engine may have been away until now, and the Environment never seen.
        const late = unseen ? yield* begin(id, name) : undefined

        if (late !== undefined) sizes.started(id, late, command.id)
        yield* save

        return command
      })
    }

    const ended = ({ environment, id }: Command, { outOfMemory }: CommandExit) =>
      Effect.gen(function* () {
        const isMeasured = sizes.measures(environment, id)

        if (!isMeasured && outOfMemory === undefined) return
        yield* boundary(environment)

        if (outOfMemory === true) sizes.ranOutOfMemory(environment, id)

        if (isMeasured) sizes.end(environment, id, yield* Clock.currentTimeMillis)
        yield* save
      })

    yield* look().pipe(
      Effect.andThen(save),
      // The Engine is away or refuses: the next look tries again.
      Effect.ignoreCause({ log: 'Debug' }),
      Effect.repeat(Schedule.fixed(sampleInterval)),
      Effect.forkScoped
    )

    if (reports !== undefined)
      yield* Effect.suspend(() =>
        Effect.forEach(
          sizes.record().finished,
          size =>
            Effect.gen(function* () {
              yield* reports.report(size)
              sizes.handedOn(size.id)
              yield* save
            }),
          { discard: true }
        )
      ).pipe(
        Effect.andThen(Effect.sleep(sampleInterval)),
        Effect.catchCause(cause =>
          Effect.andThen(Effect.logWarning('environment_sizes_not_taken', cause), Effect.sleep(reportRetryInterval))
        ),
        Effect.forever,
        Effect.forkScoped
      )

    return {
      ...engine,
      run,
      follow: (command, from) =>
        engine
          .follow(command, from)
          .pipe(Stream.tap(event => (CommandEvent.$is('Exited')(event) ? ended(command, event.exit) : Effect.void))),
      lossOf: id =>
        Effect.tap(engine.lossOf(id), loss => {
          if (loss !== 'out_of_memory') return Effect.void
          sizes.ranOutOfMemory(id)

          return save
        }),
      assign: (id, work) => Effect.andThen(boundary(id), engine.assign(id, work)),
      start: id =>
        Effect.gen(function* () {
          yield* boundary(id)
          yield* engine.start(id)
          sizes.restarted(id, yield* Clock.currentTimeMillis)
        }),
      remove: id =>
        Effect.gen(function* () {
          yield* boundary(id)
          removed.add(id)
          const now = yield* Clock.currentTimeMillis

          yield* engine.remove(id).pipe(
            Effect.onExit(exit =>
              Effect.sync(() => {
                if (Exit.isSuccess(exit)) sizes.gone(id, now)
                else removed.delete(id)
              })
            )
          )

          yield* save
        })
    } satisfies EngineValue
  })

/**
 * An Engine that measures what every Environment of Runner `runnerId` uses, and every command it runs with a name.
 * It finds the Environments itself, once a second, whoever made them. Finished sizes stay in `file` until a
 * `SizeReports`, if there is one, takes them. One process at a time may use `file`.
 */
export const measuredEngine = (options: { readonly runnerId: string; readonly file: string }) =>
  Layer.effect(
    Engine,
    Effect.flatMap(Engine, engine => measure(engine, options))
  )
