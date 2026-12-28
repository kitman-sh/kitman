import {
  action,
  DraftUpdateRequest,
  leavingSteers,
  MissionHealth,
  type MissionStanding,
  missionStanding,
  type MissionWork,
  type MissionWorkTask,
  missionWork,
  projectActivity,
  type RecordedEvent,
  step,
  type StepFailed
} from '@kitman-sh/sdk/loop'
import * as Arr from 'effect/Array'
import * as Effect from 'effect/Effect'
import { flow } from 'effect/Function'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { type ComputedHealth, healthOf, healthWords, nextHealthChange } from './mission-health'
import { posted, written, writtenFromOf } from './mission-update'
import { deadlineDue } from './pm-deadline'
import { clipped } from './pm-reason'

/** The longest note Kitman keeps. */
const noteChars = 10_000

/** The longest done report, which leaves room for the note it goes after. */
const reportChars = 9_000

/** What had the PM look at its Mission's health: an Event it handled, or the time health was due to change. */
export type ReportCause =
  | { readonly _tag: 'Event'; readonly event: RecordedEvent }
  | { readonly _tag: 'Time'; readonly due: string }

/** What this Run knows of its Mission's reported health between Events. */
export type Reporting = {
  /** When time alone would next change the health, for the next read of Events to wait until. */
  until?: string | undefined
  /** This Run's last draft: a person who discards it removes its record, but it was reported. */
  drafted?: { readonly updateId: string; readonly health: MissionHealth }
  /** A health change not drafted, tried again at each Event, without writing it again when it was written. */
  refused?: {
    readonly health: MissionHealth
    readonly update?: typeof Written.Type | undefined
    readonly reason: string
  }
}

const lastReported = ({ reported }: MissionStanding, { drafted }: Reporting) =>
  drafted === undefined || drafted.updateId === reported?.updateId ? reported?.health : drafted.health

/**
 * What the Child Run knows as it starts. A health that already differs from the reported one, or from on track when none
 * was, is due at once, as is a deadline Question: its target date may have passed while no PM ran.
 */
export const startReporting = (standing: MissionStanding): Reporting => ({
  until:
    healthOf(standing).health === (standing.reported?.health ?? 'on_track') && !deadlineDue(standing)
      ? nextHealthChange(standing)
      : standing.at
})

type Outcome = {
  readonly heading: string
  readonly line: string
  /** Why the PM parked it, after the line. */
  readonly note?: string
}

const released = 'Released'

const landed = 'Done, not released'

const unknown = 'Done, release unknown'

const notDone = 'Not done'

const headings = [released, landed, unknown, notDone]

const outcomeOf = (task: MissionWorkTask): Outcome => {
  if (task.stateCategory === 'canceled' || task.stateCategory === 'duplicate')
    return { heading: notDone, line: task.stateCategory }

  if (task.stateCategory !== 'completed')
    return task.parked === undefined
      ? { heading: notDone, line: `still in ${task.stateCategory}` }
      : {
          heading: notDone,
          line: 'parked by the PM',
          ...(task.parked.note === undefined ? undefined : { note: task.parked.note.replace(/\s+/gu, ' ').trim() })
        }

  if (task.delivery === undefined) return { heading: landed, line: 'completed with no change to release' }

  switch (task.delivery) {
    case 'released':
      return {
        heading: released,
        line: task.releaseTags.length === 0 ? 'released' : `released in ${task.releaseTags.join(', ')}`
      }
    case 'reverted':
      return { heading: notDone, line: 'its change was reverted' }
    case 'unreleased':
      return { heading: landed, line: 'landed, unreleased' }
    case 'unknown':
      return { heading: unknown, line: 'landed; Kitman cannot tell whether a Release has it' }
  }
}

type Reported = { readonly task: MissionWorkTask; readonly outcome: Outcome }

const cut = (note: string, longest: number) =>
  note.length <= longest ? note : `${note.slice(0, longest - 1).trimEnd()}…`

const reasonOf = ({ line, note }: Outcome, longestNote: number) =>
  note === undefined ? line : `${line}: ${cut(note, longestNote)}`

const nameOf = ({ key, title, withheld }: MissionWorkTask) =>
  withheld === true ? `${key} (in a private Team)` : `${key} ${title}`

type Lines = (tasks: readonly Reported[], longestNote: number) => readonly string[]

const byName: Lines = (tasks, longestNote) =>
  tasks.map(({ task, outcome }) => `${nameOf(task)}: ${reasonOf(outcome, longestNote)}`)

const byKey: Lines = (tasks, longestNote) =>
  tasks.map(({ task, outcome }) => `${task.key}: ${reasonOf(outcome, longestNote)}`)

const byReason: Lines = (tasks, longestNote) =>
  Object.entries(Arr.groupBy(tasks, ({ outcome }) => reasonOf(outcome, longestNote))).map(
    ([reason, alike]) => `${alike.map(({ task }) => task.key).join(', ')}: ${reason}`
  )

