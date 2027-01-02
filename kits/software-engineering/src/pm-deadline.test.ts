import { describe, expect, it } from 'bun:test'
import {
  actionsOfJournal,
  type DraftUpdateRequest,
  type MissionStanding,
  moveTargetDateOptionId,
  questionSettledEvent,
  type RecordedEvent,
  scriptedFailure,
  TargetDateMoved,
  TargetDateNotMoved,
  testLoop
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { cutScope, keepGoing } from './pm-deadline'
import pmMission from './pm-mission'

const missionId = 'mission-1'

const day = 24 * 60 * 60 * 1000

const event = (sequence: number, type: string, data: RecordedEvent['data'] = {}): RecordedEvent => ({
  sequence,
  id: `${type}:${sequence}`,
  type,
  occurredAt: '2026-12-10T10:00:00.000Z',
  correlation: { missionId },
  data: { missionId, ...data }
})

const completed = event(900, 'mission.completed')

const quiet = (sequence: number) => event(sequence, 'mission.lead_changed', { to: 'user-2' })

/** Two open Tasks of two days each, which pass 2026-12-20 from 2026-12-17 on. */
const standing = (fields: Partial<MissionStanding> = {}): MissionStanding => ({
  at: '2026-12-10T10:00:00.000Z',
  status: 'active',
  targetDate: '2026-12-20',
  openTasks: 2,
  parked: [],
  leadTimes: { mission: 2 * day },
  reported: { updateId: 'update-0', health: 'on_track' },
  ...fields
})

/** The Mission as its Delivery Owner sees it: its lead or an admin may update the target date, a Vision's owner may not. */
const mission = (updateTargetDate: boolean) => ({
  id: missionId,
  name: 'Launch',
  status: 'active',
  gateReady: false,
  may: { updateTargetDate, moveGateToPickup: false }
})

type Script = Omit<Parameters<typeof testLoop>[1], 'input'> & {
  /** What each read of the Mission's facts finds, given how many came before it. */
  readonly standings: (read: number) => MissionStanding
  readonly mayMove?: boolean
}

const run = ({ standings, mayMove = true, hostSteps, activities, ...script }: Script) => {
  let reads = 0
  let reported: MissionStanding['reported']

  return Effect.runPromise(
    testLoop(pmMission, {
      input: { missionId },
      attended: true,
      hostSteps: {
        'deadline_mission:2026-12-20': mission(mayMove),
        'deadline_mission:2027-01-10': mission(mayMove),
        ...hostSteps
      },
      activities: {
        missionStanding: {
          run: () =>
            Effect.sync(() => ({ ...standings(reads++), ...(reported === undefined ? undefined : { reported }) }))
        },
        draftUpdate: {
          run: ({ health }: DraftUpdateRequest, step: string) =>
            Effect.sync(() => {
              reported = { updateId: step, health }

              return { id: step }
            })
        },
        ...activities
      },
      ...script
    })
  )
}

type Ran = Awaited<ReturnType<typeof run>>

const deadlineQuestions = (ran: Ran) =>
  ran.openedDecisions.map(({ step, prompt, decision, humanOnly, pm }) => ({
    step,
    prompt,
    options: decision.options?.map(option => option.id),
    optionDetails: decision.options,
    answerSchema: decision.answerSchema,
    recommendation: decision.recommendation,
    humanOnly,
    pm
  }))

const actionsOf = (ran: Ran) =>
  actionsOfJournal(ran.journal.activities).flatMap(({ entry }) =>
    entry.kind.startsWith('update_') ? [] : [[entry.kind, entry.fact]]
  )

const late = (fields: Partial<MissionStanding> = {}) => standing({ at: '2026-12-18T00:00:00.000Z', ...fields })

const moveOption = moveTargetDateOptionId('2026-12-29')

const question = 'ask_deadline:2026-12-20'

const questionId = `test-question/${question}`

const answered = (sequence: number, answer: string) =>
  event(sequence, questionSettledEvent, {
    questionId,
    runId: 'test-run',
    name: question,
    status: 'answered',
    answer,
    by: 'person'
  })

describe("a Mission's target date at risk", () => {
  it('wakes with no Events at the moment the forecast passes it, and asks the lead once, with a recommendation', async () => {
    const untils: (string | undefined)[] = []
    let at = '2026-12-10T10:00:00.000Z'

    const ran = await run({
      standings: () => standing({ at }),
      activities: {
        nextEvents: {
          run: ({
            after,
            types,
            until
          }: {
            readonly after: number
            readonly types?: readonly string[]
            readonly until?: string | undefined
          }) =>
            Effect.sync(() => {
              if (types?.length === 1 && types[0] === 'mission.land_merged') return { events: [], cursor: after }

              untils.push(until)

              if (until === undefined) return { events: [completed], cursor: 900 }
              at = until

              return { events: [], cursor: 0 }
            })
        }
      }
    })

    expect(untils).toEqual(['2026-12-17T00:00:00.000Z', '2026-12-21T00:00:00.000Z', undefined])
    expect(deadlineQuestions(ran)).toEqual([
      {
        step: question,
        prompt: [
          'The target date 2026-12-20 of Mission Launch is at risk: 2 open Tasks at the median lead time finish on 2026-12-21, past its target date 2026-12-20. How should it go on?',
          'To move the target date to a later day, choose 2026-12-28 or enter another YYYY-MM-DD date.'
        ].join('\n\n'),
        options: [cutScope, keepGoing, moveTargetDateOptionId('2026-12-28')],
        optionDetails: expect.any(Array),
        answerSchema: expect.objectContaining({ type: 'object' }),
        recommendation: {
          option: cutScope,
          why: '1 of its 2 open Tasks fit before 2026-12-20, so cutting 1 keeps the date'
        },
        humanOnly: true,
        pm: {
          kind: 'deadline',
          recommendation: 'Cut scope',
          reason: '1 of its 2 open Tasks fit before 2026-12-20, so cutting 1 keeps the date',
          missionId,
          deadline: { targetDate: '2026-12-20', mayMove: true }
        }
      }
    ])
    expect(actionsOf(ran)).toEqual([
      [
        'asked',
        {
          kind: 'deadline_asked',
          missionId,
          targetDate: '2026-12-20',
          questionId,
          recommendation: 'Cut scope',
          detail: '1 of its 2 open Tasks fit before 2026-12-20, so cutting 1 keeps the date'
        }
      ]
    ])
  })

  it('asks when an Event makes the forecast pass it, and never while it holds', async () => {
    const ran = await run({
      standings: read => standing({ openTasks: read < 2 ? 2 : 6 }),
      recordedEvents: [quiet(101), quiet(102), quiet(103), completed]
    })

    expect(deadlineQuestions(ran).map(({ step, recommendation }) => [step, recommendation])).toEqual([
      [question, expect.objectContaining({ option: cutScope })]
    ])
    expect(
      (await run({ standings: () => standing(), recordedEvents: [quiet(101), completed] })).openedDecisions
    ).toEqual([])
  })

  it('asks no second time for the same target date, also after a PM restart, and again once the lead moved it', async () => {
    const events = { recordedEvents: [quiet(101), answered(102, keepGoing), quiet(103), completed] }
    const first = await run({ standings: () => late(), ...events })

    expect(deadlineQuestions(first).map(({ step }) => step)).toEqual([question])
    expect(actionsOf(first).map(([kind]) => kind)).toEqual(['asked', 'kept_going'])

    const restarted = await run({ standings: () => late({ deadlineAsked: true }), ...events })

    expect(restarted.openedDecisions).toEqual([])

    const moved = await run({
      standings: read =>
        read < 2 ? late({ deadlineAsked: true }) : late({ targetDate: '2027-01-10', at: '2027-01-08T00:00:00.000Z' }),
      recordedEvents: [
        quiet(101),
        event(102, 'mission.target_date_changed', { to: '2027-01-10' }),
        quiet(103),
        completed
      ]
    })

    expect(deadlineQuestions(moved).map(({ step }) => step)).toEqual(['ask_deadline:2027-01-10'])
  })

  it('asks at once about a target date an earlier PM Run reported at risk but never asked about', async () => {
    const ran = await run({
      standings: () => late({ reported: { updateId: 'update-1', health: 'at_risk' } }),
      recordedEvents: [completed],
      activities: {
        nextEvents: {
          run: ({ until }: { readonly until?: string | undefined }) =>
            Effect.succeed(
              until === '2026-12-18T00:00:00.000Z' ? { events: [], cursor: 0 } : { events: [completed], cursor: 900 }
            )
        }
      }
    })

    expect(deadlineQuestions(ran).map(({ step }) => step)).toEqual([question])
  })

  it('does not ask about a Mission that is not active, or that completes', async () => {
    const paused = await run({
      standings: () => late({ status: 'paused' }),
      recordedEvents: [quiet(101), completed]
    })

    const done = await run({ standings: read => (read === 0 ? standing() : late()), recordedEvents: [completed] })

    expect([...paused.openedDecisions, ...done.openedDecisions]).toEqual([])
  })

  it('journals why Kitman refused the Question, and does not ask about that date again', async () => {
    const ran = await run({
      standings: () => late(),
      recordedEvents: [quiet(101), quiet(102), completed],
      hostSteps: { [question]: scriptedFailure('No one can see it') }
    })

    expect(actionsOf(ran)).toEqual([
      ['not_asked', { kind: 'deadline_not_asked', missionId, targetDate: '2026-12-20', detail: 'No one can see it' }]
    ])
  })
})

describe("the lead's answer about the target date", () => {
  const moveStep = `move_target_date:${questionId}`

  it('moves it as the Delivery Owner who leads the Mission, by the option or another date', async () => {
    for (const [answer, targetDate] of [
      [moveOption, '2026-12-29'],
      ['{"targetDate":"2027-01-10"}', '2027-01-10']
    ] as const) {
      const ran = await run({
        standings: () => late(),
        recordedEvents: [quiet(101), answered(102, answer), completed],
        hostSteps: { [moveStep]: TargetDateMoved.make({ targetDate }) }
      })

      expect(ran.openedDecisions[0]?.decision.options?.map(option => option.id)).toContain(moveOption)
      expect(ran.steps.filter(step => step.kind === 'move_target_date').map(step => step.name)).toEqual([moveStep])
      expect(actionsOf(ran).at(-1)).toEqual([
        'target_date_moved',
        { kind: 'target_date_moved', missionId, targetDate, questionId }
      ])
    }
  })

  it('cannot be a move when the Delivery Owner is a Vision owner who may not update the Mission', async () => {
    const ran = await run({
      mayMove: false,
      standings: () => late({ at: '2026-12-21T00:00:00.000Z' }),
      recordedEvents: [quiet(101), completed]
    })

    const [asked] = deadlineQuestions(ran)

    expect(asked).toMatchObject({
      options: [cutScope, keepGoing],
      recommendation: { option: keepGoing },
      pm: { deadline: { targetDate: '2026-12-20', mayMove: false } }
    })
    expect(asked?.prompt).toContain('The PM cannot move the target date')
    expect(asked?.prompt).toContain("The Mission's lead can move it on the Mission page.")
  })

  it('changes nothing by itself when it is to cut scope or keep going', async () => {
    for (const [answer, kind, chosen] of [
      [cutScope, 'scope_cut_chosen', 'cut-scope'],
      [keepGoing, 'kept_going', 'keep-going']
    ] as const) {
      const ran = await run({
        standings: () => late(),
        recordedEvents: [quiet(101), answered(102, answer), completed]
      })

      expect(actionsOf(ran).map(([kind]) => kind)).toEqual(['asked', kind])
      expect(actionsOf(ran).at(-1)).toEqual([
        kind,
        { kind: 'deadline_answered', missionId, targetDate: '2026-12-20', questionId, answer: chosen }
      ])
      expect(ran.steps.filter(step => step.kind === 'move_target_date')).toEqual([])
    }
  })

  it('journals target_date_not_moved when Kitman refuses the update, and asks no second time', async () => {
    const reason = 'user-1 no longer leads the Mission'

    const ran = await run({
      standings: () => late(),
      recordedEvents: [quiet(101), answered(102, moveOption), quiet(103), completed],
      hostSteps: { [moveStep]: TargetDateNotMoved.make({ reason }) }
    })

    expect(actionsOf(ran).at(-1)).toEqual([
      'target_date_not_moved',
      { kind: 'target_date_not_moved', missionId, questionId, cause: { kind: 'refused', detail: reason } }
    ])
    expect(ran.openedDecisions).toHaveLength(1)
  })

  it('is not journaled as not applied when Kitman refuses this Run the Step, which leaves it to the next PM Run', async () => {
    const ran = await run({
      standings: () => late(),
      recordedEvents: [quiet(101), answered(102, moveOption), completed],
      hostSteps: { [moveStep]: scriptedFailure('Another Run is the PM of the Mission') }
    })

    expect(actionsOf(ran).at(-1)).toEqual([
      'target_date_move_failed',
      {
        kind: 'target_date_not_moved',
        missionId,
        questionId,
        cause: { kind: 'not-carried-out', detail: 'Another Run is the PM of the Mission' }
      }
    ])
  })

  it('is carried out by the next PM Run when the one that asked ended first', async () => {
    const ran = await run({
      standings: read =>
        read === 0 ? late({ deadlineAsked: true, unappliedMove: 'question-1' }) : late({ targetDate: '2027-01-10' }),
      recordedEvents: [quiet(101), completed],
      hostSteps: { 'move_target_date:question-1': TargetDateMoved.make({ targetDate: '2027-01-10' }) }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(actionsOf(ran).map(([kind]) => kind)).toEqual(['target_date_moved'])
  })

  it('is carried out once when that PM Run also reads its question.settled', async () => {
    const ran = await run({
      standings: read =>
        read === 0 ? late({ deadlineAsked: true, unappliedMove: questionId }) : late({ targetDate: '2027-01-10' }),
      recordedEvents: [answered(101, '2027-01-10'), completed],
      hostSteps: { [moveStep]: TargetDateMoved.make({ targetDate: '2027-01-10' }) }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(actionsOf(ran).map(([kind]) => kind)).toEqual(['target_date_moved'])
  })
})
