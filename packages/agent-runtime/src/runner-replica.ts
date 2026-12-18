import type {
  AttemptTokens,
  ProgramCrash,
  WorkUnit,
  WorkUnitClaimInput,
  WorkUnitClaimResult,
  WorkUnitCompletion,
  WorkUnitHeartbeatResult,
  WorkUnitLeaseInput,
  WorkUnitOutcome
} from '@kitman/core'
import { createId } from '@kitman/core/id'
import * as RuntimeType from '@kitman/core/runtime-type'
import { WorkAvailable, type RunnerSignal } from '@kitman/live/rpc/runner'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FiberSet from 'effect/FiberSet'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Schedule from 'effect/Schedule'
import * as Semaphore from 'effect/Semaphore'

/** How the replica treats a failed control-plane call: only `transient` is retried. */
export type ControlFailureKind = 'transient' | 'unauthorized' | 'stale_lease' | 'rejected'

export function controlFailureKind(error: Error): ControlFailureKind {
  const status = 'status' in error ? error.status : undefined
  const code = 'code' in error ? error.code : undefined

  if (code === 'stale_lease' || status === 409) return 'stale_lease'

  if (status === 401 || status === 403) return 'unauthorized'

  if (!RuntimeType.isNumber(status) || status === 408 || status === 429 || status >= 500) return 'transient'

  return 'rejected'
}

/** Tagged failures keep transport faults distinct from a completed work outcome. */
class RunnerReplicaError extends Data.TaggedError('RunnerReplicaError')<{
  readonly operation: 'claim' | 'heartbeatReplica' | 'heartbeatWork' | 'execute' | 'complete' | 'release'
  readonly kind: ControlFailureKind
  readonly cause: Error
}> {
  override get message() {
    return `${this.operation} failed (${this.kind})`
  }
}

/** A durable control-plane cancellation is a completed outcome, not a lease failure. */
export class RunnerReplicaCancellation extends Data.TaggedError('RunnerReplicaCancellation') {
  override get message() {
    return 'Cancellation requested'
  }
}

/** What a Harness spent in a run of a Work Unit, and the model its session named. */
export type HarnessSpend = { readonly tokens: AttemptTokens; readonly ranModel?: string }

type DeferredWork = {
  readonly status: 'deferred'
  readonly crashed?: ProgramCrash
  readonly tokens?: AttemptTokens
  readonly ranModel?: string
}

export type WorkExecutor = {
  /**
   * Deferred means this runner gives the claimed unit back for now, such as a Step parked on a Question; release it
   * unchanged, saying it `crashed` when its program did. Settled means the control plane already recorded the outcome
   * (the agent submitted its Output); report only what its Harness spent.
   */
  readonly execute: (
    work: WorkUnit
  ) => Effect.Effect<
    | WorkUnitOutcome
    | DeferredWork
    | { readonly status: 'settled'; readonly tokens?: AttemptTokens; readonly ranModel?: string },
    Error
  >
  /** Takes what the Work Unit's last run spent, for a run cut off before it returned. */
  readonly spent?: (workUnitId: string) => Effect.Effect<HarnessSpend | undefined>
  /** Stops every process the Work Unit started; runs once its slot is done with it, however it ended. */
  readonly reap?: (work: WorkUnit) => Effect.Effect<void>
  /**
   * False while the Work Unit runs no check process it should, or has run none for too long. Asked afresh periodically
   * and as the Runner reaches the API again: an execution that has not returned while it stays false is taken as hung,
   * and its slot freed.
   */
  readonly checksRunning?: (work: WorkUnit) => Effect.Effect<boolean>
}

/**
 * Settles a Work Unit that failed to execute, from an error or a defect, as failed. Released instead, it would be
 * offered again with nothing counted and keep the head of the queue.
 */
export const failedWhenUnrun =
  (label: string) =>
  <A, E extends Error, R>(execution: Effect.Effect<A, E, R>) => {
    const failed = (message: string) =>
      Effect.as(Effect.logError(`runner_${label.toLowerCase().replaceAll(' ', '_')}_error`, message), {
        status: 'failed' as const,
        failureSummary: `Runner ${label} failed: ${message}`.slice(0, 4_000)
      })

    return execution.pipe(
      Effect.catch(error => failed(error.message)),
      Effect.catchDefect(defect => failed(defect instanceof Error ? defect.message : String(defect)))
    )
  }

/** What a claim asks of the control plane besides a slot's work. */
export type ClaimOptions = Pick<WorkUnitClaimInput, 'takesVerifications' | 'takesAgentSteps' | 'heldOnly'>

export type RunnerReplicaControl = {
  /** The idempotency key stays stable if this claim retries after a lost reply. */
  readonly claim: (idempotencyKey: string, options?: ClaimOptions) => Effect.Effect<WorkUnitClaimResult, Error>
  readonly heartbeatReplica: () => Effect.Effect<void, Error>
  /** Resolves `{ settled: true }` once the control plane has recorded the Work Unit's outcome. */
  readonly heartbeatWork: (
    workUnitId: string,
    lease: WorkUnitLeaseInput
  ) => Effect.Effect<WorkUnitHeartbeatResult | void, Error>
  readonly complete: (completion: WorkUnitCompletion) => Effect.Effect<void, Error>
  readonly release: (
    workUnitId: string,
    lease: WorkUnitLeaseInput,
    crashed?: ProgramCrash,
    /** What a parked or settled agent Step's Harness spent before it was given back. */
    tokens?: AttemptTokens,
    /** The model that Harness ran. */
    ranModel?: string
  ) => Effect.Effect<void, Error>
  /** Runs once this slot is done with the Work Unit it claimed, however that work ended. */
  readonly finished?: () => Effect.Effect<void>
}

