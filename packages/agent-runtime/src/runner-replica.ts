import type {
  AttemptTokens,
  ProgramCrash,
  VerificationWorkUnit,
  WorkUnit,
  WorkUnitClaimInput,
  WorkUnitClaimResult,
  WorkUnitCompletion,
  WorkUnitHeartbeatResult,
  WorkUnitLeaseInput,
  WorkUnitOutcome
} from '@kitman/core'
import { deployCommandName } from '@kitman/core'
import { createId } from '@kitman/core/id'
import { ResourcePools, type ResourceClass, type ResourcePool } from '@kitman/core/resource-class'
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
import type { RunnerHostCause } from '@kitman/core/runner-host-cause'
import { hostCauseOfError } from './runner-host-cause'
import { leaseStops, type WorkStop } from './lease-stops'
import { overlappingClaims, type OverlappingClaims } from './overlapping-claims'
import { workHolds, type WorkHolds } from './work-holds'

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
  /** The work never started, for the reason in `crashed`: a command given back so is offered again, not ended. */
  readonly unstarted?: true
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
  /**
   * Told, before the Work Unit's execution is interrupted, that its Runner stops or lost its lease: another attempt may
   * carry on with what the execution left running.
   */
  readonly leave?: (workUnitId: string) => Effect.Effect<void>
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
    const failed = (message: string, hostCause?: RunnerHostCause) =>
      Effect.as(Effect.logError(`runner_${label.toLowerCase().replaceAll(' ', '_')}_error`, message), {
        status: 'failed' as const,
        failureSummary: `Runner ${label} failed: ${message}`.slice(0, 4_000),
        ...(hostCause === undefined ? undefined : { hostCause })
      })

    return execution.pipe(
      Effect.catch(error => failed(error.message, hostCauseOfError(error))),
      Effect.catchDefect(defect => failed(defect instanceof Error ? defect.message : String(defect)))
    )
  }

/** What a claim asks of the control plane: work for a slot of its pool, less what the options hold back. */
export type ClaimOptions = Pick<
  WorkUnitClaimInput,
  'pool' | 'heldOnly' | 'resolveOnly' | 'deployOnly' | 'unnamedDeployOnly' | 'shippingOnly'
>

/** The one slot a replica runs deploys in to targets that name its Runner. */
const deploySlot = 'deploy-1'

/** `work` is a deploy claimed beside the slots, for a target that names this Runner. */
export const isNamedDeploy = (work: WorkUnit) => work.kind === 'verification' && work.lease.capacitySlot === deploySlot

/**
 * Work claimed apart from a replica's slots: `resolveRevisions` and `profileChange` Steps, deploys to targets that name
 * the Runner, or deploys to targets that name none.
 */
type BesideSlots = 'resolve' | 'deploy' | 'unnamed-deploy'

/** `work` is a deploy claimed beside the slots, so it holds none of them and takes no compute permit. */
export const isDeployBesideSlots = (work: WorkUnit) =>
  isNamedDeploy(work) ||
  (work.kind === 'verification' && work.lease.capacitySlot.startsWith(`${'unnamed-deploy' satisfies BesideSlots}-`))

const askedBeside = {
  resolve: { resolveOnly: true },
  deploy: { deployOnly: true },
  'unnamed-deploy': { unnamedDeployOnly: true }
} satisfies Record<BesideSlots, Partial<ClaimOptions>>

