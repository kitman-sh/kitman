import type { ReadQuestion, Run, RunShow } from '@kitman/core'
import { Answer } from '@kitman/core/question-answer'
import { describe, expect, test } from 'vitest'
import {
  keyAnswer,
  moveSelection,
  questionSource,
  questionView,
  questionnaireStep,
  runQuestionView
} from './questionnaire'

const question = (extra: Partial<ReadQuestion> = {}): ReadQuestion => ({
  id: 'q-1',
  workspaceId: 'workspace-1',
  runId: 'run-1',
  stepKey: 'next:1',
  waitId: 'wait-1',
  prompt: 'The checks pass.\n\nOpen a ChangeRequest?',
  options: ['Open a ChangeRequest', 'Keep working', 'Stop'],
  optionDescriptions: { 'Keep working': 'Another round of review.' },
  recommended: 'Open a ChangeRequest',
  recommendationReason: 'Every check passed and no finding is open.',
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
  status: 'open',
  heldTasks: [],
  heldCount: 0,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...extra
})

const decided = question({
  options: undefined,
  optionDescriptions: undefined,
  recommended: undefined,
  recommendationReason: undefined,
  answerSchema: Answer.describe(Answer.struct({ summary: Answer.string({}) }), 'what to change, as JSON'),
  decision: {
    options: [
      { id: 'approve', label: 'Approve', consequence: 'Approves its head.', action: 'Approve !42' },
      { id: 'request_changes', label: 'Request changes', consequence: 'Requests changes on it.' }
    ],
    recommendation: { option: 'approve', why: 'Every check passed.' }
  }
})