const underHeadings = (
  tasks: readonly Reported[],
  sectionOf: (heading: string, under: readonly Reported[]) => string
) =>
  headings.flatMap(heading => {
    const under = tasks.filter(({ outcome }) => outcome.heading === heading)

    return under.length === 0 ? [] : [sectionOf(heading, under)]
  })

/**
 * Every Task of a done Mission as released, done but not released, or not done, each with its Release or its reason.
 * Where that is too long it gives up titles, then a line per Task, then the ends of the PM's notes, but no Task; a
 * Mission with too many to name at all says so and counts them.
 */
export const doneReport = ({ tasks }: MissionWork) => {
  const reported = tasks.map((task): Reported => ({ task, outcome: outcomeOf(task) }))

  for (const longestNote of [Number.POSITIVE_INFINITY, 1000, 300, 80])
    for (const linesOf of [byName, byKey, byReason]) {
      const report = underHeadings(
        reported,
        (heading, under) => `${heading}:\n- ${linesOf(under, longestNote).join('\n- ')}`
      ).join('\n\n')

      if (report.length <= reportChars) return report
    }

  return [
    `Its ${tasks.length} Tasks are too many to name here.`,
    ...underHeadings(reported, (heading, under) => `${heading}: ${under.length}`)
  ].join('\n')
}

/** The note with the report whole after it, the note cut where both do not fit. */
export const withReport = (note: string, report: string) =>
  report === '' ? note : `${cut(note, noteChars - report.length - 2)}\n\n${report}`

const text = flow(Schema.decodeUnknownOption(Schema.String), Option.getOrUndefined)

/** What the PM reports whatever the health: a Milestone that closed, or its Mission done, with the done report. */
const occasionOf = (key: string, missionId: string, cause: ReportCause, handledUntil: string | undefined) =>
  Effect.gen(function* () {
    if (cause._tag === 'Time') return undefined
    const { type, data, occurredAt } = cause.event

    if (type !== 'milestone.closed' && type !== 'mission.completed') return undefined

    if (type === 'milestone.closed' && handledUntil !== undefined && Date.parse(occurredAt) < Date.parse(handledUntil))
      return undefined

    const work = yield* missionWork(`work:${key}`, missionId)

    if (type === 'mission.completed') return { why: 'Its Mission completed', report: doneReport(work) }

    const milestoneId = text(data.milestoneId)
    const milestone = work.milestones.find(found => found.id === milestoneId)

    return { why: `Milestone ${milestone?.name ?? milestoneId ?? ''} closed`.replace(/\s+/gu, ' '), report: '' }
  })

const sentence = (words: string) => `${words.charAt(0).toUpperCase()}${words.slice(1)}.`

const Written = Schema.Struct({ note: Schema.String, writtenFrom: DraftUpdateRequest.fields.writtenFrom })

const Drafted = Schema.TaggedStruct('Drafted', { draftId: Schema.String })

const Refused = Schema.TaggedStruct('Refused', {
  reason: Schema.String,
  /** The Update Kitman refused; left out when its activity could not be read to write one. */
  update: Schema.optional(Written)
})

/** The writer's Update, or one in Kitman's own words when the writer gives none. */
const writtenUpdate = (missionId: string, { health, reason }: ComputedHealth, occasion: string | undefined) => {
  const own = [...(occasion === undefined ? [] : [occasion]), `It is ${healthWords[health]}: ${reason}.`].join(' ')

  return projectActivity('activity', { missionId }).pipe(
    Effect.flatMap(read => {
      const writtenFrom = writtenFromOf(read)

      // A steer is for the PM, whose next read of Events finds it still queued.
      return leavingSteers(written({ read, health, healthReason: reason, occasion })).pipe(
        Effect.map(update => ({ note: update.note, writtenFrom })),
        Effect.catchTags({
          StepFailed: () => Effect.succeed({ note: own, writtenFrom }),
          OutputInvalid: () => Effect.succeed({ note: own, writtenFrom })
        })
      )
    })
  )
}

/**
 * Writes and drafts one Update. It is named by its cause, not its turn: a Run moved to a newer version reads its Events
 * again in other batches, and must not take the draft of another cause for this one's.
 */
