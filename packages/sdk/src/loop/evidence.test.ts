import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import {
  defineLoop,
  ScopeJudgement,
  evidenceGate,
  failedInBoth,
  judgeMeasurement,
  notRunBeyond,
  scriptedFailure,
  testLoop,
  verify,
  type LoopOutcome,
  type VerifyResult
} from './index'

const check = (name: string, status: 'passed' | 'failed', preExisting = false) => ({
  name,
  command: `bun run ${name}`,
  status,
  preExisting,
  durationMs: 10,
  evidenceId: `evidence-${name}-${status}`
})

const result = (revision: string, ...checks: VerifyResult['checks']): VerifyResult => ({
  revision,
  tree: `tree-${revision}`,
  passed: checks.every(entry => entry.status === 'passed' || entry.preExisting),
  checks
})

const GateInput = Schema.Struct({
  outcome: Schema.optional(Schema.Literals(['feature', 'bug', 'refactor', 'investigation', 'docs', 'migration'])),
  scope: Schema.optional(ScopeJudgement),
  sources: Schema.optional(Schema.Array(Schema.String))
})

const Verdict = Schema.Union([
  Schema.Struct({ settled: Schema.Literal(true) }),
  Schema.Struct({ settled: Schema.Literal(false), reasons: Schema.Array(Schema.String) })
])

/** Verifies base and head, then asks the gate whether the Run's evidence closes its Outcome. */
const gateLoop = defineLoop({
  id: 'gate',
  title: 'Gate',
  input: GateInput,
  output: Verdict,
  agents: {},
  checkout: 'write',
  capabilities: ['verify'],
  run: input =>
    Effect.gen(function* () {
      const base = yield* verify('verify-base', { revision: 'base' })
      const head = yield* verify('verify-head', { revision: 'head' })

      return evidenceGate({
        ...(input.outcome === undefined ? undefined : { outcome: input.outcome }),
        base,
        head,
        ...(input.scope === undefined ? undefined : { review: input.scope }),
        reproducing: 'repro',
        rollback: 'rollback',
        documented: ['docs-example'],
        ...(input.sources === undefined
          ? undefined
          : { conclusion: { text: 'The cache key ignores the locale', sources: input.sources } })
      })
    })
})

const gate = (
  outcome: LoopOutcome | undefined,
  verifications: { readonly base: VerifyResult; readonly head: VerifyResult },
  extra: { readonly scope?: ScopeJudgement; readonly sources?: readonly string[] } = {}
) =>
  testLoop(gateLoop, {
    input: { ...(outcome === undefined ? undefined : { outcome }), ...extra },
    verifications: { 'verify-base': verifications.base, 'verify-head': verifications.head }
  }).pipe(Effect.map(run => (Exit.isSuccess(run.result) ? run.result.value : undefined)))

const green = { base: result('base', check('test', 'passed')), head: result('head', check('test', 'passed')) }

