import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import TaskDescription from './TaskDescription.vue'

const task: TeamTask = {
  id: 'task-1',
  key: 'KIT-1',
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'KIT', name: 'Kitman' },
  number: 1,
  title: 'Export invoices',
  description: 'Teams export their invoices.',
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

describe("a Task's Description", () => {
  let unmount: (() => void) | undefined

  afterEach(() => {
    unmount?.()
    unmount = undefined
  })

  test('sets its paragraphs in the body line height, not the editor default', async () => {
    const registry = AtomRegistry.make({
      initialValues: [
        [
          kitmanRuntime.layer,
          kitmanRuntimeLayer(kitmanApiLayer('http://api.test', async () => Response.json({}, { status: 404 })))
        ]
      ]
    })

    const wrapper = await mountSuspended(TaskDescription, {
      props: { task, change: () => Promise.resolve(undefined), reload: () => undefined },
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    unmount = () => wrapper.unmount()

    const base = wrapper.get('[role="textbox"]').classes()

    expect(base).toContain('[&_p]:leading-(--text-body--line-height)')
    expect(base).not.toContain('[&_p]:leading-7')
  })
})
