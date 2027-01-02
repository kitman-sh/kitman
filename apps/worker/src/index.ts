import { docsIndex } from '@kitman/mcp/docs'
import { getProcessTelemetry, layerProcessTelemetryExport } from '@kitman/core'
import { kitmanConfig } from '@kitman/core/config-provider'
import { currentDate, toDate } from '@kitman/core/time'
import { liveEvents, runnerReplicas } from '@kitman/db'
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, or } from 'drizzle-orm'
import {
  EmbedderIndex,
  type EmbeddingSourceRegistry,
  FeedbackForwarder,
  type FeedbackFixScope,
  reconcileFeedbackFixes,
  runEmbedderLifecyclePass,
  runningKitmanVersionConfig,
  syncGuideDocsForEmbedderWorkspaces,
  KitmanDb,
  KitStore,
  ProgramRunStore,
  pruneExpiredRunFiles,
  pruneRunnerRoom,
  pruneRunnerSizes,
  pruneUnclaimedEnvironments,
  pruneExpiredTranscripts,
  releaseDrained,
  pruneSentPushes,
  pruneSettledWorkUnits,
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
 * Resolves due clocks, unanswered rules and Question defaults and offers their Runs again, and re-offers work whose Runner stopped renewing its lease. A failed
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

/** Queued work keeps its place among overdue work from about this long after it goes past its bound. */
export const overdueRecordIntervalMs = 10_000

export const recordOverdueWork = ProgramRunStore.use(programs => programs.recordOverdueWork()).pipe(
  Effect.catch(error => Effect.logWarning('overdue_record_failed', error.message)),
  logDefect('overdue_record_failed')
)

/** The Workspace's admins hear within about this long that no Runner a waiting deploy's target names is online. */
export const waitingDeployNoticeIntervalMs = 10_000

export const noticeWaitingDeploys = ProgramRunStore.use(programs => programs.noticeWaitingDeploys()).pipe(
  Effect.catch(error => Effect.logWarning('waiting_deploy_notice_failed', error.message)),
  logDefect('waiting_deploy_notice_failed')
)

/** Merges waiting under a `drain` release trigger release within about this long of their line going quiet. */
export const releaseDrainIntervalMs = 5_000

export const startDrainedReleases = releaseDrained().pipe(
  Effect.catch(error => Effect.logWarning('release_drain_failed', error.message)),
  logDefect('release_drain_failed')
)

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

/** Live event retention window; at least the newest row is always kept so `commit_position` stays monotonic. */
export const liveEventsRetentionDays = 14

export const liveEventsPruneIntervalMs = 60 * 60_000

export const liveEventsPruneBatchSize = 5_000

export const liveEventsPruneMaxBatchesPerRun = 20

export const pruneLiveEventsPass = (
  options: { readonly retentionDays?: number; readonly batchSize?: number; readonly maxBatches?: number } = {}
) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const retentionDays = options.retentionDays ?? liveEventsRetentionDays
    const batchSize = options.batchSize ?? liveEventsPruneBatchSize
    const maxBatches = options.maxBatches ?? liveEventsPruneMaxBatchesPerRun
    const now = yield* currentDate
    const cutoff = toDate(now.getTime() - retentionDays * 24 * 60 * 60 * 1_000)

    const [newest] = yield* db
      .select({ commitPosition: liveEvents.commitPosition })
      .from(liveEvents)
      .orderBy(desc(liveEvents.commitPosition))
      .limit(1)

    if (newest === undefined) return 0

    let deleted = 0

    for (let batch = 0; batch < maxBatches; batch += 1) {
      const candidates = yield* db
        .select({ id: liveEvents.id })
        .from(liveEvents)
        .where(and(lt(liveEvents.committedAt, cutoff), lt(liveEvents.commitPosition, newest.commitPosition)))
        .orderBy(asc(liveEvents.commitPosition))
        .limit(batchSize)

      if (candidates.length === 0) break

      yield* db.delete(liveEvents).where(
        inArray(
          liveEvents.id,
          candidates.map(row => row.id)
        )
      )

      deleted += candidates.length

      if (candidates.length < batchSize) break
    }

    if (deleted > 0) yield* Effect.logInfo('live_events.pruned').pipe(Effect.annotateLogs({ deleted, retentionDays }))

    return deleted
  })

