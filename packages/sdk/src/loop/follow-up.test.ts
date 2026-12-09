import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { defineLoop, followUp, FollowUpResult, StepFailed, testLoop } from './index'
import { followUpStepNameMaxBytes } from './internal'

const shows = defineLoop({
  id: 'show-sample',
  input: Schema.Struct({ criteria: Schema.Array(Schema.String) }),
  output: Schema.Struct({ filed: Schema.Array(FollowUpResult) }),
  title: 'Sample',
  agents: {},
  checkout: 'none',
  capabilities: ['create_tasks'],
  run: input =>
    Effect.gen(function* () {
      const filed = yield* Effect.forEach(input.criteria, (criterion, index) =>
        followUp(`show-${index}`, {
          kind: 'show',
          subject: [criterion],
          title: `Show: ${criterion}`,
          body: '',
          acceptanceCriteria: [criterion]
        })
      )

      return { filed }
    })
})

const bySubject = defineLoop({
  id: 'subject-sample',
  input: Schema.Struct({ subjects: Schema.Array(Schema.Array(Schema.String)) }),
  output: Schema.Struct({ filed: Schema.Array(FollowUpResult) }),
  title: 'Sample',
  agents: {},
  checkout: 'none',
  capabilities: ['create_tasks'],
  run: input =>
    Effect.gen(function* () {
      const filed = yield* Effect.forEach(input.subjects, (subject, index) =>
        followUp(`subject-${index}`, { kind: 'show', subject, title: 'Show', body: '', acceptanceCriteria: [] })
      )

      return { filed }
    })
})

const named = defineLoop({
  id: 'named-sample',
  input: Schema.Struct({ step: Schema.String }),
  output: FollowUpResult,
  title: 'Sample',
  agents: {},
  checkout: 'none',
  capabilities: ['create_tasks'],
  run: input => followUp(input.step, { kind: 'show', title: 'Show', body: '', acceptanceCriteria: [] })
})

describe('followUp', () => {
  it.effect('refuses a Step name its journal entry cannot be keyed by, before the Step runs', () =>
    Effect.gen(function* () {
      for (const step of ['é'.repeat(followUpStepNameMaxBytes / 2 + 1), 'show\u00000', 'show-\uD800']) {
        let ran = false

        const tested = yield* testLoop(named, {
          input: { step },
          activities: {
            followUp: {
              run: () =>
                Effect.sync(() => {
                  ran = true

                  return { taskId: 'task', taskKey: 'KIT-1', created: true, added: 0 }
                })
            }
          }
        })

        const failure = Exit.isFailure(tested.result) ? Cause.squash(tested.result.cause) : undefined

        expect(Schema.is(StepFailed)(failure) && failure.code).toBe('follow_up_step_name_invalid')
        expect(ran).toBe(false)
      }

      const longest = yield* testLoop(named, { input: { step: 'é'.repeat(followUpStepNameMaxBytes / 2) } })

      expect(Exit.isSuccess(longest.result)).toBe(true)
    })
  )

  it.effect('files a Task per kind and subject under testLoop', () =>
    Effect.gen(function* () {
      const tested = yield* testLoop(shows, { input: { criteria: ['a', 'b', 'a'] } })

      expect(tested.result).toEqual(
        Exit.succeed({
          filed: [
            { taskId: 'task-follow-up-1', taskKey: 'TEST-1', created: true, added: 0 },
            { taskId: 'task-follow-up-2', taskKey: 'TEST-2', created: true, added: 0 },
            { taskId: 'task-follow-up-1', taskKey: 'TEST-1', created: true, added: 0 }
          ]
        })
      )
      expect(tested.steps.map(step => step.kind)).toEqual(['create_tasks', 'create_tasks', 'create_tasks'])
    })
  )

  it.effect('names a follow-up by its whole subject under testLoop, as the Step does', () =>
    Effect.gen(function* () {
      const tested = yield* testLoop(bySubject, {
        input: { subjects: [['a\u0000b'], ['a', 'b'], ['A\nB'], ['A', 'B']] }
      })

      expect(Exit.map(tested.result, ({ filed }) => new Set(filed.map(task => task.taskId)).size)).toEqual(
        Exit.succeed(4)
      )
    })
  )

  it.effect('takes a replacement for its result', () =>
    Effect.gen(function* () {
      const tested = yield* testLoop(shows, {
        input: { criteria: ['a'] },
        activities: {
          followUp: {
            run: (request, step) =>
              Effect.succeed({ taskId: `${step}:${request.kind}`, taskKey: 'KIT-9', created: false, added: 2 })
          }
        }
      })

      expect(tested.result).toEqual(
        Exit.succeed({ filed: [{ taskId: 'show-0:show', taskKey: 'KIT-9', created: false, added: 2 }] })
      )
    })
  )
})
