import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { defineLoop, splitOff, SplitOffResult, StepFailed, testLoop } from './index'

const splits = defineLoop({
  id: 'split-sample',
  input: Schema.Struct({ entries: Schema.Array(Schema.Array(Schema.String)) }),
  output: Schema.Struct({ filed: Schema.Array(SplitOffResult) }),
  title: 'Sample',
  agents: {},
  checkout: 'none',
  capabilities: ['create_tasks'],
  run: input =>
    Effect.gen(function* () {
      const filed = yield* Effect.forEach(input.entries, (criteria, index) =>
        splitOff(`split-${index}`, { criteria, body: 'Moved from the Task.' })
      )

      return { filed }
    })
})

describe('splitOff', () => {
  it.effect('returns the given criteria, nothing dropped and pickup under testLoop, one Task per set', () =>
    Effect.gen(function* () {
      const tested = yield* testLoop(splits, { input: { entries: [['A', 'B'], ['C'], [' B', 'A ']] } })

      expect(tested.result).toEqual(
        Exit.succeed({
          filed: [
            {
              taskId: 'task-split-1',
              taskKey: 'TEST-SPLIT-1',
              created: true,
              pickup: true,
              criteria: ['A', 'B'],
              dropped: []
            },
            {
              taskId: 'task-split-2',
              taskKey: 'TEST-SPLIT-2',
              created: true,
              pickup: true,
              criteria: ['C'],
              dropped: []
            },
            {
              taskId: 'task-split-1',
              taskKey: 'TEST-SPLIT-1',
              created: true,
              pickup: true,
              criteria: ['B', 'A'],
              dropped: []
            }
          ]
        })
      )
      expect(tested.steps.map(step => step.kind)).toEqual(['create_tasks', 'create_tasks', 'create_tasks'])
    })
  )

  it.effect('takes a replacement that fails with a code', () =>
    Effect.gen(function* () {
      const tested = yield* testLoop(splits, {
        input: { entries: [['A']] },
        activities: {
          splitOff: {
            run: (_request, step) =>
              Effect.fail(new StepFailed({ step, code: 'split_not_approved', reason: 'Nobody approved it' }))
          }
        }
      })

      const failure = Exit.isFailure(tested.result) ? Cause.squash(tested.result.cause) : undefined

      expect(Schema.is(StepFailed)(failure) && failure.code).toBe('split_not_approved')
    })
  )
})
