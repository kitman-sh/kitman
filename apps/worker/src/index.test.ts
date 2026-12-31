import { Telemetry } from '@kitman/core'
import {
  EmbedderIndex,
  EmbeddingSourceRegistry,
  emptyEmbeddingSourceRegistry,
  HeldEvents,
  KitmanDb,
  KitStore,
  type KitStoreValue,
  ProgramRunStore,
  type ProgramRunStoreValue,
  PushDispatcher,
  FeedbackForwarder,
  ScheduleHost,
  StorageDisposer
} from '@kitman/application'
import { Notifications, PickupRetry, TaskProgress } from '@kitman/tasks/application'
import { describe, expect, it } from '@effect/vitest'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Schedule from 'effect/Schedule'
import { test } from 'vitest'
import { WorkerServicesLive } from './layer'
import {
  followKitReleases,
  fireProgramClocks,
  pruneLiveEventsPass,
  reapStaleRunnerReplicasPass,
  reconcileEmbedderIndexes,
  recordWorkerStartup,
  runEmbedderLifecycle,
  runScheduleHostTick,
  runWorker,
  scheduleHostPollIntervalMs,
  workerMain,
  workerReady
} from './index'

describe('worker entry point', () => {
  test('records a bounded startup span for the worker process', () => {
    const telemetry = new Telemetry({ serviceName: 'kitman-worker', clock: () => 1_000 })
    recordWorkerStartup(telemetry)

    expect(telemetry.snapshot().spans[0]?.name).toBe('worker.start')
    expect(telemetry.prometheus()).toContain('workflow_dispatch_total')
  })

  test('exports a runnable Effect program over Schedules and program clocks', () => {
    expect(workerMain).toBeDefined()
    expect(WorkerServicesLive).toBeDefined()
    expect(scheduleHostPollIntervalMs).toBeGreaterThan(0)
  })

  it.effect('records a rejected schedule tick and remains recoverable', () =>
    Effect.gen(function* () {
      const telemetry = new Telemetry({ serviceName: 'kitman-worker', clock: () => 1_000 })

      const host = ScheduleHost.of({
        tick: () => Effect.fail(new ScheduleHostTestFailure({ message: 'temporary database outage' })),
        test: () => Effect.fail(new ScheduleHostTestFailure({ message: 'not used' }))
      })

      yield* runScheduleHostTick('2026-09-07T12:00:00.000Z', telemetry).pipe(Effect.provideService(ScheduleHost, host))
      expect(telemetry.prometheus()).toContain('schedule_host_tick_total{service="kitman-worker",outcome="rejected"} 1')
    })
  )
})

describe('program clocks', () => {
  it.effect('fires due clocks, re-offers expired leases, and survives a failed tick', () =>
    Effect.gen(function* () {
      let ticks = 0
      let reoffers = 0

      const tick = () =>
        Effect.suspend(() =>
          ++ticks === 1 ? Effect.fail(new ScheduleHostTestFailure({ message: 'outage' })) : Effect.succeed(1)
        )

      const store = programs(tick, () => Effect.sync(() => ++reoffers))

      yield* fireProgramClocks.pipe(Effect.provideService(ProgramRunStore, store))
      yield* fireProgramClocks.pipe(Effect.provideService(ProgramRunStore, store))
      expect(ticks).toBe(2)
      expect(reoffers).toBe(2)
    })
  )
})

describe('Kit release following', () => {
  it.effect('follows npm for every Workspace, and survives a failed pass', () =>
    Effect.gen(function* () {
      let passes = 0
      const scopes: unknown[] = []

      const followReleases = (workspaceIds?: readonly string[]) =>
        Effect.suspend(() => {
          scopes.push(workspaceIds)

          return ++passes === 1 ? Effect.fail(new ScheduleHostTestFailure({ message: 'outage' })) : Effect.succeed(1)
        })

      const store = { ...kitStore, followReleases }

      yield* followKitReleases.pipe(Effect.provideService(KitStore, store))
      yield* followKitReleases.pipe(Effect.provideService(KitStore, store))
      expect(scopes).toEqual([undefined, undefined])
      expect(passes).toBe(2)
    })
  )
})

