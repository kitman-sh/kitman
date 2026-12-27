import * as Context from 'effect/Context'
import * as Console from 'effect/Console'
import * as Data from 'effect/Data'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Queue from 'effect/Queue'
import * as Runtime from 'effect/Runtime'
import type * as Scope from 'effect/Scope'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { linkManagedKitman } from './managed-install'
import type { PreparedRelease } from './runner-siblings'
import {
  listenForWorkers,
  SupervisorMessage,
  type WorkerConnection,
  type WorkerHeld,
  type WorkerMessage,
  type WorkerMode,
  workerVariables
} from './runner-supervisor-ipc'

/** A Runner's worker ended by itself, so its service manager is to start the Runner again. */
export class RunnerWorkerExited extends Data.TaggedError('RunnerWorkerExited')<{ readonly exitCode: number }> {
  override readonly [Runtime.errorExitCode] = this.exitCode

  override get message() {
    return `The Runner's worker exited with code ${this.exitCode}`
  }
}

/** A `kitman` as a worker is started from it: the program, and what comes before the CLI's own arguments. */
export type WorkerProgram = { readonly command: string; readonly args: readonly string[] }

/** The `kitman` this process runs, compiled or from a checkout. */
export const ownProgram: WorkerProgram = {
  command: process.execPath,
  args: process.argv[1] === undefined || process.argv[1].startsWith('/$bunfs/') ? [] : [process.argv[1]]
}

/** A worker's process: how it ends, with 1 for one that a signal ended, and asking it to end. */
export type WorkerProcess = { readonly exitCode: Effect.Effect<number>; readonly stop: Effect.Effect<void> }

export type SpawnWorker<R> = (
  program: WorkerProgram,
  args: readonly string[],
  env: Readonly<Record<string, string>>
) => Effect.Effect<WorkerProcess, Error, R>

/** Starts a worker that writes to this process's own output, so its log stays the service's. */
const spawnWorker: SpawnWorker<ChildProcessSpawner.ChildProcessSpawner | Scope.Scope> = (program, args, env) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const handle = yield* spawner.spawn(
      ChildProcess.make(program.command, [...program.args, ...args], {
        env,
        extendEnv: true,
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
        // In a process group of its own it would miss a terminal's Ctrl-C.
        detached: false
      })
    )

    return {
      exitCode: handle.exitCode.pipe(
        Effect.map(Number),
        Effect.orElseSucceed(() => 1)
      ),
      stop: Effect.ignore(handle.kill({ killSignal: 'SIGTERM' }))
    }
  })

/** How long a worker may take to get ready beside the one it takes over from. */
const readyWithin = Duration.minutes(10)

/** How long after the claiming worker crashed beside others the next one starts; twice as long after each crash. */
const restartAfter = (crashes: number) => Duration.seconds(Math.min(5 * 2 ** (crashes - 1), 60))

const holdsNothing: WorkerHeld = { io: 0, compute: 0, exclusive: 0, activeRunIds: [], activeAttemptIds: [] }

type Worker = {
  readonly id: string
  readonly program: WorkerProgram
  readonly process: WorkerProcess
  /** `waiting`: ready, and claiming once the one it takes over from has settled its claims. */
  state: 'starting' | 'waiting' | 'claiming' | 'draining'
  held: WorkerHeld
  connection?: WorkerConnection
  /** Why it stopped, or was stopped, when it said so. */
  reason?: string
  stopped: boolean
  /** The release it asked to hand over to, until that one is started. */
  wants?: PreparedRelease
  leaving?: 'asked' | 'answered'
}

type Permit = { readonly borrower: Worker; lender?: Worker; granted: boolean }

type Handoff = {
  readonly to: Worker
  /** Gone once that worker ended, or when the new one follows a crash. */
  from?: Worker
}

type Event =
  | { readonly kind: 'connected'; readonly connection: WorkerConnection }
  | { readonly kind: 'message'; readonly workerId: string; readonly message: WorkerMessage }
  | { readonly kind: 'exited'; readonly worker: Worker; readonly exitCode: number }
  | { readonly kind: 'late'; readonly worker: Worker }
  | { readonly kind: 'restart' }

/** How long to wait for the last messages of a worker that ended. */
const lastMessagesWithin = '1 second'

/**
 * Runs a Runner's worker, and while an update hands over from one `kitman` to the next both of their workers. Workers
 * share the Runner's slots by age: each is told what those started before it still hold. It ends as its last worker did:
 * a stop on purpose ends it too, and a crash fails it.
 */
