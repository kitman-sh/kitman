import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { describe, expect, test, vi } from 'vitest'
import type { TaskChange, TaskChangeFrom, TaskChangeOutcome } from '~/utils/task-atoms'
import TaskOutOfScope from './TaskOutOfScope.vue'
import TaskPromise from './TaskPromise.vue'

const task: TeamTask = {
  id: 'task-1',
  key: 'KIT-1',
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'KIT', name: 'Kitman' },
  number: 1,
  title: 'Export invoices',
  acceptanceCriteria: [],
  type: { id: 'type-1', name: 'Feature', color: 'green' },
  state: { id: 'state-1', name: 'Todo', category: 'unstarted', position: 1, color: 'gray', agentPickup: false },
  projectedStatus: shownTaskStatus({ name: 'Todo', category: 'unstarted' }),
  priority: 'none',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  labels: [],
  sortKey: 'a',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  revision: 1
}

const scoped: TeamTask = { ...task, promise: 'A Team can export its invoices.', outOfScope: ['PDF', 'Archived years'] }

const changes = () => vi.fn<(change: TaskChange) => Promise<TaskChangeOutcome>>(() => Promise.resolve(undefined))

/** Records the change a list works out from `on`, and saves none. */
const listChanges = (on: TeamTask) => {
  const made = new Array<TaskChange | undefined>()

  const change = (from: TaskChangeFrom) => {
    made.push(from(on))

    return Promise.resolve<TaskChangeOutcome>(undefined)
  }

  return { change, made }
}

describe("a Task's Promise", () => {
  test('shows, saves an edit trimmed, and is removed when emptied', async () => {
    const change = changes()
    const wrapper = await mountSuspended(TaskPromise, { props: { task: scoped, change } })
    const field = wrapper.get('textarea')

    expect(field.element.value).toBe('A Team can export its invoices.')

    await field.trigger('blur')
    expect(change).not.toHaveBeenCalled()

    await field.setValue(' Anyone can export invoices. ')
    await field.trigger('blur')
    await field.setValue('')
    await field.trigger('blur')

    expect(change.mock.calls).toEqual([
      [{ kind: 'edit', edit: { promise: 'Anyone can export invoices.' } }],
      [{ kind: 'edit', edit: { promise: '' } }]
    ])
  })
})

describe("a Task's Out of scope list", () => {
  test('shows its cases, and removes one', async () => {
    const { change, made } = listChanges(scoped)
    const wrapper = await mountSuspended(TaskOutOfScope, { props: { task: scoped, change } })

    expect(wrapper.findAll<HTMLTextAreaElement>('li textarea').map(input => input.element.value)).toEqual([
      'PDF',
      'Archived years'
    ])

    await wrapper.get('[aria-label="Remove case 1"]').trigger('click')

    expect(made).toEqual([{ kind: 'edit', edit: { outOfScope: ['Archived years'] } }])
  })

  test('takes the first case of a Task without any', async () => {
    const { change, made } = listChanges(task)
    const wrapper = await mountSuspended(TaskOutOfScope, { props: { task, change } })

    expect(wrapper.findAll('li')).toHaveLength(0)

    await wrapper.get('[aria-label="New case"]').setValue(' PDF ')
    await wrapper.get('form').trigger('submit')

    expect(made).toEqual([{ kind: 'edit', edit: { outOfScope: ['PDF'] } }])
  })
})
