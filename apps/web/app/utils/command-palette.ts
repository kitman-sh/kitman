import type { Me } from '@kitman/core'
import {
  navigationFor,
  type NavigationQuery,
  type NavigationTeam,
  type NavigationView
} from '~~/shared/types/route-contract'
import { goShortcuts } from './shortcut-keys'

export type TaskAction = 'assignee' | 'loop' | 'state' | 'priority' | 'labels' | 'project' | 'copy-link'

export type CreateWhat = 'task' | 'run' | 'project' | 'initiative'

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
}

export interface PalettePermissions {
  readonly editTasks: boolean
  readonly createProjects: boolean
  readonly createInitiatives: boolean
}

/** Every Workspace member edits Tasks and creates Projects and Initiatives (ADR-0053); a session outside one does neither. */
export const palettePermissions = (me: Me | undefined): PalettePermissions => {
  const member = me?.workspaceRole !== undefined

  return { editTasks: member, createProjects: member, createInitiatives: member }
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
  { action: 'project', label: 'Move to Project…', icon: 'i-lucide-box', keys: [], edits: true },
  { action: 'copy-link', label: 'Copy link', icon: 'i-lucide-link', keys: [], edits: false }
]

const goKeys = (to: string) => {
  const shortcut = goShortcuts.find(candidate => candidate.to === to)

  return shortcut === undefined ? [] : ['G', shortcut.key.toUpperCase()]
}

const matches = (command: Command, search: string) =>
  `${command.group} ${command.label}`.toLocaleLowerCase().includes(search)

/**
 * The palette's rows for a route, the Task on screen and what the person may do, narrowed to `search`. Projects and
 * Initiatives by name appear only once something is typed.
 */
export function paletteCommands(input: {
  readonly path: string
  readonly query: NavigationQuery
  readonly teams: readonly NavigationTeam[]
  readonly views?: readonly NavigationView[]
  readonly task?: PaletteTask
  readonly permissions: PalettePermissions
  readonly projects?: readonly Named[]
  readonly initiatives?: readonly Named[]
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
          { what: 'task' as const, label: 'Create a Task', icon: 'i-lucide-square-pen' },
          { what: 'run' as const, label: 'New run from words', icon: 'i-lucide-play' }
        ]
      : []),
    ...(permissions.createProjects ? [{ what: 'project' as const, label: 'New Project', icon: 'i-lucide-box' }] : []),
    ...(permissions.createInitiatives
      ? [{ what: 'initiative' as const, label: 'New Initiative', icon: 'i-lucide-flag' }]
      : [])
  ].map(item => ({
    id: `create:${item.what}`,
    group: 'Create',
    label: item.label,
    icon: item.icon,
    keys: [],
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
    ...named(
      'Initiatives',
      'i-lucide-flag',
      input.initiatives,
      id => `/initiatives#initiative-${encodeURIComponent(id)}`
    ),
    ...named('Projects', 'i-lucide-box', input.projects, id => `/projects/${encodeURIComponent(id)}`)
  ].filter(command => matches(command, search))
}
