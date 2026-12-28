import { describe, expect, it } from '@effect/vitest'
import { checkedOrigin, checkedWork } from '@kitman/agent-runtime/checked-origin.test-support'
import { engineRunningHere } from '@kitman/agent-runtime/check-engine.test-support'
import { HerdrCore } from '@kitman/agent-runtime/herdr-core-connection'
import { makeFakeHerdrCore } from '@kitman/agent-runtime/herdr-core-connection.test-support'
import type { VerificationWorkUnit, WorkUnit } from '@kitman/core'
import { createId } from '@kitman/core/id'
import { RunnerRpcError, UpdateAvailable, WorkAvailable } from '@kitman/live/rpc/runner'
import type { RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import { ContainerMarkers, OpenRunnerRpc, runEffect, RunningKitmanVersion, SandboxHostProbe } from './commands'
import { ServiceManager } from './init'
import { linkManagedKitman } from './managed-install'
import { OpenRunnerEngine } from './runner-engine'
import {
  apiUrl,
  fakeKitman,
  idleRunnerRpc,
  srtHost,
  storeRunnerCredential,
  stubCommands,
  withSettings
} from './runner-start.test-support'
import { OpenHerdrCore } from './runner-startup'
import { type SpawnWorker, superviseWorkers } from './runner-supervisor'
import {
  cliTest,
  type CliTestServices,
  fakeServiceManager,
  makeDir,
  runnerRelease,
  withFetch,
  writeText
} from './test-support'

const heartbeatRoute = 'POST /v1/runners/runner-1/heartbeat'

const platform = process.platform === 'darwin' ? 'darwin' : 'linux'

const versionsIn = (home: string) =>
  platform === 'darwin' ? `${home}/Library/Application Support/kitman/versions` : `${home}/.local/share/kitman/versions`

type Claimed = { readonly id: string; readonly pool: 'io' | 'compute'; readonly by: string; readonly nth: number }

/** Kitman with a queue that never empties; what each worker claims, completes and gives back. */
const endlessQueue = (home: string, checked: VerificationWorkUnit) => {
  /** Each agent works until the test has it submit its Output. */
  const core = makeFakeHerdrCore({ holdsTurn: true })
  const claimed: Claimed[] = []
  const running = new Map<string, Claimed>()
  const completed: { readonly id: string; readonly by: string; readonly status: string }[] = []
  const givenBack: string[] = []
  const finished = new Set<string>()
  const peak = { io: 0, compute: 0 }
  const queueId = createId()
  const queuedDeploys: string[] = []
  let emptied = 0

  const waits = (id: string) => [{ name: 'waits', command: `until [ -f ${home}/finished-${id} ]; do sleep 0.05; done` }]

  const runningIn = (pool: Claimed['pool']) => [...running.values()].filter(work => work.pool === pool)

  const next = (pool: Claimed['pool'], capacitySlot: string, by: string): WorkUnit => {
    const nth = claimed.length + 1
    // Runners stop leftover processes by Work Unit id, also those of this test in another checkout.
    const id = `${pool}-${nth}-${queueId}`
    const work = { id, pool, by, nth }

    claimed.push(work)
    running.set(id, work)
    peak[pool] = Math.max(peak[pool], runningIn(pool).length)

    const { lease } = checked
    const unit = { id, runId: `run-${id}`, lease: { ...lease, leaseId: `lease-${id}`, capacitySlot } }

    return pool === 'compute'
      ? {
          ...checked,
          ...unit,
          checks: waits(id)
        }
      : {
          ...unit,
          kind: 'agent_step',
          workspaceId: checked.workspaceId,
          teamId: 'team-1',
          stepKey: 'draft',
          resourceClass: 'io',
          attempt: 1,
          brief: { stepAttemptId: id, harness: 'pi', prompt: 'Draft', outputSchema: { type: 'object' } },
          stepCredential: 'step-credential',
          checkout: 'none'
        }
  }

  const deploy = (id: string, capacitySlot: string): WorkUnit => ({
    ...checked,
    id,
    runId: `run-${id}`,
    lease: { ...checked.lease, leaseId: `lease-${id}`, capacitySlot },
    checks: [{ name: 'deploys', command: 'true' }]
  })

  const end = (id: string) => {
    running.delete(id)

    if (running.size === 0) emptied += 1
  }

  const rpc = (by: string, listen: RunnerRpcClient['listen']): RunnerRpcClient => ({
    ...idleRunnerRpc,
    claim: ({ capacitySlot, pool, unnamedDeployOnly }) =>
      Effect.suspend(() => {
        const deployId = unnamedDeployOnly === true ? queuedDeploys.shift() : undefined

        if (deployId !== undefined) return Effect.succeed({ workUnit: deploy(deployId, capacitySlot) })

        // A claim beside the slots looks only for work of a kind this queue has none of.
        if ((pool !== 'io' && pool !== 'compute') || !capacitySlot.startsWith(`${pool}-`))
          return Effect.as(Effect.sleep('1 second'), {})

        return Effect.succeed({ workUnit: next(pool, capacitySlot, by) })
      }),
    heartbeat: ({ workUnitId }) => Effect.sync(() => ({ settled: false, outputSubmitted: finished.has(workUnitId) })),
    complete: ({ workUnitId, outcome }) =>
      Effect.sync(() => {
        completed.push({ id: workUnitId, by, status: outcome.status })
        end(workUnitId)
      }),
    release: ({ workUnitId }) =>
      Effect.sync(() => {
        givenBack.push(workUnitId)
        end(workUnitId)
      }),
    workUnitHolds: ids => Effect.succeed(ids.map(workUnitId => ({ workUnitId, state: 'held' as const }))),
    holdConstraints: () => Effect.succeed({ added: [] }),
    knownEvidence: () => Effect.succeed([]),
    resolveChecks: ({ lease }) =>
      Effect.succeed({
        checks: lease.workUnitId.startsWith('deploy-')
          ? [{ name: 'deploys', command: 'true' }]
          : waits(lease.workUnitId)
      }),
    createRunFile: () => Effect.fail(new RunnerRpcError({ code: 'refused', message: 'no files', status: 409 })),
    listen
  })

  return {
    claimed,
    completed,
    givenBack,
    peak,
    emptied: () => emptied,
    deployWaits: () => queuedDeploys.length > 0,
    /** Queues a deploy to a target that names no Runner. */
    queueDeploy: () => {
      const id = `deploy-${queueId}`
      queuedDeploys.push(id)

      return id
    },
    runningIn,
    runningBy: (by: string) => [...running.values()].filter(work => work.by === by),
    /** Ends the check of `id`, or has its agent submit its Output. */
    finish: (id: string) =>
      Effect.gen(function* () {
        yield* writeText(`${home}/finished-${id}`, '')

        if (!id.startsWith('io-')) return

        const connection = yield* (yield* HerdrCore).connect

        for (;;) {
          const [terminal] = yield* connection.list({ labels: { 'kitman.attempt': id }, all: true })

          if (terminal?.status?.state === 'working') {
            finished.add(id)

            return yield* core.report(terminal.address, 'idle')
          }

          yield* Effect.sleep('20 millis')
        }
      }).pipe(Effect.scoped, Effect.provide(core.layer)),
    core,
    rpc
  }
}

const until = (what: string, holds: () => boolean) =>
  Effect.gen(function* () {
    while (!holds()) yield* Effect.sleep('20 millis')
  }).pipe(Effect.timeoutOrElse({ duration: '60 seconds', orElse: () => Effect.die(`never saw ${what}`) }))

/** A Runner on v1.9.0 with two agent slots and one check slot, whose `kitman` can be given a release. */
const busyRunner = Effect.fnUntraced(function* (
  home: string,
  { freshStarts = true, shared = false }: { readonly freshStarts?: boolean; readonly shared?: boolean } = {}
) {
  const fs = yield* FileSystem.FileSystem
  const context = yield* Effect.context<CliTestServices>()
  const versions = versionsIn(home)
  const old = `${versions}/v1.9.0/kitman`
  const fresh = `${versions}/v2.0.0/kitman`

  yield* stubCommands(home)
  yield* storeRunnerCredential
  yield* makeDir(`${versions}/v1.9.0`, { recursive: true })
  yield* makeDir(`${home}/.local/bin`, { recursive: true })
  yield* writeText(old, '#!/bin/sh\necho v1.9.0\n', { mode: 0o755 })
  yield* fs.symlink(old, `${home}/.local/bin/kitman`)

  const queue = endlessQueue(home, checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), []))
  const release = runnerRelease(apiUrl, 'v2.0.0')
  let published = false

  const settings = withSettings(
    () => ({
      ioConcurrency: 2,
      computeConcurrency: 1,
      sandbox: 'host',
      checkSandbox: 'host'
    }),
    shared ? { ownership: { kind: 'workspace', teamAccess: 'all' } } : {}
  )

  const kitman = fakeKitman((route, nth) => release.answer(route.replace(/^GET /u, '')) ?? settings(route, nth))

  const offersOncePublished: RunnerRpcClient['listen'] = (_, onSignal) =>
    Effect.gen(function* () {
      while (!published) yield* Effect.sleep('20 millis')
      yield* onSignal(UpdateAvailable.make({ version: 'v2.0.0' }))

      while (!queue.deployWaits()) yield* Effect.sleep('20 millis')
      yield* onSignal(WorkAvailable.make({}))

      return yield* Effect.never
    })

  const workers: { readonly version: string; ended: boolean }[] = []
  const { engine } = yield* engineRunningHere()
  /** The version that did it, each time. */
  const forgotPolicies: string[] = []
  const stoppedCore: string[] = []

  /** `kitman runner start` in this process, as the `kitman` at the program's path. */
  const spawn: SpawnWorker<CliTestServices> = ({ command }, args, env) =>
    Effect.gen(function* () {
      if (command === fresh && !freshStarts) return { exitCode: Effect.succeed(1), stop: Effect.void }

      const version = command === fresh ? 'v2.0.0' : 'v1.9.0'
      const worker = { version, ended: false }
      workers.push(worker)

      const fiber = yield* runEffect(args).pipe(
        withFetch(kitman.fetch),
        Effect.provideService(OpenRunnerRpc, () => Effect.succeed(queue.rpc(version, offersOncePublished))),
        Effect.provideService(RunningKitmanVersion, version),
        Effect.provideService(ContainerMarkers, []),
        Effect.provideService(OpenHerdrCore, () =>
          Effect.service(HerdrCore).pipe(
            Effect.map(core => ({ ...core, stopServer: Effect.sync(() => void stoppedCore.push(version)) })),
            Effect.provide(queue.core.layer)
          )
        ),
        Effect.provideService(OpenRunnerEngine, () =>
          Effect.succeed({ ...engine, forgetLeftPolicies: Effect.sync(() => void forgotPolicies.push(version)) })
        ),
        Effect.provideService(ServiceManager, fakeServiceManager(platform).manager),
        Effect.provideService(SandboxHostProbe, Effect.succeed(srtHost)),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({
            HOME: home,
            XDG_CONFIG_HOME: home,
            KITMAN_RUNNER_ALLOW_FULL_ACCESS: '1',
            ...env
          })
        ),
        Effect.provide(context),
        Effect.scoped,
        Effect.ensuring(Effect.sync(() => (worker.ended = true))),
        Effect.forkScoped
      )

      return {
        exitCode: Effect.map(Fiber.await(fiber), exit => (Exit.isSuccess(exit) ? 0 : 1)),
        stop: Effect.asVoid(Fiber.interrupt(fiber))
      }
    })

  const supervisor = yield* superviseWorkers({
    program: { command: old, args: [] },
    args: ['runner', 'start', 'runner-1', '--api-url', apiUrl],
    spawn,
    link: linkManagedKitman
  }).pipe(Effect.forkChild)

  const full = () => queue.runningIn('io').length >= 2 && queue.runningIn('compute').length >= 1

  yield* until('every slot busy', full)

  return {
    old,
    fresh,
    queue,
    workers,
    supervisor,
    forgotPolicies,
    stoppedCore,
    linked: fs.readLink(`${home}/.local/bin/kitman`),
    /** What the Runner told Kitman of itself. */
    reported: () => kitman.calls.filter(({ route }) => route === heartbeatRoute).map(({ body }) => body),
    publish: Effect.sync(() => (published = true)),
    /** Ends one Step at a time, and only while every slot is busy, so the slots are never all free. */
    endOneByOne: Effect.gen(function* () {
      for (let turn = 0; ; turn += 1) {
        yield* until('every slot busy again', full)
        const [oldest] = queue.runningIn(turn % 2 === 0 ? 'io' : 'compute')

        if (oldest === undefined) continue
        yield* queue.finish(oldest.id)
        yield* until(`the end of ${oldest.id}`, () => queue.completed.some(({ id }) => id === oldest.id))
      }
    })
  }
})

