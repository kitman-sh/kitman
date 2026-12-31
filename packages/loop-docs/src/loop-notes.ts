import type { loops } from '@kitman-sh/software-engineering'

type LoopKey = keyof typeof loops

/** What a person wrote about a shipped Loop, for its page; the rest of the page is read from the Loop. */
export type LoopNotes = {
  /** Kitman's word for it, where the site has one. */
  readonly trick?: string
  /** The page's first line. */
  readonly says: string
  /** How to start it on the web. */
  readonly web: string
  /** The commands that start it. */
  readonly terminal: readonly string[]
  /** What to tell a coding agent that has Kitman's MCP server. */
  readonly agent: string
  /** The Input fields people give, most used first; its page lists the others under "Every input". All, when left out. */
  readonly inputs?: readonly string[]
  /** The Output fields people read first, likewise. */
  readonly outputs?: readonly string[]
  /** What each of its offers does, by the offer's id, where the offered Loop's own line does not say it. */
  readonly offers?: { readonly [offer: string]: string }
}

/** The groups of the "All Loops" page, with their Loops in reading order. Every shipped Loop is in one. */
export const loopGroups: readonly { readonly title: string; readonly loops: readonly LoopKey[] }[] = [
  { title: 'Change the code', loops: ['build', 'errand', 'tidy', 'hillclimb', 'sweep', 'allow-host'] },
  { title: 'Think first', loops: ['plan', 'research', 'file-tasks'] },
  {
    title: 'Get it merged',
    loops: ['review', 'conductor', 'land', 'land-epic', 'sync-branch', 'settle-branch', 'backport', 'revert']
  },
  { title: 'Ship it', loops: ['release', 'release-set', 'deploy'] },
  { title: 'Keep watch', loops: ['firewatch', 'hindsight', 'dedupe', 'compare-setups'] },
  { title: 'Drive a Mission', loops: ['pm', 'pm-mission', 'talk-to-pm', 'mission-update'] }
]

const run = 'Open **Loops**, find it, and press **Run**.'

/** Every shipped Loop has notes. */
type NotesByLoop = { readonly [loop in LoopKey]: LoopNotes }