describe('evidenceGate', () => {
  it.effect('feature settles when the head passes and review says the scope was met', () =>
    Effect.gen(function* () {
      const met = { met: true, unmet: [] }

      expect(yield* gate('feature', green, { scope: met })).toEqual({ settled: true })
      expect(
        yield* gate('feature', { ...green, head: result('head', check('test', 'failed')) }, { scope: met })
      ).toEqual({ settled: false, reasons: ['test fails on the head tree tree-head'] })
    })
  )

  it.effect('feature does not settle on a scope review left unjudged or judged unmet, and names what is unmet', () =>
    Effect.gen(function* () {
      expect(yield* gate('feature', green)).toEqual({ settled: false, reasons: ['Review has not judged the scope'] })
      expect(
        yield* gate('feature', green, { scope: { met: false, unmet: ['Users can pick a locale', 'Docs say how'] } })
      ).toEqual({
        settled: false,
        reasons: ['Review found the scope unmet: Users can pick a locale', 'Review found the scope unmet: Docs say how']
      })
      expect(yield* gate('feature', green, { scope: { met: false, unmet: [] } })).toEqual({
        settled: false,
        reasons: ['Review found the scope unmet']
      })
    })
  )

  it.effect('does not settle on a passing check whose new tests or baseline tests the head skipped', () =>
    Effect.gen(function* () {
      const skipping = {
        ...green,
        head: result('head', {
          ...check('repro', 'passed'),
          newNotRun: ['docker.test.ts > starts a container'],
          skippedSinceBaseline: ['socket.test.ts > decodes the path']
        })
      }

      const reasons = [
        'repro skipped 1 new test on the tree tree-head, so verify never ran them: docker.test.ts > starts a container',
        'repro skipped 1 test on the tree tree-head that ran on the baseline: socket.test.ts > decodes the path'
      ]

      expect(yield* gate('feature', skipping, { scope: { met: true, unmet: [] } })).toEqual({
        settled: false,
        reasons
      })
      expect(yield* gate('bug', { base: result('base', check('repro', 'failed')), head: skipping.head })).toEqual({
        settled: false,
        reasons
      })
      expect(yield* gate('investigation', skipping, { sources: ['a.ts:1'] })).toEqual({ settled: true })
    })
  )

  it.effect('states what the rerun found when baseline tests skipped on the head are rerun', () =>
    Effect.gen(function* () {
      const stillSkipped = result('head', {
        ...check('test', 'passed'),
        skippedSinceBaseline: ['db > my-teams > reads'],
        skippedRerun: { skippedTests: ['db > my-teams > reads'] }
      })

      expect(yield* gate('feature', { ...green, head: stillSkipped }, { scope: { met: true, unmet: [] } })).toEqual({
        settled: false,
        reasons: [
          'test skipped 1 test on the tree tree-head that ran on the baseline, and the rerun still skipped it: db > my-teams > reads'
        ]
      })

      const rerunFailed = result('head', {
        ...check('test', 'failed'),
        preExisting: true,
        skippedRerun: { failedTests: ['db > my-teams > reads', 'db > runner-eligibility > claims'] }
      })

      expect(yield* gate('feature', { ...green, head: rerunFailed }, { scope: { met: true, unmet: [] } })).toEqual({
        settled: false,
        reasons: [
          'test skipped 2 tests on the tree tree-head that ran on the baseline, and the rerun failed them: db > my-teams > reads; db > runner-eligibility > claims'
        ]
      })

      const mixed = result('head', {
        ...check('test', 'failed'),
        preExisting: true,
        skippedSinceBaseline: ['db > my-teams > reads'],
        skippedRerun: {
          skippedTests: ['db > my-teams > reads'],
          failedTests: ['db > runner-eligibility > claims']
        }
      })

      expect(yield* gate('feature', { ...green, head: mixed }, { scope: { met: true, unmet: [] } })).toEqual({
        settled: false,
        reasons: [
          'test skipped tests on the tree tree-head that ran on the baseline; the rerun still skipped 1 (db > my-teams > reads) and failed 1 (db > runner-eligibility > claims)'
        ]
      })

      const couldNotRun = result('head', {
        ...check('test', 'passed'),
        skippedSinceBaseline: ['db > my-teams > reads'],
        skippedRerun: { rerunFailed: true }
      })

      expect(yield* gate('feature', { ...green, head: couldNotRun }, { scope: { met: true, unmet: [] } })).toEqual({
        settled: false,
        reasons: [
          'test skipped 1 test on the tree tree-head that ran on the baseline, and the rerun could not run it: db > my-teams > reads'
        ]
      })

      const skippedFailedAndMissed = result('head', {
        ...check('test', 'failed'),
        preExisting: true,
        skippedSinceBaseline: ['db > a', 'db > c'],
        skippedRerun: {
          skippedTests: ['db > a'],
          failedTests: ['db > b'],
          rerunFailed: true
        }
      })

      expect(
        yield* gate('feature', { ...green, head: skippedFailedAndMissed }, { scope: { met: true, unmet: [] } })
      ).toEqual({
        settled: false,
        reasons: [
          'test skipped tests on the tree tree-head that ran on the baseline; the rerun still skipped 1 (db > a), failed 1 (db > b) and could not run 1 (db > c)'
        ]
      })

      const failedAndMissed = result('head', {
        ...check('test', 'failed'),
        preExisting: true,
        skippedSinceBaseline: ['db > c'],
        skippedRerun: {
          failedTests: ['db > b'],
          rerunFailed: true
        }
      })

      expect(yield* gate('feature', { ...green, head: failedAndMissed }, { scope: { met: true, unmet: [] } })).toEqual({
        settled: false,
        reasons: [
          'test skipped tests on the tree tree-head that ran on the baseline; the rerun failed 1 (db > b) and could not run 1 (db > c)'
        ]
      })

      const skippedAndMissed = result('head', {
        ...check('test', 'passed'),
        skippedSinceBaseline: ['db > a', 'db > c'],
        skippedRerun: {
          skippedTests: ['db > a'],
          rerunFailed: true
        }
      })

      expect(yield* gate('feature', { ...green, head: skippedAndMissed }, { scope: { met: true, unmet: [] } })).toEqual(
        {
          settled: false,
          reasons: [
            'test skipped tests on the tree tree-head that ran on the baseline; the rerun still skipped 1 (db > a) and could not run 1 (db > c)'
          ]
        }
      )
    })
  )

  it.effect('bug does not settle on a reproducing check that ran no test on the base', () =>
    Effect.gen(function* () {
      expect(
        yield* gate('bug', {
          base: result('base', { ...check('repro', 'failed'), suggested: true, notStarted: true }),
          head: result('head', check('repro', 'passed'))
        })
      ).toEqual({
        settled: false,
        reasons: ['repro did not run a test on the base tree tree-base, so the bug is not reproduced']
      })
      expect(
        yield* gate('bug', {
          base: result('base', check('repro', 'failed')),
          head: result('head', { ...check('repro', 'passed'), suggested: true, notStarted: true })
        })
      ).toEqual({
        settled: false,
        reasons: ['repro did not run a test on the head tree tree-head, so the fix is not shown']
      })
    })
  )

  it.effect('bug settles when the reproducing check fails on the base and passes on the head', () =>
    Effect.gen(function* () {
      expect(
        yield* gate('bug', {
          base: result('base', check('repro', 'failed')),
          head: result('head', check('repro', 'passed'))
        })
      ).toEqual({ settled: true })
      expect(
        yield* gate('bug', {
          base: result('base', check('repro', 'passed')),
          head: result('head', check('repro', 'passed'))
        })
      ).toEqual({
        settled: false,
        reasons: ['repro does not fail on the base tree tree-base, so the bug is not reproduced']
      })
      expect(yield* gate('bug', green)).toEqual({
        settled: false,
        reasons: [
          'No evidence for repro on the base tree tree-base',
          'No evidence for repro on the head tree tree-head'
        ]
      })
    })
  )

  it.effect('refactor settles when the verifications pass on both base and head', () =>
    Effect.gen(function* () {
      expect(yield* gate('refactor', green)).toEqual({ settled: true })
      expect(yield* gate('refactor', { ...green, base: result('base', check('test', 'failed')) })).toEqual({
        settled: false,
        reasons: ['test fails on the base tree tree-base']
      })
    })
  )

  it.effect('investigation settles on a conclusion with its sources', () =>
    Effect.gen(function* () {
      expect(yield* gate('investigation', green, { sources: ['src/cache.ts:40'] })).toEqual({ settled: true })
      expect(yield* gate('investigation', green, { sources: [] })).toEqual({
        settled: false,
        reasons: ['The conclusion names no sources']
      })
      expect(yield* gate('investigation', green)).toEqual({ settled: false, reasons: ['No conclusion was given'] })
    })
  )

  it.effect('docs settles when the documented commands ran and passed', () =>
    Effect.gen(function* () {
      expect(
        yield* gate('docs', {
          ...green,
          head: result('head', check('test', 'passed'), check('docs-example', 'passed'))
        })
      ).toEqual({ settled: true })
      expect(yield* gate('docs', green)).toEqual({
        settled: false,
        reasons: ['No evidence for docs-example on the head tree tree-head']
      })
    })
  )

  it.effect('migration settles when the rollback check passes', () =>
    Effect.gen(function* () {
      expect(
        yield* gate('migration', {
          ...green,
          head: result('head', check('test', 'passed'), check('rollback', 'passed'))
        })
      ).toEqual({ settled: true })
      expect(
        yield* gate('migration', {
          ...green,
          head: result('head', check('test', 'passed'), check('rollback', 'failed'))
        })
      ).toEqual({ settled: false, reasons: ['rollback fails on the head tree tree-head'] })
    })
  )

  it('performance settles on a kept final measurement with a gain, and the approved verifications on the head', () => {
    const plan = { command: 'bench', metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }] } as const

    const measured = (head: number) =>
      judgeMeasurement(
        plan,
        { base: [{ wall_ms: 100 }], head: [{ wall_ms: head }] },
        {},
        {
          threshold: 0.05,
          tolerance: 0.02
        }
      )

    expect(evidenceGate({ outcome: 'performance', head: green.head, measurement: measured(80) })).toEqual({
      settled: true
    })
    expect(evidenceGate({ outcome: 'performance', head: green.head, measurement: measured(99) })).toEqual({
      settled: false,
      reasons: ['The final measurement is no_gain: wall_ms changed 1.0%, within the 5.0% threshold and 0.0% of noise']
    })
    expect(evidenceGate({ outcome: 'performance', head: green.head })).toEqual({
      settled: false,
      reasons: ['No final measurement against the merge base was kept']
    })
    expect(
      evidenceGate({ outcome: 'performance', head: result('head', check('test', 'failed')), measurement: measured(80) })
    ).toEqual({ settled: false, reasons: ['test fails on the head tree tree-head'] })
    expect(
      evidenceGate({
        outcome: 'performance',
        head: { ...result('head'), skipped: [{ name: 'web', reason: 'paths' }] },
        measurement: measured(80)
      })
    ).toEqual({ settled: true })
  })

  it.effect('with no Outcome only the approved verifications count, and a pre-existing failure is not blamed', () =>
    Effect.gen(function* () {
      expect(yield* gate(undefined, green)).toEqual({ settled: true })
      expect(
        yield* gate(undefined, {
          ...green,
          head: result('head', check('test', 'passed'), check('lint', 'failed', true))
        })
      ).toEqual({ settled: true })
      expect(yield* gate(undefined, { ...green, head: result('head', check('lint', 'failed')) })).toEqual({
        settled: false,
        reasons: ['lint fails on the head tree tree-head']
      })
      expect(
        yield* gate(undefined, {
          ...green,
          head: result('head', {
            ...check('test', 'failed'),
            failedTests: ['a.test.ts > adds', 'b.test.ts > signs\n`@in`']
          })
        })
      ).toEqual({
        settled: false,
        reasons: ['test fails on the head tree tree-head: `a.test.ts > adds`; `` b.test.ts > signs `@in` ``']
      })
      expect(yield* gate(undefined, { ...green, head: result('head') })).toEqual({
        settled: false,
        reasons: ['No check ran on the head tree tree-head']
      })
    })
  )

  it.effect('settles on a head whose every check was skipped for its paths', () =>
    Effect.gen(function* () {
      const skippedOnly: VerifyResult = { ...result('head'), skipped: [{ name: 'web', reason: 'paths' }] }

      expect(yield* gate(undefined, { ...green, head: skippedOnly })).toEqual({ settled: true })
      expect(yield* gate('refactor', { ...green, head: skippedOnly })).toEqual({ settled: true })
      expect(evidenceGate({ outcome: 'feature', head: skippedOnly, review: { met: true, unmet: [] } })).toEqual({
        settled: true
      })
      expect(yield* gate('migration', { ...green, head: skippedOnly })).toEqual({
        settled: false,
        reasons: ['No evidence for rollback on the head tree tree-head']
      })
    })
  )

  it.effect('a check skipped for its paths hides no failure of one that ran', () =>
    Effect.gen(function* () {
      expect(
        yield* gate(undefined, {
          ...green,
          head: { ...result('head', check('lint', 'failed')), skipped: [{ name: 'web', reason: 'paths' }] }
        })
      ).toEqual({ settled: false, reasons: ['lint fails on the head tree tree-head'] })
    })
  )
})

