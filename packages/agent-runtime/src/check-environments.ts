import { hmacSha256, timingSafeEqualText } from '@kitman/core/crypto'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import type { WorkUnitHold } from '@kitman/core'
import { CheckEnvironmentLost, type CheckEnvironmentKind, checkEnvironmentKinds } from './check-environment'
import type { EngineValue, Environment } from './environment/engine'
import { environmentRuns } from './environment/engine-pause'
import { testVmTime } from './kvm-host'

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

/** Whether a later attempt carries on in an Environment of `kind`; work of any other kind starts over. */
const isCarriedOn = (kind: Environment['work']['kind']) => kind === 'check'

const isTestVm = ({ work }: Environment) => work.kind === 'other' && work.workUnitId === undefined

/**
 * The Environments of a Runner's checks and commands. Those of checks outlive the process that made them. One process has
 * one of these.
 */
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
  /** The Work Units an Environment is being made for: the Engine may list one before `inUse` has it. */
  const making = new Set<string>()
  /** When a sweep first found each test VM: this process's own, or one of `kitman runner doctor`, may still be in use. */
  let testVmsSince: ReadonlyMap<string, number> = new Map()

  const signatureOf = (environment: string, text: string) => hmacSha256(noteKey, `${environment}:${text}`, 'base64url')

  const isUnused = ({ id, work }: Environment) =>
    !inUse.has(id) && (work.workUnitId === undefined || !making.has(work.workUnitId))

  /** Whether an execution that ends with `exit` leaves its Work Unit's checks running. */
  const isLeft = (workUnitId: string, exit: Exit.Exit<unknown, unknown>) => leaving.has(workUnitId) || engineAway(exit)

  /** Deletes one that is in use, which it then no longer is. */
  const remove = (environment: string) =>
    engine.remove(environment).pipe(
      Effect.catch(({ message }) =>
        Effect.logWarning('check_environment_not_removed', { environment, reason: message })
      ),
      Effect.ensuring(Effect.sync(() => inUse.delete(environment)))
    )

  /** Ends the use of one, unless it was removed before. */
  const release = (
    { workUnitId, kind }: { readonly workUnitId: string; readonly kind: CheckEnvironmentKind },
    environment: string,
    exit: Exit.Exit<unknown, unknown>
  ) =>
    Effect.suspend(() => {
      if (!inUse.has(environment)) return Effect.void

      return isCarriedOn(kind) && isLeft(workUnitId, exit)
        ? Effect.sync(() => void inUse.delete(environment))
        : remove(environment)
    })

  const removeUnused = (found: readonly Environment[]) =>
    Effect.forEach(
      found,
      environment =>
        Effect.suspend(() => {
          // A claim may have taken it up since.
          if (!isUnused(environment)) return Effect.void
          // An attempt that begins meanwhile passes it over.
          inUse.add(environment.id)

          return remove(environment.id)
        }),
      { concurrency: 'unbounded', discard: true }
    )

  /** The test VMs of `found` whose test was cut off, so nothing else removes them. */
  const leftTestVms = (found: readonly Environment[]) =>
    Effect.map(Clock.currentTimeMillis, now => {
      const testVms = found.filter(isTestVm)
      testVmsSince = new Map(testVms.map(({ id }) => [id, testVmsSince.get(id) ?? now]))

      return testVms.filter(({ id }) => now - (testVmsSince.get(id) ?? now) >= Duration.toMillis(testVmTime))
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
            Effect.forEach(found, ({ id }) => release({ workUnitId, kind: 'check' }, id, exit), { discard: true })
          )

          return found
        })
      ),
    /** The Work Units whose checks an earlier process left running, which no attempt has taken up yet. */
    unclaimed: Effect.map(engine.list({ runnerId, kind: 'check' }), found => [
      ...new Set(
        found.flatMap(environment =>
          environmentRuns(environment) && isUnused(environment) ? (environment.work.workUnitId ?? []) : []
        )
      )
    ]),
    remove,
    isLeft,
    /**
     * Uses the Environment `acquire` gives for a Work Unit until the scope ends, which deletes it, unless it is for
     * checks and the work is left or the Engine is away.
     */
    using: <E, R>(
      work: { readonly workUnitId: string; readonly kind: CheckEnvironmentKind },
      acquire: Effect.Effect<string, E, R>
    ) =>
      Effect.acquireRelease(
        Effect.suspend(() => {
          making.add(work.workUnitId)

          return acquire
        }).pipe(
          Effect.tap(environment => Effect.sync(() => inUse.add(environment))),
          Effect.ensuring(Effect.sync(() => making.delete(work.workUnitId)))
        ),
        (environment, exit) => release(work, environment, exit)
      ),
    /** Leaves a Work Unit's Environment running when its execution ends, for whoever claims the Work Unit next. */
    leave: (workUnitId: string) => Effect.sync(() => void leaving.add(workUnitId)),
    /**
     * Deletes the unused ones that no Runner will carry on in, those of checks by who holds their Work Units, and the
     * test VMs that outlived their test.
     */
    sweep: <E, R>(holdsOf: (workUnitIds: readonly string[]) => Effect.Effect<readonly WorkUnitHold[], E, R>) =>
      Effect.gen(function* () {
        const listed = yield* engine.list({ runnerId })
        yield* removeUnused(yield* leftTestVms(listed))

        const found = listed.filter(
          environment => checkEnvironmentKinds.some(kind => kind === environment.work.kind) && isUnused(environment)
        )

        yield* removeUnused(found.filter(({ work }) => !isCarriedOn(work.kind)))
        const carriedOn = found.filter(({ work }) => isCarriedOn(work.kind))

        if (carriedOn.length === 0) return
        const holds = yield* holdsOf([...new Set(carriedOn.flatMap(({ work }) => work.workUnitId ?? []))])

        yield* removeUnused(
          carriedOn.filter(({ work }) => isAbandoned(holds.find(hold => hold.workUnitId === work.workUnitId)))
        )
      })
  }
}
