import { describe, expect, it } from 'bun:test'
import {
  capabilitiesOf,
  type DiagnosisGrounds,
  type RecordedEvent,
  scriptedFailure,
  testLoop
} from '@kitman-sh/sdk/loop'
import * as Exit from 'effect/Exit'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import build from './build'
import standingPm from './pm'
import pmMission from './pm-mission'
import { PmDiagnosis } from './pm-nonconvergence'
import { workActionsOf, workLaunchesOf } from './pm-update.test-support'

const missionId = 'mission-1'

const criteria = ['Exports a CSV', 'Exports a PDF']

const outOfScope = ['Spreadsheet formulas', 'Scheduled exports']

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

const failedBuild = (data: RecordedEvent['data']) =>
  event('run.failed', {
    loop: 'build',
    taskId: 'task-1',
    attempt: 1,
    step: 'implement',
    stepKind: 'agent',
    errorClass: 'OutputInvalid',
    ...data
  })

/** The Build the PM retried before, failed again. */
const failedAgain = () => failedBuild({ runId: 'build-1', attempt: 2, retriedByRunId: 'pm-child-1' })

const failedRebuild = (data: RecordedEvent['data'] = {}) =>
  failedBuild({ runId: 'rebuild-1', purpose: 'pm:narrowed', ...data })

const failedTakeover = () =>
  failedBuild({ runId: 'takeover-1', purpose: 'pm:takeover', parentRunId: 'pm-mission-run-1' })

const completed = () => event('mission.completed', {})

const grounds = (
  task: Partial<DiagnosisGrounds['task']> = {},
  rest: Partial<Omit<DiagnosisGrounds, 'task'>> = {}
): DiagnosisGrounds => ({
  task: {
    id: 'task-1',
    key: 'KIT-1',
    title: 'Export the report',
    promise: 'A person exports the report.',
    acceptanceCriteria: criteria,
    labels: [],
    requestedByPerson: false,
    closed: false,
    parked: false,
    ...task
  },
  mission: { id: missionId, name: 'Launch', promise: 'Reports leave Kitman.', outOfScope },
  runs: [
    {
      id: 'build-1',
      loop: 'build',
      status: 'failed',
      failure: 'OutputInvalid in implement',
      steps: [{ name: 'implement', status: 'failed', failure: 'OutputInvalid' }]
    }
  ],
  ...rest
})

const rebuilt = {
  narrowed: { runId: 'rebuild-1', status: 'failed' as const, steer: 'Write the CSV by hand, without the library.' }
}

type Diagnosis = PmDiagnosis['diagnosis']

/** The Output its agent submits for a diagnosis. */
const encoded = (diagnosis: Diagnosis, lesson?: PmDiagnosis['lesson']) =>
  Schema.encodeSync(Schema.toCodecJson(PmDiagnosis))({ diagnosis, ...(lesson === undefined ? undefined : { lesson }) })

type NarrowDiagnosis = Extract<Diagnosis, { _tag: 'Narrow' }>

const splitOff = {
  title: 'Export the report as a PDF',
  promise: 'A person exports the report as a PDF.',
  body: 'Split off, as one Build could not do both.',
  criteria: ['Exports a PDF'],
  outOfScope: []
}

const narrow: NarrowDiagnosis = {
  _tag: 'Narrow',
  keep: ['Exports a CSV'],
  splitOff,
  steer: 'Write the CSV by hand, without the library.'
}

const askLead: Extract<Diagnosis, { _tag: 'Ask' }> = {
  _tag: 'Ask',
  kind: 'person_approval',
  recommendation: 'Take over',
  reason: 'The standing order keeps release-blocker Tasks out of Backlog.',
  options: ['Take over', 'Park']
}

const again = 'build-1:2'

type Script = Omit<Parameters<typeof testLoop>[1], 'input'>

const run = async (script: Script) => {
  const ran = await Effect.runPromise(testLoop(pmMission, { input: { missionId }, ...script }))

  expect(ran.result).toEqual(Exit.succeed({ missionId, status: 'completed', reason: 'Its Mission completed' }))

  return ran
}

type Ran = Awaited<ReturnType<typeof run>>

/** Runs the PM on the retried Build's second failure, with what its diagnose Step returns. */
const diagnosed = (diagnosis: Diagnosis, read: DiagnosisGrounds = grounds(), script: Script = {}) =>
  run({
    recordedEvents: [failedAgain(), completed()],
    ...script,
    outputs: { [`diagnose:${again}`]: encoded(diagnosis), ...script.outputs },
    hostSteps: {
      [`pm_run:${again}`]: { pm: true },
      [`diagnosis_grounds:${again}`]: read,
      ...script.hostSteps
    }
  })

