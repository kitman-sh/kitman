import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import FilterChips from './FilterChips.vue'

const items = [
  { value: 'all', label: 'All', count: 4 },
  { value: 'mine', label: 'Mine' }
]

describe('FilterChips', () => {
  test('names its group, presses the chosen chip and shows counts', async () => {
    const wrapper = await mountSuspended(FilterChips, { props: { label: 'Show', items, modelValue: 'mine' } })

    expect(wrapper.get('[role="group"]').attributes('aria-label')).toBe('Show')
    expect(wrapper.findAll('button').map(button => [button.text(), button.attributes('aria-pressed')])).toEqual([
      ['All4', 'false'],
      ['Mine', 'true']
    ])
  })

  test('chooses a chip on click', async () => {
    const wrapper = await mountSuspended(FilterChips, { props: { label: 'Show', items, modelValue: 'mine' } })

    await wrapper.get('button[aria-pressed="false"]').trigger('click')

    expect(wrapper.emitted('update:modelValue')).toEqual([['all']])
  })

  test('shows its name as a visible label when asked', async () => {
    const wrapper = await mountSuspended(FilterChips, {
      props: { label: 'Category', items, modelValue: 'all', visibleLabel: true }
    })

    const group = wrapper.get('[role="group"]')
    const labelId = group.attributes('aria-labelledby')

    expect(group.attributes('aria-label')).toBeUndefined()
    expect(wrapper.get(`#${labelId}`).text()).toBe('Category')
  })
})
