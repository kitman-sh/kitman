import { watch, type Ref } from 'vue'

/** Focuses `target` for each shown key, including one known before `target` renders. */
export const useFocusOnShow = (target: Ref<{ focus(): void } | null | undefined>, shown: () => string | undefined) =>
  watch(
    [target, shown],
    ([element, key]) => {
      if (key !== undefined) element?.focus()
    },
    { flush: 'post' }
  )
