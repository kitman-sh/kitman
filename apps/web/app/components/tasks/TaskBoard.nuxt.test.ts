import { mountSuspended } from '@nuxt/test-utils/runtime'
import type { TeamTask, TeamTaskBoard } from '@kitman-sh/sdk/effect'
import { describe, expect, test } from 'vitest'
import TaskBoard from './TaskBoard.vue'

const state: TeamTask['state'] = {
  id: 'ready',
  name: 'Ready for agents',
  category: 'unstarted',
  color: '#000000',
  position: 0,
  agentPickup: true
}

const card = (overrides: Partial<TeamTask>): TeamTask => ({
  id: 'task-1',
  key: 'KIT-1',
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'KIT', name: 'Kitman' },
  number: 1,
  title: 'Add the page',
  acceptanceCriteria: [],
  type: { id: 'type-1', name: 'Feature', color: '#000000' },
  state,
  priority: 'none',
  creator: { type: 'agent', id: 'run:1' },
  origin: { kind: 'manual' },
  labels: [],
  sortKey: 'a',
  createdAt: '2026-11-20T00:00:00.000Z',
  updatedAt: '2026-11-20T00:00:00.000Z',
  revision: 1,
  ...overrides
})

const boardOf = (task: TeamTask): TeamTaskBoard => ({ columns: [{ state, items: [task] }] })

describe('a Task board', () => {
  test('says on the card why agents cannot start a Task they picked up', async () => {
    const wrapper = await mountSuspended(TaskBoard, {
      props: { board: boardOf(card({ cannotStart: { missing: ['owner'] } })) }
    })

    expect(wrapper.text()).toContain('Agents cannot start it: choose who owns its Run')
  })

  test('says nothing of the kind when it can start', async () => {
    const wrapper = await mountSuspended(TaskBoard, { props: { board: boardOf(card({})) } })

    expect(wrapper.text()).not.toContain('Agents cannot start it')
  })
})