export const reported = step('reported', {
  payload: {
    cause: Schema.String,
    missionId: Schema.String,
    draftKey: Schema.String,
    health: MissionHealth,
    reason: Schema.String,
    occasion: Schema.optional(Schema.String),
    /** The done report, kept whole after the note. */
    report: Schema.String,
    /** An Update already written, which Kitman refused to draft. */
    update: Schema.optional(Written)
  },
  success: Schema.Union([Drafted, Refused]),
  key: ({ cause }) => cause,
  run: ({ missionId, draftKey, health, reason, occasion, report, update: refused }) =>
    Effect.gen(function* () {
      const update = refused ?? (yield* writtenUpdate(missionId, { health, reason }, occasion))

      return yield* posted({
        missionId,
        health,
        note: withReport(update.note, report),
        writtenFrom: update.writtenFrom,
        draftKey
      }).pipe(
        Effect.map(({ draftId }) => Drafted.make({ draftId })),
        Effect.catchTag('StepFailed', failed => Effect.succeed(Refused.make({ reason: failed.reason, update })))
      )
    }).pipe(
      Effect.catchTag('StepFailed', failed =>
        Effect.succeed(Refused.make({ reason: `its activity could not be read: ${failed.reason}` }))
      )
    )
})

const notDrafted = (key: string, missionId: string, at: string, reason: string) =>
  action(`update_not_drafted:${key}`, {
    v: 1,
    at,
    kind: 'update_not_drafted',
    subject: { type: 'mission', id: missionId },
    reason: clipped(`Not drafted: ${reason}`)
  })

const causeAt = (cause: ReportCause) => (cause._tag === 'Event' ? cause.event.occurredAt : cause.due)

/** Reads the Mission's standing for `reportHealth`; undefined, with `update_not_drafted` journaled, when it cannot be read. */
export const standingToReport = (key: string, missionId: string, cause: ReportCause, reporting: Reporting) =>
  missionStanding(`standing:${key}`, missionId).pipe(
    Effect.catchTag('StepFailed', (failed: StepFailed) =>
      Effect.gen(function* () {
        // A time already past would have the next read of Events return at once, again and again.
        reporting.until = undefined

        yield* notDrafted(key, missionId, causeAt(cause), `its standing could not be read: ${failed.reason}`)

        return undefined
      })
    )
  )

/**
 * Computes the Mission's health from the standing just read and drafts an Update with it when it differs from the last
 * the PM reported, when a Milestone closed, and when the Mission completed, journaling `update_drafted`, or
 * `update_not_drafted` with why not, when that differs from the last time. The draft is keyed by its cause, so a PM
 * Run that handles the same Event again finds the draft it made; a health that changed since is then due at once. It
 * leaves in `reporting` when time alone changes the health next.
 */
export const reportHealth = (
  key: string,
  missionId: string,
  standing: MissionStanding,
  cause: ReportCause,
  reporting: Reporting
) =>
  Effect.gen(function* () {
    const computed = healthOf(standing)
    const { health, reason } = computed
    const last = lastReported(standing, reporting)

    reporting.until = nextHealthChange(standing)

    const occasion = yield* occasionOf(key, missionId, cause, standing.handledUntil)

    if (reporting.refused?.health !== health) delete reporting.refused

    if (health === last && occasion === undefined) return

    const moved =
      health === last
        ? []
        : [
            last === undefined
              ? `first health reported, ${healthWords[health]}: ${reason}`
              : `health moved from ${healthWords[last]} to ${healthWords[health]}: ${reason}`
          ]

    const why = clipped(sentence([...(occasion === undefined ? [] : [occasion.why]), ...moved].join('; ')))
    const refusedBefore = occasion === undefined ? reporting.refused : undefined
    const at = cause._tag === 'Event' ? cause.event.occurredAt : standing.at

    const draft = yield* reported({
      cause: key,
      missionId,
      draftKey: cause._tag === 'Event' ? `${cause.event.sequence}:${cause.event.type}` : `time:${cause.due}`,
      health,
      reason,
      occasion: occasion === undefined ? undefined : `${occasion.why}.`,
      report: occasion?.report ?? '',
      update: refusedBefore?.update
    })

    if (draft._tag === 'Refused') {
      if (occasion === undefined) reporting.refused = { health, update: draft.update, reason: draft.reason }

      if (draft.reason === refusedBefore?.reason) return

      return yield* notDrafted(key, missionId, at, `${draft.reason}: ${why}`)
    }

    delete reporting.refused

    if (health !== last) {
      const now = yield* missionStanding(`standing:${key}:drafted`, missionId).pipe(
        Effect.catchTag('StepFailed', () => Effect.undefined)
      )

      // An earlier PM Run's draft for this Event stands; the change of health since is due at once, under its own key.
      if (now !== undefined && now.reported?.updateId !== draft.draftId) {
        reporting.until = now.at

        return
      }
    }

    reporting.drafted = { updateId: draft.draftId, health }

    yield* action(`update_drafted:${key}`, {
      v: 1,
      at,
      kind: 'update_drafted',
      subject: { type: 'update', id: draft.draftId },
      reason: why
    })
  }).pipe(
    Effect.catchTag('StepFailed', failed =>
      notDrafted(key, missionId, causeAt(cause), `its Tasks could not be read: ${failed.reason}`)
    )
  )
