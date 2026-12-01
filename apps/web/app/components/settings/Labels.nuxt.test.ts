import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { heldWritesApi } from '~~/test/held-writes-api'
import Labels from './Labels.vue'

const mountLabels = async (items: readonly { id: string; name: string; color: string }[]) => {
  const security = { id: 'label-1', name: 'Security', color: '#ff0000' }

  const api = heldWritesApi(
    [['/labels', { items }]],
    [
      ['/labels', security],
      ['/labels/label-1', security]
    ]
  )

  const wrapper = await mountSuspended(Labels, { props: { workspaceId: 'ws-1' }, global: api.global })

  await flushPromises()

  return { ...api, wrapper }
}

const newLabelButton = (wrapper: Awaited<ReturnType<typeof mountLabels>>['wrapper']) => {
  const button = wrapper.findAll('button').find(candidate => candidate.text() === 'New label')

  if (button === undefined) throw new Error('No "New label" button')

  return button
}

describe('Settings › Labels', () => {
  test('New label makes a Label from the typed name, even when there are none yet', async () => {
    const { wrapper, writes } = await mountLabels([])

    expect(newLabelButton(wrapper).attributes('disabled')).toBeDefined()

    await wrapper.get('input[aria-label="New label name"]').setValue(' Security ')
    await wrapper.get('form[aria-label="New label"]').trigger('submit')
    await flushPromises()

    expect(writes).toEqual(['POST /v1/workspaces/ws-1/labels'])

    wrapper.unmount()
  })

  test('New label is refused for a name a Label already has', async () => {
    const { wrapper } = await mountLabels([{ id: 'label-1', name: 'Security', color: '#ff0000' }])

    await wrapper.get('input[aria-label="New label name"]').setValue('security')

    expect(newLabelButton(wrapper).attributes('disabled')).toBeDefined()

    wrapper.unmount()
  })

  test('a rename says Saving… until the API answers, then Saved', async () => {
    const { wrapper, writes, answerWrites } = await mountLabels([{ id: 'label-1', name: 'Security', color: '#ff0000' }])

    const status = () => wrapper.get('[role="status"][aria-label="Security save status"]').text()

    const name = wrapper.get('input[aria-label="Name of Security"]')

    await name.setValue('Safety')
    await flushPromises()

    expect(writes).toEqual(['PATCH /v1/workspaces/ws-1/labels/label-1'])
    expect(status()).toBe('Saving…')

    await answerWrites()

    expect(status()).toBe('Saved')

    wrapper.unmount()
  })
})
