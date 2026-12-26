/** Where the site lives, and what it links to. */
export const site = {
  name: 'Kitman',
  url: 'https://kitman.sh',
  /** The app, on the same domain. */
  app: '/app',
  repo: 'https://github.com/kitman-sh/kitman'
} as const

/** The app's own pages. They were at the root before the site moved in, so the site sends them on. */
export const appPages = [
  'connect',
  'decisions',
  'deploy-targets',
  'inbox',
  'knowledge',
  'login',
  'loops',
  'marketplace',
  'missions',
  'onboarding',
  'releases',
  'review',
  'runners',
  'runs',
  'schedules',
  'settings',
  'visions',
  'work'
] as const
