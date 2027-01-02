import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import Guide from './[...path].vue'
import Guides from './index.vue'

describe('a docs guide', () => {
  test('renders its Markdown, with an id on each heading that a docs search link names', async () => {
    const wrapper = await mountSuspended(Guide, { route: '/knowledge/docs/loop-operations' })

    expect(wrapper.get('h1').text()).toBe('Loop Operations Guide')
    expect(wrapper.get('h2#agents-and-effort').text()).toBe('Agents and effort')
    expect(wrapper.text()).toContain("extends: 'reviewer'")
  })

  test('points the links between guides under /knowledge/docs', async () => {
    const wrapper = await mountSuspended(Guide, { route: '/knowledge/docs/cli' })

    expect(wrapper.get('h1').text()).toBe('Kitman CLI')
    expect(wrapper.find('a[href^="/docs/"]').exists()).toBe(false)
    expect(wrapper.find('a[href="/knowledge/docs/kits"]').exists()).toBe(true)
  })

  test('shows a guide in a folder, with every way of doing a step under its own label', async () => {
    const wrapper = await mountSuspended(Guide, { route: '/knowledge/docs/loops/build' })

    expect(wrapper.get('h1').text()).toBe('Build')

    for (const way of ['On the web', 'In a terminal', 'With your agent']) expect(wrapper.text()).toContain(way)

    expect(wrapper.text()).not.toContain('::')
  })

  test('shows the page of a folder at the folder itself', async () => {
    const wrapper = await mountSuspended(Guide, { route: '/knowledge/docs/loops' })

    expect(wrapper.find('a[href="/knowledge/docs/loops/build"]').exists()).toBe(true)
  })

  test('renders the Route guide with its heading and content', async () => {
    const wrapper = await mountSuspended(Guide, { route: '/knowledge/docs/choose-and-measure-models/route' })

    expect(wrapper.get('h1').text()).toBe('Route')
    expect(wrapper.text()).toContain('kitman agent resolve')
    expect(wrapper.text()).toContain('Static Classifiers and labels')
  })

  test('keeps the links between guides below the path the app is served at', async () => {
    const app = useRuntimeConfig().app
    const { baseURL } = app
    app.baseURL = '/app/'

    try {
      const wrapper = await mountSuspended(Guide, { route: '/knowledge/docs/cli' })

      expect(wrapper.find('.kitman-guide a[href="/app/knowledge/docs/kits"]').exists()).toBe(true)
      expect(wrapper.find('.kitman-guide a[href^="/knowledge/"]').exists()).toBe(false)
    } finally {
      app.baseURL = baseURL
    }
  })
})

describe('the guides', () => {
  test('are listed by group, and found by title or description', async () => {
    const wrapper = await mountSuspended(Guides, { route: '/knowledge/docs?q=sandbox' })

    expect(wrapper.find('a[href="/knowledge/docs/run/sandbox"]').exists()).toBe(true)
    expect(wrapper.find('a[href="/knowledge/docs/use/inbox"]').exists()).toBe(false)
  })
})
