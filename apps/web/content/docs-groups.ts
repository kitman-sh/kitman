export type DocsGroup = {
  readonly title: string
  readonly pages: readonly { readonly path: string; readonly text: string }[]
}

/** The guides in reading order, for kitman.sh/docs and for Docs in the app. `docs.test.ts` checks every one is in it. */
export const docsGroups: readonly DocsGroup[] = [
  {
    title: 'Start',
    pages: [
      { path: 'start/what-is-kitman', text: 'What is Kitman?' },
      { path: 'start/first-fetch', text: 'Your first fetch' },
      { path: 'start/connect', text: 'Connect your code' },
      { path: 'start/machine', text: 'Set up your machine' }
    ]
  },
  {
    title: 'Use it',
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
    pages: [
      { path: 'loops/build', text: 'Build' },
      { path: 'loops/plan', text: 'Plan' },
      { path: 'loops/research', text: 'Research' },
      { path: 'loops/firewatch', text: 'Firewatch' },
      { path: 'loops', text: 'All Loops' }
    ]
  },
  {
    title: 'Teach it',
    pages: [
      { path: 'teach/first-loop', text: 'Your first Loop' },
      { path: 'teach/agents', text: 'Agents' },
      { path: 'teach/publish', text: 'Publish a Kit' }
    ]
  },
  {
    title: 'Choose and measure models',
    pages: [
      { path: 'choose-and-measure-models/override', text: 'Override' },
      { path: 'choose-and-measure-models/route', text: 'Route' },
      { path: 'choose-and-measure-models/dynamic-tags', text: 'Dynamic tags' },
      { path: 'choose-and-measure-models/see', text: 'See' },
      { path: 'choose-and-measure-models/compare', text: 'Compare' },
      { path: 'choose-and-measure-models/roll-out', text: 'Roll out' }
    ]
  },
  {
    title: 'Run it',
    pages: [
      { path: 'run/runners', text: 'Runners' },
      { path: 'run/kubernetes', text: 'Kubernetes' },
      { path: 'run/sandbox', text: 'Sandbox' },
      { path: 'run/self-hosting', text: 'Self-hosting' }
    ]
  },
  {
    title: 'Look it up',
    pages: [
      { path: 'cli', text: 'CLI' },
      { path: 'reference/mcp', text: 'MCP' },
      { path: 'reference/sdk', text: 'SDK' },
      { path: 'reference/config', text: 'kitman.config.ts' }
    ]
  },
  {
    title: 'Every detail',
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
      { path: 'runner-operations', text: 'Runners' },
      { path: 'finding-related-work', text: 'Finding related work' }
    ]
  }
]
