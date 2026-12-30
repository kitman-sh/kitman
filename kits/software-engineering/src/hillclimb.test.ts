import { describe, expect, it } from 'bun:test'
import { defineLoop, testLoop, type ChangeRequestResult, type VerifyResult } from '@kitman-sh/sdk/loop'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import { TestClock } from 'effect/testing'
import hillclimb from './hillclimb'
import { Fixed, fixed as fixedStep, Halted, rallied, Settled } from './rallied'

const discovery = {
  stack: 'Bun and Postgres',
  journeys: [{ name: 'Search', objective: 'Results in under 200ms' }],
  telemetry: [{ source: 'Grafana', status: 'unavailable', why: 'No token on the Runner' }],
  opportunities: [
    { title: 'Index the search column', detail: 'A sequential scan per query', evidence: 'hypothesis' },
    { title: 'Cache the CDN', detail: 'Lives in the infra repository', evidence: 'telemetry', external: true }
  ]
}

const harness = {
  summary: 'Runs the search journey against a seeded local database',
  plan: {
    command: 'bun bench/search.ts',
    metrics: [
      { name: 'wall_ms', direction: 'lower', role: 'primary' },
      { name: 'queries', direction: 'lower', role: 'guardrail', lowVariance: true }
    ]
  }
}

const verified = (revision: string, passed = true): VerifyResult => ({
  revision,
  tree: `tree-${revision}`,
  passed,
  checks: []
})

const samples = (wall: number, queries = 10) => Array.from({ length: 5 }, () => ({ wall_ms: wall, queries }))

/** Base against itself: a steady floor. */
const calibrate = { base: samples(100), head: samples(100), baseAgain: samples(100) }

const faster = { base: samples(100), head: samples(70) }

const same = { base: samples(100), head: samples(100) }

const changed = (summary: string) => ({ status: 'changed', summary })

const reviewed = {
  summary: 'Behaviour holds.',
  findings: [],
  dropped: [],
  followUps: [],
  verdicts: [],
  blocking: false,
  artifactId: 'review'
}

const host = () => {
  const opened: { readonly title: string; readonly body: string }[] = []
  const result: ChangeRequestResult = { id: 'cr-1', number: '1', url: 'https://code.example/pull/1' }

  return {
    opened,
    activities: {
      changeRequest: {
        run: (request: (typeof opened)[number]) => Effect.sync(() => void opened.push(request)).pipe(Effect.as(result))
      }
    }
  }
}

const climb = {
  'discovered/discover': discovery,
  'harnessed/sync': { status: 'up_to_date' },
  'harnessed/harness': harness
}

const value = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`Hillclimb failed: ${String(result.cause)}`)

  return result.value
}

/** Advances `TestClock` hour by hour until `effect` finishes so `unanswered` rules apply. */
const timed = <A, E>(effect: Effect.Effect<A, E>, hours = 5) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(effect)

    for (let hour = 0; hour < hours && running.pollUnsafe() === undefined; hour++) {
      yield* Effect.provideService(Effect.sleep(1), Clock.Clock, Clock.Clock.defaultValue())
      yield* TestClock.adjust('1 hour')
    }

    const done = running.pollUnsafe()

    if (done !== undefined) return yield* done

    return yield* Fiber.interrupt(running).pipe(
      Effect.andThen(Effect.die(new Error(`Hillclimb test did not settle within ${hours} hours`)))
    )
  }).pipe(Effect.provide(TestClock.layer()))

const runHillclimb = <In, Out, E>(
  loop: Parameters<typeof testLoop<In, Out, E>>[0],
  script: Parameters<typeof testLoop<In, Out, E>>[1]
) => timed(testLoop(loop, script))