const question = `test-question/ask_diagnosis:${again}`

/** The same, with the lead's answer to the Question it asks, read in a turn before the Mission completes. */
const answered = (
  answer: string,
  diagnosis: Diagnosis,
  read: DiagnosisGrounds = grounds(),
  later: DiagnosisGrounds = read
) => {
  const done = completed()

  return diagnosed(diagnosis, read, {
    recordedEvents: [failedAgain()],
    answers: { [`ask_diagnosis:${again}`]: answer },
    hostSteps: {
      [`diagnosis_grounds:answer:${question}`]: later,
      'events:3': { events: [done], cursor: done.sequence }
    }
  })
}

const actions = (ran: Ran) =>
  workActionsOf(ran.journal.activities)
    .filter(({ entry }) => !entry.kind.includes('.'))
    .map(({ entry }) => ({ kind: entry.kind, subject: entry.subject.id, fact: entry.fact, reason: entry.reason }))

const kinds = (ran: Ran) => actions(ran).map(action => action.kind)

const requests = (ran: Ran, kind: string) =>
  ran.hostRequests.filter(asked => asked.kind === kind).map(({ request }) => request)

const starts = (ran: Ran) => [...requests(ran, 'start_run'), ...requests(ran, 'start_child')]

const parks = (ran: Ran) => requests(ran, 'park_task')

const rebuildOfTask = (steer: string) => ({
  loop: 'build',
  input: { taskId: 'task-1' },
  taskId: 'task-1',
  purpose: 'pm:narrowed',
  idempotencyKey: 'pm:narrowed:task-1',
  steer
})