type WorkStop = 'lost' | 'canceled'

/**
 * Pushed signals, shared by a replica's slots. An idle slot waits for work to be signalled instead of polling,
 * and a running Work Unit stops when its lease is revoked, it settles, or it is canceled.
 */
export type ReplicaSignals = {
  readonly push: (signal: RunnerSignal) => Effect.Effect<void>
  /** How many work signals have arrived; a slot waits for one later than what it last saw. */
  readonly generation: Effect.Effect<number>
  readonly workSignalledAfter: (generation: number) => Effect.Effect<void>
  readonly stopped: (workUnitId: string) => Effect.Effect<WorkStop>
  /** Steers pushed for a Work Unit's live Session, each once. */
  readonly steers: (workUnitId: string) => {
    readonly next: Effect.Effect<SteerNote>
    readonly undelivered: Effect.Effect<readonly SteerNote[]>
  }
  /** Waits for the Work Unit's agent to record a SessionUpdate after the last wait ended. */
  readonly sessionUpdated: (workUnitId: string) => Effect.Effect<void>
  readonly forget: (workUnitId: string) => Effect.Effect<void>
  /** Records that the Runner listens to the API again after its connection dropped. */
  readonly reconnected: Effect.Effect<void>
  /** Waits for the next reconnection recorded after the wait began. */
  readonly nextReconnect: Effect.Effect<void>
}

type SteerNote = { readonly messageId: string; readonly text: string }

type Mailbox = {
  readonly notes: SteerNote[]
  readonly seen: Set<string>
  arrived: Deferred.Deferred<void>
  updated: Deferred.Deferred<void>
}

export const makeReplicaSignals: Effect.Effect<ReplicaSignals> = Effect.sync(() => {
  let generation = 0
  let nextWork = Deferred.makeUnsafe<void>()
  let reconnect = Deferred.makeUnsafe<void>()
  const stops = new Map<string, Deferred.Deferred<WorkStop>>()
  const mailboxes = new Map<string, Mailbox>()

  const mailboxFor = (workUnitId: string) => {
    const existing = mailboxes.get(workUnitId)

    if (existing !== undefined) return existing

    const created: Mailbox = {
      notes: [],
      seen: new Set(),
      arrived: Deferred.makeUnsafe<void>(),
      updated: Deferred.makeUnsafe<void>()
    }

    mailboxes.set(workUnitId, created)

    return created
  }

  const nextSteer = (workUnitId: string): Effect.Effect<SteerNote> =>
    Effect.suspend(() => {
      const mailbox = mailboxFor(workUnitId)
      const note = mailbox.notes.shift()

      if (note !== undefined) return Effect.succeed(note)

      if (Deferred.isDoneUnsafe(mailbox.arrived)) mailbox.arrived = Deferred.makeUnsafe<void>()

      return Effect.andThen(Deferred.await(mailbox.arrived), nextSteer(workUnitId))
    })

  const stopFor = (workUnitId: string) => {
    const existing = stops.get(workUnitId)

    if (existing !== undefined) return existing
    const created = Deferred.makeUnsafe<WorkStop>()
    stops.set(workUnitId, created)

    return created
  }

  const workSignalledAfter = (seen: number): Effect.Effect<void> =>
    Effect.suspend(() => (generation > seen ? Effect.void : Deferred.await(nextWork)))

  return {
    push: signal =>
      Effect.sync(() => {
        const stop = (workUnitId: string, kind: WorkStop) =>
          Deferred.doneUnsafe(stopFor(workUnitId), Exit.succeed(kind))

        Match.valueTags(signal, {
          WorkAvailable: () => {
            generation += 1
            const signalled = nextWork
            nextWork = Deferred.makeUnsafe<void>()
            Deferred.doneUnsafe(signalled, Exit.void)
          },
          LeaseRevoked: ({ workUnitId }) => stop(workUnitId, 'lost'),
          Settled: ({ workUnitId }) => stop(workUnitId, 'lost'),
          Canceled: ({ workUnitId }) => stop(workUnitId, 'canceled'),
          // The Runner's checkouts handle this one.
          RunSettled: () => undefined,
          Steer: ({ workUnitId, messageId, text }) => {
            const mailbox = mailboxFor(workUnitId)

            if (mailbox.seen.has(messageId)) return
            mailbox.seen.add(messageId)
            mailbox.notes.push({ messageId, text })
            Deferred.doneUnsafe(mailbox.arrived, Exit.void)
          },
          SessionUpdated: ({ workUnitId }) => Deferred.doneUnsafe(mailboxFor(workUnitId).updated, Exit.void),
          // The Runner's updater handles this one.
          UpdateAvailable: () => undefined
        })
      }),
    generation: Effect.sync(() => generation),
    workSignalledAfter,
    stopped: workUnitId => Effect.suspend(() => Deferred.await(stopFor(workUnitId))),
    steers: workUnitId => ({
      next: nextSteer(workUnitId),
      undelivered: Effect.sync(() => mailboxFor(workUnitId).notes.splice(0))
    }),
    sessionUpdated: workUnitId =>
      Effect.suspend(() => {
        const mailbox = mailboxFor(workUnitId)

        return Effect.andThen(
          Deferred.await(mailbox.updated),
          Effect.sync(() => {
            mailbox.updated = Deferred.makeUnsafe<void>()
          })
        )
      }),
    forget: workUnitId =>
      Effect.sync(() => {
        stops.delete(workUnitId)
        mailboxes.delete(workUnitId)
      }),
    reconnected: Effect.sync(() => {
      const recorded = reconnect
      reconnect = Deferred.makeUnsafe<void>()
      Deferred.doneUnsafe(recorded, Exit.void)
    }),
    nextReconnect: Effect.suspend(() => Deferred.await(reconnect))
  }
})