export type RunnerReplicaControl = {
  /** The idempotency key stays stable if this claim retries after a lost reply. */
  readonly claim: (idempotencyKey: string, options: ClaimOptions) => Effect.Effect<WorkUnitClaimResult, Error>
  readonly heartbeatReplica: () => Effect.Effect<void, Error>
  /** Resolves `{ settled: true }` once the control plane has recorded the Work Unit's outcome. */
  readonly heartbeatWork: (
    workUnitId: string,
    lease: WorkUnitLeaseInput,
    leaseDurationSeconds?: number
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
  /** Gives back work that never started, to be offered again: as if never claimed, unless `crashed` says why it did not. */
  readonly releaseUnstarted: (
    workUnitId: string,
    lease: WorkUnitLeaseInput,
    crashed?: ProgramCrash
  ) => Effect.Effect<void, Error>
  /** Runs once this slot is done with the Work Unit it claimed under that lease, however that work ended. */
  readonly finished?: (workUnitId: string, leaseId: string) => Effect.Effect<void>
}

/**
 * Pushed signals, shared by a replica's slots. An idle slot waits for work to be signalled instead of polling,
 * and a running Work Unit stops when its lease is revoked, it settles, or it is canceled.
 */
export type ReplicaSignals = {
  readonly push: (signal: RunnerSignal) => Effect.Effect<void>
  /** How many work signals have arrived; a slot waits for one later than what it last saw. */
  readonly generation: Effect.Effect<number>
  readonly workSignalledAfter: (generation: number) => Effect.Effect<void>
  /** Waits for a stop of this lease, never one of another lease of the Work Unit. */
  readonly stopped: (workUnitId: string, leaseId: string) => Effect.Effect<WorkStop>
  /** Steers pushed for a Work Unit's live Session, each once. */
  readonly steers: (workUnitId: string) => {
    readonly next: Effect.Effect<SteerNote>
    readonly undelivered: Effect.Effect<readonly SteerNote[]>
  }
  /** Waits for the Work Unit's agent to record a SessionUpdate after the last wait ended. */
  readonly sessionUpdated: (workUnitId: string) => Effect.Effect<void>
  readonly forget: (workUnitId: string, leaseId: string) => Effect.Effect<void>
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
  const stops = leaseStops()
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

  const workSignalledAfter = (seen: number): Effect.Effect<void> =>
    Effect.suspend(() => (generation > seen ? Effect.void : Deferred.await(nextWork)))

  return {
    push: signal =>
      Effect.sync(() => {
        Match.valueTags(signal, {
          WorkAvailable: () => {
            generation += 1
            const signalled = nextWork
            nextWork = Deferred.makeUnsafe<void>()
            Deferred.doneUnsafe(signalled, Exit.void)
          },
          LeaseRevoked: lease => stops.stop(lease, 'revoked'),
          Settled: lease => stops.stop(lease, 'settled'),
          Canceled: lease => stops.stop(lease, 'canceled'),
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
          // The Runner's network host watch handles this one.
          NetworkHostsChanged: () => undefined,
          // The Runner's updater handles this one.
          UpdateAvailable: () => undefined
        })
      }),
    generation: Effect.sync(() => generation),
    workSignalledAfter,
    stopped: (workUnitId, leaseId) => stops.stopped({ workUnitId, leaseId }),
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
    forget: (workUnitId, leaseId) =>
      Effect.sync(() => {
        stops.forget(leaseId)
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

const leasedMillis = (work: WorkUnit) => Date.parse(work.lease.leaseExpiresAt) - Date.parse(work.lease.lastHeartbeatAt)

function heartbeatInterval(work: WorkUnit) {
  const leasedFor = leasedMillis(work)

  // The lease timestamps come from the server; retain a small valid interval
  // if an older server sent an invalid projection.
  return Duration.millis(Math.max(1_000, Math.floor(leasedFor / 2)))
}

const runsDeployCommand = (work: WorkUnit) => work.kind === 'verification' && work.command?.run === deployCommandName

/** A dead socket fails its calls only after up to 50 seconds, which must leave time to renew before the deadline. */
const deployLeaseLength = Duration.seconds(120)

const deployRenewalInterval = Duration.seconds(15)

/** How long before its lease ends a deploy that could not renew it is stopped. */
const deployStopMargin = Duration.seconds(30)

/** How long an interrupted deploy has to stop its process group before it is reaped, all within `deployStopMargin`. */
const deployStopGrace = Duration.seconds(15)

/** The lease every renewal of the Work Unit asks for; Kitman's default when undefined. */
export const renewedLeaseSeconds = (work: WorkUnit) =>
  runsDeployCommand(work) ? Duration.toSeconds(deployLeaseLength) : undefined

/** Holds a deploy's lease on the monotonic clock, from when each renewal was asked: Kitman may grant it at any time after. */
const deployLease = (work: WorkUnit, claimAskedAt: bigint) => {
  const heldFor = Duration.subtract(deployLeaseLength, deployStopMargin)
  const claimedInFull = leasedMillis(work) >= Duration.toMillis(deployLeaseLength)
  let renewedAt = claimedInFull ? claimAskedAt : undefined

  const sinceRenewal = Effect.map(Clock.monotonicTimeNanos, now =>
    renewedAt === undefined ? Duration.infinity : Duration.nanos(now - renewedAt)
  )

  const heldLongerThan = (bound: Duration.Duration): Effect.Effect<void> =>
    Effect.flatMap(sinceRenewal, held =>
      Duration.isGreaterThanOrEqualTo(held, bound)
        ? Effect.void
        : Effect.andThen(Effect.sleep(Duration.subtract(bound, held)), heldLongerThan(bound))
    )

  return {
    renewing: <A, E>(renewal: Effect.Effect<A, E>) =>
      Effect.flatMap(Clock.monotonicTimeNanos, askedAt =>
        Effect.tap(renewal, () =>
          Effect.sync(() => {
            renewedAt = askedAt
          })
        )
      ),
    renewalDue: heldLongerThan(deployRenewalInterval),
    isRenewalDue: Effect.map(sinceRenewal, held => Duration.isGreaterThanOrEqualTo(held, deployRenewalInterval)),
    deadline: heldLongerThan(heldFor)
  }
}

const releaseTimeout = '5 seconds'

/** Why a slot lets a Work Unit it claimed go without reporting an outcome for it. */
type LetGoReason =
  /** Kitman refused to renew its lease, or to record its outcome under it. */
  | 'lease_lost'
  | 'lease_revoked'
  /** Another slot of the replica claimed it since. */
  | 'claimed_again'
  | 'settled'
  | 'deploy_cut_off'
  | 'checks_gone'
  /** Its executor gave it back for now, such as a Step parked on a Question. */
  | 'deferred'
  | 'runner_stopping'
  | 'failed'
  /** Its claim was answered once the slot had taken other work. */
  | 'claim_answered_late'

type LetGo = { readonly reason: LetGoReason; readonly detail?: string }

const logLetGo = (work: WorkUnit, { reason, detail }: LetGo) =>
  Effect.logInfo('runner_work_let_go', {
    workUnitId: work.id,
    leaseId: work.lease.leaseId,
    capacitySlot: work.lease.capacitySlot,
    reason,
    ...(detail === undefined ? undefined : { detail })
  })

const letGoByFailure = (cause: Cause.Cause<RunnerReplicaError | RunnerReplicaCancellation>): LetGo => {
  if (Cause.hasInterruptsOnly(cause)) return { reason: 'runner_stopping' }
  const error = Option.getOrUndefined(Cause.findErrorOption(cause))

  if (!(error instanceof RunnerReplicaError)) return { reason: 'failed' }

  return {
    reason: error.kind === 'stale_lease' ? 'lease_lost' : 'failed',
    detail: `${error.message}: ${error.cause.message}`
  }
}

const lateLease = (control: RunnerReplicaControl) => {
  const finished = (work: WorkUnit) => control.finished?.(work.id, work.lease.leaseId) ?? Effect.void

  return {
    giveBack: (work: WorkUnit) =>
      Effect.andThen(
        logLetGo(work, { reason: 'claim_answered_late' }),
        control.releaseUnstarted(work.id, leaseInput(work))
      ).pipe(
        Effect.timeout(releaseTimeout),
        Effect.catch(error => Effect.logWarning('runner_release_failed', error.message)),
        Effect.ensuring(finished(work))
      ),
    answeredAfterEnd: finished
  }
}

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
  signals?: ReplicaSignals,
  pool: ResourcePool = 'io',
  /** Shared by the replica's slots. */
  holds: WorkHolds = workHolds()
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
      const askedAt = yield* Clock.currentTimeMillis
      const claimAskedAt = yield* Clock.monotonicTimeNanos
      const claimed = yield* call('claim', () => control.claim(idempotencyKey, { pool }))
      const claimTook = (yield* Clock.currentTimeMillis) - askedAt
      const work = claimed.workUnit

      if (work === undefined) return { status: 'idle' } as const

      const lease = leaseInput(work)
      const hold = yield* holds.hold(work.id)
      let letGo: LetGo | undefined

      const lettingGo = (why: LetGo) =>
        Effect.sync(() => {
          letGo ??= why
        })

      const held = runsDeployCommand(work) ? deployLease(work, claimAskedAt) : undefined

      const leave = executor.leave?.(work.id) ?? Effect.void

      // A renewal that goes through after one failed to reach the API is a reconnection.
      let renewalFailed = false
      let renewedAfterFailure = Deferred.makeUnsafe<void>()

      const heartbeatWork = Effect.suspend(() => control.heartbeatWork(work.id, lease, renewedLeaseSeconds(work)))

      const renewed = call('heartbeatWork', () =>
        (held === undefined ? heartbeatWork : held.renewing(heartbeatWork)).pipe(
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

      // Its deadline, not a failed renewal, ends a deploy that cannot reach Kitman.
      const renew =
        held === undefined
          ? renewed
          : renewed.pipe(
              Effect.retry({
                while: error => error instanceof RunnerReplicaError && error.kind === 'transient',
                schedule: Schedule.spaced('1 second')
              })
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
      const renewEvery = heartbeatInterval(work)

      const renewals = Effect.andThen(held?.renewalDue ?? Effect.sleep(renewEvery), renew).pipe(
        Effect.repeat({ until: heartbeat => heartbeat?.settled === true })
      )

      // A claim answered late may take back a lease granted as it was first asked, so the first renewal counts from then.
      const firstRenewalDue =
        held?.renewalDue ?? Effect.sleep(Duration.subtract(renewEvery, Duration.millis(claimTook)))

      const workHeartbeat = firstRenewalDue.pipe(
        Effect.andThen(renew),
        Effect.flatMap(first => (first?.settled === true ? Effect.void : renewals)),
        Effect.tapError(error => (error instanceof RunnerReplicaCancellation ? Effect.void : leave)),
        Effect.andThen(lettingGo({ reason: 'settled' })),
        Effect.as({ status: 'settled' as const })
      )

      const pastDeadline =
        held === undefined
          ? Effect.never
          : held.deadline.pipe(
              Effect.andThen(Effect.logWarning('runner_deploy_cut_off', { workUnitId: work.id })),
              Effect.andThen(lettingGo({ reason: 'deploy_cut_off' })),
              Effect.as<DeferredWork>({ status: 'deferred' })
            )

      // Until its execution starts, what runs, was spent or is left under its Work Unit belongs to an earlier attempt.
      let started = false

      const checksRunning = executor.checksRunning

      const checksGone =
        checksRunning === undefined
          ? Effect.succeed(false)
          : Effect.suspend(() =>
              started ? Effect.map(checksRunning(work), running => !running) : Effect.succeed(false)
            )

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
                yield* lettingGo({ reason: 'checks_gone' })

                const givenBack: DeferredWork = { status: 'deferred' }

                return givenBack
              }
            })

      // A pushed stop ends the work at once: a lost lease reports nothing, a cancellation is reported.
      const pushedStop =
        signals === undefined
          ? Effect.never
          : signals.stopped(work.id, lease.leaseId).pipe(
              Effect.flatMap(stop =>
                stop === 'canceled'
                  ? Effect.fail(new RunnerReplicaCancellation())
                  : lettingGo({ reason: stop === 'revoked' ? 'lease_revoked' : 'settled' }).pipe(
                      Effect.andThen(leave),
                      Effect.as({ status: 'settled' as const })
                    )
              ),
              Effect.ensuring(signals.forget(work.id, lease.leaseId))
            )

      const claimedAgain = hold.superseded.pipe(
        Effect.andThen(lettingGo({ reason: 'claimed_again' })),
        Effect.andThen(leave),
        Effect.as({ status: 'settled' as const })
      )

      let completed = false
      let leaseLost = false
      let crashed: ProgramCrash | undefined
      let unstarted = false
      let tokens: AttemptTokens | undefined
      let ranModel: string | undefined

      const takeSpent = Effect.suspend(() =>
        started ? (executor.spent?.(work.id) ?? Effect.undefined) : Effect.undefined
      )

      const reap = Effect.suspend(() => (started ? (executor.reap?.(work) ?? Effect.void) : Effect.void))

      const execute = Effect.suspend(() => {
        started = true

        return executor.execute(work)
      })

      // Work whose lease ended is interrupted, then has its processes reaped, so it ends where it hangs on one.
      const endWork = (execution: Fiber.Fiber<unknown, unknown>) =>
        Effect.gen(function* () {
          const stopped = yield* Fiber.interrupt(execution).pipe(
            Effect.timeoutOption(held === undefined ? leaseEndedStopGrace : deployStopGrace)
          )

          if (Option.isNone(stopped)) yield* Effect.logWarning('runner_work_unstopped', { workUnitId: work.id })
          yield* reap

          if (Option.isSome(stopped)) return
          const ended = yield* Fiber.await(execution).pipe(Effect.timeoutOption(leaseEndedStopGrace))

          if (Option.isNone(ended)) yield* Effect.logError('runner_work_abandoned', { workUnitId: work.id })
        })

      return yield* Effect.gen(function* () {
        // A claim's lease may be too short for a deploy, or all but ended, so a deploy starts only under a fresh one.
        while (held !== undefined && (yield* held.isRenewalDue)) {
          if ((yield* renew)?.settled !== true) continue
          yield* lettingGo({ reason: 'settled' })
          completed = true

          return { status: 'completed', workUnitId: work.id } as const
        }

        // Lease renewal supervises execution: a renewal that fails for good, or a pushed stop, ends the executor's
        // work before it acts under a stale lease.
        const raced = yield* Effect.uninterruptibleMask(restore =>
          Effect.flatMap(
            restore(Effect.andThen(hold.earlierEnded, execute)).pipe(
              Effect.mapError(cause => new RunnerReplicaError({ operation: 'execute', kind: 'rejected', cause })),
              Effect.forkDetach({ startImmediately: true })
            ),
            execution =>
              restore(
                Effect.raceFirst(
                  Fiber.join(execution),
                  Effect.raceFirst(
                    Effect.raceFirst(workHeartbeat, pastDeadline),
                    Effect.raceFirst(Effect.raceFirst(pushedStop, claimedAgain), hungWithoutChecks)
                  )
                )
              ).pipe(
                // A stopping Runner waits for its work to stop.
                Effect.onInterrupt(() => Effect.andThen(leave, Fiber.interrupt(execution))),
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
          yield* lettingGo({ reason: 'deferred', ...(crashed === undefined ? undefined : { detail: crashed.reason }) })
          unstarted = outcome.unstarted === true
          tokens = outcome.tokens
          ranModel = outcome.ranModel

          return { status: 'deferred' } as const
        }

        // What a settled unit's Harness spent goes back with its lease, which Kitman refuses for anything else.
        if (outcome.status === 'settled') {
          yield* lettingGo({ reason: 'settled' })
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
        Effect.onExit(exit => {
          const why = letGo ?? (Exit.isFailure(exit) ? letGoByFailure(exit.cause) : undefined)

          return why === undefined ? Effect.void : logLetGo(work, why)
        }),
        Effect.ensuring(
          Effect.suspend(() =>
            completed || leaseLost
              ? Effect.void
              : Effect.gen(function* () {
                  // An interrupted Runner left before reading what the cut-off Harness spent.
                  const cutOff = tokens === undefined && ranModel === undefined ? yield* takeSpent : undefined

                  yield* call('release', () =>
                    unstarted || !started
                      ? control.releaseUnstarted(work.id, lease, crashed)
                      : control.release(work.id, lease, crashed, cutOff?.tokens ?? tokens, cutOff?.ranModel ?? ranModel)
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
        Effect.ensuring(control.finished?.(work.id, work.lease.leaseId) ?? Effect.void),
        Effect.ensuring(hold.end)
      )
    })
  )
}

/** How often a replica looks whether its concurrency allows a slot to look for work beside its busy ones. */
const ConcurrencyRecheck = Duration.seconds(1)

/** How a slot started for work tells its replica when it is busy, and whether it should stop. */
type SlotDemand = {
  /** What a claim may ask for within the concurrency; undefined when it may ask for nothing. */
  readonly admit: (idempotencyKey: string, options: ClaimOptions) => Effect.Effect<ClaimOptions | undefined>
  /** The slot took the claim's answer. */
  readonly answered: (claimed: WorkUnitClaimResult) => Effect.Effect<void>
  readonly free: Effect.Effect<void>
  /** It is past the concurrency, or the other slots' work already fills it. */
  readonly past: Effect.Effect<boolean>
  /** Another slot is idle too. */
  readonly spare: Effect.Effect<boolean>
}

/** How long a permit lent for a claim of shipping work waits for the answer, as while Kitman cannot be reached. */
const LentPermitKeptFor = Duration.seconds(5)

/** How long an idle slot waits for a pushed signal before it claims anyway. */
export const IdleRecheck = Duration.seconds(60)

const idleBackoff = (idleIterations: number) => Duration.millis(Math.min(1_000 * 2 ** idleIterations, 30_000))

/** The permits for the compute work one Runner process runs at once, as many as its compute concurrency. */
export type ComputePermits = {
  /**
   * Every permit is held, or exclusive work waits or runs, or host pressure holds compute work back: this process takes
   * none now.
   */
  readonly full: Effect.Effect<boolean>
  /** Exclusive work waits or runs: this process claims no new compute work. */
  readonly isolating: Effect.Effect<boolean>
  /** Takes a permit for a claim of a compute slot, when one is free and nobody waits for it. */
  readonly take: Effect.Effect<ComputePermit | undefined>
  /** A compute slot's place in the line `withPermit` waits in; it is in the line only once it waits for a turn. */
  readonly slotPlace: () => SlotPlace
  /** Gives out the permits there is room for now (for example, when host backpressure subsides). */
  readonly notify: Effect.Effect<void>
  /** Waits for a permit in line, runs `work` beside other compute work, then releases it. */
  readonly withPermit: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /** Runs claimed compute work beside others; it waits while exclusive work waits or runs. */
  readonly shared: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /** Runs exclusive work: it waits for the compute work running to end, and none starts or is claimed until it ends. */
  readonly exclusive: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /** How many permits are held now. */
  readonly held: Effect.Effect<number>
  /** From now on this process takes no permit of its own: what waits for one, or asks for one later, gets it from `lender`. */
  readonly borrowFrom: (lender: PermitLender) => Effect.Effect<void>
}

/** Runs `work` under a permit of another process. */
export type PermitLender = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>

/** A permit for a claim; it ends once. */
export type ComputePermit = {
  readonly give: Effect.Effect<void>
  /**
   * Lent to a slot before its turn, past the checks of agents ahead of it, to claim only work that ships merged changes.
   * Given back while the slot keeps its place, it goes to whoever has waited longest.
   */
  readonly shippingOnly: boolean
}

/**
 * Each free permit goes to whoever has waited longest. When that is an agent's check, a slot waiting behind it is lent
 * the permit first, as only a claim tells whether queued work ships merged changes.
 */
export type SlotPlace = {
  /** Joins the line now, so a permit the slot then gives back can come to it. */
  readonly join: Effect.Effect<void>
  /**
   * Waits for a permit, in the place the slot kept if its last one was `shippingOnly`. `keep` gets it in the same step,
   * so none is lost when the wait is interrupted as its turn comes.
   */
  readonly turn: (keep: (permit: ComputePermit) => void) => Effect.Effect<void>
  readonly leave: Effect.Effect<void>
}

export type ComputePermitOptions = {
  /** Host pressure holds all compute work back, with no bound. */
  readonly paused?: Effect.Effect<boolean>
  /** How much compute work starts at once under host pressure, less than the cap. */
  readonly throttle?: Effect.Effect<number>
  /**
   * The compute work that older processes of this Runner still run beside this one. It counts against the cap, and
   * `notify` says that it changed.
   */
  readonly older?: () => { readonly compute: number; readonly exclusive: number }
}

const noOlderWork = { compute: 0, exclusive: 0 }

/** A place in the line for a permit; `called` once it has a permit to pick up, or once permits are borrowed instead. */
type Place = {
  readonly waiter: 'check' | 'slot'
  called: Deferred.Deferred<void>
  /** The permit it has yet to pick up: its own in its turn, or one lent before it. */
  granted: 'turn' | 'lent' | undefined
  /** From when a permit is lent to it until it waits again: meanwhile its claim may stay unanswered, so it gets none. */
  asking: boolean
  left: boolean
}

const newPlace = (waiter: Place['waiter']): Place => ({
  waiter,
  called: Deferred.makeUnsafe<void>(),
  granted: undefined,
  asking: false,
  left: false
})

export const computePermits = (cap: Effect.Effect<number>, options?: ComputePermitOptions): ComputePermits => {
  let held = 0
  let running = 0
  let isolating = 0
  let changed = Deferred.makeUnsafe<void>()
  const oneAlone = Semaphore.makeUnsafe(1)
  const isPaused = options?.paused ?? Effect.succeed(false)
  const throttle = options?.throttle ?? cap
  const older = options?.older ?? (() => noOlderWork)
  let lender: PermitLender | undefined

  /** Who waits for a permit, the longest first. */
  const line = new Set<Place>()

  /** How many permits may be held now, as far as the cap and the host's pressure go. */
  const most = Effect.map(Effect.all([cap, isPaused, throttle]), ([limit, paused, throttled]) =>
    paused ? 0 : Math.min(limit, throttled)
  )

  const roomWithin = (limit: number) => {
    const beside = older()

    return lender === undefined && isolating === 0 && beside.exclusive === 0 && held + beside.compute < limit
  }

  const waitingNow = () => [...line].filter(({ asking }) => !asking)

  const grant = (place: Place, granted: 'turn' | 'lent') => {
    if (granted === 'turn') line.delete(place)
    else place.asking = true

    held += 1
    place.granted = granted
    Deferred.doneUnsafe(place.called, Exit.void)
  }

  // Ending a wait may run what waited at once, which may join or leave the line itself: each round looks afresh.
  const giveOut = (limit: number) => {
    while (line.size > 0 && roomWithin(limit)) {
      const waiting = waitingNow()
      const [first] = waiting

      if (first === undefined) return
      const slotBehind = first.waiter === 'check' ? waiting.find(({ waiter }) => waiter === 'slot') : undefined

      if (slotBehind === undefined) grant(first, 'turn')
      else grant(slotBehind, 'lent')
    }
  }

  const change = Effect.map(most, limit => {
    const signalled = changed
    changed = Deferred.makeUnsafe<void>()
    Deferred.doneUnsafe(signalled, Exit.void)
    giveOut(limit)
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

  const join = (place: Place) =>
    Effect.map(most, limit => {
      if (lender === undefined) line.add(place)
      giveOut(limit)

      return place
    })

  const leave = (place: Place) =>
    Effect.suspend(() => {
      line.delete(place)
      place.left = true

      if (place.granted === undefined) return Effect.void
      place.granted = undefined

      return release
    })

  const withPermit = <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    const once = (place: Place): Effect.Effect<A, E, R> =>
      Effect.suspend(() => {
        if (place.granted !== undefined) return shared(work)

        return lender === undefined ? Effect.andThen(Deferred.await(place.called), once(place)) : lender(shared(work))
      })

    return Effect.acquireUseRelease(
      Effect.suspend(() => join(newPlace('check'))),
      once,
      leave
    )
  }

  const endingOnce = (shippingOnly: boolean, end: Effect.Effect<void>): ComputePermit => {
    let ended = false

    return {
      shippingOnly,
      give: Effect.uninterruptible(
        Effect.suspend(() => {
          if (ended) return Effect.void
          ended = true

          return end
        })
      )
    }
  }

  const permit = () => endingOnce(false, release)

  const lentPermit = (place: Place) =>
    endingOnce(
      true,
      Effect.suspend(() => {
        // The slot left the line with it, for the work it claimed.
        if (place.left) return release

        return Effect.map(most, limit => {
          held -= 1
          const [first] = waitingNow()

          if (first !== undefined && roomWithin(limit)) grant(first, 'turn')
          giveOut(limit)
        })
      })
    )

  const slotPlace = (): SlotPlace => {
    let place: Place | undefined

    const pickUp = (kept: Place, keep: (permit: ComputePermit) => void): Effect.Effect<void> =>
      Effect.suspend(() => {
        const { granted } = kept

        if (granted === undefined)
          // A process that borrows its permits claims no more.
          return lender === undefined ? Effect.andThen(Deferred.await(kept.called), pickUp(kept, keep)) : Effect.never

        kept.granted = undefined
        kept.called = Deferred.makeUnsafe<void>()

        if (granted === 'turn') place = undefined
        keep(granted === 'turn' ? permit() : lentPermit(kept))

        return Effect.void
      })

    const joined = Effect.suspend(() => {
      place ??= newPlace('slot')

      // One picks up what it was granted before it waits for more.
      if (place.granted !== undefined) return Effect.succeed(place)
      place.asking = false

      return join(place)
    })

    return {
      join: Effect.asVoid(joined),
      turn: keep => Effect.flatMap(joined, kept => pickUp(kept, keep)),
      leave: Effect.suspend(() => {
        const left = place
        place = undefined

        return left === undefined ? Effect.void : leave(left)
      })
    }
  }

  return {
    full: Effect.map(most, limit => !roomWithin(limit)),
    isolating: Effect.sync(() => isolating > 0),
    take: Effect.map(most, limit => {
      // Room that nobody told of goes to who waits first.
      giveOut(limit)

      if (!roomWithin(limit)) return undefined
      held += 1

      return permit()
    }),
    slotPlace,
    notify: change,
    withPermit,
    shared,
    exclusive: work =>
      oneAlone.withPermit(
        Effect.acquireUseRelease(
          Effect.sync(() => (isolating += 1)),
          () =>
            Effect.andThen(
              until(() => running === 0 && older().compute === 0),
              work
            ),
          () =>
            Effect.andThen(
              Effect.sync(() => (isolating -= 1)),
              change
            )
        )
      ),
    held: Effect.sync(() => held),
    borrowFrom: from =>
      Effect.andThen(
        Effect.sync(() => {
          lender = from
          const waiting = [...line]
          line.clear()

          for (const { called } of waiting) Deferred.doneUnsafe(called, Exit.void)
        }),
        change
      )
  }
}

/** Runs claimed work as its resource class asks: `io` at once, `compute` beside other compute, `exclusive` with none. */
export const runInClass =
  (permits: ComputePermits, resourceClass: ResourceClass) =>
  <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    switch (resourceClass) {
      case 'io':
        return work
      case 'compute':
        return permits.shared(work)
      case 'exclusive':
        return permits.exclusive(work)
    }
  }

/** Runs a claimed Verification in its class; a deploy beside the slots starts at once, even beside exclusive work. */
export const runClaimedVerification =
  (permits: ComputePermits, claimed: VerificationWorkUnit) =>
  <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    isDeployBesideSlots(claimed) ? work : runInClass(permits, claimed.resourceClass)(work)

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
    /** The permits its compute slots claim with, shared with whatever else runs compute work; none needed without it. */
    readonly permits?: ComputePermits
    /** Also claims `resolveRevisions` and `profileChange` Steps, several at a time, outside its slots. */
    readonly resolvesBesideSlots?: boolean
    /** Also claims deploys to targets that name the Runner, one at a time, outside its slots. */
    readonly deploysBesideSlots?: boolean
    /** Also claims deploys to targets that name no Runner, at most this many at once, outside its slots. */
    readonly unnamedDeploysBesideSlots?: Effect.Effect<number>
  } & (
    | {
        /** A fixed set of slots of `pool`, `io` when left out. */
        readonly slots: readonly string[]
        readonly pool?: ResourcePool
        readonly concurrency?: undefined
      }
    | {
        readonly slots?: undefined
        /** How many slots of each pool claim work now, created as it rises; a slot past it finishes its work first. */
        readonly concurrency: Effect.Effect<Readonly<Record<ResourcePool, number>>>
      }
  )
): Effect.Effect<never, RunnerReplicaError> {
  const { signals } = input
  const holds = workHolds()

  // A compute slot holds a permit from before it claims until the work it claimed has stopped.
  const computeGate = (permits: ComputePermits, place: SlotPlace, turn: ComputePermit | undefined) => {
    let held = turn
    let lastAsked: string | undefined
    let refused = false

    const free = Effect.suspend(() => {
      const permit = held
      held = undefined

      return permit === undefined ? Effect.void : permit.give
    })

    /** What the claim may ask for; without a permit only a lease an earlier request of it was granted, else nothing. */
    const ask = (idempotencyKey: string, options: ClaimOptions) =>
      Effect.flatMap(permits.isolating, isolating =>
        Effect.map(held === undefined ? permits.take : Effect.succeed(held), (taken): ClaimOptions | undefined => {
          const askedBefore = lastAsked === idempotencyKey
          lastAsked = idempotencyKey
          held = taken
          refused = taken === undefined || taken.shippingOnly || isolating

          if (taken !== undefined && !isolating)
            return taken.shippingOnly ? { ...options, shippingOnly: true } : options

          return askedBefore ? { ...options, heldOnly: true } : undefined
        })
      )

    const settle = (claimed: WorkUnitClaimResult) => (claimed.workUnit === undefined ? free : place.leave)

    /** Lets a lent permit go on to who waits once `claim` takes long; work it still brings runs without one. */
    const lendingBriefly = <A, E>(claim: Effect.Effect<A, E>) =>
      Effect.scoped(Effect.andThen(Effect.forkScoped(Effect.andThen(Effect.sleep(LentPermitKeptFor), free)), claim))

    /** Gives back the permit of work that ended; the slot is in line by then, as more may have queued meanwhile. */
    const finish = Effect.andThen(place.join, free)

    return { ask, settle, free, finish, lendingBriefly, refused: () => refused }
  }

  type ComputeGate = ReturnType<typeof computeGate>

  /** Done once Kitman records the replica's next heartbeat. */
  let nextHeartbeat = Deferred.makeUnsafe<void>()

  type SentClaim = { readonly claimed: WorkUnitClaimResult; readonly asked: ClaimOptions }

  /** A slot's way to claim once: its requests, and the permit and place in the concurrency they share. */
  type ClaimPath = {
    readonly control: RunnerReplicaControl
    readonly pool: ResourcePool
    readonly gate: ComputeGate | undefined
    readonly demand: SlotDemand | undefined
    readonly claims: OverlappingClaims<SentClaim, Error>
  }

  // Each request asks for what the slot may take as it is sent: a permit or a place may have come free, or gone.
  const claimThrough = (path: ClaimPath, idempotencyKey: string, options: ClaimOptions) => {
    const { control, gate, demand, claims } = path

    const request = Effect.gen(function* () {
      const nothing: SentClaim = { claimed: {}, asked: { ...options, heldOnly: true } }
      const gated = gate === undefined ? options : yield* gate.ask(idempotencyKey, options)

      if (gated === undefined) return nothing
      const asked = demand === undefined ? gated : yield* demand.admit(idempotencyKey, gated)

      if (asked === undefined) return nothing

      const claim = control.claim(idempotencyKey, asked)
      const lent = gate !== undefined && asked.shippingOnly === true

      return { claimed: yield* lent ? gate.lendingBriefly(claim) : claim, asked }
    })

    return Effect.tap(claims.ask(request), ({ claimed }) =>
      Effect.andThen(gate?.settle(claimed) ?? Effect.void, demand?.answered(claimed) ?? Effect.void)
    )
  }

  const gatedControl = (path: ClaimPath): RunnerReplicaControl => ({
    ...path.control,
    claim: (idempotencyKey, options) =>
      Effect.map(claimThrough(path, idempotencyKey, options), ({ claimed }) => claimed)
  })

  // Slots a signal wakes claim one at a time, and once one finds nothing at a signal's generation the rest go back to
  // waiting: a signal costs a claim per Work Unit plus one, not one per idle slot.
  // Each pool's slots look for work of their own.
  const woken: Record<ResourcePool, { readonly turn: Semaphore.Semaphore; emptyAt: number }> = {
    io: { turn: Semaphore.makeUnsafe(1), emptyAt: -1 },
    compute: { turn: Semaphore.makeUnsafe(1), emptyAt: -1 }
  }

  const wokenControl = (path: ClaimPath, signals: ReplicaSignals): RunnerReplicaControl => {
    let lastAsked: string | undefined
    const pool = woken[path.pool]

    return {
      ...path.control,
      claim: (idempotencyKey, options) =>
        pool.turn.withPermit(
          Effect.gen(function* () {
            const generation = yield* signals.generation
            // A retry may take back a lease granted to a reply that was lost.
            const retry = lastAsked === idempotencyKey
            lastAsked = idempotencyKey

            if (!retry && generation <= pool.emptyAt) return {}

            const { claimed, asked } = yield* claimThrough(path, idempotencyKey, options)

            // A claim that took no new work says nothing about whether any waits.
            if (claimed.workUnit === undefined && asked.heldOnly !== true)
              pool.emptyAt = Math.max(pool.emptyAt, generation)

            return claimed
          })
        )
    }
  }

  const besideControl = (path: ClaimPath, beside: BesideSlots): RunnerReplicaControl => ({
    ...path.control,
    claim: (idempotencyKey, options) =>
      Effect.map(claimThrough(path, idempotencyKey, { ...options, ...askedBeside[beside] }), ({ claimed }) => claimed)
  })

  const runSlot = (capacitySlot: string, pool: ResourcePool, demand?: SlotDemand, beside?: BesideSlots) => {
    const permits = pool === 'compute' ? input.permits : undefined
    const place = permits?.slotPlace()
    /** The permit its last wait in line gave it, which its next claim uses. */
    let turn: ComputePermit | undefined

    return Effect.gen(function* () {
      let idleIterations = 0
      let failuresInARow = 0
      // A slot that just finished work, or just started for it, claims at once, since more may have queued meanwhile;
      // a woken one takes its turn.
      let woken = demand === undefined

      /** Waits in line for a permit; true if the slot is to stop instead. */
      const inLine = (permits: ComputePermits, place: SlotPlace) =>
        Effect.raceFirst(
          Effect.as(
            place.turn(permit => (turn = permit)),
            false
          ),
          // It keeps its place while it looks whether it should stop, or whether there is room that nobody told of.
          Effect.sleep(IdleRecheck).pipe(
            Effect.andThen(permits.notify),
            Effect.andThen(demand?.past ?? Effect.succeed(false)),
            Effect.repeat({ until: past => past })
          )
        )

      while (true) {
        if (demand !== undefined && (yield* demand.past)) return

        const seen = signals === undefined ? 0 : yield* signals.generation
        const heartbeatRecorded = nextHeartbeat

        const control = input.control(capacitySlot)
        const gate = permits === undefined || place === undefined ? undefined : computeGate(permits, place, turn)
        const claims = yield* overlappingClaims<SentClaim, Error>(lateLease(control))
        const path: ClaimPath = { control, pool, gate, demand, claims }

        const claiming =
          beside !== undefined
            ? besideControl(path, beside)
            : signals !== undefined && woken
              ? wokenControl(path, signals)
              : gatedControl(path)

        const exit = yield* Effect.exit(
          runReplica(claiming, input.executor, signals, pool, holds).pipe(
            Effect.ensuring(claims.end),
            Effect.tap(({ status }) => (status === 'completed' && gate !== undefined ? gate.finish : Effect.void)),
            Effect.ensuring(gate?.free ?? Effect.void)
          )
        )

        turn = undefined

        if (demand !== undefined) yield* demand.free

        if (Exit.isFailure(exit)) {
          // It backs off, and a permit that came to its place meanwhile would wait with it.
          if (place !== undefined) yield* place.leave

          const error = Option.filter(
            Cause.findErrorOption(exit.cause),
            failure => failure instanceof RunnerReplicaError
          )

          if (Option.isSome(error) && error.value.kind === 'unauthorized') return yield* error.value
          yield* Effect.logError('runner_slot_recoverable_error', capacitySlot, Cause.pretty(exit.cause))

          const backoff = Effect.sleep(idleBackoff(failuresInARow++))
          const refused = Option.isSome(error) && error.value.operation === 'claim' && error.value.kind === 'rejected'

          // Kitman refuses a claim by what the replica last reported, so its next heartbeat may end the refusal.
          yield* refused ? Effect.raceFirst(backoff, Deferred.await(heartbeatRecorded)) : backoff
          continue
        }

        failuresInARow = 0

        if (exit.value.status === 'completed') {
          idleIterations = 0
          woken = false

          if (demand !== undefined && (yield* demand.past)) return

          if (permits !== undefined && place !== undefined && (yield* inLine(permits, place))) return
          continue
        }

        // A deferred Work Unit is released and signalled again at once: the slot backs off before claiming it again.
        if (exit.value.status === 'deferred') {
          yield* Effect.sleep(idleBackoff(idleIterations++))
          woken = true
          continue
        }

        if (demand !== undefined && (yield* demand.spare)) return

        // A compute slot without a permit asked for nothing: it looks again in its turn, whatever was signalled.
        if (permits !== undefined && place !== undefined && gate?.refused() === true) {
          if (yield* inLine(permits, place)) return
          woken = false
          continue
        }

        if (place !== undefined) yield* place.leave

        // A signal lost anywhere between Postgres, the API and this socket must not leave the slot idle for good
        // (KIT-372): without one in IdleRecheck the slot claims anyway, past the woken slots' empty-generation check.
        if (signals !== undefined) {
          woken = Option.isSome(yield* Effect.timeoutOption(signals.workSignalledAfter(seen), IdleRecheck))
          continue
        }

        yield* Effect.sleep(idleBackoff(idleIterations++))
      }
    }).pipe(
      Effect.ensuring(
        Effect.andThen(
          place?.leave ?? Effect.void,
          Effect.suspend(() => turn?.give ?? Effect.void)
        )
      )
    )
  }

  // One heartbeat for the process, idle or busy: the replica stays fresh (lease calls need it within 120 s, and
  // it is shown as last seen) while its slots wait for work, and N busy slots do not each renew the same row.
  const heartbeat = input.control(input.slots?.[0] ?? 'io-1').heartbeatReplica

  let wakeAfterHeartbeat = false

  const wake = signals === undefined ? Effect.void : signals.push(WorkAvailable.make({}))

  const replicaHeartbeat = Effect.gen(function* () {
    while (true) {
      const exit = yield* Effect.exit(retryTransient(heartbeatCall(heartbeat)))

      if (Exit.isSuccess(exit)) {
        const recorded = nextHeartbeat
        nextHeartbeat = Deferred.makeUnsafe<void>()
        yield* Deferred.succeed(recorded, undefined)
      }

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
      ? Effect.forEach(input.slots, slot => runSlot(slot, input.pool ?? 'io'), {
          concurrency: 'unbounded',
          discard: true
        })
      : Effect.forEach(
          ResourcePools,
          pool => slotsOnDemand({ concurrency: Effect.map(input.concurrency, slots => slots[pool]), pool }),
          {
            concurrency: 'unbounded',
            discard: true
          }
        )

  // One idle slot of each pool looks for work at a time; a slot that claims some starts the next.
  function slotsOnDemand({
    concurrency,
    pool,
    beside
  }: {
    readonly concurrency: Effect.Effect<number>
    readonly pool: ResourcePool
    readonly beside?: BesideSlots
  }) {
    return Effect.scoped(
      Effect.gen(function* () {
        const fibers = yield* FiberSet.make<void, RunnerReplicaError>()
        const started = new Set<number>()
        let idle = 0
        let busySlots = 0
        // Slots whose claim may create a lease and has no answer yet: they count against the concurrency too, so two
        // slots retrying at once after it drops cannot both take new work.
        let slotsClaiming = 0
        let lastConcurrency = 0

        const startSpare: Effect.Effect<void> = Effect.gen(function* () {
          if (idle > 0 || started.size >= (yield* concurrency)) return

          let index = 0

          while (started.has(index)) index += 1

          started.add(index)
          idle += 1

          yield* FiberSet.run(
            fibers,
            runSlot(`${beside ?? pool}-${index + 1}`, pool, slotDemand(index), beside).pipe(
              Effect.ensuring(Effect.sync(() => started.delete(index)))
            )
          )
        })

        const slotDemand = (index: number): SlotDemand => {
          let busy = false
          let claiming = false

          const stopClaiming = () => {
            if (claiming) slotsClaiming -= 1
            claiming = false
          }

          let stopped = false

          // It may be told twice, when its turn for a permit comes at the same moment.
          const stop = () => {
            if (!stopped) idle -= 1
            stopped = true

            return true
          }

          let lastAsked: string | undefined

          return {
            // A request asked again may come after the concurrency dropped: it then only takes back what it was granted.
            admit: (idempotencyKey, options) =>
              Effect.map(concurrency, limit => {
                stopClaiming()
                const askedBefore = lastAsked === idempotencyKey
                lastAsked = idempotencyKey

                if (busySlots + slotsClaiming >= limit) return askedBefore ? { ...options, heldOnly: true } : undefined
                claiming = true
                slotsClaiming += 1

                return options
              }),
            answered: claimed =>
              Effect.suspend(() => {
                stopClaiming()

                if (claimed.workUnit === undefined) return Effect.void
                busy = true
                busySlots += 1
                idle -= 1

                return startSpare
              }),
            free: Effect.sync(() => {
              stopClaiming()

              if (!busy) return
              busy = false
              busySlots -= 1
              idle += 1
            }),
            past: Effect.map(concurrency, limit => stopped || ((index >= limit || busySlots >= limit) && stop())),
            spare: Effect.sync(() => idle > 1 && stop())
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

  // At least as many as the slots could run, so a slow clone or an unreachable forge leaves lanes for other
  // repositories; resolves of one repository wait for its clone in their lanes, and enough of them fill every lane.
  const resolving =
    input.resolvesBesideSlots === true
      ? slotsOnDemand({
          concurrency: Effect.map(
            input.concurrency === undefined
              ? Effect.succeed(input.slots.length)
              : Effect.map(input.concurrency, ({ io, compute }) => io + compute),
            slotCount => Math.max(MinResolvesAtOnce, slotCount)
          ),
          pool: 'io',
          beside: 'resolve'
        })
      : Effect.void

  const deploying =
    input.deploysBesideSlots === true
      ? slotsOnDemand({ concurrency: Effect.succeed(1), pool: 'io', beside: 'deploy' })
      : Effect.void

  const deployingUnnamed =
    input.unnamedDeploysBesideSlots === undefined
      ? Effect.void
      : slotsOnDemand({ concurrency: input.unnamedDeploysBesideSlots, pool: 'io', beside: 'unnamed-deploy' })

  return Effect.all([replicaHeartbeat, slots, resolving, deploying, deployingUnnamed], {
    concurrency: 'unbounded',
    discard: true
  }).pipe(Effect.andThen(Effect.never))
}

/** How many `resolveRevisions` Steps a process with few slots still runs at once. */
const MinResolvesAtOnce = 4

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