describe('hillclimb', () => {
  it('starts nothing for its Task until the base has what another plan delivered of its blocker', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const blocker = { key: 'KIT-7', integration: 'kitman/OTHER-1/integration' }

        const read = (state: 'landed' | 'missing') => ({
          status: 'read',
          repoBindingId: 'repo-a',
          base: { branch: 'main', revision: 'main-1' },
          blockers: [{ ...blocker, state }],
          readAt: '2026-12-28T10:00:00.000Z'
        })

        const run = yield* runHillclimb(hillclimb, {
          context: { continuing: undefined },
          input: { cycles: 1, taskId: 'task-1' },
          outputs: { ...climb, 'climbed/change': changed('Index the search column') },
          verifications: { 'harnessed/verify': verified('r0'), 'climbed/verify': verified('r1') },
          measurements: { 'harnessed/calibrate': calibrate, 'climbed/measure': same },
          hostSteps: {
            'blockersAwaited/baseLooked/read': read('missing'),
            'blockersAwaited/baseLooked#2/read': read('landed')
          }
        })

        const names = run.steps.map(step => step.name)

        expect(run.waits).toHaveLength(1)
        expect(names.indexOf('blockersAwaited/baseLooked#2/held')).toBe(names.indexOf('discovered/discover') - 1)
      })
    ))

  it('commits a harness, calibrates, keeps a gain, and opens a ChangeRequest whose numbers come from Measure', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* runHillclimb(hillclimb, {
          input: { cycles: 1 },
          outputs: {
            ...climb,
            'climbed/change': changed('Index the search column'),
            'measured/sync': { status: 'up_to_date' }
          },
          verifications: {
            'harnessed/verify': verified('r0'),
            'climbed/verify': verified('r1'),
            'measured/verify': verified('r1')
          },
          measurements: { 'harnessed/calibrate': calibrate, 'climbed/measure': faster, 'measured/measure': faster },
          children: { 'rallied/reviewed/review': reviewed },
          activities
        })

        expect(value(run.result)).toMatchObject({
          status: 'improved',
          kept: [{ summary: 'Index the search column', verdict: 'gain' }],
          changeRequest: { id: 'cr-1' },
          external: ['Cache the CDN'],
          unsettled: []
        })
        expect(run.steps.map(step => step.name).slice(0, 5)).toEqual([
          'discovered/discover',
          'harnessed/sync',
          'harnessed/harness',
          'harnessed/verify',
          'harnessed/calibrate'
        ])
        expect(opened[0]?.body).toContain('| wall_ms | primary | 100 | 70 | 30.0% | 0.0% |')
        expect(opened[0]?.body).toContain('wall_ms improved 30.0%')
        expect(run.childLaunches).toMatchObject([
          { step: 'rallied/reviewed/review', loop: 'review', input: { base: 'r0', head: 'r1', outcome: 'performance' } }
        ])
      })
    ))

  it('fixes what the review blocks on, proves the gain again on the fixed tree, and has it reviewed again', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const finding = {
          id: 'src/search.ts:12',
          severity: 'major',
          file: 'src/search.ts',
          line: 12,
          detail: 'The index skips soft-deleted rows the query still returns',
          seats: ['correctness']
        }

        const minor = { ...finding, id: 'src/search.ts:20', severity: 'minor', line: 20, detail: 'Name the index' }
        const scope = { met: false, unmet: ['Criterion B is not done'] }
        const apart = { ...finding, id: 'src/saml.ts:3', detail: 'Ignores the audience', item: 'SAML' }

        const climbed = (fixMeasured: typeof faster) =>
          runHillclimb(hillclimb, {
            input: { cycles: 1 },
            outputs: {
              ...climb,
              'climbed/change': changed('Index the search column'),
              'measured/sync': { status: 'up_to_date' },
              'rallied/fixed/fix': { summary: 'Index soft-deleted rows too' }
            },
            verifications: {
              'harnessed/verify': verified('r0'),
              'climbed/verify': verified('r1'),
              'measured/verify': verified('r1'),
              'rallied/afterFix/measured/verify': verified('r2')
            },
            measurements: {
              'harnessed/calibrate': calibrate,
              'climbed/measure': faster,
              'measured/measure': faster,
              'rallied/afterFix/measured/measure': fixMeasured
            },
            children: {
              'rallied/reviewed/review': {
                ...reviewed,
                findings: [finding, minor],
                blocking: true,
                scope,
                outOfScopeFindings: [apart]
              },
              'rallied/reviewed#2/review': {
                ...reviewed,
                outOfScopeFindings: [apart],
                scope: { met: true, unmet: [], outOfScope: [{ part: 'Users can sign in', item: 'SAML' }] }
              }
            },
            activities
          })

        const fixed = yield* climbed(faster)

        expect(value(fixed.result)).toMatchObject({ status: 'improved' })
        expect(fixed.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.prompt).toContain(
          finding.detail
        )
        expect(fixed.childLaunches).toMatchObject([
          { step: 'rallied/reviewed/review', input: { head: 'r1' } },
          {
            step: 'rallied/reviewed#2/review',
            input: {
              head: 'r2',
              earlier: [{ id: finding.id }, { id: minor.id }],
              reviewed: 'r1',
              outOfScopeFindings: [apart],
              scope
            }
          }
        ])
        expect(opened[0]?.body).not.toContain('## Unsettled')
        expect(opened[0]?.body).toContain(
          '## Out of scope\n\n- src/saml.ts:3 (major): Ignores the audience (Out of scope: SAML)\n- Users can sign in (Out of scope: SAML)'
        )

        const slower = yield* climbed(same)

        expect(value(slower.result)).toMatchObject({ status: 'gain_gone' })
        expect(opened).toHaveLength(1)
      })
    ))

  it('reverts an unkept cycle to its start alone, and ends the climb after two in a row', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runHillclimb(hillclimb, {
          input: {},
          outputs: {
            ...climb,
            'climbed/change': changed('Index the search column'),
            'climbed#2/change': changed('Batch the lookups'),
            'climbed#3/change': changed('Cache the parser'),
            'climbed#4/change': changed('Inline the hot loop'),
            'climbed#2/revert': { reverted: true },
            'climbed#3/revert': { reverted: true },
            'measured/sync': { status: 'up_to_date' }
          },
          verifications: {
            'harnessed/verify': verified('r0'),
            'climbed/verify': verified('r1'),
            'climbed#2/verify': verified('r2'),
            'climbed#3/verify': verified('r3', false)
          },
          measurements: {
            'harnessed/calibrate': calibrate,
            'climbed/measure': faster,
            'climbed#2/measure': same,
            'measured/measure': faster
          },
          children: { 'rallied/reviewed/review': reviewed }
        })

        expect(value(run.result)).toMatchObject({ status: 'improved', cycles: 3 })
        expect(run.steps.map(step => step.name)).not.toContain('climbed#4/change')
        expect(run.steps.map(step => step.name)).not.toContain('climbed#3/measure')

        const revert = (step: string) => run.agentLaunches.find(launch => launch.step === step)?.prompt ?? ''

        // Each revert goes back to the last kept cycle's head, and no further.
        expect(revert('climbed#2/revert')).toContain('git revert --no-edit r1..HEAD')
        expect(revert('climbed#3/revert')).toContain('git revert --no-edit r1..HEAD')
        expect(revert('climbed#2/revert')).toContain('Touch no commit at or before r1')
        expect(run.steps.filter(step => step.kind === 'measure').map(step => step.name)).toEqual([
          'harnessed/calibrate',
          'climbed/measure',
          'climbed#2/measure',
          'measured/measure'
        ])
      })
    ))

  it.each(['exhausted', 'unsafe'] as const)('ends the climb with no change when the agent answers %s', status =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* runHillclimb(hillclimb, {
          input: {},
          outputs: { ...climb, 'climbed/change': { status, summary: 'The query is already indexed' } },
          verifications: { 'harnessed/verify': verified('r0') },
          measurements: { 'harnessed/calibrate': calibrate },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'no_gain', cycles: 0, kept: [] })
        expect(run.steps.map(step => step.name)).not.toContain('climbed/verify')
        expect(opened).toEqual([])
      })
    )
  )

  it('ends with a findings report and no ChangeRequest when nothing proves faster', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()
        const stored: { readonly kind: string; readonly text?: string }[] = []

        const run = yield* runHillclimb(hillclimb, {
          input: {},
          outputs: {
            ...climb,
            'climbed/change': changed('Index the search column'),
            'climbed#2/change': changed('Batch the lookups'),
            'climbed/revert': { reverted: true },
            'climbed#2/revert': { reverted: true }
          },
          verifications: {
            'harnessed/verify': verified('r0'),
            'climbed/verify': verified('r1'),
            'climbed#2/verify': verified('r2')
          },
          measurements: { 'harnessed/calibrate': calibrate, 'climbed/measure': same, 'climbed#2/measure': same },
          activities: {
            ...activities,
            artifact: {
              run: request => Effect.sync(() => void stored.push(request)).pipe(Effect.as({ artifactId: 'report-1' }))
            }
          }
        })

        expect(value(run.result)).toMatchObject({ status: 'no_gain', reportArtifactId: 'report-1' })
        expect(opened).toEqual([])
        expect(stored[0]?.text).toContain('Cycle 1, reverted: Index the search column')
        expect(stored[0]?.text).toContain('- Grafana: unavailable, No token on the Runner')
      })
    ))

  it('tells a ChangeRequest the base moved, and leaves that out of what it reports open', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* runHillclimb(hillclimb, {
          input: { cycles: 1 },
          outputs: {
            ...climb,
            'climbed/change': changed('Index the search column'),
            'measured/sync': { status: 'merged', settled: [] }
          },
          verifications: {
            'harnessed/verify': verified('r0'),
            'climbed/verify': verified('r1'),
            'measured/verify': verified('r2')
          },
          measurements: { 'harnessed/calibrate': calibrate, 'climbed/measure': faster, 'measured/measure': faster },
          children: { 'rallied/reviewed/review': reviewed },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'improved', unsettled: [] })
        expect(opened[0]?.body).toContain('The base moved during the climb')
      })
    ))

  it('reports the parts of its Task the review found not done', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const run = yield* runHillclimb(hillclimb, {
          input: { cycles: 1 },
          outputs: {
            ...climb,
            'climbed/change': changed('Index the search column'),
            'measured/sync': { status: 'up_to_date' }
          },
          verifications: {
            'harnessed/verify': verified('r0'),
            'climbed/verify': verified('r1'),
            'measured/verify': verified('r1')
          },
          measurements: { 'harnessed/calibrate': calibrate, 'climbed/measure': faster, 'measured/measure': faster },
          children: {
            'rallied/reviewed/review': { ...reviewed, scope: { met: false, unmet: ['Criterion B is not done'] } }
          },
          activities
        })

        expect(value(run.result)).toMatchObject({
          status: 'improved',
          unsettled: ['scope: Criterion B is not done: The reviewer found this part of the Task not done.']
        })
      })
    ))

  it('tells its review and its ChangeRequest which tests verify never ran on the final tree, and reports them open', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const skipping: VerifyResult = {
          ...verified('r1'),
          checks: [
            {
              name: 'test',
              command: 'bun run test',
              status: 'passed',
              preExisting: false,
              durationMs: 1,
              evidenceId: 'e-1',
              newNotRun: ['bench.test.ts > keeps the order']
            }
          ]
        }

        const run = yield* runHillclimb(hillclimb, {
          input: { cycles: 1 },
          outputs: {
            ...climb,
            'climbed/change': changed('Index the search column'),
            'measured/sync': { status: 'up_to_date' }
          },
          verifications: {
            'harnessed/verify': verified('r0'),
            'climbed/verify': verified('r1'),
            'measured/verify': skipping
          },
          measurements: { 'harnessed/calibrate': calibrate, 'climbed/measure': faster, 'measured/measure': faster },
          children: { 'rallied/reviewed/review': reviewed },
          activities
        })

        const notRun =
          'test skipped 1 new test on the tree tree-r1, so verify never ran them: bench.test.ts > keeps the order'

        expect(run.childLaunches.find(launch => launch.step === 'rallied/reviewed/review')?.input).toMatchObject({
          notRun: [notRun]
        })
        expect(value(run.result)).toMatchObject({ status: 'improved', unsettled: [notRun] })
        expect(opened[0]?.body).toContain('**Not verified.**')
        expect(opened[0]?.body).toContain('- test: `bench.test.ts > keeps the order` is new and was skipped')
      })
    ))

  it('opens no ChangeRequest when the final measurement against the base no longer holds the gain', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* runHillclimb(hillclimb, {
          input: { cycles: 1 },
          outputs: {
            ...climb,
            'climbed/change': changed('Index the search column'),
            'measured/sync': { status: 'merged', settled: [] }
          },
          verifications: {
            'harnessed/verify': verified('r0'),
            'climbed/verify': verified('r1'),
            'measured/verify': verified('r2')
          },
          measurements: { 'harnessed/calibrate': calibrate, 'climbed/measure': faster, 'measured/measure': same },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'gain_gone' })
        expect(run.steps.find(step => step.name === 'measured/measure')).toBeDefined()
        expect(opened).toEqual([])
      })
    ))

  it('opens no ChangeRequest when the final tree fails its checks, however much faster it is', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* runHillclimb(hillclimb, {
          input: { cycles: 1 },
          outputs: {
            ...climb,
            'climbed/change': changed('Index the search column'),
            'measured/sync': { status: 'merged', settled: [] }
          },
          verifications: {
            'harnessed/verify': verified('r0'),
            'climbed/verify': verified('r1'),
            'measured/verify': {
              ...verified('r2', false),
              checks: [
                {
                  name: 'test',
                  command: 'bun test',
                  status: 'failed',
                  preExisting: false,
                  durationMs: 9,
                  evidenceId: 'e1'
                }
              ]
            }
          },
          measurements: { 'harnessed/calibrate': calibrate, 'climbed/measure': faster, 'measured/measure': faster },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'checks_failed', reason: 'The final tree fails test' })
        expect(run.steps.find(step => step.name === 'measured/measure')).toBeUndefined()
        expect(opened).toEqual([])
      })
    ))

  it('judges on the low-variance counter when the primary metric is too noisy', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const noisy = {
          base: [
            { wall_ms: 60, queries: 10 },
            { wall_ms: 140, queries: 10 },
            { wall_ms: 100, queries: 10 }
          ],
          head: samples(100),
          baseAgain: samples(100)
        }

        const run = yield* runHillclimb(hillclimb, {
          input: { cycles: 1 },
          outputs: {
            ...climb,
            'climbed/change': changed('Batch the lookups'),
            'measured/sync': { status: 'up_to_date' }
          },
          verifications: { 'harnessed/verify': verified('r0'), 'climbed/verify': verified('r1') },
          measurements: {
            'harnessed/calibrate': noisy,
            'climbed/measure': { base: samples(100, 10), head: samples(100, 6) },
            'measured/measure': { base: samples(100, 10), head: samples(100, 6) }
          },
          children: { 'rallied/reviewed/review': reviewed }
        })

        expect(value(run.result)).toMatchObject({ status: 'improved', reason: expect.stringContaining('queries') })
      })
    ))

  it('stops with the finding when the primary metric is too noisy and there is no steadier one', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runHillclimb(hillclimb, {
          input: {},
          outputs: {
            ...climb,
            'harnessed/harness': {
              ...harness,
              plan: { ...harness.plan, metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }] }
            }
          },
          verifications: { 'harnessed/verify': verified('r0') },
          measurements: {
            'harnessed/calibrate': {
              base: [{ wall_ms: 60 }, { wall_ms: 140 }, { wall_ms: 100 }],
              head: samples(100),
              baseAgain: samples(100)
            }
          }
        })

        expect(value(run.result)).toMatchObject({ status: 'too_noisy' })
        expect(run.steps.map(step => step.name)).not.toContain('climbed/change')
      })
    ))

  it('offers the improvements only another repository can make as Tasks, and files nothing unasked', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const filed: string[] = []

        const script = (answer?: string) => ({
          input: {},
          outputs: { ...climb, 'climbed/change': { status: 'exhausted', summary: 'Nothing left' } },
          verifications: { 'harnessed/verify': verified('r0') },
          measurements: { 'harnessed/calibrate': calibrate },
          ...(answer === undefined ? undefined : { answers: { 'external/file': answer } }),
          activities: {
            createTasks: {
              run: (request: { readonly tickets: readonly { readonly title: string }[] }) =>
                Effect.sync(() => {
                  filed.push(...request.tickets.map(ticket => ticket.title))

                  return { tasks: [] }
                })
            }
          }
        })

        yield* runHillclimb(hillclimb, script())
        expect(filed).toEqual([])

        const declined = yield* runHillclimb(hillclimb, script('leave_them'))
        expect(declined.questions[0]?.decision?.blocks).toHaveLength(1)
        expect(filed).toEqual([])

        const taken = yield* runHillclimb(hillclimb, script('file_as_tasks'))
        expect(taken.questions[0]?.decision?.options?.map(option => option.id)).toEqual(['file_as_tasks', 'leave_them'])
        expect(filed).toEqual(['Cache the CDN'])
      })
    ))

  it('shows each cycle as a visit of climbed, with whether its change was kept', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runHillclimb(hillclimb, {
          input: {},
          outputs: {
            ...climb,
            'climbed/change': changed('Index the search column'),
            'climbed#2/change': changed('Batch the lookups'),
            'climbed#2/revert': { reverted: true },
            'climbed#3/change': { status: 'exhausted', summary: 'Nothing left' },
            'measured/sync': { status: 'up_to_date' }
          },
          verifications: {
            'harnessed/verify': verified('r0'),
            'climbed/verify': verified('r1'),
            'climbed#2/verify': verified('r2'),
            'measured/verify': verified('r1')
          },
          measurements: {
            'harnessed/calibrate': calibrate,
            'climbed/measure': faster,
            'climbed#2/measure': same,
            'measured/measure': faster
          },
          children: { 'rallied/reviewed/review': reviewed },
          activities: host().activities
        })

        expect(value(run.result)).toMatchObject({ status: 'improved', cycles: 2 })
        expect(run.visits.map(({ name, outcome }) => [name, outcome])).toEqual([
          ['discovered', 'Discovered'],
          ['harnessed', 'Calibrated'],
          ['climbed', 'Kept'],
          ['climbed#2', 'Reverted'],
          ['climbed#3', 'Exhausted'],
          ['external', 'Unfiled'],
          ['measured', 'Improved'],
          ['rallied/reviewed', 'Reviewed'],
          ['rallied', 'Settled'],
          ['opened', 'Opened']
        ])
      })
    ))

  const blocking = (line: number) => ({
    ...reviewed,
    findings: [
      {
        id: `src/search.ts:${line}`,
        severity: 'major',
        file: 'src/search.ts',
        line,
        detail: 'Broken',
        seats: ['correctness']
      }
    ],
    blocking: true
  })

  const fixed = { summary: 'Fixed' }

  const upToDate = { status: 'up_to_date' }

  it('has the fixer keep the gain, measures after each fix, and stops after two fixes with what still blocks', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const script = {
          input: { cycles: 1 },
          outputs: {
            ...climb,
            'climbed/change': changed('Index the search column'),
            'measured/sync': upToDate,
            'rallied/fixed/fix': fixed,
            'rallied/fixed#2/fix': fixed
          },
          verifications: {
            'harnessed/verify': verified('r0'),
            'climbed/verify': verified('r1'),
            'measured/verify': verified('r1'),
            'rallied/afterFix/measured/verify': verified('r2'),
            'rallied/afterFix#2/measured/verify': verified('r3')
          },
          measurements: {
            'harnessed/calibrate': calibrate,
            'climbed/measure': faster,
            'measured/measure': faster,
            'rallied/afterFix/measured/measure': faster,
            'rallied/afterFix#2/measured/measure': faster
          },
          children: {
            'rallied/reviewed/review': blocking(1),
            'rallied/reviewed#2/review': blocking(2),
            'rallied/reviewed#3/review': blocking(3)
          },
          activities
        }

        const run = yield* runHillclimb(hillclimb, script)

        expect(value(run.result)).toMatchObject({ status: 'improved', unsettled: ['src/search.ts:3: Broken'] })
        expect(run.steps.map(entry => entry.name).filter(name => name.startsWith('rallied/'))).toEqual([
          'rallied/reviewed/review',
          'rallied/fixed/fix',
          'rallied/afterFix/measured/verify',
          'rallied/afterFix/measured/measure',
          'rallied/reviewed#2/review',
          'rallied/fixed#2/fix',
          'rallied/afterFix#2/measured/verify',
          'rallied/afterFix#2/measured/measure',
          'rallied/reviewed#3/review'
        ])
        expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.prompt).toContain('keep the gain')
        expect(run.steps.map(entry => entry.name)).not.toContain('measured#2/verify')
        expect(opened[0]?.body).toContain('- src/search.ts:3: Broken')

        const replayed = yield* runHillclimb(hillclimb, { ...script, journal: run.journal })

        expect(value(replayed.result)).toEqual(value(run.result))
        expect(replayed.activities).toEqual([])
      })
    ))

  it.each([
    { on: 'fails the checks', passed: false, status: 'checks_failed', reason: "The review's fixes fail the checks" },
    { on: 'costs the gain', passed: true, status: 'gain_gone', reason: "The review's fixes cost the gain: wall_ms" }
  ])('ends $status before another review when a fix $on', ({ passed, status, reason }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* runHillclimb(hillclimb, {
          input: { cycles: 1 },
          outputs: {
            ...climb,
            'climbed/change': changed('Index the search column'),
            'measured/sync': upToDate,
            'rallied/fixed/fix': fixed
          },
          verifications: {
            'harnessed/verify': verified('r0'),
            'climbed/verify': verified('r1'),
            'measured/verify': verified('r1'),
            'rallied/afterFix/measured/verify': verified('r2', passed)
          },
          measurements: { 'harnessed/calibrate': calibrate, 'climbed/measure': faster, 'measured/measure': faster },
          children: { 'rallied/reviewed/review': blocking(1) },
          activities
        })

        expect(value(run.result)).toMatchObject({ status, reason: expect.stringContaining(reason) })
        expect(run.childLaunches).toHaveLength(1)
        expect(opened).toEqual([])
      })
    )
  )

  const onceKept = {
    input: { cycles: 1 },
    outputs: {
      ...climb,
      'climbed/change': changed('Index the search column'),
      'measured/sync': upToDate,
      'rallied/fixed/fix': fixed,
      'rallied/fixed#2/fix': fixed
    },
    verifications: {
      'harnessed/verify': verified('r0'),
      'climbed/verify': verified('r1'),
      'measured/verify': verified('r1')
    },
    measurements: { 'harnessed/calibrate': calibrate, 'climbed/measure': faster, 'measured/measure': faster }
  }

  it('gives a finding that returns the second fix, told only what blocks and with no word of its own', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const minor = { ...blocking(9).findings[0], severity: 'minor', detail: 'A typo' }
        const withMinor = { ...blocking(1), findings: [...blocking(1).findings, minor] }

        const run = yield* runHillclimb(hillclimb, {
          ...onceKept,
          verifications: {
            ...onceKept.verifications,
            'rallied/afterFix/measured/verify': verified('r2'),
            'rallied/afterFix#2/measured/verify': verified('r3')
          },
          measurements: {
            ...onceKept.measurements,
            'rallied/afterFix/measured/measure': faster,
            'rallied/afterFix#2/measured/measure': faster
          },
          children: {
            'rallied/reviewed/review': withMinor,
            'rallied/reviewed#2/review': blocking(1),
            'rallied/reviewed#3/review': reviewed
          },
          activities: host().activities
        })

        expect(value(run.result)).toMatchObject({ status: 'improved', unsettled: [] })
        expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.prompt).toBe(
          [
            'The review of the climb found these. Fix each, keep behaviour exactly as it is and keep the gain, and commit. Kitman verifies and measures again; a fix that costs the gain ends the climb.',
            '- src/search.ts:1: Broken'
          ].join('\n\n')
        )
        expect(run.childLaunches[1]?.input).toMatchObject({
          earlier: [expect.objectContaining({ id: 'src/search.ts:1' }), expect.objectContaining({ id: minor.id })]
        })
        expect(run.childLaunches[1]?.input).not.toHaveProperty('rebuttals')
        expect(run.childLaunches[1]?.input).toHaveProperty('claims', Object(run.childLaunches[0]?.input).claims)
      })
    ))

  const skippingAt = (revision: string): VerifyResult => ({
    ...verified(revision),
    checks: [
      {
        name: 'test',
        command: 'bun run test',
        status: 'passed',
        preExisting: false,
        durationMs: 1,
        evidenceId: 'e-1',
        newNotRun: ['bench.test.ts > keeps the order']
      }
    ]
  })

  const settledAt = (head: VerifyResult) =>
    rallied.succeeded(
      new Settled({
        head,
        round: 2,
        settled: { open: [], withdrawn: [], standing: [] },
        review: 'rallied/reviewed#2/review',
        claims: [],
        conflicts: [],
        outOfScope: [],
        blockingCounts: [0, 0]
      })
    )

  it.each([
    { head: 'has a tree nothing measured', reviewedHead: verified('r2') },
    { head: 'fails a check the measured tree passed', reviewedHead: verified('r1', false) }
  ])('verifies and measures the reviewed head again when it $head, and ships that evidence', ({ reviewedHead }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()
        const { revision } = reviewedHead

        const run = yield* runHillclimb(hillclimb, {
          ...onceKept,
          verifications: { ...onceKept.verifications, 'measured#2/verify': skippingAt(revision) },
          measurements: { ...onceKept.measurements, 'measured#2/measure': faster },
          steps: { rallied: settledAt(reviewedHead) },
          activities
        })

        expect(value(run.result)).toMatchObject({
          status: 'improved',
          unsettled: [expect.stringContaining('bench.test.ts > keeps the order')]
        })
        expect(opened[0]?.body).toContain('**Not verified.**')
        expect(run.verifyLaunches.find(launch => launch.step === 'measured#2/verify')).toMatchObject({ revision })
      })
    )
  )

  it('ships the evidence the review read when nothing is measured again', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* runHillclimb(hillclimb, {
          ...onceKept,
          steps: { rallied: settledAt(skippingAt('r1')) },
          activities
        })

        expect(value(run.result)).toMatchObject({
          status: 'improved',
          unsettled: [expect.stringContaining('bench.test.ts > keeps the order')]
        })
        expect(opened[0]?.body).toContain('**Not verified.**')
        expect(run.steps.map(entry => entry.name)).not.toContain('measured#2/verify')
      })
    ))

  it('opens nothing when the reviewed head no longer proves the gain', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* runHillclimb(hillclimb, {
          ...onceKept,
          verifications: { ...onceKept.verifications, 'measured#2/verify': verified('r2') },
          measurements: { ...onceKept.measurements, 'measured#2/measure': same },
          steps: { rallied: settledAt(verified('r2')) },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'gain_gone' })
        expect(opened).toEqual([])
      })
    ))

  it.each(['gain_gone', 'checks_failed'] as const)(
    'ends %s when the rally halts for it, whatever rallied runs',
    reason =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runHillclimb(hillclimb, {
            ...onceKept,
            steps: { rallied: rallied.failed(new Halted({ reason, message: 'The fix did it' })) },
            activities: host().activities
          })

          expect(value(run.result)).toMatchObject({ status: reason, reason: 'The fix did it' })
        })
      )
  )

  it('fails on a halt it has no status for', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const halt = new Halted({ reason: 'other', message: 'Something else' })

        const run = yield* runHillclimb(hillclimb, {
          ...onceKept,
          steps: { rallied: rallied.failed(halt) },
          activities: host().activities
        })

        expect(Exit.isFailure(run.result) && Cause.squash(run.result.cause)).toEqual(halt)
      })
    ))

  it('reports a base it could not merge in, and opens with the rest', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* runHillclimb(hillclimb, {
          ...onceKept,
          outputs: {
            ...onceKept.outputs,
            'measured/sync': { status: 'conflict', files: ['src/search.ts'], reason: 'Both moved it', settled: [] }
          },
          children: { 'rallied/reviewed/review': reviewed },
          activities
        })

        expect(value(run.result)).toMatchObject({
          status: 'improved',
          unsettled: ['Merging the base in conflicts on src/search.ts']
        })
        expect(opened[0]?.body).toContain('- Merging the base in conflicts on src/search.ts')
        expect(run.steps.map(entry => entry.name)).not.toContain('rallied/reviewed/sync')
      })
    ))

  it('climbs on when the agent says it did not revert a change that proved no gain', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const run = yield* runHillclimb(hillclimb, {
          input: {},
          outputs: {
            ...climb,
            'climbed/change': changed('Batch the lookups'),
            'climbed/revert': { reverted: false },
            'climbed#2/change': changed('Cache the lookups'),
            'climbed#2/revert': { reverted: true }
          },
          verifications: {
            'harnessed/verify': verified('r0'),
            'climbed/verify': verified('r1'),
            'climbed#2/verify': verified('r2')
          },
          measurements: { 'harnessed/calibrate': calibrate, 'climbed/measure': same, 'climbed#2/measure': same },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'no_gain', cycles: 2, kept: [] })
        expect(run.visits.flatMap(({ step, outcome }) => (step === 'climbed' ? [outcome] : []))).toEqual([
          'RevertUnconfirmed',
          'Reverted'
        ])
      })
    ))

  it('measures each fix, and reviews none that costs the gain, when a Layer replaces the fix', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const fork = defineLoop({
          ...hillclimb,
          provide: fixedStep.layer(() => Effect.succeed(new Fixed({ claims: [], rebuttals: [] })))
        })

        const run = yield* runHillclimb(fork, {
          ...onceKept,
          verifications: {
            ...onceKept.verifications,
            'rallied/afterFix/measured/verify': verified('r2'),
            'rallied/afterFix#2/measured/verify': verified('r3')
          },
          measurements: {
            ...onceKept.measurements,
            'rallied/afterFix/measured/measure': faster,
            'rallied/afterFix#2/measured/measure': same
          },
          children: { 'rallied/reviewed/review': blocking(1), 'rallied/reviewed#2/review': blocking(2) },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'gain_gone' })
        expect(run.steps.map(entry => entry.name).filter(name => name.startsWith('rallied/'))).toEqual([
          'rallied/reviewed/review',
          'rallied/afterFix/measured/verify',
          'rallied/afterFix/measured/measure',
          'rallied/reviewed#2/review',
          'rallied/afterFix#2/measured/verify',
          'rallied/afterFix#2/measured/measure'
        ])
        expect(run.childLaunches[1]?.input).toMatchObject({ head: 'r2' })
        expect(opened).toEqual([])
      })
    ))
})
