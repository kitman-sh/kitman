import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { h } from 'vue'
import PageTabs from './PageTabs.vue'

const items = [
  { label: 'Memory', value: 'memory', slot: 'memory' },
  { label: 'Kits', value: 'kits', slot: 'kits' }
]

describe('PageTabs', () => {
  test('names its tab list and selects the current view', async () => {
    const wrapper = await mountSuspended(PageTabs, { props: { label: 'Knowledge', items, modelValue: 'kits' } })
    await flushPromises()

    expect(wrapper.get('[role="tablist"]').attributes('aria-label')).toBe('Knowledge')
    expect(wrapper.findAll('[role="tab"]').map(tab => [tab.text(), tab.attributes('aria-selected')])).toEqual([
      ['Memory', 'false'],
      ['Kits', 'true']
    ])
  })

  test('shows the current view in its panel', async () => {
    const wrapper = await mountSuspended(PageTabs, {
      props: { label: 'Knowledge', items, modelValue: 'kits', content: true },
      slots: { memory: () => h('p', 'memory panel'), kits: () => h('p', 'kits panel') }
    })

    expect(wrapper.get('[role="tabpanel"]:not([hidden])').text()).toBe('kits panel')
  })
})
