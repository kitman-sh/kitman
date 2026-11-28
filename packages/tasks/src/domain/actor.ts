import * as Schema from 'effect/Schema'

/** Who made a change, as Task management stores it: a person, an agent, or Kitman itself. */
export const RecordedActor = Schema.Struct({
  type: Schema.Literals(['human', 'agent', 'system']),
  id: Schema.String
})

export type RecordedActor = typeof RecordedActor.Type

/** Who is making a change; a tool a person set up acts on behalf of them. */
export const Actor = Schema.Struct({
  ...RecordedActor.fields,
  onBehalfOf: Schema.optionalKey(Schema.String)
})

export type Actor = typeof Actor.Type

export const recordedActor = (actor: Actor): RecordedActor => ({ type: actor.type, id: actor.id })
