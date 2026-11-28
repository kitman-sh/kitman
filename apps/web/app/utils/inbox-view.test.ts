import type { InboxItem, MyTeamsCard, Question, Runner } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  cardRunStatus,
  focusAfterLeaving,
  inboxActionLabel,
  inboxCommandFor,
  inboxHeadline,
  inboxRows,
  inboxSubjectOf,
  runnersFor,
  snoozePresets,
  subjectKey,
  subjectOfKey,
  undoOf,
  whatChanged
} from './inbox-view'

const notification = (overrides: Partial<InboxItem['notifications'][number]> = {}) => ({
  id: 'n-1',
  workspaceId: 'ws-1',
  recipientUserId: 'ada',
  kind: 'question_waiting' as const,
  subject: { kind: 'run' as const, id: 'run-1' },
  payload: { loopTitle: 'Build', taskKey: 'ENG-1', taskTitle: 'Ship it' },
  title: 'Build is waiting on your answer',
  body: 'ENG-1 Ship it: the Question "scope" is open.',
  link: '/runs/run-1',
  createdAt: '2026-10-15T08:00:00.000Z',
  ...overrides
})

const item = (overrides: Partial<InboxItem> = {}): InboxItem => ({
  subject: { kind: 'run', id: 'run-1' },
  unread: 1,
  latestAt: '2026-10-15T08:00:00.000Z',
  notifications: [notification()],
  ...overrides
})