describe('verify', () => {
  it.effect('fails the Step when the verification could not run', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(gateLoop, {
        input: {},
        verifications: { 'verify-base': scriptedFailure('No Runner could check out base') }
      })

      expect(Exit.isFailure(run.result)).toBe(true)
      expect(run.steps.map(step => [step.name, step.status])).toEqual([['verify-base', 'failed']])
    })
  )
})

describe('notRunBeyond', () => {
  const skipped = (tree: string, test: string) =>
    `test skipped 1 new test on the tree ${tree}, so verify never ran them: ${test}`

  const sinceBaseline = (tree: string) => `test skipped 1 test on the tree ${tree} that ran on the baseline: a`

  it('leaves out the tests accepted on another tree, and keeps every other', () => {
    expect(
      notRunBeyond(
        [skipped('t2', 'a'), sinceBaseline('t2'), skipped('t2', 'b'), 'e2e: not configured'],
        [skipped('t1', 'a'), sinceBaseline('t1')]
      )
    ).toEqual([skipped('t2', 'b'), 'e2e: not configured'])
    expect(notRunBeyond(['e2e: not configured'], ['e2e: not configured'])).toEqual([])
  })
})

describe('failedInBoth', () => {
  const of = (...failedTests: readonly string[]) => ({ failedTests })

  it('names the tests both runs failed, and none when they failed others', () => {
    expect(failedInBoth(of('a.test.ts > adds', 'b.test.ts > reads'), of('b.test.ts > reads'))).toEqual([
      'b.test.ts > reads'
    ])
    expect(failedInBoth(of('a.test.ts > adds'), of('b.test.ts > reads'))).toEqual([])
  })

  it('knows a test by its file from the workspace or the root, whichever run names it so', () => {
    const fromRoot = of('packages/core/src/a.test.ts > adds')
    const fromWorkspace = of('src/a.test.ts > adds')

    expect(failedInBoth(fromRoot, fromWorkspace)).toHaveLength(1)
    expect(failedInBoth(fromWorkspace, fromRoot)).toHaveLength(1)
  })

  it('knows a test one run names without its file, whichever run does', () => {
    expect(failedInBoth(of('a.test.ts > suite > adds'), of('suite > adds'))).toHaveLength(1)
    expect(failedInBoth(of('suite > adds'), of('a.test.ts > suite > adds'))).toHaveLength(1)
  })

  it('knows a test whose file each run names from the root of its own checkout', () => {
    const inCheckout = (root: string, file = 'tests/FooTest.php') => of(`${root}/${file} > FooTest > testAdds`)

    expect(failedInBoth(inCheckout('/w/a'), inCheckout('/w/b'))).toEqual([
      '/w/b/tests/FooTest.php > FooTest > testAdds'
    ])
    expect(failedInBoth(inCheckout('/w/a'), inCheckout('/w/b', 'tests/BarTest.php'))).toEqual([])
    expect(failedInBoth(inCheckout('/w/a'), of('/w/b/tests/FooTest.php > FooTest > testTakes'))).toEqual([])
  })

  it('knows a test by its name without the time TAP gives after it', () => {
    expect(failedInBoth(of('adds # time=12.1ms'), of('adds # time=15ms'))).toHaveLength(1)
    expect(failedInBoth(of('adds # time=12.1ms'), of('takes # time=12.1ms'))).toEqual([])
  })

  it.each([
    ['a temp path', 'a.test.ts > reads /tmp/kitman-Xa1/in.json', 'a.test.ts > reads /tmp/kitman-Yb2/in.json'],
    ['an id', 'a.py::test_a[1f0c9a7e2b]', 'a.py::test_a[77ab01c3de]'],
    ['a port', 'a.test.ts > asks localhost:41233', 'a.test.ts > asks localhost:52881'],
    ['a time', 'a.test.ts > waits (5.2 s)', 'a.test.ts > waits (6.1 s)'],
    ['a deeper checkout', '/w/1/x/a.test.ts > adds', '/w/2/y/a.test.ts > adds'],
    ['a cut', `src/a.test.ts > ${'x'.repeat(284)}`, `packages/core/src/a.test.ts > ${'x'.repeat(270)}`]
  ])('cannot tell tests apart whose names differ only by %s', (_, first, again) => {
    expect(failedInBoth(of(first), of(again))).toBeUndefined()
    expect(failedInBoth(of(first, 'b.test.ts > reads'), of(again, 'b.test.ts > reads'))).toEqual(['b.test.ts > reads'])
  })

  it('tells apart the cases of one test', () => {
    expect(failedInBoth(of('a.test.ts > adds 1 and 2'), of('a.test.ts > adds 2 and 2'))).toEqual([])
    expect(failedInBoth(of('a.test.ts > GET /api/runs'), of('a.test.ts > GET /api/tasks'))).toEqual([])
  })

  it('cannot tell when a run names no failed test', () => {
    expect(failedInBoth({}, of('a.test.ts > adds'))).toBeUndefined()
    expect(failedInBoth(of('a.test.ts > adds'), of())).toBeUndefined()
  })

  it('cannot tell that none failed twice from a list that may leave some out', () => {
    const full = of(...Array.from({ length: 50 }, (_, index) => `a.test.ts > case ${index}`))

    expect(failedInBoth(full, of('b.test.ts > reads'))).toBeUndefined()
    expect(failedInBoth(of('b.test.ts > reads'), full)).toBeUndefined()
    expect(failedInBoth(full, of('a.test.ts > case 7'))).toEqual(['a.test.ts > case 7'])
  })
})
