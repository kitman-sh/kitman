import * as Effect from 'effect/Effect'
import * as Latch from 'effect/Latch'
import type { EngineError, EngineValue, Environment } from './engine'

/** Whether an Environment has a VM, or is about to: one paused between two Steps runs too. */
export const environmentRuns = ({ state }: Environment) => state !== 'stopped'

/** What came of work that needs an Engine without Environments: it was done, or these still run. */
export type WhileNoneRuns<A> =
  | { readonly done: true; readonly value: A }
  | { readonly done: false; readonly running: readonly Environment[] }

/**
 * `engine`, and a way to do work while none of its Environments runs: whatever makes, starts or resumes one through the
 * `engine` this gives waits until that work is done.
 */
export const pausableEngine = (engine: EngineValue) => {
  const open = Latch.makeUnsafe(true)
  let launching = 0
  let pausedWhenListed = false

  const launch = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      if (!Latch.isOpen(open)) return Effect.andThen(Latch.await(open), launch(effect))
      launching += 1

      return Effect.ensuring(
        effect,
        Effect.sync(() => (launching -= 1))
      )
    })

  /** Does `work` while no Environment can start, whether or not one runs. */
  const whilePaused = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Latch.close(open),
      () => work,
      () => Latch.open(open)
    )

  return {
    engine: {
      ...engine,
      create: spec => launch(engine.create(spec)),
      restore: (file, spec) => launch(engine.restore(file, spec)),
      start: environment => launch(engine.start(environment)),
      resume: environment => launch(engine.resume(environment))
    } satisfies EngineValue,
    whilePaused,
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
          const launches = launching > 0

          const found = yield* engine.list({}).pipe(
            Effect.map(environments => {
              const running = environments.filter(environmentRuns)
              pausedWhenListed = running.some(({ state }) => state === 'paused')

              return { running, launches }
            }),
            Effect.catch(error =>
              Effect.gen(function* () {
                const unknown = pausedWhenListed || (yield* Effect.orElseSucceed(vmsRun, () => true))

                if (unknown) return yield* error

                return { running: [], launches: launching > 0 }
              })
            )
          )

          return found.launches || found.running.length > 0
            ? { done: false as const, running: found.running }
            : { done: true as const, value: yield* work }
        })
      )
  }
}

export type PausableEngine = ReturnType<typeof pausableEngine>