describe('Inbox view', () => {
  test('heads an item with its Task key, else what it is about', () => {
    expect(inboxHeadline(item())).toBe('ENG-1')
    expect(inboxHeadline(item({ notifications: [notification({ payload: { loopTitle: 'Build' } })] }))).toBe(
      'Build is waiting on your answer'
    )
  })

  test('labels the action an item asks for', () => {
    expect(inboxActionLabel(item({ action: 'answer' }))).toBe('Answer')
    expect(inboxActionLabel(item({ action: 'runner_offline' }))).toBe('Runner offline')
    expect(inboxActionLabel(item({ action: 'start' }))).toBe('Start')
    expect(inboxActionLabel(item())).toBeUndefined()
  })

  test('snoozes until later today, tomorrow morning or next Monday morning', () => {
    const wednesday = new Date(2026, 9, 14, 10, 30)

    expect(snoozePresets(wednesday).map(preset => [preset.label, preset.until.toString()])).toEqual([
      ['Later today', new Date(2026, 9, 14, 13, 30).toString()],
      ['Tomorrow', new Date(2026, 9, 15, 9, 0).toString()],
      ['Next week', new Date(2026, 9, 19, 9, 0).toString()]
    ])
  })

  test('maps the Inbox keys to their commands', () => {
    expect(['j', 'k', 'enter', 'escape', 'e', 'u', 'h', 'z', 'c', '?', 'x'].map(inboxCommandFor)).toEqual([
      'next',
      'previous',
      'open',
      'close',
      'done',
      'read',
      'snooze',
      'undo',
      'reply',
      'help',
      undefined
    ])
  })

  test('moves focus to the next item when one leaves, or to the one before when it was last', () => {
    const keys = ['run:a', 'task:b', 'proposal:c']

    expect(focusAfterLeaving(keys, 'run:a')).toBe('task:b')
    expect(focusAfterLeaving(keys, 'task:b')).toBe('proposal:c')
    expect(focusAfterLeaving(keys, 'proposal:c')).toBe('task:b')
    expect(focusAfterLeaving(['run:a'], 'run:a')).toBeUndefined()
    expect(focusAfterLeaving(keys, 'run:gone')).toBe('run:a')
  })

  test('undoes done and snooze, and nothing else', () => {
    expect(undoOf({ kind: 'done' })).toEqual({ kind: 'undone' })
    expect(undoOf({ kind: 'snooze', until: '2026-10-16T09:00:00.000Z' })).toEqual({ kind: 'unsnooze' })
    expect(undoOf({ kind: 'read' })).toBeUndefined()
  })

  test('names an item by its subject, and reads the name back', () => {
    expect(subjectKey({ kind: 'run', id: 'run-1' })).toBe('run:run-1')
    expect(subjectOfKey('proposal:p:1')).toEqual({ kind: 'proposal', id: 'p:1' })
    expect(subjectOfKey('board:1')).toBeUndefined()
    expect(subjectOfKey(undefined)).toBeUndefined()
  })

  test('shows what changed since the item was read, else its newest news', () => {
    const read = notification({ id: 'n-0', readAt: '2026-10-15T07:00:00.000Z' })
    const fresh = notification({ id: 'n-1' })

    expect(whatChanged(item({ notifications: [fresh, read] })).map(entry => entry.id)).toEqual(['n-1'])
    expect(whatChanged(item({ notifications: [read] })).map(entry => entry.id)).toEqual(['n-0'])
  })

  test('opens a Task, or a Run with its Task, in the Task pane; other Runs and Proposals as themselves', () => {
    expect(inboxSubjectOf(item())).toEqual({ kind: 'task', ref: 'ENG-1', runId: 'run-1' })
    expect(inboxSubjectOf(item({ notifications: [notification({ payload: {} })] }))).toEqual({
      kind: 'run',
      runId: 'run-1'
    })
    expect(
      inboxSubjectOf(item({ subject: { kind: 'task', id: 'task-1' }, notifications: [notification({ payload: {} })] }))
    ).toEqual({ kind: 'task', ref: 'task-1' })
    expect(inboxSubjectOf(item({ subject: { kind: 'proposal', id: 'p-1' } }))).toEqual({
      kind: 'proposal',
      proposalId: 'p-1'
    })
  })

  describe('rows', () => {
    const question = (overrides: Partial<Question> = {}): Question => ({
      id: 'q-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      stepKey: 'implement',
      waitId: 'wait-1',
      prompt: 'Which header carries the signature?',
      options: ['X-Signature', 'X-Hub-Signature'],
      responderPolicy: { eligibleMemberIds: ['ada'], allowWorkspaceAdmins: true },
      status: 'open',
      createdAt: '2026-10-15T08:00:00.000Z',
      updatedAt: '2026-10-15T08:00:00.000Z',
      ...overrides
    })

    /** No `questions` stands for Questions still being read. */
    const rowsOf = (items: readonly InboxItem[], questions?: readonly Question[], answered: readonly string[] = []) =>
      inboxRows(items, {
        questionsOf: runId => questions?.filter(entry => entry.runId === runId),
        answered: new Set(answered)
      })

    test("carry a Question's options as actions that answer it, named with the Question", () => {
      const [row] = rowsOf([item({ action: 'answer' })], [question()])

      expect(row?.actions).toEqual([
        {
          label: 'X-Signature',
          name: 'Answer “X-Signature”: Which header carries the signature?',
          answer: { questionId: 'q-1', stepKey: 'implement', value: 'X-Signature' }
        },
        {
          label: 'X-Hub-Signature',
          name: 'Answer “X-Hub-Signature”: Which header carries the signature?',
          answer: { questionId: 'q-1', stepKey: 'implement', value: 'X-Hub-Signature' }
        }
      ])
    })

    test('offer to answer in words when the Question takes free text or has no options', () => {
      const open = { label: 'Answer', name: 'Answer: Which header carries the signature?' }

      expect(rowsOf([item({ action: 'answer' })], [question({ freeText: true })])[0]?.actions.at(-1)).toEqual(open)
      expect(rowsOf([item({ action: 'answer' })], [question({ options: [] })])[0]?.actions).toEqual([open])
    })

    test('name every other action with what the item is about', () => {
      const [retry] = rowsOf([item({ action: 'retry' })])

      expect(retry?.subject).toBe('ENG-1 Ship it')
      expect(retry?.actions).toEqual([{ label: 'Retry', name: 'Retry: ENG-1 Ship it' }])
      expect(rowsOf([item({ action: 'answer' })])[0]?.actions).toEqual([
        { label: 'Answer', name: 'Answer: ENG-1 Ship it' }
      ])
      expect(rowsOf([item()])[0]?.actions).toEqual([])
    })

    test("leave once their Run's last open Question is answered", () => {
      const second = question({ id: 'q-2', prompt: 'Retry how often?', options: ['3', '5'] })

      expect(rowsOf([item({ action: 'answer' })], [question()], ['q-1'])).toEqual([])
      expect(rowsOf([item({ action: 'answer' })], [question(), second], ['q-1'])[0]?.question?.id).toBe('q-2')
      expect(rowsOf([item({ action: 'answer' })], [question({ status: 'answered' })])).toEqual([])
    })

    test('are not made by progress alone', () => {
      const progress = notification({ kind: 'run_progress', subject: { kind: 'task', id: 'task-1' } })
      const mention = notification({ id: 'n-2', kind: 'mentioned', subject: { kind: 'task', id: 'task-1' } })

      expect(rowsOf([item({ subject: { kind: 'task', id: 'task-1' }, notifications: [progress] })])).toEqual([])
      expect(
        rowsOf([item({ subject: { kind: 'task', id: 'task-1' }, notifications: [mention, progress] })]).map(
          row => row.key
        )
      ).toEqual(['task:task-1'])
    })
  })

  test('lists the Runners that could take a Run in its Team, or a Run with no Team', () => {
    const runner = (id: string, ownership: Runner['ownership'], teamGrantIds: string[] = []) => ({
      id,
      ownership,
      teamGrantIds
    })

    const runners = [
      runner('all', { kind: 'workspace', teamAccess: 'all' }),
      runner('granted', { kind: 'workspace', teamAccess: 'selected' }, ['team-1']),
      runner('ungranted', { kind: 'workspace', teamAccess: 'selected' }, ['team-2']),
      runner('team', { kind: 'team', teamId: 'team-1' }),
      runner('elsewhere', { kind: 'team', teamId: 'team-2' }),
      runner('personal', { kind: 'personal', ownerUserId: 'ada', teamAccess: 'all' })
    ]

    expect(runnersFor(runners, 'team-1').map(entry => entry.id)).toEqual(['all', 'granted', 'team', 'personal'])
    expect(runnersFor(runners, undefined).map(entry => entry.id)).toEqual(['all', 'personal'])
  })
})

