import { projectedStatusRoles, type MissionProjectedStatus, type ProjectedStatusAction } from './projected-status'

type MissionUpdateHealth = 'on_track' | 'at_risk' | 'off_track'

export type MissionStatusInput = {
  readonly missionId: string
  readonly status: 'planned' | 'active' | 'paused' | 'completed' | 'canceled'
  /** When the Mission entered `status`; null when Kitman does not know. */
  readonly statusSince: string | null
  /** Its Tasks, without canceled and duplicate ones. */
  readonly tasks: {
    readonly completed: number
    readonly total: number
    /** The completed ones with a merged change in no full Release. */
    readonly waitingForRelease: number
  }
  /** Whether it holds no Task, its done-when holds, or neither, and since when; null when Kitman does not know. */
  readonly work: { readonly kind: 'empty' | 'open' | 'done'; readonly since: string | null }
  /** Its posted Updates, newest first. */
  readonly updates: readonly { readonly health: MissionUpdateHealth; readonly postedAt: string }[]
  /** Whether the reader may complete Missions. */
  readonly mayComplete: boolean
}

type ProjectedMission = Omit<MissionProjectedStatus, 'action'> & {
  readonly action?: Extract<ProjectedStatusAction, { readonly kind: 'complete' }>
}

type Entered = Pick<ProjectedMission, 'kind' | 'word' | 'reason' | 'since' | 'action'>

const healthStatuses = {
  on_track: { kind: 'on-track', word: 'On track' },
  at_risk: { kind: 'at-risk', word: 'At risk' },
  off_track: { kind: 'off-track', word: 'Off track' }
} as const satisfies Record<MissionUpdateHealth, Pick<Entered, 'kind' | 'word'>>

const counted = (tasks: number) => `${tasks} ${tasks === 1 ? 'Task' : 'Tasks'}`

/** The later of two times; null when either is unknown, as the unknown one may be the later. */
const later = (at: string | null, other: string | null) =>
  at === null || other === null ? null : Date.parse(other) > Date.parse(at) ? other : at

/** When the first of the newest Updates that all give one health was posted. */
const healthSince = (updates: MissionStatusInput['updates']) => {
  const changed = updates.findIndex(update => update.health !== updates[0]?.health)

  return updates.at(changed === -1 ? -1 : changed - 1)?.postedAt ?? null
}

const allDone = (completed: number) =>
  completed === 0 ? 'Every Task closed' : completed === 1 ? '1 Task done' : `All ${completed} Tasks done`

const progressed = ({ completed, total, waitingForRelease }: MissionStatusInput['tasks']) =>
  [
    total === 0 ? 'Every Task closed' : `${completed} of ${counted(total)} done`,
    ...(waitingForRelease === 0 ? [] : [`${waitingForRelease} waiting for a Release`])
  ].join(', ')

const enteredActive = ({ missionId, statusSince, tasks, work, updates, mayComplete }: MissionStatusInput): Entered => {
  const since = later(statusSince, work.since)

  if (work.kind === 'empty') return { kind: 'empty', word: 'No Tasks yet', since }

  if (work.kind === 'done')
    return {
      kind: 'ready-to-complete',
      word: 'Ready to complete',
      reason: allDone(tasks.completed),
      since,
      ...(mayComplete ? { action: { kind: 'complete', missionId } } : undefined)
    }

  const [latest] = updates
  const reason = progressed(tasks)

  return latest === undefined
    ? { kind: 'no-update', word: 'No update', reason, since }
    : { ...healthStatuses[latest.health], reason, since: later(since, healthSince(updates)) }
}

const entered = (mission: MissionStatusInput): Entered => {
  const { status, statusSince: since, tasks } = mission

  switch (status) {
    case 'canceled':
      return { kind: 'canceled', word: 'Canceled', since }
    case 'completed': {
      const reopened = tasks.total - tasks.completed

      return {
        kind: 'completed',
        word: 'Done',
        ...(reopened === 0 ? undefined : { reason: `${counted(reopened)} reopened` }),
        since
      }
    }

    case 'paused':
      return { kind: 'paused', word: 'Paused', since }
    case 'planned':
      return {
        kind: 'planned',
        word: 'Planned',
        ...(tasks.total === 0 ? undefined : { reason: counted(tasks.total) }),
        since
      }
    case 'active':
      return enteredActive(mission)
  }
}

/**
 * A Mission's projected status: its own status until it is active, then whether it has Tasks, whether completing it
 * would be accepted, and else the health its latest Update gives it (ADR-0117).
 */
export const projectMissionStatus = (mission: MissionStatusInput): ProjectedMission => {
  const status = entered(mission)
  const { completed, total, waitingForRelease } = mission.tasks
  const waits = mission.status === 'active' && mission.work.kind === 'open' && waitingForRelease > 0

  return {
    entity: 'mission',
    ...status,
    role: projectedStatusRoles.mission[status.kind],
    facts: { tasksDone: completed, tasksTotal: total, ...(waits ? { waitingForRelease } : undefined) }
  }
}
