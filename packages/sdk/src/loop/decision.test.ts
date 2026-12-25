import { describe, expect, expectTypeOf, it } from '@effect/vitest'
import { type DecisionDeclaration, QuestionBlock } from '@kitman/core/decision-question'
import { journalSuccess } from '@kitman/core/run-journal'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Schema from 'effect/Schema'
import { TestClock } from 'effect/testing'
import {
  Answer,
  ask,
  blocks,
  defineLoop,
  type DraftedDecision,
  nextEvents,
  openQuestion,
  QuestionSettled,
  questionSettledEvent,
  testLoop,
  type UnansweredDecision
} from './index'

const mergeOrWait = [
  { id: 'merge', label: 'Merge it', consequence: 'The change lands.', action: 'Merge' },
  { id: 'wait', label: 'Leave it', consequence: 'Nothing lands until you say so.' }
] as const

const merge = {
  question: 'Merge the change?',
  options: mergeOrWait,
  recommendation: { option: 'merge', why: 'Review approved it and its checks pass.' }
} as const

/** What a Loop asks, given how it goes unanswered and what full auto takes. */
type Asked = {
  readonly unanswered?: UnansweredDecision<'merge' | 'wait'>
  readonly auto?: 'merge' | 'wait'
  readonly unattendedAuto?: 'merge' | 'wait'
  readonly humanOnly?: boolean
}

const asking = (asked: Asked = {}) =>
  defineLoop({
    id: 'asking',
    title: 'Asking',
    agents: {},
    checkout: 'none',
    capabilities: ['ask'],
    input: Schema.Struct({}),
    output: Schema.String,
    run: () =>
      Effect.gen(function* () {
        const answer = yield* ask('approve', { ...merge, ...asked })

        switch (answer) {
          case 'merge':
            return 'merged'
          case 'wait':
            return 'left alone'
        }
      })
  })

/** Lets days pass, one hour at a time, until the test Run ends. */
const passing = <A, E>(running: Fiber.Fiber<A, E>) =>
  Effect.gen(function* () {
    for (let hour = 0; hour < 100 && running.pollUnsafe() === undefined; hour++) {
      yield* Effect.provideService(Effect.sleep(1), Clock.Clock, Clock.Clock.defaultValue())
      yield* TestClock.adjust('1 hour')
    }
  })

const appliesAt = (decision: DecisionDeclaration | undefined) =>
  decision?.unanswered !== undefined && 'applies' in decision.unanswered ? Date.parse(decision.unanswered.on) : Infinity

/** Opens the decision, then reads its `question.settled`. */
const opening = (asked: Asked = {}, until?: string) =>
  defineLoop({
    id: 'opening',
    title: 'Opening',
    agents: {},
    checkout: 'none',
    capabilities: ['ask'],
    input: Schema.Struct({}),
    output: Schema.Unknown,
    run: () =>
      Effect.gen(function* () {
        const opened = yield* openQuestion('approve', { ...merge, ...asked })

        const { events } = yield* nextEvents('settled', {
          types: [questionSettledEvent],
          correlate: { runId: opened.runId },
          after: 0,
          ...(until === undefined ? undefined : { until })
        })

        return yield* Effect.forEach(events, event =>
          Effect.orDie(Schema.decodeUnknownEffect(QuestionSettled)(event.data))
        )
      })
  })

/** A Loop that gives what `answer` gives. */
const giving = <E, R>(answer: Effect.Effect<Schema.Json, E, R>) => ({
  id: 'giving',
  title: 'Giving',
  agents: {},
  checkout: 'none' as const,
  capabilities: ['ask'] as const,
  input: Schema.Struct({}),
  output: Schema.Json,
  run: () => answer
})

