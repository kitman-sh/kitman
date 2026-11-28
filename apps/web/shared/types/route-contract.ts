import * as RuntimeType from '@kitman/core/runtime-type'
import { presetQuery, validateTaskQuery } from '@kitman/tasks/domain'
import * as Result from 'effect/Result'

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

const reviewQueuePath = '/review'

const topNavigation: readonly NavigationItem[] = [
  { label: 'Inbox', icon: 'i-lucide-inbox', to: '/inbox', count: 'inbox' },
  { label: 'Review queue', icon: 'i-lucide-list-checks', to: reviewQueuePath },
  { label: 'My work', icon: 'i-lucide-target', to: '/work/my-tasks' },
  { label: 'Runs', icon: 'i-lucide-activity', to: '/runs' }
]

const workspaceNavigation: readonly NavigationItem[] = [
  { label: 'Initiatives', icon: 'i-lucide-flag', to: '/initiatives' },
  { label: 'Projects', icon: 'i-lucide-box', to: '/projects' },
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
  { value: 'kits', label: 'Kits' },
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
      { label: 'Agents', to: '/loops?tab=agents', paths: ['/loops/agents'] },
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

const boardQuery = encodeURIComponent(JSON.stringify({ ...presetQuery('active'), layout: 'board' }))

const teamPath = (team: NavigationTeam) => `/work/teams/${encodeURIComponent(team.key)}`

const teamEntries = (team: NavigationTeam): readonly NavigationItem[] => [
  { label: 'Triage', icon: 'i-lucide-funnel', to: `${teamPath(team)}?tab=triage`, count: 'triage' },
  { label: 'Tasks', icon: 'i-lucide-list', to: teamPath(team) },
  { label: 'Board', icon: 'i-lucide-square-kanban', to: `${teamPath(team)}?q=${boardQuery}` }
]

const teamPage = (path: string, query: NavigationQuery, team: NavigationTeam) => {
  if (path !== teamPath(team)) return undefined

  if (queryValue(query, 'tab') === 'triage') return 'Triage'

  const asked = queryValue(query, 'q')

  const layout = asked === undefined ? undefined : Result.getOrUndefined(validateTaskQuery(asked))?.layout

  return layout === 'board' ? 'Board' : 'Tasks'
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
      // The bottom bar fits three entries beside Search and More.
      primary: top.filter(item => item.to !== reviewQueuePath),
      more: [
        ...top.filter(item => item.to === reviewQueuePath),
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
