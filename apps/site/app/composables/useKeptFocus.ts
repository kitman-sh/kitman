import type { ShallowRef, WatchSource } from 'vue'

/**
 * A pressed button that gives way to its answer would take the focus with it, back to the top of the page. This moves
 * it to `area`, where the answer is. The area needs `tabindex="-1"`.
 */
export function useKeptFocus(area: Readonly<ShallowRef<HTMLElement | null>>, change: WatchSource<string | boolean>) {
  const holds = () => area.value?.contains(document.activeElement) === true

  watch(change, async () => {
    // Before the page changes: afterwards nobody can tell who had it.
    if (!holds()) return
    await nextTick()

    if (!holds()) area.value?.focus({ preventScroll: true })
  })
}
