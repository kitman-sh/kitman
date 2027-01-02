import * as RuntimeType from '@kitman/core/runtime-type'
import { missionCopy, missionsPath } from './mission-copy'

export const appDefaultPath = '/inbox'

/** A count the shell reads beside an entry. */
export type NavigationCount = 'inbox' | 'triage'

interface NavigationItem {
  readonly label: string
  readonly icon: string
  readonly to: string
  readonly count?: NavigationCount
  /** Pages below these, besides `to`, are this entry's. */
  readonly paths?: readonly string[]
}

export interface NavigationEntry {
  readonly label: string
  readonly icon: string
  readonly to: string
  readonly count: NavigationCount | undefined
  readonly active: boolean
}

export interface NavigationTeam {
  readonly id?: string
  readonly key: string
  readonly name: string
}

/** A Saved View the person can see, starred by them when `starredAt` is set. */
export interface NavigationView {
  readonly id: string
  readonly name: string
  readonly starredAt?: string
}

/** Two segments below `/loops`, so the one-segment Loop route cannot match it. */
export const agentsPath = '/loops/-/agents'

/** Agents' former path below `/loops`, which a Loop of that slug now takes. */
export const formerAgentsSlug = 'agents'

export const agentPath = (id: string) => `${agentsPath}/${encodeURIComponent(id)}`

export const experimentPath = (id: string) => `${agentsPath}/experiments/${encodeURIComponent(id)}`

export const agentListTabs = [
  { value: 'agents', label: 'Agents' },
  { value: 'profiles', label: 'Profiles' },
  { value: 'classifiers', label: 'Classifiers' },
  { value: 'rules', label: 'Rules' },
  { value: 'experiments', label: 'Experiments' },
  { value: 'prices', label: 'Prices' },
  { value: 'budgets', label: 'Budgets' }
] as const

export type AgentListTab = (typeof agentListTabs)[number]['value']

export const agentDetailTabs = [
  { value: 'overview', label: 'Overview' },
  { value: 'report', label: 'Report' }
] as const

export type AgentDetailTab = (typeof agentDetailTabs)[number]['value']

const topNavigation: readonly NavigationItem[] = [
  { label: 'Inbox', icon: 'i-lucide-inbox', to: '/inbox', count: 'inbox' },
  { label: 'Review queue', icon: 'i-lucide-list-checks', to: '/review' },
  { label: 'My work', icon: 'i-lucide-target', to: '/work/my-tasks' },
  { label: 'Runs', icon: 'i-lucide-activity', to: '/runs' }
]

const workspaceNavigation: readonly NavigationItem[] = [
  { label: 'Visions', icon: 'i-lucide-flag', to: '/visions' },
  { label: missionCopy.plural, icon: 'i-lucide-box', to: missionsPath },
  { label: 'Releases', icon: 'i-lucide-tag', to: '/releases', paths: ['/deploy-targets'] },
  { label: 'Views', icon: 'i-lucide-layout-list', to: '/work/views' },
  { label: 'Loops', icon: 'i-lucide-repeat', to: '/loops', paths: ['/schedules'] },
  { label: 'Knowledge', icon: 'i-lucide-brain', to: '/knowledge' },
  { label: 'Marketplace', icon: 'i-lucide-puzzle', to: '/marketplace' }
]

const footerNavigation: readonly NavigationItem[] = [
  { label: 'Runners', icon: 'i-lucide-server', to: '/runners' },
  { label: 'Settings', icon: 'i-lucide-settings', to: '/settings' }
]

/** Routes that render while the selected Workspace is unavailable, with everything below them. */
export const scopeIndependentPaths = ['/settings', '/knowledge'] as const

export const knowledgeTabs = [
  { value: 'memory', label: 'Memory' },
  { value: 'decisions', label: 'Decisions' },
  { value: 'proposals', label: 'Proposals' },
  { value: 'transcripts', label: 'Transcripts' }
] as const

interface SectionTab {
  readonly label: string
  readonly to: string
  /** The `tab` or `view` query values that also select this tab. */
  readonly default?: string
  /** Pages below these are this tab's. */
  readonly paths?: readonly string[]
}

const sectionTabs: readonly {
  readonly label: string
  readonly paths: readonly string[]
  readonly tabs: readonly SectionTab[]
}[] = [
  {
    label: 'Loops',
    paths: ['/loops', '/schedules'],
    tabs: [
      { label: 'Loops', to: '/loops', paths: ['/loops'] },
      { label: 'Agents', to: agentsPath, paths: [agentsPath] },
      { label: 'Schedules', to: '/schedules' }
    ]
  },
  {
    label: 'Knowledge',
    paths: ['/knowledge'],
    tabs: knowledgeTabs.map(({ value, label }) =>
      value === 'memory' ? { label, to: '/knowledge', default: value } : { label, to: `/knowledge?tab=${value}` }
    )
  }
]

const isAtOrBelow = (path: string, candidate: string) => path === candidate || path.startsWith(`${candidate}/`)

/** A route query as vue-router gives it. */
export type NavigationQuery = { readonly [key: string]: string | null | readonly (string | null)[] | undefined }

const queryValue = (query: NavigationQuery, key: string) => {
  const value = query[key]

  return RuntimeType.isString(value) ? value : undefined
}

const teamPath = (team: NavigationTeam) => `/work/teams/${encodeURIComponent(team.key)}`

