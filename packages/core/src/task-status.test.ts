import * as Schema from 'effect/Schema'
import { describe, expect, test } from 'vitest'
import { TaskProjectedStatus } from './projected-status'
import { shownRunStatus } from './run-status.test-support'
import { TaskStateCategories } from './task'
import { projectTaskStatus, type TaskStatusInput } from './task-status'

const enteredAt = '2026-10-09T10:30:00.000Z'

const askedAt = '2026-10-09T11:00:00.000Z'

const answeredAt = '2026-10-09T12:00:00.000Z'

const projected = (fields: Partial<TaskStatusInput> = {}) => {
  const status = projectTaskStatus({
    state: { name: 'In Progress', category: 'started' },
    categorySince: enteredAt,
    ...fields
  })

  expect(Schema.is(TaskProjectedStatus)(status)).toBe(true)

  return status
}

const asking = {
  status: shownRunStatus('needs_you', { reason: 'Ship it?', since: askedAt, action: { kind: 'answer' } }),
  openQuestions: 2
}

describe('projectTaskStatus', () => {
  test.each([
    ['triage', 'stopped'],
    ['backlog', 'stopped'],
    ['unstarted', 'stopped'],
    ['started', 'live'],
    ['completed', 'success'],
    ['canceled', 'stopped'],
    ['duplicate', 'stopped']
  ] as const)('a Task in a %s state shows that state', (category, role) => {
    expect(projected({ state: { name: 'Where it is', category } })).toEqual({
      entity: 'task',
      kind: category,
      role,
      word: 'Where it is',
      since: enteredAt,
      facts: { openQuestions: 0 }
    })
  })

  test('a Task whose Run needs you needs you too, whatever its category, since the Run did', () => {
    for (const category of TaskStateCategories)
      expect(
        projected({ state: { name: 'Any', category }, run: asking, waitingOn: { keys: ['KIT-1'], hidden: 0 } })
      ).toEqual({
        entity: 'task',
        kind: 'needs-you',
        role: 'attention',
        word: 'Needs you',
        reason: 'Ship it?',
        since: askedAt,
        action: { kind: 'answer' },
        facts: { openQuestions: 2 }
      })
  })

  test('a Task waiting on another names it, over what its Run says', () => {
    const run = { status: shownRunStatus('succeeded', { reason: '1 retry' }), openQuestions: 0 }

    expect(projected({ waitingOn: { keys: ['KIT-1027'], hidden: 0 }, run }).reason).toBe('Waiting on KIT-1027')
    expect(projected({ waitingOn: { keys: ['KIT-1', 'KIT-2'], hidden: 1 } }).reason).toBe(
      'Waiting on KIT-1, KIT-2 and 1 Task you cannot see'
    )
    expect(projected({ waitingOn: { keys: [], hidden: 0 }, run }).reason).toBe('1 retry')
  })

  test('a Task whose Run failed keeps its state and says why, with the retry', () => {
    const run = {
      status: shownRunStatus('failed', { reason: 'The tests failed', since: askedAt, action: { kind: 'retry' } }),
      openQuestions: 0
    }

    expect(projected({ run })).toEqual({
      entity: 'task',
      kind: 'started',
      role: 'live',
      word: 'In Progress',
      reason: 'The tests failed',
      since: enteredAt,
      action: { kind: 'retry' },
      facts: { openQuestions: 0 }
    })
  })

  test('a paused Run offers its Task no action', () => {
    expect(
      projected({ run: { status: shownRunStatus('paused', { action: { kind: 'resume' } }), openQuestions: 1 } })
    ).toEqual(projected({ run: { status: shownRunStatus('paused'), openQuestions: 1 } }))
  })

  test('a Task that needed you is back in its category from the later of its move and the answer', () => {
    expect(projected({ leftNeedsYouAt: answeredAt }).since).toBe(answeredAt)
    expect(projected({ categorySince: answeredAt, leftNeedsYouAt: askedAt }).since).toBe(answeredAt)
  })

  test('a Task whose category has no known start has no known since, unless it needs you', () => {
    expect(projected({ categorySince: null }).since).toBeNull()
    expect(projected({ categorySince: null, leftNeedsYouAt: answeredAt }).since).toBeNull()
    expect(projected({ categorySince: null, run: asking }).since).toBe(askedAt)
  })
})
