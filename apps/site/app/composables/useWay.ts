import { type Way, ways } from '#shared/docs'

const key = 'way'

/** Which way of using Kitman the guides show. The stylesheet hides the others, by the page's `data-way`. */
export function useWay() {
  const way = useState<Way>(key, () => 'web')

  const show = (next: Way) => {
    way.value = next
    document.documentElement.dataset.way = next
  }

  onMounted(() => {
    const kept = ways.find(({ id }) => id === localStorage.getItem(key))

    if (kept !== undefined) show(kept.id)
  })

  return {
    way: readonly(way),
    use: (next: Way) => {
      show(next)
      localStorage.setItem(key, next)
    }
  }
}

/** Runs before the first paint, so a page never shows one way and then another. */
export const wayScript = `try{document.documentElement.dataset.way=localStorage.getItem('${key}')||'web'}catch{}`
