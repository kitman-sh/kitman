import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { defineComponent, h } from 'vue'
import Inbox from './index.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => computed(() => 'ws-1'))

mockNuxtImport('useSignedInPersonId', () => () => computed(() => 'user-1'))

const rowAction = ref(false)

const InboxItems = defineComponent({
  name: 'InboxItems',
  setup() {
    const variant = useMainActionVariant(() => rowAction.value)

    return () => h('button', { 'data-name': 'row action', 'data-variant': variant.value })
  }
})

const filled = async () => {
  const wrapper = await mountSuspended(Inbox, { global: { stubs: { InboxItems } } })

  await flushPromises()

  const newRun = wrapper.findAll('button').find(button => button.text() === 'New run')

  return {
    newRun: newRun?.classes().includes('bg-primary'),
    rowAction: wrapper.find('button[data-name="row action"]').attributes('data-variant')
  }
}

describe('the Inbox’s filled action', () => {
  test('New run is filled while no row shows a filled action', async () => {
    rowAction.value = false

    expect(await filled()).toEqual({ newRun: true, rowAction: 'soft' })
  })

  test('a row’s filled action turns New run soft', async () => {
    rowAction.value = true

    expect(await filled()).toEqual({ newRun: false, rowAction: 'solid' })
  })
})
