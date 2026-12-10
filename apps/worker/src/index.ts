import { getProcessTelemetry, layerProcessTelemetryExport } from '@kitman/core'
import { kitmanConfig } from '@kitman/core/config-provider'
import {
  FeedbackForwarder,
  type FeedbackFixScope,
  reconcileFeedbackFixes,
  runningKitmanVersionConfig,
  type KitmanDb,
  KitStore,
  ProgramRunStore,
  pruneExpiredTranscripts,
  PushDispatcher,
  HeldEvents,
  ScheduleHost,
  StorageDisposer
} from '@kitman/application'
import { type Notifications, PickupRetry, type TaskProgress } from '@kitman/tasks/application'
import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Cause from 'effect/Cause'
import * as Config from 'effect/Config'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import { WorkerServicesLive } from './layer'

/** A bounded calendar cadence; durable cursors remain authoritative across missed ticks or restarts. */
export const scheduleHostPollIntervalMs = 30_000

/**
 * A defect in a tick is logged and the loop goes on: the loops are forked, and a forked loop that died would stop for
 * good while the worker still reported ready.
 */
const logDefect = (event: string) =>
  Effect.catchDefect(defect => Effect.logError(event, Cause.pretty(Cause.die(defect))))

export function recordWorkerStartup(telemetry = getProcessTelemetry('kitman-worker')): void {
  const span = telemetry.startSpan('worker.start', { attributes: { operation: 'worker.start' } })
  span.addEvent('worker.ready')
  span.end('ok')
  telemetry.counter('workflow_dispatch_total', { operation: 'worker.start', outcome: 'ready' })
}

export function runScheduleHostTick(now: string, telemetry = getProcessTelemetry('kitman-worker')) {
  return Effect.gen(function* () {
    const scheduleHost = yield* ScheduleHost
    yield* scheduleHost.tick({ now, receivedAt: now }).pipe(
      Effect.tap(result =>
        Effect.sync(() => {
          telemetry.counter('schedule_host_tick_total', { outcome: 'accepted' })
          telemetry.counter('schedule_host_schedule_checked_total', {}, result.checked)
          telemetry.counter('schedule_host_run_admitted_total', {}, result.admitted)
        })
      ),
      Effect.catch(error =>
        Effect.sync(() => {
          telemetry.counter('schedule_host_tick_total', { outcome: 'rejected' })
          telemetry.log('schedule.host.tick_failed', { error_type: error instanceof Error ? error.name : 'unknown' })
        })
      ),
      logDefect('schedule_host_tick_failed')
    )
  })
}

/** The pause between passes over the Events a released hold left, each of at most `heldEventDispatchBatch`. */
export const heldEventDispatchIntervalMs = 1_000

export const heldEventDispatchBatch = 100

// A failed admission's query error carries the Run's Input among its bound values, so only its type is logged.
export const dispatchHeldEvents = HeldEvents.use(held => held.dispatch(heldEventDispatchBatch)).pipe(
  Effect.catch(error => Effect.logWarning('held_event_dispatch_failed', { error_type: error.name })),
  Effect.catchDefect(defect =>
    Effect.logError('held_event_dispatch_failed', { error_type: defect instanceof Error ? defect.name : 'unknown' })
  )
)

/** Program Runs sleeping on a durable clock resume within about this long of it firing. */
export const programClockPollIntervalMs = 1_000

/**
 * Resolves due clocks and Question defaults and offers their Runs again, and re-offers work whose Runner stopped renewing its lease. A failed
 * tick is retried on the next one.
 */
export const fireProgramClocks = Effect.gen(function* () {
  const programs = yield* ProgramRunStore
  yield* programs.fireDueClocks().pipe(
    Effect.catch(error => Effect.logWarning('program_clocks_failed', error.message)),
    logDefect('program_clocks_failed')
  )
  yield* programs.answerDueDefaults().pipe(
    Effect.catch(error => Effect.logWarning('question_defaults_failed', error.message)),
    logDefect('question_defaults_failed')
  )
  yield* programs.reofferExpiredLeases().pipe(
    Effect.catch(error => Effect.logWarning('program_lease_reoffer_failed', error.message)),
    logDefect('program_lease_reoffer_failed')
  )
})

