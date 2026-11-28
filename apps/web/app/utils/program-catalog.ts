/** The API path of a Workspace's Loops or Agents, or of one of them, as they resolve in the selected Team. */
export const programCatalogPath = (
  catalog: 'program-loops' | 'program-agents',
  workspaceId: string,
  teamId?: string,
  id?: string
) =>
  `/workspaces/${encodeURIComponent(workspaceId)}/${catalog}${id === undefined ? '' : `/${encodeURIComponent(id)}`}${
    teamId ? `?teamId=${encodeURIComponent(teamId)}` : ''
  }`
