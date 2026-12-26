import { docsGroupOf } from '#shared/docs'
import { site } from '#shared/site'

export type DocsHit = {
  readonly title: string
  /** The guide it is in, or the group of a whole guide. */
  readonly part: string
  readonly to: string
  readonly text: string
}

/** The same search as `kitman docs search`, loaded when someone first looks for something. */
const search = async (query: string, limit: number): Promise<readonly DocsHit[]> => {
  if (query.trim() === '') return []
  const { searchDocs } = await import('@kitman/mcp/docs')

  return searchDocs({ query, limit }).items.map(({ title, path, link, excerpt }) => {
    const page = path.split('#')[0] ?? path
    const [guide = title, heading] = title.split(' › ')

    return {
      title: heading ?? guide,
      part: heading === undefined ? (docsGroupOf(page)?.title ?? 'Docs') : guide,
      to: link.replace(site.url, ''),
      text: excerpt
    }
  })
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

  return {
    words,
    hits: readonly(hits),
    chosen,
    looking,
    lost: computed(() => looking.value && answered.value === words.value && hits.value.length === 0),
    move: (by: number) => {
      chosen.value = Math.max(0, Math.min(hits.value.length - 1, chosen.value + by))
    },
    go: async (hit = hits.value[chosen.value]) => {
      if (hit !== undefined) await navigateTo(hit.to, { external: !hit.to.startsWith('/') })
    }
  }
}