/** Unreferenced Kit bundles go a week after their last reference, so an hourly sweep is plenty. */
export const kitBundlePruneIntervalMs = 60 * 60_000

export const pruneKitBundles = KitStore.use(store => store.pruneBundles).pipe(
  Effect.catch(error => Effect.logWarning('kit_bundle_prune_failed', error.message)),
  logDefect('kit_bundle_prune_failed')
)

/** npm has no package webhooks, so unpinned Kit installs reach a new release within about this long of its tag. */
export const kitReleaseFollowIntervalMs = 60_000

export const followKitReleases = KitStore.use(store => store.followReleases()).pipe(
  Effect.catch(error => Effect.logWarning('kit_release_follow_failed', error.message)),
  logDefect('kit_release_follow_failed')
)

export const pruneTranscripts = pruneExpiredTranscripts.pipe(
  Effect.catch(error => Effect.logWarning('transcript_prune_failed', error.message)),
  logDefect('transcript_prune_failed')
)

/** A failed delete waits at least 30 seconds before its next attempt, so a minute between passes keeps up. */
export const storageDisposalIntervalMs = 60_000

export const disposeStoredObjects = StorageDisposer.use(disposer => disposer.dispose).pipe(
  Effect.catch(error => Effect.logWarning('storage_disposal_failed', error.message)),
  logDefect('storage_disposal_failed')
)

/** A Question reaches its person's devices within about this long; batching holds the rest a minute. */
export const pushDispatchIntervalMs = 2_000

export const dispatchPushes = PushDispatcher.use(dispatcher => dispatcher.dispatch).pipe(
  Effect.catch(error => Effect.logWarning('push_dispatch_failed', error.message)),
  logDefect('push_dispatch_failed')
)

/** A pickup refused for a Kit, a repository or a Secret starts within about this long of being allowed. */
export const pickupRetryIntervalMs = 60_000

export const retryRefusedPickups = PickupRetry.use(pickups => pickups.retry).pipe(logDefect('pickup_retry_failed'))

/** A stored Feedback reaches the public intake within about this long; a failed send waits its backoff. */
export const feedbackForwardIntervalMs = 10_000

export const forwardFeedback = FeedbackForwarder.use(forwarder => forwarder.forward).pipe(
  Effect.catch(error => Effect.logWarning('feedback_forward_failed', error.message)),
  logDefect('feedback_forward_failed')
)

/** Read once as the control plane starts; afterwards each is read again when its sender reads it. */
export const refreshForwardedFeedbackStatus = FeedbackForwarder.use(forwarder => forwarder.refresh()).pipe(
  Effect.catch(error => Effect.logWarning('feedback_status_refresh_failed', error.message)),
  logDefect('feedback_status_refresh_failed')
)

const reconcileFixes = (scope?: FeedbackFixScope) =>
  Effect.gen(function* () {
    const version = yield* runningKitmanVersionConfig

    return yield* reconcileFeedbackFixes(version, scope)
  })

/** As the control plane starts, maybe on a new version: the statuses are read first, then every open blocker checked. */
export const reconcileFeedbackFixesOnStart = Effect.andThen(
  refreshForwardedFeedbackStatus,
  reconcileFixes().pipe(
    Effect.catch(error => Effect.logWarning('feedback_fix_reconcile_failed', error.message)),
    logDefect('feedback_fix_reconcile_failed')
  )
)

/** Self-hosted: follows each blocked receipt at the intake, and checks its blockers as soon as its status changes. */
export const watchFeedbackReceipts = FeedbackForwarder.use(forwarder =>
  Effect.gen(function* () {
    const services = yield* Effect.context<KitmanDb | TaskProgress | Notifications>()

    return yield* forwarder.watch(feedbackId =>
      reconcileFixes({ feedbackIds: [feedbackId] }).pipe(Effect.asVoid, Effect.provideContext(services))
    )
  })
).pipe(
  Effect.catch(error => Effect.logWarning('feedback_receipt_watch_failed', error.message)),
  logDefect('feedback_receipt_watch_failed')
)

