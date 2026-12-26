import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { expect, test } from 'vitest'
import { onboardingView } from '~/utils/setup-steps'
import Flow from './Flow.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

const setup = {
  forgeConnected: false,
  firstRepoBinding: null,
  machine: { ready: false, harnesses: [], missing: [] },
  secondMember: false,
  taskRun: false,
  onboardingSeenAt: null,
  oneClickConnect: { github: false, gitlab: false }
}

test('a Kitman with no one-click forge shows the access token form at once', async () => {
  const wrapper = await mountSuspended(Flow, {
    props: { setup, view: onboardingView(setup, 'connect'), workspaceName: 'Acme', admin: true }
  })

  expect(wrapper.get('details').attributes()).toHaveProperty('open')
  expect(wrapper.find('#onboarding-forge-provider').exists()).toBe(true)
  expect(wrapper.find('#onboarding-forge-accessToken').exists()).toBe(true)
  expect(wrapper.findAll('button').map(button => button.text())).toContain('Connect')
})
