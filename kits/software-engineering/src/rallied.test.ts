import { describe, expect, it } from 'bun:test'
import {
  agent,
  defineLoop,
  mergeFindings,
  testLoop,
  type Finding,
  type MergedFinding,
  type Rebuttal,
  type RebuttalVerdict,
  scriptedFailure,
  type VerifyResult
} from '@kitman-sh/sdk/loop'
import { stepManifests } from '@kitman-sh/sdk/loop/internal'
import { journalEntryBytes, journalEntryMaxBytes } from '@kitman/core/run-journal'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { timedOutAt } from './overload.test-support'
import { DisputeStands, FindingsReturned, Halted, rallied, RoundCap, Settled, Unchanged } from './rallied'
import review from './review'

type Payload = Parameters<typeof rallied>[0]

const Ended = Schema.Union([Settled, DisputeStands, FindingsReturned, RoundCap, Unchanged])

/** Rallies, and gives how the rally ended. */
const rallying = (payload: Partial<Payload>) =>
  defineLoop({
    id: 'rallying',
    title: 'Rallying',
    input: Schema.Struct({}),
    output: Ended,
    agents: { mender: 'implementer' },
    checkout: 'write',
    capabilities: ['agent_work', 'ask', 'call', 'verify'],
    calls: () => [review],
    run: () => rallied({ claims: ['Tests pass'], suggested: [], maxRounds: 3, fixer: 'mender', ...payload })
  })

const targetHead = 'a'.repeat(40)

const upToDate = { status: 'up_to_date', base: targetHead } as const

const synced = {
  'rallied/reviewed/sync': upToDate,
  'rallied/reviewed#2/sync': upToDate,
  'rallied/reviewed#3/sync': upToDate
}

const verified = (revision: string, checks: VerifyResult['checks'], tree = `tree-${revision}`): VerifyResult => ({
  revision,
  tree,
  passed: checks.every(entry => entry.status === 'passed'),
  checks
})

const check = (name: string, status: 'passed' | 'failed', more: Partial<VerifyResult['checks'][number]> = {}) => ({
  name,
  command: `bun run ${name}`,
  status,
  preExisting: false,
  durationMs: 1200,
  evidenceId: `evidence-${name}-${status}`,
  ...more
})

const passing = (revision: string) => verified(revision, [check('test', 'passed')])

const failing = (revision: string, tree?: string) => verified(revision, [check('test', 'failed')], tree)

const merged = (severity: Finding['severity'], file: string, line: number) => ({
  id: `${file}:${line}`,
  severity,
  file,
  line,
  detail: 'Broken',
  seats: ['code-review']
})

const reviewed = (
  findings: readonly MergedFinding[] = [],
  verdicts: readonly RebuttalVerdict[] = [],
  scope: { readonly met: boolean; readonly unmet: readonly string[] } = { met: true, unmet: [] }
) => ({
  summary: 'Reviewed.',
  findings,
  followUps: [],
  verdicts,
  blocking: findings.some(entry => entry.severity !== 'minor'),
  artifactId: 'findings',
  scope
})

const fixed = (rebuttals: readonly Rebuttal[] = []) => ({ summary: 'Fixed', claims: ['Lint passes'], rebuttals })

const blocker = merged('blocker', 'src/a.ts', 1)

const other = merged('major', 'src/b.ts', 2)

const ended = <A>(exit: Exit.Exit<A, unknown>) => (Exit.isSuccess(exit) ? exit.value : Cause.squash(exit.cause))

const rallyOn = (payload: Partial<Payload>, script: Omit<Parameters<typeof testLoop>[1], 'input'>) =>
  Effect.runPromise(testLoop(rallying(payload), { ...script, input: {} }))

