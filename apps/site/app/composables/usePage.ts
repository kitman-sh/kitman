import { site } from '#shared/site'

/** What search engines, link previews and agents read about a page. */
export function usePage(page: {
  readonly title: string
  readonly description: string
  /** The page as Markdown, for agents. */
  readonly markdown?: string
}) {
  const { path } = useRoute()
  const address = `${site.url}${path === '/' ? '/' : path.replace(/\/$/u, '')}`
  const image = `${site.url}/og${path === '/' ? '/home' : path.replace(/\/$/u, '')}.png`

  useSeoMeta({
    title: page.title,
    description: page.description,
    ogTitle: page.title,
    ogDescription: page.description,
    ogType: 'website',
    ogUrl: address,
    ogSiteName: site.name,
    ogImage: { url: image, width: 1200, height: 630, alt: page.title },
    twitterCard: 'summary_large_image'
  })

  useHead({
    link: [
      { rel: 'canonical', href: address },
      ...(page.markdown === undefined
        ? []
        : [{ rel: 'alternate', type: 'text/markdown', href: page.markdown } as const])
    ]
  })
}
