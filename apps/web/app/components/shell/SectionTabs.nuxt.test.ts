import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import SectionTabs from './SectionTabs.vue'

describe('SectionTabs', () => {
  test('links to the pages of its section and marks the current one', async () => {
    const wrapper = await mountSuspended(SectionTabs, { route: '/schedules' })

    expect(wrapper.get('nav').attributes('aria-label')).toBe('Loops sections')
    expect(
      wrapper.findAll('a').map(link => [link.text(), link.attributes('href'), link.attributes('aria-current')])
    ).toEqual([
      ['Loops', '/loops', undefined],
      ['Agents', '/loops/-/agents', undefined],
      ['Schedules', '/schedules', 'page']
    ])
  })

  test('draws nothing on a page whose section has no tabs', async () => {
    const wrapper = await mountSuspended(SectionTabs, { route: '/inbox' })

    expect(wrapper.find('nav').exists()).toBe(false)
  })

  test('gives every Loops tab its own path, with no query telling them apart', async () => {
    const wrapper = await mountSuspended(SectionTabs, { route: '/loops' })

    const urls = wrapper.findAll('a').map(link => new URL(link.attributes('href') ?? '', 'https://kitman.test'))

    expect(urls.map(url => url.search)).toEqual(['', '', ''])
    expect(new Set(urls.map(url => url.pathname)).size).toBe(3)
  })
})
