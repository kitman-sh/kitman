import * as Schema from 'effect/Schema'

/** What an Event names that its reader must be allowed to see, checked against the Run's Delivery Owner. */
export type EventSubjectKind = 'mission' | 'vision' | 'task' | 'run'

/**
 * One subject of a readable Event type: the key of the Event's correlation, or else its payload, that holds the
 * subject's id. With `drop`, a reader who may not see the subject gets the Event without those payload fields;
 * without it, the whole Event is skipped.
 */
export type EventSubject = {
  readonly kind: EventSubjectKind
  readonly key: string
  readonly drop?: readonly string[]
  /** An Event that names no such subject is not checked for it; one that names it is. */
  readonly optional?: true
}

export type ReadableEventType = { readonly subjects: readonly EventSubject[] }

/** A Run in a Mission or Vision ended failed; only Kitman records it. */
export const runFailedEvent = 'run.failed'

/** A Question opened in a Run in a Mission or Vision; only Kitman records it. */
export const runQuestionAskedEvent = 'run.question_asked'

const runInMission: readonly EventSubject[] = [
  { kind: 'run', key: 'runId' },
  { kind: 'mission', key: 'missionId', optional: true },
  { kind: 'vision', key: 'visionId', optional: true }
]

/** The Event types a Loop may read with `nextEvents`, each with the subjects its reader must see. */
const readableEventTypes = {
  'task.state_changed': { subjects: [{ kind: 'task', key: 'taskId' }] },
  [runFailedEvent]: { subjects: runInMission },
  [runQuestionAskedEvent]: { subjects: runInMission }
} satisfies Record<string, ReadableEventType>

const registry = new Map<string, ReadableEventType>(Object.entries(readableEventTypes))

/** How a readable Event type is checked against its reader, or nothing for a type no reader is registered for. */
export const readableEventType = (type: string) => registry.get(type)

/** The correlation keys `nextEvents` may narrow by. */
export const eventCorrelationKeys = ['missionId', 'visionId', 'parentRunId'] as const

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
