import { describe, expect, test } from 'vitest'
import { effectScope, nextTick, ref, shallowRef } from 'vue'
import { useFocusOnShow } from './use-focus-on-show'

const focusable = () => {
  const element = { focused: 0, focus: () => void element.focused++ }

  return element
}

describe('useFocusOnShow', () => {
  test('focuses the element once it renders for a key already known, and again for each new key', async () => {
    const title = shallowRef<ReturnType<typeof focusable>>()
    const shown = ref<string | undefined>('review:correctness')
    const scope = effectScope()

    scope.run(() => useFocusOnShow(title, () => shown.value))
    await nextTick()

    const element = focusable()
    title.value = element
    await nextTick()

    expect(element.focused).toBe(1)

    shown.value = 'review:standards'
    await nextTick()

    expect(element.focused).toBe(2)

    shown.value = undefined
    await nextTick()

    expect(element.focused).toBe(2)
    scope.stop()
  })
})
