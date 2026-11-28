import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import Timestamp from './Timestamp.vue'

describe('Timestamp', () => {
  test('shows a recent time as relative, with the exact time in its tooltip, on one line', async () => {
    const at = new Date(Date.now() - 2 * 3_600_000)
    const wrapper = await mountSuspended(Timestamp, { props: { at: at.toISOString() } })
    const time = wrapper.get('time')

    expect(time.text()).toBe('2h ago')
    expect(time.attributes('datetime')).toBe(at.toISOString())
    expect(time.attributes('title')).toMatch(new RegExp(`, ${at.getFullYear()}, \\d{1,2}:\\d{2}:\\d{2}`))
    expect(time.classes()).toContain('whitespace-nowrap')
  })

  test('says when there is no time to show', async () => {
    const wrapper = await mountSuspended(Timestamp, { props: { at: undefined } })

    expect(wrapper.get('time').text()).toBe('Not recorded')
    expect(wrapper.get('time').attributes('title')).toBeUndefined()
  })
})