const teamEntries = (team: NavigationTeam): readonly NavigationItem[] => [
  { label: 'Triage', icon: 'i-lucide-funnel', to: `${teamPath(team)}?tab=triage`, count: 'triage' },
  { label: 'Tasks', icon: 'i-lucide-list', to: teamPath(team) },
  { label: 'Settings', icon: 'i-lucide-settings', to: `${teamPath(team)}/settings` }
]

const teamPage = (path: string, query: NavigationQuery, team: NavigationTeam) => {
  if (path === `${teamPath(team)}/settings`) return 'Settings'

  if (path !== teamPath(team)) return undefined

  return queryValue(query, 'tab') === 'triage' ? 'Triage' : 'Tasks'
}

const entry = (item: NavigationItem, active: boolean): NavigationEntry => ({
  label: item.label,
  icon: item.icon,
  to: item.to,
  count: item.count,
  active
})

const entriesAt = (items: readonly NavigationItem[], path: string) =>
  items.map(item =>
    entry(
      item,
      [new URL(item.to, 'https://kitman.local').pathname, ...(item.paths ?? [])].some(candidate =>
        isAtOrBelow(path, candidate)
      )
    )
  )

const stringValues = (query: NavigationQuery) =>
  Object.fromEntries(
    Object.entries(query).flatMap(([key, value]) => (RuntimeType.isString(value) ? [[key, value]] : []))
  )

/**
 * Where an address of the public site is in the app: the docs, and the app itself below `/app`, which it answers for
 * the site only while it is served at the root.
 */
export function publicSitePath(path: string, baseUrl: string) {
  if (isAtOrBelow(path, '/docs')) return `/knowledge${path}`

  if (baseUrl === '/' && isAtOrBelow(path, '/app')) return `/${path.slice('/app'.length).replace(/^\/+/, '')}`

  return undefined
}

/** The new home of a retired path, or undefined. */
export function movedDestination(path: string, query: NavigationQuery) {
  if (path === '/settings/runners') return { path: '/runners', query: {} }

  if (path === '/decisions') return { path: '/knowledge', query: { ...stringValues(query), tab: 'decisions' } }

  const formerAgentPage = /^\/loops\/agents(\/[^/]+)$/.exec(path)

  if (formerAgentPage) return { path: `${agentsPath}${formerAgentPage[1]}`, query: stringValues(query) }

  if (path === '/knowledge' && queryValue(query, 'tab') === 'kits') {
    const team = queryValue(query, 'team')

    return { path: '/settings/kits', query: team === undefined ? {} : { team } }
  }

  return undefined
}

/** The tabs of the section a page belongs to, with the one it shows selected; the page draws them below its title. */
export function sectionTabsAt(path: string, query: NavigationQuery) {
  const section = sectionTabs.find(candidate => candidate.paths.some(prefix => isAtOrBelow(path, prefix)))

  const tabs = section?.tabs ?? []

  const defaults = new Set(tabs.flatMap(tab => (tab.default === undefined ? [] : [tab.default])))

  const selected = queryValue(query, 'tab') ?? queryValue(query, 'view')

  const opens = (tab: SectionTab) => {
    const target = new URL(tab.to, 'https://kitman.local')

    if (path !== target.pathname) return false

    const [match] = target.searchParams

    if (match) return selected === match[1]

    return selected === undefined || defaults.has(selected)
  }

  const deepest = (tab: SectionTab) =>
    Math.max(
      -1,
      ...(tab.paths ?? []).filter(candidate => isAtOrBelow(path, candidate)).map(candidate => candidate.length)
    )

  const opened = tabs.filter(opens)

  const below = Math.max(-1, ...tabs.map(deepest))

  return {
    section: section?.label,
    tabs: tabs.map(tab => ({
      label: tab.label,
      to: tab.to,
      active: opened.length > 0 ? opened.includes(tab) : below >= 0 && deepest(tab) === below
    }))
  }
}

/** What the dashboard's navigation shows for a route and the Teams the person belongs to, and which entries are current. */
export function navigationFor(input: {
  readonly path: string
  readonly query: NavigationQuery
  readonly teams: readonly NavigationTeam[]
  readonly views?: readonly NavigationView[]
}) {
  const { path, query } = input

  const top = entriesAt(topNavigation, path)

  const teams = input.teams.map(team => {
    const shown = teamPage(path, query, team)

    return {
      id: team.id,
      key: team.key,
      name: team.name,
      to: teamPath(team),
      open: isAtOrBelow(path, teamPath(team)),
      entries: teamEntries(team).map(item => entry(item, item.label === shown))
    }
  })

  const workspace = entriesAt(workspaceNavigation, path)

  const footer = entriesAt(footerNavigation, path)

  const favourites = (input.views ?? [])
    .flatMap(view => (view.starredAt === undefined ? [] : [{ view, starredAt: view.starredAt }]))
    .toSorted((left, right) => left.starredAt.localeCompare(right.starredAt))
    .map(({ view }) => {
      const to = `/work/views/${encodeURIComponent(view.id)}`

      return entry({ label: view.name, icon: 'i-lucide-star', to }, path === to)
    })

  return {
    top,
    teams,
    workspace,
    favourites,
    footer,
    mobile: {
      primary: top,
      more: [
        ...teams.flatMap(team =>
          team.entries.map(teamEntry => ({ ...teamEntry, label: `${team.name} ${teamEntry.label.toLowerCase()}` }))
        ),
        ...workspace,
        ...favourites,
        ...footer
      ]
    },
    scopeIndependent: scopeIndependentPaths.some(candidate => isAtOrBelow(path, candidate))
  }
}
