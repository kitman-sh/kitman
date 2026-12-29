import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import {
  defineLoop,
  green,
  scriptedFailure,
  testLoop,
  type PipelineStatus,
  type ReportPipelineRequest,
  type TestLoopScript
} from './index'

const Outcome = Schema.Struct({ outcome: Schema.String, head: Schema.String })

/** A Loop that ends on `green`'s outcome, each caught by its tag. */
const land = (looks?: number, behind?: true) =>
  defineLoop({
    id: 'land',
    title: 'Land',
    input: Schema.Struct({}),
    output: Outcome,
    agents: {},
    checkout: 'none',
    capabilities: ['read_change_request', 'verify'],
    run: () =>
      green({
        changeRequestId: 'cr-1',
        ...(looks === undefined ? undefined : { looks }),
        ...(behind === undefined ? undefined : { behind })
      }).pipe(
        Effect.map(result => ({ outcome: result._tag, head: result.head })),
        Effect.catchTags({
          PipelineFailed: failed => Effect.succeed({ outcome: failed._tag, head: failed.head }),
          PipelineCanceled: canceled => Effect.succeed({ outcome: canceled._tag, head: canceled.head }),
          PipelineNotRun: notRun => Effect.succeed({ outcome: notRun._tag, head: notRun.reason }),
          ChangeRequestClosed: closed => Effect.succeed({ outcome: closed._tag, head: String(closed.merged) })
        })
      )
  })

const read = (head: string, status: PipelineStatus['status'], more: Partial<PipelineStatus> = {}): PipelineStatus => ({
  head,
  status,
  source: 'forge',
  jobs: [],
  readAt: `2026-11-23T10:0${head.length}:00Z`,
  ...more
})

const event = (type: string, payload: Record<string, string | boolean>) => ({ type, payload })

const pipelineEvent = (head: string) => ({
  type: 'change_request.pipeline',
  payload: { changeRequestId: 'cr-1', head }
})

/** Runs `land` with the pipeline reads in turn, the last one repeating. */
const landOn = (
  reads: readonly PipelineStatus[],
  script: Omit<TestLoopScript, 'input' | 'activities'> = {},
  looks?: number,
  behind?: true
) => {
  const reports: (typeof ReportPipelineRequest.Type)[] = []
  const requests: { readonly behind?: true }[] = []
  let at = 0

  return testLoop(land(looks, behind), {
    ...script,
    input: {},
    activities: {
      changeRequestRead: {
        pipeline: request =>
          Effect.sync(() => {
            requests.push(request)

            return reads[Math.min(at++, reads.length - 1)] ?? read('h', 'success')
          })
      },
      mergeChangeRequest: {
        report: request =>
          Effect.sync(() => {
            reports.push(request)

            return { head: 'h1', status: 'success' as const }
          })
      }
    }
  }).pipe(Effect.map(run => ({ ...run, reports, requests })))
}

const outcomeOf = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`land failed: ${String(result.cause)}`)

  return result.value
}

