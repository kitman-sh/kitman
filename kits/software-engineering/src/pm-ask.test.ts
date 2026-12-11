import { describe, expect, it } from 'bun:test'
import { defineLoop, questionSettledEvent, testLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { type PmAsk, pmAnswerOf, pmAsk } from './pm-ask'

const scope: PmAsk = {
  kind: 'mission_scope',
  prompt: 'Mission Checkout can ship without saved carts. Narrow it?',
  options: ['Narrow', 'Keep'],
  recommendation: 'Narrow',
  reason: 'Saved carts would add two weeks and no measure needs them.',
  subject: { type: 'mission', id: 'mission-1' }
}

const asking = (question: PmAsk) =>
  defineLoop({
    id: 'pm-asker',
    title: 'PM asker',
    agents: {},
    checkout: 'none',
    capabilities: ['ask'],
    input: Schema.Struct({}),
    output: Schema.Unknown,
    run: () => pmAsk('scope', question)
  })

describe('pmAsk', () => {
  it('records its kind, recommendation, reason and the Mission, and returns the asking Run at once', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ran = yield* testLoop(asking(scope), { input: {}, attended: true })

        expect(ran.result).toEqual(Exit.succeed({ questionId: 'test-question/scope', runId: 'test-run' }))
        expect(ran.openedQuestions).toEqual([
          {
            questionId: 'test-question/scope',
            step: 'scope',
            request: {
              prompt: scope.prompt,
              options: ['Narrow', 'Keep'],
              recommended: 'Narrow',
              recommendationReason: scope.reason,
              pm: { kind: 'mission_scope', recommendation: 'Narrow', reason: scope.reason, missionId: 'mission-1' }
            },
            settled: false
          }
        ])
      })
    ))

  it('refuses a Question without a recommendation, or without a reason, and opens none', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const missing of [{ recommendation: ' ' }, { reason: '' }]) {
          const ran = yield* testLoop(asking({ ...scope, ...missing }), { input: {}, attended: true })

          expect(Exit.isFailure(ran.result)).toBe(true)
          expect(String(ran.result)).toContain('PmQuestionRefused')
          expect(ran.openedQuestions).toEqual([])
        }
      })
    ))

  it('asks in free text when it offers no options', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { options: _options, ...open } = scope

        const ran = yield* testLoop(
          asking({ ...open, kind: 'deadline', subject: { type: 'vision', id: 'vision-1' } }),
          {
            input: {},
            attended: true
          }
        )

        expect(ran.openedQuestions[0]?.request).toEqual({
          prompt: scope.prompt,
          recommended: 'Narrow',
          recommendationReason: scope.reason,
          pm: { kind: 'deadline', recommendation: 'Narrow', reason: scope.reason }
        })
      })
    ))

  it('reads the answer of its own Question from question.settled', () => {
    const event = {
      sequence: 3,
      id: 'event-3',
      type: questionSettledEvent,
      occurredAt: '2026-12-08T00:00:00.000Z',
      correlation: { runId: 'pm-run' },
      data: {
        questionId: 'q-1',
        runId: 'pm-run',
        name: 'scope',
        status: 'answered' as const,
        answer: 'Narrow',
        by: 'person' as const
      }
    }

    expect(pmAnswerOf(event, 'q-1')).toEqual(Option.some(event.data))
    expect(pmAnswerOf(event, 'q-2')).toEqual(Option.none())
  })
})