type RunReplicaResult =
  | { readonly status: 'idle' }
  | { readonly status: 'deferred' }
  | { readonly status: 'completed'; readonly workUnitId: string }

const leaseInput = (work: WorkUnit): WorkUnitLeaseInput => ({
  leaseOwnerId: work.lease.leaseOwnerId,
  runnerReplicaId: work.lease.runnerReplicaId,
  leaseId: work.lease.leaseId,
  attempt: work.lease.attempt,
  fencingToken: work.lease.fencingToken,
  capacitySlot: work.lease.capacitySlot
})

function heartbeatInterval(work: WorkUnit) {
  const leasedFor = Date.parse(work.lease.leaseExpiresAt) - Date.parse(work.lease.lastHeartbeatAt)

  // The lease timestamps come from the server; retain a small valid interval
  // if an older server sent an invalid projection.
  return Duration.millis(Math.max(1_000, Math.floor(leasedFor / 2)))
}

const releaseTimeout = '5 seconds'

/**
 * How long a slot waits for work whose lease ended to stop, then again once its processes are reaped, before it frees
 * itself anyway: work that never stops must not hold the slot.
 */
const leaseEndedStopGrace = Duration.seconds(30)

/** How often a Work Unit is asked whether its checks still run, besides at each reconnection. */
const checksProbeInterval = Duration.seconds(30)

/** How long a Work Unit's checks may stay gone before it is taken as hung. */
const checksGoneGrace = Duration.seconds(30)

const retryTransient = <Value, E extends RunnerReplicaError | RunnerReplicaCancellation>(
  effect: Effect.Effect<Value, E>
) =>
  effect.pipe(
    Effect.retry({
      times: 3,
      while: error => error instanceof RunnerReplicaError && error.kind === 'transient',
      schedule: Schedule.exponential(Duration.millis(100)).pipe(Schedule.jittered)
    })
  )

