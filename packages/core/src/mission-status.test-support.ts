import { projectMissionStatus, type MissionStatusInput } from './mission-status'

/** The status of a Mission in `status` with open work and no Update. */
export const shownMissionStatus = (
  status: MissionStatusInput['status'],
  { completed, total }: { readonly completed: number; readonly total: number }
) =>
  projectMissionStatus({
    missionId: 'mission',
    status,
    statusSince: null,
    tasks: { completed, total, waitingForRelease: 0 },
    work: { kind: total === 0 ? 'empty' : 'open', since: null },
    updates: [],
    mayComplete: true
  })
