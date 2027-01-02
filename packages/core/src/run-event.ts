import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { EntityRef } from './entity-ref'
import { RunActorRef } from './run'

export const runEventTypes = [
  'run.paused',
  'run.resumed',
  'run.recovered',
  'run.closed',
  'run.update_draft_discarded'
] as const

export type RunEventType = (typeof runEventTypes)[number]

export const isRunEventType = Schema.is(Schema.Literals(runEventTypes))

/** Something a Run recorded of itself; `unknown` is a type this Kitman does not know. */
export const ShownRunEvent = Schema.Struct({
  id: Id,
  type: Schema.Literals([...runEventTypes, 'unknown']),
  actor: Schema.optionalKey(RunActorRef),
  occurredAt: Timestamp,
  refs: Schema.Array(EntityRef)
})

export type ShownRunEvent = typeof ShownRunEvent.Type