/** One scoped replica iteration.  The caller owns the outer Runtime boundary. */
export function runReplica(
  control: RunnerReplicaControl,
  executor: WorkExecutor,
  signals?: ReplicaSignals
): Effect.Effect<RunReplicaResult, RunnerReplicaError | RunnerReplicaCancellation> {
  const call = <Value>(operation: RunnerReplicaError['operation'], effect: () => Effect.Effect<Value, Error>) =>
    retryTransient(
      Effect.suspend(effect).pipe(
        Effect.mapError(cause =>
          cause instanceof RunnerReplicaCancellation
            ? cause
            : new RunnerReplicaError({ operation, kind: controlFailureKind(cause), cause })
        )
      )
    )

  return Effect.scoped(
    Effect.gen(function* () {
      const idempotencyKey = createId()
      const claimed = yield* call('claim', () => control.claim(idempotencyKey))
      const work = claimed.workUnit

      if (work === undefined) return { status: 'idle' } as const

      const lease = leaseInput(work)

      // A renewal that goes through after one failed to reach the API is a reconnection.
      let renewalFailed = false
      let renewedAfterFailure = Deferred.makeUnsafe<void>()

      const renew = call('heartbeatWork', () =>
        control.heartbeatWork(work.id, lease).pipe(
          Effect.tapError(error =>
            Effect.sync(() => {
              if (controlFailureKind(error) === 'transient') renewalFailed = true
            })
          )
        )
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (!renewalFailed) return
            renewalFailed = false
            Deferred.doneUnsafe(renewedAfterFailure, Exit.void)
          })
        )
      )

      const nextReconnect = Effect.raceFirst(
        Effect.suspend(() => {
          const awaited = renewedAfterFailure

          return Effect.andThen(
            Deferred.await(awaited),
            Effect.sync(() => {
              if (renewedAfterFailure === awaited) renewedAfterFailure = Deferred.makeUnsafe<void>()
            })
          )
        }),
        signals?.nextReconnect ?? Effect.never
      )

      // Effect's Clock keeps this deterministic under TestClock. The interval
      // is derived from the server-issued lease rather than a local timeout.
      const workHeartbeat = Effect.sleep(heartbeatInterval(work)).pipe(
        Effect.andThen(renew),
        Effect.repeat({ until: heartbeat => heartbeat?.settled === true }),
        Effect.as({ status: 'settled' as const })
      )

      const checksRunning = executor.checksRunning

      const checksGone =
        checksRunning === undefined
          ? Effect.succeed(false)
          : Effect.suspend(() => Effect.map(checksRunning(work), running => !running))

      const hungWithoutChecks =
        checksRunning === undefined
          ? Effect.never
          : Effect.gen(function* () {
              while (true) {
                yield* nextReconnect.pipe(
                  Effect.timeoutOrElse({ duration: checksProbeInterval, orElse: () => Effect.void })
                )

                if (!(yield* checksGone)) continue
                yield* Effect.sleep(checksGoneGrace)

                if (!(yield* checksGone)) continue
                yield* Effect.logWarning('runner_work_checks_gone', { workUnitId: work.id })

                const givenBack: DeferredWork = { status: 'deferred' }

                return givenBack
              }
            })

      // A pushed stop ends the work at once: a lost lease reports nothing, a cancellation is reported.
      const pushedStop =
        signals === undefined
          ? Effect.never
          : signals.stopped(work.id).pipe(
              Effect.flatMap(stop =>
                stop === 'canceled'
                  ? Effect.fail(new RunnerReplicaCancellation())
                  : Effect.succeed({ status: 'settled' as const })
              ),
              Effect.ensuring(signals.forget(work.id))
            )

      let completed = false
      let leaseLost = false
      let crashed: ProgramCrash | undefined
      let tokens: AttemptTokens | undefined
      let ranModel: string | undefined

      const takeSpent = executor.spent?.(work.id) ?? Effect.undefined

      const reap = executor.reap?.(work) ?? Effect.void

      // Work whose lease ended is interrupted, then has its processes reaped, so it ends where it hangs on one.
      const endWork = (execution: Fiber.Fiber<unknown, unknown>) =>
        Effect.gen(function* () {
          const stopped = yield* Fiber.interrupt(execution).pipe(Effect.timeoutOption(leaseEndedStopGrace))

          if (Option.isNone(stopped)) yield* Effect.logWarning('runner_work_unstopped', { workUnitId: work.id })
          yield* reap

          if (Option.isSome(stopped)) return
          const ended = yield* Fiber.await(execution).pipe(Effect.timeoutOption(leaseEndedStopGrace))

          if (Option.isNone(ended)) yield* Effect.logError('runner_work_abandoned', { workUnitId: work.id })
        })

      return yield* Effect.gen(function* () {
        // Lease renewal supervises execution: a renewal that fails for good, or a pushed stop, ends the executor's
        // work before it acts under a stale lease.
        const raced = yield* Effect.uninterruptibleMask(restore =>
          Effect.flatMap(
            restore(executor.execute(work)).pipe(
              Effect.mapError(cause => new RunnerReplicaError({ operation: 'execute', kind: 'rejected', cause })),
              Effect.forkDetach({ startImmediately: true })
            ),
            execution =>
              restore(
                Effect.raceFirst(
                  Fiber.join(execution),
                  Effect.raceFirst(workHeartbeat, Effect.raceFirst(pushedStop, hungWithoutChecks))
                )
              ).pipe(
                // A stopping Runner waits for its work to stop.
                Effect.onInterrupt(() => Fiber.interrupt(execution)),
                Effect.ensuring(endWork(execution))
              )
          )
        ).pipe(
          Effect.catchIf(
            error => error instanceof RunnerReplicaCancellation,
            () => Effect.succeed({ status: 'canceled' as const, failureSummary: 'Cancellation requested' })
          )
        )

        const cutOff = yield* takeSpent
        const outcome = 'tokens' in raced || cutOff === undefined ? raced : { ...raced, ...cutOff }

        if (outcome.status === 'deferred') {
          crashed = outcome.crashed
          tokens = outcome.tokens
          ranModel = outcome.ranModel

          return { status: 'deferred' } as const
        }

        // What a settled unit's Harness spent goes back with its lease, which Kitman refuses for anything else.
        if (outcome.status === 'settled') {
          tokens = 'tokens' in outcome ? outcome.tokens : undefined
          ranModel = 'ranModel' in outcome ? outcome.ranModel : undefined
          completed = tokens === undefined && ranModel === undefined

          return { status: 'completed', workUnitId: work.id } as const
        }

        // Released with the lease if the Runner stops before the completion is acknowledged, unless its Harness never ran.
        if (
          outcome.status !== 'failed' ||
          (outcome.harnessHold?.reason !== 'failed_to_start' && outcome.harnessStarted !== false)
        ) {
          tokens = 'tokens' in outcome ? outcome.tokens : undefined
          ranModel = 'ranModel' in outcome ? outcome.ranModel : undefined
        }

        yield* call('complete', () =>
          control.complete({
            workUnitId: work.id,
            lease,
            idempotencyKey: `${work.id}:${lease.fencingToken}`,
            outcome
          })
        )
        completed = true

        return { status: 'completed', workUnitId: work.id } as const
      }).pipe(
        Effect.tapError(error =>
          Effect.sync(() => {
            leaseLost =
              error instanceof RunnerReplicaError && error.operation !== 'execute' && error.kind !== 'transient'
          })
        ),
        Effect.ensuring(
          Effect.suspend(() =>
            completed || leaseLost
              ? Effect.void
              : Effect.gen(function* () {
                  // An interrupted Runner left before reading what the cut-off Harness spent.
                  const cutOff = tokens === undefined && ranModel === undefined ? yield* takeSpent : undefined

                  yield* call('release', () =>
                    control.release(work.id, lease, crashed, cutOff?.tokens ?? tokens, cutOff?.ranModel ?? ranModel)
                  )
                }).pipe(
                  // A call waits for the API to come back, and a Runner stopped while it is away must still exit;
                  // a release that does not happen leaves the lease to expire.
                  Effect.timeout(releaseTimeout),
                  Effect.catch(error => Effect.logWarning('runner_release_failed', error.message))
                )
          )
        ),
        Effect.ensuring(Effect.asVoid(takeSpent)),
        Effect.ensuring(control.finished?.() ?? Effect.void)
      )
    })
  )
}