describe('ask in the decision schema', () => {
  it.effect('gives the id of the option answered, whose branch the Loop takes', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(asking(), { input: {}, answers: { approve: 'wait' } })

      expect(ran.result).toEqual(Exit.succeed('left alone'))
      expect(ran.answers).toEqual([{ step: 'approve', value: 'wait' }])
      expect(ran.questions).toEqual([
        {
          step: 'approve',
          prompt: 'Merge the change?',
          decision: { options: mergeOrWait, recommendation: merge.recommendation }
        }
      ])
    })
  )

  it.effect('fails a test that scripts a label, naming the option ids', () =>
    Effect.gen(function* () {
      const script = { input: {}, answers: { approve: 'Merge it' } }
      const asked = String(yield* Effect.exit(testLoop(asking(), script)))
      const opened = String(yield* Effect.exit(testLoop(opening(), script)))

      expect(asked).toContain('one of the option ids merge, wait')
      expect(opened).toContain('one of the option ids merge, wait')
    })
  )

  it.effect('applies its unanswered option once that long has passed, in a Run nobody attends', () =>
    Effect.gen(function* () {
      const running = yield* Effect.forkChild(
        testLoop(asking({ unanswered: { applies: 'wait', on: '2 hours' } }), { input: {} })
      )

      yield* passing(running)
      const ran = yield* Fiber.join(running)

      expect(ran.result).toEqual(Exit.succeed('left alone'))
      expect(ran.answers).toEqual([{ step: 'approve', value: 'wait', byUnanswered: true }])
      expect(yield* Clock.currentTimeMillis).toBeGreaterThanOrEqual(appliesAt(ran.questions[0]?.decision))
    })
  )

  it.effect.each([
    ['2 hours', '1970-01-01T02:00:00.000Z'],
    [Duration.days(2), '1970-01-03T00:00:00.000Z'],
    [90_000, '1970-01-01T00:01:30.000Z'],
    ['1970-01-02T01:00:00+01:00', '1970-01-02T01:00:00+01:00']
  ] as const)('opens an unanswered rule on %j at %s', ([on, at]) =>
    Effect.gen(function* () {
      const ran = yield* testLoop(asking({ unanswered: { applies: 'wait', on } }), {
        input: {},
        answers: { approve: 'merge' }
      })

      expect(ran.questions[0]?.decision?.unanswered).toEqual({ applies: 'wait', on: at })
    })
  )

  it.effect.each([[{ unanswered: { waits: true } }], [{}]] as const)('waits forever for an answer with %j', ([asked]) =>
    Effect.gen(function* () {
      const running = yield* Effect.forkChild(testLoop(asking(asked), { input: {} }))

      yield* passing(running)
      expect(running.pollUnsafe()).toBeUndefined()
      yield* Fiber.interrupt(running)
    })
  )

  it.effect('settles at once on its auto option in a full-auto Team', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(asking({ auto: 'merge', unanswered: { applies: 'wait', on: '1 day' } }), {
        input: {},
        fullAuto: true,
        attended: true
      })

      expect(ran.result).toEqual(Exit.succeed('merged'))
      expect(ran.answers).toEqual([{ step: 'approve', value: 'merge', byAuto: true }])
    })
  )

  it.effect('settles on its unattendedAuto option only while nobody attends the Run', () =>
    Effect.gen(function* () {
      const loop = asking({ unattendedAuto: 'merge', unanswered: { applies: 'wait', on: '1 hour' } })
      const unattended = yield* testLoop(loop, { input: {}, fullAuto: true })
      const running = yield* Effect.forkChild(testLoop(loop, { input: {}, fullAuto: true, attended: true }))

      yield* passing(running)

      expect(unattended.result).toEqual(Exit.succeed('merged'))
      expect((yield* Fiber.join(running)).result).toEqual(Exit.succeed('left alone'))
    })
  )

  it.effect.each([
    [{ unanswered: { applies: 'wait', on: 'soon' } }, 'decision_shape'],
    [{ unanswered: { applies: 'wait', on: 'Infinity' } }, 'decision_shape'],
    [{ unanswered: { applies: 'wait', on: '0 millis' } }, 'decision_unanswered_not_future'],
    [{ auto: 'merge', humanOnly: true }, 'decision_auto_on_human_only']
  ] satisfies [Asked, string][])('refuses %j, as Kitman does', ([asked, code]) =>
    Effect.gen(function* () {
      const ran = yield* testLoop(asking(asked), { input: {}, fullAuto: true })

      expect(ran.steps).toMatchObject([{ name: 'approve', status: 'failed', error: { code } }])
      expect(ran.questions).toEqual([])
    })
  )

  it.effect('gives the value its answer schema decodes, or the option taken beside it', () =>
    Effect.gen(function* () {
      const loop = defineLoop(
        giving(
          ask('size', {
            question: 'How many batches?',
            options: [{ id: 'none', label: 'None', consequence: 'Nothing is released.' }],
            answer: Answer.struct({ batches: Answer.integer({ minimum: 1 }) }),
            recommendation: { value: { batches: 2 }, why: 'Two fit in the window.' }
          })
        )
      )

      const structured = yield* testLoop(loop, { input: {}, answers: { size: '{"batches":3}' } })
      const option = yield* testLoop(loop, { input: {}, answers: { size: 'none' } })
      const refused = yield* Effect.exit(testLoop(loop, { input: {}, answers: { size: '{"batches":0}' } }))

      expect(structured.result).toEqual(Exit.succeed({ batches: 3 }))
      expect(option.result).toEqual(Exit.succeed('none'))
      expect(Exit.isFailure(refused)).toBe(true)
    })
  )

  it.effect('gives the drafted option a person picked', () =>
    Effect.gen(function* () {
      const drafted = { optionId: 'drafted-1', label: 'Tomorrow', consequence: 'It lands tomorrow.' }

      const loop = defineLoop(giving(ask('approve', { ...merge, drafts: { schema: Answer.string() } })))
      const running = yield* testLoop(loop, { input: {}, answers: { approve: 'merge' } })

      const replayed = yield* testLoop(loop, {
        input: {},
        journal: {
          ...running.journal,
          deferreds: { 'ask/approve': journalSuccess({ drafted }) }
        }
      })

      expect(replayed.result).toEqual(Exit.succeed({ drafted }))
    })
  )

  it('types its answer as its option ids, and the ids it names as those', () => {
    type Answered<A> = A extends Effect.Effect<infer Success, unknown, unknown> ? Success : never

    const answered = ask('approve', merge)
    expectTypeOf<Answered<typeof answered>>().toEqualTypeOf<'merge' | 'wait'>()

    const exhaustive = (answer: Answered<typeof answered>) => {
      switch (answer) {
        case 'merge':
          return 1
        case 'wait':
          return 2
        default:
          return answer satisfies never
      }
    }

    // @ts-expect-error 'Merge it' is no option id
    const compared = (answer: Answered<typeof answered>) => answer === 'Merge it'

    const withDrafts = ask('drafts', { ...merge, drafts: { schema: Answer.string() } })
    expectTypeOf<Answered<typeof withDrafts>>().toEqualTypeOf<'merge' | 'wait' | DraftedDecision>()

    const structured = ask('size', {
      question: 'How many?',
      answer: Answer.integer(),
      recommendation: { value: 1, why: 'One is enough.' }
    })

    expectTypeOf<Answered<typeof structured>>().toEqualTypeOf<number>()

    const outside = [
      // @ts-expect-error auto names one of the options
      () => ask('auto', { ...merge, auto: 'later' }),
      // @ts-expect-error unattendedAuto names one of the options
      () => ask('auto', { ...merge, unattendedAuto: 'later' }),
      // @ts-expect-error the recommendation names one of the options
      () => ask('auto', { ...merge, recommendation: { option: 'later', why: 'Why not.' } }),
      // @ts-expect-error unanswered applies one of the options
      () => ask('auto', { ...merge, unanswered: { applies: 'later', on: '1 hour' } }),
      // @ts-expect-error auto names one of the options
      () => openQuestion('auto', { ...merge, auto: 'later' })
    ]

    expect([exhaustive('merge'), exhaustive('wait'), compared('merge')]).toEqual([1, 2, false])
    expect(outside).toHaveLength(5)
  })
})