export const superviseWorkers = <R, R2>(input: {
  readonly program: WorkerProgram
  readonly args: readonly string[]
  readonly spawn: SpawnWorker<R>
  /** Points the machine's `kitman` at a binary, and keeps those that still run or are to start. */
  readonly link: (kitman: string, keep: readonly string[]) => Effect.Effect<void, Error, R2>
}) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<Event>()
    const token = SecureRandom.uuidV4Unsafe()
    /** From the oldest. */
    const workers = new Map<string, Worker>()
    const permits = new Map<string, Permit>()
    const disconnected = new Set<string>()
    let handoff: Handoff | undefined
    let program = input.program
    let lastExit = 0
    let crashes = 0
    let restarting = false
    let stopping = false
    let unreaped: string[] = []

    const port = yield* listenForWorkers({
      token,
      connected: connection => Queue.offerUnsafe(events, { kind: 'connected', connection }),
      received: (workerId, message) => Queue.offerUnsafe(events, { kind: 'message', workerId, message }),
      closed: workerId => disconnected.add(workerId)
    })

    const send = (worker: Worker, message: SupervisorMessage) => worker.connection?.send(message) ?? Effect.void

    const claimingWorker = () => [...workers.values()].find(({ state }) => state === 'claiming')

    const start = (from: WorkerProgram, mode: WorkerMode) =>
      Effect.gen(function* () {
        const id = SecureRandom.uuidV4Unsafe()

        const worker: Worker = {
          id,
          program: from,
          process: yield* input.spawn(from, input.args, workerVariables({ port, token, workerId: id, mode })),
          state: 'starting',
          held: holdsNothing,
          stopped: false
        }

        workers.set(id, worker)

        yield* worker.process.exitCode.pipe(
          Effect.tap(() =>
            worker.connection === undefined
              ? Effect.void
              : Effect.gen(function* () {
                  while (!disconnected.has(id)) yield* Effect.sleep('10 millis')
                }).pipe(Effect.timeoutOption(lastMessagesWithin))
          ),
          Effect.flatMap(exitCode => Queue.offer(events, { kind: 'exited', worker, exitCode })),
          Effect.forkScoped
        )

        if (mode !== 'cold')
          yield* Effect.sleep(readyWithin).pipe(
            Effect.andThen(Queue.offer(events, { kind: 'late', worker })),
            Effect.forkScoped
          )

        return worker
      })

    /** What the workers started before `worker` hold, with the permits a worker that is gone had lent them. */
    const olderThan = (worker: Worker) => {
      const all = [...workers.values()]
      const older = all.slice(0, all.indexOf(worker))

      const orphaned = [...permits.values()].filter(
        ({ borrower, lender, granted }) => granted && lender === undefined && older.includes(borrower)
      )

      const sum = (count: (held: WorkerHeld) => number) => older.reduce((total, { held }) => total + count(held), 0)

      return {
        io: sum(({ io }) => io),
        compute: sum(({ compute }) => compute) + orphaned.length,
        exclusive: sum(({ exclusive }) => exclusive),
        drainingRunIds: [...new Set(older.flatMap(({ held }) => held.activeRunIds))],
        hasDrainingWork: older.length > 0
      }
    }

    const tellOccupied = Effect.suspend(() =>
      Effect.forEach(
        [...workers.values()].filter(({ state }) => state === 'claiming' || state === 'draining'),
        worker => send(worker, SupervisorMessage.cases.occupied.make(olderThan(worker))),
        { discard: true }
      )
    )

    const askForPermits = (lender: Worker) =>
      Effect.forEach(
        [...permits].filter(([, permit]) => permit.lender === undefined && !permit.granted),
        ([requestId, permit]) => {
          permit.lender = lender

          return send(lender, SupervisorMessage.cases.request_compute_permit.make({ requestId }))
        },
        { discard: true }
      )

    const reapLeft = (worker: Worker) => {
      const attemptIds = unreaped
      unreaped = []

      return attemptIds.length === 0
        ? Effect.void
        : send(worker, SupervisorMessage.cases.reap_attempts.make({ attemptIds }))
    }

    /** Starts the release the claiming worker asked for, once no other update is under way. */
    const startWanted = Effect.gen(function* () {
      const worker = claimingWorker()

      if (stopping || handoff !== undefined || worker?.wants === undefined) return
      const { version, kitman } = worker.wants
      delete worker.wants

      yield* Console.error(`Runner supervisor: starting kitman ${version} beside the one that runs`)
      yield* start({ command: kitman, args: [] }, 'handoff').pipe(
        Effect.matchEffect({
          onSuccess: to => Effect.sync(() => (handoff = { from: worker, to })),
          onFailure: ({ message }) => send(worker, SupervisorMessage.cases.handoff_failed.make({ reason: message }))
        })
      )
    })

    /** Lets `worker` claim, once it knows what is left to it. */
    const letClaim = (worker: Worker) =>
      Effect.gen(function* () {
        if (stopping) return
        worker.state = 'claiming'
        program = worker.program
        handoff = undefined
        yield* reapLeft(worker)
        yield* tellOccupied
        yield* askForPermits(worker)
        yield* startWanted
      })

    /**
     * Tells each worker that leaves whether it is the last. One still starting may end without asking, so the answer
     * waits until that one is ready, asks or ends.
     */
    const answerLeaving = Effect.suspend(() => {
      const all = [...workers.values()]
      const staying = all.filter(({ leaving }) => leaving === undefined)

      if (staying.length > 0 && staying.every(({ state }) => state === 'starting')) return Effect.void
      const asked = all.filter(({ leaving }) => leaving === 'asked')
      const last = staying.length === 0 ? asked.at(-1) : undefined

      return Effect.forEach(
        asked,
        worker => {
          worker.leaving = 'answered'

          return send(worker, SupervisorMessage.cases.may_leave.make({ last: worker === last }))
        },
        { discard: true }
      )
    })

    const endPermits = (worker: Worker) =>
      Effect.gen(function* () {
        for (const [requestId, permit] of permits) {
          if (permit.borrower === worker) {
            permits.delete(requestId)

            if (permit.lender !== undefined)
              yield* send(permit.lender, SupervisorMessage.cases.release_compute_permit.make({ requestId }))
          } else if (permit.lender === worker) delete permit.lender
        }
      })

    const becameReady = (worker: Worker) =>
      Effect.gen(function* () {
        if (stopping || worker.state !== 'starting') return

        if (handoff?.to !== worker) return yield* letClaim(worker)
        const { from } = handoff

        const inUse = [...workers.values()].flatMap(({ program: { command }, wants }) =>
          wants === undefined ? [command] : [command, wants.kitman]
        )

        const linkError = yield* input
          .link(worker.program.command, [...inUse, input.program.command])
          .pipe(Effect.as(undefined), Effect.catch(Effect.succeed))

        if (linkError !== undefined) {
          yield* Console.error(`Runner supervisor: \`kitman\` still links to the version before: ${linkError.message}`)

          // The next start of the service would return to the version before, so the one that claims goes on instead.
          if (from?.state === 'claiming') {
            worker.reason = `\`kitman\` could not be linked to it: ${linkError.message}`
            yield* Effect.forkScoped(worker.process.stop)

            return
          }
        }

        worker.state = 'waiting'

        // One that follows a crash finds it draining already.
        if (from === undefined || from.state === 'draining') return yield* letClaim(worker)

        yield* send(from, SupervisorMessage.cases.handoff_ready.make({}))
      })

    const received = (worker: Worker, message: WorkerMessage) =>
      Match.valueTags(message, {
        ready: () =>
          Effect.suspend(() => {
            // One that Kitman refused starts over in its process.
            delete worker.leaving

            return becameReady(worker)
          }),
        stopped: ({ reason }) =>
          Effect.sync(() => {
            worker.stopped = true
            worker.reason = reason
          }),
        occupied: ({ _tag, final, ...held }) =>
          Effect.gen(function* () {
            worker.held = held

            if (!final) return yield* tellOccupied
            worker.state = 'draining'

            // What it had not lent yet is for the new worker to lend.
            for (const permit of permits.values()) if (permit.lender === worker && !permit.granted) delete permit.lender

            yield* handoff?.from === worker && handoff.to.state === 'waiting' ? letClaim(handoff.to) : tellOccupied
          }),
        handoff: ({ version, kitman }) =>
          Effect.suspend(() => {
            worker.wants = { version, kitman }

            return startWanted
          }),
        leaving: () => Effect.sync(() => (worker.leaving = 'asked')),
        request_compute_permit: ({ requestId }) =>
          Effect.suspend(() => {
            permits.set(requestId, { borrower: worker, granted: false })
            const lender = claimingWorker()

            return lender === undefined || lender === worker ? Effect.void : askForPermits(lender)
          }),
        release_compute_permit: ({ requestId }) =>
          Effect.suspend(() => {
            const permit = permits.get(requestId)
            permits.delete(requestId)

            return permit?.lender === undefined
              ? tellOccupied
              : send(permit.lender, SupervisorMessage.cases.release_compute_permit.make({ requestId }))
          }),
        compute_permit_granted: ({ requestId }) =>
          Effect.suspend(() => {
            const permit = permits.get(requestId)

            // It was withdrawn meanwhile.
            if (permit === undefined || permit.lender !== worker) return Effect.void
            permit.granted = true

            return send(permit.borrower, SupervisorMessage.cases.compute_permit_granted.make({ requestId }))
          })
      })

    const restartSoon = Effect.gen(function* () {
      if (stopping) return
      crashes += 1
      restarting = true
      yield* Effect.sleep(restartAfter(crashes)).pipe(
        Effect.andThen(Queue.offer(events, { kind: 'restart' })),
        Effect.forkScoped
      )
    })

    const exited = (worker: Worker, exitCode: number) =>
      Effect.gen(function* () {
        const crashed = exitCode !== 0 && !worker.stopped
        const claimed = worker.state === 'claiming'
        workers.delete(worker.id)
        yield* endPermits(worker)

        if (crashed) unreaped.push(...worker.held.activeAttemptIds)

        if (handoff?.to === worker) {
          const { from } = handoff
          const wasWaiting = worker.state === 'waiting'
          handoff = undefined

          // Told that the new one was ready, the old one claims no more, so another must.
          if (from === undefined || wasWaiting) {
            lastExit = exitCode === 0 ? 1 : exitCode
            yield* restartSoon
          } else
            yield* send(
              from,
              SupervisorMessage.cases.handoff_failed.make({
                reason: worker.reason ?? `it exited with code ${exitCode} before it was ready`
              })
            )
        } else if (handoff?.from === worker) {
          delete handoff.from
          lastExit = crashed ? exitCode : 0

          if (handoff.to.state === 'waiting') yield* letClaim(handoff.to)
        } else if (claimed || worker.state === 'starting') {
          lastExit = crashed ? exitCode : 0

          if (crashed && workers.size > 0) yield* restartSoon
        }

        const claiming = claimingWorker()

        if (claiming !== undefined) yield* reapLeft(claiming)
        yield* tellOccupied
        yield* startWanted
      })

    const handle = (event: Event) => {
      switch (event.kind) {
        case 'connected':
          return Effect.sync(() => {
            const worker = workers.get(event.connection.workerId)

            if (worker !== undefined) worker.connection = event.connection
          })
        case 'message': {
          const worker = workers.get(event.workerId)

          return worker === undefined ? Effect.void : received(worker, event.message)
        }

        case 'exited':
          return exited(event.worker, event.exitCode)
        case 'late': {
          const { worker } = event

          if (worker.state !== 'starting' || !workers.has(worker.id)) return Effect.void
          worker.reason ??= `it was not ready within ${Duration.toMinutes(readyWithin)} minutes`

          return Effect.asVoid(Effect.forkScoped(worker.process.stop))
        }

        case 'restart':
          return Effect.gen(function* () {
            if (stopping || [...workers.values()].every(({ leaving }) => leaving !== undefined)) return
            restarting = false
            yield* start(program, 'replacement').pipe(
              Effect.matchEffect({
                onSuccess: to =>
                  Effect.sync(() => {
                    const from = claimingWorker()
                    handoff = from === undefined ? { to } : { from, to }
                  }),
                onFailure: ({ message }) =>
                  Effect.andThen(Console.error(`Runner supervisor: no worker started: ${message}`), restartSoon)
              })
            )
          })
      }
    }

    yield* start(program, 'cold')

    /** Only its wait for the next event can be interrupted, so each one is handled whole. */
    const untilAllEnded = Effect.uninterruptibleMask(restore =>
      Effect.gen(function* () {
        while (workers.size > 0) {
          yield* handle(yield* restore(Queue.take(events)))
          yield* answerLeaving
        }
      })
    )

    const stopWorkers = Effect.gen(function* () {
      stopping = true
      yield* Effect.forEach(workers.values(), ({ process }) => Effect.forkScoped(process.stop), { discard: true })
      yield* untilAllEnded
    })

    yield* untilAllEnded.pipe(Effect.onInterrupt(() => stopWorkers))

    if (restarting) yield* Effect.logWarning('runner_worker_not_restarted', 'its last sibling ended first')

    if (lastExit !== 0) return yield* new RunnerWorkerExited({ exitCode: lastExit })
  }).pipe(Effect.scoped)

/** Ends this process; tests substitute one that goes on. */
export const EndProcess = Context.Reference<(exitCode: number) => Effect.Effect<void>>('kitman/cli/EndProcess', {
  defaultValue: () => exitCode => Effect.sync(() => process.exit(exitCode))
})

/** `kitman runner start` on a machine whose service manager starts it: supervises workers that run the same command. */
export const runRunnerSupervisor = (args: readonly string[], program: WorkerProgram = ownProgram) =>
  Effect.gen(function* () {
    const endProcess = yield* EndProcess

    yield* superviseWorkers({ program, args, spawn: spawnWorker, link: linkManagedKitman }).pipe(
      // An interrupted program exits with 130, which a service manager takes for a failure.
      Effect.onInterrupt(() => endProcess(0))
    )
  })
