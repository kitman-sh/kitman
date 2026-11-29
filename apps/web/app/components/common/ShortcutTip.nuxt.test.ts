import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import { defineComponent, h } from 'vue'
import ShortcutTip from './ShortcutTip.vue'

const TooltipProps = defineComponent({
  props: { text: String, kbds: Array },
  setup:
    (props, { slots }) =>
    () =>
      h('div', { 'data-text': props.text, 'data-kbds': JSON.stringify(props.kbds) }, slots.default?.())
})

const mountTip = (keys?: string[]) =>
  mountSuspended(ShortcutTip, {
    props: { text: 'Comment', keys },
    slots: { default: () => h('button', 'Comment') },
    global: { stubs: { UTooltip: TooltipProps } }
  })

describe('ShortcutTip', () => {
  test('puts the keys in the tooltip, as UKbd names them, and none on the control', async () => {
    const wrapper = await mountTip(['meta', 'enter'])
    const tip = wrapper.get('[data-kbds]')

    expect(tip.attributes('data-text')).toBe('Comment')
    expect(JSON.parse(tip.attributes('data-kbds') ?? '')).toEqual(['meta', 'enter'])
    expect(wrapper.get('button').find('kbd').exists()).toBe(false)
  })

  test('shows a letter key as its capital', async () => {
    const wrapper = await mountTip(['h'])

    expect(JSON.parse(wrapper.get('[data-kbds]').attributes('data-kbds') ?? '')).toEqual(['H'])
  })

  test('shows its text alone when the control has no shortcut', async () => {
    const wrapper = await mountTip()

    expect(JSON.parse(wrapper.get('[data-kbds]').attributes('data-kbds') ?? '')).toEqual([])
  })
})
