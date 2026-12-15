import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import type { DiskSpace } from './step-containers'
import { workspaceRetention } from './workspace-retention'

const gib = 1024 ** 3

describe('workspaceRetention', () => {
  it.effect('deletes completed, canceled, and failed workspaces immediately when retention is 0', () =>
    Effect.gen(function* () {
      const dropped: string[] = []

      const retention = workspaceRetention({
        drop: runId => Effect.sync(() => void dropped.push(runId))
      })

      const result = yield* retention.reconcile({
        held: ['run-completed', 'run-failed', 'run-canceled', 'run-active'],
        settled: [
          { runId: 'run-completed', status: 'completed', settledAt: '2026-12-01T10:00:00.000Z' },
          { runId: 'run-failed', status: 'failed', settledAt: '2026-12-01T10:05:00.000Z' },
          { runId: 'run-canceled', status: 'canceled', settledAt: '2026-12-01T10:10:00.000Z' }
        ],
        retentionHours: 0,
        now: Date.parse('2026-12-01T10:15:00.000Z')
      })

      expect(result).toEqual({
        dropped: ['run-completed', 'run-failed', 'run-canceled'],
        retained: []
      })
      expect(dropped).toEqual(['run-completed', 'run-failed', 'run-canceled'])
      expect(retention.retainedRunIds()).toEqual([])
    })
  )

  it.effect(
    'retains failed workspaces within TTL, deletes expired ones, and deletes completed/canceled immediately',
    () =>
      Effect.gen(function* () {
        const dropped: string[] = []

        const retention = workspaceRetention({
          drop: runId => Effect.sync(() => void dropped.push(runId))
        })

        const now = Date.parse('2026-12-02T12:00:00.000Z')

        const result = yield* retention.reconcile({
          held: ['run-completed', 'run-failed-fresh', 'run-failed-expired', 'run-canceled'],
          settled: [
            { runId: 'run-completed', status: 'completed', settledAt: '2026-12-02T11:55:00.000Z' },
            { runId: 'run-failed-fresh', status: 'failed', settledAt: '2026-12-02T06:00:00.000Z' },
            { runId: 'run-failed-expired', status: 'failed', settledAt: '2026-12-01T11:00:00.000Z' },
            { runId: 'run-canceled', status: 'canceled', settledAt: '2026-12-02T11:59:00.000Z' }
          ],
          retentionHours: 24,
          now
        })

        expect(result).toEqual({
          dropped: ['run-completed', 'run-failed-expired', 'run-canceled'],
          retained: ['run-failed-fresh']
        })
        expect(dropped).toEqual(['run-completed', 'run-failed-expired', 'run-canceled'])
        expect(retention.retainedRunIds()).toEqual(['run-failed-fresh'])
      })
  )

  it.effect('defers dropping an active Run until its Work Unit finishes', () =>
    Effect.gen(function* () {
      const dropped: string[] = []

      const retention = workspaceRetention({
        drop: runId => Effect.sync(() => void dropped.push(runId))
      })

      yield* retention.reconcile({
        held: ['run-active'],
        settled: [{ runId: 'run-active', status: 'canceled', settledAt: '2026-12-02T12:00:00.000Z' }],
        retentionHours: 0,
        activeRunIds: new Set(['run-active']),
        now: Date.parse('2026-12-02T12:00:05.000Z')
      })

      expect(dropped).toEqual([])

      const didDrop = yield* retention.finishActive('run-active', {
        retentionHours: 0,
        now: Date.parse('2026-12-02T12:00:10.000Z')
      })

      expect(didDrop).toBe(true)
      expect(dropped).toEqual(['run-active'])
    })
  )

  it.effect(
    'evicts retained failed workspaces oldest-first before entering disk_low and stops once space recovers',
    () =>
      Effect.gen(function* () {
        const dropped: string[] = []
        let availableGib = 8

        const retention = workspaceRetention({
          drop: runId =>
            Effect.sync(() => {
              dropped.push(runId)
              availableGib += 3
            })
        })

        yield* retention.reconcile({
          held: ['run-new', 'run-oldest', 'run-middle'],
          settled: [
            { runId: 'run-new', status: 'failed', settledAt: '2026-12-02T11:00:00.000Z' },
            { runId: 'run-oldest', status: 'failed', settledAt: '2026-12-02T09:00:00.000Z' },
            { runId: 'run-middle', status: 'failed', settledAt: '2026-12-02T10:00:00.000Z' }
          ],
          retentionHours: 24,
          now: Date.parse('2026-12-02T12:00:00.000Z')
        })

        const measure: Effect.Effect<readonly DiskSpace[]> = Effect.sync(() => [
          { paths: ['/work'], available: availableGib * gib, size: 400 * gib }
        ])

        // Concurrency 1 -> low threshold is 10 GiB, warn threshold is 15 GiB.
        // Starts at 8 GiB (< 10 GiB) -> evicts run-oldest -> 11 GiB (>= 10 GiB, < 15 GiB) -> stops evicting!
        const result = yield* retention.checkDiskSpace({ measure, concurrency: 1 })

        expect(result.evicted).toEqual(['run-oldest'])
        expect(result.tier).toBe('disk_nearly_full')
        expect(result.problem?.code).toBe('disk_nearly_full')
        expect(dropped).toEqual(['run-oldest'])
        expect(retention.retainedRunIds()).toEqual(['run-middle', 'run-new'])
      })
  )

  it.effect('enters disk_low after evicting all retained workspaces if disk is still below threshold', () =>
    Effect.gen(function* () {
      const dropped: string[] = []

      const retention = workspaceRetention({
        drop: runId => Effect.sync(() => void dropped.push(runId))
      })

      yield* retention.reconcile({
        held: ['run-1', 'run-2'],
        settled: [
          { runId: 'run-2', status: 'failed', settledAt: '2026-12-02T10:00:00.000Z' },
          { runId: 'run-1', status: 'failed', settledAt: '2026-12-02T09:00:00.000Z' }
        ],
        retentionHours: 24,
        now: Date.parse('2026-12-02T12:00:00.000Z')
      })

      const result = yield* retention.checkDiskSpace({
        measure: Effect.succeed([{ paths: ['/work'], available: 5 * gib, size: 400 * gib }]),
        concurrency: 2
      })

      expect(result.evicted).toEqual(['run-1', 'run-2'])
      expect(result.tier).toBe('disk_low')
      expect(result.problem?.code).toBe('disk_low')
      expect(retention.retainedRunIds()).toEqual([])
    })
  )

  it.effect('invokes reclaim hook when still disk_low after evicting retained workspaces and re-measures', () =>
    Effect.gen(function* () {
      let freeBytes = 5 * gib
      let reclaimCalled = false

      const retention = workspaceRetention({
        drop: () => Effect.void
      })

      const result = yield* retention.checkDiskSpace({
        measure: Effect.sync(() => [{ paths: ['/work'], available: freeBytes, size: 400 * gib }]),
        concurrency: 1,
        reclaim: Effect.sync(() => {
          reclaimCalled = true
          freeBytes = 30 * gib

          return true
        })
      })

      expect(reclaimCalled).toBe(true)
      expect(result.tier).toBe('ok')
      expect(result.problem).toBeUndefined()
    })
  )
})
