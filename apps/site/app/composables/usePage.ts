import { docsOrder } from '#shared/docs'
import { site } from '#shared/site'

type Page = {
  readonly title: string
  readonly description: string
  /** The page as Markdown, for agents. */
  readonly markdown?: string
}

const maker = { '@type': 'Organization', name: site.name, url: site.url }

/** What the page is, for search engines: https://schema.org. Only what is true today. */
const structuredData = (path: string, page: Page, image: string): readonly object[] => {
  if (path === '/')
    return [
      { '@type': 'WebSite', name: site.name, url: site.url },
      {
        '@type': 'SoftwareApplication',
        name: site.name,
        url: site.url,
        description: page.description,
        image,
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Linux, macOS',
        license: `${site.repo}/blob/master/LICENSE.md`,
        sameAs: site.repo,
        publisher: maker
      }
    ]

  if (!path.startsWith('/docs/')) return []
  const guide = path.replace('/docs/', '')
  const title = page.title.replace(/ · Kitman$/u, '')

  const trail = [
    { name: 'Docs', path: '/docs' },
    ...docsOrder.flatMap(above =>
      guide.startsWith(`${above.path}/`) ? [{ name: above.text, path: `/docs/${above.path}` }] : []
    ),
    { name: title, path }
  ]

  return [
    {
      '@type': 'TechArticle',
      headline: title,
      description: page.description,
      url: `${site.url}${path}`,
      image,
      inLanguage: 'en',
      publisher: maker
    },
    {
      '@type': 'BreadcrumbList',
      itemListElement: trail.map((step, index) => ({
        '@type': 'ListItem',
        position: index + 1,
        name: step.name,
        item: `${site.url}${step.path}`
      }))
    }
  ]
}

/** What search engines, link previews and agents read about a page. */
export function usePage(page: Page) {
  const path = useRoute().path.replace(/(?<=.)\/$/u, '')
  const address = `${site.url}${path}`
  const image = `/og${path === '/' ? '/home' : path}.png`
  const data = structuredData(path, page, `${site.url}${image}`)

  // Nothing on the page links to these, so the build would not find them.
  prerenderRoutes([image, ...(page.markdown === undefined ? [] : [page.markdown])])

  useSeoMeta({
    title: page.title,
    description: page.description,
    ogTitle: page.title,
    ogDescription: page.description,
    ogType: path.startsWith('/docs/') ? 'article' : 'website',
    ogUrl: address,
    ogSiteName: site.name,
    ogImage: { url: `${site.url}${image}`, width: 1200, height: 630, alt: page.title },
    twitterCard: 'summary_large_image'
  })

  useHead({
    link: [
      { rel: 'canonical', href: address },
      ...(page.markdown === undefined
        ? []
        : [{ rel: 'alternate', type: 'text/markdown', href: page.markdown } as const])
    ],
    script:
      data.length === 0
        ? []
        : [
            {
              key: 'structured-data',
              type: 'application/ld+json',
              innerHTML: JSON.stringify({ '@context': 'https://schema.org', '@graph': data }).replaceAll('<', '\\u003c')
            }
          ]
  })
}
