import * as Schema from 'effect/Schema'
import type { CatalogMeasureKey, MeasureDirection } from './measure'

/** Each catalog measure's unit and which way is better, which a measure with its key takes, and what it counts. */
export const catalogMeasures: Readonly<
  Record<CatalogMeasureKey, { readonly unit: string; readonly direction: MeasureDirection; readonly counts: string }>
> = {
  build_finish_rate: {
    unit: '%',
    direction: 'up',
    counts:
      "Succeeded vs failed Builds of Tasks in this Vision's visible Missions in window (excluding partial and stopped Builds)."
  },
  task_lead_time: {
    unit: 'hours',
    direction: 'down',
    counts:
      "Median hours from latest pickup move to completion for Tasks in this Vision's visible Missions completed in window."
  },
  open_bugs: {
    unit: 'count',
    direction: 'down',
    counts: "Open Bug Tasks in this Vision's visible Missions (ignores window)."
  },
  released_tasks: {
    unit: 'count',
    direction: 'up',
    counts:
      "Tasks in this Vision's visible Missions shipped in a full Release in window (excluding prereleases) once every linked merged ChangeRequest is released."
  }
}

export const buildLoopId = 'build'

export const allCatalogMeasures: readonly CatalogMeasureKey[] = [
  'build_finish_rate',
  'task_lead_time',
  'open_bugs',
  'released_tasks'
]

/** A catalog measure's window: `auto` counts from when its Vision last became active, a duration what falls in it. */
export const MeasureWindow = Schema.Union([
  Schema.Literal('auto'),
  // window_seconds is a Postgres integer.
  Schema.Struct({ seconds: Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(2_147_483_647)) })
])

export type MeasureWindow = typeof MeasureWindow.Type

/**
 * A recording Schedule: five cron fields read in its time zone, as Kitman's Schedules take them. Kitman's Schedules
 * check each field's range and the zone when it is kept.
 */
export const MeasureSchedule = Schema.Struct({
  cron: Schema.String.check(Schema.isMaxLength(200), Schema.isPattern(new RegExp('^[0-9*,/-]+( [0-9*,/-]+){4}$', 'u'))),
  timezone: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))
})

export type MeasureSchedule = typeof MeasureSchedule.Type

export const sameMembers = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every(id => right.includes(id))

/** Where a window starts for a value at `at`; undefined counts everything. */
export const windowStart = (window: MeasureWindow, lastActivatedAt: Date | undefined, at: Date) =>
  window === 'auto' ? lastActivatedAt : new Date(at.getTime() - window.seconds * 1000)

const within = (start: Date | undefined, at: Date, time: Date) => (start === undefined || time >= start) && time <= at

/** How a Run ended, as `runDisplay` reads it; a partial or stopped Build counts toward neither. */
export type CatalogRun = {
  readonly outcome: 'succeeded' | 'failed' | 'partial' | 'stopped'
  readonly endedAt: Date
}

export type CatalogTask = {
  readonly isBug: boolean
  readonly stateCategory: string
  readonly completedAt?: Date | undefined
  /** When it last moved into a pickup state before it completed. */
  readonly pickedUpAt?: Date | undefined
}

/** A change of a Task's state as its history records it, with the state's category and pickup then. */
export type TaskMove = {
  readonly at: Date
  /** A Task's creation sets its first state, but is not a move into it. */
  readonly created: boolean
  readonly fromCategory?: string | undefined
  readonly toCategory: string
  readonly toPickup: boolean
}

const closedCategories: readonly string[] = ['completed', 'canceled', 'duplicate']

export const isClosedCategory = (category: string) => closedCategories.includes(category)

/**
 * The Task as it was at `at`, from its current state and its moves oldest first; none when it did not exist yet. A Task
 * whose history has no move after `at` is as it is now.
 */
export const taskAt = (
  current: { readonly isBug: boolean; readonly stateCategory: string; readonly completedAt?: Date | undefined },
  moves: readonly TaskMove[],
  at: Date
): CatalogTask | undefined => {
  const before = moves.filter(move => move.at <= at)
  const changedSince = before.length < moves.length

  const last = before.at(-1)

  if (changedSince && last === undefined) return undefined

  const stateCategory = changedSince && last !== undefined ? last.toCategory : current.stateCategory

  // A Task's completedAt moves on each move into a completed state, also from another one.
  const enteredCompleted = before.findLast(
    move => move.toCategory === 'completed' && move.fromCategory !== 'completed'
  )?.at

  const completedAt =
    stateCategory === 'completed' ? (enteredCompleted ?? (changedSince ? undefined : current.completedAt)) : undefined

  const pickedUpAt =
    completedAt === undefined
      ? undefined
      : before.findLast(move => !move.created && move.toPickup && move.at <= completedAt)?.at

  return { isBug: current.isBug, stateCategory, completedAt, pickedUpAt }
}

export type CatalogRelease = { readonly releasedAt: Date; readonly revertedAt?: Date | undefined }

/** A Mission or Team a catalog value was computed from, and whether it was private then. */
export type CatalogValueSource = { readonly kind: 'mission' | 'team'; readonly id: string; readonly private: boolean }

