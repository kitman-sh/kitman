import { describe, expect, it } from 'bun:test'
import { testLoop, type ChangeRequestResult, type VerifyResult } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import hillclimb from './hillclimb'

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

const climb = { discover: discovery, 'sync:start': { status: 'up_to_date' }, harness }

const value = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`Hillclimb failed: ${String(result.cause)}`)

  return result.value
}

describe('hillclimb', () => {
  it('commits a harness, calibrates, keeps a gain, and opens a ChangeRequest whose numbers come from Measure', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(hillclimb, {
          input: { cycles: 1 },
          outputs: {
            ...climb,
            'change:1': changed('Index the search column'),
            'sync:final': { status: 'up_to_date' }
          },
          verifications: {
            'verify:harness': verified('r0'),
            'verify:1': verified('r1'),
            'verify:final': verified('r1')
          },
          measurements: { calibrate, 'measure:1': faster, 'measure:final': faster },
          children: { review: reviewed },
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
          'discover',
          'sync:start',
          'harness',
          'verify:harness',
          'calibrate'
        ])
        expect(opened[0]?.body).toContain('| wall_ms | primary | 100 | 70 | 30.0% | 0.0% |')
        expect(opened[0]?.body).toContain('wall_ms improved 30.0%')
        expect(run.childLaunches).toMatchObject([
          { step: 'review', loop: 'review', input: { base: 'r0', head: 'r1', outcome: 'performance' } }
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
          testLoop(hillclimb, {
            input: { cycles: 1 },
            outputs: {
              ...climb,
              'change:1': changed('Index the search column'),
              'sync:final': { status: 'up_to_date' },
              'fix:1': { summary: 'Index soft-deleted rows too' }
            },
            verifications: {
              'verify:harness': verified('r0'),
              'verify:1': verified('r1'),
              'verify:final': verified('r1'),
              'verify:fix:1': verified('r2')
            },
            measurements: { calibrate, 'measure:1': faster, 'measure:final': faster, 'measure:fix:1': fixMeasured },
            children: {
              review: {
                ...reviewed,
                findings: [finding, minor],
                blocking: true,
                scope,
                outOfScopeFindings: [apart]
              },
              'review:2': {
                ...reviewed,
                outOfScopeFindings: [apart],
                scope: { met: true, unmet: [], outOfScope: [{ part: 'Users can sign in', item: 'SAML' }] }
              }
            },
            activities
          })

        const fixed = yield* climbed(faster)

        expect(value(fixed.result)).toMatchObject({ status: 'improved' })
        expect(fixed.agentLaunches.find(launch => launch.step === 'fix:1')?.prompt).toContain(finding.detail)
        expect(fixed.childLaunches).toMatchObject([
          { step: 'review', input: { head: 'r1' } },
          {
            step: 'review:2',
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
        const run = yield* testLoop(hillclimb, {
          input: {},
          outputs: {
            ...climb,
            'change:1': changed('Index the search column'),
            'change:2': changed('Batch the lookups'),
            'change:3': changed('Cache the parser'),
            'change:4': changed('Inline the hot loop'),
            'revert:2': { reverted: true },
            'revert:3': { reverted: true },
            'sync:final': { status: 'up_to_date' }
          },
          verifications: {
            'verify:harness': verified('r0'),
            'verify:1': verified('r1'),
            'verify:2': verified('r2'),
            'verify:3': verified('r3', false)
          },
          measurements: { calibrate, 'measure:1': faster, 'measure:2': same, 'measure:final': faster },
          children: { review: reviewed }
        })

        expect(value(run.result)).toMatchObject({ status: 'improved', cycles: 3 })
        expect(run.steps.map(step => step.name)).not.toContain('change:4')
        expect(run.steps.map(step => step.name)).not.toContain('measure:3')

        const revert = (step: string) => run.agentLaunches.find(launch => launch.step === step)?.prompt ?? ''

        // Each revert goes back to the last kept cycle's head, and no further.
        expect(revert('revert:2')).toContain('git revert --no-edit r1..HEAD')
        expect(revert('revert:3')).toContain('git revert --no-edit r1..HEAD')
        expect(revert('revert:2')).toContain('Touch no commit at or before r1')
        expect(run.steps.filter(step => step.kind === 'measure').map(step => step.name)).toEqual([
          'calibrate',
          'measure:1',
          'measure:2',
          'measure:final'
        ])
      })
    ))

  it.each(['exhausted', 'unsafe'] as const)('ends the climb with no change when the agent answers %s', status =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(hillclimb, {
          input: {},
          outputs: { ...climb, 'change:1': { status, summary: 'The query is already indexed' } },
          verifications: { 'verify:harness': verified('r0') },
          measurements: { calibrate },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'no_gain', cycles: 0, kept: [] })
        expect(run.steps.map(step => step.name)).not.toContain('verify:1')
        expect(opened).toEqual([])
      })
    )
  )

  it('ends with a findings report and no ChangeRequest when nothing proves faster', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()
        const stored: { readonly kind: string; readonly text?: string }[] = []

        const run = yield* testLoop(hillclimb, {
          input: {},
          outputs: {
            ...climb,
            'change:1': changed('Index the search column'),
            'change:2': changed('Batch the lookups'),
            'revert:1': { reverted: true },
            'revert:2': { reverted: true }
          },
          verifications: { 'verify:harness': verified('r0'), 'verify:1': verified('r1'), 'verify:2': verified('r2') },
          measurements: { calibrate, 'measure:1': same, 'measure:2': same },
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

        const run = yield* testLoop(hillclimb, {
          input: { cycles: 1 },
          outputs: {
            ...climb,
            'change:1': changed('Index the search column'),
            'sync:final': { status: 'merged', settled: [] }
          },
          verifications: {
            'verify:harness': verified('r0'),
            'verify:1': verified('r1'),
            'verify:final': verified('r2')
          },
          measurements: { calibrate, 'measure:1': faster, 'measure:final': faster },
          children: { review: reviewed },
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

        const run = yield* testLoop(hillclimb, {
          input: { cycles: 1 },
          outputs: {
            ...climb,
            'change:1': changed('Index the search column'),
            'sync:final': { status: 'up_to_date' }
          },
          verifications: {
            'verify:harness': verified('r0'),
            'verify:1': verified('r1'),
            'verify:final': verified('r1')
          },
          measurements: { calibrate, 'measure:1': faster, 'measure:final': faster },
          children: { review: { ...reviewed, scope: { met: false, unmet: ['Criterion B is not done'] } } },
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

        const run = yield* testLoop(hillclimb, {
          input: { cycles: 1 },
          outputs: {
            ...climb,
            'change:1': changed('Index the search column'),
            'sync:final': { status: 'up_to_date' }
          },
          verifications: { 'verify:harness': verified('r0'), 'verify:1': verified('r1'), 'verify:final': skipping },
          measurements: { calibrate, 'measure:1': faster, 'measure:final': faster },
          children: { review: reviewed },
          activities
        })

        const notRun =
          'test skipped 1 new test on the tree tree-r1, so verify never ran them: bench.test.ts > keeps the order'

        expect(run.childLaunches.find(launch => launch.step === 'review')?.input).toMatchObject({ notRun: [notRun] })
        expect(value(run.result)).toMatchObject({ status: 'improved', unsettled: [notRun] })
        expect(opened[0]?.body).toContain('**Not verified.**')
        expect(opened[0]?.body).toContain('- test: `bench.test.ts > keeps the order` is new and was skipped')
      })
    ))

  it('opens no ChangeRequest when the final measurement against the base no longer holds the gain', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(hillclimb, {
          input: { cycles: 1 },
          outputs: {
            ...climb,
            'change:1': changed('Index the search column'),
            'sync:final': { status: 'merged', settled: [] }
          },
          verifications: {
            'verify:harness': verified('r0'),
            'verify:1': verified('r1'),
            'verify:final': verified('r2')
          },
          measurements: { calibrate, 'measure:1': faster, 'measure:final': same },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'gain_gone' })
        expect(run.steps.find(step => step.name === 'measure:final')).toBeDefined()
        expect(opened).toEqual([])
      })
    ))

  it('opens no ChangeRequest when the final tree fails its checks, however much faster it is', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(hillclimb, {
          input: { cycles: 1 },
          outputs: {
            ...climb,
            'change:1': changed('Index the search column'),
            'sync:final': { status: 'merged', settled: [] }
          },
          verifications: {
            'verify:harness': verified('r0'),
            'verify:1': verified('r1'),
            'verify:final': {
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
          measurements: { calibrate, 'measure:1': faster, 'measure:final': faster },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'checks_failed', reason: 'The final tree fails test' })
        expect(run.steps.find(step => step.name === 'measure:final')).toBeUndefined()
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

        const run = yield* testLoop(hillclimb, {
          input: { cycles: 1 },
          outputs: { ...climb, 'change:1': changed('Batch the lookups'), 'sync:final': { status: 'up_to_date' } },
          verifications: { 'verify:harness': verified('r0'), 'verify:1': verified('r1') },
          measurements: {
            calibrate: noisy,
            'measure:1': { base: samples(100, 10), head: samples(100, 6) },
            'measure:final': { base: samples(100, 10), head: samples(100, 6) }
          },
          children: { review: reviewed }
        })

        expect(value(run.result)).toMatchObject({ status: 'improved', reason: expect.stringContaining('queries') })
      })
    ))

  it('stops with the finding when the primary metric is too noisy and there is no steadier one', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(hillclimb, {
          input: {},
          outputs: {
            ...climb,
            harness: {
              ...harness,
              plan: { ...harness.plan, metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }] }
            }
          },
          verifications: { 'verify:harness': verified('r0') },
          measurements: {
            calibrate: {
              base: [{ wall_ms: 60 }, { wall_ms: 140 }, { wall_ms: 100 }],
              head: samples(100),
              baseAgain: samples(100)
            }
          }
        })

        expect(value(run.result)).toMatchObject({ status: 'too_noisy' })
        expect(run.steps.map(step => step.name)).not.toContain('change:1')
      })
    ))

  it('offers the improvements only another repository can make as Tasks, and files nothing unasked', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const filed: string[] = []

        const script = (answer?: string) => ({
          input: {},
          outputs: { ...climb, 'change:1': { status: 'exhausted', summary: 'Nothing left' } },
          verifications: { 'verify:harness': verified('r0') },
          measurements: { calibrate },
          ...(answer === undefined ? undefined : { answers: { external: answer } }),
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

        yield* testLoop(hillclimb, script())
        expect(filed).toEqual([])

        yield* testLoop(hillclimb, script('File as Tasks'))
        expect(filed).toEqual(['Cache the CDN'])
      })
    ))
})
