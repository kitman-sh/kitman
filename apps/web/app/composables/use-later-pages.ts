import { useAtom, type Atom } from '@effect/atom-vue'
import { computed, ref, watch } from 'vue'
import type { ReadView } from '~/utils/kitman-atoms'

/** A list's Load more: its atom reads one more page, with the pages it has, again together. */
export function useLaterPages(
  pagesAtom: () => Atom.Writable<number>,
  view: () => ReadView<{ readonly nextCursor?: string }>
) {
  const [pages, setPages] = useAtom(pagesAtom)
  const loading = ref(false)

  // An optimistic list never shows itself waiting, so loading ends with its next value.
  watch(view, () => (loading.value = false))

  const nextCursor = computed(() => {
    const current = view()

    return current.state === 'ready' ? current.value.nextCursor : undefined
  })

  const loadMore = () => {
    if (loading.value || nextCursor.value === undefined) return

    loading.value = true
    setPages(pages.value + 1)
  }

  return { nextCursor, loading, loadMore }
}
