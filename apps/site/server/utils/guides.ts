import { plainGuide } from '@kitman/core/plain-guide'
import { docsOrder } from '#shared/docs'
import { site } from '#shared/site'

/** The address of a guide's Markdown. */
export const twinPath = (path: string) => `/docs${path === '' ? '' : `/${path}`}.md`

/** A guide as plain Markdown, for agents: its links are whole, and lead to the other guides' Markdown. */
export const markdownTwin = (markdown: string) =>
  plainGuide(markdown.replace(/^---\n[\s\S]*?\n---\n+/u, ''))
    .replaceAll(/\]\(\/docs((?:\/[^)#\s]+)?)(#[^)\s]*)?\)/gu, `](${site.url}/docs$1.md$2)`)
    .replaceAll('](/', `](${site.url}/`)

/** Every guide but the docs' front page, in reading order: the sidebar's, then the others. */
export const guidesInOrder = async () => {
  const order = docsOrder.map(page => page.path)
  const others = (await docsPaths()).filter(path => path !== '' && !order.includes(path))

  return [...order, ...others]
}
