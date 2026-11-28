import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import Breadcrumbs from './Breadcrumbs.vue'

describe('Breadcrumbs', () => {
  test('links each parent, marks the current page and separates crumbs with a chevron', async () => {
    const wrapper = await mountSuspended(Breadcrumbs, {
      props: { items: [{ label: 'Loops', to: '/loops' }, { label: 'Build' }] }
    })

    const nav = wrapper.get('nav')
    expect(nav.attributes('aria-label')).toBe('Breadcrumb')
    expect(nav.classes()).toContain('kitman-crumbs')
    expect(wrapper.findAll('li').map(item => item.text())).toEqual(['Loops', 'Build'])
    expect(wrapper.get('a').attributes('href')).toBe('/loops')
    expect(wrapper.get('[aria-current="page"]').text()).toBe('Build')
    expect(wrapper.findAll('.kitman-crumb-separator')).toHaveLength(1)
    expect(wrapper.text()).not.toContain('/')
  })
})