describe('My Teams cards', () => {
  const cardRun = (
    id: string,
    status: MyTeamsCard['runs'][number]['status'],
    display: MyTeamsCard['runs'][number]['display']
  ) => ({
    id,
    workspaceId: 'ws-1',
    loopId: 'build',
    resourceVersion: 1,
    status,
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: '2026-10-14T00:00:00.000Z', metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    createdAt: '2026-10-14T00:00:00.000Z',
    updatedAt: '2026-10-14T00:00:00.000Z',
    display
  })

  const card = (runs: MyTeamsCard['runs'], task?: MyTeamsCard['task']): MyTeamsCard => ({
    id: task?.id ?? `run:${runs[0]?.id}`,
    ...(task === undefined ? undefined : { task }),
    runs,
    questions: [],
    changeRequests: [],
    proposals: [],
    updatedAt: '2026-10-14T00:00:00.000Z'
  })

  const task = {
    id: 'task-12',
    title: 'Fix the cache',
    key: 'KIT-12',
    team: { id: 'team-1', key: 'KIT', name: 'Kitman' },
    state: { name: 'Todo', category: 'unstarted' }
  }

  test('show each listed Run by its served display, not its engine status, named for the Task', () => {
    const tasked = card(
      [
        cardRun('run-2', 'blocked', { state: 'running', retried: false }),
        cardRun('run-1', 'running', { state: 'blocked', retried: false, summary: 'No eligible Runner is online' })
      ],
      task
    )

    expect(tasked.runs.map(run => cardRunStatus(tasked, run))).toEqual([
      { label: 'Running', glyph: 'spinner', role: 'live', action: 'stop', name: 'Latest Run of KIT-12: Running' },
      { label: 'Blocked', glyph: 'triangle', role: 'blocked-partial', name: 'Run build of KIT-12: Blocked' }
    ])
  })

  test('name a Run with no Task by its Loop and id', () => {
    const lone = card([cardRun('run-9', 'running', { state: 'needs_you', retried: false, summary: 'Which scope?' })])

    expect(lone.runs.map(run => cardRunStatus(lone, run))).toMatchObject([
      { label: 'Needs you', name: 'Run build run-9: Needs you' }
    ])
  })
})
