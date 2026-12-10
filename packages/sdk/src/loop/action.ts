import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Activity } from 'effect/workflow'
import { namedActivity, StepFailed, takeStep } from './steps'

/** What a PM's action is about. */
export const ActionSubjectType = Schema.Literals([
  'mission',
  'vision',
  'task',
  'run',
  'question',
  'proposal',
  'update',
  'release'
])

export type ActionSubjectType = typeof ActionSubjectType.Type

/** Version 1 of an action journal entry; a later version adds fields and keeps these. */
export const ActionEntry = Schema.Struct({
  v: Schema.Literal(1),
  /** When it happened, as ISO 8601. */
  at: Schema.String,
  /** What was done, such as `child_started`. */
  kind: Schema.String,
  subject: Schema.Struct({ type: ActionSubjectType, id: Schema.String }),
  /** Why, in a sentence a person reads. */
  reason: Schema.String
})

export type ActionEntry = typeof ActionEntry.Type

/** An action to journal; `at` is when the Step first runs when left out. */
export type ActionRequest = Omit<ActionEntry, 'at'> & { readonly at?: string }

/**
 * Journals what a Loop did as a typed entry of kind `action`, named `action/<name>`, and returns it. A replay returns
 * the journaled entry, so its `at` stays the first execution's.
 */
export const action = (name: string, entry: ActionRequest) =>
  takeStep(name, 'action', undefined, step =>
    namedActivity(
      Activity.make({
        name: `action/${step}`,
        success: ActionEntry,
        error: StepFailed,
        execute: Effect.map(
          entry.at === undefined ? Effect.map(DateTime.now, DateTime.formatIso) : Effect.succeed(entry.at),
          (at): ActionEntry => ({ v: 1, at, kind: entry.kind, subject: entry.subject, reason: entry.reason })
        )
      })
    )
  )

const isJournaledAction = Schema.is(Schema.TaggedStruct('Success', { value: ActionEntry }))

/** The action entries a Run's journal holds, by Step name, in journal order. */
export const actionsOfJournal = (activities: { readonly [key: string]: Schema.Json }) => {
  const actions: { readonly step: string; readonly entry: ActionEntry }[] = []

  for (const [key, recorded] of Object.entries(activities)) {
    const step = /^action\/(.+)\/\d+$/u.exec(key)?.[1]

    if (step !== undefined && isJournaledAction(recorded)) actions.push({ step, entry: recorded.value })
  }

  return actions
}
