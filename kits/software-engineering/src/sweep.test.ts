import { describe, expect, it } from 'bun:test'
import { scriptedFailure, testLoop, type OpenChangeRequests, type VerifyResult } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import sweep from './sweep'

type Bot = OpenChangeRequests['changeRequests'][number]

const bot = (number: string, title: string): Bot => ({
  number,
  title,
  body: `Changelog for ${title}`,
  url: `https://code.example/acme/app/pull/${number}`,
  author: 'renovate[bot]',
  sourceBranch: `renovate/${number}`,
  head: `h${number}`
})

const zod = bot('11', 'Update zod to 3.24.1')

const vite = bot('12', 'Update vite to 7.0.0')

const pg = bot('13', 'Update pg to 8.13.1')

const lodash = bot('14', 'Update lodash to 4.17.22')

// The agent would batch a major; Sweep never does that silently.
const major = { number: '12', decision: 'batch', reason: 'Changelog lists no breaking change we use', major: true }

const assessed = {
  updates: [
    { number: '11', decision: 'batch', reason: 'Patch, no breaking notes', major: false },
    major,
    { number: '13', decision: 'hold', reason: 'Postgres 17 driver regression is still open', major: false },
    { number: '14', decision: 'batch', reason: 'Patch', major: false }
  ]
}

const failing: VerifyResult = {
  revision: 'b1',
  tree: 't1',
  passed: false,
  checks: [{ name: 'test', command: 'bun test', status: 'failed', preExisting: false, durationMs: 9, evidenceId: 'e1' }]
}

const passing: VerifyResult = { ...failing, passed: true, checks: [] }

const merged = { status: 'merged', reason: 'Merged', fixRounds: 0, replies: 0 }

/** Lists the bots' open ChangeRequests in turn, and records each one closed. */
const host = (
  listings: readonly (readonly Bot[])[] = [[zod, vite, pg, lodash]],
  own: readonly { readonly id: string; readonly number: string; readonly url: string; readonly body?: string }[] = [],
  /** Heads the bots pushed after Sweep read them. */
  pushed: Readonly<Record<string, string>> = {}
) => {
  const closed: { readonly number: string; readonly head: string; readonly note: string }[] = []
  const bodies: string[] = []
  let read = 0

  return {
    closed,
    bodies,
    activities: {
      changeRequest: {
        run: (request: { readonly title: string; readonly body: string }) =>
          Effect.sync(() => {
            bodies.push(request.body)

            return { id: 'cr-9', number: '9', url: 'https://code.example/acme/app/pull/9' }
          })
      },
      changeRequestRead: {
        pipeline: () => Effect.succeed({ head: 'b7', status: 'success' as const, source: 'forge' as const, jobs: [] }),
        opened: () => Effect.sync(() => ({ changeRequests: listings[Math.min(read++, listings.length - 1)] ?? [] })),
        own: () =>
          Effect.succeed({
            changeRequests: own.map(request => ({
              body: '',
              ...request,
              title: 'Update 2 dependencies',
              sourceBranch: 'kitman/sweep'
            }))
          })
      },
      mergeChangeRequest: {
        close: (request: { readonly number: string; readonly head: string; readonly note: string }) =>
          Effect.sync(() => {
            const head = pushed[request.number]

            if (head !== undefined && head !== request.head) return { closed: false, head }
            closed.push(request)

            return { closed: true }
          })
      }
    }
  }
}

const value = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`Sweep failed: ${String(result.cause)}`)

  return result.value
}

