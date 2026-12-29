import { describe, expect, it } from '@effect/vitest'
import {
  checkTests,
  testDigest,
  type CheckTests,
  type FailuresSince,
  type RepositoryCheck,
  type SelectedCheck
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from '../db'
import { selectChecks, verificationChecks } from './verifications'

const check = { name: 'unit-tests', command: 'bun test' }

const verification = {
  id: 'verification-1',
  repoBindingId: 'repo-1',
  checksJson: [check],
  targetHead: null,
  resultJson: null
}

const row = (tree: string, status: 'passed' | 'failed') => ({
  ...check,
  id: `evidence-${tree}`,
  treeFingerprint: tree,
  workingDirectory: '',
  readsTarget: false,
  verificationId: 'verification-0',
  status,
  exitCode: status === 'passed' ? 0 : 1,
  outputTail: status === 'passed' ? 'ok' : '(fail) store > saves',
  testsJson: null
})

/** A database that holds these evidence rows, as the query for the head and baseline trees returns them. */
const holding = (
  rows: readonly (Omit<ReturnType<typeof row>, 'command' | 'testsJson'> & {
    readonly command: string
    readonly testsJson: CheckTests | null
  })[]
): KitmanDbValue =>
  // Only `select().from().where()` is read, so the rest of the database is left out.
  Object.assign(Object.create(null), {
    select: () => ({ from: () => ({ where: () => Effect.succeed(rows) }) })
  })

const checkedAt = (rows: readonly ReturnType<typeof row>[], baselineTree: string | null = 'base') =>
  Effect.map(verificationChecks(holding(rows), verification, 'head', baselineTree ?? undefined), ([entry]) => ({
    baseline: entry?.baseline,
    preExisting: entry?.preExisting
  }))

describe("a verify Step's check at the baseline tree", () => {
  it.effect('gives the result recorded there, and none when no result is recorded', () =>
    Effect.gen(function* () {
      const failedOnHead = row('head', 'failed')

      expect(yield* checkedAt([failedOnHead, row('base', 'passed')])).toEqual({
        baseline: 'passed',
        preExisting: false
      })
      expect(yield* checkedAt([failedOnHead, row('base', 'failed')])).toEqual({
        baseline: 'failed',
        preExisting: true
      })
      expect(yield* checkedAt([failedOnHead])).toEqual({ baseline: undefined, preExisting: false })
      // An approved check broken alike on both trees stays pre-existing, though its runner ran no test.
      expect(
        yield* checkedAt([failedOnHead, { ...row('base', 'failed'), outputTail: 'Ran 0 tests across 1 file.' }])
      ).toEqual({ baseline: 'failed', preExisting: true })
      expect(yield* checkedAt([failedOnHead, { ...row('base', 'failed'), exitCode: 127 }])).toEqual({
        baseline: 'failed',
        preExisting: false
      })
      expect(yield* checkedAt([failedOnHead, row('base', 'passed')], null)).toEqual({
        baseline: undefined,
        preExisting: false
      })
    })
  )
})

describe('the checks a verify that names none runs (KIT-942)', () => {
  // A repository whose backend tests are a check and whose pre-push set, the frontends' unit tests among them, is its
  // pipeline: the pipeline a Conductor runs on the ChangeRequest and, when it fails, at the target.
  const integration = { name: 'integration', command: 'bun run test:integration' }
  const prePush = { name: 'pre-push', command: 'bun scripts/checks.ts pre-push', pipeline: true }
  const targetRead = { name: 'migrations', command: 'bun run test:migrations', pipeline: true, readsTarget: true }
  const repository: readonly RepositoryCheck[] = [integration, prePush, targetRead]

  const verified = (request: Parameters<typeof selectChecks>[1]) => {
    const selected = selectChecks(repository, request, 'kitman.config.ts')

    return 'checks' in selected ? selected.checks.map(check => check.name) : selected.refused
  }

  it("runs the pipeline's checks too, so a frontend-only Build runs that frontend's unit tests", () => {
    expect(verified({ suggested: [{ name: 'frontoffice', command: 'bun --cwd frontends/frontoffice test' }] })).toEqual(
      ['integration', 'pre-push', 'migrations']
    )
  })

  it("runs the agent's suggested checks only where the repository has none", () => {
    const suggested = [{ name: 'frontoffice', command: 'bun --cwd frontends/frontoffice test' }]
    const selected = selectChecks([], { suggested }, undefined)

    expect(selected).toEqual({ checks: [{ ...suggested[0], suggested: true }] })
  })
})

describe('an extra check that runs a part of an approved check (KIT-1613)', () => {
  it("keeps the approved check's name and takes none of its Secrets or settings", () => {
    const test: RepositoryCheck = { name: 'test', command: 'bun run test', secrets: ['API_TOKEN'], readsTarget: true }
    const reproducer = { name: 'regression', command: 'bun run test:vitest a.test.ts -t totals', partOf: 'test' }

    expect(selectChecks([test], { checks: [], extra: [reproducer] }, 'kitman.config.ts')).toEqual({
      checks: [{ ...reproducer, suggested: true }]
    })
  })
})

describe('a verify where the base branch has no checks (KIT-1486)', () => {
  it('is refused as NoChecks, whether it has no file or one that declares none', () => {
    for (const request of [{}, { tier: 'inner' as const }, { tier: 'inner' as const, checks: [] }])
      for (const source of [undefined, 'kitman.config.ts'])
        expect(selectChecks([], request, source)).toMatchObject({ failureClass: 'NoChecks' })
  })

  it('is not refused as NoChecks for any other reason, or where the base branch has a check', () => {
    expect(selectChecks([], { checks: ['e2e'] }, undefined)).not.toHaveProperty('failureClass')
    expect(selectChecks([check], { checks: ['e2e'] }, undefined)).not.toHaveProperty('failureClass')
    expect(selectChecks([check], { tier: 'inner', checks: [] }, 'kitman.config.ts')).toEqual({ checks: [] })
  })
})

describe('the tier a verify runs', () => {
  const test = { name: 'test', command: 'bun run test', affected: 'bun run test:affected' }
  const lint = { name: 'lint', command: 'bun run lint' }
  const slow = { name: 'e2e', command: 'bun run e2e', tier: 'gate' as const }
  const pipeline = { name: 'quality', command: 'scripts/ci.sh', pipeline: true }
  const history = { name: 'history', command: 'bun run history', readsTarget: true }
  const cheapHistory = { name: 'cheap-history', command: 'bun run cheap', readsTarget: true, tier: 'inner' as const }
  const repository: readonly RepositoryCheck[] = [test, lint, slow, pipeline, history, cheapHistory]

  const selected = (request: Parameters<typeof selectChecks>[1], checks = repository) =>
    selectChecks(checks, request, 'kitman.config.ts')

  const names = (request: Parameters<typeof selectChecks>[1], checks = repository) => {
    const found = selected(request, checks)

    return 'checks' in found ? found.checks.map(check => check.name) : found.refused
  }

  it('is gate for a check that is the pipeline or reads the target, unless its config says otherwise', () => {
    expect(names({ tier: 'inner' })).toEqual(['test', 'lint', 'cheap-history'])
    expect(names({ tier: 'gate' })).toEqual(['e2e', 'quality', 'history'])
    expect(names({})).toEqual(names({ tier: 'all' }))
    expect(names({})).toHaveLength(repository.length)
  })

  it('runs both tiers but the pipeline for a landing, each on what the change affects when it says how', () => {
    const slowAffected = { ...slow, affected: 'bun run e2e:affected' }
    const named = selected({ tier: 'landing', checks: ['history', 'e2e'] }, [history, slowAffected])

    expect(names({ tier: 'landing' })).toEqual(['test', 'lint', 'e2e', 'history', 'cheap-history'])
    expect(selected({ tier: 'landing' }, [test, slow, slowAffected])).toEqual({
      checks: [
        { name: 'test', command: test.affected, fullCommand: test.command },
        { name: 'e2e', command: 'bun run e2e' },
        { name: 'e2e', command: 'bun run e2e:affected', fullCommand: 'bun run e2e' }
      ]
    })
    expect(named).toMatchObject({ checks: [{ command: 'bun run history' }, { command: 'bun run e2e:affected' }] })
    expect(selected({ tier: 'landing' }, [pipeline])).toEqual({ checks: [] })
    expect(names({ tier: 'landing', extra: [{ name: 'mine', command: pipeline.command }] }, [lint, pipeline])).toEqual([
      'lint'
    ])
  })

  it('runs what the change affects in an inner verify and not in `all`, keeping the whole command for the baseline', () => {
    const whole = { name: 'test', command: 'bun run test' }
    const affected = { ...whole, command: 'bun run test:affected', fullCommand: 'bun run test' }

    expect(selected({ tier: 'inner' }, [test])).toEqual({ checks: [affected] })
    expect(selected({ tier: 'all' }, [test])).toEqual({ checks: [whole] })
    expect(selected({ checks: ['test'] }, [test])).toEqual({ checks: [whole] })
    // An agent names the check by the repository's command, and still gets it as the tier runs it.
    expect(selected({ tier: 'inner', checks: [], extra: [whole] }, [test])).toEqual({ checks: [affected] })
  })

  it('never runs a pipeline check an agent gave an inner verify, by its name or by its command', () => {
    const given = [
      { name: 'quality', command: 'scripts/ci.sh' },
      { name: 'my-quality', command: 'scripts/ci.sh' }
    ]

    expect(names({ tier: 'inner', extra: given }, [lint, pipeline])).toEqual(['lint'])
    expect(names({ tier: 'inner', suggested: given }, [pipeline])).toEqual([])
    expect(names({ tier: 'inner', checks: [], extra: [{ name: 'history', command: 'bun run history' }] })).toEqual([
      'history'
    ])
  })

  it("runs the agent's suggested checks where the repository has no inner one, and nothing without any", () => {
    const unit = { name: 'unit', command: 'bun test' }

    expect(selected({ tier: 'inner', suggested: [unit] }, [pipeline])).toEqual({
      checks: [{ ...unit, suggested: true }]
    })
    expect(selected({ tier: 'inner' }, [pipeline])).toEqual({ checks: [] })
    expect(selected({ tier: 'gate', suggested: [unit] }, [lint])).toEqual({ checks: [] })
    expect(selected({ tier: 'inner' }, [])).toHaveProperty('refused')
  })

  const evidenceOf = (checksJson: readonly SelectedCheck[], rows: Parameters<typeof holding>[0]) =>
    verificationChecks(holding(rows), { ...verification, checksJson }, 'head', 'base')

  const ranAffected = [{ ...check, command: 'bun test --affected', fullCommand: check.command }]
  const affectedRow = { ...row('head', 'failed'), command: 'bun test --affected' }

  it.effect('compares what the change affects with the whole check at the baseline', () =>
    Effect.gen(function* () {
      const [shared] = yield* evidenceOf(ranAffected, [affectedRow, row('base', 'failed')])
      const [broken] = yield* evidenceOf(ranAffected, [affectedRow, row('base', 'passed')])

      expect(shared).toMatchObject({ head: { command: 'bun test --affected' }, preExisting: true })
      expect(broken).toMatchObject({ baseline: 'passed', preExisting: false })
    })
  )

  it.effect('reports an affected test that never ran, new or run by the whole check at the baseline', () =>
    Effect.gen(function* () {
      const reported = (skippedTests: readonly string[], ran: readonly string[]) => ({
        reports: 1,
        passed: ran.length,
        failed: 0,
        skipped: skippedTests.length,
        skippedTests,
        ranDigests: ran.map(testDigest)
      })

      const [entry] = yield* evidenceOf(ranAffected, [
        {
          ...affectedRow,
          ...row('head', 'passed'),
          command: 'bun test --affected',
          testsJson: reported(['db > saves', 'db > added'], ['db > loads'])
        },
        { ...row('base', 'passed'), testsJson: reported([], ['db > saves', 'db > loads']) }
      ])

      expect(entry?.notRun).toEqual({ skippedSinceBaseline: ['db > saves'], newNotRun: ['db > added'] })
    })
  )

  it.effect(
    'names the tests it skipped as its Runner compared them with that baseline, without the whole check there',
    () =>
      Effect.gen(function* () {
        const tests: CheckTests = {
          ...checkTests(['<testcase classname="s.test.ts" name="reads"><skipped/></testcase>']),
          skipsSince: { baselineTree: 'base', skippedSinceBaseline: ['s.test.ts > reads'], newNotRun: [] }
        }

        const passed = { ...affectedRow, status: 'passed' as const, testsJson: tests }
        const [compared] = yield* evidenceOf(ranAffected, [passed])

        expect(compared?.notRun).toEqual({ skippedSinceBaseline: ['s.test.ts > reads'], newNotRun: [] })
        expect(compared).not.toHaveProperty('baseline')

        const older = {
          ...tests,
          skipsSince: { ...tests.skipsSince, baselineTree: 'older', newNotRun: [], skippedSinceBaseline: [] }
        }

        const [uncompared] = yield* evidenceOf(ranAffected, [{ ...passed, testsJson: older }])

        expect(uncompared?.notRun).toBeUndefined()
      })
  )

  it.effect('takes a skipped test its rerun failed as pre-existing where the whole check fails at that baseline', () =>
    Effect.gen(function* () {
      const id = 's.test.ts > reads'

      const tests: CheckTests = {
        ...checkTests(['<testcase classname="s.test.ts" name="reads"><failure/></testcase>']),
        skippedRerun: { failedTests: [id] },
        skipsSince: { baselineTree: 'base', skippedSinceBaseline: [], newNotRun: [] }
      }

      const [shared] = yield* evidenceOf(ranAffected, [{ ...affectedRow, testsJson: tests }, row('base', 'failed')])

      expect(shared).toMatchObject({ baseline: 'failed', preExisting: true })
    })
  )

  it.effect('takes a failure as its Runner compared its tests with that baseline, over the whole check there', () =>
    Effect.gen(function* () {
      const compared = (atBaseline: FailuresSince['atBaseline'], baselineTree = 'base') => ({
        ...affectedRow,
        testsJson: {
          ...checkTests(['<testcase classname="s.test.ts" name="reads"><failure/></testcase>']),
          failuresSince: { baselineTree, atBaseline }
        }
      })

      const [shared] = yield* evidenceOf(ranAffected, [compared('failed')])
      const [broken] = yield* evidenceOf(ranAffected, [compared('passed'), row('base', 'failed')])
      const [older] = yield* evidenceOf(ranAffected, [compared('failed', 'older')])

      expect(shared).toMatchObject({ baseline: 'failed', preExisting: true })
      expect(broken).toMatchObject({ baseline: 'passed', preExisting: false })
      expect(older).toMatchObject({ preExisting: false })
      expect(older).not.toHaveProperty('baseline')

      // Neither says the check passed there; only the whole check's own pass does, when none of the tests failed there.
      for (const atBaseline of ['someFailed', 'notAllRan'] as const)
        for (const whole of [[], [row('base', 'failed')], [row('base', 'passed')]]) {
          const [entry] = yield* evidenceOf(ranAffected, [compared(atBaseline), ...whole])

          expect(entry?.preExisting).toBe(false)
          expect(entry?.baseline).toBe(
            atBaseline === 'notAllRan' && whole[0]?.status === 'passed' ? 'passed' : undefined
          )
        }
    })
  )

  it.effect('keeps what a settled verification found of its failure, whatever its evidence says since', () =>
    Effect.gen(function* () {
      const settled = (status: 'passed' | 'failed', found: { readonly baseline?: 'failed' }) => ({
        ...verification,
        resultJson: {
          checks: [{ evidenceId: 'evidence-head', status, preExisting: found.baseline === 'failed', ...found }]
        }
      })

      const readAs = (of: ReturnType<typeof settled>, rows: Parameters<typeof holding>[0]) =>
        Effect.map(verificationChecks(holding(rows), of, 'head', 'base'), ([entry]) => entry)

      const failed = row('head', 'failed')

      expect(yield* readAs(settled('failed', { baseline: 'failed' }), [failed])).toMatchObject({
        baseline: 'failed',
        preExisting: true
      })

      const uncompared = yield* readAs(settled('failed', {}), [failed, row('base', 'failed')])

      expect(uncompared?.preExisting).toBe(false)
      expect(uncompared).not.toHaveProperty('baseline')

      // It found nothing of a failure recorded over its pass.
      expect(yield* readAs(settled('passed', {}), [failed, row('base', 'failed')])).toMatchObject({ preExisting: true })
    })
  )

  it.effect('takes what the whole check showed of the head, but never a part for the whole', () =>
    Effect.gen(function* () {
      const [covered] = yield* evidenceOf(ranAffected, [row('head', 'passed')])
      const [uncovered] = yield* evidenceOf([check], [{ ...affectedRow, status: 'passed' }])

      expect(covered?.head).toMatchObject({ command: check.command, status: 'passed' })
      expect(uncovered?.head).toBeUndefined()
    })
  )
})
