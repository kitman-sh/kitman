import { hmacSha256, timingSafeEqualText } from '@kitman/core/crypto'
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
  runnerId,
  noteKey
}: {
  readonly engine: EngineValue
  readonly runnerId: string
  /** Signs what the Runner notes in them. The same for each of its processes, and never in an Environment. */
  readonly noteKey: string
}) => {
  const inUse = new Set<string>()
  const leaving = new Set<string>()

  const signatureOf = (environment: string, text: string) => hmacSha256(noteKey, `${environment}:${text}`, 'base64url')

  const isUnused = ({ id }: { readonly id: string }) => !inUse.has(id)

  /** Deletes one that is in use, which it then no longer is. */
  const remove = (environment: string) =>
    engine.remove(environment).pipe(
      Effect.catch(({ message }) =>
        Effect.logWarning('check_environment_not_removed', { environment, reason: message })
      ),
      Effect.ensuring(Effect.sync(() => inUse.delete(environment)))
    )

  /** Ends the use of one, unless it was removed before. */
  const release = (workUnitId: string, environment: string, exit: Exit.Exit<unknown, unknown>) =>
    Effect.suspend(() => {
      if (!inUse.has(environment)) return Effect.void

      return leaving.has(workUnitId) || engineAway(exit)
        ? Effect.sync(() => void inUse.delete(environment))
        : remove(environment)
    })

  return {
    /** `text` as a note that `signed` takes for this Runner's own: what runs in an Environment can write notes too. */
    sign: (environment: string, text: string) => `${signatureOf(environment, text)} ${text}`,
    /** The text of a note this Runner signed for `environment`; undefined for any other. */
    signed: (environment: string, note: string) => {
      const end = note.indexOf(' ')
      const text = note.slice(end + 1)

      return end > 0 && timingSafeEqualText(note.slice(0, end), signatureOf(environment, text)) ? text : undefined
    },
    /** Those an earlier attempt at a Work Unit left, as another begins, in use as those of `using` are. */
    leftBy: (workUnitId: string) =>
      Effect.uninterruptibleMask(restore =>
        Effect.gen(function* () {
          leaving.delete(workUnitId)
          const found = (yield* restore(engine.list({ runnerId, kind: 'check', workUnitId }))).filter(isUnused)

          for (const { id } of found) inUse.add(id)
          yield* Effect.addFinalizer(exit =>
            Effect.forEach(found, ({ id }) => release(workUnitId, id, exit), { discard: true })
          )

          return found
        })
      ),
    remove,
    /**
     * Uses the Environment `acquire` gives for a Work Unit until the scope ends, which deletes it, unless the work is
     * left or the Engine is away.
     */
    using: <E, R>(workUnitId: string, acquire: Effect.Effect<string, E, R>) =>
      Effect.acquireRelease(
        Effect.tap(acquire, environment => Effect.sync(() => inUse.add(environment))),
        (environment, exit) => release(workUnitId, environment, exit)
      ),
    /** Leaves a Work Unit's Environment running when its execution ends, for whoever claims the Work Unit next. */
    leave: (workUnitId: string) => Effect.sync(() => void leaving.add(workUnitId)),
    /** Deletes the unused ones that no Runner will carry on in, by who holds their Work Units. */
    sweep: <E, R>(holdsOf: (workUnitIds: readonly string[]) => Effect.Effect<readonly WorkUnitHold[], E, R>) =>
      Effect.gen(function* () {
        const found = (yield* engine.list({ runnerId, kind: 'check' })).filter(isUnused)

        if (found.length === 0) return
        const holds = yield* holdsOf([...new Set(found.flatMap(({ work }) => work.workUnitId ?? []))])

        yield* Effect.forEach(
          found.filter(({ work }) => isAbandoned(holds.find(hold => hold.workUnitId === work.workUnitId))),
          // A claim may have taken it up since.
          ({ id }) =>
            Effect.suspend(() => {
              if (inUse.has(id)) return Effect.void
              // An attempt that begins meanwhile passes it over.
              inUse.add(id)

              return remove(id)
            }),
          { concurrency: 'unbounded', discard: true }
        )
      })
  }
}
