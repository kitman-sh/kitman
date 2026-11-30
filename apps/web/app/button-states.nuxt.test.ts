import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import { UButton, USwitch } from '#components'

const buttonClasses = async (props: {
  readonly color?: 'primary' | 'success' | 'error' | 'neutral'
  readonly variant?: 'solid' | 'soft' | 'subtle' | 'outline' | 'ghost' | 'link'
  readonly disabled?: boolean
  readonly loading?: boolean
}) => {
  const wrapper = await mountSuspended(UButton, { props: { label: 'Set', ...props } })

  return wrapper.get('button').classes()
}

describe('disabled buttons', () => {
  test('a disabled filled button turns neutral instead of a faded colour', async () => {
    for (const color of ['primary', 'success', 'error'] as const) {
      const classes = await buttonClasses({ color, disabled: true })

      expect(classes).toContain('disabled:bg-muted')
      expect(classes).toContain('disabled:text-dimmed')
      expect(classes).not.toContain(`disabled:bg-${color}`)
    }
  })

  test('a disabled soft or outlined button turns neutral instead of a pale tint', async () => {
    for (const variant of ['soft', 'subtle', 'outline'] as const) {
      const classes = await buttonClasses({ variant, disabled: true })

      expect(classes).toContain('disabled:bg-muted')
      expect(classes).toContain('disabled:text-dimmed')
      expect(classes).not.toContain('disabled:bg-primary/10')
    }
  })

  test('a disabled ghost or link button turns neutral instead of a faded colour', async () => {
    for (const variant of ['ghost', 'link'] as const) {
      for (const color of ['error', 'neutral'] as const) {
        const classes = await buttonClasses({ color, variant, disabled: true })

        expect(classes).toContain('disabled:text-dimmed')
        expect(classes).not.toContain('disabled:bg-muted')
      }
    }
  })

  test('a filled button that is loading keeps its colour', async () => {
    const classes = await buttonClasses({ loading: true })

    expect(classes).toContain('disabled:bg-primary')
    expect(classes).not.toContain('disabled:bg-muted')
  })
})

describe('disabled switches', () => {
  const switchClasses = async (props: { readonly disabled?: boolean; readonly loading?: boolean }) => {
    const wrapper = await mountSuspended(USwitch, { props: { modelValue: true, ...props } })

    return { root: wrapper.get('[data-slot="root"]').classes(), base: wrapper.get('button').classes() }
  }

  test('a disabled switch that is on turns neutral instead of a faded colour', async () => {
    const { root, base } = await switchClasses({ disabled: true })

    expect(base).toContain('data-[state=checked]:bg-accented')
    expect(base).not.toContain('data-[state=checked]:bg-primary')
    expect(root).not.toContain('opacity-75')
  })

  test('a switch that is loading keeps its colour', async () => {
    const { base } = await switchClasses({ loading: true })

    expect(base).toContain('data-[state=checked]:bg-primary')
  })
})