describe('a Task whose Build failed again after its retry', () => {
  it('is narrowed once: the moved criteria go to a new Task, and one Build of purpose pm:narrowed starts', async () => {
    const ran = await diagnosed(narrow)

    expect(requests(ran, 'narrow_task')).toEqual([
      {
        taskId: 'task-1',
        missionId,
        keep: ['Exports a CSV'],
        splitOff: {
          title: splitOff.title,
          promise: splitOff.promise,
          body: splitOff.body,
          criteria: ['Exports a PDF']
        }
      }
    ])
    expect(starts(ran)).toEqual([expect.objectContaining(rebuildOfTask(narrow.steer))])
    expect(parks(ran)).toEqual([])
    expect(kinds(ran)).toEqual(['handed_on', 'narrowed'])
    expect(actions(ran).at(-1)?.fact).toEqual({
      kind: 'task_narrowed',
      taskId: 'task-1',
      startedRunId: expect.any(String),
      splitOffTaskId: 'split-off:task-1',
      detail: narrow.steer
    })

    const replayed = await diagnosed(narrow, grounds(), { journal: ran.journal, recordedEvents: [] })

    expect(replayed.activities).toEqual([])
  })

  it('is rebuilt with all its criteria, and edited nowhere, when only the steer changes', async () => {
    const ran = await diagnosed({ _tag: 'Narrow', keep: criteria, steer: 'Read the failing test first.' })

    expect(requests(ran, 'narrow_task')).toEqual([])
    expect(starts(ran)).toEqual([expect.objectContaining(rebuildOfTask('Read the failing test first.'))])
  })

  it('shows its diagnose Step the Task, the Mission scope and its Runs, and no person is asked', async () => {
    const ran = await diagnosed(narrow, grounds({ labels: ['release-blocker'] }))
    const [launch] = workLaunchesOf(ran.agentLaunches)

    expect(workLaunchesOf(ran.agentLaunches).map(({ agent, step }) => [agent, step])).toEqual([
      ['pm', `diagnose:${again}`]
    ])

    for (const shown of [...criteria, ...outOfScope, 'release-blocker', 'build-1', 'OutputInvalid in implement'])
      expect(launch?.prompt).toContain(shown)

    expect(ran.openedQuestions).toEqual([])
  })

  it('is parked with the note the diagnosis gives', async () => {
    const ran = await diagnosed({ _tag: 'Park', note: 'It waits on the PDF licence.' })

    expect(parks(ran)).toEqual([{ taskId: 'task-1', missionId, note: 'It waits on the PDF licence.' }])
    expect(starts(ran)).toEqual([])
    expect(kinds(ran)).toEqual(['handed_on', 'parked'])
  })

  it('is parked on a Kitman fault, its note naming the Runs that show it and none Kitman did not list', async () => {
    const ran = await diagnosed({
      _tag: 'KitmanFault',
      runIds: ['build-1', 'made-up-run'],
      suspectedCause: 'The Runner dropped its Output.'
    })

    expect(parks(ran)).toEqual([
      {
        taskId: 'task-1',
        missionId,
        note: 'Kitman itself looks at fault, in Runs build-1: a blocker Task in its Mission waits on the fix'
      }
    ])
    expect(kinds(ran).slice(0, 3)).toEqual(['handed_on', 'blocker_filed', 'parked'])
  })

  it('is asked about, not parked, when the diagnose Step fails, as a standing order may forbid parking it', async () => {
    const ran = await run({
      recordedEvents: [failedAgain(), completed()],
      hostSteps: { [`pm_run:${again}`]: { pm: true }, [`diagnosis_grounds:${again}`]: grounds() }
    })

    expect(ran.openedQuestions[0]?.request).toMatchObject({ recommended: 'Park', pm: { kind: 'person_approval' } })
    expect(parks(ran)).toEqual([])
    expect(kinds(ran)).toEqual(['handed_on', 'asked'])
  })

  it('is parked when Kitman refuses its narrowing, and started nowhere', async () => {
    const ran = await diagnosed(narrow, grounds(), {
      hostSteps: { [`narrow:${again}`]: scriptedFailure('Its criteria changed', 'narrow_criteria_mismatch') }
    })

    expect(starts(ran)).toEqual([])
    expect(parks(ran)).toEqual([
      { taskId: 'task-1', missionId, note: 'Kitman refused to narrow it: Its criteria changed' }
    ])
  })

  it.each([
    ['another Run works on it', 'task_run_unsettled', ['handed_on', 'not_needed'], 0],
    ['Kitman refuses it otherwise', 'task_not_ready', ['handed_on', 'parked'], 1]
  ])('has no rebuild when %s', async (_, code, expected, parked) => {
    const ran = await diagnosed(narrow, grounds(), {
      hostSteps: { [`rebuild:${again}`]: scriptedFailure('Refused', code) }
    })

    expect(kinds(ran)).toEqual(expected)
    expect(parks(ran)).toHaveLength(parked)
  })

  it.each<[string, DiagnosisGrounds]>([
    ['closed', grounds({ closed: true })],
    ['parked by the PM', grounds({ parked: true })],
    ['in its narrowed rebuild', grounds({}, { narrowed: { runId: 'rebuild-1', status: 'running' } })],
    ['in its take-over', grounds({}, { ...rebuilt, takeover: { runId: 'takeover-1', status: 'running' } })]
  ])('is left alone, undiagnosed, when it is %s', async (_, read) => {
    const ran = await diagnosed(narrow, read)

    expect(workLaunchesOf(ran.agentLaunches)).toEqual([])
    expect(starts(ran)).toEqual([])
    expect(parks(ran)).toEqual([])
    expect(kinds(ran)).toEqual(['handed_on', 'not_needed'])
  })

  it('journals not_parked when Kitman refuses to park it, and goes on driving its Mission', async () => {
    const ran = await diagnosed({ _tag: 'Park', note: 'Blocked.' }, grounds(), {
      hostSteps: { [`park:${again}`]: scriptedFailure('Not allowed', 'not_the_pm') }
    })

    expect(kinds(ran)).toEqual(['handed_on', 'not_parked'])
  })
})

