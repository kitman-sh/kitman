/** The one source of user-visible Mission words and its route segment. */
export const missionCopy = {
  noun: 'Project',
  nounLower: 'project',
  plural: 'Projects',
  updateNoun: 'Project Update',
  updatePlural: 'Project Updates',
  routeSegment: 'projects'
} as const

export const missionsPath = `/${missionCopy.routeSegment}`

export const missionPath = (missionId: string) => `${missionsPath}/${encodeURIComponent(missionId)}`
