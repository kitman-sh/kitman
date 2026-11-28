export type SelectionWorkspace = {
  readonly id: string
  readonly name: string
}

export type DirectoryReadState = 'loading' | 'available' | 'empty' | 'forbidden' | 'failed'

function unavailableDueToDirectoryError(state: DirectoryReadState) {
  return state === 'loading' || state === 'forbidden' || state === 'failed'
}

export function selectedWorkspaceName(
  workspaceId: string,
  workspaces: readonly SelectionWorkspace[],
  directoryState: DirectoryReadState = 'available'
) {
  if (directoryState === 'loading') return 'Workspace pending'

  if (workspaceId.length === 0) return 'Workspace pending'

  if (unavailableDueToDirectoryError(directoryState)) return 'Workspace scope unavailable'

  return (
    workspaces.find(workspace => workspace.id === workspaceId)?.name ??
    (workspaceId ? 'Workspace unavailable' : 'Workspace pending')
  )
}