describe('a lesson the diagnosis returns', () => {
  const lesson = { text: 'Build exports without the PDF library.', about: 'mission' as const }

  const parked: Diagnosis = { _tag: 'Park', note: 'It waits on the PDF licence.' }

  const learned = (returned: NonNullable<PmDiagnosis['lesson']>, script: Script = {}) =>
    diagnosed(parked, grounds(), {
      ...script,
      outputs: { [`diagnose:${again}`]: encoded(parked, returned), ...script.outputs }
    })

  it('is proposed as Memory about the Mission for its reviewers, and journaled with the Memory id', async () => {
    const ran = await learned(lesson)
    const [proposed] = actions(ran).filter(action => action.kind === 'lesson_proposed')

    expect(requests(ran, 'propose_lesson')).toEqual([{ missionId, ...lesson }])
    expect(ran.journal.activities[`propose_lesson/lesson:${again}/1`]).toEqual({
      _tag: 'Success',
      value: { status: 'proposed', memoryId: 'memory-lesson-1' }
    })
    expect(proposed?.fact).toEqual({
      kind: 'lesson_proposed',
      missionId,
      about: 'mission',
      memoryId: 'memory-lesson-1'
    })
    expect(kinds(ran)).toEqual(['handed_on', 'lesson_proposed', 'parked'])

    const replayed = await learned(lesson, { journal: ran.journal, recordedEvents: [] })

    expect(replayed.activities).toEqual([])
  })

  it('is proposed about the Vision when it says so', async () => {
    const ran = await learned({ ...lesson, about: 'vision' })

    expect(requests(ran, 'propose_lesson')).toEqual([{ missionId, ...lesson, about: 'vision' }])
  })

  it('is proposed about the Mission instead when its Vision is seen more widely', async () => {
    const ran = await learned(
      { ...lesson, about: 'vision' },
      { hostSteps: { [`lesson:${again}`]: scriptedFailure('Seen more widely', 'vision_seen_more_widely') } }
    )

    const [proposed] = actions(ran).filter(action => action.kind.startsWith('lesson_'))

    expect(requests(ran, 'propose_lesson')).toEqual([
      { missionId, ...lesson, about: 'vision' },
      { missionId, ...lesson }
    ])
    expect(kinds(ran)).toEqual(['handed_on', 'lesson_proposed', 'parked'])
    expect(proposed?.fact).toMatchObject({ kind: 'lesson_proposed', missionId, about: 'mission' })
  })

  it('is not proposed twice while the first is open, which is journaled with nothing of the open proposal', async () => {
    const first = failedAgain()
    const other = failedBuild({ runId: 'build-2', taskId: 'task-2', attempt: 2, retriedByRunId: 'pm-child-1' })
    const reworded = { ...lesson, text: ' build exports  without the PDF Library. ' }

    const ran = await learned(lesson, {
      recordedEvents: [first, other, completed()],
      hostSteps: {
        'pm_run:build-2:2': { pm: true },
        'diagnosis_grounds:build-2:2': grounds({ id: 'task-2', key: 'KIT-2' })
      },
      outputs: { 'diagnose:build-2:2': encoded(parked, reworded) }
    })

    const lessons = actions(ran).filter(action => action.kind.startsWith('lesson_'))

    expect(lessons.map(action => action.kind)).toEqual(['lesson_proposed', 'lesson_already_proposed'])
    expect(lessons[1]).toMatchObject({ subject: 'task-2' })
    expect(lessons[1]?.fact).toEqual({ kind: 'lesson_already_proposed', missionId, about: 'mission' })
    expect(parks(ran)).toHaveLength(2)
  })

  it('holds nothing back when Kitman refuses it', async () => {
    const ran = await learned(
      { ...lesson, about: 'vision' },
      { hostSteps: { [`lesson:${again}`]: scriptedFailure('It serves no Vision', 'mission_without_vision') } }
    )

    expect(kinds(ran)).toEqual(['handed_on', 'lesson_not_proposed', 'parked'])
  })

  it.each(['', 'x'.repeat(10_001)])('is held to the length of Memory', text => {
    expect(Schema.is(PmDiagnosis)({ diagnosis: parked, lesson: { ...lesson, text } })).toBe(false)
  })
})

