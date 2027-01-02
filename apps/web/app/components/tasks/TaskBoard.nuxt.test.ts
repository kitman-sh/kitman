import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import type { TeamTask, TeamTaskBoard } from '@kitman-sh/sdk/effect'
import { describe, expect, test, vi } from 'vitest'
import { nextTick } from 'vue'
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
  projectedStatus: shownTaskStatus(state),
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

  test('says on the card where each of a Task’s changes is', async () => {
    const change = {
      changeRequestId: 'cr-1',
      number: '12',
      title: 'Totals',
      url: 'https://gitlab.com/acme/platform/-/merge_requests/12',
      repoBindingId: 'repo-1',
      repository: 'acme/platform',
      branch: 'main',
      status: 'merged',
      prereleases: [],
      deployTargets: []
    } as const

    const wrapper = await mountSuspended(TaskBoard, {
      props: {
        board: boardOf(
          card({
            delivery: {
              status: 'unreleased',
              changeRequests: [change, { ...change, changeRequestId: 'cr-2', number: '4', repository: 'acme/web' }]
            }
          })
        )
      }
    })

    expect(wrapper.findAll('[data-change-delivery]').map(chip => chip.text())).toEqual([
      'acme/platform#12 merged to main, not released',
      'acme/web#4 merged to main, not released'
    ])
  })

  test('says nothing of the kind when it can start', async () => {
    const wrapper = await mountSuspended(TaskBoard, { props: { board: boardOf(card({})) } })

    expect(wrapper.text()).not.toContain('Agents cannot start it')
  })

  test('offers each card’s move as an icon, named for the Task', async () => {
    const wrapper = await mountSuspended(TaskBoard, { props: { board: boardOf(card({})) } })
    const move = wrapper.get('[data-move-to]')

    expect(move.text()).toBe('')
    expect(move.attributes('aria-label')).toBe('Move KIT-1 to…')
  })

  test('marks the agent pickup lane without words that crowd its heading', async () => {
    const wrapper = await mountSuspended(TaskBoard, { props: { board: boardOf(card({})) } })
    const heading = wrapper.get('h2')

    expect(heading.text()).not.toContain('Agents')
    expect(heading.get('[role="img"]').attributes('aria-label')).toBe('Agents pick up Tasks here')
    expect(heading.findAll('[role="img"]')).toHaveLength(1)
  })

  test('offers the states the filter hides as drop targets while a card is dragged', async () => {
    const done: TeamTask['state'] = { ...state, id: 'done', name: 'Done', category: 'completed', agentPickup: false }
    const wrapper = await mountSuspended(TaskBoard, { props: { board: boardOf(card({})), offBoard: [done] } })

    expect(wrapper.find('[data-off-board]').exists()).toBe(false)

    await wrapper.get('[data-board-card]').trigger('dragstart')
    await wrapper.get('[data-off-board="done"]').trigger('drop')

    expect(wrapper.emitted('move')).toEqual([[{ taskId: 'task-1', toStateId: 'done', toIndex: 0 }]])
  })

  describe('moving a card from its Move to menu to a state the filter hides', () => {
    const done: TeamTask['state'] = { ...state, id: 'done', name: 'Done', category: 'completed', agentPickup: false }

    const moveToDone = async (cards: TeamTask[]) => {
      const wrapper = await mountSuspended(TaskBoard, {
        props: { board: { columns: [{ state, items: cards }] }, offBoard: [done] },
        attachTo: document.body
      })

      const trigger = wrapper.get<HTMLElement>('[data-board-card="task-1"] [data-move-to]')

      trigger.element.focus()
      await trigger.trigger('keydown', { key: 'Enter' })

      await vi.waitFor(() => expect(document.body.querySelector('[role="menuitem"]')).not.toBeNull())

      const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        candidate => candidate.textContent?.trim() === 'Done'
      )

      item?.click()
      await vi.waitFor(() => expect(wrapper.emitted('move')).toBeDefined())
      await wrapper.setProps({ board: { columns: [{ state, items: cards.filter(task => task.id !== 'task-1') }] } })
      await nextTick()

      return wrapper
    }

    test('moves focus to the card that took its place', async () => {
      const wrapper = await moveToDone([card({}), card({ id: 'task-2', key: 'KIT-2' })])

      await vi.waitFor(() =>
        expect(document.activeElement).toBe(wrapper.get('[data-board-card="task-2"] [data-move-to]').element)
      )
      wrapper.unmount()
    })

    test('moves focus to its lane when the lane is left empty', async () => {
      const wrapper = await moveToDone([card({})])

      await vi.waitFor(() => expect(document.activeElement).toBe(wrapper.get('h2').element))
      wrapper.unmount()
    })
  })
})