describe('rallied', () => {
  it('gives Settled with the head, the round, the findings, the claims and the last Review after a clean round', async () => {
    const run = await rallyOn(
      {},
      {
        outputs: synced,
        verifications: { 'rallied/reviewed/verify': passing('r1') },
        children: { 'rallied/reviewed/review': reviewed([merged('minor', 'src/a.ts', 3)]) }
      }
    )

    expect(ended(run.result)).toEqual(
      new Settled({
        head: passing('r1'),
        round: 1,
        settled: { open: [merged('minor', 'src/a.ts', 3)], withdrawn: [], standing: [] },
        scope: { met: true, unmet: [] },
        review: 'rallied/reviewed/review',
        claims: ['Tests pass'],
        conflicts: [],
        outOfScope: [],
        blockingCounts: [0]
      })
    )
    expect(run.childLaunches).toEqual([
      {
        step: 'rallied/reviewed/review',
        loop: 'review',
        input: { base: targetHead, head: 'r1', round: 1, claims: ['Tests pass'] }
      }
    ])
  })

  it('fixes nothing when the checks that only timed out on an overloaded Runner pass alone', async () => {
    const regression = { name: 'regression', command: 'bun test src/regression.test.ts' }
    const suggested = (status: 'passed' | 'failed') => check('regression', status, { suggested: true })

    const run = await rallyOn(
      { extra: [regression, { name: 'other', command: 'bun test src/other.test.ts' }] },
      {
        outputs: synced,
        verifications: {
          'rallied/reviewed/verify': timedOutAt(
            60,
            verified('r1', [check('lint', 'passed'), check('test', 'failed'), suggested('failed')])
          ),
          'rallied/reviewed/verify-alone': verified('r1', [
            check('lint', 'passed'),
            check('test', 'passed'),
            suggested('passed')
          ])
        },
        children: { 'rallied/reviewed/review': reviewed() }
      }
    )

    expect(ended(run.result)).toMatchObject({
      _tag: 'Settled',
      round: 1,
      head: { passed: true, checks: [{ name: 'lint' }, { name: 'test', status: 'passed' }, { name: 'regression' }] }
    })
    expect(run.verifyLaunches[1]).toEqual({
      ...run.verifyLaunches[0],
      step: 'rallied/reviewed/verify-alone',
      revision: 'r1',
      rerunFailed: true,
      resourceClass: 'exclusive'
    })
  })

  it('runs nothing again when the checks that only timed out do so on the baseline too', async () => {
    const run = await rallyOn(
      {},
      {
        outputs: synced,
        verifications: {
          'rallied/reviewed/verify': timedOutAt(60, {
            ...verified('r1', [check('test', 'failed', { preExisting: true })]),
            passed: true
          })
        },
        children: { 'rallied/reviewed/review': reviewed() }
      }
    )

    expect(ended(run.result)).toMatchObject({ _tag: 'Settled', round: 1 })
    expect(run.verifyLaunches).toHaveLength(1)
  })

  it("reviews an earlier review's findings as a fix, against the base, target, Outcome and extra checks it is given", async () => {
    const regression = { name: 'regression', command: 'bun test src/regression.test.ts' }

    const run = await rallyOn(
      {
        base: 'harness',
        target: 'release/next',
        outcome: 'bug',
        extra: [regression],
        reviewed: 'r0',
        earlier: [blocker]
      },
      {
        outputs: { 'rallied/reviewed/sync': upToDate },
        verifications: { 'rallied/reviewed/verify': passing('r1') },
        children: { 'rallied/reviewed/review': reviewed() }
      }
    )

    expect(ended(run.result)).toBeInstanceOf(Settled)
    expect(run.agentLaunches).toMatchObject([
      { step: 'rallied/reviewed/sync', agent: 'implementer', mergeTarget: 'release/next' }
    ])
    expect(run.verifyLaunches).toMatchObject([{ step: 'rallied/reviewed/verify', tier: 'inner', extra: [regression] }])
    expect(run.childLaunches[0]?.input).toEqual({
      base: 'harness',
      head: 'r1',
      round: 1,
      outcome: 'bug',
      reviewed: 'r0',
      earlier: [blocker],
      claims: ['Tests pass']
    })
  })

  it('numbers reviews and fixes from firstRound when declared', async () => {
    const run = await rallyOn(
      { firstRound: 3, maxRounds: 2 },
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed() },
        verifications: {
          'rallied/reviewed/verify': passing('r1'),
          'rallied/reviewed#2/verify': passing('r2')
        },
        children: {
          'rallied/reviewed/review': reviewed([blocker]),
          'rallied/reviewed#2/review': reviewed()
        }
      }
    )

    expect(ended(run.result)).toMatchObject({ _tag: 'Settled', round: 2 })
    expect(run.childLaunches.map(launch => launch.input)).toMatchObject([{ round: 3 }, { round: 4 }])
    expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.round).toBe(4)
  })

  describe('when the checkout lacks the runner of its reproducing check (KIT-1238)', () => {
    const reproducing = { name: 'regression', command: "vitest run src/a.test.ts -t 'keeps the currency'" }

    const regression = (status: 'passed' | 'failed', more = {}) =>
      check(reproducing.name, status, { command: reproducing.command, suggested: true, ...more })

    const lacking = regression('failed', {
      outputTail: 'bash: line 1: vitest: command not found',
      notStarted: true,
      couldNotStart: true
    })

    const given = { reproducing, extra: [reproducing] }

    it('has the head reviewed with what every check showed once set up, asking again when the setup fails', async () => {
      const other = { name: 'other', command: 'vitest run src/b.test.ts' }
      const suggested = [{ name: 'test', command: 'npm test' }]

      const run = await rallyOn(
        { reproducing, extra: [reproducing, other], suggested },
        {
          outputs: synced,
          answers: { 'rallied/reviewed/setUp/ask': 'run_again', 'rallied/reviewed/setUp#2/ask': 'run_again' },
          verifications: {
            'rallied/reviewed/verify': verified('r1', [check('test', 'failed'), lacking]),
            'rallied/reviewed/setUp/verify': scriptedFailure('`npm ci` failed'),
            'rallied/reviewed/setUp#2/verify': verified('r1', [check('test', 'passed'), regression('passed')])
          },
          children: { 'rallied/reviewed/review': reviewed() }
        }
      )

      expect(ended(run.result)).toMatchObject({
        _tag: 'Settled',
        head: { passed: true, checks: [check('test', 'passed'), regression('passed')] },
        reproducing
      })
      expect(run.questions[1]?.prompt).toContain('`npm ci` failed')
      expect(run.verifyLaunches.slice(1)).toMatchObject([
        {
          step: 'rallied/reviewed/setUp/verify',
          tier: 'inner',
          revision: 'r1',
          suggested,
          extra: [reproducing, other]
        },
        {
          step: 'rallied/reviewed/setUp#2/verify',
          tier: 'inner',
          revision: 'r1',
          suggested,
          extra: [reproducing, other]
        }
      ])
      expect(run.verifyLaunches[1]).not.toHaveProperty('checks')
      expect(run.childLaunches[0]?.input).not.toHaveProperty('failing')
    })

    it('keeps what the other checks showed once set up when the test then has to be re-bound', async () => {
      const moved = { ...reproducing, command: "vitest run src/b.test.ts -t 'keeps the currency'" }

      const run = await rallyOn(given, {
        outputs: { ...synced, 'rallied/reviewed/relocate': { command: moved.command, workingDirectory: '.' } },
        answers: { 'rallied/reviewed/setUp/ask': 'run_again' },
        verifications: {
          'rallied/reviewed/verify': verified('r1', [check('test', 'failed'), lacking]),
          'rallied/reviewed/setUp/verify': verified('r1', [
            check('test', 'passed'),
            regression('failed', { outputTail: 'No test files found', notStarted: true })
          ]),
          'rallied/reviewed/verify-rebound': verified('r1', [regression('passed', { command: moved.command })])
        },
        children: { 'rallied/reviewed/review': reviewed() }
      })

      expect(ended(run.result)).toMatchObject({
        _tag: 'Settled',
        head: { passed: true, checks: [check('test', 'passed'), regression('passed', { command: moved.command })] },
        reproducing: moved
      })
    })

    it('keeps a fix, asking a person and not the fixer to re-bind it', async () => {
      const run = await rallyOn(given, {
        outputs: { ...synced, 'rallied/fixed/fix': fixed() },
        answers: { 'rallied/reviewed#2/setUp/ask': 'run_again' },
        verifications: {
          'rallied/reviewed/verify': verified('r1', [regression('passed')]),
          'rallied/reviewed#2/verify': verified('r2', [lacking]),
          'rallied/reviewed#2/setUp/verify': verified('r2', [regression('passed')])
        },
        children: { 'rallied/reviewed/review': reviewed([blocker]), 'rallied/reviewed#2/review': reviewed() }
      })

      expect(ended(run.result)).toMatchObject({ _tag: 'Settled', round: 2, head: { revision: 'r2' } })
      expect(run.verifyLaunches.map(launch => launch.step)).not.toContain('rallied/fixed/reproducing')
      expect(run.questions.map(question => question.step)).toEqual(['rallied/reviewed#2/setUp/ask'])
      expect(run.agentLaunches.map(launch => launch.step)).not.toContain('rallied/fixed/relocate')
    })

    it('stops with check_not_started when a person answers stop', async () => {
      const run = await rallyOn(given, {
        outputs: synced,
        answers: { 'rallied/reviewed/setUp/ask': 'stop' },
        verifications: { 'rallied/reviewed/verify': verified('r1', [check('test', 'failed'), lacking]) }
      })

      expect(ended(run.result)).toMatchObject({ code: 'check_not_started' })
      expect(run.questions[0]?.decision?.options?.map(option => option.id)).toEqual(['run_again', 'stop'])
      expect(run.questions[0]?.decision?.unanswered).toEqual({ waits: true })
    })
  })

  describe('on a head the Runner names', () => {
    const headed = (head: string) => ({ ...upToDate, head })

    const namedHeads = {
      'rallied/reviewed/sync': headed('r1'),
      'rallied/reviewed#2/sync': headed('r2'),
      'rallied/fixed/fix': fixed()
    }

    it('verifies and reviews that commit side by side, telling Review that the checks still run', async () => {
      const run = await rallyOn(
        {},
        {
          outputs: namedHeads,
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': reviewed() }
        }
      )

      expect(ended(run.result)).toMatchObject({ _tag: 'Settled', round: 1, head: { revision: 'r1' } })
      expect(run.verifyLaunches).toEqual([
        { step: 'rallied/reviewed/verify', tier: 'inner', revision: 'r1', changedSince: targetHead }
      ])
      expect(run.childLaunches.map(launch => launch.input)).toEqual([
        { base: targetHead, head: 'r1', round: 1, claims: ['Tests pass'], verifying: true }
      ])
    })

    it('fixes a failing check and what Review found in one round', async () => {
      const run = await rallyOn(
        {},
        {
          outputs: namedHeads,
          verifications: { 'rallied/reviewed/verify': failing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
          children: { 'rallied/reviewed/review': reviewed([blocker]), 'rallied/reviewed#2/review': reviewed() }
        }
      )

      expect(ended(run.result)).toMatchObject({ _tag: 'Settled', round: 2, head: { revision: 'r2' } })
      const fixes = run.agentLaunches.filter(launch => launch.step.endsWith('/fix'))

      expect(fixes).toHaveLength(1)
      expect(fixes[0]?.prompt).toContain('check: test')
      expect(fixes[0]?.prompt).toContain(blocker.id)
    })

    it('lets Review end before the round fails as its checks could not run', async () => {
      const run = await rallyOn(
        {},
        {
          outputs: namedHeads,
          verifications: { 'rallied/reviewed/verify': scriptedFailure('No Runner') },
          children: { 'rallied/reviewed/review': reviewed([blocker]) }
        }
      )

      expect(Exit.isFailure(run.result)).toBe(true)
      expect(run.childLaunches.map(launch => launch.step)).toEqual(['rallied/reviewed/review'])
    })

    it('reviews no head that is the base', async () => {
      const run = await rallyOn(
        {},
        {
          outputs: { 'rallied/reviewed/sync': headed(targetHead) },
          verifications: { 'rallied/reviewed/verify': passing(targetHead) }
        }
      )

      expect(ended(run.result)).toEqual(new Unchanged({ head: passing(targetHead), reverted: false }))
      expect(run.childLaunches).toEqual([])
    })

    it('waits for the checks of a head it reviewed already, and reviews it no more when they show the same', async () => {
      const run = await rallyOn(
        {},
        {
          outputs: {
            ...namedHeads,
            'rallied/reviewed#2/sync': headed('r1'),
            'rallied/fixed/fix': fixed([{ findingId: 'check: test', reason: 'Flaky' }])
          },
          verifications: { 'rallied/reviewed/verify': failing('r1'), 'rallied/reviewed#2/verify': failing('r1') },
          children: { 'rallied/reviewed/review': reviewed() }
        }
      )

      expect(ended(run.result)).toMatchObject({ _tag: 'FindingsReturned' })
      expect(run.childLaunches).toHaveLength(1)
    })
  })

  it('gives Unchanged with no review when the first head is the base', async () => {
    const run = await rallyOn(
      {},
      { outputs: synced, verifications: { 'rallied/reviewed/verify': passing(targetHead) } }
    )

    expect(ended(run.result)).toEqual(new Unchanged({ head: passing(targetHead), reverted: false }))
    expect(run.childLaunches).toEqual([])
  })

  it('gives Unchanged as reverted, with no second review, when a fix resets the head to the base', async () => {
    const run = await rallyOn(
      {},
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed() },
        verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing(targetHead) },
        children: { 'rallied/reviewed/review': reviewed([blocker]) }
      }
    )

    expect(ended(run.result)).toEqual(new Unchanged({ head: passing(targetHead), reverted: true }))
    expect(run.childLaunches).toHaveLength(1)
  })

  it('gives Unchanged as not reverted when firstRound > 1 and the first head is the base', async () => {
    const run = await rallyOn(
      { firstRound: 3 },
      { outputs: synced, verifications: { 'rallied/reviewed/verify': passing(targetHead) } }
    )

    expect(ended(run.result)).toEqual(new Unchanged({ head: passing(targetHead), reverted: false }))
    expect(run.childLaunches).toEqual([])
  })

  it('gives Unchanged as reverted when firstRound > 1 and a fix resets the head to the base', async () => {
    const run = await rallyOn(
      { firstRound: 3 },
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed() },
        verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing(targetHead) },
        children: { 'rallied/reviewed/review': reviewed([blocker]) }
      }
    )

    expect(ended(run.result)).toEqual(new Unchanged({ head: passing(targetHead), reverted: true }))
    expect(run.childLaunches.map(launch => launch.input)).toMatchObject([{ round: 3 }])
    expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.round).toBe(4)
  })

  it('has the fixer fix, reviews the fix, and settles on the head last reviewed, with no code changed after it', async () => {
    const run = await rallyOn(
      {},
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed() },
        verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
        children: { 'rallied/reviewed/review': reviewed([blocker]), 'rallied/reviewed#2/review': reviewed() }
      }
    )

    expect(ended(run.result)).toMatchObject({
      _tag: 'Settled',
      round: 2,
      head: { revision: 'r2' },
      review: 'rallied/reviewed#2/review',
      claims: ['Tests pass', 'Lint passes']
    })
    expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.prompt).toContain(
      '`src/a.ts:1` Broken'
    )
    expect(run.childLaunches[1]?.input).toMatchObject({ head: 'r2', reviewed: 'r1', earlier: [blocker] })
    expect(run.steps.map(entry => entry.name).filter(name => name.startsWith('rallied/'))).toEqual([
      'rallied/reviewed/sync',
      'rallied/reviewed/verify',
      'rallied/reviewed/review',
      'rallied/fixed/fix',
      'rallied/reviewed#2/sync',
      'rallied/reviewed#2/verify',
      'rallied/reviewed#2/review'
    ])
  })

  it('tells the fixer its guidance before the findings', async () => {
    const run = await rallyOn(
      { guidance: 'Keep the gain.' },
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed() },
        verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
        children: { 'rallied/reviewed/review': reviewed([blocker]), 'rallied/reviewed#2/review': reviewed() }
      }
    )

    expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.prompt).toStartWith('Keep the gain.')
  })

  it('reviews a head the caller verified as it is, merging no target in, and needs a base then', async () => {
    const script = { outputs: {}, children: { 'rallied/reviewed/review': reviewed() } }
    const based = await rallyOn({ verified: passing('r1'), base: 'harness' }, script)

    expect(ended(based.result)).toMatchObject({ _tag: 'Settled', head: { revision: 'r1' }, conflicts: [] })
    expect(based.steps.map(entry => entry.name)).toEqual(['rallied/reviewed/review'])
    expect(based.childLaunches[0]?.input).toMatchObject({ base: 'harness', head: 'r1' })

    const unbased = await rallyOn({ verified: passing('r1') }, script)

    expect(ended(unbased.result)).toMatchObject({ _tag: 'BaseUnpinned' })
  })

  it('reviews the head `afterFix` verified as it is, and merges and verifies itself when it gives none', async () => {
    const script = {
      outputs: { ...synced, 'rallied/fixed/fix': fixed() },
      verifications: { 'rallied/reviewed/verify': passing('r1') },
      children: { 'rallied/reviewed/review': reviewed([blocker]), 'rallied/reviewed#2/review': reviewed() }
    }

    const given = await rallyOn({ base: 'harness', afterFix: Effect.succeed(passing('r2')) }, script)

    expect(ended(given.result)).toMatchObject({ _tag: 'Settled', round: 2, head: { revision: 'r2' } })
    expect(given.steps.map(entry => entry.name)).toEqual([
      'rallied/reviewed/sync',
      'rallied/reviewed/verify',
      'rallied/reviewed/review',
      'rallied/fixed/fix',
      'rallied/reviewed#2/review'
    ])

    const none = await rallyOn(
      { base: 'harness', afterFix: Effect.void },
      { ...script, verifications: { ...script.verifications, 'rallied/reviewed#2/verify': passing('r3') } }
    )

    expect(ended(none.result)).toMatchObject({ _tag: 'Settled', round: 2, head: { revision: 'r3' } })
  })

  describe('fixing only what blocks', () => {
    const summary = { summary: 'Fixed' }
    const threeRounds = { fixes: 'blocking', maxRounds: 3 } as const

    const verifications = {
      'rallied/reviewed/verify': passing('r1'),
      'rallied/reviewed#2/verify': passing('r2'),
      'rallied/reviewed#3/verify': passing('r3')
    }

    const outputs = { ...synced, 'rallied/fixed/fix': summary, 'rallied/fixed#2/fix': summary }

    it('settles with an unmet part of the Task only reported, in its scope', async () => {
      const run = await rallyOn(threeRounds, {
        outputs,
        verifications,
        children: { 'rallied/reviewed/review': { ...reviewed(), scope: { met: false, unmet: ['Criterion B'] } } }
      })

      expect(ended(run.result)).toMatchObject({
        _tag: 'Settled',
        round: 1,
        settled: { open: [] },
        scope: { unmet: ['Criterion B'] }
      })
    })

    it('gives a returning finding every fix until the cap, and none after it', async () => {
      const run = await rallyOn(threeRounds, {
        outputs,
        verifications,
        children: {
          'rallied/reviewed/review': reviewed([blocker]),
          'rallied/reviewed#2/review': reviewed([blocker]),
          'rallied/reviewed#3/review': reviewed([blocker])
        }
      })

      expect(ended(run.result)).toMatchObject({ _tag: 'RoundCap', round: 3, settled: { open: [blocker] } })
      expect(run.agentLaunches.filter(launch => launch.step.endsWith('/fix'))).toHaveLength(2)
      expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.prompt).toBe(
        'The review found these. Fix each.\n\n- src/a.ts:1: Broken'
      )
    })

    it('gives a check that still fails on an unchanged tree every fix until the cap', async () => {
      const run = await rallyOn(threeRounds, {
        outputs,
        verifications: {
          'rallied/reviewed/verify': failing('r1', 'tree'),
          'rallied/reviewed#2/verify': failing('r1', 'tree'),
          'rallied/reviewed#3/verify': failing('r1', 'tree')
        },
        children: {
          'rallied/reviewed/review': reviewed(),
          'rallied/reviewed#2/review': reviewed(),
          'rallied/reviewed#3/review': reviewed()
        }
      })

      expect(ended(run.result)).toMatchObject({ _tag: 'RoundCap', round: 3 })
      expect(run.childLaunches).toHaveLength(3)
    })
  })

  it('gives DisputeStands when the reviewers reject a rebuttal', async () => {
    const rebuttal = { findingId: blocker.id, reason: 'Checked above' }

    const run = await rallyOn(
      {},
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed([rebuttal]) },
        verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r1') },
        children: {
          'rallied/reviewed/review': reviewed([blocker]),
          'rallied/reviewed#2/review': reviewed([blocker], [{ findingId: blocker.id, accepted: false }])
        }
      }
    )

    expect(ended(run.result)).toMatchObject({
      _tag: 'DisputeStands',
      round: 2,
      settled: { open: [], standing: [{ finding: blocker, rebuttal }] }
    })
    expect(run.childLaunches[1]?.input).toMatchObject({ rebuttals: [rebuttal] })
  })

  it('settles when the reviewers accept the rebuttal', async () => {
    const run = await rallyOn(
      {},
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed([{ findingId: blocker.id, reason: 'Checked above' }]) },
        verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r1') },
        children: {
          'rallied/reviewed/review': reviewed([blocker]),
          'rallied/reviewed#2/review': reviewed([blocker], [{ findingId: blocker.id, accepted: true }])
        }
      }
    )

    expect(ended(run.result)).toMatchObject({ _tag: 'Settled', settled: { withdrawn: [{ finding: blocker }] } })
  })

  it('settles only the rebutted one of two findings on a page, for the rounds after it too', async () => {
    const clipped = (name: string): Finding => ({
      severity: 'major',
      subject: {
        kind: 'surface',
        surface: 'web',
        target: 'settings',
        variant: 'phone-dark',
        check: 'judged',
        defect: { kind: 'clipping', element: { role: 'button', name } }
      },
      detail: `${name} is clipped`,
      basis: 'rule',
      cites: 'docs/ui.md: no clipped labels'
    })

    const raised = mergeFindings({ look: [clipped('Save'), clipped('Cancel')] })
    const [save, cancel] = raised

    if (save === undefined || cancel === undefined) throw new Error('Two defects on one page merged into one')

    const run = await rallyOn(
      {},
      {
        outputs: {
          ...synced,
          'rallied/fixed/fix': fixed([{ findingId: save.id, reason: 'It scrolls' }]),
          'rallied/fixed#2/fix': fixed()
        },
        verifications: {
          'rallied/reviewed/verify': passing('r1'),
          'rallied/reviewed#2/verify': failing('r2'),
          'rallied/reviewed#3/verify': passing('r3')
        },
        children: {
          'rallied/reviewed/review': reviewed(raised),
          'rallied/reviewed#2/review': reviewed([cancel], [{ findingId: save.id, accepted: true }]),
          'rallied/reviewed#3/review': reviewed(raised)
        }
      }
    )

    expect(run.childLaunches[2]?.input).toMatchObject({ earlier: [cancel] })
    expect(ended(run.result)).toMatchObject({
      _tag: 'RoundCap',
      round: 3,
      settled: { open: [cancel], withdrawn: [], standing: [] }
    })
  })

  it('gives FindingsReturned when a round repeats the last blockers', async () => {
    const run = await rallyOn(
      {},
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed() },
        verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
        children: { 'rallied/reviewed/review': reviewed([blocker]), 'rallied/reviewed#2/review': reviewed([blocker]) }
      }
    )

    expect(ended(run.result)).toMatchObject({ _tag: 'FindingsReturned', round: 2, settled: { open: [blocker] } })
  })

  it('gives FindingsReturned with no second review when a fix rebuts a failing check and leaves the tree as it was', async () => {
    const run = await rallyOn(
      {},
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed([{ findingId: 'check: test', reason: 'Flaky' }]) },
        verifications: {
          'rallied/reviewed/verify': failing('r1', 'tree'),
          'rallied/reviewed#2/verify': failing('r2', 'tree')
        },
        children: { 'rallied/reviewed/review': reviewed() }
      }
    )

    expect(ended(run.result)).toMatchObject({
      _tag: 'FindingsReturned',
      round: 1,
      lastRound: 2,
      head: { revision: 'r2' },
      review: 'rallied/reviewed/review',
      scope: { met: true },
      claims: ['Tests pass', 'Lint passes', 'Rebutted check: test: Flaky']
    })
    expect(run.childLaunches).toHaveLength(1)
    expect(run.childLaunches[0]?.input).toMatchObject({ failing: ['test'] })
  })

  it.each([
    { what: 'settles on a check that passes now', again: passing('r2').checks, tag: 'Settled' },
    {
      what: 'tells Review of a test skipped since',
      again: [check('test', 'failed', { newNotRun: ['it caches'] })],
      tag: 'FindingsReturned'
    },
    {
      what: 'shows the fixer another check that fails now',
      again: [check('test', 'failed'), check('lint', 'failed')],
      tag: 'RoundCap'
    }
  ])('reviews an unchanged tree again when its evidence changed, and $what', async ({ again, tag }) => {
    const run = await rallyOn(
      { maxRounds: 2 },
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed() },
        verifications: {
          'rallied/reviewed/verify': failing('r1', 'tree'),
          'rallied/reviewed#2/verify': verified('r2', again, 'tree')
        },
        children: { 'rallied/reviewed/review': reviewed(), 'rallied/reviewed#2/review': reviewed() }
      }
    )

    expect(ended(run.result)).toMatchObject({ _tag: tag, round: 2, head: { revision: 'r2' } })
    expect(run.childLaunches).toHaveLength(2)
  })

  it('reviews an unchanged tree again while a code finding is open, so an unfixed one is not left unjudged', async () => {
    const run = await rallyOn(
      {},
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed() },
        verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r1') },
        children: { 'rallied/reviewed/review': reviewed([blocker]), 'rallied/reviewed#2/review': reviewed() }
      }
    )

    expect(ended(run.result)).toMatchObject({ _tag: 'Settled', round: 2 })
    expect(run.childLaunches).toHaveLength(2)
  })

  it('reviews an unchanged tree again when a fix rebuts a finding, with only a check blocking', async () => {
    const minor = merged('minor', 'src/a.ts', 3)
    const rebuttal = { findingId: minor.id, reason: 'Intended' }

    const run = await rallyOn(
      {},
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed([rebuttal]) },
        verifications: {
          'rallied/reviewed/verify': failing('r1', 'tree'),
          'rallied/reviewed#2/verify': failing('r2', 'tree')
        },
        children: {
          'rallied/reviewed/review': reviewed([minor]),
          'rallied/reviewed#2/review': reviewed([minor], [{ findingId: minor.id, accepted: true }])
        }
      }
    )

    expect(ended(run.result)).toMatchObject({ _tag: 'FindingsReturned', round: 2 })
    expect(run.childLaunches[1]?.input).toMatchObject({ rebuttals: [rebuttal] })
  })

  it('runs on past a dispute to show the fixer a check it has not seen, and stands on the dispute it does not repeat', async () => {
    const rebuttal = { findingId: blocker.id, reason: 'Checked above' }
    const rejected = reviewed([blocker], [{ findingId: blocker.id, accepted: false }])

    const run = await rallyOn(
      {},
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed([rebuttal]), 'rallied/fixed#2/fix': fixed() },
        verifications: {
          'rallied/reviewed/verify': passing('r1'),
          'rallied/reviewed#2/verify': failing('r2'),
          'rallied/reviewed#3/verify': passing('r3')
        },
        children: {
          'rallied/reviewed/review': reviewed([blocker]),
          'rallied/reviewed#2/review': rejected,
          'rallied/reviewed#3/review': rejected
        }
      }
    )

    expect(ended(run.result)).toMatchObject({ _tag: 'DisputeStands', round: 3 })
    expect(run.childLaunches[2]?.input).toMatchObject({ rebuttals: [rebuttal], earlier: [blocker] })
  })

  it('gives FindingsReturned when only the check the rally ran on past a dispute for is left', async () => {
    const run = await rallyOn(
      {},
      {
        outputs: {
          ...synced,
          'rallied/fixed/fix': fixed([{ findingId: blocker.id, reason: 'Checked above' }]),
          'rallied/fixed#2/fix': fixed([{ findingId: blocker.id, reason: 'Checked in the caller' }])
        },
        verifications: {
          'rallied/reviewed/verify': passing('r1'),
          'rallied/reviewed#2/verify': failing('r2'),
          'rallied/reviewed#3/verify': failing('r3')
        },
        children: {
          'rallied/reviewed/review': reviewed([blocker]),
          'rallied/reviewed#2/review': reviewed([blocker], [{ findingId: blocker.id, accepted: false }]),
          'rallied/reviewed#3/review': reviewed([blocker], [{ findingId: blocker.id, accepted: true }])
        }
      }
    )

    expect(ended(run.result)).toMatchObject({ _tag: 'FindingsReturned', round: 3 })
  })

  it('stops at the round cap with a check the fixer has not seen', async () => {
    const run = await rallyOn(
      { maxRounds: 1 },
      {
        outputs: synced,
        verifications: { 'rallied/reviewed/verify': failing('r1') },
        children: { 'rallied/reviewed/review': reviewed() }
      }
    )

    expect(ended(run.result)).toMatchObject({ _tag: 'RoundCap', round: 1, settled: { open: [{ id: 'check: test' }] } })
  })

  it('gives RoundCap, not FindingsReturned, when a check fails again in the last round with output the fixer has not seen', async () => {
    const broken = (revision: string, outputTail: string) =>
      verified(revision, [check('test', 'failed', { outputTail })])

    const run = await rallyOn(
      { maxRounds: 2 },
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed() },
        verifications: {
          'rallied/reviewed/verify': broken('r1', 'expected 1, got 2'),
          'rallied/reviewed#2/verify': broken('r2', 'expected 1, got 3')
        },
        children: { 'rallied/reviewed/review': reviewed(), 'rallied/reviewed#2/review': reviewed() }
      }
    )

    expect(ended(run.result)).toMatchObject({ _tag: 'RoundCap', round: 2 })
  })

  it('verifies with the suggested checks', async () => {
    const run = await rallyOn(
      { suggested: [{ name: 'unit', command: 'bun test' }] },
      { outputs: synced, children: { 'rallied/reviewed/review': reviewed() } }
    )

    expect(ended(run.result)).toMatchObject({ head: { checks: [{ name: 'unit', suggested: true }] } })
  })

  it('tells Review which tests never ran', async () => {
    const run = await rallyOn(
      {},
      {
        outputs: synced,
        verifications: {
          'rallied/reviewed/verify': verified('r1', [check('unit', 'passed', { newNotRun: ['it caches'] })])
        },
        children: { 'rallied/reviewed/review': reviewed() }
      }
    )

    expect(run.childLaunches[0]?.input).toMatchObject({ notRun: [expect.stringContaining('it caches')] })
  })

  it('shows the fixer what failing checks printed, and leaves it out of the result, so no number of them overfills its journal entry', async () => {
    const outputTail = 'x'.repeat(8000)
    const checks = Array.from({ length: 31 }, (_, index) => check(`check-${index}`, 'failed', { outputTail }))

    const run = await rallyOn(
      { maxRounds: 2 },
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed() },
        verifications: {
          'rallied/reviewed/verify': verified('r1', checks),
          'rallied/reviewed#2/verify': verified('r2', checks)
        },
        children: { 'rallied/reviewed/review': reviewed(), 'rallied/reviewed#2/review': reviewed() }
      }
    )

    const result = ended(run.result)

    expect(result).toMatchObject({ _tag: 'FindingsReturned', round: 2, head: { revision: 'r2' } })
    expect(JSON.stringify(result)).not.toContain(outputTail)
    expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.prompt).toContain(outputTail)
    const entry = run.journal.activities['step/rallied/1']

    expect(entry).toBeDefined()
    expect(journalEntryBytes(entry ?? null)).toBeLessThan(journalEntryMaxBytes / 4)
  })

  it('leaves what checks printed out of the result when a fix leaves the tree as it was', async () => {
    const outputTail = 'expected 1, got 2'
    const broken = (revision: string) => verified(revision, [check('test', 'failed', { outputTail })], 'tree')

    const run = await rallyOn(
      {},
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed() },
        verifications: { 'rallied/reviewed/verify': broken('r1'), 'rallied/reviewed#2/verify': broken('r2') },
        children: { 'rallied/reviewed/review': reviewed() }
      }
    )

    expect(ended(run.result)).toMatchObject({ _tag: 'FindingsReturned', head: { revision: 'r2' } })
    expect(JSON.stringify(ended(run.result))).not.toContain(outputTail)
  })

  it('has the fixer mend a check that fails with output they have not seen, though a fix left the tree as it was', async () => {
    const broken = (revision: string, outputTail: string) =>
      verified(revision, [check('test', 'failed', { outputTail })], 'tree')

    const run = await rallyOn(
      {},
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed(), 'rallied/fixed#2/fix': fixed() },
        verifications: {
          'rallied/reviewed/verify': broken('r1', 'expected 1, got 2'),
          'rallied/reviewed#2/verify': broken('r2', 'expected 1, got 3'),
          'rallied/reviewed#3/verify': broken('r3', 'expected 1, got 2')
        },
        children: { 'rallied/reviewed/review': reviewed(), 'rallied/reviewed#2/review': reviewed() }
      }
    )

    expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed#2/fix')?.prompt).toContain('got 3')
    expect(ended(run.result)).toMatchObject({ _tag: 'FindingsReturned', round: 2, head: { revision: 'r3' } })
  })

  it('has the fixer mend a check that fails with what another check printed before, though a fix left the tree as it was', async () => {
    const broken = (revision: string, unit: string, history: string) =>
      verified(
        revision,
        [
          check('unit', 'failed', { command: 'bun run test', outputTail: unit }),
          check('history', 'failed', { command: 'bun run test', outputTail: history })
        ],
        'tree'
      )

    const run = await rallyOn(
      {},
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed(), 'rallied/fixed#2/fix': fixed() },
        verifications: {
          'rallied/reviewed/verify': broken('r1', 'timed out', 'forked'),
          'rallied/reviewed#2/verify': broken('r2', 'timed out', 'timed out'),
          'rallied/reviewed#3/verify': broken('r3', 'timed out', 'timed out')
        },
        children: { 'rallied/reviewed/review': reviewed(), 'rallied/reviewed#2/review': reviewed() }
      }
    )

    expect(run.agentLaunches.map(launch => launch.step)).toContain('rallied/fixed#2/fix')
    expect(ended(run.result)).toMatchObject({ _tag: 'FindingsReturned', round: 2, head: { revision: 'r3' } })
  })

  it('gives RoundCap when blockers are left in the last round, and fixes nothing after its review', async () => {
    const run = await rallyOn(
      { maxRounds: 2 },
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed() },
        verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
        children: { 'rallied/reviewed/review': reviewed([blocker]), 'rallied/reviewed#2/review': reviewed([other]) }
      }
    )

    expect(ended(run.result)).toMatchObject({ _tag: 'RoundCap', round: 2, settled: { open: [other] } })
    expect(run.steps.at(-1)?.name).toBe('rallied/reviewed#2/review')
  })

  it('sends a part of the scope the reviewer found not done back to the fixer', async () => {
    const run = await rallyOn(
      {},
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed() },
        verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
        children: {
          'rallied/reviewed/review': reviewed([], [], { met: false, unmet: ['Docs'] }),
          'rallied/reviewed#2/review': reviewed()
        }
      }
    )

    expect(ended(run.result)).toMatchObject({ _tag: 'Settled', round: 2, scope: { met: true, unmet: [] } })
    expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.prompt).toContain('scope: Docs')
    expect(run.childLaunches[1]?.input).not.toHaveProperty('earlier')
  })

  it('names the rounds that could not merge the target in since the last that could', async () => {
    const conflict = {
      status: 'conflict',
      files: ['src/a.ts'],
      reason: 'Both sides moved it',
      base: targetHead
    } as const

    const run = await rallyOn(
      {},
      {
        outputs: {
          'rallied/reviewed/sync': conflict,
          'rallied/reviewed#2/sync': upToDate,
          'rallied/reviewed#3/sync': conflict,
          'rallied/fixed/fix': fixed(),
          'rallied/fixed#2/fix': fixed()
        },
        verifications: {
          'rallied/reviewed/verify': passing('r1'),
          'rallied/reviewed#2/verify': passing('r2'),
          'rallied/reviewed#3/verify': passing('r3')
        },
        children: {
          'rallied/reviewed/review': reviewed([blocker]),
          'rallied/reviewed#2/review': reviewed([other]),
          'rallied/reviewed#3/review': reviewed()
        }
      }
    )

    expect(ended(run.result)).toMatchObject({
      _tag: 'Settled',
      conflicts: ['Could not merge the target branch in round 3: src/a.ts (Both sides moved it)']
    })
  })

  it('keeps a round that could not merge the target in when the next reviews a head with no merge', async () => {
    const run = await rallyOn(
      { base: 'harness', afterFix: Effect.succeed(passing('r2')) },
      {
        outputs: {
          'rallied/reviewed/sync': { status: 'conflict', files: ['src/a.ts'], reason: 'Both moved', base: targetHead },
          'rallied/fixed/fix': fixed()
        },
        verifications: { 'rallied/reviewed/verify': passing('r1') },
        children: { 'rallied/reviewed/review': reviewed([blocker]), 'rallied/reviewed#2/review': reviewed() }
      }
    )

    expect(ended(run.result)).toMatchObject({
      _tag: 'Settled',
      conflicts: ['Could not merge the target branch in round 1: src/a.ts (Both moved)']
    })
  })

  it('fails with BaseUnpinned when neither the caller nor the Runner gives a base', async () => {
    const run = await rallyOn({}, { outputs: { 'rallied/reviewed/sync': { status: 'up_to_date' } } })

    expect(ended(run.result)).toMatchObject({ _tag: 'BaseUnpinned' })
    expect(run.childLaunches).toEqual([])
  })

  it('runs `afterFix` after each fix and before its review, its Steps named under a visit of their own, and once across a replay', async () => {
    const checking = agent('mender')('remeasure', { prompt: 'Measure it again', output: Schema.Struct({}) })

    const script = {
      outputs: {
        ...synced,
        'rallied/fixed/fix': fixed(),
        'rallied/fixed#2/fix': fixed(),
        'rallied/afterFix/remeasure': {},
        'rallied/afterFix#2/remeasure': {}
      },
      verifications: {
        'rallied/reviewed/verify': passing('r1'),
        'rallied/reviewed#2/verify': passing('r2'),
        'rallied/reviewed#3/verify': passing('r3')
      },
      children: {
        'rallied/reviewed/review': reviewed([blocker]),
        'rallied/reviewed#2/review': reviewed([other]),
        'rallied/reviewed#3/review': reviewed()
      }
    }

    const run = await rallyOn({ afterFix: Effect.asVoid(checking) }, script)

    expect(ended(run.result)).toMatchObject({ _tag: 'Settled', round: 3 })
    expect(run.steps.map(entry => entry.name).filter(name => /(fix|review|remeasure)$/u.test(name))).toEqual([
      'rallied/reviewed/review',
      'rallied/fixed/fix',
      'rallied/afterFix/remeasure',
      'rallied/reviewed#2/review',
      'rallied/fixed#2/fix',
      'rallied/afterFix#2/remeasure',
      'rallied/reviewed#3/review'
    ])
    expect(run.visits.at(-1)).toMatchObject({ name: 'rallied', payload: { afterFix: null } })

    const replayed = await rallyOn({ afterFix: Effect.asVoid(checking) }, { ...script, journal: run.journal })

    expect(ended(replayed.result)).toEqual(ended(run.result))
    expect(replayed.activities).toEqual([])
  })

  it('fails as `afterFix` fails, before another review', async () => {
    const run = await rallyOn(
      {
        afterFix: Effect.asVoid(agent('mender')('remeasure', { prompt: 'Measure it again', output: Schema.Struct({}) }))
      },
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed() },
        verifications: { 'rallied/reviewed/verify': passing('r1') },
        children: { 'rallied/reviewed/review': reviewed([blocker]) }
      }
    )

    expect(ended(run.result)).toMatchObject({ _tag: 'StepFailed', step: 'rallied/afterFix/remeasure' })
    expect(run.childLaunches).toHaveLength(1)
  })

  it('ends as Halted, before another review, when `afterFix` halts it', async () => {
    const run = await rallyOn(
      { afterFix: Effect.fail(new Halted({ reason: 'gain_gone', message: 'The fix cost the gain' })) },
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed() },
        verifications: { 'rallied/reviewed/verify': passing('r1') },
        children: { 'rallied/reviewed/review': reviewed([blocker]) }
      }
    )

    expect(ended(run.result)).toEqual(new Halted({ reason: 'gain_gone', message: 'The fix cost the gain' }))
    expect(run.childLaunches).toHaveLength(1)
  })

  it('sends the fixer what blocks and no minor, and settles a round with only minors open or standing', async () => {
    const minor = { ...merged('minor', 'src/c.ts', 7), detail: 'Name the constant' }
    const lowered = { ...blocker, severity: 'minor' as const, detail: 'Lowered' }

    const run = await rallyOn(
      {},
      {
        outputs: { ...synced, 'rallied/fixed/fix': fixed([{ findingId: blocker.id, reason: 'Checked above' }]) },
        verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
        children: {
          'rallied/reviewed/review': reviewed([blocker, minor]),
          'rallied/reviewed#2/review': reviewed([lowered, minor], [{ findingId: blocker.id, accepted: false }])
        }
      }
    )

    const prompt = run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.prompt ?? ''

    expect(prompt).toContain(blocker.id)
    expect(prompt).not.toContain(minor.id)
    expect(ended(run.result)).toMatchObject({
      _tag: 'Settled',
      round: 2,
      settled: { open: [minor], standing: [{ finding: lowered, rebuttal: { reason: 'Checked above' } }] }
    })
  })

  it('is listed in a manifest with its payload and each result', async () => {
    const [manifest] = await Effect.runPromise(stepManifests([rallied]))

    expect(Object.keys(Object(manifest?.payload.properties))).toContain('afterFix')
    expect(JSON.stringify(manifest?.success)).toContain('FindingsReturned')
  })
})