describe('a narrowed rebuild that failed', () => {
  const key = 'rebuild-1:1'

  const afterRebuild = (read: DiagnosisGrounds, script: Script = {}) =>
    run({
      recordedEvents: [failedRebuild(), completed()],
      ...script,
      hostSteps: { [`diagnosis_grounds:${key}`]: read, ...script.hostSteps }
    })

  it('is taken over, for a Task a person asked for, by one Child Run Build of purpose pm:takeover', async () => {
    const ran = await afterRebuild(grounds({ requestedByPerson: true }, rebuilt))

    expect(starts(ran)).toEqual([
      expect.objectContaining({
        loop: 'build',
        input: { taskId: 'task-1' },
        purpose: 'pm:takeover',
        steer: expect.stringContaining(rebuilt.narrowed.steer)
      })
    ])
    expect(ran.childRuns.map(({ loop, step }) => [loop, step])).toEqual([['build', `take_over:${key}`]])
    expect(ran.startedRuns).toEqual([])
    expect(workLaunchesOf(ran.agentLaunches)).toEqual([])
    expect(parks(ran)).toEqual([])
    expect(kinds(ran)).toEqual(['took_over'])
    expect(actions(ran)[0]?.fact).toMatchObject({
      kind: 'task_taken_over',
      taskId: 'task-1',
      cause: { kind: 'not-converged' }
    })
  })

  it('parks a Task no person asked for, in Backlog, with a note that says why', async () => {
    const ran = await afterRebuild(grounds({}, rebuilt))

    expect(starts(ran)).toEqual([])
    expect(parks(ran)).toEqual([
      { taskId: 'task-1', missionId, note: expect.stringContaining('its narrowed rebuild rebuild-1 did not converge') }
    ])
    expect(kinds(ran)).toEqual(['parked'])
    expect(actions(ran)[0]).toMatchObject({
      reason: '',
      fact: {
        kind: 'task_parked',
        taskId: 'task-1',
        toStateId: 'backlog',
        cause: { kind: 'not-converged' },
        detail: expect.stringContaining('its narrowed rebuild rebuild-1 did not converge')
      }
    })
  })

  it('is recognized by its purpose after a restart, whose catch-up narrows no Task twice', async () => {
    const first = await diagnosed(narrow)

    expect(kinds(first)).toEqual(['handed_on', 'narrowed'])

    const restarted = await run({
      recordedEvents: [failedRebuild(), completed()],
      hostSteps: {
        catch_up: {
          failedRuns: [
            {
              runId: 'rebuild-1',
              loop: 'build',
              taskId: 'task-1',
              purpose: 'pm:narrowed',
              attempt: 1,
              step: 'implement',
              stepKind: 'agent',
              errorClass: 'OutputInvalid',
              occurredAt: '2026-12-10T10:00:00.000Z'
            }
          ],
          openQuestions: []
        },
        [`diagnosis_grounds:${key}`]: grounds({ requestedByPerson: true }, rebuilt)
      }
    })

    expect(requests(restarted, 'retry_run')).toEqual([])
    expect(requests(restarted, 'narrow_task')).toEqual([])
    expect(requests(restarted, 'start_run')).toEqual([])
    expect(requests(restarted, 'start_child')).toHaveLength(1)
    expect(kinds(restarted).filter(kind => kind !== 'caught_up')).toEqual(['took_over'])
  })

  it('counts, on another diagnosis of its Task that returns Narrow, as having failed', async () => {
    const ran = await diagnosed(narrow, grounds({ requestedByPerson: true }, rebuilt))

    expect(requests(ran, 'narrow_task')).toEqual([])
    expect(starts(ran)).toEqual([
      expect.objectContaining({ purpose: 'pm:takeover', steer: expect.stringContaining(narrow.steer) })
    ])
    expect(kinds(ran)).toEqual(['handed_on', 'took_over'])
  })

  it('takes over nothing twice: a Task already taken over is parked', async () => {
    const ran = await afterRebuild(
      grounds({ requestedByPerson: true }, { ...rebuilt, takeover: { runId: 'takeover-1', status: 'failed' } })
    )

    expect(starts(ran)).toEqual([])
    expect(kinds(ran)).toEqual(['parked'])
  })
})

describe('a take-over that failed', () => {
  const key = 'takeover-1:1'

  const read = grounds(
    { requestedByPerson: true },
    { ...rebuilt, takeover: { runId: 'takeover-1', status: 'failed' as const } }
  )

  it("parks its Task and does nothing further, though it is a PM's own Child Run", async () => {
    const ran = await run({
      recordedEvents: [failedTakeover(), completed()],
      hostSteps: { [`pm_parent:${key}`]: { pm: true }, [`diagnosis_grounds:${key}`]: read }
    })

    expect(workLaunchesOf(ran.agentLaunches)).toEqual([])
    expect(starts(ran)).toEqual([])
    expect(parks(ran)).toHaveLength(1)
    expect(kinds(ran)).toEqual(['parked'])
  })

  it('is left to its parent when that is no PM of the Mission', async () => {
    const ran = await run({
      recordedEvents: [failedTakeover(), completed()],
      hostSteps: { [`pm_parent:${key}`]: { pm: false } }
    })

    expect(parks(ran)).toEqual([])
    expect(kinds(ran)).toEqual(['left_to_parent'])
  })
})

