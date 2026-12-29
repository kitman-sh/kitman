import * as Effect from 'effect/Effect'
import * as Latch from 'effect/Latch'
import * as Semaphore from 'effect/Semaphore'
import type { EngineError, EngineValue, Environment, EnvironmentWork } from './engine'

/** Whether an Environment has a VM, or is about to: one paused between two Steps runs too. */
export const environmentRuns = ({ state }: Environment) => state !== 'stopped'

/** What came of work that needs an Engine without Environments: it was done, or these still run. */
export type WhileNoneRuns<A> =
  | { readonly done: true; readonly value: A }
  | {
      readonly done: false
      readonly running: readonly Environment[]
      /** Nothing but a spare is there or on its way, which nobody waits for: it only has to be deleted. */
      readonly onlySpare?: true
    }

const isSpare = (work: EnvironmentWork | undefined) => work?.kind === 'spare'

/**
 * `engine`, and a way to do work while none of its Environments runs: whatever makes, starts or resumes one through the
 * `engine` this gives waits until that work is done.
 */
export const pausableEngine = (engine: EngineValue) => {
  const open = Latch.makeUnsafe(true)
  const pausing = Semaphore.makeUnsafe(1)
  /** What each Environment that is being made, started or resumed is for, where the call says it. */
  const launching = new Set<{ readonly work: EnvironmentWork | undefined }>()
  /** The spares it made and nothing took up, as `start` is not told what an Environment is for. */
  const spares = new Set<string>()
  let pausedWhenListed = false

  const launch = <A, E>(effect: Effect.Effect<A, E>, work?: EnvironmentWork): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      if (!Latch.isOpen(open)) return Effect.andThen(Latch.await(open), launch(effect, work))
      const launched = { work }
      launching.add(launched)

      return Effect.ensuring(
        effect,
        Effect.sync(() => launching.delete(launched))
      )
    })

  /** Does `work` while no Environment can start, whether or not one runs. */
  const whilePaused = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Latch.close(open),
      () => work,
      () => Latch.open(open)
    ).pipe(pausing.withPermits(1))

  return {
    engine: {
      ...engine,
      create: spec =>
        launch(
          Effect.tap(engine.create(spec), ({ id }) => Effect.sync(() => void (isSpare(spec.work) && spares.add(id)))),
          spec.work
        ),
      restore: (file, spec) => launch(engine.restore(file, spec), spec.work),
      start: environment => launch(engine.start(environment), spares.has(environment) ? { kind: 'spare' } : undefined),
      resume: environment => launch(engine.resume(environment)),
      assign: (environment, work) => {
        if (!isSpare(work)) spares.delete(environment)

        return engine.assign(environment, work)
      },
      remove: environment => {
        spares.delete(environment)

        return engine.remove(environment)
      }
    } satisfies EngineValue,
    whilePaused,
    /** What each Environment that is on its way is for: the Engine may not list it yet. */
    launching: (): readonly (EnvironmentWork | undefined)[] => [...launching].map(({ work }) => work),
    /**
     * Does `work` if no Environment runs, nor starts, now. `vmsRun` says whether VMs run without asking the Engine, for
     * one that does not list its Environments: this fails when some do, or when one was paused, which has no VM.
     */
    whileNoneRuns: <A, E, R, E2, R2>(
      work: Effect.Effect<A, E, R>,
      vmsRun: Effect.Effect<boolean, E2, R2>
    ): Effect.Effect<WhileNoneRuns<A>, E | EngineError, R | R2> =>
      whilePaused(
        Effect.gen(function* () {
          // The list may be from before one that is being launched now.
          const launches = [...launching]

          const found = yield* engine.list({}).pipe(
            Effect.map(environments => {
              const present = environments.filter(environmentRuns)
              pausedWhenListed = present.some(({ state }) => state === 'paused')

              return { present, launches }
            }),
            Effect.catch(error =>
              Effect.gen(function* () {
                const unknown = pausedWhenListed || (yield* Effect.orElseSucceed(vmsRun, () => true))

                if (unknown) return yield* error

                return { present: [], launches: [...launching] }
              })
            )
          )

          const { present } = found

          if (found.launches.length === 0 && present.length === 0) return { done: true as const, value: yield* work }
          const running = present.filter(environment => !isSpare(environment.work))
          const onlySpare = running.length === 0 && found.launches.every(({ work: launched }) => isSpare(launched))

          return { done: false as const, running, ...(onlySpare ? { onlySpare: true as const } : undefined) }
        })
      )
  }
}

export type PausableEngine = ReturnType<typeof pausableEngine>