describe('questionView', () => {
  test('carries to the form that only a person may answer, and what Kitman refused the agent', () => {
    const view = questionView(question({ humanOnly: true, refusedOperation: 'POST /workspaces/:workspaceId/visions' }))

    expect(view).toMatchObject({ humanOnly: true, refusedOperation: 'POST /workspaces/:workspaceId/visions' })
    expect(questionView(question())).not.toHaveProperty('humanOnly')
  })

  test("carries a PM's decision kind and the PM Run that asked to the form", () => {
    const view = questionView(
      question({
        pm: { kind: 'mission_scope', recommendation: 'Narrow', reason: 'Two weeks saved.', askedByRunId: 'pm-run-1' }
      })
    )

    expect(view.pm).toEqual({ kind: "A Mission's scope", askedByRunId: 'pm-run-1' })
    expect(questionView(question())).not.toHaveProperty('pm')
  })

  test('carries why the PM handed a Question to a person on hand-on, pass or lapse', () => {
    const handedOn = questionView(
      question({
        pmTurn: 'ended',
        pm: {
          kind: 'irreversible',
          recommendation: 'Stop',
          reason: 'Deletes data.',
          handedOnByRunId: 'pm-child-1'
        }
      })
    )

    expect(handedOn.pmHandedToPerson).toBe(
      'Handed on by the PM (An irreversible step), recommending Stop: Deletes data.'
    )

    const passed = questionView(
      question({
        pmTurn: 'ended',
        pmPassed: { reason: 'Passed: its answer Step failed: timeout' }
      })
    )

    expect(passed.pmHandedToPerson).toBe('Handed to a person: Passed: its answer Step failed: timeout')

    const lapsed = questionView(
      question({
        pmTurn: 'ended',
        pmPassed: {
          reason: 'The PM did not decide it within 15 minutes of reading it',
          lapsedAt: '2026-11-01T00:15:00.000Z'
        }
      })
    )

    expect(lapsed.pmHandedToPerson).toBe('Handed to a person: The PM did not decide it within 15 minutes of reading it')
    expect(questionView(question())).not.toHaveProperty('pmHandedToPerson')
  })

  test('carries the split a Question records to the form', () => {
    const split = {
      taskId: 'task-1',
      entries: [
        {
          title: '# Heading title',
          promise: '- A listed *Promise* with a [link](https://example.com).',
          criteria: ['First line.\nSecond line.', 'Run ```sh\necho hi\n``` in **bold**.']
        },
        { title: 'Plain', promise: 'Plain promise.', criteria: ['One more.'] }
      ]
    }

    expect(questionView(question({ options: ['Split', 'Build it whole'], recommended: 'Split', split })).split).toEqual(
      split
    )
    expect(questionView(question())).not.toHaveProperty('split')
  })

  test('makes each option a card, numbered, with the recommended one marked and pre-selected', () => {
    expect(questionView(question())).toEqual({
      id: 'q-1',
      runId: 'run-1',
      stepKey: 'next:1',
      prompt: 'The checks pass.\n\nOpen a ChangeRequest?',
      options: [
        { answer: 'Open a ChangeRequest', label: 'Open a ChangeRequest', recommended: true, key: 1 },
        {
          answer: 'Keep working',
          label: 'Keep working',
          description: 'Another round of review.',
          recommended: false,
          key: 2
        },
        { answer: 'Stop', label: 'Stop', recommended: false, key: 3 }
      ],
      freeText: false,
      reason: 'Every check passed and no finding is open.',
      informationOnly: false,
      preselected: 'Open a ChangeRequest'
    })
  })

  test('shows a decision’s options by label with what each does, and answers with the option id', () => {
    const view = questionView(decided)

    expect(view).toMatchObject({
      options: [
        { answer: 'approve', label: 'Approve', description: 'Approves its head.', recommended: true, key: 1 },
        { answer: 'request_changes', label: 'Request changes', recommended: false, key: 2 }
      ],
      freeText: true,
      accepts: 'what to change, as JSON',
      reason: 'Every check passed.',
      preselected: 'approve'
    })
    expect(view).not.toHaveProperty('suggestion')
    expect(keyAnswer(view, '2', view.preselected)).toBe('request_changes')
    expect(keyAnswer(view, 'Enter', view.preselected)).toBe('approve')
    expect(moveSelection(view, 'approve', 1)).toBe('request_changes')
  })

  test('gives no digit past the ninth option', () => {
    const options = Array.from({ length: 10 }, (_, index) => `Option ${index + 1}`)

    expect(questionView(question({ options })).options.at(-1)).toEqual({
      answer: 'Option 10',
      label: 'Option 10',
      recommended: false
    })
  })

  const decision = (extra: Partial<ReadQuestion> = {}) =>
    question({
      options: undefined,
      optionDescriptions: undefined,
      recommended: undefined,
      recommendationReason: undefined,
      decision: {
        options: [
          { id: 'new', label: 'New layout', consequence: 'Every page changes.' },
          { id: 'old', label: 'Old layout', consequence: 'Nothing changes.' }
        ],
        recommendation: { option: 'new', why: 'It fits a phone.' }
      },
      ...extra
    })

  test("shows a decision's options by label with their consequences, and answers with the id", () => {
    const view = questionView(decision())

    expect(view).toMatchObject({
      options: [
        { answer: 'new', label: 'New layout', description: 'Every page changes.', recommended: true, key: 1 },
        { answer: 'old', label: 'Old layout', description: 'Nothing changes.', recommended: false, key: 2 }
      ],
      freeText: false,
      reason: 'It fits a phone.',
      preselected: 'new'
    })
    expect(keyAnswer(view, '2', view.preselected)).toBe('old')
    expect(moveSelection(view, 'new', 1)).toBe('old')
  })

  test("suggests a decision's recommended value as JSON", () => {
    const view = questionView(
      decision({
        answerSchema: { type: 'string' },
        decision: { recommendation: { value: 'staging', why: 'It has a backup.' } }
      })
    )

    expect(view).toMatchObject({ options: [], freeText: true, suggestion: '"staging"', reason: 'It has a backup.' })
  })

  test('suggests a recommended answer in words for a Question without options, and selects nothing', () => {
    const view = questionView(question({ options: undefined, recommended: 'main', optionDescriptions: undefined }))

    expect(view).toMatchObject({ freeText: true, suggestion: 'main', options: [] })
    expect(view.preselected).toBeUndefined()
  })

  test('says what a structured Question accepts, and takes its recommended answer as written', () => {
    const view = questionView(
      question({
        options: undefined,
        optionDescriptions: undefined,
        answerSchema: Answer.describe(Answer.struct({ approve: Answer.literal(true) }), '{"approve":true} to approve'),
        recommended: '{"approve":true}'
      })
    )

    expect(view).toMatchObject({
      freeText: true,
      accepts: '{"approve":true} to approve',
      suggestion: '{"approve":true}'
    })
  })

  test('says why an information-only Question recommends nothing', () => {
    expect(
      questionView(
        question({
          recommended: undefined,
          informationOnly: true,
          recommendationReason: 'Only you know the secret’s name.'
        })
      )
    ).toMatchObject({ informationOnly: true, reason: 'Only you know the secret’s name.' })
  })
})

