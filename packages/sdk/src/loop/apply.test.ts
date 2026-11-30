import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Match from 'effect/Match'
import * as Schema from 'effect/Schema'
import { applyChange, type AppliedChange } from './apply'
import { defineLoop } from './define'
import { testLoop } from './test-loop'

const backport = (revert?: boolean) =>
  defineLoop({
    id: 'backport',
    title: 'Backport',
    input: Schema.Struct({ mergedChangeRequestId: Schema.String }),
    output: Schema.String,
    agents: { implementer: 'implementer' },
    checkout: 'write',
    capabilities: ['agent_work'],
    run: input =>
      Effect.map(
        applyChange('apply', {
          agent: 'implementer',
          changeRequestId: input.mergedChangeRequestId,
          ...(revert === undefined ? undefined : { revert })
        }),
        (applied: AppliedChange) =>
          Match.value(applied).pipe(
            Match.discriminatorsExhaustive('status')({
              applied: ({ revision, settled }) => `applied as ${revision}, settled ${settled.join(', ') || 'nothing'}`,
              already: () => 'already',
              conflict: ({ files, reason }) => `conflict in ${files.join(', ')}: ${reason}`
            })
          )
      )
  })

describe('applyChange', () => {
  it.effect.each([
    [{ status: 'applied', revision: 'abc1234', settled: [] }, 'applied as abc1234, settled nothing'],
    [{ status: 'applied', revision: 'abc1234', settled: ['a.ts'] }, 'applied as abc1234, settled a.ts'],
    [{ status: 'already' }, 'already'],
    [{ status: 'conflict', files: ['a.ts'], reason: 'both rewrote it' }, 'conflict in a.ts: both rewrote it']
  ] as const)('is scripted by its Step name: %j', ([output, result]) =>
    Effect.gen(function* () {
      const run = yield* testLoop(backport(), { input: { mergedChangeRequestId: 'cr-1' }, outputs: { apply: output } })

      expect(run.result).toEqual(Exit.succeed(result))
    })
  )

  it.effect('has the Runner apply the ChangeRequest outside the agent, which only settles conflicts', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(backport(), {
        input: { mergedChangeRequestId: 'cr-1' },
        outputs: { apply: { status: 'already' } }
      })

      const launch = run.agentLaunches[0]

      expect(launch?.applyChange).toEqual({ changeRequestId: 'cr-1' })
      expect(launch?.prompt).toContain("Kitman cherry-picked a merged ChangeRequest's change onto this branch")
      expect(launch?.prompt).toContain('answer conflict with the files and why: Kitman then puts the branch back')
      expect(launch?.prompt).toContain('Never rebase, reset or force-push')
      expect(Object.keys(run.journal.deferreds)).toEqual(['apply/apply'])
    })
  )

  it.effect('asks the Runner for a revert with `revert`', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(backport(true), {
        input: { mergedChangeRequestId: 'cr-1' },
        outputs: { apply: { status: 'already' } }
      })

      expect(run.agentLaunches[0]?.applyChange).toEqual({ changeRequestId: 'cr-1', revert: true })
      expect(run.agentLaunches[0]?.prompt).toContain('Kitman reverted')
    })
  )
})
