import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import {
  ask,
  defineLoop,
  nextEvents,
  openQuestion,
  type OpenQuestion,
  QuestionSettled,
  questionSettledEvent,
  type RecordedEvent,
  testLoop
} from './index'

const missionChanged: RecordedEvent = {
  sequence: 1,
  id: 'event-1',
  type: 'mission.status_changed',
  occurredAt: '2026-12-08T00:00:00.000Z',
  correlation: { missionId: 'mission-1' },
  data: { missionId: 'mission-1', to: 'paused' }
}

const deploy: OpenQuestion = {
  prompt: 'Deploy the release now?',
  options: ['Yes', 'No'],
  recommended: 'Yes',
  recommendationReason: 'Its checks passed.'
}

/** Opens a Question, then handles Events one at a time until its `question.settled` arrives. */
const asker = (question: OpenQuestion) =>
  defineLoop({
    id: 'asker',
    title: 'Asker',
    agents: {},
    checkout: 'none',
    capabilities: ['ask'],
    input: Schema.Struct({}),
    output: Schema.Unknown,
    run: () =>
      Effect.gen(function* () {
        const opened = yield* openQuestion('deploy', question)
        const handled: string[] = [`opened ${opened.questionId}`]
        let cursor = 0

        for (let round = 1; round <= 5; round++) {
          const read = yield* nextEvents(`events:${round}`, {
            types: ['mission.status_changed', questionSettledEvent],
            correlate: {},
            after: cursor,
            max: 1
          })

          cursor = read.cursor

          for (const event of read.events) {
            if (event.type !== questionSettledEvent) {
              handled.push(event.type)
              continue
            }

            if (event.data.questionId !== opened.questionId) continue

            const settled = yield* Effect.orDie(Schema.decodeUnknownEffect(QuestionSettled)(event.data))

            handled.push(`settled ${settled.status} ${settled.status === 'canceled' ? '' : settled.answer}`)

            return { opened, handled, settled: event.data, correlation: event.correlation }
          }
        }

        return { opened, handled }
      })
  })

describe('openQuestion', () => {
  it.effect('returns at once, handles another Event while open, and reads the answer as question.settled', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(asker(deploy), {
        input: {},
        attended: true,
        answers: { deploy: 'Yes' },
        recordedEvents: [missionChanged]
      })

      expect(ran.result).toEqual(
        Exit.succeed({
          opened: { questionId: 'test-question/deploy', runId: 'test-run' },
          handled: ['opened test-question/deploy', 'mission.status_changed', 'settled answered Yes'],
          settled: {
            questionId: 'test-question/deploy',
            runId: 'test-run',
            name: 'deploy',
            status: 'answered',
            answer: 'Yes',
            by: 'person'
          },
          correlation: { runId: 'test-run' }
        })
      )
      expect(ran.questions).toEqual([])
      expect(ran.openedQuestions).toEqual([
        {
          questionId: 'test-question/deploy',
          step: 'deploy',
          request: {
            prompt: 'Deploy the release now?',
            options: ['Yes', 'No'],
            recommended: 'Yes',
            recommendationReason: 'Its checks passed.'
          },
          settled: true
        }
      ])
    })
  )

  it.effect('records its default taken as defaulted while nobody attends the Run', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(asker({ ...deploy, default: 'No' }), { input: {} })

      expect(ran.result).toMatchObject(
        Exit.succeed({ handled: ['opened test-question/deploy', 'settled defaulted No'] })
      )
    })
  )

  it.effect('stays open while a person attends and nobody answers, and the Loop reads on', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(asker(deploy), { input: {}, attended: true, recordedEvents: [missionChanged] })

      expect(ran.result).toMatchObject(
        Exit.succeed({ handled: ['opened test-question/deploy', 'mission.status_changed'] })
      )
      expect(ran.openedQuestions.map(question => question.settled)).toEqual([false])
    })
  )

  it.effect('refuses a Question whose default is not one of its options before opening it', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(asker({ ...deploy, default: 'Later' }), { input: {} })

      expect(Exit.isFailure(ran.result)).toBe(true)
      expect(ran.openedQuestions).toEqual([])
    })
  )
})

describe('ask to', () => {
  it.effect('addresses the Question to the named person', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(
        defineLoop({
          id: 'addressed',
          title: 'Addressed',
          agents: {},
          checkout: 'none',
          capabilities: ['ask'],
          input: Schema.Struct({}),
          output: Schema.String,
          run: () =>
            ask('deploy', {
              prompt: deploy.prompt,
              options: ['Yes', 'No'],
              recommended: 'Yes',
              recommendationReason: deploy.recommendationReason,
              to: 'user-lead'
            })
        }),
        { input: {}, answers: { deploy: 'Yes' } }
      )

      expect(ran.result).toEqual(Exit.succeed('Yes'))
      expect(ran.questions).toMatchObject([{ step: 'deploy', to: 'user-lead' }])
    })
  )
})