export const pruneLiveEvents = pruneLiveEventsPass().pipe(
  Effect.catch(error => Effect.logWarning('live_events_prune_failed', error.message)),
  logDefect('live_events_prune_failed')
)

export const prunePushOutbox = pruneSentPushes.pipe(
  Effect.catch(error => Effect.logWarning('push_outbox_prune_failed', error.message)),
  logDefect('push_outbox_prune_failed')
)

export const pruneWorkUnits = pruneSettledWorkUnits().pipe(
  Effect.catch(error => Effect.logWarning('work_units_prune_failed', error.message)),
  logDefect('work_units_prune_failed')
)

export const pruneRunFiles = pruneExpiredRunFiles().pipe(
  Effect.catch(error => Effect.logWarning('run_files_prune_failed', error.message)),
  logDefect('run_files_prune_failed')
)

export const pruneSizes = pruneRunnerSizes().pipe(
  Effect.catch(error => Effect.logWarning('runner_sizes_prune_failed', error.message)),
  logDefect('runner_sizes_prune_failed')
)

export const pruneEnvironments = pruneUnclaimedEnvironments().pipe(
  Effect.catch(error => Effect.logWarning('unclaimed_environments_prune_failed', error.message)),
  logDefect('unclaimed_environments_prune_failed')
)

export const pruneRoom = pruneRunnerRoom().pipe(
  Effect.catch(error => Effect.logWarning('runner_room_prune_failed', error.message)),
  logDefect('runner_room_prune_failed')
)

/** Active Runner replicas silent for this long are reaped so zombie rows do not accumulate. */
export const staleRunnerReplicaThresholdMs = 15 * 60_000

export const staleRunnerReplicaReapIntervalMs = 5 * 60_000

export const reapStaleRunnerReplicasPass = (thresholdMs = staleRunnerReplicaThresholdMs) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const now = yield* currentDate
    const cutoff = toDate(now.getTime() - thresholdMs)

    const reaped = yield* db
      .update(runnerReplicas)
      .set({
        status: 'stopped',
        drainState: 'drained',
        updatedAt: now
      })
      .where(
        and(
          eq(runnerReplicas.status, 'active'),
          or(
            and(isNotNull(runnerReplicas.lastHeartbeatAt), lt(runnerReplicas.lastHeartbeatAt, cutoff)),
            and(isNull(runnerReplicas.lastHeartbeatAt), lt(runnerReplicas.createdAt, cutoff))
          )
        )
      )
      .returning({ id: runnerReplicas.id })

    if (reaped.length > 0)
      yield* Effect.logInfo('runner_replicas.reaped').pipe(Effect.annotateLogs({ reaped: reaped.length, thresholdMs }))

    return reaped.length
  })

export const reapStaleRunnerReplicas = reapStaleRunnerReplicasPass().pipe(
  Effect.catch(error => Effect.logWarning('runner_replica_reap_failed', error.message)),
  logDefect('runner_replica_reap_failed')
)

/** Orphaned per-Embedder HNSW indexes are dropped after erasure or interrupted activation. */
export const embedderIndexReconcileIntervalMs = 60 * 60_000

export const reconcileEmbedderIndexes = EmbedderIndex.use(index => index.reconcileOrphaned).pipe(
  Effect.tap(result =>
    result.dropped.length > 0
      ? Effect.logInfo('embedder_indexes.reconciled').pipe(Effect.annotateLogs({ dropped: result.dropped }))
      : Effect.void
  ),
  Effect.catch(error => Effect.logWarning('embedder_index_reconcile_failed', error.message)),
  logDefect('embedder_index_reconcile_failed')
)

/** Backfill enumeration, HNSW index builds, fenced blue/green swaps, and retirement run on this cadence. */
export const embedderLifecyclePollIntervalMs = 5_000

