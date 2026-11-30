import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import { UButton } from '#components'

const buttonClasses = async (props: {
  readonly color?: 'primary' | 'success' | 'error'
  readonly variant?: 'solid' | 'soft' | 'subtle' | 'outline'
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

  test('a filled button that is loading keeps its colour', async () => {
    const classes = await buttonClasses({ loading: true })

    expect(classes).toContain('disabled:bg-primary')
    expect(classes).not.toContain('disabled:bg-muted')
  })
})