/** Present only while worker services are initialised; liveness (`--healthcheck`) does not depend on it. */
const readyFile = Config.String('KITMAN_WORKER_READY_FILE').pipe(Config.withDefault('/tmp/kitman-worker.ready'))

export const workerReady = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  return yield* fs.exists(yield* readyFile)
})

export function runWorker<Error>(
  services: Layer.Layer<
    | ScheduleHost
    | HeldEvents
    | ProgramRunStore
    | KitStore
    | KitmanDb
    | StorageDisposer
    | PushDispatcher
    | PickupRetry
    | FeedbackForwarder
    | TaskProgress
    | Notifications,
    Error
  >
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* readyFile
    const notReady = fs.remove(path, { force: true })
    yield* notReady

    return yield* Effect.gen(function* () {
      yield* fs.writeFileString(path, '')
      recordWorkerStartup()
      const telemetry = getProcessTelemetry('kitman-worker')
      // Scoped: they stop before `services` closes the pool they use.
      yield* Effect.forkScoped(
        Effect.forever(Effect.andThen(fireProgramClocks, Effect.sleep(programClockPollIntervalMs)))
      )
      yield* Effect.forkScoped(Effect.forever(Effect.andThen(pruneKitBundles, Effect.sleep(kitBundlePruneIntervalMs))))
      // Retention is counted in days, so the bundle sweep's hour suits it too.
      yield* Effect.forkScoped(Effect.forever(Effect.andThen(pruneTranscripts, Effect.sleep(kitBundlePruneIntervalMs))))
      yield* Effect.forkScoped(
        Effect.forever(Effect.andThen(disposeStoredObjects, Effect.sleep(storageDisposalIntervalMs)))
      )
      yield* Effect.forkScoped(
        Effect.forever(Effect.andThen(followKitReleases, Effect.sleep(kitReleaseFollowIntervalMs)))
      )
      yield* Effect.forkScoped(Effect.forever(Effect.andThen(dispatchPushes, Effect.sleep(pushDispatchIntervalMs))))
      yield* Effect.forkScoped(Effect.forever(Effect.andThen(retryRefusedPickups, Effect.sleep(pickupRetryIntervalMs))))
      yield* Effect.forkScoped(
        Effect.forever(Effect.andThen(dispatchHeldEvents, Effect.sleep(heldEventDispatchIntervalMs)))
      )
      yield* Effect.forkScoped(reconcileFeedbackFixesOnStart)
      yield* Effect.forkScoped(watchFeedbackReceipts)
      yield* Effect.forkScoped(Effect.forever(Effect.andThen(forwardFeedback, Effect.sleep(feedbackForwardIntervalMs))))

      return yield* Effect.forever(
        Effect.gen(function* () {
          const now = DateTime.formatIso(yield* DateTime.now)
          yield* runScheduleHostTick(now, telemetry)
          yield* Effect.sleep(scheduleHostPollIntervalMs)
        })
      )
    }).pipe(Effect.scoped, Effect.provide(services), Effect.ensuring(Effect.ignore(notReady)))
  })
}

export const workerMain = runWorker(WorkerServicesLive)

if (import.meta.main) {
  const args = process.argv.slice(2)

  if (args.includes('--healthcheck') || args.includes('--health-check')) {
    process.exit(0)
  }

  if (args.includes('--readiness')) {
    BunRuntime.runMain(
      workerReady.pipe(
        Effect.flatMap(ready => Effect.sync(() => process.exit(ready ? 0 : 1))),
        Effect.provide(BunServices.layer)
      )
    )
  } else
    BunRuntime.runMain(
      workerMain.pipe(
        Effect.provide([BunServices.layer, layerProcessTelemetryExport('kitman-worker')]),
        Effect.provide(kitmanConfig().pipe(Layer.provide(BunServices.layer))),
        Effect.tapError(error =>
          Effect.logError('worker.startup_failed').pipe(
            Effect.annotateLogs({
              service: 'kitman-worker',
              error_type: error instanceof Error ? error.name : 'unknown'
            })
          )
        )
      )
    )
}

export * from './layer'
