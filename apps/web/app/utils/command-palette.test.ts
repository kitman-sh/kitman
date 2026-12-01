import { describe, expect, test } from 'vitest'
import { loadsMoreResults, paletteCommands, palettePermissions, searchResultRow } from './command-palette'

const teams = [{ key: 'PLA', name: 'Platform' }]

const member = palettePermissions({
  actorType: 'human',
  actorId: 'actor-1',
  userId: 'user-1',
  credentialType: 'human_session',
  workspaceId: 'workspace-1',
  workspaceRole: 'member'
})

const outsider = palettePermissions({
  actorType: 'human',
  actorId: 'actor-1',
  userId: 'user-1',
  credentialType: 'human_session'
})

const task = { id: 'task-1', key: 'PLA-142', title: 'Retry webhook deliveries' }

const rows = (commands: ReturnType<typeof paletteCommands>) =>
  commands.map(command => `${command.group}: ${command.label}`)

describe('the command palette', () => {
  test('on the Inbox with nothing selected, it offers Go to and Create, but no Task actions', () => {
    const commands = paletteCommands({ path: '/inbox', query: {}, teams, permissions: member })

    expect(rows(commands)).toEqual([
      'Create: New task',
      'Create: New run',
      'Create: New project',
      'Create: New initiative',
      'Go to: Inbox',
      'Go to: Review queue',
      'Go to: My work',
      'Go to: Runs',
      'Go to: Platform triage',
      'Go to: Platform tasks',
      'Go to: Platform settings',
      'Go to: Initiatives',
      'Go to: Projects',
      'Go to: Releases',
      'Go to: Views',
      'Go to: Loops',
      'Go to: Knowledge',
      'Go to: Marketplace',
      'Go to: Runners',
      'Go to: Settings'
    ])
    expect(commands.find(command => command.label === 'Projects')).toMatchObject({
      keys: ['G', 'P'],
      run: { kind: 'go', to: '/projects' }
    })
    expect(commands.find(command => command.label === 'New initiative')?.run).toEqual({
      kind: 'create',
      what: 'initiative'
    })
    expect(commands.find(command => command.label === 'New run')?.run).toEqual({
      kind: 'create',
      what: 'run'
    })
  })

  test("on a Task, it adds that Task's actions first", () => {
    const commands = paletteCommands({ path: '/work/tasks/PLA-142', query: {}, teams, task, permissions: member })

    expect(rows(commands).slice(0, 7)).toEqual([
      'PLA-142: Assign to…',
      'PLA-142: Change state…',
      'PLA-142: Change priority…',
      'PLA-142: Change Labels…',
      'PLA-142: Move to Project…',
      'PLA-142: Copy link',
      'Create: New task'
    ])
    expect(commands[1]?.run).toEqual({ kind: 'task', action: 'state', taskId: 'task-1', key: 'PLA-142' })
  })

  test('offers Assign to a Loop only on a Task whose Team has a Loop', () => {
    const on = (onTask: Parameters<typeof paletteCommands>[0]['task']) =>
      rows(paletteCommands({ path: '/work/tasks/PLA-142', query: {}, teams, task: onTask, permissions: member }))

    expect(on({ ...task, hasLoop: true }).slice(0, 2)).toEqual(['PLA-142: Assign to…', 'PLA-142: Assign to a Loop…'])
    expect(on({ ...task, hasLoop: false })).not.toContain('PLA-142: Assign to a Loop…')
    expect(on(task)).not.toContain('PLA-142: Assign to a Loop…')
    expect(
      paletteCommands({
        path: '/work/tasks/PLA-142',
        query: {},
        teams,
        task: { ...task, hasLoop: true },
        permissions: member
      }).find(command => command.label === 'Assign to a Loop…')?.run
    ).toEqual({ kind: 'task', action: 'loop', taskId: 'task-1', key: 'PLA-142' })
  })

  test('an action the person is not allowed to take is absent', () => {
    const commands = paletteCommands({ path: '/work/tasks/PLA-142', query: {}, teams, task, permissions: outsider })

    expect(rows(commands).filter(row => !row.startsWith('Go to'))).toEqual(['PLA-142: Copy link'])
  })

  test('finds Projects and Initiatives by name only when they match what was typed', () => {
    const input = {
      path: '/inbox',
      query: {},
      teams,
      permissions: member,
      projects: [{ id: 'project-1', name: 'Webhook reliability' }],
      initiatives: [{ id: 'initiative-1', name: 'Reliable delivery' }]
    }

    expect(rows(paletteCommands(input))).not.toContain('Projects: Webhook reliability')
    expect(rows(paletteCommands({ ...input, search: 'reliab' }))).toEqual([
      'Initiatives: Reliable delivery',
      'Projects: Webhook reliability'
    ])
    expect(paletteCommands({ ...input, search: 'webhook' })[0]?.run).toEqual({
      kind: 'go',
      to: '/projects/project-1'
    })
    expect(rows(paletteCommands({ ...input, search: 'TRIAGE' }))).toEqual(['Go to: Platform triage'])
  })

  test('typing "new" offers the create commands, and a page name offers going there', () => {
    const typed = (search: string) =>
      rows(paletteCommands({ path: '/inbox', query: {}, teams, permissions: member, search }))

    expect(typed('new')).toEqual([
      'Create: New task',
      'Create: New run',
      'Create: New project',
      'Create: New initiative'
    ])
    expect(typed('runs')).toEqual(['Go to: Runs'])
    expect(typed('settings')).toEqual(['Go to: Platform settings', 'Go to: Settings'])
    expect(typed('start run')).toEqual(['Create: New run'])
    expect(typed('create task')).toEqual(['Create: New task'])
  })
})

