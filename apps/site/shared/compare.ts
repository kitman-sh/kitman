/** The day every source here was read. */
export const checkedOn = '26 December 2026'

/** What someone else's product does, and where they say so. */
export interface Claim {
  readonly text: string
  readonly source: string
  /** What the source is called in a link. */
  readonly from: string
}

/** What Kitman does, and the guide or page that says how. */
export interface Ours {
  readonly text: string
  readonly to: string
}

export interface Row {
  readonly topic: string
  readonly kitman: Ours
  readonly other: readonly Claim[]
}

const conductor = 'https://www.conductor.build'

const conductorFaq = { source: `${conductor}/docs/faq`, from: 'FAQ' } as const

const cloudFaq = { source: `${conductor}/docs/cloud/faq`, from: 'Cloud FAQ' } as const

const cloud = { source: `${conductor}/docs/cloud`, from: 'Cloud docs' } as const

export const conductorRows: readonly Row[] = [
  {
    topic: 'You',
    kitman: { text: 'Throw a Task. Get a pull request back.', to: '/docs/start/first-fetch' },
    other: [
      {
        text: 'Run many agents side by side, and steer each one.',
        source: `${conductor}/docs/concepts/parallel-agents`,
        from: 'Parallel agents'
      }
    ]
  },
  {
    topic: 'Where agents work',
    kitman: { text: 'On your own machines. Linux or macOS.', to: '/docs/run/runners' },
    other: [{ text: 'On your Mac, or in its cloud.', ...cloud }]
  },
  {
    topic: 'Laptop closed',
    kitman: { text: 'Work waits for it. Or pair a machine that stays on.', to: '/docs/runner-operations' },
    other: [{ text: 'Cloud agents keep going. Local ones stop.', ...cloud }]
  },
  {
    topic: 'Sandbox',
    kitman: { text: 'On by default, on your machine.', to: '/docs/run/sandbox' },
    other: [
      { text: 'In the cloud, yes.', source: `${conductor}/docs/cloud/cloud-computer`, from: 'Cloud computer' },
      { text: 'On your Mac, no.', ...conductorFaq }
    ]
  },
  {
    topic: 'Agents',
    kitman: {
      text: 'Claude Code and Pi. Codex and Antigravity too, but not in the default sandbox yet.',
      to: '/docs/start/machine'
    },
    other: [
      {
        text: 'Claude Code, Codex, Cursor, OpenCode, Muse Code and Antigravity.',
        source: conductor,
        from: 'Home page'
      }
    ]
  },
  {
    topic: 'Before you read it',
    kitman: { text: 'Your checks run, and other agents review it.', to: '/docs/use/review' },
    other: [
      {
        text: 'Checks, comments and todos, next to the diff. Ask, and an agent reviews it, fixes the pipeline and merges.',
        source: `${conductor}/docs/guides/review-and-merge`,
        from: 'Review and merge'
      }
    ]
  },
  {
    topic: 'Without you',
    kitman: { text: 'Loops start on a schedule, or from an event.', to: '/docs/loops' },
    other: [
      {
        text: 'Routines start on a schedule, from GitHub or from a webhook.',
        source: `${conductor}/docs/api`,
        from: 'API docs'
      },
      {
        text: 'In the cloud only.',
        source: `${conductor}/changelog/0.85.0-sections-routines-and-a-new-model-picker`,
        from: 'Changelog 0.85.0'
      }
    ]
  },
  {
    topic: 'Code host',
    kitman: { text: 'GitHub and GitLab. Your own server too.', to: '/docs/start/connect' },
    other: [{ text: 'GitHub in the cloud. Others on your Mac.', ...cloudFaq }]
  },
  {
    topic: 'Price',
    kitman: { text: 'Free on your own server. Hosted by us: coming soon.', to: '/pricing' },
    other: [
      { text: 'The app is free.', ...conductorFaq },
      { text: 'The cloud needs a Pro, Teams or Enterprise plan.', ...cloudFaq }
    ]
  },
  {
    topic: 'Host it yourself',
    kitman: { text: 'Yes. The source is on GitHub.', to: '/docs/run/self-hosting' },
    other: [{ text: 'Not yet. They’re building it.', ...cloudFaq }]
  }
]

export const pickConductor: readonly Claim[] = [
  { text: 'You like to steer many agents yourself, from a Mac.', source: `${conductor}/docs`, from: 'Docs' },
  { text: 'You want agents that keep going with your laptop closed, and no machine to look after.', ...cloud },
  { text: 'You use Cursor or Muse Code.', source: conductor, from: 'Home page' },
  {
    text: 'You want several people in one chat with an agent.',
    source: `${conductor}/docs/cloud/collaboration`,
    from: 'Multiplayer'
  },
  {
    text: 'You want to reach your Mac from an iPhone app.',
    source: `${conductor}/docs/reference/remote-control`,
    from: 'Remote control'
  }
]

