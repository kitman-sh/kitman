import * as Schema from 'effect/Schema'

/** What an Event names that its reader must be allowed to see, checked against the Run's Delivery Owner. */
export type EventSubjectKind = 'mission' | 'vision' | 'task' | 'run'

/**
 * One subject of a readable Event type: the key of the Event's correlation, or else its payload, that holds the
 * subject's id. With `drop`, a reader who may not see the subject gets the Event without those correlation and payload
 * fields; without it, the whole Event is skipped. With `each`, the key holds a list of ids, and a reader gets only the
 * ids it may see, with no sign of the others.
 */
export type EventSubject = {
  readonly kind: EventSubjectKind
  readonly key: string
  readonly drop?: readonly string[]
  readonly each?: true
  /** An Event that names no such subject is not checked for it; one that names it is. */
  readonly optional?: true
}

export type ReadableEventType = { readonly subjects: readonly EventSubject[] }

/** A Run in a Mission or Vision ended failed; only Kitman records it. */
export const runFailedEvent = 'run.failed'

/** A Run in a Mission or Vision completed partial, with why and the ChangeRequest it left open; only Kitman records it. */
export const runPartialEvent = 'run.partial'

/** A Question opened in a Run in a Mission or Vision; only Kitman records it. */
export const runQuestionAskedEvent = 'run.question_asked'

/** Nothing occupies a running Run any more, so nothing will move it; only Kitman records it. */
export const runIdleEvent = 'run.idle'

/** A Run reached a terminal status, correlated by its id and its parent or the Run that started it; only Kitman records it. */
export const runSettledEvent = 'run.settled'

/** A Question `openQuestion` opened was answered, defaulted or closed as no longer needed, correlated by its Run and any Mission a PM's Question names; only Kitman records it. */
export const questionSettledEvent = 'question.settled'

/** A person replied in the conversation of a Question, correlated by the Run that asked it and any Mission a PM's Question names; only Kitman records it. */
export const questionRepliedEvent = 'question.replied'

/** A person replied in the conversation of a PM's Proposal, correlated by the Run that authored it and its Vision; only Kitman records it. */
export const proposalRepliedEvent = 'proposal.replied'

/** A person's Decision settled while an owning PM was running to write it back; only Kitman records it. */
export const decisionRecordedEvent = 'decision.recorded'

const runInMission: readonly EventSubject[] = [
  { kind: 'run', key: 'runId' },
  { kind: 'mission', key: 'missionId', optional: true },
  { kind: 'vision', key: 'visionId', optional: true }
]

const mission: EventSubject = { kind: 'mission', key: 'missionId' }

/** A Mission's Vision, which a reader of the Mission who may not see the Vision is not told of. */
const missionVision: EventSubject = { kind: 'vision', key: 'visionId', drop: ['visionId'] }

const ofMission: ReadableEventType = { subjects: [mission, missionVision] }

const ofVision: ReadableEventType = { subjects: [{ kind: 'vision', key: 'visionId' }] }

const ofQuestion: readonly EventSubject[] = [
  { kind: 'run', key: 'runId' },
  { kind: 'mission', key: 'missionId', optional: true }
]

const ofProposal: readonly EventSubject[] = [
  { kind: 'run', key: 'runId' },
  { kind: 'vision', key: 'visionId', optional: true }
]

/** The Event types a Loop may read with `nextEvents`, each with the subjects its reader must see. */
const readableEventTypes = {
  'task.state_changed': {
    subjects: [
      { kind: 'task', key: 'taskId' },
      { kind: 'mission', key: 'missionId', drop: ['missionId'] },
      missionVision
    ]
  },
  'milestone.closed': ofMission,
  'release.finished': {
    subjects: [mission, { kind: 'run', key: 'runId' }, missionVision, { kind: 'task', key: 'taskIds', each: true }]
  },
  'mission.deploy_finished': { subjects: [mission, { kind: 'run', key: 'runId' }, missionVision] },
  'mission.land_merged': { subjects: [mission, { kind: 'run', key: 'runId' }, missionVision] },
  'feedback.fixed': { subjects: [mission, missionVision, { kind: 'task', key: 'blockerTaskId' }] },
  'mission.status_changed': ofMission,
  'mission.vision_changed': {
    subjects: [
      mission,
      { kind: 'vision', key: 'from', drop: ['from'] },
      { kind: 'vision', key: 'to', drop: ['to'] },
      { kind: 'vision', key: 'visionId', each: true }
    ]
  },
  'mission.lead_changed': ofMission,
  'mission.target_date_changed': ofMission,
  'mission.completed': ofMission,
  'mission.gate_ready': ofMission,
  'vision.status_changed': ofVision,
  'vision.owner_changed': ofVision,
  'vision.measure_moved': ofVision,
  'vision.shape_requested': ofVision,
  'vision.mission_accepted': { subjects: [{ kind: 'vision', key: 'visionId' }, mission] },
  [runFailedEvent]: { subjects: runInMission },
  [runPartialEvent]: { subjects: runInMission },
  [runQuestionAskedEvent]: { subjects: runInMission },
  [runIdleEvent]: { subjects: runInMission },
  [runSettledEvent]: { subjects: [{ kind: 'run', key: 'runId' }] },
  [questionSettledEvent]: { subjects: ofQuestion },
  [questionRepliedEvent]: { subjects: ofQuestion },
  [proposalRepliedEvent]: { subjects: ofProposal },
  [decisionRecordedEvent]: {
    subjects: [
      { kind: 'mission', key: 'missionId', optional: true },
      { kind: 'vision', key: 'visionId', optional: true }
    ]
  }
} satisfies Record<string, ReadableEventType>

export type ReadableEventTypeName = keyof typeof readableEventTypes

/** Every Event type a Loop, or a Mission's activity, may read. */
// SAFETY: the keys of a constant object literal are exactly its own.
export const readableEventTypeNames = Object.keys(readableEventTypes) as readonly ReadableEventTypeName[]

export const isReadableEventType = (type: string): type is ReadableEventTypeName => registry.has(type)

const registry = new Map<string, ReadableEventType>(Object.entries(readableEventTypes))

/** How a readable Event type is checked against its reader, or nothing for a type no reader is registered for. */
export const readableEventType = (type: string) => registry.get(type)

/** The correlation keys `nextEvents` may narrow by; an Event correlated to several of one key holds them as a list. */
export const eventCorrelationKeys = ['missionId', 'visionId', 'parentRunId', 'startedByRunId', 'runId'] as const

export type EventCorrelation = { readonly [Key in (typeof eventCorrelationKeys)[number]]?: string }

/** `nextEvents` was asked for an Event type no reader is registered for. */
export class UnsupportedEventType extends Schema.TaggedError<UnsupportedEventType>()('UnsupportedEventType', {
  eventType: Schema.String
}) {
  override get message() {
    return `A Loop cannot read "${this.eventType}" Events: only ${[...registry.keys()].join(', ')} are readable`
  }
}

/** The first type of `types` that is not readable, if any. */
export const unsupportedEventType = (types: readonly string[]) => types.find(type => !registry.has(type))

/** The registration name of an open `nextEvents` wait, which any readable Event it correlates with wakes. */
export const nextEventsWait = 'events.next'