describe('sweep', () => {
  it('classifies each bot ChangeRequest with a reason, lands the batch, and closes what it superseded', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { closed, bodies, activities } = host()

        const run = yield* testLoop(sweep, {
          input: {},
          outputs: {
            assess: assessed,
            batch: { applied: ['11', '14'], dropped: [], summary: 'zod and lodash patches' }
          },
          verifications: { verify: passing },
          children: { land: merged },
          activities
        })

        const output = value(run.result)

        expect(output).toMatchObject({ status: 'landed', changeRequest: { id: 'cr-9' } })
        expect(bodies[0]).toContain(
          'Supersedes:\n\n- !11 Update zod to 3.24.1 (https://code.example/acme/app/pull/11) at h11'
        )
        expect(bodies[0]).toContain('- !14 Update lodash to 4.17.22 (https://code.example/acme/app/pull/14) at h14')
        expect(output.landed.map(update => update.number)).toEqual(['11', '14'])
        expect(output.left).toEqual([
          expect.objectContaining({ number: '12', reason: expect.stringContaining('A major version bump goes alone') }),
          expect.objectContaining({ number: '13', reason: 'Postgres 17 driver regression is still open' })
        ])
        expect(closed).toEqual([
          {
            number: '11',
            head: 'h11',
            note: expect.stringContaining('Landed in https://code.example/acme/app/pull/9')
          },
          { number: '14', head: 'h14', note: expect.stringContaining('Landed in') }
        ])
        expect(run.childLaunches).toMatchObject([{ step: 'land', loop: 'shepherd', input: { merge: true } }])
        expect(sweep.version).toBe('1.2.0')
        expect(sweep.schedule).toBeDefined()
      })
    ))

  it('marks tests the batch made verify skip, and leaves the merge to a person', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { bodies, activities } = host()

        const skipping: VerifyResult = {
          ...passing,
          checks: [
            {
              name: 'test',
              command: 'bun test',
              status: 'passed',
              preExisting: false,
              durationMs: 9,
              evidenceId: 'e1',
              skippedSinceBaseline: ['db.test.ts > migrates']
            }
          ]
        }

        const run = yield* testLoop(sweep, {
          input: {},
          outputs: {
            assess: assessed,
            batch: { applied: ['11', '14'], dropped: [], summary: 'zod and lodash patches' }
          },
          verifications: { verify: skipping },
          children: { land: merged },
          activities
        })

        expect(bodies[0]).toContain('- test: `db.test.ts > migrates` was skipped, and ran on the base branch')
        expect(run.childLaunches).toMatchObject([
          {
            step: 'land',
            loop: 'shepherd',
            input: { merge: false, notRun: [expect.stringContaining('db.test.ts > migrates')] }
          }
        ])
      })
    ))

  it('never batches a major version bump, even when it is the only update', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(sweep, {
          input: {},
          outputs: { assess: { updates: [major] } },
          activities: host([[vite]]).activities
        })

        expect(value(run.result)).toMatchObject({
          status: 'reported',
          landed: [],
          left: [expect.objectContaining({ number: '12' })]
        })
        expect(run.agentLaunches.map(launch => launch.step)).toEqual(['assess'])
      })
    ))

  it('drops an update that breaks the batch and cannot be fixed, with the reason, and lands the rest', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { closed, activities } = host()

        const run = yield* testLoop(sweep, {
          input: {},
          outputs: {
            assess: assessed,
            batch: { applied: ['11', '14'], dropped: [], summary: 'Two patches' },
            'fix:1': {
              applied: ['11'],
              dropped: [{ number: '14', reason: 'lodash 4.17.22 changes merge() semantics our config relies on' }],
              summary: 'Dropped lodash'
            }
          },
          verifications: { verify: failing, 'verify:1': passing },
          children: { land: merged },
          activities
        })

        const output = value(run.result)

        expect(output.landed.map(update => update.number)).toEqual(['11'])
        expect(output.left).toContainEqual(
          expect.objectContaining({ number: '14', reason: expect.stringContaining('merge() semantics') })
        )
        expect(closed.map(request => request.number)).toEqual(['11'])
        expect(run.agentLaunches.find(launch => launch.step === 'fix:1')?.prompt).toContain('bun test')
      })
    ))

  it('opens nothing when the batch still fails after its fix rounds', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(sweep, {
          input: { maxFixRounds: 1 },
          outputs: {
            assess: assessed,
            batch: { applied: ['11', '14'], dropped: [], summary: 'Two patches' },
            'fix:1': { applied: ['11', '14'], dropped: [], summary: 'Tried' }
          },
          verifications: { verify: failing, 'verify:1': failing },
          activities: host().activities
        })

        expect(value(run.result)).toMatchObject({
          status: 'reported',
          summary: 'The batch still fails test after 1 rounds of fixing.'
        })
        expect(run.steps.map(step => step.name)).not.toContain('change-request')
      })
    ))

  it('builds from the heads as they are just before, leaving out one the bot closed meanwhile', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const rebased = { ...zod, head: 'h11-rebased' }

        const run = yield* testLoop(sweep, {
          input: {},
          outputs: { assess: assessed, batch: { applied: ['11'], dropped: [], summary: 'zod' } },
          verifications: { verify: passing },
          children: { land: merged },
          activities: host([
            [zod, vite, pg, lodash],
            [rebased, vite, pg]
          ]).activities
        })

        expect(run.agentLaunches.find(launch => launch.step === 'batch')?.prompt).toContain('h11-rebased')
        expect(value(run.result).left).toContainEqual(
          expect.objectContaining({ number: '14', reason: 'It was closed or merged while Sweep ran' })
        )
      })
    ))

  it('closes nothing when the batch is not merged', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { closed, activities } = host()

        const run = yield* testLoop(sweep, {
          input: {},
          outputs: { assess: assessed, batch: { applied: ['11', '14'], dropped: [], summary: 'Two patches' } },
          verifications: { verify: passing },
          children: { land: { ...merged, status: 'needs_you', reason: 'Waiting for an approval' } },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'opened' })
        expect(closed).toEqual([])
      })
    ))

  it('lands the batch an earlier Sweep left open instead of batching again, and closes what it supersedes at the head it batched', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const body = [
          'zod and lodash patches',
          'Supersedes:',
          '- !11 Update zod to 3.24.1 (https://code.example/acme/app/pull/11) at h11',
          '- !14 Update lodash to 4.17.22 (https://code.example/acme/app/pull/14) at h14',
          'Left for a person:',
          '- !12 Update vite to 6.0.0: A major version bump goes alone.'
        ].join('\n\n')

        // Renovate pushed lodash again while the batch waited for review.
        const { bodies, closed, activities } = host(
          undefined,
          [{ id: 'cr-7', number: '7', url: 'https://code.example/acme/app/pull/7', body }],
          { '14': 'h14b' }
        )

        const run = yield* testLoop(sweep, {
          input: {},
          verifications: { 'earlier-verify': passing },
          children: { land: merged },
          activities
        })

        const output = value(run.result)

        expect(output).toMatchObject({ status: 'landed', changeRequest: { id: 'cr-7' } })
        expect(output.landed.map(update => update.number)).toEqual(['11'])
        expect(output.left).toEqual([
          expect.objectContaining({
            number: '14',
            reason: expect.stringContaining('pushed h14b after Sweep batched h14')
          })
        ])
        expect(run.childLaunches).toMatchObject([{ step: 'land', input: { changeRequestId: 'cr-7', merge: true } }])
        expect(run.agentLaunches).toEqual([])
        expect(bodies).toEqual([])
        expect(closed).toEqual([
          { number: '11', head: 'h11', note: expect.stringContaining('Landed in https://code.example/acme/app/pull/7') }
        ])
      })
    ))

  it('leaves an earlier batch to the Run that works its branch, rather than failing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const body = [
          'zod patch',
          'Supersedes:',
          '- !11 Update zod to 3.24.1 (https://code.example/acme/app/pull/11) at h11'
        ].join('\n\n')

        const { closed, activities } = host(undefined, [
          { id: 'cr-7', number: '7', url: 'https://code.example/acme/app/pull/7', body }
        ])

        const run = yield* testLoop(sweep, {
          input: {},
          verifications: { 'earlier-verify': passing },
          refusedChildren: {
            land: {
              code: 'task_branch_busy',
              reason: 'Run r-1 is still working on the branch renovate-batch; wait for it, or stop it first'
            }
          },
          activities
        })

        expect(value(run.result)).toMatchObject({
          status: 'opened',
          summary: expect.stringContaining('Run r-1 is still working on the branch renovate-batch'),
          landed: [],
          changeRequest: { id: 'cr-7' }
        })
        expect(run.agentLaunches).toEqual([])
        expect(closed).toEqual([])
      })
    ))

  it('leaves the merge of an earlier batch to a person when verify skips tests at its head', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host(undefined, [
          { id: 'cr-7', number: '7', url: 'https://code.example/acme/app/pull/7' }
        ])

        const skipping: VerifyResult = {
          ...passing,
          revision: 'b7',
          checks: [
            {
              name: 'test',
              command: 'bun test',
              status: 'passed',
              preExisting: false,
              durationMs: 9,
              evidenceId: 'e1',
              newNotRun: ['docker.test.ts > starts']
            }
          ]
        }

        const run = yield* testLoop(sweep, {
          input: {},
          verifications: { 'earlier-verify': skipping },
          children: { land: merged },
          activities
        })

        expect(run.verifyLaunches).toEqual([{ step: 'earlier-verify', revision: 'b7' }])
        expect(run.childLaunches).toMatchObject([
          {
            step: 'land',
            input: {
              changeRequestId: 'cr-7',
              merge: false,
              notRun: [expect.stringContaining('docker.test.ts > starts')]
            }
          }
        ])
      })
    ))

  it('leaves the merge of an earlier batch to a person when Kitman cannot verify its head', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host(undefined, [
          { id: 'cr-7', number: '7', url: 'https://code.example/acme/app/pull/7' }
        ])

        const run = yield* testLoop(sweep, {
          input: {},
          verifications: { 'earlier-verify': scriptedFailure('The runner is offline') },
          children: { land: merged },
          activities
        })

        expect(run.childLaunches).toMatchObject([
          { step: 'land', input: { merge: false, notRun: [expect.stringContaining('The runner is offline')] } }
        ])
      })
    ))

  it('lands an earlier batch unattended when the repository has only pipeline checks for verify to run', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host(undefined, [
          { id: 'cr-7', number: '7', url: 'https://code.example/acme/app/pull/7' }
        ])

        const run = yield* testLoop(sweep, {
          input: {},
          verifications: {
            'earlier-verify': scriptedFailure(
              "The repository's approved verifications are all pipeline checks, which a verify that names no checks leaves out; name them, or approve other checks with kitman verify add"
            )
          },
          children: { land: merged },
          activities
        })

        expect(run.childLaunches).toMatchObject([{ step: 'land', input: { changeRequestId: 'cr-7', merge: true } }])
        expect(run.childLaunches[0]?.input).not.toHaveProperty('notRun')
      })
    ))

  it('ends at once when the bots have nothing open', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(sweep, { input: {}, activities: host([[]]).activities })

        expect(value(run.result)).toEqual({
          status: 'nothing_to_sweep',
          summary: 'The bots have nothing open.',
          landed: [],
          left: []
        })
        expect(run.agentLaunches).toEqual([])
      })
    ))
})
