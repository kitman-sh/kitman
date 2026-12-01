import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import RunnerSavedStatus from './RunnerSavedStatus.vue'

describe('Runner saved status', () => {
  test('announces that a change was saved, and what it did', async () => {
    const wrapper = await mountSuspended(RunnerSavedStatus, { props: { text: 'Added Platform.' } })

    expect(wrapper.get('[role="status"]').text()).toBe('Saved. Added Platform.')
  })
})