export type CatalogPopulation = {
  readonly builds: readonly CatalogRun[]
  readonly tasks: readonly CatalogTask[]
  readonly releases: readonly CatalogRelease[]
}

type Window = { readonly start: Date | undefined; readonly at: Date }

const hour = 60 * 60 * 1000

const median = (values: readonly number[]) => {
  const sorted = values.toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)

  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

/** The median milliseconds from pickup to completion over these Tasks; none when no one of them records both. */
export const medianLeadTime = (tasks: readonly CatalogTask[]) => {
  const times = tasks.flatMap(({ stateCategory, completedAt, pickedUpAt }) =>
    stateCategory === 'completed' && completedAt !== undefined && pickedUpAt !== undefined
      ? [completedAt.getTime() - pickedUpAt.getTime()]
      : []
  )

  return times.length === 0 ? undefined : median(times)
}

const compute: Record<CatalogMeasureKey, (population: CatalogPopulation, window: Window) => number | undefined> = {
  build_finish_rate: ({ builds }, { start, at }) => {
    const ended = builds.filter(
      run => (run.outcome === 'succeeded' || run.outcome === 'failed') && within(start, at, run.endedAt)
    )

    return ended.length === 0
      ? undefined
      : (ended.filter(run => run.outcome === 'succeeded').length / ended.length) * 100
  },
  task_lead_time: ({ tasks }, { start, at }) => {
    const leadTime = medianLeadTime(
      tasks.filter(task => task.completedAt !== undefined && within(start, at, task.completedAt))
    )

    return leadTime === undefined ? undefined : leadTime / hour
  },
  open_bugs: ({ tasks }) => tasks.filter(task => task.isBug && !isClosedCategory(task.stateCategory)).length,
  released_tasks: ({ releases }, { start, at }) =>
    releases.filter(row => (row.revertedAt === undefined || row.revertedAt > at) && within(start, at, row.releasedAt))
      .length
}

/** The catalog measure's value at `at` over its window, or undefined when it has nothing to record. */
export const catalogValue = (
  key: CatalogMeasureKey,
  population: CatalogPopulation,
  input: { readonly window: MeasureWindow; readonly lastActivatedAt?: Date | undefined; readonly at: Date }
) => compute[key](population, { start: windowStart(input.window, input.lastActivatedAt, input.at), at: input.at })

type OverdueInput = {
  readonly window: MeasureWindow
  readonly lastActivatedAt?: Date | undefined
  readonly addedAt: Date
  readonly at: Date
  /** Whether Kitman ever recomputed it, which records a count even of nothing. */
  readonly recomputed: boolean
}

const unrecordedTrigger = 'Kitman handled a change or Schedule fire for this measure, but recorded no value.'

/**
 * Why Kitman should have recorded a value of a catalog measure that has none, from what it counts since it was added
 * and its window opened; none when it need not have. It says nothing of what there was when an earlier trigger ran,
 * which is not known.
 */
export const catalogOverdueReason = (
  key: CatalogMeasureKey,
  population: CatalogPopulation,
  input: OverdueInput
): string | undefined => {
  const opened = windowStart(input.window, input.lastActivatedAt, input.at)
  const start = opened === undefined || input.addedAt > opened ? input.addedAt : opened
  const value = compute[key](population, { start, at: input.at })

  switch (key) {
    case 'build_finish_rate':
      return value === undefined
        ? undefined
        : "A finished Build of a Task in this Vision's visible Missions fell in the window, so a value should have been recorded."
    case 'task_lead_time':
      return value === undefined
        ? undefined
        : "A Task in this Vision's visible Missions with a pickup move completed in the window, so a value should have been recorded."
    case 'released_tasks':
      if (value !== undefined && value > 0)
        return "A full Release of a Task in this Vision's visible Missions fell in the window, so a value should have been recorded."

      return input.recomputed ? unrecordedTrigger : undefined
    case 'open_bugs':
      return input.recomputed ? unrecordedTrigger : undefined
  }
}

/** Whether Kitman should have recorded a value of a catalog measure that has none. */
export const catalogValueDue = (key: CatalogMeasureKey, population: CatalogPopulation, input: OverdueInput) =>
  catalogOverdueReason(key, population, input) !== undefined

export class CatalogMeasureFixed extends Schema.TaggedError<CatalogMeasureFixed>()('CatalogMeasureFixed', {
  measureId: Schema.optionalKey(Schema.String)
}) {
  override get message() {
    return "A catalog measure's unit and direction come from the catalog"
  }
}

export class MeasureNotCatalog extends Schema.TaggedError<MeasureNotCatalog>()('MeasureNotCatalog', {
  measureId: Schema.String
}) {
  override get message() {
    return 'Only a catalog measure has a window and a recording Schedule'
  }
}

export class MeasureScheduleInvalid extends Schema.TaggedError<MeasureScheduleInvalid>()('MeasureScheduleInvalid', {
  measureId: Schema.String
}) {
  override get message() {
    return 'A recording Schedule needs five cron fields, each within its range, and a known time zone'
  }
}

export class MeasureUnitMissing extends Schema.TaggedError<MeasureUnitMissing>()('MeasureUnitMissing', {}) {
  override get message() {
    return 'A recorded measure needs a unit and a direction'
  }
}
