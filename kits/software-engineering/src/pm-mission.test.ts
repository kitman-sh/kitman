import { describe, expect, it } from 'bun:test'
import {
  actionsOfJournal,
  defineLoop,
  type CaughtUpFailure,
  GateLeft,
  GateStarted,
  nextEvents,
  type PmMission,
  scriptedFailure,
  testLoop,
  type RecordedEvent
} from '@kitman-sh/sdk/loop'
import { GateNotReady, GateStartNotAllowed } from '@kitman/tasks/domain'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { pmAsk } from './pm-ask'
import pmMission, { DiagnosisNeeded, diagnosisNeededOf, passWorkQuestion } from './pm-mission'

const missionId = 'mission-1'

let sequence = 200

const event = (type: string, data: RecordedEvent['data']): RecordedEvent => {
  sequence += 1

  return {
    sequence,
    id: `${type}:${sequence}`,
    type,
    occurredAt: '2026-12-10T10:00:00.000Z',
    correlation: { missionId },
    data
  }
}

const buildFailed = (fields: RecordedEvent['data'] = {}) =>
  event('run.failed', {
    runId: 'build-1',
    loop: 'build',
    taskId: 'task-1',
    attempt: 1,
    step: 'implement',
    stepKind: 'agent',
    errorClass: 'AgentBackendRefusal',
    missionId,
    ...fields
  })

const completed = () => event('mission.completed', { missionId })

const gateReady = () => event('mission.gate_ready', { missionId, gateTaskId: 'gate-1' })

const started = GateStarted.make({ taskId: 'gate-1', stateId: 'ready-for-agents' })

/** The gate's own refusals, as the startGate Step answers them; runner-rpc.real-postgres.test.ts checks the real one. */
const notAllowed = scriptedFailure(
  new GateStartNotAllowed({ taskId: 'gate-1', missionId }).message,
  'gate_start_not_allowed'
)

const notReady = scriptedFailure(
  new GateNotReady({ taskId: 'gate-1', missionId, notReleased: 1 }).message,
  'gate_not_ready'
)

const mission = (fields: Partial<PmMission> = {}) => ({
  id: missionId,
  name: 'Launch',
  status: 'active',
  gateTaskId: 'gate-1',
  gateReady: false,
  may: { updateTargetDate: false, moveGateToPickup: false },
  ...fields
})

const gateStarts = (ran: { readonly steps: readonly { readonly name: string; readonly kind: string }[] }) =>
  ran.steps.filter(step => step.kind === 'start_gate').map(step => step.name)

const run = (script: Omit<Parameters<typeof testLoop>[1], 'input'>) =>
  Effect.runPromise(testLoop(pmMission, { input: { missionId }, ...script }))

const actions = (journal: Parameters<typeof actionsOfJournal>[0]) =>
  actionsOfJournal(journal)
    .filter(({ entry }) => !entry.kind.includes('.'))
    .map(({ entry }) => ({ kind: entry.kind, subject: entry.subject, reason: entry.reason }))

const retries = (ran: { readonly steps: readonly { readonly name: string; readonly kind: string }[] }) =>
  ran.steps.filter(step => step.kind === 'retry_run').map(step => step.name)

