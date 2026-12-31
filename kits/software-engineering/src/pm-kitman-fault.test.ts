import { describe, expect, it } from 'bun:test'
import {
  type DiagnosisGrounds,
  type KitmanBugFiled,
  type RecordedEvent,
  scriptedFailure,
  testLoop
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import pmMission from './pm-mission'
import { PmDiagnosis } from './pm-nonconvergence'
import { workActionsOf } from './pm-update.test-support'

const missionId = 'mission-1'

const suspectedCause = 'The Runner dropped its Output.'

let sequence = 0

const event = (type: string, data: RecordedEvent['data']): RecordedEvent => {
  sequence += 1

  return {
    sequence,
    id: `${type}:${sequence}`,
    type,
    occurredAt: '2026-12-10T10:00:00.000Z',
    correlation: { missionId },
    data: { missionId, ...data }
  }
}

/** The Build of the Task the PM retried before, failed again. */
const failedAgain = (task: string) =>
  event('run.failed', {
    loop: 'build',
    runId: `build-${task}`,
    taskId: task,
    attempt: 2,
    retriedByRunId: 'pm-child-1',
    step: 'implement',
    stepKind: 'agent',
    errorClass: 'OutputInvalid'
  })

const fixed = (blockerTaskId = 'blocker-1') =>
  event('feedback.fixed', { feedbackId: 'feedback-1', blockerTaskId, fixReleaseTag: '0.168.0' })

const completed = () => event('mission.completed', {})

const keyOf = (task: string) => `build-${task}:2`

const grounds = (task: string, runs: DiagnosisGrounds['runs'] = []): DiagnosisGrounds => ({
  task: {
    id: task,
    key: task.toUpperCase(),
    title: 'Export the report',
    acceptanceCriteria: ['Exports a CSV'],
    labels: [],
    requestedByPerson: false,
    closed: false,
    parked: false
  },
  mission: { id: missionId, name: 'Launch', outOfScope: [] },
  runs: [{ id: `build-${task}`, loop: 'build', status: 'failed', steps: [] }, ...runs]
})

const filed = (rest: Partial<KitmanBugFiled> = {}): KitmanBugFiled => ({
  blockerTaskId: 'blocker-1',
  blockerTaskKey: 'KIT-9',
  errorClass: 'OutputInvalid',
  created: true,
  sending: 'agent',
  ...rest
})

type Script = Omit<Parameters<typeof testLoop>[1], 'input'>

const run = async (script: Script) => {
  const ran = await Effect.runPromise(testLoop(pmMission, { input: { missionId }, ...script }))

  expect(ran.result).toEqual(Exit.succeed({ missionId, status: 'completed', reason: 'Its Mission completed' }))

  return ran
}

type Ran = Awaited<ReturnType<typeof run>>

/** What the script holds for one Task whose diagnosis finds Kitman at fault. */
const fault = (task: string, blocker: KitmanBugFiled, read = grounds(task), runIds = [`build-${task}`]) => ({
  outputs: {
    [`diagnose:${keyOf(task)}`]: Schema.encodeSync(Schema.toCodecJson(PmDiagnosis))({
      diagnosis: { _tag: 'KitmanFault', runIds, suspectedCause }
    })
  },
  hostSteps: {
    [`pm_run:${keyOf(task)}`]: { pm: true },
    [`diagnosis_grounds:${keyOf(task)}`]: read,
    [`file_kitman_bug:${keyOf(task)}`]: blocker
  }
})

const faulted = (blocker: KitmanBugFiled, script: Script = {}, read?: DiagnosisGrounds, runIds?: string[]) => {
  const scripted = fault('task-1', blocker, read, runIds)

  return run({
    recordedEvents: [failedAgain('task-1'), completed()],
    ...script,
    outputs: scripted.outputs,
    hostSteps: { ...scripted.hostSteps, ...script.hostSteps }
  })
}

const actions = (ran: Ran) =>
  workActionsOf(ran.journal.activities)
    .filter(({ entry }) => !entry.kind.includes('.'))
    .map(({ entry }) => ({ kind: entry.kind, subject: entry.subject.id, fact: entry.fact }))

const kinds = (ran: Ran) => actions(ran).map(action => action.kind)

const requests = (ran: Ran, kind: string) =>
  ran.hostRequests.filter(asked => asked.kind === kind).map(({ request }) => request)

const builds = (ran: Ran) => ['start_run', 'start_child', 'retry_run'].flatMap(kind => requests(ran, kind))

const question = `test-question/ask_kitman_bug:${keyOf('task-1')}`

/** The Question's settling, as Kitman records it for the PM's Run. */
const settled = (outcome: RecordedEvent['data']) =>
  event('question.settled', { questionId: question, runId: 'test-run', name: 'feedback_confirm', ...outcome })

describe('a Task a Kitman fault keeps from converging', () => {
  it('is parked and blocked by a filed blocker, and its bug sent, when agents may send', async () => {
    const ran = await faulted(filed())

    expect(requests(ran, 'park_task')).toEqual([
      { taskId: 'task-1', missionId, note: expect.stringContaining('build-task-1') }
    ])
    expect(requests(ran, 'file_kitman_bug')).toEqual([
      { missionId, taskId: 'task-1', runIds: ['build-task-1'], suspectedCause }
    ])
    expect(requests(ran, 'send_kitman_bug')).toEqual([
      { missionId, blockerTaskId: 'blocker-1', runIds: ['build-task-1'] }
    ])
    expect(requests(ran, 'confirm_kitman_bug')).toEqual([])
    expect(builds(ran)).toEqual([])
    expect(kinds(ran)).toEqual(['handed_on', 'blocker_filed', 'parked', 'feedback_sent'])
    expect(actions(ran)[1]?.fact).toEqual({
      kind: 'blocker_filed',
      blockerTaskId: 'blocker-1',
      taskId: 'task-1',
      errorClass: 'OutputInvalid',
      created: true
    })
    expect(actions(ran).at(-1)?.fact).toMatchObject({ kind: 'feedback_sent', blockerTaskId: 'blocker-1' })
  })

  it('has its bug prepared and the lead asked, with a recommendation, when agents may not send', async () => {
    const ran = await faulted(filed({ sending: 'person' }))

    expect(requests(ran, 'send_kitman_bug')).toEqual([])
    expect(requests(ran, 'confirm_kitman_bug')).toEqual([
      {
        missionId,
        blockerTaskId: 'blocker-1',
        runIds: ['build-task-1'],
        recommendation: 'Send',
        reason: expect.stringContaining('KIT-9')
      }
    ])
    expect(ran.openedQuestions).toEqual([])
    expect(kinds(ran)).toEqual(['handed_on', 'blocker_filed', 'parked', 'asked'])
    expect(actions(ran).at(-1)?.fact).toEqual({
      kind: 'kitman_bug_asked',
      blockerTaskId: 'blocker-1',
      questionId: question,
      errorClass: 'OutputInvalid',
      recommendation: 'Send'
    })
  })

  it('tells its suspected cause nowhere but in the blocker it files', async () => {
    for (const sending of ['agent', 'person'] as const) {
      const ran = await faulted(filed({ sending }))
      const elsewhere = ran.hostRequests.filter(({ kind }) => kind !== 'file_kitman_bug')

      expect(JSON.stringify([elsewhere, actions(ran)])).not.toContain(suspectedCause)
    }
  })

  it.each([
    ['handled', []],
    ['no_evidence', ['no-evidence']],
    ['off', ['feedback-off']]
  ] as const)(
    'sends and asks nothing when the bug is %s, and stays parked behind its blocker',
    async (sending, causes) => {
      const ran = await faulted(filed({ sending }))

      expect(requests(ran, 'send_kitman_bug')).toEqual([])
      expect(requests(ran, 'confirm_kitman_bug')).toEqual([])
      expect(kinds(ran)).toEqual(['handed_on', 'blocker_filed', 'parked', ...causes.map(() => 'feedback_not_sent')])

      expect(
        actions(ran)
          .slice(3)
          .map(({ subject, fact }) => [subject, fact])
      ).toEqual(
        causes.map(kind => ['blocker-1', { kind: 'feedback_not_sent', blockerTaskId: 'blocker-1', cause: { kind } }])
      )
    }
  )

  it('files only Runs Kitman listed that every reader of the PM Run may read', async () => {
    const read = grounds('task-1', [
      { id: 'hidden', loop: 'build', status: 'failed', steps: [], withheld: true },
      { id: 'earlier', loop: 'build', status: 'failed', steps: [] }
    ])

    const ran = await faulted(filed(), {}, read, ['earlier', 'hidden', 'made-up-run'])

    expect(requests(ran, 'file_kitman_bug')).toEqual([expect.objectContaining({ runIds: ['earlier'] })])
  })

  it('relates a second Task parked with the same fingerprint to the existing blocker', async () => {
    const first = fault('task-1', filed())
    const second = fault('task-2', filed({ created: false, sending: 'handled' }))

    const ran = await run({
      recordedEvents: [failedAgain('task-1'), failedAgain('task-2'), completed()],
      outputs: { ...first.outputs, ...second.outputs },
      hostSteps: { ...first.hostSteps, ...second.hostSteps }
    })

    expect(requests(ran, 'file_kitman_bug')).toEqual([
      expect.objectContaining({ taskId: 'task-1' }),
      expect.objectContaining({ taskId: 'task-2' })
    ])
    expect(requests(ran, 'send_kitman_bug')).toHaveLength(1)
    expect(actions(ran).filter(({ kind }) => kind === 'blocker_filed')).toEqual([
      {
        kind: 'blocker_filed',
        subject: 'task-1',
        fact: expect.objectContaining({ blockerTaskId: 'blocker-1', created: true })
      },
      {
        kind: 'blocker_filed',
        subject: 'task-2',
        fact: expect.objectContaining({ blockerTaskId: 'blocker-1', created: false })
      }
    ])
  })

  it('is left alone when it closed meanwhile', async () => {
    const ran = await faulted(filed(), {
      hostSteps: { [`file_kitman_bug:${keyOf('task-1')}`]: scriptedFailure('It is completed', 'task_closed') }
    })

    expect(requests(ran, 'park_task')).toEqual([])
    expect(kinds(ran)).toEqual(['handed_on', 'not_needed'])
  })

  it('has its blocker filed and its bug sent though Kitman refuses to park it', async () => {
    const ran = await faulted(filed(), {
      hostSteps: { [`park:${keyOf('task-1')}`]: scriptedFailure('No Backlog state', 'no_backlog_state') }
    })

    expect(kinds(ran)).toEqual(['handed_on', 'blocker_filed', 'not_parked', 'feedback_sent'])
  })

  it('keeps the suspected cause in its own note when Kitman refuses its blocker', async () => {
    const ran = await faulted(filed(), {
      hostSteps: { [`file_kitman_bug:${keyOf('task-1')}`]: scriptedFailure('It would block itself', 'step_refused') }
    })

    expect(requests(ran, 'park_task')).toEqual([
      expect.objectContaining({ note: expect.stringMatching(/It would block itself.*The Runner dropped its Output/) })
    ])
  })

  it.each([
    ['its blocker', 'file_kitman_bug', filed(), ['handed_on', 'blocker_not_filed', 'parked']],
    ['its send', 'send_kitman_bug', filed(), ['handed_on', 'blocker_filed', 'parked', 'feedback_not_sent']],
    [
      'its Question',
      'ask_kitman_bug',
      filed({ sending: 'person' }),
      ['handed_on', 'blocker_filed', 'parked', 'not_asked']
    ]
  ])('stays parked, and says so, when Kitman refuses %s', async (_, step, blocker, expected) => {
    const ran = await faulted(blocker, {
      hostSteps: { [`${step}:${keyOf('task-1')}`]: scriptedFailure('Refused', 'step_refused') }
    })

    expect(kinds(ran)).toEqual(expected)
  })
})

describe("the lead's answer about sending a Kitman bug", () => {
  const answered = (outcome: RecordedEvent['data']) => {
    const failed = failedAgain('task-1')

    return faulted(filed({ sending: 'person' }), { recordedEvents: [failed, settled(outcome), completed()] })
  }

  it('links the Feedback a Send produced to the blocker', async () => {
    const ran = await answered({ status: 'answered', answer: 'Send', by: 'person', feedbackId: 'feedback-1' })

    expect(requests(ran, 'block_on_feedback')).toEqual([
      { missionId, blockerTaskId: 'blocker-1', feedbackId: 'feedback-1' }
    ])
    expect(kinds(ran)).toEqual(['handed_on', 'blocker_filed', 'parked', 'asked', 'feedback_sent'])
    expect(actions(ran).at(-1)?.fact).toEqual({
      kind: 'feedback_sent',
      blockerTaskId: 'blocker-1',
      feedbackId: 'feedback-1',
      cause: { kind: 'answer', questionId: question }
    })
  })

  it.each([
    ["on Don't send", { status: 'answered', answer: "Don't send", by: 'person' }, 'declined' as const],
    ['when it is canceled', { status: 'no_longer_needed', closedBecause: 'withdrawn' }, 'question-canceled' as const]
  ])('keeps the blocker and the parked Task as they are %s', async (_, outcome, cause) => {
    const ran = await answered(outcome)

    expect(requests(ran, 'block_on_feedback')).toEqual([])
    expect(requests(ran, 'unpark_tasks')).toEqual([])
    expect(requests(ran, 'park_task')).toHaveLength(1)
    expect(builds(ran)).toEqual([])
    expect(kinds(ran)).toEqual(['handed_on', 'blocker_filed', 'parked', 'asked', 'feedback_not_sent'])
    expect(actions(ran).at(-1)?.fact).toEqual({
      kind: 'feedback_not_sent',
      blockerTaskId: 'blocker-1',
      cause: { kind: cause }
    })
  })
})

describe('feedback.fixed for a blocker of the Mission', () => {
  it('moves each parked Task to pickup in one update and starts no Build itself', async () => {
    const event = fixed()

    const unparked = (taskId: string) => ({
      kind: 'unparked' as const,
      blockerTaskId: 'blocker-1',
      taskId,
      toStateId: 'ready',
      tag: '0.168.0'
    })

    const ran = await run({
      recordedEvents: [event, completed()],
      hostSteps: {
        [`unpark:${event.sequence}`]: {
          unparked: [
            { taskId: 'task-1', stateId: 'ready' },
            { taskId: 'task-2', stateId: 'ready' }
          ],
          withoutPickup: []
        }
      }
    })

    expect(requests(ran, 'unpark_tasks')).toEqual([{ missionId, blockerTaskId: 'blocker-1' }])
    expect(builds(ran)).toEqual([])
    expect(actions(ran)).toEqual([
      { kind: 'rebuilt_after_fix', subject: 'task-1', fact: unparked('task-1') },
      { kind: 'rebuilt_after_fix', subject: 'task-2', fact: unparked('task-2') }
    ])
  })

  it('does nothing on a repeated Event, or for a Task already moved out of Backlog', async () => {
    const [first, again] = [fixed(), fixed()]

    const ran = await run({
      recordedEvents: [first, again, completed()],
      hostSteps: {
        [`unpark:${first.sequence}`]: { unparked: [{ taskId: 'task-1', stateId: 'ready' }], withoutPickup: [] },
        [`unpark:${again.sequence}`]: { unparked: [], withoutPickup: [] }
      }
    })

    expect(kinds(ran)).toEqual(['rebuilt_after_fix'])
    expect(builds(ran)).toEqual([])
  })

  it('says which Tasks stay parked, as their Team has no pickup state or Kitman refuses', async () => {
    const [stuck, refused] = [fixed(), fixed('blocker-2')]

    const ran = await run({
      recordedEvents: [stuck, refused, completed()],
      hostSteps: {
        [`unpark:${stuck.sequence}`]: { unparked: [], withoutPickup: ['task-1'] },
        [`unpark:${refused.sequence}`]: scriptedFailure('Not found', 'not_found')
      }
    })

    expect(actions(ran).map(({ kind, subject }) => [kind, subject])).toEqual([
      ['not_unparked', 'task-1'],
      ['not_unparked', 'blocker-2']
    ])
  })
})