export const pickKitman: readonly Ours[] = [
  { text: 'You’d rather throw a Task than follow a chat.', to: '/docs/use/tasks' },
  { text: 'You want to be asked only when the call is yours.', to: '/docs/use/inbox' },
  { text: 'You want a sandbox on your own machine.', to: '/docs/run/sandbox' },
  { text: 'You work on Linux, or on GitLab.', to: '/docs/start/connect' },
  { text: 'You want to host all of it yourself.', to: '/docs/run/self-hosting' }
]

const vibe = 'https://vibekanban.com'

const vibeRepo = 'https://github.com/BloopAI/vibe-kanban'

/** What happened to it this year. */
export const vibeStory: readonly (Claim & { readonly day: string })[] = [
  {
    day: '10 April',
    text: 'The company behind it closes. The project goes on with its community.',
    source: `${vibe}/blog/shutdown`,
    from: 'Announcement'
  },
  {
    day: '29 November',
    text: 'The hosted cloud is gone, with its boards and issues. Local workspaces stay. You can host the boards yourself.',
    source: `${vibeRepo}/releases/tag/v0.1.47.1795936102`,
    from: 'Release 0.1.47'
  },
  {
    day: '5 December',
    text: 'Five security fixes. Somebody still looks after it.',
    source: `${vibeRepo}/releases/tag/v0.1.48.1796459290`,
    from: 'Release 0.1.48'
  }
]

export const stayWithVibe: readonly Claim[] = [
  { text: 'You want no account.', source: `${vibe}/docs/getting-started`, from: 'Getting started' },
  {
    text: 'You’re happy to host your boards yourself.',
    source: `${vibe}/docs/self-hosting/overview`,
    from: 'Self-hosting'
  },
  {
    text: 'You want your app’s preview, with devtools, next to the agent.',
    source: `${vibe}/docs/browser-testing`,
    from: 'Browser testing'
  },
  {
    text: 'You use Cursor, Copilot, Gemini CLI or Amp.',
    source: `${vibe}/docs/supported-coding-agents`,
    from: 'Agents'
  },
  { text: 'You work on Windows.', source: `${vibeRepo}/releases/tag/v0.1.48.1796459290`, from: 'Release 0.1.48' },
  {
    text: 'Your code is on Azure Repos.',
    source: `${vibe}/docs/integrations/azure-repos-integration`,
    from: 'Azure Repos'
  },
  { text: 'You want an Apache 2.0 licence.', source: `${vibeRepo}/blob/main/LICENSE`, from: 'Licence' }
]

export const leaveVibe: readonly Ours[] = [
  { text: 'You want one board for people and agents.', to: '/docs/use/tasks' },
  { text: 'You want to throw a Task and get a pull request back.', to: '/docs/start/first-fetch' },
  { text: 'You want other agents to review before you do.', to: '/docs/use/review' },
  { text: 'You want a sandbox on by default.', to: '/docs/run/sandbox' },
  { text: 'You want work to start by itself.', to: '/docs/loops' }
]

/** Its words, and Kitman's for the same thing. */
export const vibeWords: readonly {
  readonly theirs: string
  readonly source: string
  readonly ours: string
  readonly to: string
}[] = [
  { theirs: 'Issue', source: `${vibe}/docs/issue-management`, ours: 'Task', to: '/docs/use/tasks' },
  { theirs: 'Project', source: `${vibe}/docs/issue-management`, ours: 'Mission', to: '/docs/use/missions' },
  { theirs: 'Column', source: `${vibe}/docs/issue-management`, ours: 'Workflow State', to: '/docs/task-composition' },
  {
    theirs: 'Organisation',
    source: `${vibe}/docs/integrations/vibe-kanban-mcp-server`,
    ours: 'Workspace',
    to: '/docs/use/tasks'
  },
  { theirs: 'Workspace', source: `${vibe}/docs/getting-started`, ours: 'Run', to: '/docs/start/first-fetch' },
  {
    theirs: 'Setup script',
    source: `${vibe}/docs/settings/projects-repositories`,
    ours: 'commands.setup',
    to: '/docs/reference/config'
  },
  {
    theirs: 'Dev server script',
    source: `${vibe}/docs/settings/projects-repositories`,
    ours: 'commands.start',
    to: '/docs/reference/config'
  }
]

export const vibeSources = {
  git: `${vibe}/docs/workspaces/git-operations`,
  export: `${vibeRepo}/blob/v0.1.46.1794744340/crates/remote/src/routes/export.rs`,
  mcp: `${vibe}/docs/integrations/vibe-kanban-mcp-server`,
  selfHost: `${vibe}/docs/self-hosting/overview`
} as const
