import { missionCopy, missionPath } from '~~/shared/types/mission-copy'
import type { Me, SimilarItem } from '@kitman/core'
import {
  navigationFor,
  type NavigationQuery,
  type NavigationTeam,
  type NavigationView
} from '~~/shared/types/route-contract'
import type { GlobalSearchKind, GlobalSearchResult } from '~~/shared/types/global-search'
import { searchResultTo } from './route-team'
import { goShortcuts } from './shortcut-keys'
import {
  isSafeInternalLink,
  RelatedWorkGroupLabel,
  similarKindIcons,
  similarKindLabels,
  similarOwnerLabel
} from './similar'
import { taskStateIcons } from './task-view'

export type TaskAction = 'assignee' | 'loop' | 'state' | 'priority' | 'labels' | 'project' | 'copy-link'

export type CreateWhat = 'task' | 'run' | 'project' | 'vision'

export type CommandRun =
  | { readonly kind: 'go'; readonly to: string }
  | { readonly kind: 'create'; readonly what: CreateWhat }
  | { readonly kind: 'task'; readonly action: TaskAction; readonly taskId: string; readonly key: string }

/** One row of the palette. Later tickets add rows here, not a second list. */
export interface Command {
  readonly id: string
  readonly group: string
  readonly label: string
  readonly icon: string
  readonly keys: readonly string[]
  readonly run: CommandRun
  /** Other words it is found by. */
  readonly keywords?: readonly string[]
}

/** A search result as a palette row: a Task leads with its key and shows its state. */
export interface SearchRow extends Command {
  readonly lead?: string
  readonly detail?: string
  readonly iconColor?: string
}

export interface PalettePermissions {
  readonly editTasks: boolean
  readonly createProjects: boolean
  readonly createVisions: boolean
}

/** Every Workspace member edits Tasks and creates Projects and Visions (ADR-0053); a session outside one does neither. */
export const palettePermissions = (me: Me | undefined): PalettePermissions => {
  const member = me?.workspaceRole !== undefined

  return { editTasks: member, createProjects: member, createVisions: member }
}

export interface PaletteTask {
  readonly id: string
  readonly key: string
  readonly title: string
  /** Its Team has a Loop to assign it to. */
  readonly hasLoop?: boolean
}

interface Named {
  readonly id: string
  readonly name: string
}

const taskActions: readonly {
  readonly action: TaskAction
  readonly label: string
  readonly icon: string
  readonly keys: readonly string[]
  readonly edits: boolean
}[] = [
  { action: 'assignee', label: 'Assign to…', icon: 'i-lucide-user-round', keys: ['A'], edits: true },
  { action: 'loop', label: 'Assign to a Loop…', icon: 'i-lucide-bot', keys: [], edits: true },
  { action: 'state', label: 'Change state…', icon: 'i-lucide-circle-dot', keys: ['S'], edits: true },
  { action: 'priority', label: 'Change priority…', icon: 'i-lucide-signal', keys: ['P'], edits: true },
  { action: 'labels', label: 'Change Labels…', icon: 'i-lucide-tag', keys: ['L'], edits: true },
  { action: 'project', label: `Move to ${missionCopy.noun}…`, icon: 'i-lucide-box', keys: [], edits: true },
  { action: 'copy-link', label: 'Copy link', icon: 'i-lucide-link', keys: [], edits: false }
]

const goKeys = (to: string) => {
  const shortcut = goShortcuts.find(candidate => candidate.to === to)

  return shortcut === undefined ? [] : ['G', shortcut.key.toUpperCase()]
}

const matches = (command: Command, search: string) => {
  const words = [command.group, command.label, ...(command.keywords ?? [])].join(' ').toLocaleLowerCase()

  return search.split(/\s+/).every(term => words.includes(term))
}

/**
 * The palette's rows for a route, the Task on screen and what the person may do, narrowed to `search`. Projects and
 * Visions by name appear only once something is typed.
 */
