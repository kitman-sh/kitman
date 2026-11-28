import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { Continuing, continuingBrief, defineLoop, testLoop } from './index'

const continuing = {
  changeRequestId: 'cr-1',
  number: '7',
  url: 'https://gitlab.com/acme/app/-/merge_requests/7',
  branch: 'kitman/KIT-7/run-1',
  targetBranch: 'main',
  revision: 'abc123',
  lastRunId: 'run-1',
  lastRunStatus: 'failed',
  lastRunSummary: 'Round 3 had blockers'
} satisfies Continuing

describe('continuing', () => {
  it('names the branch head, the earlier Run and where the unsettled items are', () => {
    const brief = continuingBrief(continuing)

    expect(brief).toContain('kitman/KIT-7/run-1')
    expect(brief).toContain('https://gitlab.com/acme/app/-/merge_requests/7')
    expect(brief).toContain('run-1, ended failed: Round 3 had blockers')
    expect(brief).toContain('git log abc123..HEAD')
    expect(brief).toContain('left unsettled')
  })

  it.effect('reaches a Loop that declares it, and a Loop that does not is unaffected', () =>
    Effect.gen(function* () {
      const declares = defineLoop({
        id: 'declares',
        input: Schema.Struct({ goal: Schema.String, continuing: Schema.optional(Continuing) }),
        output: Schema.String,
        title: 'Sample',
        agents: {},
        checkout: 'none',
        capabilities: [],
        run: input => Effect.succeed(input.continuing?.branch ?? 'fresh')
      })

      const ignores = defineLoop({
        id: 'ignores',
        input: Schema.Struct({ goal: Schema.String }),
        output: Schema.String,
        title: 'Sample',
        agents: {},
        checkout: 'none',
        capabilities: [],
        run: input => Effect.succeed(input.goal)
      })

      expect((yield* testLoop(declares, { input: { goal: 'x', continuing } })).result).toEqual(
        Exit.succeed('kitman/KIT-7/run-1')
      )
      expect((yield* testLoop(ignores, { input: { goal: 'x', continuing } })).result).toEqual(Exit.succeed('x'))
    })
  )
})
