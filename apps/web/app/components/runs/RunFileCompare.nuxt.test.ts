import type { RunFileView } from '@kitman/core'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test, vi } from 'vitest'
import { reviewFilesView } from '~/utils/run-file-review'
import RunFileCompare from './RunFileCompare.vue'

const file = (name: string, minute: number): RunFileView => ({
  id: `rf_${name}`,
  runId: 'run_142',
  step: 'implement:1',
  madeBy: 'agent',
  name,
  caption: `${name} as the agent saw it`,
  kind: 'image',
  contentType: 'image/png',
  byteSize: 2048,
  sha256: 'b'.repeat(64),
  status: 'available',
  createdAt: new Date(Date.UTC(2026, 9, 25, 14, minute)).toISOString()
})

const compareOf = () => {
  const view = reviewFilesView(
    { files: [file('timeline-before.png', 1), file('timeline-after.png', 2), file('settings.png', 3)] },
    { checks: [] }
  )

  if (view.state !== 'files' || view.compare === undefined) throw new Error('expected a comparison')

  return view.compare
}

const mountCompare = () =>
  mountSuspended(RunFileCompare, {
    props: {
      ...compareOf(),
      links: { view: vi.fn<(id: string) => Promise<string>>(async (id: string) => `https://storage.test/${id}`) }
    }
  })

describe('RunFileCompare', () => {
  test('leaves Before and After unchosen when no Step has a marked pair', async () => {
    const unmarked = reviewFilesView({ files: [file('settings.png', 1), file('logs.png', 2)] }, { checks: [] })

    if (unmarked.state !== 'files' || unmarked.compare === undefined) throw new Error('expected a comparison')

    const wrapper = await mountSuspended(RunFileCompare, {
      props: { ...unmarked.compare, links: { view: vi.fn<(id: string) => Promise<string>>(async id => id) } }
    })

    expect(wrapper.find('input[type="range"]').exists()).toBe(false)
    expect(wrapper.findAll('img')).toHaveLength(0)
    expect(wrapper.text()).toContain('Choose a before and an after to compare them.')
  })

  test('names the swipe slider and announces how much of the before it shows', async () => {
    const wrapper = await mountCompare()
    const slider = wrapper.get('input[type="range"]')
    const label = wrapper.get(`label[for="${slider.attributes('id')}"]`)

    expect(label.text()).toBe('Reveal before and after')
    expect(slider.attributes('aria-valuetext')).toBe('50% before')
  })

  test('moves the swipe with the arrow, page and end keys', async () => {
    const wrapper = await mountCompare()
    const slider = wrapper.get<HTMLInputElement>('input[type="range"]')

    await slider.trigger('keydown', { key: 'ArrowRight' })
    expect(slider.attributes('aria-valuetext')).toBe('51% before')

    await slider.trigger('keydown', { key: 'ArrowLeft' })
    await slider.trigger('keydown', { key: 'ArrowDown' })
    expect(slider.attributes('aria-valuetext')).toBe('49% before')

    await slider.trigger('keydown', { key: 'PageUp' })
    expect(slider.attributes('aria-valuetext')).toBe('59% before')

    await slider.trigger('keydown', { key: 'End' })
    await slider.trigger('keydown', { key: 'ArrowRight' })
    expect(slider.attributes('aria-valuetext')).toBe('100% before')
    expect(slider.element.value).toBe('100')
  })

  test('shows the pair side by side, each image named before or after', async () => {
    const wrapper = await mountCompare()

    await wrapper.get('button[aria-pressed="false"]').trigger('click')

    expect(wrapper.find('input[type="range"]').exists()).toBe(false)
    expect(wrapper.findAll('figcaption').map(caption => caption.text())).toEqual([
      'Before · timeline-before.png',
      'After · timeline-after.png'
    ])
  })
  test('names the maker of whichever images are chosen, not of the pair it opened on', async () => {
    const view = reviewFilesView(
      {
        files: [
          { ...file('timeline-before.png', 1), madeBy: 'check' },
          file('timeline-after.png', 2),
          file('settings.png', 3)
        ]
      },
      { checks: [] }
    )

    if (view.state !== 'files' || view.compare === undefined) throw new Error('expected a comparison')

    const wrapper = await mountSuspended(RunFileCompare, {
      props: { ...view.compare, links: { view: vi.fn<(id: string) => Promise<string>>(async id => id) } }
    })

    const makers = () => wrapper.findAll('.kitman-compare-makers .kitman-file-maker').map(maker => maker.text())

    expect(makers()).toEqual(['Kitman', 'Agent'])

    await wrapper.findAllComponents({ name: 'USelect' })[0]?.vm.$emit('update:modelValue', 'rf_settings.png')

    expect(makers()).toEqual(['Agent', 'Agent'])
  })
})
