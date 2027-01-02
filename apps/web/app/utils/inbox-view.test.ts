import type { InboxItem, MyTeamsCard, Question, Runner } from '@kitman/core'
import { Answer } from '@kitman/core/question-answer'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import { describe, expect, test } from 'vitest'
import {
  cardRunStatus,
  compactRowAction,
  focusAfterLeaving,
  inboxActionLabel,
  inboxCommandFor,
  inboxHeadline,
  inboxRows,
  inboxSubjectOf,
  pickedSnooze,
  rowFor,
  runnersFor,
  snoozeMenu,
  snoozePickDefault,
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

  test('offers the snooze presets and a picked date in one menu', () => {
    const snoozed: string[] = []
    let picking = 0

    const [items = []] = snoozeMenu(
      new Date(Date.UTC(2026, 9, 14, 10, 30)),
      until => snoozed.push(until),
      () => (picking += 1)
    )

    expect(items.map(menuItem => menuItem.label)).toEqual(['Later today', 'Tomorrow', 'Next week', 'Pick a date…'])

    items[0]?.onSelect()
    items[3]?.onSelect()

    expect(snoozed).toEqual(['2026-10-14T13:30:00.000Z'])
    expect(picking).toBe(1)
  })

  test('offers tomorrow at nine as the picked snooze to start from', () => {
    expect(snoozePickDefault(new Date(2026, 9, 31, 22, 5))).toBe('2026-11-01T09:00')
  })

  test('snoozes until a picked date and time still to come, and says why anything else does not', () => {
    const now = new Date(2026, 9, 14, 10, 30)

    expect(pickedSnooze('2026-10-20T14:15', now).toString()).toBe(new Date(2026, 9, 20, 14, 15).toString())
    expect(pickedSnooze('2026-10-14T10:30', now)).toBe('gone')
    expect(pickedSnooze('2026-10-13T09:00', now)).toBe('gone')
    expect(pickedSnooze('', now)).toBe('missing')
    expect(pickedSnooze('not a date', now)).toBe('missing')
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

    expect(whatChanged([item({ notifications: [fresh, read] })]).map(entry => entry.id)).toEqual(['n-1'])
    expect(whatChanged([item({ notifications: [read] })]).map(entry => entry.id)).toEqual(['n-0'])
  })

  test('shows what changed across every item of a row, newest first', () => {
    const older = notification({ id: 'n-1', createdAt: '2026-10-15T08:00:00.000Z' })

    const newer = notification({
      id: 'n-2',
      subject: { kind: 'run', id: 'run-2' },
      createdAt: '2026-10-15T09:00:00.000Z'
    })

    const read = notification({ id: 'n-3', readAt: '2026-10-15T07:00:00.000Z', createdAt: '2026-10-15T10:00:00.000Z' })

    expect(
      whatChanged([
        item({ notifications: [read, older] }),
        item({ subject: { kind: 'run', id: 'run-2' }, notifications: [newer] })
      ]).map(entry => entry.id)
    ).toEqual(['n-2', 'n-1'])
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
      acceptsDrafts: false,
      askerWriting: false,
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
          label: 'Answer “X-Signature”',
          name: 'Answer “X-Signature”: Which header carries the signature?',
          answer: { questionId: 'q-1', stepKey: 'implement', value: 'X-Signature', label: 'X-Signature' }
        },
        {
          label: 'Answer “X-Hub-Signature”',
          name: 'Answer “X-Hub-Signature”: Which header carries the signature?',
          answer: { questionId: 'q-1', stepKey: 'implement', value: 'X-Hub-Signature', label: 'X-Hub-Signature' }
        }
      ])
    })

    test("carry a decision's options by label, answered by id, with no answer in words", () => {
      const asked = question({
        options: undefined,
        decision: {
          options: [
            { id: 'new', label: 'New layout', consequence: 'Every page changes.' },
            { id: 'old', label: 'Old layout', consequence: 'Nothing changes.' }
          ],
          recommendation: { option: 'new', why: 'It fits a phone.' }
        }
      })

      expect(rowsOf([item({ action: 'answer' })], [asked])[0]?.actions).toEqual([
        {
          label: 'Answer “New layout”',
          name: 'Answer “New layout” (recommended): Which header carries the signature?',
          answer: { questionId: 'q-1', stepKey: 'implement', value: 'new', label: 'New layout' },
          recommended: true
        },
        {
          label: 'Answer “Old layout”',
          name: 'Answer “Old layout”: Which header carries the signature?',
          answer: { questionId: 'q-1', stepKey: 'implement', value: 'old', label: 'Old layout' }
        }
      ])
    })

    test('carry a decision’s options by label, answering with the option id, and open it for a structured answer', () => {
      const [row] = rowsOf(
        [item({ action: 'answer' })],
        [
          question({
            options: undefined,
            answerSchema: Answer.struct({ summary: Answer.string({}) }),
            decision: {
              options: [
                { id: 'approve', label: 'Approve', consequence: 'Approves its head.', action: 'Approve !42' },
                { id: 'request_changes', label: 'Request changes', consequence: 'Requests changes on it.' }
              ],
              recommendation: { option: 'approve', why: 'Every check passed.' }
            }
          })
        ]
      )

      expect(row?.actions).toEqual([
        {
          label: 'Answer “Approve”',
          name: 'Answer “Approve” (recommended): Which header carries the signature?',
          answer: { questionId: 'q-1', stepKey: 'implement', value: 'approve', label: 'Approve' },
          recommended: true
        },
        {
          label: 'Answer “Request changes”',
          name: 'Answer “Request changes”: Which header carries the signature?',
          answer: { questionId: 'q-1', stepKey: 'implement', value: 'request_changes', label: 'Request changes' }
        },
        { label: 'Answer', name: 'Answer: Which header carries the signature?' }
      ])
    })

    test('offer to answer in words when the Question takes free text or has no options', () => {
      const open = { label: 'Answer', name: 'Answer: Which header carries the signature?' }

      expect(rowsOf([item({ action: 'answer' })], [question({ freeText: true })])[0]?.actions.at(-1)).toEqual(open)
      expect(rowsOf([item({ action: 'answer' })], [question({ options: [] })])[0]?.actions).toEqual([open])
    })

    test('open the Question of an agent that asks for a host, whose levels not everyone may give', () => {
      const asked = question({
        prompt: 'Step "research" asks to reach docs.example.com',
        options: ['This Run', 'This Workspace', 'Refuse'],
        networkHost: { host: 'docs.example.com', reason: 'It holds the API reference.' }
      })

      expect(rowsOf([item({ action: 'answer' })], [asked])[0]?.actions).toEqual([
        { label: 'Answer', name: 'Answer: Step "research" asks to reach docs.example.com' }
      ])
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

    test("collapse one Task's items into one row, led by what asks for an action, with a count and the newest event", () => {
      const finished = notification({
        id: 'n-3',
        kind: 'run_finished',
        subject: { kind: 'run', id: 'run-3' },
        title: 'Build finished',
        body: 'ENG-1 Ship it: the Run completed.',
        createdAt: '2026-10-15T10:00:00.000Z'
      })

      const comment = notification({
        id: 'n-2',
        kind: 'commented',
        subject: { kind: 'task', id: 'task-1' },
        title: 'ENG-1 Ship it',
        body: 'New comment.',
        createdAt: '2026-10-15T09:00:00.000Z'
      })

      const other = notification({
        id: 'n-9',
        kind: 'mentioned',
        subject: { kind: 'task', id: 'task-2' },
        payload: { taskKey: 'ENG-2', taskTitle: 'Fix it' },
        title: 'ENG-2 Fix it',
        body: 'You were mentioned.'
      })

      const rows = rowsOf([
        item({
          subject: { kind: 'run', id: 'run-3' },
          unread: 1,
          latestAt: finished.createdAt,
          notifications: [finished]
        }),
        item({
          subject: { kind: 'task', id: 'task-1' },
          unread: 2,
          latestAt: comment.createdAt,
          notifications: [comment, comment]
        }),
        item({ subject: { kind: 'task', id: 'task-2' }, notifications: [other] }),
        item({ action: 'answer' })
      ])

      expect(
        rows.map(row => ({
          key: row.key,
          subjects: row.items.map(entry => subjectKey(entry.subject)),
          headline: row.headline,
          title: row.title,
          event: row.event,
          count: row.count,
          unread: row.unread
        }))
      ).toEqual([
        {
          key: 'task-key:ENG-1',
          subjects: ['run:run-3', 'task:task-1', 'run:run-1'],
          headline: 'ENG-1',
          title: 'Ship it',
          event: 'Build finished',
          count: 4,
          unread: 4
        },
        {
          key: 'task-key:ENG-2',
          subjects: ['task:task-2'],
          headline: 'ENG-2',
          title: 'Fix it',
          event: 'You were mentioned.',
          count: 1,
          unread: 1
        }
      ])
      expect(rows.map(row => row.outcome)).toEqual(['needs_you', 'update'])
    })

    test("offer every action a Task's items ask for, once each", () => {
      const failed = notification({
        kind: 'run_failed',
        subject: { kind: 'run', id: 'run-2' },
        payload: { taskKey: 'ENG-1', cause: 'failed' }
      })

      const ready = notification({ kind: 'review_ready', subject: { kind: 'run', id: 'run-3' } })
      const alsoFailed = notification({ kind: 'run_failed', subject: { kind: 'run', id: 'run-4' } })

      const rows = rowsOf([
        item({ subject: { kind: 'run', id: 'run-2' }, action: 'retry', notifications: [failed] }),
        item({ subject: { kind: 'run', id: 'run-3' }, action: 'review', notifications: [ready] }),
        item({ subject: { kind: 'run', id: 'run-4' }, action: 'retry', notifications: [alsoFailed] })
      ])

      expect(rows.map(row => [row.key, row.actions.map(action => action.label)])).toEqual([
        ['task-key:ENG-1', ['Retry', 'Review']]
      ])
    })

    const onlyRow = (rows: ReturnType<typeof rowsOf>) => {
      const [row] = rows

      if (row === undefined || rows.length > 1) throw new Error(`expected one row, got ${rows.length}`)

      return row
    }

    test('offer one action beside the open item: Answer while a Question asks, naming the rest', () => {
      const asking = item({ action: 'answer' })
      const reviewing = item({ subject: { kind: 'run', id: 'run-2' }, action: 'review' })
      const failing = item({ subject: { kind: 'run', id: 'run-3' }, action: 'retry' })
      const offline = item({ subject: { kind: 'run', id: 'run-4' }, action: 'runner_offline' })
      const prompt = 'Which header carries the signature?'

      const answer = { label: 'Answer', name: `Answer: ${prompt}`, opens: 'run:run-1', lead: 'answer' }

      expect(compactRowAction(onlyRow(rowsOf([asking], [question()])))).toEqual(answer)
      expect(compactRowAction(onlyRow(rowsOf([asking], [question({ freeText: true })])))).toEqual(answer)
      expect(compactRowAction(onlyRow(rowsOf([asking, reviewing, failing], [question()])))).toEqual({
        label: 'Answer +2',
        name: `Answer, Review, Retry: ${prompt}`,
        opens: 'run:run-1',
        lead: 'answer'
      })
      expect(compactRowAction(onlyRow(rowsOf([reviewing, asking, failing], [question()])))).toEqual({
        label: 'Answer +2',
        name: 'Answer, Review, Retry: ENG-1 Ship it',
        opens: 'run:run-1',
        lead: 'answer'
      })
      expect(compactRowAction(onlyRow(rowsOf([reviewing, failing])))).toEqual({
        label: 'Review +1',
        name: 'Review, Retry: ENG-1 Ship it',
        opens: 'task-key:ENG-1',
        lead: 'review'
      })
      expect(compactRowAction(onlyRow(rowsOf([offline])))).toMatchObject({
        label: 'Runner offline',
        lead: 'runner_offline'
      })
      expect(compactRowAction(onlyRow(rowsOf([offline, asking], [question()])))).toMatchObject({
        label: 'Answer +1',
        lead: 'answer'
      })
      expect(compactRowAction(onlyRow(rowsOf([item()])))).toBeUndefined()
    })

    test('find the row an item key or a row key names', () => {
      const rows = rowsOf([
        item({ subject: { kind: 'run', id: 'run-2' }, action: 'retry' }),
        item({ subject: { kind: 'run', id: 'run-3' } })
      ])

      expect(rowFor(rows, 'run:run-3')?.key).toBe('task-key:ENG-1')
      expect(rowFor(rows, 'task-key:ENG-1')?.items.length).toBe(2)
      expect(rowFor(rows, 'run:gone')).toBeUndefined()
      expect(rowFor(rows, undefined)).toBeUndefined()
    })

    test('head an item with no Task by its title and tell its body', () => {
      const [row] = rowsOf([
        item({
          subject: { kind: 'proposal', id: 'p-1' },
          notifications: [
            notification({
              kind: 'proposal_waiting',
              subject: { kind: 'proposal', id: 'p-1' },
              payload: { proposalTitle: 'Adopt Effect' },
              title: 'Adopt Effect',
              body: 'A Proposal is waiting on your decision.'
            })
          ]
        })
      ])

      expect([row?.headline, row?.title, row?.event]).toEqual([
        'Adopt Effect',
        undefined,
        'A Proposal is waiting on your decision.'
      ])
    })

    test('show whether the work succeeded, failed, needs you or was canceled', () => {
      const outcomeOf = (overrides: Partial<InboxItem['notifications'][number]>, action?: InboxItem['action']) =>
        rowsOf([
          item({ ...(action === undefined ? undefined : { action }), notifications: [notification(overrides)] })
        ])[0]?.outcome

      expect([
        outcomeOf({ kind: 'run_finished' }),
        outcomeOf({ kind: 'run_finished', payload: { cause: 'discarded' } }),
        outcomeOf({ kind: 'run_failed', payload: { cause: 'failed' } }),
        outcomeOf({ kind: 'run_failed', payload: { cause: 'canceled' } }),
        outcomeOf({ kind: 'question_waiting' }, 'answer'),
        outcomeOf({ kind: 'review_ready' }, 'review'),
        outcomeOf({
          kind: 'state_changed',
          payload: { taskKey: 'ENG-1', state: 'Shipped', stateCategory: 'completed' }
        }),
        outcomeOf({
          kind: 'state_changed',
          payload: { taskKey: 'ENG-1', state: 'Won’t do', stateCategory: 'canceled' }
        }),
        outcomeOf({ kind: 'state_changed', payload: { taskKey: 'ENG-1', state: 'Same', stateCategory: 'duplicate' } }),
        outcomeOf({ kind: 'state_changed', payload: { taskKey: 'ENG-1', state: 'Done', stateCategory: 'started' } }),
        outcomeOf({ kind: 'state_changed', payload: { taskKey: 'ENG-1', state: 'Done' } }),
        outcomeOf({ kind: 'change_request_update', payload: { cause: 'merged' } }),
        outcomeOf({ kind: 'drift_unresolved' }),
        outcomeOf({ kind: 'commented' }),
        outcomeOf({ kind: 'mentioned' }),
        outcomeOf({ kind: 'assigned' }),
        outcomeOf({ kind: 'review_ready' }),
        outcomeOf({ kind: 'commented' }, 'retry')
      ]).toEqual([
        'succeeded',
        'failed',
        'failed',
        'canceled',
        'needs_you',
        'needs_you',
        'succeeded',
        'canceled',
        'canceled',
        'update',
        'update',
        'succeeded',
        'failed',
        'update',
        'update',
        'update',
        'update',
        'needs_you'
      ])
    })

    test('stay on the Task once its Question is answered, led by its newest item', () => {
      const comment = notification({ id: 'n-2', kind: 'commented', subject: { kind: 'task', id: 'task-1' } })

      const items = [
        item({ action: 'answer' }),
        item({ subject: { kind: 'task', id: 'task-1' }, notifications: [comment] })
      ]

      expect(rowsOf(items, [question()]).map(row => [row.key, row.item.subject.id, row.outcome])).toEqual([
        ['task-key:ENG-1', 'run-1', 'needs_you']
      ])
      expect(
        rowsOf(items, [question()], ['q-1']).map(row => [row.key, row.item.subject.id, row.items.length, row.outcome])
      ).toEqual([['task-key:ENG-1', 'task-1', 1, 'update']])
    })

    test('are not made by progress alone', () => {
      const progress = notification({ kind: 'run_progress', subject: { kind: 'task', id: 'task-1' } })
      const mention = notification({ id: 'n-2', kind: 'mentioned', subject: { kind: 'task', id: 'task-1' } })

      expect(rowsOf([item({ subject: { kind: 'task', id: 'task-1' }, notifications: [progress] })])).toEqual([])
      expect(
        rowsOf([item({ subject: { kind: 'task', id: 'task-1' }, notifications: [mention, progress] })]).map(
          row => row.key
        )
      ).toEqual(['task-key:ENG-1'])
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
    display,
    projectedStatus: shownRunStatus(display.state)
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

  test('name a Run with no Task by its Loop, without its id', () => {
    const lone = card([cardRun('run-9', 'running', { state: 'needs_you', retried: false, summary: 'Which scope?' })])

    expect(lone.runs.map(run => cardRunStatus(lone, run))).toMatchObject([
      { label: 'Needs you', name: 'Run of build: Needs you' }
    ])
  })
})
