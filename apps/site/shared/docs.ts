import type { MarkdownDocument } from 'comark'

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

export type DocsGroup = {
  readonly title: string
  readonly color: 'butter' | 'mint' | 'blush' | 'ink' | 'grey'
  readonly pages: readonly { readonly path: string; readonly text: string }[]
}

/** The sidebar, in reading order. Every guide in apps/web/content/docs is in it; `docs.test.ts` checks. */
export const docsGroups: readonly DocsGroup[] = [
  {
    title: 'Start',
    color: 'butter',
    pages: [
      { path: 'start/what-is-kitman', text: 'What is Kitman?' },
      { path: 'start/first-fetch', text: 'Your first fetch' },
      { path: 'start/connect', text: 'Connect your code' },
      { path: 'start/machine', text: 'Set up your machine' }
    ]
  },
  {
    title: 'Use it',
    color: 'mint',
    pages: [
      { path: 'use/tasks', text: 'Tasks' },
      { path: 'use/inbox', text: 'Inbox' },
      { path: 'use/review', text: 'Review queue' },
      { path: 'use/missions', text: 'Missions' },
      { path: 'use/releases', text: 'Releases' }
    ]
  },
  {
    title: 'Tricks',
    color: 'mint',
    pages: [
      { path: 'loops/build', text: 'Build' },
      { path: 'loops/plan', text: 'Plan' },
      { path: 'loops/research', text: 'Research' },
      { path: 'loops/firewatch', text: 'Firewatch' },
      { path: 'loops', text: 'All 23 Loops' }
    ]
  },
  {
    title: 'Teach it',
    color: 'blush',
    pages: [
      { path: 'teach/first-loop', text: 'Your first Loop' },
      { path: 'teach/agents', text: 'Agents' },
      { path: 'teach/publish', text: 'Publish a Kit' }
    ]
  },
  {
    title: 'Run it',
    color: 'ink',
    pages: [
      { path: 'run/runners', text: 'Runners' },
      { path: 'run/sandbox', text: 'Sandbox' },
      { path: 'run/self-hosting', text: 'Self-hosting' }
    ]
  },
  {
    title: 'Look it up',
    color: 'grey',
    pages: [
      { path: 'cli', text: 'CLI' },
      { path: 'reference/mcp', text: 'MCP' },
      { path: 'reference/sdk', text: 'SDK' },
      { path: 'reference/config', text: 'kitman.config.ts' }
    ]
  },
  {
    title: 'Every detail',
    color: 'grey',
    pages: [
      { path: 'task-composition', text: 'Tasks' },
      { path: 'scope-tasks', text: 'Scope a Task' },
      { path: 'handing-work-to-agents', text: 'Handing work to agents' },
      { path: 'triage', text: 'Triage' },
      { path: 'inbox', text: 'Inbox and review' },
      { path: 'missions-and-views', text: 'Missions and views' },
      { path: 'release-flows', text: 'Release flows' },
      { path: 'loop-operations', text: 'Loops' },
      { path: 'kits', text: 'Kits' },
      { path: 'runner-operations', text: 'Runners' }
    ]
  }
]

/** Every page of the sidebar in reading order, for Back and Next. */
export const docsOrder = docsGroups.flatMap(group => group.pages)

/** The group a page belongs to. A Loop's own page belongs with the tricks. */
export const docsGroupOf = (path: string) =>
  docsGroups.find(group => group.pages.some(page => page.path === path)) ??
  docsGroups.find(group => path.startsWith(`${group.pages.at(-1)?.path}/`))

/** The ways to use Kitman a guide can show side by side. */
export const ways = [
  { id: 'web', text: 'Web' },
  { id: 'terminal', text: 'Terminal' },
  { id: 'agent', text: 'Agent' }
] as const

export type Way = (typeof ways)[number]['id']
