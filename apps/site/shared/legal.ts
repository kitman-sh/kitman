import { site } from './site'

/** Who stands behind the privacy page and the terms. */
export const legal = {
  name: 'Mads Kronborg Nordahl',
  cvr: '41339209',
  email: 'hello@kitman.sh',
  since: '26 December 2026'
} as const

/** Every version of a page, in the repository. */
export const versionsOf = (page: 'privacy' | 'terms') => `${site.repo}/commits/master/apps/site/app/pages/${page}.vue`