describe('openQuestion in the decision schema', () => {
  it.effect('opens it at once, and settles it as question.settled with the option id', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(opening(), { input: {}, answers: { approve: 'merge' } })

      expect(ran.result).toMatchObject(Exit.succeed([{ status: 'answered', answer: 'merge', by: 'person' }]))
      expect(ran.openedDecisions).toMatchObject([
        { step: 'approve', prompt: 'Merge the change?', decision: { options: mergeOrWait }, settled: true }
      ])
      expect(ran.openedQuestions).toEqual([])
    })
  )

  it.effect('settles on its auto option in a full-auto Team', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(opening({ auto: 'merge' }), { input: {}, fullAuto: true })

      expect(ran.result).toMatchObject(Exit.succeed([{ status: 'defaulted', answer: 'merge', by: 'auto' }]))
    })
  )

  it.effect('applies its unanswered option in a read its time passes in', () =>
    Effect.gen(function* () {
      const asked: Asked = { unanswered: { applies: 'wait', on: '1 hour' } }
      const early = yield* testLoop(opening(asked, '1970-01-01T00:30:00.000Z'), { input: {} })
      const running = yield* Effect.forkChild(testLoop(opening(asked), { input: {} }))

      yield* passing(running)

      expect(early.result).toEqual(Exit.succeed([]))
      expect((yield* Fiber.join(running)).result).toMatchObject(
        Exit.succeed([{ status: 'defaulted', answer: 'wait', by: 'unanswered' }])
      )
    })
  )
})

describe('blocks', () => {
  const shot = { id: 'file-1' }

  it.effect.each([
    [blocks.image(shot, 'The page.'), { kind: 'image', runFileId: 'file-1', caption: 'The page.' }],
    [
      blocks.table({ columns: ['Check', 'Status'], rows: [['lint', 'passed']] }),
      { kind: 'table', columns: ['Check', 'Status'], rows: [['lint', 'passed']] }
    ],
    [
      blocks.chart({ type: 'line', unit: 'ms', series: [{ name: 'p95', points: [{ x: 'Monday', y: 120 }] }] }),
      { kind: 'chart', type: 'line', unit: 'ms', series: [{ name: 'p95', points: [{ x: 'Monday', y: 120 }] }] }
    ],
    [
      blocks.beforeAfter([
        { target: 'inbox', variant: 'dark', before: shot, after: { id: 'file-2' }, note: 'Narrower.' },
        { target: 'home', variant: 'dark', after: shot }
      ]),
      {
        kind: 'before-after',
        pairs: [
          { target: 'inbox', variant: 'dark', before: 'file-1', after: 'file-2', note: 'Narrower.' },
          { target: 'home', variant: 'dark', after: 'file-1' }
        ]
      }
    ],
    [blocks.diff('cr-1', ['src']), { kind: 'diff', changeRequestId: 'cr-1', paths: ['src'] }],
    [blocks.diff('cr-1'), { kind: 'diff', changeRequestId: 'cr-1' }],
    [blocks.artifact(shot, 'Coverage'), { kind: 'artifact', runFileId: 'file-1', title: 'Coverage' }]
  ] satisfies [(typeof QuestionBlock)['Encoded'], object][])(
    'builds a block the contract decodes: %j',
    ([built, expected]) =>
      Effect.gen(function* () {
        expect(yield* Schema.decodeEffect(QuestionBlock)(built)).toEqual(expected)
      })
  )
})
