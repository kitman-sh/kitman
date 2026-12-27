import { describe, expect, it } from '@effect/vitest'
import * as BunServices from '@effect/platform-bun/BunServices'
import { computePermits } from '@kitman/agent-runtime/runner-replica'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { linkManagedKitman } from './managed-install'
import { HandoffFailed, type RunnerSiblings, supervisedSiblings } from './runner-siblings'
import { RunnerWorkerExited, type SpawnWorker, superviseWorkers } from './runner-supervisor'
import {
  connectToSupervisor,
  listenForWorkers,
  SupervisorUnavailable,
  type WorkerEnvironment,
  type WorkerHeld,
  WorkerMessage,
  workerModeOf
} from './runner-supervisor-ipc'
import { cliTest, installKitmanVersions } from './test-support'

const until = (what: string, holds: () => boolean) =>
  Effect.gen(function* () {
    while (!holds()) yield* Effect.sleep('10 millis')
  }).pipe(Effect.timeoutOrElse({ duration: '15 seconds', orElse: () => Effect.die(`never saw ${what}`) }))

const supervisorProcess = (ends: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const handle = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [`${import.meta.dirname}/runner-supervisor.fixture.ts`, ends], {
        extendEnv: true,
        stdin: 'ignore'
      })
    )

    const output = { stdout: '', stderr: '' }

    const gather = (stream: 'stdout' | 'stderr') =>
      Stream.runForEach(Stream.decodeText(handle[stream]), text => Effect.sync(() => (output[stream] += text)))

    const gathered = yield* Effect.forkScoped(
      Effect.all([gather('stdout'), gather('stderr')], { concurrency: 'unbounded' })
    )

    return { handle, output, exitCode: Effect.andThen(Fiber.await(gathered), Effect.map(handle.exitCode, Number)) }
  })

