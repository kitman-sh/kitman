import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import { assessDiskSpace, type DiskSpace, type DiskSpaceAssessment } from './step-containers'

export type SettledRunInfo = {
  readonly runId: string
  readonly status: 'completed' | 'failed' | 'canceled'
  readonly settledAt: string
}

const hourMs = 3_600_000

const parseTimestamp = (timestamp: string, fallback: number) => {
  const parsed = Date.parse(timestamp)

  return Number.isFinite(parsed) ? parsed : fallback
}

/**
 * Tracks failed-Run workspaces retained for debugging and coordinates immediate deletion, TTL expiry,
 * and oldest-first eviction before a Runner pauses claiming on `disk_low`.
 */
export const workspaceRetention = (input: { readonly drop: (runId: string) => Effect.Effect<void, Error> }) => {
  const retained = new Map<string, number>()
  const pendingSettled = new Map<string, SettledRunInfo>()

  const dropRun = (runId: string) =>
    Effect.ignore(input.drop(runId)).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          retained.delete(runId)
          pendingSettled.delete(runId)
        })
      )
    )

  const oldestRetained = (activeRunIds?: ReadonlySet<string>) =>
    [...retained.entries()]
      .filter(([runId]) => activeRunIds?.has(runId) !== true)
      .toSorted(([aId, aTime], [bId, bTime]) => aTime - bTime || aId.localeCompare(bId))
      .map(([runId]) => runId)

  const settleOne = (entry: SettledRunInfo, retentionHours: number, now: number) =>
    Effect.gen(function* () {
      const ttlMs = Math.max(0, retentionHours) * hourMs

      if (entry.status !== 'failed' || ttlMs <= 0) {
        yield* dropRun(entry.runId)

        return 'dropped' as const
      }

      const settledAtMs = parseTimestamp(entry.settledAt, now)

      if (now - settledAtMs >= ttlMs) {
        yield* dropRun(entry.runId)

        return 'dropped' as const
      }

      retained.set(entry.runId, settledAtMs)
      pendingSettled.delete(entry.runId)

      return 'retained' as const
    })

  /**
   * Reconciles `held` workspaces against `settled` Run states:
   * - completed/canceled Runs (and failed Runs when retention is 0 or expired) are deleted immediately;
   * - failed Runs within the configured TTL are retained for debugging;
   * - Runs currently active on this replica are deferred until they finish.
   */
  const reconcile = (options: {
    readonly held: readonly string[]
    readonly settled: readonly SettledRunInfo[]
    readonly retentionHours: number
    readonly activeRunIds?: ReadonlySet<string>
    readonly now?: number
  }) =>
    Effect.gen(function* () {
      const now = options.now ?? (yield* Clock.currentTimeMillis)
      const heldSet = new Set(options.held)

      for (const runId of retained.keys()) if (!heldSet.has(runId)) retained.delete(runId)

      for (const runId of pendingSettled.keys()) if (!heldSet.has(runId)) pendingSettled.delete(runId)

      const dropped: string[] = []
      const kept: string[] = []

      for (const entry of options.settled) {
        if (!heldSet.has(entry.runId)) continue

        if (options.activeRunIds?.has(entry.runId) === true) {
          pendingSettled.set(entry.runId, entry)
          continue
        }

        const outcome = yield* settleOne(entry, options.retentionHours, now)

        if (outcome === 'dropped') dropped.push(entry.runId)
        else kept.push(entry.runId)
      }

      return { dropped, retained: kept }
    })

  /** Processes any settlement deferred while `runId` had an active Work Unit on this replica. */
  const finishActive = (runId: string, options: { readonly retentionHours: number; readonly now?: number }) =>
    Effect.gen(function* () {
      const entry = pendingSettled.get(runId)

      if (entry === undefined) return false
      const now = options.now ?? (yield* Clock.currentTimeMillis)
      const outcome = yield* settleOne(entry, options.retentionHours, now)

      return outcome === 'dropped'
    })

  /**
   * Evaluates the concurrency-scaled two-tier disk guard; before entering `disk_low`, evicts retained failed-Run
   * workspaces oldest-first and (if provided) runs additional disk reclamation (warm base eviction, idle package
   * cache pruning, unused Docker image pruning), re-measuring after each step until space recovers or nothing
   * remains to reclaim.
   */
  const checkDiskSpace = <E, R>(options: {
    readonly measure: Effect.Effect<readonly DiskSpace[], E, R>
    readonly concurrency: number
    readonly activeRunIds?: ReadonlySet<string>
    readonly reclaim?: Effect.Effect<boolean>
  }): Effect.Effect<DiskSpaceAssessment & { readonly evicted: readonly string[] }, E, R> =>
    Effect.gen(function* () {
      let assessment = assessDiskSpace(yield* options.measure, options.concurrency)
      const evicted: string[] = []

      while (assessment.tier === 'disk_low') {
        const [oldest] = oldestRetained(options.activeRunIds)

        if (oldest === undefined) break
        yield* Effect.logInfo('runner_retained_workspace_evicted', { runId: oldest })
        yield* dropRun(oldest)
        evicted.push(oldest)
        assessment = assessDiskSpace(yield* options.measure, options.concurrency)
      }

      if (assessment.tier === 'disk_low' && options.reclaim !== undefined) {
        const reclaimed = yield* options.reclaim.pipe(Effect.orElseSucceed(() => false))

        if (reclaimed) assessment = assessDiskSpace(yield* options.measure, options.concurrency)
      }

      return { ...assessment, evicted }
    })

  return {
    retainedRunIds: () => oldestRetained(),
    reconcile,
    finishActive,
    checkDiskSpace
  }
}

export type WorkspaceRetention = ReturnType<typeof workspaceRetention>
