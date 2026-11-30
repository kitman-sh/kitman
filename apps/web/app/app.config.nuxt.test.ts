import { mountSuspended } from '@nuxt/test-utils/runtime'
import { UApp, UModal, UTooltip } from '#components'
import { h } from 'vue'
import { afterEach, describe, expect, test } from 'vitest'

const slotClasses = (slot: string) =>
  (document.body.querySelector(`[data-slot="${slot}"]`)?.getAttribute('class') ?? '').split(/\s+/)

describe('modal header', () => {
  let unmountModal: (() => void) | undefined

  afterEach(() => {
    unmountModal?.()
    unmountModal = undefined
  })

  test('styles the title as a heading larger than the subtitle and wraps it clear of the close button', async () => {
    const modal = await mountSuspended(UModal, {
      props: { open: true, title: 'New run', description: 'Start a Loop on a Task.' }
    })

    unmountModal = () => modal.unmount()

    const title = slotClasses('title')
    expect(title).toEqual(expect.arrayContaining(['text-(length:--text-heading)', 'font-bold']))
    expect(title.filter(name => /^text-(xs|sm|base|lg|xl)$/.test(name))).toEqual([])
    expect(slotClasses('description')).toContain('text-sm')
    expect(slotClasses('wrapper')).toEqual(expect.arrayContaining(['min-w-0', 'pe-10']))
    expect(title).toContain('wrap-anywhere')
  })

  test('puts footer buttons at the end', async () => {
    const modal = await mountSuspended(UModal, {
      props: { open: true, title: 'New project' },
      slots: { footer: () => h('button', 'Cancel') }
    })

    unmountModal = () => modal.unmount()

    expect(slotClasses('footer')).toContain('justify-end')
  })
})

describe('tooltip', () => {
  let unmountApp: (() => void) | undefined

  afterEach(() => {
    unmountApp?.()
    unmountApp = undefined
  })

  test('wraps long text within the viewport', async () => {
    const app = await mountSuspended(
      { render: () => h(UApp, () => h(UTooltip, { text: 'A long Team name', open: true }, () => h('button', 'Team'))) },
      { global: { stubs: { UTooltip: false, Tooltip: false } } }
    )

    unmountApp = () => app.unmount()

    const content = slotClasses('content')
    expect(content).toEqual(
      expect.arrayContaining(['h-auto', 'max-w-[min(20rem,var(--reka-tooltip-content-available-width,100vw))]'])
    )
    expect(content).not.toContain('h-6')
    expect(slotClasses('text')).toEqual(expect.arrayContaining(['whitespace-normal!', 'wrap-anywhere']))
  })
})
