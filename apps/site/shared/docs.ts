import type { MarkdownDocument } from 'comark'
import { docsGroups as groups } from '../../web/content/docs-groups'

/** A docs page, parsed. */
export type DocsPage = {
  readonly path: string
  readonly title: string
  readonly description: string
  /** Kitman's word for the Loop the page is about, such as Fetch for Build. */
  readonly trick: string | undefined
  /** Its second-level headings are steps, so they are numbered. */
  readonly steps: boolean
  /** Its file in the repository. */
  readonly file: string
  readonly headings: readonly { readonly id: string; readonly text: string }[]
  readonly body: MarkdownDocument['nodes']
}

type GroupColor = 'butter' | 'mint' | 'blush' | 'ink' | 'grey'

const colors = new Map<string, GroupColor>([
  ['Start', 'butter'],
  ['Use it', 'mint'],
  ['Tricks', 'mint'],
  ['Teach it', 'blush'],
  ['Run it', 'ink']
])

/** The sidebar, in reading order, each group with the colour of its pages' heads. */
export const docsGroups = groups.map(group => ({ ...group, color: colors.get(group.title) ?? 'grey' }))

export type DocsGroup = (typeof docsGroups)[number]

/** Every page of the sidebar in reading order, for Back and Next. */
export const docsOrder = docsGroups.flatMap(group => group.pages)

/** The group a page belongs to. A Loop's own page belongs with the tricks. */
export const docsGroupOf = (path: string) =>
  docsGroups.find(group => group.pages.some(page => page.path === path)) ??
  docsGroups.find(group => path.startsWith(`${group.pages.at(-1)?.path}/`))

/** Where something the docs search found is. The list of guides is nowhere of its own: every docs page has it beside the text. */
export const docsAddress = ({ path, link }: { readonly path: string; readonly link: string }) => {
  if (path.split('#')[0] === 'index') return undefined

  // The SDK's types are in the repository; the guides are here.
  return path.startsWith('sdk/') ? link : `/docs/${path}`
}

/** The ways to use Kitman a guide can show side by side. */
export const ways = [
  { id: 'web', text: 'Web' },
  { id: 'terminal', text: 'Terminal' },
  { id: 'agent', text: 'Agent' }
] as const

export type Way = (typeof ways)[number]['id']
