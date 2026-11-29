import { mountSuspended } from '@nuxt/test-utils/runtime'
import { UModal } from '#components'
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
})