export const runEmbedderLifecycle = runEmbedderLifecyclePass().pipe(
  Effect.tap(result =>
    result.swapped.length > 0 || result.retired.length > 0
      ? Effect.logInfo('embedder_lifecycle.pass').pipe(
          Effect.annotateLogs({
            swapped: result.swapped.length,
            retired: result.retired.length,
            enumeratedPages: result.enumeratedPages
          })
        )
      : Effect.void
  ),
  Effect.catch(error => Effect.logWarning('embedder_lifecycle_failed', error.message)),
  logDefect('embedder_lifecycle_failed')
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

/** As the control plane starts, maybe on a new version: sync Kitman guides for every Workspace with an Embedder. */
export const syncGuideDocsOnStart = Effect.gen(function* () {
  const db = yield* KitmanDb
  const kitmanVersion = yield* runningKitmanVersionConfig
  const result = yield* syncGuideDocsForEmbedderWorkspaces(db, { guides: docsIndex, kitmanVersion })

  if (result.enqueued > 0 || result.deleted > 0) {
    yield* Effect.logInfo('doc_guides.synced').pipe(Effect.annotateLogs(result))
  }
}).pipe(
  Effect.catch(error => Effect.logWarning('doc_guides_sync_failed', error.message)),
  logDefect('doc_guides_sync_failed')
)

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
    | EmbedderIndex
    | EmbeddingSourceRegistry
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
      yield* Effect.logInfo('worker.ready').pipe(Effect.annotateLogs({ service: 'kitman-worker' }))
      yield* Effect.addFinalizer(() =>
        Effect.logInfo('worker.shutting_down').pipe(Effect.annotateLogs({ service: 'kitman-worker' }))
      )
      const telemetry = getProcessTelemetry('kitman-worker')
      // Scoped: they stop before `services` closes the pool they use.
      yield* Effect.forkScoped(
        Effect.forever(Effect.andThen(fireProgramClocks, Effect.sleep(programClockPollIntervalMs)))
      )
      yield* Effect.forkScoped(Effect.forever(Effect.andThen(recordOverdueWork, Effect.sleep(overdueRecordIntervalMs))))
      yield* Effect.forkScoped(
        Effect.forever(Effect.andThen(noticeWaitingDeploys, Effect.sleep(waitingDeployNoticeIntervalMs)))
      )
      yield* Effect.forkScoped(
        Effect.forever(Effect.andThen(startDrainedReleases, Effect.sleep(releaseDrainIntervalMs)))
      )
      yield* Effect.forkScoped(Effect.forever(Effect.andThen(pruneKitBundles, Effect.sleep(kitBundlePruneIntervalMs))))
      // Retention is counted in days, so the bundle sweep's hour suits it too.
      yield* Effect.forkScoped(Effect.forever(Effect.andThen(pruneTranscripts, Effect.sleep(kitBundlePruneIntervalMs))))
      yield* Effect.forkScoped(Effect.forever(Effect.andThen(pruneLiveEvents, Effect.sleep(liveEventsPruneIntervalMs))))
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.andThen(
            Effect.all([prunePushOutbox, pruneWorkUnits, pruneRunFiles, pruneSizes, pruneEnvironments, pruneRoom], {
              discard: true
            }),
            Effect.sleep(kitBundlePruneIntervalMs)
          )
        )
      )
      yield* Effect.forkScoped(
        Effect.forever(Effect.andThen(reapStaleRunnerReplicas, Effect.sleep(staleRunnerReplicaReapIntervalMs)))
      )
      yield* Effect.forkScoped(
        Effect.forever(Effect.andThen(disposeStoredObjects, Effect.sleep(storageDisposalIntervalMs)))
      )
      yield* Effect.forkScoped(
        Effect.forever(Effect.andThen(reconcileEmbedderIndexes, Effect.sleep(embedderIndexReconcileIntervalMs)))
      )
      yield* Effect.forkScoped(
        Effect.forever(Effect.andThen(runEmbedderLifecycle, Effect.sleep(embedderLifecyclePollIntervalMs)))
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
      yield* Effect.forkScoped(syncGuideDocsOnStart)
      yield* Effect.forkScoped(watchFeedbackReceipts)
      yield* Effect.forkScoped(Effect.forever(Effect.andThen(forwardFeedback, Effect.sleep(feedbackForwardIntervalMs))))

      return yield* Effect.forever(
        Effect.gen(function* () {
          const now = DateTime.formatIso(yield* DateTime.now)
          yield* runScheduleHostTick(now, telemetry)
          yield* Effect.sleep(scheduleHostPollIntervalMs)
        })
      )
    }).pipe(
      Effect.scoped,
      Effect.provide(services),
      Effect.ensuring(
        Effect.ignore(notReady).pipe(
          Effect.andThen(Effect.logInfo('worker.stopped').pipe(Effect.annotateLogs({ service: 'kitman-worker' })))
        )
      )
    )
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
