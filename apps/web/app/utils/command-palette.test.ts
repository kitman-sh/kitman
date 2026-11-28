import { describe, expect, test } from 'vitest'
import { paletteCommands, palettePermissions } from './command-palette'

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
      'Create: Create a Task',
      'Create: New run from words',
      'Create: New Project',
      'Create: New Initiative',
      'Go to: Inbox',
      'Go to: Review queue',
      'Go to: My work',
      'Go to: Runs',
      'Go to: Platform triage',
      'Go to: Platform tasks',
      'Go to: Platform board',
      'Go to: Initiatives',
      'Go to: Projects',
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
    expect(commands.find(command => command.label === 'New Initiative')?.run).toEqual({
      kind: 'create',
      what: 'initiative'
    })
    expect(commands.find(command => command.label === 'New run from words')?.run).toEqual({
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
      'Create: Create a Task'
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
    expect(rows(paletteCommands({ ...input, search: 'BOARD' }))).toEqual(['Go to: Platform board'])
  })
})
