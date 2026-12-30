import { branchBehindEvent } from '@kitman/core'

/** Recorded only by a Mission's completion; Event ingress refuses it from anywhere else. */
export const missionCompletedEvent = 'mission.completed'

/** Where `mission.completed` deduplication scopes start; ingress refuses them to any other Event. */
export const missionCompletedScope = 'mission_completed:'

/** Where `mission.completed` Event IDs start; ingress refuses them to any other Event. */
export const missionCompletedIdPrefix = 'mission-completed:'

/** Recorded only as a Mission's gate Task becomes ready; Event ingress refuses it from anywhere else. */
export const missionGateReadyEvent = 'mission.gate_ready'

export const missionGateReadyScope = 'mission_gate_ready:'

export const missionGateReadyIdPrefix = 'mission-gate-ready:'

/** Recorded as a Conductor Run of a Mission ends merged into the default branch. */
export const missionLandMergedEvent = 'mission.land_merged'

/** Who records an Event a PM drives on: Task Management, or Kitman's record of Releases and Deploys, or of Runs. */
export type PmEventProducer = 'task_management' | 'release_records' | 'run_records' | 'kitman_feedback'

type KitmanRecorded = {
  readonly producer: PmEventProducer
  /** Where its deduplication scopes start. */
  readonly scope: string
  /** Where its Event IDs start. */
  readonly idPrefix: string
}

const recordedBy = (eventType: string, producer: PmEventProducer): readonly [string, KitmanRecorded] => {
  const name = eventType.replace('.', '_')

  return [eventType, { producer, scope: `${name}:`, idPrefix: `${name.replaceAll('_', '-')}:` }]
}

/**
 * The Events a PM drives on that only Kitman records, from its own records, and the deduplication scopes and Event IDs
 * they start with; Event ingress refuses each from anywhere else, and its scopes and IDs to any other Event.
 */
export const kitmanRecordedPmEvents: ReadonlyMap<string, KitmanRecorded> = new Map([
  recordedBy('milestone.closed', 'task_management'),
  recordedBy('mission.status_changed', 'task_management'),
  recordedBy('mission.vision_changed', 'task_management'),
  recordedBy('mission.lead_changed', 'task_management'),
  recordedBy('mission.target_date_changed', 'task_management'),
  recordedBy('vision.status_changed', 'task_management'),
  recordedBy('vision.owner_changed', 'task_management'),
  recordedBy('vision.mission_accepted', 'task_management'),
  recordedBy('vision.shape_requested', 'task_management'),
  recordedBy('release.finished', 'release_records'),
  recordedBy('mission.deploy_finished', 'release_records'),
  recordedBy(missionLandMergedEvent, 'run_records'),
  recordedBy('feedback.fixed', 'kitman_feedback'),
  recordedBy(branchBehindEvent, 'run_records')
])

/** The deduplication scope and Event ID of one occurrence of a Kitman-recorded PM Event about `of`. */
export const pmEventKeys = (eventType: string, of: string, occurrence: string) => {
  const recorded = kitmanRecordedPmEvents.get(eventType)

  if (recorded === undefined) throw new Error(`${eventType} is not a Kitman-recorded PM Event`)

  return { scope: `${recorded.scope}${of}`, id: `${recorded.idPrefix}${of}:${occurrence}` }
}