describe('green', () => {
  it.effect("gives the forge's pipeline at the head once it passes, read again after its Event", () =>
    Effect.gen(function* () {
      const run = yield* landOn([read('h1', 'running'), read('h1', 'success')], {
        events: { 'green/moved:1': pipelineEvent('h1') }
      })

      expect(outcomeOf(run.result)).toEqual({ outcome: 'Green', head: 'h1' })
      expect(run.steps.map(step => step.name)).toEqual(['green/pipeline', 'green/moved:1', 'green/pipeline:1'])
      expect(run.waits.find(wait => wait.step === 'green/moved:1')).toMatchObject({
        filter: { changeRequestId: 'cr-1' },
        since: read('h1', 'running').readAt
      })
      expect(run.visits).toMatchObject([{ name: 'green', outcome: 'Green' }])
      expect(run.reports).toEqual([])
    })
  )

  it.effect('runs the pipeline on a Runner where the forge runs none, and reports it', () =>
    Effect.gen(function* () {
      const run = yield* landOn([
        read('h1', 'none', { runnerChecks: ['platform-quality'] }),
        read('h1', 'success', { source: 'reported' })
      ])

      expect(outcomeOf(run.result)).toEqual({ outcome: 'Green', head: 'h1' })
      expect(run.verifyLaunches).toMatchObject([
        { step: 'green/runner:1', revision: 'h1', checks: ['platform-quality'] }
      ])
      expect(run.reports).toEqual([{ changeRequestId: 'cr-1', verification: 'green/runner:1' }])
      expect(run.steps.map(step => step.name)).toEqual([
        'green/pipeline',
        'green/runner:1',
        'green/report:1',
        'green/pipeline:1'
      ])
    })
  )

  it.effect('fails PipelineNotRun when the Runner cannot run the pipeline', () =>
    Effect.gen(function* () {
      const run = yield* landOn([read('h1', 'none', { runnerChecks: ['platform-quality'] })], {
        verifications: { 'green/runner:1': scriptedFailure('No Postgres') }
      })

      expect(outcomeOf(run.result)).toEqual({ outcome: 'PipelineNotRun', head: 'No Postgres' })
      expect(run.reports).toEqual([])
    })
  )

  it.effect('answers for a head pushed while it waits', () =>
    Effect.gen(function* () {
      const run = yield* landOn([read('h1', 'running'), read('h22', 'running'), read('h22', 'success')], {
        events: { 'green/moved:1': pipelineEvent('h22'), 'green/moved:2': pipelineEvent('h22') }
      })

      expect(outcomeOf(run.result)).toEqual({ outcome: 'Green', head: 'h22' })
      expect(run.waits.find(wait => wait.step === 'green/moved:2')?.since).toBe(read('h22', 'running').readAt)
    })
  )

  it.effect('runs the Runner pipeline again for a pushed head', () =>
    Effect.gen(function* () {
      const run = yield* landOn([
        read('h1', 'none', { runnerChecks: ['platform-quality'] }),
        read('h22', 'none', { runnerChecks: ['platform-quality'] }),
        read('h22', 'failed', { source: 'reported', jobs: [{ name: 'platform-quality', status: 'failed' }] })
      ])

      expect(outcomeOf(run.result)).toEqual({ outcome: 'PipelineFailed', head: 'h22' })
      expect(run.reports.map(report => report.verification)).toEqual(['green/runner:1', 'green/runner:2'])
    })
  )

  it.effect('fails PipelineNotRun rather than running the pipeline twice at a head that recorded nothing', () =>
    Effect.gen(function* () {
      const run = yield* landOn([
        read('h1', 'none', { runnerChecks: ['platform-quality'] }),
        read('h1', 'none', { runnerChecks: ['c'] })
      ])

      expect(run.verifyLaunches.map(launch => launch.step)).toEqual(['green/runner:1'])
      expect(run.waits).toEqual([])
      expect(outcomeOf(run.result)).toEqual({ outcome: 'PipelineNotRun', head: 'no result was recorded after it ran' })
    })
  )

  it.effect('fails PipelineFailed with the failing jobs and the target, and PipelineCanceled', () =>
    Effect.gen(function* () {
      const target = { branch: 'main', head: 't1', jobs: [] }
      const failed = yield* landOn([read('h1', 'failed', { target, jobs: [{ name: 'test', status: 'failed' }] })])
      const canceled = yield* landOn([read('h1', 'canceled')])

      expect(outcomeOf(failed.result)).toEqual({ outcome: 'PipelineFailed', head: 'h1' })
      expect(failed.visits).toMatchObject([
        {
          outcome: 'PipelineFailed',
          error: { head: 'h1', jobs: [{ name: 'test', status: 'failed' }], target }
        }
      ])
      expect(outcomeOf(canceled.result)).toEqual({ outcome: 'PipelineCanceled', head: 'h1' })
    })
  )

  it.effect('fails ChangeRequestClosed when the ChangeRequest closes while it waits', () =>
    Effect.gen(function* () {
      const run = yield* landOn([read('h1', 'running')], {
        events: { 'green/moved:1': event('change_request.closed', { changeRequestId: 'cr-1', merged: false }) }
      })

      expect(outcomeOf(run.result)).toEqual({ outcome: 'ChangeRequestClosed', head: 'false' })
    })
  )

  it.effect('ends Pending with the last read once its looks are spent', () =>
    Effect.gen(function* () {
      const run = yield* landOn(
        [read('h1', 'running'), read('h1', 'running')],
        {
          events: { 'green/moved:1': pipelineEvent('h1') }
        },
        1
      )

      expect(outcomeOf(run.result)).toEqual({ outcome: 'Pending', head: 'h1' })
      expect(run.steps.map(step => step.name)).toEqual(['green/pipeline', 'green/moved:1', 'green/pipeline:1'])
    })
  )

  describe('while the forge shows no pipeline', () => {
    const merged = (changeRequestId: string) =>
      event('change_request.closed', { changeRequestId, merged: true, targetBranch: 'main' })

    const into = { targetBranch: 'main', repository: 'repo-1' }

    const none = (readAt: string, more: Partial<PipelineStatus> = {}) =>
      read('h1', 'none', { ...into, readAt, ...more })

    it.effect('runs the pipeline checks a merge into the target brought', () =>
      Effect.gen(function* () {
        const run = yield* landOn(
          [
            none('2026-11-23T10:00:00Z'),
            none('2026-11-23T10:10:00Z', { runnerChecks: ['platform-quality'] }),
            read('h1', 'success', { source: 'reported' })
          ],
          { events: { 'green/moved:1': merged('cr-2') } }
        )

        expect(outcomeOf(run.result)).toEqual({ outcome: 'Green', head: 'h1' })
        expect(run.waits).toMatchObject([
          {
            event: 'change_request.pipeline',
            since: '2026-11-23T10:00:00Z',
            or: [{ event: 'change_request.closed', filter: { merged: true, ...into }, since: '2026-11-23T10:00:00Z' }]
          }
        ])
        expect(run.verifyLaunches).toMatchObject([{ step: 'green/runner:2', checks: ['platform-quality'] }])
      })
    )

    it.effect('waits on, spending no look, after a merge that brought none', () =>
      Effect.gen(function* () {
        const run = yield* landOn(
          [none('2026-11-23T10:00:00Z'), none('2026-11-23T10:10:00Z'), read('h1', 'running')],
          { events: { 'green/moved:1': merged('cr-2'), 'green/moved:2': pipelineEvent('h1') } },
          1
        )

        expect(outcomeOf(run.result)).toEqual({ outcome: 'Pending', head: 'h1' })
        expect(run.waits.map(wait => [wait.step, wait.since])).toEqual([
          ['green/moved:1', '2026-11-23T10:00:00Z'],
          ['green/moved:2', '2026-11-23T10:10:00Z']
        ])
      })
    )

    it.effect('finds the checks a push straight to the target brought, which makes no Event', () =>
      Effect.gen(function* () {
        const run = yield* landOn([
          none('2026-11-23T10:00:00Z'),
          none('2026-11-23T10:30:00Z', { runnerChecks: ['platform-quality'] }),
          read('h1', 'success', { source: 'reported' })
        ])

        expect(outcomeOf(run.result)).toEqual({ outcome: 'Green', head: 'h1' })
        expect(run.waits).toMatchObject([{ timeoutMillis: 30 * 60_000 }])
      })
    )

    it.effect('times out after six hours in all, however often the target moved', () =>
      Effect.gen(function* () {
        const silent = yield* landOn([none('2026-11-23T10:00:00Z')])

        const moving = yield* landOn([none('2026-11-23T10:00:00Z'), none('2026-11-23T15:50:00Z')], {
          events: { 'green/moved:1': merged('cr-2') }
        })

        const total = (waits: readonly { readonly timeoutMillis: number }[]) =>
          waits.reduce((sum, wait) => sum + wait.timeoutMillis, 0)

        expect(Exit.isFailure(silent.result)).toBe(true)
        expect(total(silent.waits)).toBe(6 * 60 * 60_000)
        expect(Exit.isFailure(moving.result)).toBe(true)
        expect(moving.waits.at(-1)?.timeoutMillis).toBe(10 * 60_000)
      })
    )

    it.effect('fails ChangeRequestClosed when its own ChangeRequest merges', () =>
      Effect.gen(function* () {
        const run = yield* landOn([none('2026-11-23T10:00:00Z')], { events: { 'green/moved:1': merged('cr-1') } })

        expect(outcomeOf(run.result)).toEqual({ outcome: 'ChangeRequestClosed', head: 'true' })
      })
    )
  })

  it.effect('reads `behind` on each read when asked, and only then', () =>
    Effect.gen(function* () {
      const reads = [read('h1', 'running'), read('h1', 'success')]
      const events = { 'green/moved:1': pipelineEvent('h1') }
      const asked = yield* landOn(reads, { events }, undefined, true)
      const unasked = yield* landOn(reads, { events })

      expect(asked.requests).toEqual([
        { changeRequestId: 'cr-1', behind: true },
        { changeRequestId: 'cr-1', behind: true }
      ])
      expect(unasked.requests).toEqual([{ changeRequestId: 'cr-1' }, { changeRequestId: 'cr-1' }])
    })
  )
})
