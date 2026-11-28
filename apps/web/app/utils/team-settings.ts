import type { TeamDetail, TeamUpdate } from '@kitman-sh/sdk/effect'

type TeamSettings = Pick<TeamDetail, 'name' | 'key' | 'description' | 'visibility'>

/** What the settings form changes about the Team, and nothing it leaves as it was. */
export const teamChange = (team: TeamSettings, draft: TeamSettings): TeamUpdate => {
  const name = draft.name.trim()
  const description = draft.description?.trim() ?? ''

  return {
    ...(name === team.name ? undefined : { name }),
    ...(draft.key === team.key ? undefined : { key: draft.key }),
    ...(description === (team.description ?? '') ? undefined : { description }),
    ...(draft.visibility === team.visibility ? undefined : { visibility: draft.visibility })
  }
}