export function paletteCommands(input: {
  readonly path: string
  readonly query: NavigationQuery
  readonly teams: readonly NavigationTeam[]
  readonly views?: readonly NavigationView[]
  readonly task?: PaletteTask
  readonly permissions: PalettePermissions
  readonly projects?: readonly Named[]
  readonly visions?: readonly Named[]
  readonly search?: string
}): readonly Command[] {
  const { task, permissions } = input
  const navigation = navigationFor(input)
  const search = input.search?.trim().toLocaleLowerCase() ?? ''

  const forTask: Command[] =
    task === undefined
      ? []
      : taskActions.flatMap(action =>
          (action.edits && !permissions.editTasks) || (action.action === 'loop' && task.hasLoop !== true)
            ? []
            : [
                {
                  id: `task:${action.action}`,
                  group: task.key,
                  label: action.label,
                  icon: action.icon,
                  keys: action.keys,
                  run: { kind: 'task', action: action.action, taskId: task.id, key: task.key }
                }
              ]
        )

  const create: Command[] = [
    ...(permissions.editTasks
      ? [
          { what: 'task' as const, label: 'New task', icon: 'i-lucide-plus' },
          { what: 'run' as const, label: 'New run', icon: 'i-lucide-play', keywords: ['start'] }
        ]
      : []),
    ...(permissions.createProjects
      ? [{ what: 'project' as const, label: `New ${missionCopy.nounLower}`, icon: 'i-lucide-plus' }]
      : []),
    ...(permissions.createVisions ? [{ what: 'vision' as const, label: 'New vision', icon: 'i-lucide-plus' }] : [])
  ].map(item => ({
    id: `create:${item.what}`,
    group: 'Create',
    label: item.label,
    icon: item.icon,
    keys: [],
    ...('keywords' in item ? { keywords: item.keywords } : undefined),
    run: { kind: 'create', what: item.what }
  }))

  const destinations = [
    ...navigation.top,
    ...navigation.teams.flatMap(team =>
      team.entries.map(entry => ({ ...entry, label: `${team.name} ${entry.label.toLowerCase()}` }))
    ),
    ...navigation.workspace,
    ...navigation.favourites,
    ...navigation.footer
  ]

  const goTo: Command[] = destinations.map(entry => ({
    id: `go:${entry.to}`,
    group: 'Go to',
    label: entry.label,
    icon: entry.icon,
    keys: goKeys(entry.to),
    run: { kind: 'go', to: entry.to }
  }))

  const named = (group: string, icon: string, items: readonly Named[] | undefined, path: (id: string) => string) =>
    (items ?? []).map((item): Command => ({
      id: `go:${path(item.id)}`,
      group,
      label: item.name,
      icon,
      keys: [],
      run: { kind: 'go', to: path(item.id) }
    }))

  const commands = [...forTask, ...create, ...goTo]

  if (search === '') return commands

  return [
    ...commands,
    ...named('Visions', 'i-lucide-flag', input.visions, id => `/visions/${encodeURIComponent(id)}`),
    ...named(missionCopy.plural, 'i-lucide-box', input.projects, id => missionPath(id))
  ].filter(command => matches(command, search))
}

const searchIcons = {
  task: 'i-lucide-circle-dot',
  loop: 'i-lucide-repeat',
  runner: 'i-lucide-server',
  approval: 'i-lucide-check-check',
  context: 'i-lucide-brain',
  docs: 'i-lucide-book-open',
  settings: 'i-lucide-settings'
} satisfies Record<GlobalSearchKind, string>

export function searchResultRow(result: GlobalSearchResult, searchTeamKey: string | undefined): SearchRow {
  const row = {
    id: `search:${result.kind}:${result.id}`,
    group: result.group,
    label: result.title,
    keys: [],
    run: { kind: 'go', to: searchResultTo(result, searchTeamKey) }
  } as const

  if (result.task === undefined) return { ...row, detail: result.subtitle, icon: searchIcons[result.kind] }

  const { key, state } = result.task

  return {
    ...row,
    lead: key,
    detail: state.name,
    icon: taskStateIcons[state.category],
    ...(state.color === '' ? undefined : { iconColor: state.color })
  }
}

export function similarResultRow(
  item: SimilarItem,
  teams: readonly { readonly id?: string; readonly name: string }[]
): SearchRow | undefined {
  if (!isSafeInternalLink(item.link)) return undefined

  return {
    id: `similar:${item.kind}:${item.id}`,
    group: RelatedWorkGroupLabel,
    label: item.title,
    detail: `${similarKindLabels[item.kind]} · ${similarOwnerLabel(item.owner, teams)}`,
    icon: similarKindIcons[item.kind],
    keys: [],
    run: { kind: 'go', to: item.link }
  }
}

/** Whether the palette loads the next page of search results. After a page that added no rows, it waits until the end scrolls into view again. */
export function loadsMoreResults(input: {
  readonly endInView: boolean
  readonly hasNextPage: boolean
  readonly loading: boolean
  readonly failed: boolean
  readonly rows: number
  readonly rowsAtLastLoad: number | undefined
}) {
  return (
    input.endInView &&
    input.hasNextPage &&
    !input.loading &&
    !input.failed &&
    (input.rowsAtLastLoad === undefined || input.rows > input.rowsAtLastLoad)
  )
}
