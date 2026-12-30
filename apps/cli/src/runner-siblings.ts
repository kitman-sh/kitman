import type { ComputePermits, PermitLender } from '@kitman/agent-runtime/runner-replica'
import { createId } from '@kitman/core/id'
import type { ResourcePool } from '@kitman/core/resource-class'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- its callers give it no FileSystem
import { writeFileSync } from 'node:fs'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Match from 'effect/Match'
import type * as Scope from 'effect/Scope'
import {
  connectToSupervisor,
  type SupervisorMessage,
  type SupervisorUnavailable,
  type WorkerEnvironment,
  type WorkerHeld,
  WorkerMessage
} from './runner-supervisor-ipc'

/** The worker of a release did not get ready beside this one, which goes on as before. */
export class HandoffFailed extends Data.TaggedError('HandoffFailed')<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

/** A release that is downloaded, and the binary it is in. */
export type PreparedRelease = { readonly version: string; readonly kitman: string }

/** A permit lent to an older worker, or asked for by one. */
type Loan = { fiber?: Fiber.Fiber<void>; granted: boolean }

type Pools = Readonly<Record<ResourcePool, number>>

/** The other workers of this Runner on its machine, while an update hands it from one `kitman` to the next. */
export type RunnerSiblings = {
  /** Whether it started beside a worker whose work goes on, which what it does as it starts must leave alone. */
  readonly beside: boolean
  /** Whether it reports what stops its start: no other worker claims, and one that only finishes reports nothing. */
  readonly speaksForRunner: boolean
  /** The process a service manager started: the supervisor's, when it has one. */
  readonly servicePid: number
  /** What is left of `pools` beside the work of older workers. */
  readonly remaining: (pools: Pools) => Pools
  /** The compute work of older workers. */
  readonly older: () => { readonly compute: number; readonly exclusive: number }
  /** The Runs older workers still work on. */
  readonly drainingRunIds: () => ReadonlySet<string>
  /** Whether it is the one worker that claims, and so removes what settled Runs left. */
  readonly claims: () => boolean
  /** Whether it handed over, and only finishes its work. */
  readonly draining: () => boolean
  /** Whether no other worker runs, so nothing on this machine is another's. */
  readonly alone: () => boolean
  /** Reports it ready, then waits until it may claim; `reap` stops what a worker that crashed left of an attempt. */
  readonly activate: (options: {
    readonly permits: ComputePermits
    readonly reap: (attemptId: string) => Effect.Effect<void>
  }) => Effect.Effect<void, never, Scope.Scope>
  /** Reports what `held` says each time it changed. */
  readonly report: (held: Effect.Effect<WorkerHeld>) => Effect.Effect<never>
  /** Reports it at once, so what it just claimed is stopped even if it crashes before the next report. */
  readonly reportNow: (held: Effect.Effect<WorkerHeld>) => Effect.Effect<void>
  /** Starts `release` beside this worker, and returns once that one is ready and this one is to claim nothing more. */
  readonly handOff: ((release: PreparedRelease) => Effect.Effect<void, HandoffFailed>) | undefined
  /** Tells the new worker that no claim of this one is open, so what `held` says now only shrinks. */
  readonly settled: (permits: ComputePermits, held: Effect.Effect<WorkerHeld>) => Effect.Effect<void>
  /** Says that it stops for a Problem only a person can fix. */
  readonly stopped: (reason: string) => Effect.Effect<void>
  /** Whether it is the last worker to leave as it stops, which its supervisor knows; asked once its work ended. */
  readonly leavesNobody: Effect.Effect<boolean>
  /** Fails once its supervisor is gone. */
  readonly lost: Effect.Effect<never, SupervisorUnavailable>
}

const noRuns: ReadonlySet<string> = new Set()

/** A Runner without a supervisor, as in a container. */
export const noSiblings: RunnerSiblings = {
  beside: false,
  speaksForRunner: true,
  servicePid: process.pid,
  remaining: pools => pools,
  older: () => ({ compute: 0, exclusive: 0 }),
  drainingRunIds: () => noRuns,
  claims: () => true,
  draining: () => false,
  alone: () => true,
  activate: () => Effect.void,
  report: () => Effect.never,
  reportNow: () => Effect.void,
  handOff: undefined,
  settled: () => Effect.void,
  stopped: () => Effect.void,
  leavesNobody: Effect.succeed(true),
  lost: Effect.never
}

/** A Runner alone in its container, which writes its process id to `readyFile` once it takes work. */
export const containerSiblings = (readyFile: string | undefined): RunnerSiblings =>
  readyFile === undefined
    ? noSiblings
    : {
        ...noSiblings,
        activate: () => Effect.sync(() => writeFileSync(readyFile, String(process.pid)))
      }

const reportEvery = '1 second'

