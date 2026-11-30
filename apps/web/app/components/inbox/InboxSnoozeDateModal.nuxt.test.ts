import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import InboxSnoozeDateModal from './InboxSnoozeDateModal.vue'

const mountModal = async () => {
  const snoozed: string[] = []

  await mountSuspended(InboxSnoozeDateModal, {
    props: { open: true, onSnooze: (until: string) => snoozed.push(until) },
    attachTo: document.body
  })

  await flushPromises()

  return snoozed
}

const field = () => {
  const found = document.querySelector<HTMLInputElement>('input[name="snooze-until"]')

  if (!found) throw new Error('no snooze-until input')

  return found
}

const pick = async (value: string) => {
  field().value = value
  field().dispatchEvent(new Event('input', { bubbles: true }))
  await flushPromises()
  document.querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await flushPromises()
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('Snooze until a picked date', () => {
  test('starts from tomorrow at nine and snoozes until the date and time picked', async () => {
    const snoozed = await mountModal()

    expect(field().type).toBe('datetime-local')
    expect(field().value).toMatch(/T09:00$/)

    await pick('2099-03-04T14:15')

    expect(snoozed).toEqual([new Date(2099, 2, 4, 14, 15).toISOString()])
  })

  test('says why a time already gone does not snooze', async () => {
    const snoozed = await mountModal()

    await pick('2001-03-04T14:15')

    expect(snoozed).toEqual([])
    expect(document.body.textContent).toContain('Pick a time that is still to come.')
  })

  test('says a date and time is needed when the field is cleared', async () => {
    const snoozed = await mountModal()

    await pick('')

    expect(snoozed).toEqual([])
    expect(document.body.textContent).toContain('Pick a date and time.')
    expect(document.body.textContent).not.toContain('Pick a time that is still to come.')
  })
})
