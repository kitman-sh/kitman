import { docsAddress, docsGroupOf } from '#shared/docs'

export type DocsHit = {
  readonly title: string
  /** The guide it is in, or the group of a whole guide. */
  readonly part: string
  readonly to: string
  readonly text: string
}

/** A hit in the SDK's type declarations, off the site. Someone reading the docs wants a guide before one of those. */
const leaves = ({ to }: DocsHit) => !to.startsWith('/')

/** The same search as `kitman docs search`, loaded when someone first looks for something. */
const search = async (query: string, limit: number): Promise<readonly DocsHit[]> => {
  if (query.trim() === '') return []
  const { searchDocs } = await import('@kitman/mcp/docs')

  return searchDocs({ query, limit: Infinity })
    .items.flatMap(({ title, path, link, excerpt }) => {
      const to = docsAddress({ path, link })

      if (to === undefined) return []
      const [guide = title, heading] = title.split(' › ')
      const part = heading === undefined ? (docsGroupOf(path)?.title ?? 'Docs') : guide

      return [{ title: heading ?? guide, part, to, text: excerpt }]
    })
    .toSorted((left, right) => Number(leaves(left)) - Number(leaves(right)))
    .slice(0, limit)
}

/** What someone types and what it finds, with one hit chosen by the arrow keys. */
export function useDocsSearch(limit: number) {
  const words = ref('')
  const hits = ref<readonly DocsHit[]>([])
  const chosen = ref(0)
  /** What the hits are for, so "nothing found" waits until the search is done. */
  const answered = ref('')

  watch(words, async query => {
    const found = await search(query, limit)

    // A slower, older search never replaces a newer one.
    if (query !== words.value) return
    hits.value = found
    chosen.value = 0
    answered.value = query
  })

  const looking = computed(() => words.value.trim() !== '')
  const list = useId()
  const shows = computed(() => looking.value && hits.value.length > 0)

  return {
    words,
    hits: readonly(hits),
    chosen,
    looking,
    /** The id of the list, and with a hit's place after it, of the hit. */
    list,
    /** For the text field: the hits are its list, so a screen reader says which one the arrow keys chose. */
    box: computed(
      () =>
        ({
          type: 'text',
          role: 'combobox',
          enterkeyhint: 'search',
          autocomplete: 'off',
          'aria-autocomplete': 'list',
          'aria-controls': list,
          'aria-expanded': shows.value,
          'aria-activedescendant': shows.value ? `${list}-${chosen.value}` : undefined
        }) as const
    ),
    lost: computed(() => looking.value && answered.value === words.value && hits.value.length === 0),
    move: async (by: number) => {
      chosen.value = Math.max(0, Math.min(hits.value.length - 1, chosen.value + by))
      await nextTick()
      document.getElementById(`${list}-${chosen.value}`)?.scrollIntoView({ block: 'nearest' })
    },
    /** Opens the hit, or else the chosen one. False when there is none. */
    go: async (hit = hits.value[chosen.value]) => {
      if (hit === undefined) return false
      await navigateTo(hit.to, { external: leaves(hit) })

      return true
    }
  }
}