/** How often a replica looks whether its concurrency allows a slot to look for work beside its busy ones. */
const ConcurrencyRecheck = Duration.seconds(1)

/** How a slot started for work tells its replica when it is busy, and whether it should stop. */
type SlotDemand = {
  readonly claiming: (control: RunnerReplicaControl) => RunnerReplicaControl
  readonly free: Effect.Effect<void>
  /** It is past the concurrency, or the other slots' work already fills it. */
  readonly past: Effect.Effect<boolean>
  /** Another slot is idle too. */
  readonly spare: Effect.Effect<boolean>
  /** Its last claim could take new work, so finding none means none waits. */
  readonly offeredNew: Effect.Effect<boolean>
}

/** How long an idle slot waits for a pushed signal before it claims anyway. */
const IdleRecheck = Duration.seconds(60)

const idleBackoff = (idleIterations: number) => Duration.millis(Math.min(1_000 * 2 ** idleIterations, 30_000))

/** The permits for the Verifications one Runner process runs at once, as many as its verification concurrency. */
export type VerificationPermits = {
  /**
   * Every permit is held, or an isolated Verification waits or runs, or host pressure holds Verifications back: this
   * process takes no Verifications now.
   */
  readonly full: Effect.Effect<boolean>
  /** An isolated Verification waits or runs: this process claims no new work of any kind. */
  readonly isolating: Effect.Effect<boolean>
  /** Takes a permit for a claim that may take a Verification, when one is free. */
  readonly take: Effect.Effect<VerificationPermit | undefined>
  /** Wakes queued waiters (for example, when host backpressure subsides). */
  readonly notify: Effect.Effect<void>
  /** Waits for a permit (respecting `verificationConcurrency`, isolated Verifications, and host backpressure), runs `work`, then releases it. */
  readonly withPermit: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /** Runs a Verification or agent Step beside others; it waits while an isolated Verification waits or runs. */
  readonly shared: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /**
   * Runs a Verification alone: it waits for the Verifications and agent Steps running to end, and none starts or is
   * claimed until it ends.
   */
  readonly isolated: <A, E, R>(verification: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

/** A permit `take` gave a claim; it ends once, by `give` or `untake`. */
export type VerificationPermit = {
  /** The Verification the claim took has stopped. */
  readonly give: Effect.Effect<void>
  /**
   * The claim took no Verification. `stillWaits` when it took other work, so a Verification may still wait: the hold
   * this permit ended goes on.
   */
  readonly untake: (stillWaits: boolean) => Effect.Effect<void>
}

export type VerificationPermitOptions = {
  /** Host pressure holds every Verification back, with no bound. */
  readonly paused?: Effect.Effect<boolean>
  /** How many Verifications start at once under host pressure, fewer than the cap. */
  readonly throttle?: Effect.Effect<number>
  /** A Verification the throttle holds back this long takes the next permit the cap leaves. */
  readonly holdLimit?: Duration.Input
}

/** When the throttle first held back a Verification, or a claim that might have taken one. */
type Hold = { since: number | undefined }

type Room =
  | { readonly kind: 'none' }
  | { readonly kind: 'free' }
  | { readonly kind: 'overdue' }
  | { readonly kind: 'heldBack'; readonly overdueIn: number }

export const verificationPermits = (
  cap: Effect.Effect<number>,
  options?: VerificationPermitOptions
): VerificationPermits => {
  let held = 0
  let running = 0
  let isolating = 0
  // The hold of the claims the throttle refused; a permit that serves it carries it until its claim settles.
  let claimHold: Hold = { since: undefined }
  let changed = Deferred.makeUnsafe<void>()
  const oneAlone = Semaphore.makeUnsafe(1)
  const isPaused = options?.paused ?? Effect.succeed(false)
  const throttle = options?.throttle ?? cap
  const holdLimit = Duration.toMillis(options?.holdLimit ?? Duration.infinity)

  // Records when the throttle first held `hold` back, so it is overdue `holdLimit` later however often it wakes.
  const look = <A>(hold: Hold, then: (found: Room) => A): Effect.Effect<A> =>
    Effect.map(Effect.all([cap, isPaused, throttle, Clock.currentTimeMillis]), ([limit, paused, throttled, now]) => {
      if (isolating > 0 || held >= limit || paused) return then({ kind: 'none' })

      if (held < throttled) return then({ kind: 'free' })

      hold.since ??= now
      const overdueIn = hold.since + holdLimit - now

      return then(overdueIn <= 0 ? { kind: 'overdue' } : { kind: 'heldBack', overdueIn })
    })

  const change = Effect.sync(() => {
    const signalled = changed
    changed = Deferred.makeUnsafe<void>()
    Deferred.doneUnsafe(signalled, Exit.void)
  })

  // Waits in the interruptible part, so a revoked lease or a stopping Runner interrupts a waiting Work Unit at once.
  const until = (ready: () => boolean): Effect.Effect<void> =>
    Effect.suspend(() => (ready() ? Effect.void : Effect.andThen(Deferred.await(changed), until(ready))))

  const shared = <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        if (isolating > 0) return false
        running += 1

        return true
      }),
      entered =>
        entered
          ? work
          : Effect.andThen(
              until(() => isolating === 0),
              shared(work)
            ),
      entered =>
        entered
          ? Effect.andThen(
              Effect.sync(() => (running -= 1)),
              change
            )
          : Effect.void
    )

  const release = Effect.andThen(
    Effect.sync(() => (held -= 1)),
    change
  )

  const enter = (hold: Hold) =>
    look(hold, found => {
      if (found.kind !== 'free' && found.kind !== 'overdue') return false
      held += 1

      return true
    })

  // A held-back Verification also wakes when its hold runs out.
  const waitForPermit = (hold: Hold): Effect.Effect<void> =>
    Effect.flatten(
      look(hold, found => {
        switch (found.kind) {
          case 'free':
          case 'overdue':
            return Effect.void
          case 'none':
            return Deferred.await(changed)
          case 'heldBack':
            return Number.isFinite(found.overdueIn)
              ? Effect.race(Deferred.await(changed), Effect.sleep(Duration.millis(found.overdueIn)))
              : Deferred.await(changed)
        }
      })
    )

  const withHold = <A, E, R>(hold: Hold, work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      enter(hold),
      entered => (entered ? work : Effect.andThen(waitForPermit(hold), withHold(hold, work))),
      entered => (entered ? release : Effect.void)
    )

  const permit = (served: Hold): VerificationPermit => {
    let ended = false

    const end = (andThen: () => void) =>
      Effect.suspend(() => {
        if (ended) return Effect.void
        ended = true
        andThen()

        return release
      })

    return {
      give: end(() => undefined),
      untake: stillWaits =>
        end(() => {
          if (!stillWaits || served.since === undefined) return
          const since = claimHold.since === undefined ? served.since : Math.min(claimHold.since, served.since)
          claimHold = { since }
        })
    }
  }

  return {
    full: Effect.suspend(() =>
      look({ since: claimHold.since }, found => found.kind === 'none' || found.kind === 'heldBack')
    ),
    isolating: Effect.sync(() => isolating > 0),
    take: Effect.suspend(() =>
      look(claimHold, found => {
        if (found.kind !== 'free' && found.kind !== 'overdue') return undefined
        held += 1
        const served = claimHold
        claimHold = { since: undefined }

        return permit(served)
      })
    ),
    notify: change,
    withPermit: work => Effect.suspend(() => withHold({ since: undefined }, work)),
    shared,
    isolated: verification =>
      oneAlone.withPermit(
        Effect.acquireUseRelease(
          Effect.sync(() => (isolating += 1)),
          () =>
            Effect.andThen(
              until(() => running === 0),
              verification
            ),
          () =>
            Effect.andThen(
              Effect.sync(() => (isolating -= 1)),
              change
            )
        )
      )
  }
}

