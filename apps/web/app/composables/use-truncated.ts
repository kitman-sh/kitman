import type { Ref } from 'vue'

/** Whether an element's single-line text is cut short by its width; call `measure` before showing what depends on it. */
export function useTruncated(element: Readonly<Ref<HTMLElement | null>>, text: () => string) {
  const truncated = ref(false)

  function measure() {
    const target = element.value

    truncated.value = target !== null && target.scrollWidth > target.clientWidth
  }

  useResizeObserver(element, measure)

  onMounted(measure)

  watch(text, () => nextTick(measure))

  return { truncated, measure }
}
