import * as Effect from 'effect/Effect'
import * as Latch from 'effect/Latch'
import * as Semaphore from 'effect/Semaphore'
import type { EngineError, EngineValue, Environment, EnvironmentWork } from './engine'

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
  const pausing = Semaphore.makeUnsafe(1)
  /** What each Environment that is being made, started or resumed is for, where the call says it. */
  const launching = new Set<{ readonly work: EnvironmentWork | undefined }>()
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
      create: spec => launch(engine.create(spec), spec.work),
      restore: (file, spec) => launch(engine.restore(file, spec), spec.work),
      start: environment => launch(engine.start(environment)),
      resume: environment => launch(engine.resume(environment))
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
          const launches = launching.size > 0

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

                return { running: [], launches: launching.size > 0 }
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
