import type { WorkspaceNotificationPreferences } from '@kitman/core'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import NotificationPreferences from './NotificationPreferences.vue'

enableAutoUnmount(afterEach)

const bothOn = { decisionsRequiringAttention: true, workReadyForReview: true }

const mountPreferences = async (
  props: { canChange: boolean; disabledReason?: string },
  save: (preferences: WorkspaceNotificationPreferences) => Promise<void> = async () => {}
) => {
  const wrapper = await mountSuspended(NotificationPreferences, { props: { preferences: bothOn, save, ...props } })
  const switchOf = (name: string) => wrapper.get(`button[role="switch"][aria-label="${name}"]`)

  return { wrapper, switchOf }
}

describe('Settings › Notifications', () => {
  test('saves a preference the moment its switch is turned, keeping the other one, and shows it while saving', async () => {
    const saved: WorkspaceNotificationPreferences[] = []

    const { switchOf } = await mountPreferences({ canChange: true }, preferences => {
      saved.push(preferences)

      return new Promise(() => {})
    })

    expect(switchOf('Work ready for review').attributes('aria-checked')).toBe('true')

    await switchOf('Work ready for review').trigger('click')
    await flushPromises()

    expect(saved).toEqual([{ decisionsRequiringAttention: true, workReadyForReview: false }])
    expect(switchOf('Work ready for review').attributes('aria-checked')).toBe('false')
    expect(switchOf('Decisions that need you').attributes('disabled')).toBeDefined()
  })

  test('turns the switch back and says so when the save fails', async () => {
    const { wrapper, switchOf } = await mountPreferences({ canChange: true }, async () => {
      throw new Error('The API refused it')
    })

    await switchOf('Decisions that need you').trigger('click')
    await flushPromises()

    expect(switchOf('Decisions that need you').attributes('aria-checked')).toBe('true')
    expect(wrapper.get('[role="alert"]').text()).toContain('The API refused it')
  })

  test('shows a member the switches without letting them change them', async () => {
    const { switchOf } = await mountPreferences({
      canChange: false,
      disabledReason: 'Only admins can change notification policy.'
    })

    expect(switchOf('Decisions that need you').attributes('disabled')).toBeDefined()
    expect(switchOf('Work ready for review').attributes('title')).toBe('Only admins can change notification policy.')
  })
})
