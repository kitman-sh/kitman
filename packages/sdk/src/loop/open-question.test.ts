import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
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
  testLoop,
  withdraw,
  WithdrawStep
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

            handled.push(`settled ${settled.status} ${settled.status === 'no_longer_needed' ? '' : settled.answer}`)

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

describe('withdraw', () => {
  const decision = {
    question: 'Merge this change?',
    options: [
      { id: 'merge', label: 'Merge', consequence: 'Lands on main.' },
      { id: 'hold', label: 'Hold', consequence: 'Waits.' }
    ],
    recommendation: { option: 'merge', why: 'Checks passed.' }
  } as const

  it.effect('closes the Run’s own open ask and fails ask with QuestionClosed carrying withdrawn', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(
        defineLoop({
          id: 'withdraw-ask',
          title: 'Withdraw Ask',
          agents: {},
          checkout: 'none',
          capabilities: ['ask'],
          input: Schema.Struct({}),
          output: Schema.Unknown,
          run: () =>
            Effect.gen(function* () {
              const fiber = yield* Effect.forkChild(
                ask('confirm', decision).pipe(
                  Effect.catchTag('QuestionClosed', error =>
                    Effect.succeed({ closed: error._tag, step: error.step, closedBecause: error.closedBecause })
                  )
                )
              )

              yield* Effect.yieldNow
              const withdrawn = yield* withdraw('confirm')
              const outcome = yield* Fiber.join(fiber)

              return { withdrawn, outcome }
            })
        }),
        { input: {}, attended: true }
      )

      expect(ran.result).toEqual(
        Exit.succeed({
          withdrawn: { name: 'confirm', withdrawn: true },
          outcome: { closed: 'QuestionClosed', step: 'confirm', closedBecause: 'withdrawn' }
        })
      )
    })
  )

  it.effect('closes an openQuestion with question.settled no_longer_needed and withdrawn', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(
        defineLoop({
          id: 'withdraw-open',
          title: 'Withdraw Open',
          agents: {},
          checkout: 'none',
          capabilities: ['ask'],
          input: Schema.Struct({}),
          output: Schema.Unknown,
          run: () =>
            Effect.gen(function* () {
              const opened = yield* openQuestion('deploy', deploy)
              const first = yield* withdraw('deploy')
              const second = yield* WithdrawStep.step('withdraw:deploy:2', { name: 'deploy' })

              const read = yield* nextEvents('settled', {
                types: [questionSettledEvent],
                correlate: { runId: opened.runId },
                after: 0
              })

              const decoded = yield* Effect.forEach(read.events, event =>
                Effect.orDie(Schema.decodeUnknownEffect(QuestionSettled)(event.data))
              )

              return { first, second, decoded }
            })
        }),
        { input: {}, attended: true }
      )

      expect(ran.result).toEqual(
        Exit.succeed({
          first: { name: 'deploy', withdrawn: true },
          second: { name: 'deploy', withdrawn: false },
          decoded: [
            {
              questionId: 'test-question/deploy',
              runId: 'test-run',
              name: 'deploy',
              status: 'no_longer_needed',
              closedBecause: 'withdrawn'
            }
          ]
        })
      )
    })
  )

  it.effect('refuses to withdraw a Question belonging to another Run', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(
        defineLoop({
          id: 'withdraw-other',
          title: 'Withdraw Other',
          agents: {},
          checkout: 'none',
          capabilities: ['ask'],
          input: Schema.Struct({}),
          output: Schema.Unknown,
          run: () => withdraw('other-runs-question')
        }),
        { input: {}, attended: true }
      )

      expect(Exit.isFailure(ran.result)).toBe(true)

      const failed = Exit.isFailure(ran.result) ? Cause.squash(ran.result.cause) : undefined

      expect(failed).toMatchObject({ step: 'withdraw:other-runs-question', code: 'not_found' })
    })
  )

  it.effect('returns withdrawn: false for an ask that already settled', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(
        defineLoop({
          id: 'withdraw-settled-ask',
          title: 'Withdraw Settled Ask',
          agents: {},
          checkout: 'none',
          capabilities: ['ask'],
          input: Schema.Struct({}),
          output: Schema.Unknown,
          run: () =>
            Effect.gen(function* () {
              const answer = yield* ask('confirm', decision)
              const withdrawn = yield* withdraw('confirm')

              return { answer, withdrawn }
            })
        }),
        { input: {}, attended: true, answers: { confirm: 'merge' } }
      )

      expect(ran.result).toEqual(Exit.succeed({ answer: 'merge', withdrawn: { name: 'confirm', withdrawn: false } }))
    })
  )
})