describe('a diagnosis that asks', () => {
  it('asks the lead with its kind, recommendation and reason, and changes nothing yet', async () => {
    const ran = await diagnosed(askLead)

    expect(ran.openedQuestions).toHaveLength(1)
    expect(ran.openedQuestions[0]?.request).toMatchObject({
      recommended: 'Take over',
      recommendationReason: askLead.reason,
      pm: { kind: 'person_approval', recommendation: 'Take over', reason: askLead.reason, missionId }
    })
    expect(ran.openedQuestions[0]?.request.options).toEqual(['Take over', 'Park'])
    expect(starts(ran)).toEqual([])
    expect(parks(ran)).toEqual([])
    expect(kinds(ran)).toEqual(['handed_on', 'asked'])
  })

  it('asks instead of parking a Task a standing order keeps out of Backlog', async () => {
    const ran = await diagnosed(askLead, grounds({ labels: ['release-blocker'] }))

    expect(workLaunchesOf(ran.agentLaunches)[0]?.prompt).toContain('Follow the standing orders in your brief')
    expect(ran.openedQuestions[0]?.request).toMatchObject({ recommendationReason: askLead.reason })
    expect(parks(ran)).toEqual([])
    expect(kinds(ran)).toEqual(['handed_on', 'asked'])
  })

  it.each<[string, DiagnosisGrounds, string]>([
    ['Ask or Narrow before its narrowed rebuild', grounds(), 'return Ask or Narrow instead of Park'],
    ['only Ask after it, as Narrow may then park it', grounds({}, rebuilt), 'return Ask, not Narrow or Park']
  ])('tells the agent that a standing order against parking takes %s', async (_name, read, told) => {
    const ran = await diagnosed(askLead, read)

    expect(workLaunchesOf(ran.agentLaunches)[0]?.prompt).toContain(told)
    expect(parks(ran)).toEqual([])
  })

  it('takes the Task over once on "Take over"', async () => {
    const ran = await answered('Take over', askLead)

    expect(starts(ran)).toEqual([expect.objectContaining({ purpose: 'pm:takeover', steer: askLead.reason })])
    expect(kinds(ran)).toEqual(['handed_on', 'asked', 'took_over'])
  })

  it('narrows and rebuilds it once on "Narrow and rebuild"', async () => {
    const { _tag, ...fields } = narrow

    const ran = await answered('Narrow and rebuild', {
      ...askLead,
      recommendation: 'Narrow and rebuild',
      options: ['Narrow and rebuild', 'Park'],
      narrow: fields
    })

    expect(requests(ran, 'narrow_task')).toEqual([
      expect.objectContaining({ keep: ['Exports a CSV'], approvedByQuestionId: question })
    ])
    expect(starts(ran)).toEqual([expect.objectContaining(rebuildOfTask(narrow.steer))])
    expect(kinds(ran)).toEqual(['handed_on', 'asked', 'narrowed'])
  })

  it('parks it on "Park", which declines what the PM recommended', async () => {
    const ran = await answered('Park', askLead)

    expect(starts(ran)).toEqual([])
    expect(parks(ran)).toEqual([
      { taskId: 'task-1', missionId, note: expect.stringContaining('The lead chose "Park"') }
    ])
    expect(kinds(ran)).toEqual(['handed_on', 'asked', 'parked'])
  })

  it.each([
    ['canceled', { status: 'canceled' }],
    ['with a default', { status: 'defaulted', answer: 'Take over', by: 'default' }]
  ])('parks it when its Question settles %s, answered by nobody', async (_, outcome) => {
    const failed = failedAgain()

    const settled = event('question.settled', {
      questionId: question,
      runId: 'pm-mission-run-1',
      name: `ask_diagnosis:${again}`,
      ...outcome
    })

    const ran = await diagnosed(askLead, grounds(), {
      recordedEvents: [failed, settled, completed()],
      hostSteps: { [`diagnosis_grounds:answer:${question}`]: grounds() }
    })

    expect(starts(ran)).toEqual([])
    expect(parks(ran)).toEqual([
      { taskId: 'task-1', missionId, note: expect.stringContaining('Nobody answered how it goes on') }
    ])
    expect(kinds(ran)).toEqual(['handed_on', 'asked', 'parked'])
  })

  it('applies an answer to nothing once the Task is closed', async () => {
    const ran = await answered('Take over', askLead, grounds(), grounds({ closed: true }))

    expect(starts(ran)).toEqual([])
    expect(kinds(ran)).toEqual(['handed_on', 'asked', 'not_needed'])
  })

  it('offers no second narrowed rebuild', async () => {
    const ran = await diagnosed(
      { ...askLead, recommendation: 'Narrow and rebuild', options: ['Narrow and rebuild', 'Take over', 'Park'] },
      grounds({}, rebuilt)
    )

    expect(ran.openedQuestions[0]?.request.options).toEqual(['Take over', 'Park'])
    expect(ran.openedQuestions[0]?.request.recommended).toBe('Take over')
  })

  it('parks it when Kitman refuses the Question', async () => {
    const ran = await diagnosed(askLead, grounds(), {
      hostSteps: { [`ask_diagnosis:${again}`]: scriptedFailure('Nobody may be asked') }
    })

    expect(kinds(ran)).toEqual(['handed_on', 'not_asked', 'parked'])
  })

  it('still applies the answer after the PM moved to another Loop version', async () => {
    const done = completed()

    const ran = await diagnosed(askLead, grounds(), {
      recordedEvents: [failedAgain()],
      answers: { [`ask_diagnosis:${again}`]: 'Park' },
      hostSteps: {
        [`standing:${again}`]: { needed: false, why: 'before_version' },
        [`standing_diagnosis:${again}`]: { needed: true },
        'events:3': { events: [done], cursor: done.sequence }
      }
    })

    expect(kinds(ran)).toEqual(['handed_on', 'asked', 'parked'])
  })
})

