import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import Keycaps from './Keycaps.vue'

const mountKeys = (keys: string[]) => mountSuspended(Keycaps, { props: { keys } })

describe('Keycaps', () => {
  test('shows Command as ⌘ only on a macOS page and as Ctrl everywhere else', async () => {
    const wrapper = await mountKeys(['meta'])
    const [mac, other] = wrapper.get('kbd').findAll('span')

    expect(mac?.text()).toBe('⌘')
    expect(mac?.classes()).toEqual(expect.arrayContaining(['hidden', 'in-[.ui-macos]:inline']))
    expect(other?.text()).toBe('Ctrl')
    expect(other?.classes()).toContain('in-[.ui-macos]:hidden')
  })

  test('writes Enter as ↵, Escape as Esc and a letter as its capital', async () => {
    const wrapper = await mountKeys(['enter', 'escape', 'h'])

    expect(wrapper.findAll('kbd').map(kbd => kbd.text())).toEqual(['↵', 'Esc', 'H'])
  })
})