export const loopNotes: NotesByLoop = {
  build: {
    trick: 'Fetch',
    says: 'Takes a Task. Writes the change, has it reviewed, fixes it, and opens a pull request with the evidence.',
    web: 'Move a Feature or Bug to **Ready for agents**, or press **Start run** on the Task.',
    terminal: ['kitman run start build "add SSO to the admin app"', 'kitman run start build ENG-142'],
    agent: 'Start a Kitman Build for ENG-142.',
    inputs: ['words', 'taskId', 'branch', 'maxRounds', 'land'],
    outputs: ['changeRequest', 'criteria', 'settled', 'unsettled', 'notRun'],
    offers: {
      conductor: 'Catches it up, fixes the pipeline, merges.',
      review: 'Two fresh readers.',
      tidy: 'One cleanup, its own pull request.',
      retry: 'Tell it what to do differently.'
    }
  },
  errand: {
    says: 'A small change by one agent, with no review rally. You look it over.',
    web: run,
    terminal: ['kitman run start errand "fix the typo on the login page"'],
    agent: 'Start a Kitman Errand: fix the typo on the login page.'
  },
  'allow-host': {
    says: 'Adds a host you allowed for a repository to its `kitman.config.ts`, as one pull request.',
    web: 'Answer an agent that asks to reach a host with **This repository**. Kitman starts it; you cannot start it yourself.',
    terminal: ["kitman run answer <run> 'This repository'"],
    agent: 'Which hosts are my Kitman Runs asking me for?',
    inputs: ['host', 'reason']
  },
  tidy: {
    trick: 'Groom',
    says: 'Finds the cleanup worth most. Say so, and it opens it as one pull request.',
    web: run,
    terminal: ['kitman run start tidy "the API package"'],
    agent: 'Start a Kitman Tidy on the API package.',
    inputs: ['words', 'branch', 'repoBindingId']
  },
  hillclimb: {
    trick: 'Race',
    says: 'Makes a number better, one proven step at a time.',
    web: 'Move a Performance Task to **Ready for agents**, or press **Start run** on it.',
    terminal: ['kitman run start hillclimb "the first load of the dashboard"'],
    agent: 'Start a Kitman Hillclimb on the first load of the dashboard.',
    inputs: ['focus', 'cycles', 'threshold', 'tolerance'],
    offers: { retry: 'Go on from here, with a word of advice.' }
  },
  sweep: {
    trick: 'Herd',
    says: 'Rounds up the dependency bot’s updates into one pull request, and merges it once it’s reviewed and green.',
    web: run,
    terminal: ['kitman run start sweep'],
    agent: 'Start a Kitman Sweep.'
  },
  plan: {
    says: 'Turns a goal into Tasks small enough to build, in the right order.',
    web: run,
    terminal: ['kitman run start plan "single sign-on for the admin app"'],
    agent: 'Start a Kitman Plan: single sign-on for the admin app.',
    inputs: ['words', 'missionId', 'branch', 'implement'],
    outputs: ['title', 'tasks', 'deliveries', 'outOfScope', 'afterMerge', 'stopped']
  },
  research: {
    trick: 'Dig',
    says: 'Answers a question from the source, and shows you where it looked.',
    web: 'Move an Investigation to **Ready for agents**, or press **Start run** on it.',
    terminal: ['kitman run start research "which queue fits our job volume?"', 'kitman run start research ENG-150'],
    agent: 'Start Kitman Research: which queue fits our job volume?'
  },
  'file-tasks': {
    says: 'Turns tickets into Tasks with their order, once a reviewer agrees.',
    web: 'Take **File next steps as Tasks** on a Research Run.',
    terminal: ["kitman run start file-tasks --input '<json>'"],
    agent: 'File these as Kitman Tasks, with what blocks what.'
  },
  review: {
    trick: 'Sniff',
    says: 'Two reviewers read a change and write one review.',
    web: 'Take **Review again** on a Build. Or open **Loops** and press **Run**.',
    terminal: ["kitman run start review '!123'"],
    agent: 'Have Kitman review !123.',
    inputs: ['changeRequestId', 'base', 'head', 'files', 'next'],
    outputs: ['summary', 'findings', 'blocking', 'failing', 'approval'],
    offers: { build: 'Fixes what it found.', review: 'Two fresh readers.' }
  },
  conductor: {
    trick: 'Shake',
    says: 'Takes a pull request the last mile. Up to date, green, approved, merged.',
    web: 'Take **Conductor it to merge** on a Build.',
    terminal: ["kitman run start conductor '!123'"],
    agent: 'Have Kitman conduct !123 to merge.',
    inputs: ['changeRequestId', 'merge', 'hold', 'maxCycles', 'releaseTrigger', 'backportTo'],
    outputs: ['status', 'reason', 'revision', 'fixRounds', 'release'],
    offers: { build: 'When it needs more than a fix.' }
  },
  land: {
    says: 'Merges one branch into another, through a pull request.',
    web: run,
    terminal: ['kitman run start land --input source=release/next'],
    agent: 'Land release/next with Kitman.',
    inputs: ['source', 'target', 'hold', 'title', 'merge'],
    outputs: ['status', 'reason', 'changeRequest', 'revision']
  },
  'land-epic': {
    says: 'Keeps an epic’s branch fresh, and merges it when every part is done.',
    web: 'Press **Start run** on the epic.',
    terminal: ['kitman run start land-epic ENG-100'],
    agent: 'Land the epic ENG-100 with Kitman.',
    inputs: ['taskId', 'merge']
  },
  'sync-branch': {
    says: 'Keeps a Mission’s own branch up to date with the branch it came from.',
    web: 'You don’t. Kitman starts one within the hour when the branch falls behind. The Mission’s page shows how it stands.',
    terminal: ['kitman mission show "Single sign-on"'],
    agent: 'Is the Single sign-on Mission’s branch up to date?',
    inputs: ['branch', 'repoBindingId']
  },
  'settle-branch': {
    says: 'Settles what conflicts between two branches, and lands it reviewed and green.',
    web: 'You don’t. [Sync branch](/docs/loops/sync-branch) calls it when a branch conflicts.',
    terminal: ['kitman run start settle-branch --input branch=release/next --input base=main'],
    agent: 'Settle release/next with main in Kitman.'
  },
  backport: {
    says: 'Applies a merged change to another branch, and lands it there.',
    web: 'Take **Backport** on the Conductor Run that merged it.',
    terminal: ["kitman run start backport '!123' --input branch=release/1.x"],
    agent: 'Backport !123 to release/1.x with Kitman.'
  },
  revert: {
    trick: 'Roll over',
    says: 'Takes a merged change back out, and puts its Task back in progress.',
    web: 'Press **Revert** beside the change on its Task.',
    terminal: ['kitman run start revert \'!123\' "it locks people out of sign-in"'],
    agent: 'Revert !123 with Kitman: it locks people out of sign-in.',
    inputs: ['changeRequestId', 'reason']
  },
  release: {
    says: 'Runs your checks, picks the version, writes the notes, tags, and deploys.',
    web: 'Press **Release now** on a Mission. Or open **Loops** and press **Run**.',
    terminal: ['kitman run start release'],
    agent: 'Start a Kitman Release.',
    inputs: ['tag', 'branch', 'land', 'deploy', 'deployTarget', 'scheme', 'bump', 'prerelease'],
    outputs: ['status', 'reason', 'tag', 'url', 'changeRequests']
  },
  'release-set': {
    says: 'Releases several repositories together. None is tagged until every one is ready.',
    web: 'Set **together** under Input Defaults on the Mission. It starts when the Mission is done.',
    terminal: ["kitman loop input release-set --mission 'Single sign-on' together=true"],
    agent: 'Release the Single sign-on Mission’s repositories together.'
  },
  deploy: {
    says: 'Deploys a tag, and asks before it takes live work away.',
    web: run,
    terminal: ['kitman run start deploy --input tag=1.4.0 --input target=staging'],
    agent: 'Deploy 1.4.0 to staging with Kitman.',
    inputs: ['tag', 'target', 'promote', 'rollback'],
    outputs: ['status', 'reason', 'tag', 'target', 'takesAway']
  },
  firewatch: {
    trick: 'Guard',
    says: 'An alert fires. It finds the cause, and offers the fix.',
    web: 'You don’t. [Connect your monitoring](#connect-your-monitoring) once, and alerts start it.',
    terminal: ['kitman loop starts'],
    agent: 'What did Kitman’s Firewatch find last night?'
  },
  hindsight: {
    trick: 'Dream',
    says: 'Reads last week’s Runs, and suggests what to do better.',
    web: 'Turn on its weekly Schedule on its page under **Loops**.',
    terminal: ['kitman run start hindsight'],
    agent: 'Start a Kitman Hindsight.'
  },
  dedupe: {
    says: 'Judges similar Tasks when a Task enters Triage and records duplicate or related suggestions without changing any Task.',
    web: 'Turn it on per Team under **Loops** → **Dedupe**; it is off by default.',
    terminal: ['kitman loop when dedupe task.created on', 'kitman loop when dedupe task.state_changed on'],
    agent: 'Show me the possible duplicate suggestions for ENG-142.'
  },
  'compare-setups': {
    says: 'Builds past Tasks in today’s setup and in Environments, and reports which finished.',
    web: 'Open **Loops**, find it, and press **Run**. Only a person can start it, and it asks how many Tasks to run first.',
    terminal: ['kitman run start compare-setups'],
    agent: 'Show me how to start compare-setups (only a person may start it).',
    inputs: ['count', 'tasks', 'harness', 'model'],
    outputs: ['status', 'verdict', 'allowedGap', 'pairs', 'totals', 'cleanup']
  },
  pm: {
    says: 'Drives a Mission, or every Mission of a Vision, until it’s done.',
    web: 'Turn it on from a terminal. What it does shows on the Mission’s page.',
    terminal: ['kitman pm on "Single sign-on"', 'kitman pm show "Single sign-on"'],
    agent: 'What is the Single sign-on Mission’s PM doing?'
  },
  'pm-mission': {
    says: 'One Mission, driven for its PM. The PM starts it, so you never do.',
    web: 'You don’t. The [PM](/docs/loops/pm) starts one for each Mission it drives.',
    terminal: ['kitman pm on "Single sign-on"'],
    agent: 'What is the Single sign-on Mission’s PM doing?',
    inputs: []
  },
  'talk-to-pm': {
    says: 'Talk to a Mission’s PM. It writes down what you decide.',
    web: 'Start it from a terminal: your own agent does the talking.',
    terminal: ['kitman pm "Single sign-on"'],
    agent: 'Talk to the Single sign-on Mission’s PM with me.'
  },
  'mission-update': {
    says: 'Drafts a Mission’s next update from what really happened.',
    web: 'Open **Loops**, find it, and press **Run**. The draft lands in the Inbox of the Mission’s lead.',
    terminal: ['kitman run start mission-update --input missionId=<mission-id>'],
    agent: 'Draft the Single sign-on Mission’s next update.'
  }
}