/**
 * Runs every capacity slot until interrupted. A slot that is idle or fails
 * backs off on its own; only a rejected runner credential stops the replica.
 */
export function superviseReplica(
  input: {
    readonly control: (capacitySlot: string) => RunnerReplicaControl
    readonly executor: WorkExecutor
    /** With pushed signals an idle slot waits for work instead of polling. */
    readonly signals?: ReplicaSignals
    /** The Verifications this process runs at once; any number without it. */
    readonly verifications?: VerificationPermits
    /** True while host pressure holds new agent Steps: claims then take none, so checks keep moving. */
    readonly holdsAgentSteps?: Effect.Effect<boolean>
  } & (
    | { readonly slots: readonly string[]; readonly concurrency?: undefined }
    | {
        readonly slots?: undefined
        /** How many slots claim work now, created as it rises; a slot past it finishes its work first. */
        readonly concurrency: Effect.Effect<number>
      }
  )
): Effect.Effect<never, RunnerReplicaError> {
  const { signals } = input
  const holdsAgentSteps = input.holdsAgentSteps ?? Effect.succeed(false)

  // A slot holds a permit from a claim that may take a Verification until that Verification has stopped.
  const verificationGate = (permits: VerificationPermits) => {
    let held: VerificationPermit | undefined

    const release = (end: (permit: VerificationPermit) => Effect.Effect<void>) =>
      Effect.suspend(() => {
        const permit = held
        held = undefined

        return permit === undefined ? Effect.void : end(permit)
      })

    const free = release(permit => permit.give)

    const ask = (options?: ClaimOptions) =>
      Effect.flatMap(permits.isolating, isolating =>
        Effect.map(held === undefined ? permits.take : Effect.succeed(held), (taken): ClaimOptions | undefined => {
          held = taken

          const asked = taken === undefined ? { ...options, takesVerifications: false } : options

          return isolating ? { ...asked, heldOnly: true } : asked
        })
      )

    const settle = (claimed: WorkUnitClaimResult) =>
      claimed.workUnit?.kind === 'verification'
        ? Effect.void
        : release(permit => permit.untake(claimed.workUnit !== undefined))

    return { ask, settle, free }
  }

  type VerificationGate = ReturnType<typeof verificationGate>

  const claimThrough = (
    control: RunnerReplicaControl,
    gate: VerificationGate | undefined,
    idempotencyKey: string,
    options?: ClaimOptions
  ) =>
    Effect.gen(function* () {
      const permitted = gate === undefined ? options : yield* gate.ask(options)
      const asked = (yield* holdsAgentSteps) ? { ...permitted, takesAgentSteps: false } : permitted
      const claimed = yield* control.claim(idempotencyKey, asked)

      if (gate !== undefined) yield* gate.settle(claimed)

      return { claimed, asked }
    })

  const gatedControl = (control: RunnerReplicaControl, gate: VerificationGate | undefined): RunnerReplicaControl => ({
    ...control,
    claim: (idempotencyKey, options) =>
      Effect.map(claimThrough(control, gate, idempotencyKey, options), ({ claimed }) => claimed)
  })

  // Slots a signal wakes claim one at a time, and once one finds nothing at a signal's generation the rest go back to
  // waiting: a signal costs a claim per Work Unit plus one, not one per idle slot.
  const claimTurn = Semaphore.makeUnsafe(1)
  let emptyAt = -1

  const wokenControl = (
    control: RunnerReplicaControl,
    gate: VerificationGate | undefined,
    signals: ReplicaSignals,
    demand: SlotDemand | undefined
  ): RunnerReplicaControl => {
    let lastAsked: string | undefined

    return {
      ...control,
      claim: (idempotencyKey, options) =>
        claimTurn.withPermit(
          Effect.gen(function* () {
            const generation = yield* signals.generation
            // A retry may take back a lease granted to a reply that was lost.
            const retry = lastAsked === idempotencyKey
            lastAsked = idempotencyKey

            if (!retry && generation <= emptyAt) return {}

            const { claimed, asked } = yield* claimThrough(control, gate, idempotencyKey, options)

            // A claim that took no Verifications or agent Steps, or no new work, says nothing about whether any waits.
            if (
              claimed.workUnit === undefined &&
              asked?.takesVerifications !== false &&
              asked?.takesAgentSteps !== false &&
              asked?.heldOnly !== true &&
              (demand === undefined || (yield* demand.offeredNew))
            )
              emptyAt = Math.max(emptyAt, generation)

            return claimed
          })
        )
    }
  }

  const runSlot = (capacitySlot: string, demand?: SlotDemand) =>
    Effect.gen(function* () {
      let idleIterations = 0
      // A slot that just finished work, or just started for it, claims at once, since more may have queued meanwhile;
      // a woken one takes its turn.
      let woken = demand === undefined

      while (true) {
        if (demand !== undefined && (yield* demand.past)) return

        const seen = signals === undefined ? 0 : yield* signals.generation

        const control =
          demand === undefined ? input.control(capacitySlot) : demand.claiming(input.control(capacitySlot))

        const gate = input.verifications === undefined ? undefined : verificationGate(input.verifications)

        const claiming =
          signals !== undefined && woken ? wokenControl(control, gate, signals, demand) : gatedControl(control, gate)

        const exit = yield* Effect.exit(
          runReplica(claiming, input.executor, signals).pipe(Effect.ensuring(gate?.free ?? Effect.void))
        )

        if (demand !== undefined) yield* demand.free

        if (Exit.isSuccess(exit) && exit.value.status === 'completed') {
          idleIterations = 0
          woken = false
          continue
        }

        // A deferred Work Unit is released and signalled again at once: the slot backs off before claiming it again.
        if (Exit.isSuccess(exit) && exit.value.status === 'deferred') {
          yield* Effect.sleep(idleBackoff(idleIterations++))
          woken = true
          continue
        }

        if (Exit.isSuccess(exit) && demand !== undefined && (yield* demand.spare)) return

        // A signal lost anywhere between Postgres, the API and this socket must not leave the slot idle for good
        // (KIT-372): without one in IdleRecheck the slot claims anyway, past the woken slots' empty-generation check.
        if (Exit.isSuccess(exit) && signals !== undefined) {
          woken = Option.isSome(yield* signals.workSignalledAfter(seen).pipe(Effect.timeoutOption(IdleRecheck)))
          continue
        }

        if (Exit.isFailure(exit)) {
          const error = Cause.findErrorOption(exit.cause)

          if (Option.isSome(error) && error.value instanceof RunnerReplicaError && error.value.kind === 'unauthorized')
            return yield* error.value
          yield* Effect.logError('runner_slot_recoverable_error', capacitySlot, Cause.pretty(exit.cause))
        }

        yield* Effect.sleep(idleBackoff(idleIterations++))
      }
    })

  // One heartbeat for the process, idle or busy: the replica stays fresh (lease calls need it within 120 s, and
  // it is shown as last seen) while its slots wait for work, and N busy slots do not each renew the same row.
  const slotName = (index: number) => input.slots?.[index] ?? `slot-${index + 1}`

  const heartbeat = input.control(slotName(0)).heartbeatReplica

  let wakeAfterHeartbeat = false

  const wake = signals === undefined ? Effect.void : signals.push(WorkAvailable.make({}))

  const replicaHeartbeat = Effect.gen(function* () {
    while (true) {
      const exit = yield* Effect.exit(retryTransient(heartbeatCall(heartbeat)))

      if (Exit.isSuccess(exit) && wakeAfterHeartbeat) {
        wakeAfterHeartbeat = false
        yield* wake
      }

      if (Exit.isFailure(exit)) {
        const error = Cause.findErrorOption(exit.cause)

        if (Option.isSome(error) && error.value.kind === 'unauthorized') return yield* error.value
        yield* Effect.logError('runner_replica_heartbeat_failed', Cause.pretty(exit.cause))
      }

      yield* Effect.sleep(ReplicaHeartbeatInterval)
    }
  })

  const slots =
    input.concurrency === undefined
      ? Effect.forEach(input.slots, slot => runSlot(slot), { concurrency: 'unbounded', discard: true })
      : slotsOnDemand(input.concurrency)

  // One idle slot looks for work at a time; a slot that claims some starts the next.
  function slotsOnDemand(concurrency: Effect.Effect<number>) {
    return Effect.scoped(
      Effect.gen(function* () {
        const fibers = yield* FiberSet.make<void, RunnerReplicaError>()
        const started = new Set<number>()
        let idle = 0
        let busySlots = 0
        // Claims sent that may create a lease, whose replies have not come back: they count against the concurrency
        // too, so two slots retrying at once after it drops cannot both take new work.
        let claimsInFlight = 0
        let lastConcurrency = 0

        const startSpare: Effect.Effect<void> = Effect.gen(function* () {
          if (idle > 0 || started.size >= (yield* concurrency)) return

          let index = 0

          while (started.has(index)) index += 1

          started.add(index)
          idle += 1

          yield* FiberSet.run(
            fibers,
            runSlot(slotName(index), slotDemand(index)).pipe(Effect.ensuring(Effect.sync(() => started.delete(index))))
          )
        })

        const slotDemand = (index: number): SlotDemand => {
          let busy = false

          const claimed = Effect.suspend(() => {
            if (busy) return Effect.void
            busy = true
            busySlots += 1
            idle -= 1

            return startSpare
          })

          const stop = () => {
            idle -= 1

            return true
          }

          let lastAsked: string | undefined
          let offeredNew = false

          // A retry may come after the concurrency dropped.
          const claimWithin = (control: RunnerReplicaControl, idempotencyKey: string, options?: ClaimOptions) =>
            Effect.gen(function* () {
              const full = busySlots + claimsInFlight >= (yield* concurrency)

              const retry = lastAsked === idempotencyKey
              lastAsked = idempotencyKey
              offeredNew = !full

              if (full && !retry) return {}

              let reserved = !full

              if (reserved) claimsInFlight += 1

              // The claim stops counting as the slot counts as busy, so no slot sees room, or counts it twice, between the two.
              const unreserve = Effect.sync(() => {
                if (reserved) claimsInFlight -= 1
                reserved = false
              })

              return yield* control.claim(idempotencyKey, full ? { ...options, heldOnly: true } : options).pipe(
                Effect.tap(result =>
                  result.workUnit === undefined ? Effect.void : Effect.andThen(unreserve, claimed)
                ),
                Effect.ensuring(unreserve)
              )
            })

          return {
            claiming: control => ({
              ...control,
              claim: (idempotencyKey, options) => claimWithin(control, idempotencyKey, options)
            }),
            free: Effect.sync(() => {
              if (!busy) return
              busy = false
              busySlots -= 1
              idle += 1
            }),
            past: Effect.map(concurrency, limit => (index >= limit || busySlots >= limit) && stop()),
            spare: Effect.sync(() => idle > 1 && stop()),
            offeredNew: Effect.sync(() => offeredNew)
          }
        }

        // A slot that found nothing before the concurrency rose waits for a signal, so a rise wakes it to claim again,
        // and again after the next replica heartbeat in case Kitman had not yet counted the new capacity.
        const wakeOnRise = Effect.flatMap(concurrency, now => {
          const rose = lastConcurrency > 0 && now > lastConcurrency
          lastConcurrency = now

          if (!rose) return Effect.void
          wakeAfterHeartbeat = true

          return wake
        })

        const keepSpare = Effect.forever(
          Effect.andThen(wakeOnRise, Effect.andThen(startSpare, Effect.sleep(ConcurrencyRecheck)))
        )

        return yield* Effect.raceFirst(keepSpare, FiberSet.join(fibers))
      })
    )
  }

  return Effect.all([replicaHeartbeat, slots], {
    concurrency: 'unbounded',
    discard: true
  }).pipe(Effect.andThen(Effect.never))
}

/** RunnerReplica leases expire independently from Work Unit leases, so the replica renews more often than either. */
const ReplicaHeartbeatInterval = Duration.seconds(10)

/**
 * How long one replica heartbeat may take. It is an HTTP call, and fetch never gives up on a connection that died
 * quietly, so without this one stuck heartbeat would leave the replica stale (lease calls need it within 120 s) while
 * the network was fine again; a timed-out heartbeat is transient and asked again.
 */
const ReplicaHeartbeatTimeout = Duration.seconds(15)

const heartbeatCall = (heartbeat: () => Effect.Effect<void, Error>) =>
  Effect.suspend(heartbeat).pipe(
    Effect.timeout(ReplicaHeartbeatTimeout),
    Effect.mapError(
      cause => new RunnerReplicaError({ operation: 'heartbeatReplica', kind: controlFailureKind(cause), cause })
    )
  )
