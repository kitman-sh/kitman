import type { AgentFeedbackBugs, WorkspaceAgentFeedback } from '@kitman/core'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import AgentFeedbackSwitch from './AgentFeedbackSwitch.vue'

enableAutoUnmount(afterEach)

const unsetCloud: WorkspaceAgentFeedback = { hosting: 'cloud', stored: null, agentFeedbackBugs: 'on' }

const mountSwitch = async (
  props: { setting: WorkspaceAgentFeedback; canChange: boolean },
  save: (value: AgentFeedbackBugs) => Promise<void> = async () => {}
) => {
  const wrapper = await mountSuspended(AgentFeedbackSwitch, { props: { ...props, save } })

  return { wrapper, toggle: () => wrapper.get('button[role="switch"][aria-label="Agents send Kitman Feedback bugs"]') }
}

describe('Settings › Kitman Feedback', () => {
  test('states the default and exactly what an agent bug carries', async () => {
    const cloud = await mountSwitch({ setting: unsetCloud, canChange: true })

    expect(cloud.wrapper.text()).toContain("On by default, because this Workspace runs on Kitman's cloud.")
    expect(cloud.wrapper.text()).toContain(
      "Kitman's version, the error class, the Step and Harness kinds, and the Run ids"
    )
    expect(cloud.toggle().attributes('aria-checked')).toBe('true')

    const selfHosted = await mountSwitch({
      setting: { hosting: 'self_hosted', stored: null, agentFeedbackBugs: 'off' },
      canChange: true
    })

    expect(selfHosted.wrapper.text()).toContain('Off by default, because this Workspace runs on a self-hosted Kitman.')
    expect(selfHosted.toggle().attributes('aria-checked')).toBe('false')
  })

  test('an owner or admin turns it off', async () => {
    const saved: AgentFeedbackBugs[] = []

    const { toggle } = await mountSwitch(
      { setting: unsetCloud, canChange: true },
      async value => void saved.push(value)
    )

    await toggle().trigger('click')
    await flushPromises()

    expect(saved).toEqual(['off'])
  })

  test('a member or an agent cannot change it', async () => {
    const saved: AgentFeedbackBugs[] = []

    const { toggle } = await mountSwitch(
      { setting: unsetCloud, canChange: false },
      async value => void saved.push(value)
    )

    expect(toggle().attributes('disabled')).toBeDefined()
    expect(toggle().attributes('title')).toBe('Only an owner or admin can change this.')

    await toggle().trigger('click')
    await flushPromises()

    expect(saved).toEqual([])
  })
})
