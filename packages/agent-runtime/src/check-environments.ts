import * as Cause from 'effect/Cause'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import type { WorkUnitHold } from '@kitman/core'
import { CheckEnvironmentLost } from './check-environment'
import type { EngineValue } from './environment/engine'

/** How long an Environment waits for a Runner to claim its Work Unit again. */
export const unclaimedEnvironmentTime = Duration.minutes(30)

export const checkEnvironmentsSweepInterval = '1 minute'

const engineAway = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.some(
    reason => Cause.isFailReason(reason) && reason.error instanceof CheckEnvironmentLost && reason.error.engineAway
  )

/** Whether no Runner will carry on in an Environment of this Runner with such a hold on its Work Unit. */
const isAbandoned = (hold: WorkUnitHold | undefined) =>
  hold === undefined ||
  hold.state === 'settled' ||
  hold.state === 'held_elsewhere' ||
  (hold.state === 'unclaimed' && hold.unclaimedMillis >= Duration.toMillis(unclaimedEnvironmentTime))

export type CheckEnvironments = ReturnType<typeof makeCheckEnvironments>

/** The Environments of a Runner's checks, which outlive the process that made them. One process has one of these. */
export const makeCheckEnvironments = ({
  engine,
  runnerId
}: {
  readonly engine: EngineValue
  readonly runnerId: string
}) => {
  const inUse = new Set<string>()
  const leaving = new Set<string>()

  const unused = (workUnitId?: string) =>
    Effect.map(
      engine.list({ runnerId, kind: 'check', ...(workUnitId === undefined ? undefined : { workUnitId }) }),
      found => found.filter(({ id }) => !inUse.has(id))
    )

  const remove = (environment: string) =>
    engine
      .remove(environment)
      .pipe(
        Effect.catch(({ message }) =>
          Effect.logWarning('check_environment_not_removed', { environment, reason: message })
        )
      )

  return {
    /** Those an earlier attempt at a Work Unit left, as another begins. */
    leftBy: (workUnitId: string) =>
      Effect.suspend(() => {
        leaving.delete(workUnitId)

        return unused(workUnitId)
      }),
    remove,
    /**
     * Uses the Environment `acquire` gives for a Work Unit until the scope ends, which deletes it, unless the work is
     * left or the Engine is away.
     */
    using: <E, R>(workUnitId: string, acquire: Effect.Effect<string, E, R>) =>
      Effect.acquireRelease(
        Effect.tap(acquire, environment => Effect.sync(() => inUse.add(environment))),
        (environment, exit) =>
          Effect.suspend(() => (leaving.has(workUnitId) || engineAway(exit) ? Effect.void : remove(environment))).pipe(
            Effect.ensuring(Effect.sync(() => inUse.delete(environment)))
          )
      ),
    /** Leaves a Work Unit's Environment running when its execution ends, for whoever claims the Work Unit next. */
    leave: (workUnitId: string) => Effect.sync(() => void leaving.add(workUnitId)),
    /** Deletes the unused ones that no Runner will carry on in, by who holds their Work Units. */
    sweep: <E, R>(holdsOf: (workUnitIds: readonly string[]) => Effect.Effect<readonly WorkUnitHold[], E, R>) =>
      Effect.gen(function* () {
        const found = yield* unused()

        if (found.length === 0) return
        const holds = yield* holdsOf([...new Set(found.flatMap(({ work }) => work.workUnitId ?? []))])

        yield* Effect.forEach(
          found.filter(({ work }) => isAbandoned(holds.find(hold => hold.workUnitId === work.workUnitId))),
          // A claim may have taken it up since.
          ({ id }) => Effect.suspend(() => (inUse.has(id) ? Effect.void : remove(id))),
          { concurrency: 'unbounded', discard: true }
        )
      })
  }
}
