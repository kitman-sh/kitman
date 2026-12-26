import { docsGroups, docsOrder } from '#shared/docs'
import { site } from '#shared/site'
import { sitePages } from '#site-build'

type Entry = { readonly title: string; readonly address: string; readonly description: string }

const list = (title: string, entries: readonly Entry[]) => [
  `## ${title}`,
  '',
  ...entries.map(entry => `- [${entry.title}](${site.url}${entry.address}): ${entry.description}`),
  ''
]

/** The site for agents: what there is, and where its Markdown is. https://llmstxt.org */
export default defineEventHandler(async event => {
  setHeader(event, 'Content-Type', 'text/plain; charset=utf-8')

  const guide = async (path: string) => ({ ...(await headOf(event, `/docs/${path}`)), address: twinPath(path) })
  const sidebar = docsOrder.map(page => page.path)
  const home = await headOf(event, '/')
  const others = (await guidesInOrder()).filter(path => !sidebar.includes(path))
  const pages = sitePages.filter(path => path !== '/' && path !== '/docs')
  const groups: string[] = []

  for (const group of docsGroups)
    groups.push(...list(group.title, await Promise.all(group.pages.map(page => guide(page.path)))))

  return [
    `# ${site.name}`,
    '',
    `> ${home.description}`,
    '',
    `Every guide is Markdown at its address with \`.md\` after it. All of them in one file: ${site.url}/llms-full.txt`,
    '',
    'With the CLI, search them with `kitman docs search "<words>"`, and read one with `kitman docs read <path>`.',
    '',
    ...groups,
    ...list('More Loops', await Promise.all(others.map(guide))),
    ...list('The site', await Promise.all(pages.map(async path => ({ ...(await headOf(event, path)), address: path }))))
  ].join('\n')
})
