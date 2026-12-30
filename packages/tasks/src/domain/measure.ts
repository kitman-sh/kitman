import * as Schema from 'effect/Schema'
import * as SchemaTransformation from 'effect/SchemaTransformation'
import { RecordedActor } from './actor'
import { MeasureId, VisionId } from './ids'

export const MeasureDirection = Schema.Literals(['up', 'down'])

export type MeasureDirection = typeof MeasureDirection.Type

/** The measures Kitman records itself from its own data. */
export const CatalogMeasureKey = Schema.Literals(['build_finish_rate', 'task_lead_time', 'open_bugs', 'released_tasks'])

export type CatalogMeasureKey = typeof CatalogMeasureKey.Type

/** Who records a measure's values: anyone who can see its Vision, or Kitman from its catalog. */
export const MeasureSource = Schema.Union([Schema.Literal('recorded'), CatalogMeasureKey])

export type MeasureSource = typeof MeasureSource.Type

/** Why a measure shows no value: `MeasureNoValue` in `@kitman/core`, which the domain may not import. */
export const MeasureNoValue = Schema.Literals(['unrecorded', 'no_change', 'awaiting_schedule', 'overdue', 'hidden'])

export type MeasureNoValue = typeof MeasureNoValue.Type

export const MeasureName = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(120))

export const MeasureNumber = Schema.Finite

const CalendarTime = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/i

const isCalendarTime = (given: string) => {
  const match = CalendarTime.exec(given)

  if (match === null) return false

  const [year, month, day, hour, minute, second, offsetHours, offsetMinutes] = match
    .slice(1)
    .map(part => (part === undefined ? 0 : Number(part)))

  const leap = (year ?? 0) % 4 === 0 && ((year ?? 0) % 100 !== 0 || (year ?? 0) % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][(month ?? 0) - 1] ?? 0

  return (
    (day ?? 0) >= 1 &&
    (day ?? 0) <= days &&
    (hour ?? 0) <= 23 &&
    (minute ?? 0) <= 59 &&
    (second ?? 0) <= 59 &&
    (offsetHours ?? 0) <= 23 &&
    (offsetMinutes ?? 0) <= 59
  )
}

/** An RFC 3339 time with its zone that names a day and time a calendar has, as a value's `at`. */
export const MeasureTime = Schema.String.check(
  Schema.makeFilter(isCalendarTime, { expected: 'an RFC 3339 date-time with a zone' })
).pipe(Schema.decodeTo(Schema.Date, SchemaTransformation.dateFromString))

/** A number a Vision tracks toward a target. */
export class Measure extends Schema.Class<Measure>('Measure')({
  id: MeasureId,
  visionId: VisionId,
  name: MeasureName,
  unit: Schema.String,
  direction: MeasureDirection,
  target: MeasureNumber,
  baseline: Schema.optionalKey(MeasureNumber),
  source: MeasureSource,
  /** A catalog measure's window in seconds; none counts from when its Vision last became active. */
  windowSeconds: Schema.optionalKey(Schema.Int),
  /** The Schedule on which Kitman records a catalog measure; none records when its data or population changes. */
  recordScheduleId: Schema.optionalKey(Schema.String)
}) {}

/** A value of a measure as at `at`, kept with when and by whom it was recorded. */
export const MeasureValue = Schema.Struct({
  value: MeasureNumber,
  at: Schema.Date,
  recordedAt: Schema.Date,
  recorder: RecordedActor
})

export type MeasureValue = typeof MeasureValue.Type

/** Where a value sorts among its measure's values: by `at`, then recorded time, then the order it was recorded in. */
export type MeasureOrder = Pick<MeasureValue, 'at' | 'recordedAt'> & { readonly sequence: number }

export type MeasureMovement = {
  readonly previous: number
  readonly value: number
  readonly moved: 'toward' | 'away'
  readonly onTarget: boolean
}

export const recordingOrder = (a: MeasureOrder, b: MeasureOrder) =>
  a.at.getTime() - b.at.getTime() || a.recordedAt.getTime() - b.recordedAt.getTime() || a.sequence - b.sequence

const better = (direction: MeasureDirection, value: number, than: number) =>
  direction === 'up' ? value > than : value < than

export const meetsTarget = (measure: Pick<Measure, 'direction' | 'target'>, value: number) =>
  value === measure.target || better(measure.direction, value, measure.target)

type Ordered = Pick<MeasureValue, 'value'> & MeasureOrder

/**
 * How `added` moved the measure from `newestKept`, the newest value kept before it: only when `added` sorts after it
 * and differs from it.
 */
export const movementOf = (
  measure: Pick<Measure, 'direction' | 'target'>,
  newestKept: Ordered | undefined,
  added: Ordered
): MeasureMovement | undefined => {
  const predecessor = newestKept

  if (predecessor === undefined || recordingOrder(predecessor, added) > 0 || predecessor.value === added.value)
    return undefined

  return {
    previous: predecessor.value,
    value: added.value,
    moved: better(measure.direction, added.value, predecessor.value) ? 'toward' : 'away',
    onTarget: meetsTarget(measure, added.value)
  }
}

export class MeasureNotFound extends Schema.TaggedError<MeasureNotFound>()('MeasureNotFound', {
  measureId: Schema.String
}) {
  override get message() {
    return 'Measure not found'
  }
}

export class MeasureNameTaken extends Schema.TaggedError<MeasureNameTaken>()('MeasureNameTaken', {
  measureName: Schema.String
}) {
  override get message() {
    return 'The Vision already has a measure with this name'
  }
}

export class MeasuresNotAllowed extends Schema.TaggedError<MeasuresNotAllowed>()('MeasuresNotAllowed', {
  visionId: Schema.String
}) {
  override get message() {
    return "Only the Vision's owner or a Workspace admin can change its measures"
  }
}

export class CatalogMeasureRecorded extends Schema.TaggedError<CatalogMeasureRecorded>()('CatalogMeasureRecorded', {
  measureId: Schema.String
}) {
  override get message() {
    return 'Kitman records this catalog measure itself'
  }
}

export class MeasureValueInFuture extends Schema.TaggedError<MeasureValueInFuture>()('MeasureValueInFuture', {
  measureId: Schema.String
}) {
  override get message() {
    return 'A value cannot be dated in the future'
  }
}