describe('the process kitman runner start is on a machine', () => {
  for (const signal of ['SIGTERM', 'SIGINT'] as const)
    it.live(`passes ${signal} to its worker, waits until that has finished, and exits 0`, () =>
      Effect.gen(function* () {
        const { handle, output, exitCode } = yield* supervisorProcess('serves')
        yield* until('the ready worker', () => output.stdout.includes('worker ready'))
        yield* Effect.forkScoped(Effect.ignore(handle.kill({ killSignal: signal })))

        expect(yield* exitCode).toBe(0)
        expect(output.stdout).toContain('worker finished')
        // What a worker writes is the service's own output.
        expect(output.stderr).toContain('worker error')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

  it.live.each([
    { ends: 'exits-0', code: 0 },
    { ends: 'stops', code: 0 },
    { ends: 'crashes', code: 1 }
  ])('exits $code when its worker $ends', ({ ends, code }) =>
    Effect.gen(function* () {
      const { exitCode } = yield* supervisorProcess(ends)

      expect(yield* exitCode).toBe(code)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('the connection of a worker to its supervisor', () => {
  it.live('takes a worker that gives its token, and cuts off one that does not', () =>
    Effect.gen(function* () {
      const connected: string[] = []
      const received: WorkerMessage[] = []

      const port = yield* listenForWorkers({
        token: 'right',
        connected: ({ workerId }) => connected.push(workerId),
        received: (_, message) => received.push(message),
        closed: () => undefined
      })

      const refused = yield* connectToSupervisor({ port, token: 'wrong', workerId: 'stranger', mode: 'cold' })
      expect(yield* Effect.flip(refused.lost)).toBeInstanceOf(SupervisorUnavailable)

      const siblings = yield* supervisedSiblings({ port, token: 'right', workerId: 'worker', mode: 'cold' })
      yield* siblings.activate({ permits: computePermits(Effect.succeed(1)), reap: () => Effect.void })
      yield* until('its ready', () => received.length > 0)

      expect(connected).toEqual(['worker'])
      expect(received).toEqual([WorkerMessage.cases.ready.make({})])

      // A crash right after a claim leaves no time for the next periodic report.
      const held = holding({ io: 1, activeAttemptIds: ['just-claimed'] })
      yield* siblings.reportNow(Effect.succeed(held))
      yield* until('its report', () => received.length > 1)
      expect(received[1]).toEqual(WorkerMessage.cases.occupied.make({ ...held, final: false }))
    }).pipe(Effect.scoped)
  )
})

const holding = (held: Partial<WorkerHeld>): WorkerHeld => ({
  io: 0,
  compute: 0,
  exclusive: 0,
  activeRunIds: [],
  activeAttemptIds: [],
  ...held
})

type Link<R> = Parameters<typeof superviseWorkers<never, R>>[0]['link']

/** A supervisor of workers in this process, each of which a test drives through its `RunnerSiblings`. */
const supervisedWith = Effect.fnUntraced(function* <R = never>({
  link = () => Effect.void,
  first = 'v1'
}: { readonly link?: Link<R>; readonly first?: string } = {}) {
  const workers: {
    readonly command: string
    readonly environment: WorkerEnvironment
    readonly ended: Deferred.Deferred<number>
    /** What it does once told to stop; by default it exits at once. */
    onStop: Effect.Effect<void>
  }[] = []

  const linked: { readonly kitman: string; readonly keep: readonly string[] }[] = []

  const spawn: SpawnWorker<never> = ({ command }, _args, env) =>
    Effect.gen(function* () {
      const ended = yield* Deferred.make<number>()

      const started = {
        command,
        ended,
        onStop: Effect.asVoid(Deferred.succeed(ended, 0)),
        environment: {
          port: Number(env.KITMAN_SUPERVISOR_PORT),
          token: env.KITMAN_SUPERVISOR_TOKEN ?? '',
          workerId: env.KITMAN_WORKER_ID ?? '',
          mode: workerModeOf(env.KITMAN_WORKER_MODE)
        }
      }

      workers.push(started)

      return { exitCode: Deferred.await(ended), stop: Effect.suspend(() => started.onStop) }
    })

  const supervisor = yield* superviseWorkers({
    program: { command: first, args: [] },
    args: [],
    spawn,
    link: (kitman, keep) =>
      Effect.andThen(
        Effect.sync(() => void linked.push({ kitman, keep })),
        link(kitman, keep)
      )
  }).pipe(Effect.forkScoped)

  /** The `nth` worker the supervisor started, with `compute` slots for checks. */
  const worker = (nth: number, compute = 1) =>
    Effect.gen(function* () {
      yield* until(`worker ${nth}`, () => workers.length >= nth)
      const started = workers[nth - 1] ?? (yield* Effect.die('no worker'))
      const siblings: RunnerSiblings = yield* supervisedSiblings(started.environment)
      const permits = computePermits(Effect.succeed(compute), { older: siblings.older })
      const reaped: string[] = []
      let held = holding({})

      return {
        command: started.command,
        siblings,
        permits,
        reaped,
        hold: (now: Partial<WorkerHeld>) => void (held = holding(now)),
        activate: Effect.andThen(
          Effect.forkScoped(siblings.report(Effect.sync(() => held))),
          siblings.activate({ permits, reap: attemptId => Effect.sync(() => void reaped.push(attemptId)) })
        ),
        handOff: (version: string) =>
          siblings.handOff?.({ version, kitman: version }) ?? Effect.die('it has no supervisor'),
        settle: Effect.suspend(() =>
          siblings.settled(
            permits,
            Effect.sync(() => held)
          )
        ),
        exit: (code: number) => Deferred.succeed(started.ended, code),
        onStop: (stopping: Effect.Effect<unknown>) => void (started.onStop = Effect.asVoid(stopping))
      }
    })

  return { supervisor, workers, linked, worker }
})

const supervised = supervisedWith()

/** `from` hands over to the next worker, which claims beside it. */
const handedOver = (
  { worker }: Effect.Success<typeof supervised>,
  from: Effect.Success<ReturnType<Effect.Success<typeof supervised>['worker']>>,
  nth: number,
  compute?: number
) =>
  Effect.gen(function* () {
    const handingOff = yield* Effect.forkScoped(from.handOff(`v${nth}`))
    const next = yield* worker(nth, compute)
    const claiming = yield* Effect.forkScoped(next.activate)
    yield* Fiber.join(handingOff)

    // Ready, it still waits for the claims of the one before it to settle.
    yield* Effect.sleep('50 millis')
    expect(claiming.pollUnsafe()).toBeUndefined()
    expect(next.siblings.claims()).toBe(false)

    yield* from.settle
    yield* Fiber.join(claiming)

    return next
  })

const slots = { io: 3, compute: 2 }

describe('workers of one Runner beside each other', () => {
  it.live('share its slots: the new one gets each as the old one frees it, and all once that is gone', () =>
    Effect.gen(function* () {
      const runner = yield* supervised
      const old = yield* runner.worker(1)
      yield* old.activate
      old.hold({ io: 2, compute: 1, activeRunIds: ['run-1', 'run-2'] })

      const fresh = yield* handedOver(runner, old, 2)

      expect(runner.linked).toEqual([{ kitman: 'v2', keep: ['v1', 'v2', 'v1'] }])
      expect(old.siblings.draining()).toBe(true)
      expect(old.siblings.claims()).toBe(false)
      expect(fresh.siblings.claims()).toBe(true)
      expect(fresh.siblings.alone()).toBe(false)
      expect(fresh.siblings.remaining(slots)).toEqual({ io: 1, compute: 1 })
      expect([...fresh.siblings.drainingRunIds()]).toEqual(['run-1', 'run-2'])

      old.hold({ io: 1, activeRunIds: ['run-2'] })
      yield* until('a freed slot', () => fresh.siblings.remaining(slots).io === 2)
      expect(fresh.siblings.remaining(slots)).toEqual({ io: 2, compute: 2 })

      yield* old.exit(0)
      yield* until('the new one alone', () => fresh.siblings.alone())
      expect(fresh.siblings.remaining(slots)).toEqual(slots)
      expect(runner.supervisor.pollUnsafe()).toBeUndefined()

      yield* fresh.exit(0)
      expect(Exit.isSuccess(yield* Fiber.await(runner.supervisor))).toBe(true)
    }).pipe(Effect.scoped)
  )

  it.live('share them among three when a release follows before the last update has finished', () =>
    Effect.gen(function* () {
      const runner = yield* supervised
      const first = yield* runner.worker(1)
      yield* first.activate
      first.hold({ io: 1 })
      const second = yield* handedOver(runner, first, 2)
      second.hold({ io: 1, compute: 1 })
      const third = yield* handedOver(runner, second, 3)

      expect(third.siblings.remaining(slots)).toEqual({ io: 1, compute: 1 })

      yield* second.exit(0)
      yield* until('the slot of the second', () => third.siblings.remaining(slots).io === 2)
      expect(third.siblings.alone()).toBe(false)

      yield* first.exit(0)
      yield* until('the third alone', () => third.siblings.alone())
    }).pipe(Effect.scoped)
  )

  it.live('share the check limit: a check an old agent Step asks for takes its permit from the new worker', () =>
    Effect.gen(function* () {
      const runner = yield* supervised
      const old = yield* runner.worker(1)
      yield* old.activate
      old.hold({ io: 1 })
      const fresh = yield* handedOver(runner, old, 2)
      const checked = yield* Deferred.make<void>()
      let checking = false

      // The new worker's own check runs first, so the old one's has to wait.
      const own = yield* fresh.permits.take
      expect(own).toBeDefined()

      const check = yield* old.permits
        .withPermit(
          Effect.andThen(
            Effect.sync(() => (checking = true)),
            Deferred.await(checked)
          )
        )
        .pipe(Effect.forkScoped)

      yield* Effect.sleep('100 millis')
      expect(checking).toBe(false)

      yield* own?.give ?? Effect.void
      yield* until('the check', () => checking)
      expect(yield* fresh.permits.full).toBe(true)
      expect(yield* fresh.permits.take).toBeUndefined()

      yield* Deferred.succeed(checked, undefined)
      yield* Fiber.join(check)

      for (let free = false; !free; free = !(yield* fresh.permits.full)) yield* Effect.sleep('10 millis')
    }).pipe(Effect.scoped, Effect.timeout('15 seconds'))
  )

  it.live('go on as before when the new one ends before it is ready, and the old one hears why', () =>
    Effect.gen(function* () {
      const runner = yield* supervised
      const old = yield* runner.worker(1)
      yield* old.activate
      const handingOff = yield* Effect.forkScoped(Effect.flip(old.handOff('v2')))
      const fresh = yield* runner.worker(2)
      yield* fresh.siblings.stopped('herdr_core_missing: herdr-core is not installed')
      yield* Effect.sleep('100 millis')
      yield* fresh.exit(0)

      expect(yield* Fiber.join(handingOff)).toEqual(
        new HandoffFailed({ reason: 'herdr_core_missing: herdr-core is not installed' })
      )
      expect(old.siblings.claims()).toBe(true)
      expect(old.siblings.draining()).toBe(false)
      expect(runner.linked).toEqual([])
      expect(runner.supervisor.pollUnsafe()).toBeUndefined()
    }).pipe(Effect.scoped)
  )

  it.live('clean up after an old one that crashes: the new one stops what its attempts left', () =>
    Effect.gen(function* () {
      const runner = yield* supervised
      const old = yield* runner.worker(1)
      yield* old.activate
      old.hold({ io: 1, activeAttemptIds: ['attempt-1'] })
      const fresh = yield* handedOver(runner, old, 2)

      yield* old.exit(1)
      yield* until('the reaped attempt', () => fresh.reaped.length > 0)

      expect(fresh.reaped).toEqual(['attempt-1'])
      yield* until('its slot', () => fresh.siblings.remaining(slots).io === 3)
      expect(runner.supervisor.pollUnsafe()).toBeUndefined()
    }).pipe(Effect.scoped)
  )

  it.live(
    'keep the old one at work when the new one crashes, and another takes its place',
    () =>
      Effect.gen(function* () {
        const runner = yield* supervised
        const old = yield* runner.worker(1)
        yield* old.activate
        old.hold({ io: 1 })
        const fresh = yield* handedOver(runner, old, 2)
        fresh.hold({ io: 1, activeAttemptIds: ['attempt-2'] })
        yield* Effect.sleep('1500 millis')
        yield* fresh.exit(1)

        const next = yield* runner.worker(3)
        yield* next.activate

        expect(next.command).toBe('v2')
        expect(next.siblings).toMatchObject({ beside: true, speaksForRunner: true })
        expect(fresh.siblings).toMatchObject({ beside: true, speaksForRunner: false })
        yield* until('the reaped attempt', () => next.reaped.includes('attempt-2'))
        expect(next.siblings.remaining(slots).io).toBe(2)
        expect(old.siblings.draining()).toBe(true)

        yield* old.exit(0)
        yield* until('the next one alone', () => next.siblings.alone())
        yield* next.exit(7)

        // Alone, a crash is for the service manager to restart from.
        expect(yield* Effect.flip(Fiber.join(runner.supervisor))).toEqual(new RunnerWorkerExited({ exitCode: 7 }))
      }).pipe(Effect.scoped),
    30_000
  )

  it.live('start a release the new one is offered before it claims, once it does', () =>
    Effect.gen(function* () {
      const runner = yield* supervised
      const old = yield* runner.worker(1)
      yield* old.activate
      old.hold({ io: 1 })
      const handingOff = yield* Effect.forkScoped(old.handOff('v2'))
      const fresh = yield* runner.worker(2)
      const handingOn = yield* Effect.forkScoped(fresh.handOff('v3'))
      yield* Effect.forkScoped(fresh.activate)
      yield* Fiber.join(handingOff)
      yield* Effect.sleep('100 millis')

      expect(handingOn.pollUnsafe()).toBeUndefined()
      expect(runner.workers).toHaveLength(2)

      yield* old.settle
      const next = yield* runner.worker(3)
      yield* Effect.forkScoped(next.activate)
      yield* Fiber.join(handingOn)
      yield* fresh.settle
      yield* until('the third claiming', () => next.siblings.claims())

      expect(next.command).toBe('v3')
      expect(next.siblings.remaining(slots).io).toBe(2)
    }).pipe(Effect.scoped)
  )

  it.live('keep a release the new one has downloaded when `kitman` is linked to the new one', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const versions = `${home}/.local/share/kitman/versions`
        const [v1, v2, v3] = ['1.0.0', '2.0.0', '3.0.0'].map(version => `${versions}/${version}/kitman`)

        if (v1 === undefined || v2 === undefined || v3 === undefined) return yield* Effect.die('no versions')
        yield* installKitmanVersions({ home, versions, names: ['0.9.0', '1.0.0', '2.0.0', '3.0.0'], linked: v1 })

        const runner = yield* supervisedWith({ link: linkManagedKitman, first: v1 })
        const old = yield* runner.worker(1)
        yield* old.activate
        const handingOff = yield* Effect.forkScoped(old.handOff(v2))
        const fresh = yield* runner.worker(2)
        yield* Effect.forkScoped(fresh.handOff(v3))
        yield* Effect.forkScoped(fresh.activate)
        yield* Fiber.join(handingOff)

        expect(runner.linked[0]?.keep).toContain(v3)
        expect((yield* fs.readDirectory(versions)).toSorted()).toEqual(['1.0.0', '2.0.0', '3.0.0'])

        yield* old.settle
        expect((yield* runner.worker(3)).command).toBe(v3)
      }).pipe(Effect.scoped)
    )
  )

  it.live('go on as before when `kitman` cannot be linked to the new one, which ends', () =>
    Effect.gen(function* () {
      const runner = yield* supervisedWith({
        link: () => Effect.fail(new HandoffFailed({ reason: 'read-only file system' }))
      })

      const old = yield* runner.worker(1)
      yield* old.activate
      const handingOff = yield* Effect.forkScoped(Effect.flip(old.handOff('v2')))
      const fresh = yield* runner.worker(2)
      yield* Effect.forkScoped(fresh.activate)

      expect((yield* Fiber.join(handingOff)).reason).toContain('read-only file system')
      expect(old.siblings.claims()).toBe(true)
      expect(old.siblings.draining()).toBe(false)
      expect(fresh.siblings.claims()).toBe(false)
      expect(runner.workers).toHaveLength(2)
      expect(runner.supervisor.pollUnsafe()).toBeUndefined()
    }).pipe(Effect.scoped, Effect.timeout('15 seconds'))
  )
})

describe('the last worker to leave', () => {
  /** Has `worker` take `after` to end its work once it is told to stop, and then ask whether it is the last. */
  const leavesOnStop = (
    { siblings, onStop, exit }: Effect.Success<ReturnType<Effect.Success<typeof supervised>['worker']>>,
    after: '0 millis' | '200 millis'
  ) => {
    const answers: boolean[] = []

    onStop(
      Effect.gen(function* () {
        yield* Effect.sleep(after)
        answers.push(yield* siblings.leavesNobody)
        yield* exit(0)
      })
    )

    return answers
  }

  it.live.each([
    { slower: 'old', oldAfter: '200 millis', freshAfter: '0 millis' },
    { slower: 'new', oldAfter: '0 millis', freshAfter: '200 millis' }
  ] as const)('is the $slower one when a stop during an update ends it last', ({ slower, oldAfter, freshAfter }) =>
    Effect.gen(function* () {
      const runner = yield* supervised
      const old = yield* runner.worker(1)
      yield* old.activate
      old.hold({ io: 1 })
      const fresh = yield* handedOver(runner, old, 2)
      const oldAnswers = leavesOnStop(old, oldAfter)
      const freshAnswers = leavesOnStop(fresh, freshAfter)

      yield* Fiber.interrupt(runner.supervisor).pipe(Effect.timeout('5 seconds'))

      expect({ old: oldAnswers, new: freshAnswers }).toEqual({ old: [slower === 'old'], new: [slower === 'new'] })
    }).pipe(Effect.scoped)
  )

  it.live('is the old one when the new one is stopped before it can ask', () =>
    Effect.gen(function* () {
      const runner = yield* supervised
      const old = yield* runner.worker(1)
      yield* old.activate
      yield* Effect.forkScoped(Effect.ignore(old.handOff('v2')))
      const fresh = yield* runner.worker(2)
      const answers = leavesOnStop(old, '0 millis')
      fresh.onStop(Effect.andThen(Effect.sleep('200 millis'), fresh.exit(0)))

      yield* Fiber.interrupt(runner.supervisor).pipe(Effect.timeout('5 seconds'))

      expect(answers).toEqual([true])
      expect(runner.workers).toHaveLength(2)
    }).pipe(Effect.scoped)
  )

  it.live('is the old one when the new one stops by itself first', () =>
    Effect.gen(function* () {
      const runner = yield* supervised
      const old = yield* runner.worker(1)
      yield* old.activate
      old.hold({ io: 1 })
      const fresh = yield* handedOver(runner, old, 2)

      yield* fresh.siblings.stopped('its credential was refused')
      expect(yield* fresh.siblings.leavesNobody).toBe(false)
      yield* fresh.exit(0)

      expect(yield* old.siblings.leavesNobody).toBe(true)
      yield* old.exit(0)
      expect(Exit.isSuccess(yield* Fiber.await(runner.supervisor))).toBe(true)
    }).pipe(Effect.scoped, Effect.timeout('5 seconds'))
  )

  it.live('is no longer leaving once it starts over in its process', () =>
    Effect.gen(function* () {
      const runner = yield* supervised
      const old = yield* runner.worker(1)
      expect(yield* old.siblings.leavesNobody).toBe(true)
      yield* old.activate

      const fresh = yield* handedOver(runner, old, 2)
      expect(yield* fresh.siblings.leavesNobody).toBe(false)
      expect(yield* old.siblings.leavesNobody).toBe(true)
    }).pipe(Effect.scoped, Effect.timeout('5 seconds'))
  )
})