describe('pm-mission and a failed Build', () => {
  it("retries a failed Build once, and on its retry's failure hands the Task to diagnosis instead", async () => {
    const script = {
      recordedEvents: [
        buildFailed(),
        buildFailed({ attempt: 2, retriedByRunId: 'pm-child-1', errorClass: 'Unknown' }),
        completed()
      ],
      hostSteps: { 'pm_run:build-1:2': { pm: true } }
    }

    const ran = await run(script)

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(retries(ran)).toEqual(['retry:build-1:1'])
    expect(actions(ran.journal.activities)).toEqual([
      {
        kind: 'retried',
        subject: { type: 'run', id: 'build-1' },
        reason: 'Retried once after AgentBackendRefusal in implement'
      },
      {
        kind: 'handed_on',
        subject: { type: 'task', id: 'task-1' },
        reason: 'Build build-1 failed again after its retry, so its Task needs diagnosis'
      }
    ])

    const replayed = await run({ ...script, journal: ran.journal })

    expect(retries(replayed)).toEqual(retries(ran))
    expect(replayed.activities).toEqual([])
  })

  it("reads, after a PM restart, a failure retried by an earlier PM Run's Child Run as DiagnosisNeeded", async () => {
    const ran = await run({
      recordedEvents: [buildFailed({ attempt: 2, retriedByRunId: 'earlier-pm-child' }), completed()],
      hostSteps: { 'pm_run:build-1:2': { pm: true } }
    })

    expect(retries(ran)).toEqual([])
    expect(ran.steps.filter(step => step.kind === 'pm_run_of').map(step => step.name)).toEqual(['pm_run:build-1:2'])
    expect(actions(ran.journal.activities).map(action => action.kind)).toEqual(['handed_on'])
  })

  it('retries in one PM Run, and a PM Run started after a restart hands the retried failure on', async () => {
    const first = await run({ recordedEvents: [buildFailed(), completed()] })

    expect(retries(first)).toEqual(['retry:build-1:1'])

    const restarted = await run({
      recordedEvents: [buildFailed({ attempt: 2, retriedByRunId: 'first-pm-child' }), completed()],
      hostSteps: { 'pm_run:build-1:2': { pm: true } }
    })

    expect(retries(restarted)).toEqual([])
    expect(actions(restarted.journal.activities).map(action => action.kind)).toEqual(['handed_on'])
  })

  it('journals a retry Kitman refuses as not retried, and goes on driving its Mission', async () => {
    const ran = await run({
      recordedEvents: [buildFailed(), completed()],
      hostSteps: { 'retry:build-1:1': scriptedFailure('run_not_resumable: A running Run cannot be resumed') }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(actions(ran.journal.activities)).toEqual([
      {
        kind: 'not_retried',
        subject: { type: 'run', id: 'build-1' },
        reason: 'Not retried: Kitman refused its retry: run_not_resumable: A running Run cannot be resumed'
      }
    ])
  })

  it('retries a Build a person retried before, since no PM Run did', async () => {
    const ran = await run({
      recordedEvents: [buildFailed({ attempt: 2, retriedByRunId: 'someone-else' }), completed()],
      hostSteps: { 'pm_run:build-1:2': { pm: false } }
    })

    expect(retries(ran)).toEqual(['retry:build-1:2'])
  })

  it('does not retry a Build that failed on a refused approval', async () => {
    const ran = await run({
      recordedEvents: [buildFailed({ errorClass: 'ApprovalRefused', step: 'approve' }), completed()]
    })

    expect(retries(ran)).toEqual([])
    expect(actions(ran.journal.activities)).toEqual([
      {
        kind: 'not_retried',
        subject: { type: 'run', id: 'build-1' },
        reason: 'Not retried: ApprovalRefused in approve is for a person to resolve'
      }
    ])
  })

  it('leaves a failed Run of another Loop alone', async () => {
    const ran = await run({ recordedEvents: [buildFailed({ loop: 'review' }), completed()] })

    expect(retries(ran)).toEqual([])
    expect(actions(ran.journal.activities)).toEqual([])
  })

  it('names the Task and its Build Runs in DiagnosisNeeded', () => {
    expect(diagnosisNeededOf({ taskId: 'task-1', runId: 'build-1' })).toEqual(
      new DiagnosisNeeded({ taskId: 'task-1', runIds: ['build-1'] })
    )
  })
})

describe('pm-mission and its gate Task', () => {
  it.each([
    ['under a Vision', { visionId: 'vision-1' }],
    ['standalone', {}]
  ])('moves the gate Task of a Mission %s to pickup on mission.gate_ready', async (_, fields) => {
    const ready = gateReady()

    const ran = await run({
      recordedEvents: [ready, completed()],
      hostSteps: { mission: mission(fields), [`gate:${ready.sequence}`]: started }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(gateStarts(ran)).toEqual([`gate:${ready.sequence}`])
    expect(actions(ran.journal.activities)).toEqual([
      { kind: 'gate_started', subject: { type: 'task', id: 'gate-1' }, reason: 'Moved its ready gate Task to pickup' }
    ])
  })

  it('journals gate_not_started with the refusal, and moves nothing', async () => {
    const ready = gateReady()

    const ran = await run({
      recordedEvents: [ready, completed()],
      hostSteps: { [`gate:${ready.sequence}`]: notAllowed }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(actions(ran.journal.activities)).toEqual([
      {
        kind: 'gate_not_started',
        subject: { type: 'mission', id: missionId },
        reason: `Not started: ${notAllowed.reason}`
      }
    ])
  })

  it('moves a gate already ready when it starts, with no mission.gate_ready read', async () => {
    const ran = await run({
      recordedEvents: [completed()],
      hostSteps: { mission: mission({ gateReady: true }), 'gate:start': started }
    })

    expect(gateStarts(ran)).toEqual(['gate:start'])
    expect(ran.steps.some(step => step.kind === 'next_events' && step.name === 'gate_ready')).toBe(false)
    expect(actions(ran.journal.activities).map(action => action.kind)).toEqual(['gate_started'])
  })

  it('moves a gate it was refused once mission.lead_changed makes its Delivery Owner the lead', async () => {
    const ready = gateReady()
    const led = event('mission.lead_changed', { missionId, to: 'pm-owner' })

    const ran = await run({
      recordedEvents: [ready, led, completed()],
      hostSteps: { [`gate:${ready.sequence}`]: notAllowed, [`gate:${led.sequence}`]: started }
    })

    expect(gateStarts(ran)).toEqual([`gate:${ready.sequence}`, `gate:${led.sequence}`])
    expect(actions(ran.journal.activities).map(action => action.kind)).toEqual(['gate_not_started', 'gate_started'])
  })

  it('checks no gate on a change of lead once the gate was refused as not ready', async () => {
    const ready = gateReady()
    const led = event('mission.lead_changed', { missionId, to: 'pm-owner' })

    const ran = await run({
      recordedEvents: [ready, led, completed()],
      hostSteps: { [`gate:${ready.sequence}`]: notReady }
    })

    expect(gateStarts(ran)).toEqual([`gate:${ready.sequence}`])
    expect(actions(ran.journal.activities).map(action => action.kind)).toEqual(['gate_not_started'])
  })

  it('checks no gate on a change of lead before the gate was refused', async () => {
    const ran = await run({ recordedEvents: [event('mission.lead_changed', { missionId }), completed()] })

    expect(gateStarts(ran)).toEqual([])
  })

  it('starts a gate again when it becomes ready again after it was moved back', async () => {
    const first = gateReady()
    const again = gateReady()

    const ran = await run({
      recordedEvents: [first, again, completed()],
      hostSteps: { [`gate:${first.sequence}`]: started, [`gate:${again.sequence}`]: started }
    })

    expect(gateStarts(ran)).toEqual([`gate:${first.sequence}`, `gate:${again.sequence}`])
    expect(actions(ran.journal.activities).map(action => action.kind)).toEqual(['gate_started', 'gate_started'])
  })

  it('moves nothing on a replayed mission.gate_ready for a gate already in pickup', async () => {
    const first = gateReady()
    const replayed = gateReady()
    const left = GateLeft.make({ taskId: 'gate-1', stateCategory: 'unstarted' })

    const ran = await run({
      recordedEvents: [first, replayed, completed()],
      hostSteps: { [`gate:${first.sequence}`]: left, [`gate:${replayed.sequence}`]: left }
    })

    expect(gateStarts(ran)).toEqual([`gate:${first.sequence}`, `gate:${replayed.sequence}`])
    expect(actions(ran.journal.activities)).toEqual([])

    const again = await run({ recordedEvents: [first, replayed, completed()], journal: ran.journal })

    expect(gateStarts(again)).toEqual(gateStarts(ran))
    expect(again.activities).toEqual([])
  })
})

const questionAsked = (fields: RecordedEvent['data'] = {}) =>
  event('run.question_asked', {
    runId: 'build-1',
    questionId: 'question-1',
    name: 'scope',
    humanOnly: false,
    missionId,
    ...fields
  })

const passes = (ran: { readonly steps: readonly { readonly name: string; readonly kind: string }[] }) =>
  ran.steps.filter(step => step.kind === 'pass_turn').map(step => step.name)

describe("pm-mission and a work Run's Question", () => {
  it('passes the turn on each non-human-only Question it reads, and leaves a human-only one alone', async () => {
    const script = {
      recordedEvents: [
        questionAsked(),
        questionAsked({ questionId: 'question-2', runId: 'build-2' }),
        questionAsked({ questionId: 'approval-1', humanOnly: true }),
        completed()
      ]
    }

    const ran = await run(script)

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(passes(ran)).toEqual(['pass:question-1', 'pass:question-2'])
    expect(actions(ran.journal.activities)).toEqual([
      {
        kind: 'passed',
        subject: { type: 'question', id: 'question-1' },
        reason: "Passed: the PM decides no work Run's Question yet"
      },
      {
        kind: 'passed',
        subject: { type: 'question', id: 'question-2' },
        reason: "Passed: the PM decides no work Run's Question yet"
      }
    ])

    const replayed = await run({ ...script, journal: ran.journal })

    expect(passes(replayed)).toEqual(passes(ran))
    expect(replayed.activities).toEqual([])
  })

  it("hands a plan's review on to a person with its reasons rather than passing it, and approves no plan", async () => {
    const script = {
      recordedEvents: [
        questionAsked({ questionId: 'review-1', runId: 'plan-1', name: 'planReviewed[1]/review' }),
        questionAsked(),
        completed()
      ]
    }

    const ran = await run(script)

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(passes(ran)).toEqual(['pass:question-1'])
    expect(ran.steps.filter(step => step.kind === 'pm_answer')).toEqual([])
    expect(ran.steps.filter(step => step.kind === 'hand_on').map(step => step.name)).toEqual(['hand_on:review-1'])
    expect(actions(ran.journal.activities)).toEqual([
      {
        kind: 'handed_on',
        subject: { type: 'question', id: 'review-1' },
        reason: expect.stringContaining('points the plan reviewer still disputes, which no default approves')
      },
      {
        kind: 'passed',
        subject: { type: 'question', id: 'question-1' },
        reason: "Passed: the PM decides no work Run's Question yet"
      }
    ])

    const replayed = await run({ ...script, journal: ran.journal })

    expect(replayed.activities).toEqual([])
  })

  it('goes on to the next Question when Kitman refuses a pass, journaling no pass for it', async () => {
    const ran = await run({
      recordedEvents: [questionAsked(), questionAsked({ questionId: 'question-2', runId: 'build-2' }), completed()],
      hostSteps: {
        'pass:question-1': scriptedFailure(
          "pm_turn_not_open: The PM's turn on this Question has ended, so it is a person's to answer",
          'pm_turn_not_open'
        )
      }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(passes(ran)).toEqual(['pass:question-1', 'pass:question-2'])
    expect(actions(ran.journal.activities)).toEqual([
      {
        kind: 'passed',
        subject: { type: 'question', id: 'question-2' },
        reason: "Passed: the PM decides no work Run's Question yet"
      }
    ])
  })

  it("passes a work Question's turn while its own pmAsk Question is still open, with no clock", async () => {
    const askingThenReading = defineLoop({
      id: 'pm-asking-then-reading',
      title: 'PM asking, then reading',
      agents: {},
      checkout: 'none',
      capabilities: ['ask'],
      input: Schema.Struct({}),
      output: Schema.Unknown,
      run: () =>
        Effect.gen(function* () {
          const own = yield* pmAsk('scope', {
            kind: 'mission_scope',
            prompt: 'Narrow the Mission?',
            options: ['Narrow', 'Keep'],
            recommendation: 'Narrow',
            reason: 'Saved carts add two weeks.',
            subject: { type: 'mission', id: missionId }
          })

          const read = yield* nextEvents('events:1', {
            types: ['run.question_asked'],
            correlate: { missionId },
            after: 0
          })

          for (const asked of read.events) yield* passWorkQuestion(asked)

          return own
        })
    })

    const ran = await Effect.runPromise(
      testLoop(askingThenReading, { input: {}, attended: true, recordedEvents: [questionAsked()] })
    )

    expect(ran.result).toEqual(Exit.succeed({ questionId: 'test-question/scope', runId: 'test-run' }))
    expect(ran.openedQuestions.map(question => [question.step, question.settled])).toEqual([['scope', false]])
    expect(passes(ran)).toEqual(['pass:question-1'])
  })
})

describe('pm-mission turned on mid-Mission', () => {
  it('retries once, at its start, a Build of its Mission that failed before it started, and journals the action', async () => {
    const done = completed()

    const ran = await Effect.runPromise(
      testLoop(pmMission, {
        input: { missionId, after: done.sequence - 1 },
        recordedEvents: [done],
        hostSteps: {
          catch_up: {
            failedRuns: [
              {
                runId: 'build-1',
                loop: 'build',
                taskId: 'task-1',
                attempt: 1,
                step: 'implement',
                stepKind: 'agent',
                errorClass: 'AgentBackendRefusal',
                occurredAt: '2026-12-13T00:01:00.000Z'
              }
            ],
            openQuestions: []
          }
        }
      })
    )

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(retries(ran)).toEqual(['retry:build-1:1'])
    expect(actions(ran.journal.activities)).toEqual([
      {
        kind: 'retried',
        subject: { type: 'run', id: 'build-1' },
        reason: 'Retried once after AgentBackendRefusal in implement'
      }
    ])
  })

  const caughtUpFailure = (fields: Partial<CaughtUpFailure> = {}): CaughtUpFailure => ({
    runId: 'build-1',
    loop: 'build',
    taskId: 'task-1',
    attempt: 1,
    step: 'implement',
    stepKind: 'agent',
    errorClass: 'AgentBackendRefusal',
    occurredAt: '2026-12-13T00:01:00.000Z',
    ...fields
  })

  const turnedOn = (
    script: Omit<Parameters<typeof testLoop>[1], 'input' | 'recordedEvents'>,
    events: RecordedEvent[] = []
  ) => {
    const done = completed()

    return Effect.runPromise(
      testLoop(pmMission, {
        input: { missionId, after: Math.min(done.sequence, ...events.map(read => read.sequence)) - 1 },
        recordedEvents: [...events, done],
        ...script
      })
    )
  }

  it('hands on, rather than retrying again, a failed Build a PM Run already retried once', async () => {
    const ran = await turnedOn({
      hostSteps: {
        catch_up: {
          failedRuns: [caughtUpFailure({ attempt: 2, retriedByRunId: 'earlier-pm-child', errorClass: 'Unknown' })],
          openQuestions: []
        },
        'pm_run:build-1:2': { pm: true }
      }
    })

    expect(retries(ran)).toEqual([])
    expect(actions(ran.journal.activities)).toEqual([
      {
        kind: 'handed_on',
        subject: { type: 'task', id: 'task-1' },
        reason: 'Build build-1 failed again after its retry, so its Task needs diagnosis'
      }
    ])
  })

  it('journals each Run it caught up on, a failed one and one with an open Question', async () => {
    const ran = await turnedOn({
      hostSteps: {
        catch_up: {
          failedRuns: [caughtUpFailure({ runId: 'land-1', loop: 'land', errorClass: 'Unknown' })],
          openQuestions: [
            { runId: 'build-2', questionId: 'question-1', humanOnly: true, occurredAt: '2026-12-12T09:00:00.000Z' }
          ]
        }
      }
    })

    expect(retries(ran)).toEqual([])
    expect(
      actionsOfJournal(ran.journal.activities)
        .filter(({ entry }) => entry.kind !== 'mission.completed')
        .map(({ entry }) => [entry.kind, entry.subject])
    ).toEqual([
      ['run.failed', { type: 'run', id: 'land-1' }],
      ['run.question_asked', { type: 'run', id: 'build-2' }]
    ])
  })

  it('follows a failure it caught up on once, though its run.failed is read after', async () => {
    const ran = await turnedOn({ hostSteps: { catch_up: { failedRuns: [caughtUpFailure()], openQuestions: [] } } }, [
      buildFailed()
    ])

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(retries(ran)).toEqual(['retry:build-1:1'])
    expect(actions(ran.journal.activities).map(action => action.kind)).toEqual(['retried'])
  })

  it('catches up once, so a replay retries nothing again', async () => {
    const script = { hostSteps: { catch_up: { failedRuns: [caughtUpFailure()], openQuestions: [] } } }
    const ran = await turnedOn(script)
    const replayed = await turnedOn({ ...script, journal: ran.journal })

    expect(replayed.activities).toEqual([])
    expect(retries(replayed)).toEqual(['retry:build-1:1'])
  })
})
