import { mountSuspended } from '@nuxt/test-utils/runtime'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import SidebarLink from './SidebarLink.vue'

const TooltipProps = defineComponent({
  props: { text: String, disabled: Boolean },
  setup:
    (props, { slots }) =>
    () =>
      h('div', { 'data-tooltip': props.disabled ? undefined : props.text }, slots.default?.())
})

function labelWidths(scrollWidth: number, clientWidth: number) {
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(scrollWidth)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(clientWidth)
}

async function mounted(props: { label: string; summary?: string; collapsed: boolean }) {
  const wrapper = await mountSuspended(SidebarLink, {
    props: { to: '/work/teams/KIT', ...props },
    global: { stubs: { UTooltip: TooltipProps } }
  })

  await wrapper.get('a').trigger('pointerenter')

  return wrapper
}

async function tooltipOf(props: { label: string; summary?: string; collapsed: boolean }) {
  return (await mounted(props)).get('div').attributes('data-tooltip')
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('SidebarLink', () => {
  test('shows its whole label as a tooltip when the label is cut short', async () => {
    labelWidths(240, 120)

    expect(await tooltipOf({ label: 'A Team with a very long name', collapsed: false })).toBe(
      'A Team with a very long name'
    )
  })

  test('has no tooltip when its label fits', async () => {
    labelWidths(80, 120)

    expect(await tooltipOf({ label: 'Kitman', collapsed: false })).toBeUndefined()
  })

  test('shows its label as a tooltip when the sidebar shows icons alone', async () => {
    labelWidths(80, 120)

    expect(await tooltipOf({ label: 'Kitman', collapsed: true })).toBe('Kitman')
  })

  test('shows its summary, not only its label, as its tooltip and accessible name when it has one', async () => {
    labelWidths(80, 120)

    const props = {
      label: '1 needs attention',
      summary: '1 needs attention: 1 online (1 with a problem)',
      collapsed: true
    }

    expect(await tooltipOf(props)).toBe(props.summary)
    expect((await mounted(props)).get('a').attributes('aria-label')).toBe(props.summary)
  })
})
