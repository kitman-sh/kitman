import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import ConfirmAction from './ConfirmAction.vue'

const buttonByText = (wrapper: VueWrapper, text: string) =>
  wrapper.findAll('button').find(button => button.text() === text)

const mountAction = (props: { readonly disabled?: boolean } = {}) =>
  mountSuspended(ConfirmAction, {
    props: { label: 'Remove', confirmLabel: 'Remove test, so no Runner runs it as evidence', ...props },
    attachTo: document.body
  })

describe('ConfirmAction', () => {
  test('confirms only from the button that names the consequence, and Keep backs out', async () => {
    const wrapper = await mountAction()

    await buttonByText(wrapper, 'Remove')?.trigger('click')
    await buttonByText(wrapper, 'Keep')?.trigger('click')

    expect(wrapper.emitted('confirm')).toBeUndefined()
    expect(buttonByText(wrapper, 'Remove')).toBeDefined()

    await buttonByText(wrapper, 'Remove')?.trigger('click')
    await buttonByText(wrapper, 'Remove test, so no Runner runs it as evidence')?.trigger('click')

    expect(wrapper.emitted('confirm')).toHaveLength(1)

    wrapper.unmount()
  })

  test('moves focus to Keep when it asks, and back to the control when kept', async () => {
    const wrapper = await mountAction()

    await buttonByText(wrapper, 'Remove')?.trigger('click')
    await flushPromises()

    expect(document.activeElement).toBe(buttonByText(wrapper, 'Keep')?.element)

    await buttonByText(wrapper, 'Keep')?.trigger('click')
    await flushPromises()

    expect(document.activeElement).toBe(buttonByText(wrapper, 'Remove')?.element)

    await buttonByText(wrapper, 'Remove')?.trigger('click')
    await wrapper.get('[role="group"]').trigger('keydown', { key: 'Escape' })
    await flushPromises()

    expect(buttonByText(wrapper, 'Keep')).toBeUndefined()
    expect(document.activeElement).toBe(buttonByText(wrapper, 'Remove')?.element)

    wrapper.unmount()
  })

  test('returns focus to the control once the confirmed request stops loading', async () => {
    const loading = ref(false)

    // Callers start loading inside their confirm handler, before the prompt closes.
    const Caller = defineComponent(
      () => () =>
        h(ConfirmAction, {
          label: 'Remove',
          confirmLabel: 'Remove test, so no Runner runs it as evidence',
          loading: loading.value,
          onConfirm: () => (loading.value = true)
        })
    )

    const wrapper = await mountSuspended(Caller, { attachTo: document.body })

    await buttonByText(wrapper, 'Remove')?.trigger('click')
    await flushPromises()
    await buttonByText(wrapper, 'Remove test, so no Runner runs it as evidence')?.trigger('click')
    await flushPromises()

    const trigger = buttonByText(wrapper, 'Remove')?.element

    expect(trigger?.hasAttribute('disabled')).toBe(true)
    // A browser cannot focus a disabled button, so focus waits for loading to end.
    expect(document.activeElement).not.toBe(trigger)

    loading.value = false
    await flushPromises()

    expect(document.activeElement).toBe(buttonByText(wrapper, 'Remove')?.element)

    wrapper.unmount()
  })

  test('a disabled action cannot be confirmed from a prompt already open', async () => {
    const wrapper = await mountAction()

    await buttonByText(wrapper, 'Remove')?.trigger('click')
    await wrapper.setProps({ disabled: true })

    expect(buttonByText(wrapper, 'Remove test, so no Runner runs it as evidence')?.attributes('disabled')).toBeDefined()

    wrapper.unmount()
  })
})
