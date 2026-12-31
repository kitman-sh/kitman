import { describe, expect, it } from 'bun:test'
import { defineLoop, questionSettledEvent, testLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { type PmAsk, pmAnswerOf, pmAsk } from './pm-ask'

const scope: PmAsk = {
  kind: 'mission_scope',
  question: 'Mission Checkout can ship without saved carts. Narrow it?',
  options: [
    { id: 'narrow', label: 'Narrow', action: 'Narrow scope', consequence: 'Ships Checkout without saved carts.' },
    { id: 'keep', label: 'Keep', consequence: 'Keeps saved carts in Mission Checkout.' }
  ],
  recommendation: {
    option: 'narrow',
    why: 'Saved carts would add two weeks and no measure needs them.'
  },
  unanswered: { waits: true },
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
  it('records its decision, kind, recommendation, reason and the Mission, and returns the asking Run at once', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ran = yield* testLoop(asking(scope), { input: {}, attended: true })

        expect(ran.result).toEqual(Exit.succeed({ questionId: 'test-question/scope', runId: 'test-run' }))
        expect(ran.openedQuestions).toEqual([])
        expect(ran.openedDecisions).toEqual([
          {
            questionId: 'test-question/scope',
            step: 'scope',
            prompt: scope.question,
            decision: {
              kind: 'mission_scope',
              options: scope.options,
              recommendation: scope.recommendation,
              unanswered: { waits: true }
            },
            pm: {
              kind: 'mission_scope',
              recommendation: 'Narrow',
              reason: scope.recommendation.why,
              missionId: 'mission-1'
            },
            settled: false
          }
        ])
      })
    ))

  it('refuses a Question without a reason, and opens none', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const why of [' ', '']) {
          const ran = yield* testLoop(asking({ ...scope, recommendation: { option: 'narrow', why } }), {
            input: {},
            attended: true
          })

          expect(Exit.isFailure(ran.result)).toBe(true)
          expect(String(ran.result)).toContain('PmQuestionRefused')
          expect(ran.openedDecisions).toEqual([])
        }
      })
    ))

  it('supports taste and direction kinds on the decision schema', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const kind of ['taste', 'direction'] as const) {
          const ran = yield* testLoop(asking({ ...scope, kind, subject: { type: 'vision', id: 'vision-1' } }), {
            input: {},
            attended: true
          })

          expect(ran.openedDecisions[0]).toMatchObject({
            decision: { kind },
            pm: { kind, recommendation: 'Narrow', reason: scope.recommendation.why }
          })
          expect(ran.openedDecisions[0]?.pm?.missionId).toBeUndefined()
        }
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
        answer: 'narrow',
        by: 'person' as const
      }
    }

    expect(pmAnswerOf(event, 'q-1')).toEqual(Option.some(event.data))
    expect(pmAnswerOf(event, 'q-2')).toEqual(Option.none())
  })
})
