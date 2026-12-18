import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'

/**
 * Where a watched Work Unit stands with its checks: running one; preparing, as a checkout, git transfer, image pull or
 * service start does, under a timeout of its own; idle between or around them; or stalled, having done none of these for
 * longer than the idle limit though it has not returned. An unwatched Work Unit runs no checks to look for.
 */
export type ChecksState = 'unwatched' | 'running' | 'preparing' | 'idle' | 'stalled'

/** Watches each Verification that runs checks while it runs, and the check processes and preparation steps it has under way. */
export type ChecksUnderWay = {
  /** Watches `execution` as an attempt at a Work Unit that runs checks, idle from its start until it first runs or prepares. */
  readonly watching: (workUnitId: string) => <A, E, R>(execution: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /** Runs `process` as one of the watched attempt's check processes. */
  readonly running: <A, E, R>(process: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /** The Work Unit's latest attempt, as its Runner watches it. */
  readonly state: (workUnitId: string) => Effect.Effect<ChecksState>
}

/** How long a watched Verification may neither run a check nor prepare, as while it reads its results or reports. */
export const checksIdleLimit = Duration.minutes(5)

type Attempt = { running: number; preparing: number; idleSince: number }

/** The attempt the current fiber works for, so an abandoned attempt never counts toward the one that replaced it. */
const WatchedAttempt = Context.Reference<Attempt | undefined>('kitman/agent-runtime/WatchedAttempt', {
  defaultValue: () => undefined
})

const counting =
  (kind: 'running' | 'preparing') =>
  <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(Effect.service(WatchedAttempt), attempt =>
      attempt === undefined
        ? work
        : Effect.acquireUseRelease(
            Effect.sync(() => {
              attempt[kind] += 1
            }),
            () => work,
            () =>
              Effect.flatMap(Clock.currentTimeMillis, now =>
                Effect.sync(() => {
                  attempt[kind] -= 1

                  if (attempt.running === 0 && attempt.preparing === 0) attempt.idleSince = now
                })
              )
          )
    )

/**
 * Runs `work` as a step that prepares the watched attempt's checks, if any, such as a checkout or image pull: bounded by
 * its own timeout, it keeps the attempt from reading as stalled however long it takes.
 */
export const preparing = counting('preparing')

export const makeChecksUnderWay = (options?: { readonly idleLimit?: Duration.Input }): ChecksUnderWay => {
  const idleLimit = Duration.toMillis(Duration.fromInputUnsafe(options?.idleLimit ?? checksIdleLimit))
  const latest = new Map<string, Attempt>()

  return {
    watching: workUnitId => execution =>
      Effect.acquireUseRelease(
        Effect.map(Clock.currentTimeMillis, now => {
          const attempt: Attempt = { running: 0, preparing: 0, idleSince: now }

          latest.set(workUnitId, attempt)

          return attempt
        }),
        attempt => Effect.provideService(execution, WatchedAttempt, attempt),
        attempt =>
          Effect.sync(() => {
            if (latest.get(workUnitId) === attempt) latest.delete(workUnitId)
          })
      ),
    running: counting('running'),
    state: workUnitId =>
      Effect.flatMap(Clock.currentTimeMillis, now =>
        Effect.sync((): ChecksState => {
          const attempt = latest.get(workUnitId)

          if (attempt === undefined) return 'unwatched'

          if (attempt.running > 0) return 'running'

          if (attempt.preparing > 0) return 'preparing'

          return now - attempt.idleSince > idleLimit ? 'stalled' : 'idle'
        })
      )
  }
}

/**
 * Whether a Work Unit's checks run, read afresh on each call: a running check must have a process on the host, and a
 * stalled Work Unit runs none.
 */
export const checksRunningOf =
  (checks: ChecksUnderWay, processRunning: (workUnitId: string) => Effect.Effect<boolean>) =>
  (workUnitId: string): Effect.Effect<boolean> =>
    Effect.flatMap(checks.state(workUnitId), state =>
      state === 'running' ? processRunning(workUnitId) : Effect.succeed(state !== 'stalled')
    )
