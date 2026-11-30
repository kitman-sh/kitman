import { describe, expect, it } from '@effect/vitest'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import {
  defineLoop,
  green,
  Pending,
  landed,
  LandedApproval,
  step,
  testLoop,
  type MergeResult,
  type PipelineStatus,
  type TestLoopScript
} from './index'

const before = 'a'.repeat(40)

const after = 'b'.repeat(40)

const pushed = 'c'.repeat(40)

class NotApproved extends Schema.TaggedError<NotApproved>()('NotApproved', { why: Schema.String }) {}

/** The Kit's approval, as a Step: it approves every head but `refuse`. */
const approving = (refuse: string | undefined, approved: string[]) =>
  step('approving', {
    payload: LandedApproval,
    error: NotApproved,
    run: request =>
      Effect.gen(function* () {
        approved.push(request.head)

        if (request.head === refuse) return yield* new NotApproved({ why: `A review of ${request.head} blocks` })
      })
  })

const Outcome = Schema.Struct({ outcome: Schema.String, detail: Schema.String })

/** Lands cr-1 into `target`, main unless it says, and says how it ended. */
const landing = (
  approve: ReturnType<typeof approving>,
  read?: PipelineStatus,
  into: { readonly target?: string; readonly catchUp?: boolean } = { target: 'main' }
) =>
  defineLoop({
    id: 'landing',
    title: 'Landing',
    input: Schema.Struct({}),
    output: Outcome,
    agents: { implementer: 'implementer' },
    checkout: 'write',
    capabilities: ['read_change_request', 'merge_change_request', 'claim', 'agent_work', 'approve_change_request'],
    run: () =>
      landed({
        changeRequestId: 'cr-1',
        agent: 'implementer',
        approve,
        ...into,
        ...(read === undefined ? undefined : { read })
      }).pipe(
        Effect.map(merged => ({ outcome: merged._tag, detail: `${merged.revision} at ${merged.head}` })),
        Effect.catchTags({
          PipelineFailed: failed => Effect.succeed({ outcome: failed._tag, detail: failed.head }),
          Unapproved: unapproved => Effect.succeed({ outcome: unapproved._tag, detail: unapproved.why }),
          Conflict: conflict => Effect.succeed({ outcome: conflict._tag, detail: conflict.files.join(', ') }),
          MergeRefused: refused =>
            Effect.succeed({ outcome: `${refused._tag}:${refused.cause}`, detail: refused.reason })
        })
      )
  })

const pipeline = (head: string, status: PipelineStatus['status'] = 'success'): PipelineStatus => ({
  head,
  status,
  source: 'forge',
  jobs: status === 'failed' ? [{ name: 'test', status: 'failed' }] : [],
  repository: 'repo-1',
  targetBranch: 'main'
})

const caughtUp = (report: { readonly conflicted?: string[]; readonly head?: string } = {}) => ({
  status: 'merged',
  settled: report.conflicted ?? [],
  catchUp: {
    from: before,
    head: report.head ?? after,
    conflicted: report.conflicted ?? [],
    rewritten: [],
    changed: report.conflicted ?? [],
    truncated: false
  }
})

/** Runs `landing` with the pipeline reads and merge results in turn, the last of each repeating. */
const landOn = (
  pipelines: readonly PipelineStatus[],
  merges: readonly MergeResult[],
  options: {
    readonly refuse?: string
    readonly read?: PipelineStatus
    readonly into?: { readonly target?: string; readonly catchUp?: boolean }
    readonly script?: Partial<Omit<TestLoopScript, 'input' | 'activities'>>
  } = {}
) => {
  const approved: string[] = []
  const merged: string[] = []
  const claims: string[] = []
  let read = 0

  return testLoop(landing(approving(options.refuse, approved), options.read, options.into), {
    input: {},
    claimed: request =>
      Effect.sync(() => {
        claims.push(`${request.action} ${request.step} ${request.resource}`)

        return undefined
      }),
    ...options.script,
    activities: {
      changeRequestRead: {
        pipeline: () => Effect.sync(() => pipelines[Math.min(read++, pipelines.length - 1)] ?? pipeline('h'))
      },
      mergeChangeRequest: {
        run: request =>
          Effect.sync((): MergeResult => {
            merged.push(request.head ?? 'none')

            return merges[Math.min(merged.length - 1, merges.length - 1)] ?? { status: 'merged', revision: 'm' }
          })
      }
    }
  }).pipe(Effect.map(run => ({ ...run, approved, merged, claims })))
}

