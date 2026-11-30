import { describe, expect, test, vi } from 'vitest'
import { workspaceSwitcherItems } from './workspace-switcher'

describe('workspace switcher', () => {
  test('lists every Workspace to switch to in one click, then Workspace settings and Create workspace', () => {
    const switchTo = vi.fn<(workspaceId: string) => void>()
    const create = vi.fn<() => void>()

    const [workspaces, actions] = workspaceSwitcherItems({
      workspaces: [
        { id: 'ws-1', name: 'Initech' },
        { id: 'ws-2', name: 'Kitman' }
      ],
      selectedWorkspaceId: 'ws-2',
      loading: false,
      switchTo,
      create
    })

    expect(workspaces?.map(item => [item.label, item.checked])).toEqual([
      ['Initech', false],
      ['Kitman', true]
    ])
    workspaces?.[0]?.onSelect?.(new Event('select'))
    expect(switchTo).toHaveBeenCalledWith('ws-1')

    expect(actions?.map(item => [item.label, item.to])).toEqual([
      ['Workspace settings', '/settings/general'],
      ['Create workspace', undefined]
    ])
    actions?.[1]?.onSelect?.(new Event('select'))
    expect(create).toHaveBeenCalledOnce()
  })

  test('says the Workspaces are loading until they arrive', () => {
    const [workspaces] = workspaceSwitcherItems({
      workspaces: [],
      selectedWorkspaceId: '',
      loading: true,
      switchTo: () => undefined,
      create: () => undefined
    })

    expect(workspaces?.map(item => [item.label, item.type])).toEqual([['Loading workspaces…', 'label']])
  })
})
