import { mountSuspended } from '@nuxt/test-utils/runtime'
import { expect, test } from 'vitest'
import { TrickScene } from '#components'
import RunKitman from './RunKitman.vue'

test('holds the ball while the Run needs you', async () => {
  const wrapper = await mountSuspended(RunKitman, { props: { state: 'needs_you', loopId: 'review' } })

  expect(wrapper.find('.kitman-run-dog .dog-ball').exists()).toBe(true)
  expect(wrapper.find('.kitman-run-trick').exists()).toBe(false)
})

test('does the Loop’s trick while the Run works, and wags for a Loop without one', async () => {
  const wrapper = await mountSuspended(RunKitman, { props: { state: 'running', loopId: 'review' } })

  expect(wrapper.findComponent(TrickScene).props('loop')).toBe('Review')

  await wrapper.setProps({ loopId: 'my-loop' })

  expect(wrapper.findComponent(TrickScene).exists()).toBe(false)
  expect(wrapper.find('.kitman-run-trick .wag').exists()).toBe(true)
})

test('stays away from a Run that is over', async () => {
  const wrapper = await mountSuspended(RunKitman, { props: { state: 'failed', loopId: 'review' } })

  expect(wrapper.find('svg').exists()).toBe(false)
})
