import * as Schema from 'effect/Schema'
import { Timestamp } from './common'
import { EntityRef } from './entity-ref'
import { readableEventTypeNames } from './event-reads'

/** An Event about a Mission, with what each id in `data` names. */
export const MissionActivityEvent = Schema.Struct({
  id: Schema.String,
  type: Schema.Literals(readableEventTypeNames),
  occurredAt: Timestamp,
  data: Schema.Record(Schema.String, Schema.Json),
  refs: Schema.Array(EntityRef)
})

export type MissionActivityEvent = typeof MissionActivityEvent.Type

/** The Events about a Mission its reader may see, newest first. */
export const MissionActivity = Schema.Struct({
  items: Schema.Array(MissionActivityEvent),
  nextCursor: Schema.optionalKey(Schema.String)
})

export type MissionActivity = typeof MissionActivity.Type
