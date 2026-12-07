/** The one source of user-visible Mission words and its route segment. */
export const missionCopy = {
  noun: 'Mission',
  nounLower: 'mission',
  plural: 'Missions',
  updateNoun: 'Mission Update',
  updatePlural: 'Mission Updates',
  routeSegment: 'missions'
} as const

export const missionsPath = `/${missionCopy.routeSegment}`

export const missionPath = (missionId: string) => `${missionsPath}/${encodeURIComponent(missionId)}`