describe("a Narrow that changes the Mission's scope", () => {
  const { splitOff: _, ...keepsOne } = narrow

  const outside: NarrowDiagnosis = { ...narrow, splitOff: { ...splitOff, outOfScope: [2] } }

  it.each<[string, NarrowDiagnosis, DiagnosisGrounds, string]>([
    ['drops a criterion', keepsOne, grounds(), 'Exports a PDF'],
    ['splits off a criterion its agent places out of scope', outside, grounds(), 'Scheduled exports'],
    [
      'splits off a criterion the Mission lists as out of scope',
      { ...narrow, splitOff: { ...splitOff, criteria: ['Scheduled exports.'] } },
      grounds({ acceptanceCriteria: ['Exports a CSV', 'Scheduled exports.'] }),
      'Scheduled exports'
    ],
    ['rewords a criterion', { ...narrow, keep: ['Exports some CSV'] }, grounds(), 'Exports some CSV'],
    ['leaves the Task nothing', { ...narrow, keep: [], splitOff: { ...splitOff, criteria } }, grounds(), 'no criterion']
  ])('asks the lead with kind mission_scope, editing no Task, when it %s', async (_name, diagnosis, read, named) => {
    const ran = await diagnosed(diagnosis, read)

    expect(ran.openedQuestions).toHaveLength(1)
    expect(ran.openedQuestions[0]?.request).toMatchObject({ humanOnly: true, pm: { kind: 'mission_scope', missionId } })
    expect(ran.openedQuestions[0]?.request.prompt).toContain(named)
    expect(requests(ran, 'narrow_task')).toEqual([])
    expect(starts(ran)).toEqual([])
    expect(parks(ran)).toEqual([])
    expect(kinds(ran)).toEqual(['handed_on', 'asked'])
  })

  it('drops the criterion once the lead approves it, naming the Question that did', async () => {
    const ran = await answered('Narrow and rebuild', keepsOne)

    expect(requests(ran, 'narrow_task')).toEqual([
      {
        taskId: 'task-1',
        missionId,
        keep: ['Exports a CSV'],
        dropped: ['Exports a PDF'],
        approvedByQuestionId: question
      }
    ])
    expect(kinds(ran)).toEqual(['handed_on', 'asked', 'narrowed'])
  })

  it('turns the kind of an Ask whose narrowing drops a criterion into mission_scope', async () => {
    const { _tag, ...fields } = keepsOne

    const ran = await diagnosed({ ...askLead, options: ['Narrow and rebuild', 'Take over'], narrow: fields })

    expect(ran.openedQuestions[0]?.request).toMatchObject({ humanOnly: true, pm: { kind: 'mission_scope' } })
  })

  it.each<[string, (typeof askLead)['options']]>([
    ['no option', []],
    ['one option', ['Park']]
  ])('asks as mission_scope when an Ask with %s is widened to offer that narrowing', async (_name, options) => {
    const { _tag, ...fields } = outside
    const ran = await diagnosed({ ...askLead, options, narrow: fields })

    expect(ran.openedQuestions[0]?.request).toMatchObject({ humanOnly: true, pm: { kind: 'mission_scope' } })
    expect(ran.openedQuestions[0]?.request.options).toEqual(['Narrow and rebuild', 'Take over', 'Park'])
    expect(ran.openedQuestions[0]?.request.prompt).toContain('Scheduled exports')
  })

  it.each<[string, NarrowDiagnosis, DiagnosisGrounds]>([
    ['was narrowed before', keepsOne, grounds({}, rebuilt)],
    ['would keep nothing to build', { ...keepsOne, keep: [] }, grounds()]
  ])('keeps the kind of an Ask that cannot offer its narrowing, as the Task %s', async (_name, diagnosis, read) => {
    const { _tag, ...fields } = diagnosis

    const ran = await diagnosed(
      { ...askLead, options: ['Narrow and rebuild', 'Take over', 'Park'], narrow: fields },
      read
    )

    expect(ran.openedQuestions[0]?.request.options).toEqual(['Take over', 'Park'])
    expect(ran.openedQuestions[0]?.request).toMatchObject({
      recommendationReason: askLead.reason,
      pm: { kind: 'person_approval' }
    })
    expect(ran.openedQuestions[0]?.request.humanOnly).toBeUndefined()
  })
})

