import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { heldWritesApi } from '~~/test/held-writes-api'
import TaskTypes from './TaskTypes.vue'

const taskType = (id: string, name: string, isDefault: boolean, taskCount: number) => ({
  id,
  name,
  color: '#888888',
  outcome: 'feature',
  isDefault,
  taskCount
})

const mountTypes = async () => {
  const bug = taskType('type-bug', 'Bug', false, 4)

  const api = heldWritesApi(
    [['/task-types', { items: [taskType('type-feature', 'Feature', true, 263), bug] }]],
    [['/task-types/type-bug', bug]]
  )

  const wrapper = await mountSuspended(TaskTypes, {
    props: { workspaceId: 'ws-1' },
    global: api.global,
    attachTo: document.body
  })

  await flushPromises()

  return { ...api, wrapper }
}

const menuItems = async (menu: string) => {
  document
    .querySelector<HTMLElement>(`button[aria-label="${menu}"]`)
    ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await flushPromises()

  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map(item => ({
    text: item.textContent?.trim() ?? '',
    disabled: item.hasAttribute('data-disabled')
  }))
}

const rowStatus = (wrapper: VueWrapper, name: string) =>
  wrapper.find(`[role="status"][aria-label="${name} save status"]`).text()

describe('Settings › Task Types', () => {
  test('the default Type cannot be removed, and its menu says how to remove it', async () => {
    const { wrapper } = await mountTypes()

    expect(await menuItems('Actions for Feature')).toEqual([
      { text: 'RemoveMake another Type the default first', disabled: true }
    ])

    wrapper.unmount()
  })

  test('a rename says Saving… until the API answers, then Saved', async () => {
    const { wrapper, writes, answerWrites } = await mountTypes()

    const name = wrapper.get('input[aria-label="Name of Bug"]')

    await name.setValue('Defect')
    await flushPromises()

    expect(writes).toEqual(['PATCH /v1/workspaces/ws-1/task-types/type-bug'])
    expect(rowStatus(wrapper, 'Bug')).toBe('Saving…')
    expect(rowStatus(wrapper, 'Feature')).toBe('')

    await answerWrites()

    expect(rowStatus(wrapper, 'Bug')).toBe('Saved')

    wrapper.unmount()
  })

  test('explains what an Outcome is beside the Outcome of each Type', async () => {
    const { wrapper } = await mountTypes()

    const outcome = wrapper.get('[aria-label="Outcome of Feature"]')
    const explanation = document.getElementById(outcome.attributes('aria-describedby') ?? '')

    expect(explanation?.textContent?.trim()).toBe(
      'Outcome: what a Run for the Task has to prove, such as a bug reproduced before its fix or a refactor that keeps behaviour.'
    )

    wrapper.unmount()
  })
})