describe('a Runner whose slots queued work keeps full', () => {
  it.live(
    'moves to an offered release by itself, cutting no Step or check, claiming throughout, within its slots',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const { old, fresh, queue, workers, supervisor, linked, reported, publish, endOneByOne } =
            yield* busyRunner(home)

          expect(yield* linked).toBe(old)
          const ending = yield* Effect.forkChild(endOneByOne)
          yield* publish

          yield* until(
            'both versions at work at once',
            () => queue.runningBy('v1.9.0').length > 0 && queue.runningBy('v2.0.0').length > 0
          )
          expect(yield* linked).toBe(fresh)

          yield* until('the old worker ends', () => workers[0]?.ended === true)
          const claimedByThen = queue.claimed.length
          yield* until('more claims', () => queue.claimed.length > claimedByThen + 2)
          yield* Fiber.interrupt(ending)

          expect(workers).toEqual([
            { version: 'v1.9.0', ended: true },
            { version: 'v2.0.0', ended: false }
          ])
          expect(supervisor.pollUnsafe()).toBeUndefined()

          // Nothing was cut: each Step the old worker claimed completed on it, and none was given back.
          expect(queue.givenBack).toEqual([])
          expect(queue.runningBy('v1.9.0')).toEqual([])
          expect(new Set(queue.completed.map(({ status }) => status))).toEqual(new Set(['completed']))
          expect(
            queue.completed.filter(({ id, by }) => queue.claimed.some(work => work.id === id && work.by !== by))
          ).toEqual([])

          expect(queue.peak).toEqual({ io: 2, compute: 1 })
          expect(queue.emptied()).toBe(0)

          expect(reported().at(-1)).toMatchObject({ version: 'v2.0.0' })
          expect(reported().some(body => JSON.stringify(body).includes('updateDrain'))).toBe(false)

          yield* Fiber.interrupt(supervisor)
          expect(workers.every(({ ended }) => ended)).toBe(true)
        })
      ),
    120_000
  )

  it.live(
    'claims a deploy at once on the new version while a check of the old one fills the check limit',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const { queue, supervisor, publish } = yield* busyRunner(home)
          const [check] = queue.runningIn('compute')

          yield* publish

          while (queue.runningBy('v2.0.0').length === 0) {
            yield* until('both agent slots busy', () => queue.runningIn('io').length === 2)
            const [oldest] = queue.runningIn('io')

            if (oldest !== undefined) yield* queue.finish(oldest.id)
            yield* until('the slot taken again', () => queue.runningIn('io').every(({ id }) => id !== oldest?.id))
            yield* until('both agent slots busy again', () => queue.runningIn('io').length === 2)
          }

          const deployed = queue.queueDeploy()
          yield* until('the deploy', () => queue.completed.some(({ id }) => id === deployed))

          expect(queue.completed.find(({ id }) => id === deployed)).toMatchObject({ by: 'v2.0.0', status: 'completed' })
          expect(queue.runningIn('compute')).toEqual([check])
          expect(check?.by).toBe('v1.9.0')

          yield* Fiber.interrupt(supervisor)
        })
      ),
    120_000
  )

  it.live(
    'stays on its kitman and claims on when the release does not start, and reports update_failed',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const { old, queue, workers, supervisor, linked, reported, publish, endOneByOne } = yield* busyRunner(home, {
            freshStarts: false
          })

          const ending = yield* Effect.forkChild(endOneByOne)
          yield* publish

          yield* until('the failed update', () => JSON.stringify(reported().at(-1)).includes('update_failed'))
          const claimedByThen = queue.claimed.length
          yield* until('more claims', () => queue.claimed.length > claimedByThen + 2)
          yield* Fiber.interrupt(ending)

          expect(yield* linked).toBe(old)
          expect(workers).toEqual([{ version: 'v1.9.0', ended: false }])
          expect(queue.givenBack).toEqual([])
          expect(queue.peak).toEqual({ io: 2, compute: 1 })

          yield* Fiber.interrupt(supervisor)
        })
      ),
    120_000
  )

  it.live(
    'leaves what the old version uses alone while both run, and stops a shared herdr-core once when both stop',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const { queue, supervisor, forgotPolicies, stoppedCore, publish, endOneByOne } = yield* busyRunner(home, {
            shared: true
          })

          const ending = yield* Effect.forkChild(endOneByOne)
          yield* publish
          yield* until(
            'both versions at work at once',
            () => queue.runningBy('v1.9.0').length > 0 && queue.runningBy('v2.0.0').length > 0
          )
          yield* Fiber.interrupt(ending)

          expect(new Set(forgotPolicies)).toEqual(new Set(['v1.9.0']))
          expect(stoppedCore).toEqual([])

          yield* Fiber.interrupt(supervisor)
          expect(stoppedCore).toHaveLength(1)
        })
      ),
    120_000
  )
})
