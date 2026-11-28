import type { Initiative } from '@kitman-sh/sdk/effect'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import type { VueWrapper } from '@vue/test-utils'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import InitiativeCard from './InitiativeCard.vue'

const brief = [
  '## Scope',
  '',
  'Ship the **growth** work behind `growth.enabled`.',
  '',
  '- Launch the page',
  '- Write the docs',
  '',
  '| Project | Owner |',
  '| --- | --- |',
  '| Launch | Ada |'
].join('\n')

const growth: Initiative = {
  id: 'growth',
  name: 'Growth',
  description: brief,
  status: 'active',
  progress: { completed: 0, total: 0 },
  health: { off_track: 0, at_risk: 0, on_track: 0, no_update: 0 },
  projects: [],
  visibility: 'workspace',
  memberIds: [],
  revision: 1
}

const mountCard = async (description = brief) => {
  const wrapper = await mountSuspended(InitiativeCard, {
    props: { initiative: { ...growth, description }, nameOf: () => undefined }
  })

  await flushPromises()

  return wrapper
}

/** happy-dom lays nothing out, so give every element the rendered height the test needs. */
const renderedHeight = (scrollHeight: number, clientHeight: number) => {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(scrollHeight)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(clientHeight)
}

afterEach(() => vi.restoreAllMocks())

const headingTexts = (wrapper: VueWrapper) => wrapper.findAll('h1, h2, h3, h4, h5, h6').map(heading => heading.text())

describe('InitiativeCard markdown description', () => {
  test('renders headings, lists, bold, code and tables instead of raw markdown', async () => {
    const wrapper = await mountCard()

    expect(wrapper.text()).not.toContain('## ')
    expect(wrapper.text()).not.toContain('**')
    expect(wrapper.text()).not.toContain('| --- |')
    expect(headingTexts(wrapper)).toContain('Scope')
    expect(wrapper.find('strong').text()).toBe('growth')
    expect(wrapper.find('code').text()).toBe('growth.enabled')
    expect(wrapper.findAll('li').map(item => item.text())).toEqual(
      expect.arrayContaining(['Launch the page', 'Write the docs'])
    )
    expect(wrapper.find('table').exists()).toBe(true)
    expect(wrapper.findAll('td').map(cell => cell.text())).toEqual(['Launch', 'Ada'])
  })

  test('clamps a description that runs past 3 lines, with a way to expand it', async () => {
    renderedHeight(120, 60)
    const wrapper = await mountCard()

    expect(wrapper.find('.line-clamp-3').exists()).toBe(true)
    const expand = wrapper.get('button[aria-expanded="false"]')

    await expand.trigger('click')

    expect(wrapper.find('.line-clamp-3').exists()).toBe(false)
    expect(wrapper.find('button[aria-expanded="true"]').exists()).toBe(true)
  })

  test('offers no toggle when the description fits in 3 lines', async () => {
    renderedHeight(40, 40)
    const wrapper = await mountCard('Ship the growth work.')

    expect(wrapper.find('.line-clamp-3').exists()).toBe(true)
    expect(wrapper.find('button[aria-expanded]').exists()).toBe(false)
  })

  test('offers the toggle for a short source text that wraps past 3 lines', async () => {
    renderedHeight(80, 60)

    const wrapper = await mountCard(
      'One paragraph of about one hundred and sixty characters that wraps to four lines on a narrow card.'
    )

    expect(wrapper.find('button[aria-expanded="false"]').exists()).toBe(true)
  })

  test('measures a changed description again once it has rendered', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(60)
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.querySelectorAll('li').length > 0 ? 120 : 60
    })
    const wrapper = await mountCard('Ship the growth work.')

    expect(wrapper.find('button[aria-expanded]').exists()).toBe(false)
    await wrapper.setProps({ initiative: { ...growth, description: brief } })
    await flushPromises()

    expect(wrapper.find('button[aria-expanded="false"]').exists()).toBe(true)
  })

  test('drops the toggle on collapse when the description changed to fit while expanded', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(60)
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.querySelectorAll('li').length > 0 ? 120 : 60
    })
    const wrapper = await mountCard()

    await wrapper.get('button[aria-expanded="false"]').trigger('click')
    await wrapper.setProps({ initiative: { ...growth, description: 'Ship the growth work.' } })
    await flushPromises()
    await wrapper.get('button[aria-expanded="true"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('button[aria-expanded]').exists()).toBe(false)
  })
})
