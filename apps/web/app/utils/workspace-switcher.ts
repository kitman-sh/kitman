import type { DropdownMenuItem } from '@nuxt/ui'

export type WorkspaceSwitcherInput = {
  readonly workspaces: readonly { readonly id: string; readonly name: string }[]
  readonly selectedWorkspaceId: string
  readonly loading: boolean
  readonly switchTo: (workspaceId: string) => void
  readonly create: () => void
}

/** The switcher's menu: each Workspace to open in one click, then the links to manage and create one. */
export function workspaceSwitcherItems(input: WorkspaceSwitcherInput): DropdownMenuItem[][] {
  const workspaces: DropdownMenuItem[] =
    input.workspaces.length === 0 && input.loading
      ? [{ label: 'Loading workspaces…', type: 'label' }]
      : input.workspaces.map(workspace => ({
          label: workspace.name,
          type: 'checkbox',
          checked: workspace.id === input.selectedWorkspaceId,
          onSelect: () => input.switchTo(workspace.id)
        }))

  return [
    workspaces,
    [
      { label: 'Workspace settings', icon: 'i-lucide-settings', to: '/settings/general' },
      { label: 'Create workspace', icon: 'i-lucide-plus', onSelect: input.create }
    ]
  ]
}