const outcome = (exit: Exit.Exit<typeof Outcome.Type, unknown>) =>
  Exit.isSuccess(exit) ? exit.value : { outcome: 'died', detail: String(exit.cause) }

const turn = 'merge:repo-1:main'

describe('landed', () => {
  it.effect('merges a level, green and approved ChangeRequest on its turn, and gives the merge revision', () =>
    Effect.gen(function* () {
      const run = yield* landOn([pipeline(before)], [{ status: 'merged', revision: 'merged-1' }])

      expect(outcome(run.result)).toEqual({ outcome: 'Merged', detail: `merged-1 at ${before}` })
      expect(run.approved).toEqual([before])
      expect(run.merged).toEqual([before])
      expect(run.agentLaunches).toEqual([])
      expect(run.claims).toEqual([`claim landed/turn ${turn}`, `let_go landed/turn ${turn}`])

      const names = run.steps.map(entry => entry.name)

      expect(names.indexOf('landed/approving')).toBeLessThan(names.indexOf('landed/turn'))
      expect(names.indexOf('landed/turn')).toBeLessThan(names.indexOf('landed/merge'))
    })
  )

  it.effect('starts from a read the caller made, reading nothing more', () =>
    Effect.gen(function* () {
      const run = yield* landOn([], [{ status: 'merged', revision: 'merged-1' }], { read: pipeline(before) })

      expect(outcome(run.result)).toEqual({ outcome: 'Merged', detail: `merged-1 at ${before}` })
      expect(run.steps.some(entry => entry.kind === 'pipeline_status')).toBe(false)
    })
  )

  it.effect("takes the turn of the read's target branch when no target is named", () =>
    Effect.gen(function* () {
      const run = yield* landOn([pipeline(before)], [], { into: {} })

      expect(outcome(run.result).outcome).toBe('Merged')
      expect(run.claims).toEqual([`claim landed/turn ${turn}`, `let_go landed/turn ${turn}`])
    })
  )

  it.effect.each([
    { named: { target: 'release' }, says: 'ChangeRequest cr-1 merges into branch main, not release' },
    {
      named: { target: 'main', repository: 'repo-2' },
      says: 'ChangeRequest cr-1 merges into RepoBinding repo-1, not repo-2'
    }
  ])('takes no turn and merges nothing when it is named another destination than the read', ({ named, says }) =>
    Effect.gen(function* () {
      const run = yield* landOn([pipeline(before)], [], { into: named })

      expect(outcome(run.result)).toEqual({ outcome: 'MergeRefused:turn', detail: says })
      expect(run.claims).toEqual([])
      expect(run.merged).toEqual([])
    })
  )

  it.effect(
    'approves the head its pipeline passed at, with that read’s approval, when a push comes while it waits',
    () =>
      Effect.gen(function* () {
        const requests: (typeof LandedApproval.Type)[] = []

        const recording = step('approving', {
          payload: LandedApproval,
          error: NotApproved,
          run: request => Effect.sync(() => void requests.push(request))
        })

        const reads = [
          { ...pipeline(before, 'running'), approved: before },
          { ...pipeline(after), approved: after }
        ]

        let read = 0
        const merged: string[] = []

        const run = yield* testLoop(landing(recording), {
          input: {},
          events: { 'landed/green/moved:1': { type: 'change_request.pipeline', payload: { head: after } } },
          activities: {
            changeRequestRead: { pipeline: () => Effect.sync(() => reads[Math.min(read++, 1)] ?? pipeline(after)) },
            mergeChangeRequest: {
              run: request =>
                Effect.sync(() => {
                  merged.push(request.head ?? 'none')

                  return { status: 'merged' as const, revision: 'merged-1' }
                })
            }
          }
        })

        expect(outcome(run.result)).toEqual({ outcome: 'Merged', detail: `merged-1 at ${after}` })
        expect(requests).toEqual([{ changeRequestId: 'cr-1', head: after, target: 'main', approved: after }])
        expect(merged).toEqual([after])
      })
  )

  it.effect.each([
    { at: 'the head it starts at', visit: 'landed/green', head: before, merges: [], claims: [] },
    {
      at: 'the head the catch-up pushed',
      visit: 'landed/green#2',
      head: after,
      merges: [{ status: 'conflict' as const, reason: 'behind' as const }],
      claims: [`claim landed/turn ${turn}`, `let_go landed/turn ${turn}`]
    }
  ])('merges nothing while the pipeline at $at has no result', ({ visit, head, merges, claims }) =>
    Effect.gen(function* () {
      const run = yield* landOn([pipeline(before), pipeline(after)], merges, {
        script: {
          outputs: { 'landed/level/sync': caughtUp() },
          steps: { [visit]: green.succeeded(new Pending({ head, pipeline: pipeline(head, 'running') })) }
        }
      })

      expect(outcome(run.result)).toEqual({
        outcome: 'MergeRefused:pending',
        detail: `The pipeline at ${head} has no result yet`
      })
      expect(run.merged).toEqual(merges.map(() => before))
      expect(run.claims).toEqual(claims)
    })
  )

  it.effect('with catchUp false, ends MergeRefused as behind, merging nothing in, its turn let go', () =>
    Effect.gen(function* () {
      const run = yield* landOn([pipeline(before)], [{ status: 'conflict', reason: 'behind' }], {
        into: { target: 'main', catchUp: false }
      })

      expect(outcome(run.result)).toEqual({
        outcome: 'MergeRefused:behind',
        detail: `The forge refused the merge of ${before} as behind main or conflicting`
      })
      expect(run.agentLaunches).toEqual([])
      expect(run.merged).toEqual([before])
      expect(run.claims).toEqual([`claim landed/turn ${turn}`, `let_go landed/turn ${turn}`])
    })
  )

  it.effect('waits for the pipeline of the head it starts at before it takes the turn', () =>
    Effect.gen(function* () {
      const run = yield* landOn([pipeline(before, 'running'), pipeline(before)], [], {
        script: { events: { 'landed/green/moved:1': { type: 'change_request.pipeline', payload: { head: before } } } }
      })

      expect(outcome(run.result).outcome).toBe('Merged')
      const names = run.steps.map(entry => entry.name)

      expect(names.indexOf('landed/green/moved:1')).toBeLessThan(names.indexOf('landed/turn'))
    })
  )

  it.effect('with the target moved, catches up on its turn, waits for the new head, and merges only that head', () =>
    Effect.gen(function* () {
      const run = yield* landOn(
        [pipeline(before), pipeline(after, 'running'), pipeline(after)],
        [
          { status: 'conflict', reason: 'behind' },
          { status: 'merged', revision: 'merged-2' }
        ],
        {
          script: {
            outputs: { 'landed/level/sync': caughtUp() },
            events: {
              'landed/green#2/moved:1': { type: 'change_request.pipeline', payload: { head: after } }
            }
          }
        }
      )

      expect(outcome(run.result)).toEqual({ outcome: 'Merged', detail: `merged-2 at ${after}` })
      expect(run.approved).toEqual([before, after])
      expect(run.merged).toEqual([before, after])
      expect(run.agentLaunches.map(launch => [launch.step, launch.mergeTarget])).toEqual([
        ['landed/level/sync', 'main']
      ])
      // One turn, from before the catch-up to the merge of the head it pushed.
      expect(run.claims).toEqual([`claim landed/turn ${turn}`, `let_go landed/turn ${turn}`])

      const names = run.steps.map(entry => entry.name)

      expect(names.indexOf('landed/turn')).toBeLessThan(names.indexOf('landed/level/sync'))
      expect(names.indexOf('landed/green#2/moved:1')).toBeLessThan(names.indexOf('landed/merge:2'))
    })
  )

  it.effect('reads again while the forge still shows the head from before the catch-up, checking nothing at it', () =>
    Effect.gen(function* () {
      const run = yield* landOn(
        [pipeline(before), pipeline(before), pipeline(after)],
        [{ status: 'conflict' }, { status: 'merged', revision: 'merged-2' }],
        { script: { outputs: { 'landed/level/sync': caughtUp() } } }
      )

      expect(outcome(run.result).outcome).toBe('Merged')
      expect(run.approved).toEqual([before, after])
      expect(run.merged).toEqual([before, after])
      expect(run.waits.map(wait => wait.step)).toEqual(['landed/pushed', 'landed/pushed-again:1'])
    })
  )

  it.effect('gives up, merging nothing more, when the forge keeps showing the head from before the catch-up', () =>
    Effect.gen(function* () {
      const run = yield* landOn([pipeline(before)], [{ status: 'conflict' }], {
        script: { outputs: { 'landed/level/sync': caughtUp() } }
      })

      expect(outcome(run.result)).toEqual({
        outcome: 'MergeRefused:not_shown',
        detail: `The forge still shows ${before}, not ${after} that the catch-up pushed`
      })
      expect(run.merged).toEqual([before])
    })
  )

  it.effect('waits for another head than the one before the catch-up when the Runner did not say what it pushed', () =>
    Effect.gen(function* () {
      const run = yield* landOn(
        [pipeline(before), pipeline(before), pipeline(after)],
        [{ status: 'conflict' }, { status: 'merged', revision: 'merged-2' }],
        { script: { outputs: { 'landed/level/sync': { status: 'merged', settled: [] } } } }
      )

      expect(outcome(run.result)).toEqual({ outcome: 'Merged', detail: `merged-2 at ${after}` })
      expect(run.approved).toEqual([before, after])
      expect(run.merged).toEqual([before, after])
      expect(run.waits.map(wait => [wait.step, wait.filter])).toEqual([
        ['landed/pushed-again:1', { changeRequestId: 'cr-1' }]
      ])
    })
  )

  it.effect('gives up when the forge keeps showing the head from before a catch-up that did not say its head', () =>
    Effect.gen(function* () {
      const run = yield* landOn([pipeline(before)], [{ status: 'conflict' }], {
        script: { outputs: { 'landed/level/sync': { status: 'merged', settled: [] } } }
      })

      expect(outcome(run.result)).toEqual({
        outcome: 'MergeRefused:not_shown',
        detail: `The forge still shows ${before}, the head from before the catch-up`
      })
      expect(run.approved).toEqual([before])
      expect(run.merged).toEqual([before])
    })
  )

  it.effect('never merges a head pushed after the one it checked', () =>
    Effect.gen(function* () {
      const run = yield* landOn(
        [pipeline(before), pipeline(after, 'running'), pipeline(pushed)],
        [{ status: 'conflict' }],
        {
          script: {
            outputs: { 'landed/level/sync': caughtUp() },
            events: { 'landed/green#2/moved:1': { type: 'change_request.pipeline', payload: { head: pushed } } }
          }
        }
      )

      expect(outcome(run.result)).toEqual({
        outcome: 'MergeRefused:moved',
        detail: `The head moved to ${pushed} from ${after}, which it checked`
      })
      expect(run.merged).toEqual([before])
    })
  )

  it.effect('passes the files the catch-up settled to the approval, and merges nothing it did not approve', () =>
    Effect.gen(function* () {
      const requests: (typeof LandedApproval.Type)[] = []

      const recording = step('approving', {
        payload: LandedApproval,
        error: NotApproved,
        run: request =>
          Effect.gen(function* () {
            requests.push(request)

            if (request.head === after) return yield* new NotApproved({ why: `A review of ${after} blocks` })
          })
      })

      const run = yield* testLoop(landing(recording), {
        input: {},
        outputs: { 'landed/level/sync': caughtUp({ conflicted: ['src/a.ts'] }) },
        activities: {
          changeRequestRead: {
            pipeline: () => Effect.succeed(requests.length === 0 ? pipeline(before) : pipeline(after))
          },
          mergeChangeRequest: { run: () => Effect.succeed({ status: 'conflict' as const }) }
        }
      })

      expect(outcome(run.result)).toEqual({ outcome: 'Unapproved', detail: `A review of ${after} blocks` })
      expect(requests[1]).toMatchObject({
        head: after,
        target: 'main',
        unreviewed: { files: ['src/a.ts'], caughtUp: after, sync: 'landed/level/sync' },
        caughtUp: { head: after, carried: false, unreviewed: ['src/a.ts'] }
      })
    })
  )

  it.effect.each([
    {
      ends: 'Unapproved at the head it started at, before taking the turn',
      pipelines: [pipeline(before)],
      merges: [],
      refuse: before,
      expected: { outcome: 'Unapproved', detail: `A review of ${before} blocks` },
      claims: []
    },
    {
      ends: 'PipelineFailed at the head it started at, before taking the turn',
      pipelines: [pipeline(before, 'failed')],
      merges: [],
      expected: { outcome: 'PipelineFailed', detail: before },
      claims: []
    },
    {
      ends: 'Unapproved at the head the catch-up pushed',
      pipelines: [pipeline(before), pipeline(after)],
      merges: [{ status: 'conflict' as const }],
      refuse: after,
      outputs: { 'landed/level/sync': caughtUp() },
      expected: { outcome: 'Unapproved', detail: `A review of ${after} blocks` },
      claims: [`claim landed/turn ${turn}`, `let_go landed/turn ${turn}`]
    },
    {
      ends: 'PipelineFailed at the head the catch-up pushed',
      pipelines: [pipeline(before), pipeline(after, 'failed')],
      merges: [{ status: 'conflict' as const }],
      outputs: { 'landed/level/sync': caughtUp() },
      expected: { outcome: 'PipelineFailed', detail: after },
      claims: [`claim landed/turn ${turn}`, `let_go landed/turn ${turn}`]
    },
    {
      ends: 'Conflict when the target cannot be merged in',
      pipelines: [pipeline(before)],
      merges: [{ status: 'conflict' as const, reason: 'conflicts' as const }],
      outputs: { 'landed/level/sync': { status: 'conflict', files: ['src/a.ts'], reason: 'Both sides rewrote it' } },
      expected: { outcome: 'Conflict', detail: 'src/a.ts' },
      claims: [`claim landed/turn ${turn}`, `let_go landed/turn ${turn}`]
    },
    {
      ends: 'MergeRefused when the forge holds the merge back',
      pipelines: [pipeline(before)],
      merges: [{ status: 'conflict' as const, reason: 'not_ready' as const }],
      expected: { outcome: 'MergeRefused:not_ready', detail: 'The forge holds the merge back' },
      claims: [`claim landed/turn ${turn}`, `let_go landed/turn ${turn}`]
    },
    {
      ends: 'MergeRefused when the forge refuses it and the target has nothing to merge in',
      pipelines: [pipeline(before)],
      merges: [{ status: 'conflict' as const }],
      outputs: { 'landed/level/sync': { status: 'up_to_date' } },
      expected: {
        outcome: 'MergeRefused:up_to_date',
        detail: 'The forge refused the merge, but main had nothing to merge in'
      },
      claims: [`claim landed/turn ${turn}`, `let_go landed/turn ${turn}`]
    },
    {
      ends: 'MergeRefused when a push moved the head',
      pipelines: [pipeline(before)],
      merges: [{ status: 'moved' as const, head: pushed }],
      expected: {
        outcome: 'MergeRefused:moved',
        detail: `The head moved to ${pushed} from ${before}, which it checked`
      },
      claims: [`claim landed/turn ${turn}`, `let_go landed/turn ${turn}`]
    }
  ])('ends $ends, its turn let go', ({ pipelines, merges, refuse, outputs, expected, claims }) =>
    Effect.gen(function* () {
      const run = yield* landOn(pipelines, merges, {
        ...(refuse === undefined ? undefined : { refuse }),
        ...(outputs === undefined ? undefined : { script: { outputs } })
      })

      expect(outcome(run.result)).toEqual(expected)
      expect(run.claims).toEqual(claims)
    })
  )

  it.effect('ends MergeRefused when the turn is left to a Run that kept it', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(landing(approving(undefined, [])), {
        input: {},
        claims: {
          'landed/turn': {
            status: 'kept',
            resource: turn,
            holder: { runId: 'run-9', loopId: 'release', status: 'failed', sameLoop: false }
          }
        },
        activities: { changeRequestRead: { pipeline: () => Effect.succeed(pipeline(before)) } }
      })

      expect(outcome(run.result)).toEqual({
        outcome: 'MergeRefused:turn',
        detail: `${turn} was left to Run run-9 of release`
      })
    })
  )

  it.live("lets the turn go when it is stopped on it, as by a timeout around it or the Run's stop", () =>
    Effect.gen(function* () {
      const sent: string[] = []

      const stalling = step('approving', {
        payload: LandedApproval,
        run: request => (request.caughtUp === undefined ? Effect.void : Effect.never)
      })

      const around = step('around', {
        payload: {},
        error: landed.errorSchema,
        run: () =>
          Effect.asVoid(
            Effect.timeoutOption(
              landed({ changeRequestId: 'cr-1', agent: 'implementer', approve: stalling }),
              '20 millis'
            )
          )
      })

      const loop = defineLoop({
        id: 'stopping',
        title: 'Stopping',
        input: Schema.Struct({}),
        output: Schema.Void,
        agents: { implementer: 'implementer' },
        checkout: 'write',
        capabilities: ['read_change_request', 'merge_change_request', 'claim', 'agent_work', 'approve_change_request'],
        run: () => Effect.orDie(around({}))
      })

      let read = 0

      const run = yield* testLoop(loop, {
        input: {},
        outputs: { 'around/landed/level/sync': caughtUp() },
        claimed: request => Effect.sync(() => void sent.push(`${request.action} ${request.step}`)),
        activities: {
          changeRequestRead: {
            pipeline: () => Effect.sync(() => (read++ === 0 ? pipeline(before) : pipeline(after)))
          },
          mergeChangeRequest: { run: () => Effect.succeed({ status: 'conflict' as const }) }
        }
      })

      expect(Exit.isSuccess(run.result)).toBe(true)
      expect(sent).toEqual(['claim around/landed/turn', 'let_go around/landed/turn'])
    })
  )

  it.live('lands two Runs into one target one at a time, oldest first, the second waiting on the turn', () =>
    Effect.gen(function* () {
      const timeline: string[] = []
      const waiting: { readonly run: string; readonly granted: Deferred.Deferred<void> }[] = []
      let holder: string | undefined

      const queue = (run: string) => (request: { readonly action: string }) =>
        Effect.gen(function* () {
          if (request.action === 'let_go') {
            timeline.push(`${run} lets go`)
            const next = waiting.shift()

            holder = next?.run

            if (next !== undefined) yield* Deferred.succeed(next.granted, undefined)

            return undefined
          }

          if (holder !== undefined) {
            timeline.push(`${run} waits for ${holder}`)
            const granted = yield* Deferred.make<void>()

            waiting.push({ run, granted })
            yield* Deferred.await(granted)
          } else holder = run
          timeline.push(`${run} holds`)

          return undefined
        })

      const lands = (run: string) =>
        testLoop(landing(approving(undefined, [])), {
          input: {},
          claimed: queue(run),
          activities: {
            changeRequestRead: { pipeline: () => Effect.succeed(pipeline(before)) },
            mergeChangeRequest: {
              run: () =>
                Effect.gen(function* () {
                  timeline.push(`${run} merges`)

                  // The first merge is still under way when the second Run asks for the turn.
                  if (run === 'first') while (waiting.length === 0) yield* Effect.yieldNow

                  return { status: 'merged' as const, revision: `merged-${run}` }
                })
            }
          }
        })

      const runs = yield* Effect.all([lands('first'), lands('second')], { concurrency: 'unbounded' })

      for (const run of runs) expect(outcome(run.result).outcome).toBe('Merged')
      expect(timeline).toEqual([
        'first holds',
        'first merges',
        'second waits for first',
        'first lets go',
        'second holds',
        'second merges',
        'second lets go'
      ])
    })
  )
})