describe('a defect in a tick', () => {
  it.effect('is logged, and the next tick and the lease re-offer still run', () =>
    Effect.gen(function* () {
      let ticks = 0
      let reoffers = 0

      const tick = () => Effect.suspend(() => (++ticks === 1 ? Effect.die(new Error('bug')) : Effect.succeed(1)))
      const store = programs(tick, () => Effect.sync(() => ++reoffers))

      yield* fireProgramClocks.pipe(Effect.provideService(ProgramRunStore, store))
      yield* fireProgramClocks.pipe(Effect.provideService(ProgramRunStore, store))
      expect(ticks).toBe(2)
      expect(reoffers).toBe(2)

      const host = ScheduleHost.of({ tick: () => Effect.die(new Error('bug')), test: notUsed })
      yield* runScheduleHostTick('2026-09-07T12:00:00.000Z').pipe(Effect.provideService(ScheduleHost, host))
    })
  )
})

describe('worker readiness', () => {
  it.live('reports not ready until workflow services are initialised, and not ready after shutdown', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const readyFile = `${yield* fs.makeTempDirectoryScoped()}/ready`
      const servicesStarted = yield* Deferred.make<void>()
      const retried = yield* Deferred.make<void>()
      const refreshedOnStart = yield* Deferred.make<readonly string[] | undefined>()
      const forwarded = yield* Deferred.make<void>()

      const host = ScheduleHost.of({
        tick: () => Effect.succeed({ checked: 0, admitted: 0 }),
        test: () => Effect.fail(new ScheduleHostTestFailure({ message: 'not used' }))
      })

      const services = Layer.mergeAll(
        Layer.succeed(EmbedderIndex)(unusedEmbedderIndex),
        Layer.succeed(EmbeddingSourceRegistry)(emptyEmbeddingSourceRegistry),
        Layer.effect(ScheduleHost, Deferred.await(servicesStarted).pipe(Effect.as(host))),
        Layer.succeed(KitStore)(kitStore),
        Layer.succeed(PickupRetry)({ retry: Deferred.succeed(retried, undefined).pipe(Effect.asVoid) }),
        unusedDb,
        Layer.succeed(StorageDisposer)({ dispose: Effect.void }),
        Layer.succeed(PushDispatcher)({ dispatch: Effect.void }),
        Layer.succeed(FeedbackForwarder)({
          forward: Deferred.succeed(forwarded, undefined).pipe(Effect.as(0)),
          refresh: ids => Deferred.succeed(refreshedOnStart, ids).pipe(Effect.as(0)),
          watch: () => Effect.never
        }),
        stillTasks,
        Layer.succeed(HeldEvents)({ dispatch: () => Effect.succeed(0) }),
        Layer.succeed(ProgramRunStore)(
          programs(
            () => Effect.succeed(0),
            () => Effect.succeed(0)
          )
        )
      )

      const config = ConfigProvider.layer(ConfigProvider.fromUnknown({ KITMAN_WORKER_READY_FILE: readyFile }))
      const ready = workerReady.pipe(Effect.provide(config))

      const worker = yield* Effect.forkChild(runWorker(services).pipe(Effect.provide(config)))
      yield* Effect.sleep('20 millis')
      expect(yield* ready).toBe(false)

      yield* Deferred.succeed(servicesStarted, undefined)

      expect(
        yield* ready.pipe(
          Effect.repeat({ until: isReady => isReady, schedule: Schedule.spaced('5 millis') }),
          Effect.timeout('5 seconds')
        )
      ).toBe(true)
      yield* Deferred.await(retried).pipe(Effect.timeout('5 seconds'))
      // Every forwarded Feedback's status is read as the control plane starts, not only some.
      expect(yield* Deferred.await(refreshedOnStart).pipe(Effect.timeout('5 seconds'))).toBeUndefined()
      yield* Deferred.await(forwarded).pipe(Effect.timeout('5 seconds'))

      yield* Fiber.interrupt(worker)
      expect(yield* ready).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('worker shutdown', () => {
  it.effect('stops its clock loop before its services close', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const readyFile = `${yield* fs.makeTempDirectoryScoped()}/ready`
      const order: string[] = []
      const clockRunning = yield* Deferred.make<void>()

      const services = Layer.mergeAll(
        Layer.succeed(EmbedderIndex)(unusedEmbedderIndex),
        Layer.succeed(EmbeddingSourceRegistry)(emptyEmbeddingSourceRegistry),
        Layer.succeed(ScheduleHost)(
          ScheduleHost.of({ tick: () => Effect.succeed({ checked: 0, admitted: 0 }), test: notUsed })
        ),
        Layer.succeed(KitStore)(kitStore),
        Layer.succeed(PickupRetry)({ retry: Effect.void }),
        unusedDb,
        Layer.succeed(StorageDisposer)({ dispose: Effect.void }),
        Layer.succeed(PushDispatcher)({ dispatch: Effect.void }),
        Layer.succeed(FeedbackForwarder)({
          forward: Effect.succeed(0),
          refresh: () => Effect.succeed(0),
          watch: () => Effect.never
        }),
        stillTasks,
        Layer.succeed(HeldEvents)({ dispatch: () => Effect.succeed(0) }),
        Layer.succeed(ProgramRunStore)(
          programs(
            // A clock tick still running when the worker stops, as one waiting on Postgres would be.
            () =>
              Deferred.succeed(clockRunning, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Effect.sync(() => void order.push('clock stopped')))
              ),
            () => Effect.succeed(0)
          )
        ),
        Layer.effectDiscard(Effect.addFinalizer(() => Effect.sync(() => void order.push('services closed'))))
      )

      const config = ConfigProvider.layer(ConfigProvider.fromUnknown({ KITMAN_WORKER_READY_FILE: readyFile }))
      const worker = yield* Effect.forkChild(runWorker(services).pipe(Effect.provide(config)))

      yield* Deferred.await(clockRunning)
      yield* Fiber.interrupt(worker)

      expect(order).toEqual(['clock stopped', 'services closed'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('worker maintenance sweeps', () => {
  it.effect('prunes old live_events in batches while keeping at least the newest row', () =>
    Effect.gen(function* () {
      const deletedBatches: number[] = []
      let selectCalls = 0

      const fakeDb = {
        select: () => ({
          from: () => ({
            orderBy: () => ({
              limit: () => {
                selectCalls += 1

                return Effect.succeed([{ commitPosition: 500n }])
              }
            }),
            where: () => ({
              orderBy: () => ({
                limit: () => {
                  selectCalls += 1

                  if (selectCalls === 2) return Effect.succeed([{ id: 'ev-1' }, { id: 'ev-2' }])

                  if (selectCalls === 3) return Effect.succeed([{ id: 'ev-3' }])

                  return Effect.succeed([])
                }
              })
            })
          })
        }),
        delete: () => ({
          where: () =>
            Effect.sync(() => {
              deletedBatches.push(selectCalls)

              return undefined
            })
        })
      }

      const deleted = yield* pruneLiveEventsPass({ batchSize: 2, maxBatches: 5 }).pipe(
        // SAFETY: test double; only the query builders exercised by pruneLiveEventsPass are provided.
        Effect.provideService(KitmanDb, fakeDb as never)
      )

      expect(deleted).toBe(3)
      expect(deletedBatches).toEqual([2, 3])
    })
  )

  it.effect('reaps stale active runner_replicas to stopped and drained', () =>
    Effect.gen(function* () {
      const updates: { readonly status?: string; readonly drainState?: string }[] = []

      const fakeDb = {
        update: () => ({
          set: (values: { readonly status?: string; readonly drainState?: string }) => {
            updates.push(values)

            return {
              where: () => ({
                returning: () => Effect.succeed([{ id: 'replica-stale-1' }, { id: 'replica-stale-2' }])
              })
            }
          }
        })
      }

      const reaped = yield* reapStaleRunnerReplicasPass().pipe(
        // SAFETY: test double; only the update builder exercised by reapStaleRunnerReplicasPass is provided.
        Effect.provideService(KitmanDb, fakeDb as never)
      )

      expect(reaped).toBe(2)
      expect(updates).toEqual([expect.objectContaining({ status: 'stopped', drainState: 'drained' })])
    })
  )

  it.effect('reconciles orphaned Embedder indexes and survives a failed pass', () =>
    Effect.gen(function* () {
      let calls = 0

      const index = EmbedderIndex.of({
        ensure: notUsed,
        drop: notUsed,
        reconcileOrphaned: Effect.suspend(() =>
          ++calls === 1
            ? Effect.fail(new ScheduleHostTestFailure({ message: 'temporary outage' }))
            : Effect.succeed({ dropped: ['context_embeddings_hnsw_old_0123456789abcdef'] })
        )
      })

      yield* reconcileEmbedderIndexes.pipe(Effect.provideService(EmbedderIndex, index))
      yield* reconcileEmbedderIndexes.pipe(Effect.provideService(EmbedderIndex, index))
      expect(calls).toBe(2)
    })
  )

  it.effect('runs embedder lifecycle pass and survives a failed pass', () =>
    Effect.gen(function* () {
      let calls = 0

      const fakeDb = {
        select: () => ({
          from: () => ({
            where: () => ({
              orderBy: () =>
                Effect.suspend(() =>
                  ++calls === 1
                    ? Effect.fail(new ScheduleHostTestFailure({ message: 'temporary outage' }))
                    : Effect.succeed([])
                )
            })
          })
        })
      }

      yield* runEmbedderLifecycle.pipe(
        // SAFETY: test double; only the select chain exercised by runEmbedderLifecyclePass is provided.
        Effect.provideService(KitmanDb, fakeDb as never),
        Effect.provideService(EmbedderIndex, unusedEmbedderIndex),
        Effect.provideService(EmbeddingSourceRegistry, emptyEmbeddingSourceRegistry)
      )
      yield* runEmbedderLifecycle.pipe(
        // SAFETY: test double; only the select chain exercised by runEmbedderLifecyclePass is provided.
        Effect.provideService(KitmanDb, fakeDb as never),
        Effect.provideService(EmbedderIndex, unusedEmbedderIndex),
        Effect.provideService(EmbeddingSourceRegistry, emptyEmbeddingSourceRegistry)
      )
      // First pass fails on the live-embedders query; second pass queries live then retired embedders.
      expect(calls).toBe(3)
    })
  )
})

class ScheduleHostTestFailure extends Data.TaggedError('ScheduleHostTestFailure')<{ readonly message: string }> {}

const notUsed = () => Effect.fail(new ScheduleHostTestFailure({ message: 'not used' }))

/** Without KITMAN_VERSION no fix is running, so the worker moves no Task and notifies nobody. */
const stillTasks = Layer.mergeAll(
  Layer.succeed(TaskProgress)({
    applyMilestone: () => Effect.succeed(false),
    reopen: () => Effect.undefined,
    complete: () => Effect.succeed(false)
  }),
  Layer.succeed(Notifications)({
    notify: () => Effect.void,
    resolve: () => Effect.void,
    taskEvents: () => Effect.void,
    aboutTask: () => Effect.void,
    commented: () => Effect.void
  })
)

// SAFETY: a test double; the Transcript sweep's failure on it is logged, and nothing else here reads it.
const unusedDb = Layer.succeed(KitmanDb)({} as never)

const unusedEmbedderIndex = EmbedderIndex.of({
  ensure: notUsed,
  drop: notUsed,
  reconcileOrphaned: Effect.succeed({ dropped: [] })
})

const kitStore: KitStoreValue = {
  uploadBundle: notUsed,
  plan: notUsed,
  deploy: notUsed,
  list: notUsed,
  show: notUsed,
  remove: notUsed,
  createDev: notUsed,
  storeShippedKits: notUsed,
  installDefault: notUsed,
  pruneBundles: Effect.succeed(0),
  install: notUsed,
  preview: notUsed,
  pin: notUsed,
  unpin: notUsed,
  installs: notUsed,
  followReleases: () => Effect.succeed(0),
  chain: notUsed,
  chainSetup: notUsed,
  ownerKits: notUsed
}

const programs = (
  fireDueClocks: ProgramRunStoreValue['fireDueClocks'],
  reofferExpiredLeases: ProgramRunStoreValue['reofferExpiredLeases']
) =>
  // SAFETY: a test double; the worker calls only these three.
  ({
    fireDueClocks,
    reofferExpiredLeases,
    answerDueDefaults: (_now?: Date) => Effect.succeed(0) as Effect.Effect<number, Error>
  }) as ProgramRunStoreValue