describe('keyboard answering', () => {
  const view = questionView(question())

  test('answers an option by its digit, and Enter the selected one', () => {
    expect(keyAnswer(view, '2', view.preselected)).toBe('Keep working')
    expect(keyAnswer(view, 'Enter', view.preselected)).toBe('Open a ChangeRequest')
    expect(keyAnswer(view, 'Enter', 'Stop')).toBe('Stop')
    expect(keyAnswer(view, '4', view.preselected)).toBeUndefined()
    expect(keyAnswer(view, 'x', view.preselected)).toBeUndefined()
  })

  test('moves the selection with the arrow keys, wrapping at either end', () => {
    expect(moveSelection(view, 'Open a ChangeRequest', 1)).toBe('Keep working')
    expect(moveSelection(view, 'Stop', 1)).toBe('Open a ChangeRequest')
    expect(moveSelection(view, 'Open a ChangeRequest', -1)).toBe('Stop')
    expect(moveSelection(view, undefined, -1)).toBe('Stop')
    expect(moveSelection(questionView(question({ options: undefined })), undefined, 1)).toBeUndefined()
  })
})

describe('questionnaireStep', () => {
  test('counts progress across the answers given, and moves on from an answered Question', () => {
    expect(questionnaireStep(['a', 'b', 'c'], new Set(), undefined)).toEqual({
      current: 'a',
      position: 1,
      total: 3,
      remaining: ['a', 'b', 'c']
    })
    expect(questionnaireStep(['a', 'b', 'c'], new Set(['a']), 'a')).toMatchObject({
      current: 'b',
      position: 2,
      total: 3
    })
    expect(questionnaireStep(['b', 'c'], new Set(['a']), 'c')).toMatchObject({ current: 'c', position: 3, total: 3 })
    expect(questionnaireStep([], new Set(['a', 'b']), 'b')).toMatchObject({ current: undefined, position: 2, total: 2 })
  })
})

describe('questionSource', () => {
  const run: Run = {
    id: 'run-1',
    workspaceId: 'workspace-1',
    taskId: 'task-1',
    loopId: 'build',
    resourceVersion: 1,
    status: 'running',
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: '2026-11-01T00:00:00.000Z', metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z'
  }

  const shown: Pick<RunShow, 'run' | 'header' | 'graph'> = {
    run,
    header: { loopTitle: 'Build' },
    graph: {
      columns: [
        [
          {
            id: 'agent_work/next:1',
            name: 'next:1',
            kind: 'agent',
            status: 'needs_you',
            startedAt: '2026-11-01T00:00:00.000Z',
            attempts: []
          }
        ]
      ],
      needs: []
    }
  }

  test('names the Loop, the Task and the Step, and links to the Step’s Transcript', () => {
    expect(questionSource(shown, 'next:1', { taskKey: 'KIT-183', title: 'Questionnaire' })).toEqual({
      loop: 'Build',
      runTo: '/runs/run-1',
      task: { key: 'KIT-183', title: 'Questionnaire', to: '/work/tasks/KIT-183' },
      stepKey: 'next:1',
      stepTo: '/runs/run-1?step=agent_work%2Fnext%3A1'
    })
  })

  test('links to the Run when the Step is not on its graph', () => {
    expect(questionSource(shown, 'ask:1')).toMatchObject({ stepTo: '/runs/run-1' })
  })

  test('names the Child Run a Question below the Run comes from, and links to it', () => {
    const own = question()
    const below = question({ id: 'q-child', runId: 'run-child', stepKey: 'implement' })
    const asking = { ...shown, questionsBelow: [{ name: 'rebuild:1', question: below }] }
    const task = { taskKey: 'KIT-183', title: 'Questionnaire' }

    expect(runQuestionView(asking, below, task)).toMatchObject({
      id: 'q-child',
      runId: 'run-child',
      source: { loop: 'rebuild:1', runTo: '/runs/run-child', stepKey: 'implement' }
    })
    expect(runQuestionView(asking, own, task).source).toEqual(questionSource(shown, 'next:1', task))
  })
})