describe('a Task whose Team not every reader of the PM Run may read', () => {
  const secret = 'The merger table is missing'

  const withheld = (rest: Parameters<typeof grounds>[1] = {}, requestedByPerson = false) =>
    grounds(
      { key: 'task-1', title: 'task-1', acceptanceCriteria: [], withheld: true, requestedByPerson },
      { runs: [], ...rest }
    )

  it('is asked about, with no agent reading it and nothing of its failure told', async () => {
    const ran = await diagnosed(narrow, withheld(), {
      recordedEvents: [
        failedBuild({ runId: 'build-1', attempt: 2, retriedByRunId: 'pm-child-1', failureSummary: secret }),
        completed()
      ]
    })

    expect(workLaunchesOf(ran.agentLaunches)).toEqual([])
    expect(ran.openedQuestions[0]?.request).toMatchObject({ recommended: 'Park', pm: { kind: 'person_approval' } })
    expect(JSON.stringify([ran.openedQuestions, actions(ran)])).not.toContain(secret)
    expect(parks(ran)).toEqual([])
    expect(kinds(ran)).toEqual(['handed_on', 'asked'])
  })

  it('is not diagnosed either when only its failed Run is withheld', async () => {
    const [failedRun] = grounds().runs

    if (failedRun === undefined) throw new Error('grounds() lists no Run')

    const { failure: _failure, ...hidden } = failedRun

    const ran = await diagnosed(narrow, grounds({}, { runs: [{ ...hidden, steps: [], withheld: true }] }), {
      recordedEvents: [
        failedBuild({ runId: 'build-1', attempt: 2, retriedByRunId: 'pm-child-1', failureSummary: secret }),
        completed()
      ]
    })

    expect(workLaunchesOf(ran.agentLaunches)).toEqual([])
    expect(JSON.stringify([ran.openedQuestions, actions(ran)])).not.toContain(secret)
    expect(kinds(ran)).toEqual(['handed_on', 'asked'])
  })

  it('is rebuilt with all its criteria on "Narrow and rebuild"', async () => {
    const ran = await answered('Narrow and rebuild', narrow, withheld())

    expect(requests(ran, 'narrow_task')).toEqual([])
    expect(starts(ran)).toEqual([expect.objectContaining({ purpose: 'pm:narrowed' })])
    expect(kinds(ran)).toEqual(['handed_on', 'asked', 'narrowed'])
  })

  it.each([
    ['parked', false],
    ['took_over', true]
  ])('is %s after its rebuild failed, its failure left out', async (kind, requestedByPerson) => {
    const ran = await run({
      recordedEvents: [failedRebuild({ failureSummary: secret }), completed()],
      hostSteps: {
        'diagnosis_grounds:rebuild-1:1': withheld(
          { narrowed: { runId: 'rebuild-1', status: 'failed' } },
          requestedByPerson
        )
      }
    })

    expect(kinds(ran)).toEqual([kind])
    expect(JSON.stringify([actions(ran), parks(ran), starts(ran)])).not.toContain(secret)
  })
})

describe('a Run idle again after its recovery', () => {
  const idleAgain = (outcome: 'stopped' | 'settled' | 'moving') => {
    const idle = event('run.idle', { runId: 'build-1', taskId: 'task-1' })
    const key = `idle:${idle.sequence}`

    return run({
      recordedEvents: [idle, completed()],
      outputs: { [`diagnose:${key}`]: encoded(narrow) },
      hostSteps: {
        [`recover:${idle.sequence}`]: { outcome: 'already_recovered' },
        [`diagnosis_grounds:${key}`]: grounds(),
        [`stop_idle:${key}`]: { outcome }
      }
    })
  }

  it.each(['stopped', 'settled'] as const)('is %s before its Task is narrowed and rebuilt', async outcome => {
    const ran = await idleAgain(outcome)
    const order = ran.hostRequests.map(({ kind }) => kind)

    expect(requests(ran, 'stop_idle_run')).toEqual([expect.objectContaining({ missionId, runId: 'build-1' })])
    expect(order.indexOf('stop_idle_run')).toBeLessThan(order.indexOf('narrow_task'))
    expect(starts(ran)).toEqual([expect.objectContaining(rebuildOfTask(narrow.steer))])
    expect(kinds(ran)).toEqual(['handed_on', 'narrowed'])
  })

  it('is left alone when it moves again', async () => {
    const ran = await idleAgain('moving')

    expect(requests(ran, 'narrow_task')).toEqual([])
    expect(starts(ran)).toEqual([])
    expect(kinds(ran)).toEqual(['handed_on', 'not_needed'])
  })
})

it('is granted, by a standing PM too, all a Build it takes a Task over with needs', () => {
  for (const loop of [pmMission, standingPm])
    expect(capabilitiesOf(loop)).toEqual(expect.arrayContaining([...capabilitiesOf(build)]))
})