/** This worker's siblings, as its supervisor tells it of them. */
export const supervisedSiblings = (
  environment: WorkerEnvironment
): Effect.Effect<RunnerSiblings, SupervisorUnavailable, Scope.Scope> =>
  Effect.gen(function* () {
    const connection = yield* connectToSupervisor(environment)
    const scope = yield* Effect.scope
    const beside = environment.mode !== 'cold'
    const servicePid = process.ppid

    let older: Pick<Extract<SupervisorMessage, { _tag: 'occupied' }>, 'io' | 'compute' | 'exclusive'> = {
      io: 0,
      compute: 0,
      exclusive: 0
    }

    let drainingRunIds = noRuns
    let othersRun = beside
    let mayClaim = !beside
    let draining = false
    let handoff: Deferred.Deferred<void, HandoffFailed> | undefined
    let active: Parameters<RunnerSiblings['activate']>[0] | undefined
    let lastReport = ''
    const activated = yield* Deferred.make<void>()
    let mayLeave: Deferred.Deferred<boolean> | undefined
    /** What it lends its older siblings, by request, and whether each was granted. */
    const lent = new Map<string, Loan>()
    const borrowed = new Map<string, Deferred.Deferred<void>>()

    const lend = (requestId: string, permits: ComputePermits) =>
      Effect.gen(function* () {
        const loan: Loan = { granted: false }
        lent.set(requestId, loan)

        loan.fiber = yield* permits
          .withPermit(
            Effect.suspend(() => {
              loan.granted = true

              return Effect.andThen(
                connection.send(WorkerMessage.cases.compute_permit_granted.make({ requestId })),
                Effect.never
              )
            })
          )
          .pipe(Effect.forkIn(scope))
      })

    const endLoan = (requestId: string) =>
      Effect.suspend(() => {
        const loan = lent.get(requestId)
        lent.delete(requestId)

        return loan?.fiber === undefined ? Effect.void : Fiber.interrupt(loan.fiber)
      })

    const reaping = (attemptIds: readonly string[]) =>
      Effect.suspend(() =>
        active === undefined
          ? Effect.void
          : Effect.forEach(attemptIds, active.reap, { concurrency: 'unbounded', discard: true })
      )

    const take = (message: SupervisorMessage) =>
      Match.valueTags(message, {
        occupied: occupied =>
          Effect.suspend(() => {
            older = occupied
            drainingRunIds = new Set(occupied.drainingRunIds)
            othersRun = occupied.hasDrainingWork
            mayClaim = !draining

            return Effect.andThen(active?.permits.notify ?? Effect.void, Deferred.succeed(activated, undefined))
          }),
        handoff_ready: () =>
          Effect.suspend(() => {
            draining = true
            mayClaim = false

            return handoff === undefined ? Effect.void : Deferred.succeed(handoff, undefined)
          }),
        handoff_failed: ({ reason }) =>
          Effect.suspend(() =>
            handoff === undefined ? Effect.void : Deferred.fail(handoff, new HandoffFailed({ reason }))
          ),
        may_leave: ({ last }) =>
          Effect.suspend(() => (mayLeave === undefined ? Effect.void : Deferred.succeed(mayLeave, last))),
        request_compute_permit: ({ requestId }) =>
          Effect.suspend(() => (active === undefined || draining ? Effect.void : lend(requestId, active.permits))),
        release_compute_permit: ({ requestId }) => endLoan(requestId),
        compute_permit_granted: ({ requestId }) =>
          Effect.suspend(() => {
            const waiting = borrowed.get(requestId)

            return waiting === undefined ? Effect.void : Deferred.succeed(waiting, undefined)
          }),
        reap_attempts: ({ attemptIds }) => reaping(attemptIds)
      })

    yield* Effect.flatMap(connection.receive, take).pipe(Effect.forever, Effect.forkScoped)

    const send = (held: Effect.Effect<WorkerHeld>, final: boolean) =>
      Effect.flatMap(held, now => {
        const said = JSON.stringify(now)

        if (said === lastReport && !final) return Effect.void
        lastReport = said

        return connection.send(WorkerMessage.cases.occupied.make({ ...now, final }))
      })

    const borrow: PermitLender = work =>
      Effect.acquireUseRelease(
        Effect.gen(function* () {
          const requestId = createId()
          const granted = yield* Deferred.make<void>()

          borrowed.set(requestId, granted)
          yield* connection.send(WorkerMessage.cases.request_compute_permit.make({ requestId }))

          return { requestId, granted }
        }),
        ({ granted }) => Effect.andThen(Deferred.await(granted), work),
        ({ requestId }) =>
          Effect.suspend(() => {
            borrowed.delete(requestId)

            return connection.send(WorkerMessage.cases.release_compute_permit.make({ requestId }))
          })
      )

    return {
      beside,
      speaksForRunner: environment.mode !== 'handoff',
      servicePid,
      remaining: pools => ({
        io: Math.max(0, pools.io - older.io),
        compute: Math.max(0, pools.compute - older.compute)
      }),
      older: () => older,
      drainingRunIds: () => drainingRunIds,
      claims: () => mayClaim,
      draining: () => draining,
      alone: () => mayClaim && !othersRun,
      activate: options =>
        Effect.gen(function* () {
          active = options
          yield* connection.send(WorkerMessage.cases.ready.make({}))

          if (beside) yield* Deferred.await(activated)
        }),
      report: held => Effect.forever(Effect.andThen(send(held, false), Effect.sleep(reportEvery))),
      reportNow: held => send(held, false),
      handOff: ({ version, kitman }) =>
        Effect.gen(function* () {
          const asked = yield* Deferred.make<void, HandoffFailed>()
          handoff = asked
          yield* connection.send(WorkerMessage.cases.handoff.make({ version, kitman }))
          yield* Deferred.await(asked)
        }).pipe(Effect.ensuring(Effect.sync(() => (handoff = undefined)))),
      settled: (permits, held) =>
        Effect.gen(function* () {
          // The new worker lends these from now on.
          for (const [requestId, { granted }] of lent) if (!granted) yield* endLoan(requestId)
          yield* permits.borrowFrom(borrow)
          yield* send(held, true)
        }),
      stopped: reason => connection.send(WorkerMessage.cases.stopped.make({ reason })),
      leavesNobody: Effect.gen(function* () {
        const answer = yield* Deferred.make<boolean>()
        mayLeave = answer
        yield* connection.send(WorkerMessage.cases.leaving.make({}))

        return yield* Effect.raceFirst(
          Deferred.await(answer),
          // Without its supervisor, what it heard last has to do.
          connection.lost.pipe(Effect.orElseSucceed(() => !draining && !othersRun))
        )
      }),
      lost: connection.lost
    } satisfies RunnerSiblings
  })