describe('a search result in the palette', () => {
  test('a Task leads with its key and shows its state by icon and name', () => {
    expect(
      searchResultRow(
        {
          id: 'task-1',
          kind: 'task',
          group: 'Tasks',
          title: 'Retry webhook deliveries after a long outage of the receiving service',
          subtitle: 'PLA-142 / Done',
          to: '/work/tasks/PLA-142',
          task: { key: 'PLA-142', state: { name: 'Done', category: 'completed', color: '#16a34a' } }
        },
        'PLA'
      )
    ).toEqual({
      id: 'search:task:task-1',
      group: 'Tasks',
      lead: 'PLA-142',
      label: 'Retry webhook deliveries after a long outage of the receiving service',
      detail: 'Done',
      icon: 'i-lucide-circle-check',
      iconColor: '#16a34a',
      keys: [],
      run: { kind: 'go', to: '/work/tasks/PLA-142' }
    })
  })

  test('each state category has its own icon', () => {
    const icon = (category: 'backlog' | 'started' | 'canceled') =>
      searchResultRow(
        {
          id: 'task-1',
          kind: 'task',
          group: 'Tasks',
          title: 'Retry',
          subtitle: 'PLA-1 / x',
          to: '/work/tasks/PLA-1',
          task: { key: 'PLA-1', state: { name: 'x', category, color: '' } }
        },
        undefined
      ).icon

    expect([icon('backlog'), icon('started'), icon('canceled')]).toEqual([
      'i-lucide-circle-dashed',
      'i-lucide-circle-dot',
      'i-lucide-circle-x'
    ])
  })

  test('a Loop keeps its subtitle as detail and opens in the search Team', () => {
    expect(
      searchResultRow(
        { id: 'loop-1', kind: 'loop', group: 'Loops', title: 'Build', subtitle: 'software loop', to: '/loops/loop-1' },
        'PLA'
      )
    ).toEqual({
      id: 'search:loop:loop-1',
      group: 'Loops',
      label: 'Build',
      detail: 'software loop',
      icon: 'i-lucide-repeat',
      keys: [],
      run: { kind: 'go', to: '/loops/loop-1?team=PLA' }
    })
  })
})

describe('loading more search results', () => {
  const scrolledToEnd = { endInView: true, hasNextPage: true, loading: false, failed: false, rows: 30 }

  test('loads the next page when the end of the list scrolls into view', () => {
    expect(loadsMoreResults({ ...scrolledToEnd, rowsAtLastLoad: undefined })).toBe(true)
  })

  test('loads again while the end stays in view, as long as the last page added rows', () => {
    expect(loadsMoreResults({ ...scrolledToEnd, rowsAtLastLoad: 6 })).toBe(true)
  })

  test('stops when a page added no rows, until the end scrolls into view again', () => {
    expect(loadsMoreResults({ ...scrolledToEnd, rowsAtLastLoad: 30 })).toBe(false)
  })

  test('does not load while the end is out of view, a page is loading, a load failed or there is no next page', () => {
    for (const change of [{ endInView: false }, { loading: true }, { failed: true }, { hasNextPage: false }]) {
      expect(loadsMoreResults({ ...scrolledToEnd, ...change, rowsAtLastLoad: undefined })).toBe(false)
    }
  })
})
