import {
  action,
  DraftUpdateRequest,
  MissionHealth,
  type MissionStanding,
  missionStanding,
  type MissionWork,
  type MissionWorkTask,
  missionWork,
  projectActivity,
  type RecordedEvent,
  step
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import { flow } from 'effect/Function'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { type ComputedHealth, healthOf, healthWords, nextHealthChange } from './mission-health'
import { posted, written, writtenFromOf } from './mission-update'
import { clipped } from './pm-reason'

/** The longest note Kitman keeps. */
const noteChars = 10_000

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
  /** A health change Kitman refused to draft, tried again at each Event without writing it again. */
  refused?: { readonly health: MissionHealth; readonly update: typeof Written.Type; readonly reason: string }
}

const lastReported = ({ reported }: MissionStanding, { drafted }: Reporting) =>
  drafted === undefined || drafted.updateId === reported?.updateId ? reported?.health : drafted.health

/**
 * Reads the Mission's standing as its Child Run starts. A health that already differs from the reported one, or from on
 * track when none was, is due at once: its target date may have passed while no PM ran.
 */
export const startReporting = (missionId: string) =>
  Effect.map(missionStanding('standing:start', missionId), (standing): Reporting => ({
    until:
      healthOf(standing).health === (standing.reported?.health ?? 'on_track') ? nextHealthChange(standing) : standing.at
  }))

type Outcome = { readonly heading: string; readonly line: string }

const released = 'Released'

const landed = 'Done, not released'

const notDone = 'Not done'

const headings = [released, landed, notDone]

const parkedReason = ({ note }: NonNullable<MissionWorkTask['parked']>) =>
  note === undefined ? 'parked by the PM' : `parked by the PM: ${note.replace(/\s+/gu, ' ').trim()}`

const outcomeOf = (task: MissionWorkTask): Outcome => {
  if (task.stateCategory === 'canceled' || task.stateCategory === 'duplicate')
    return { heading: notDone, line: task.stateCategory }

  if (task.stateCategory !== 'completed')
    return {
      heading: notDone,
      line: task.parked === undefined ? `still in ${task.stateCategory}` : parkedReason(task.parked)
    }

  switch (task.delivery) {
    case 'released':
      return {
        heading: released,
        line: task.releaseTags.length === 0 ? 'released' : `released in ${task.releaseTags.join(', ')}`
      }
    case 'reverted':
      return { heading: notDone, line: 'its change was reverted' }
    case undefined:
      return { heading: landed, line: 'completed with no change to release' }
    default:
      return { heading: landed, line: 'landed, unreleased' }
  }
}

const reportWith = (tasks: MissionWork['tasks'], lineOf: (task: MissionWorkTask, outcome: Outcome) => string) => {
  const outcomes = tasks.map(task => ({ task, outcome: outcomeOf(task) }))

  return headings
    .flatMap(heading => {
      const under = outcomes.filter(({ outcome }) => outcome.heading === heading)

      return under.length === 0
        ? []
        : [`${heading}:\n${under.map(({ task, outcome }) => `- ${lineOf(task, outcome)}`).join('\n')}`]
    })
    .join('\n\n')
}

const nameOf = ({ key, title, withheld }: MissionWorkTask) =>
  withheld === true ? `${key} (in a private Team)` : `${key} ${title}`

/** Every Task of a done Mission as released, done but not released, or not done, each with its Release or its reason. */
export const doneReport = ({ tasks }: MissionWork) => {
  const full = reportWith(tasks, (task, { line }) => `${nameOf(task)}: ${line}`)

  return full.length <= noteChars ? full : reportWith(tasks, (task, { line }) => `${task.key}: ${line.slice(0, 40)}`)
}

/** The note with the report whole after it, the note cut where both do not fit. */
export const withReport = (note: string, report: string) => {
  if (report === '') return note
  const room = noteChars - report.length - 2

  if (note.length <= room) return `${note}\n\n${report}`

  return room <= 1 ? report.slice(0, noteChars) : `${note.slice(0, room - 1).trimEnd()}…\n\n${report}`
}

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

const Refused = Schema.TaggedStruct('Refused', { reason: Schema.String, update: Written })

/** The writer's Update, or one in Kitman's own words when it cannot be written. */
const writtenUpdate = (missionId: string, { health, reason }: ComputedHealth, occasion: string | undefined) => {
  const own = [...(occasion === undefined ? [] : [occasion]), `It is ${healthWords[health]}: ${reason}.`].join(' ')

  return projectActivity('activity', { missionId }).pipe(
    Effect.flatMap(read => {
      const writtenFrom = writtenFromOf(read)

      return written({ read, health, healthReason: reason, occasion }).pipe(
        Effect.map(update => ({ note: update.note, writtenFrom })),
        Effect.catchTags({
          StepFailed: () => Effect.succeed({ note: own, writtenFrom }),
          OutputInvalid: () => Effect.succeed({ note: own, writtenFrom })
        })
      )
    }),
    Effect.catchTag('StepFailed', () => Effect.succeed({ note: own, writtenFrom: { runs: 0, taskChanges: 0 } }))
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
    })
})

/**
 * Computes the Mission's health and drafts an Update with it when it differs from the last the PM reported, when a
 * Milestone closed, and when the Mission completed, journaling `update_drafted`, or `update_not_drafted` with
 * Kitman's refusal when it differs from the last one. The draft is keyed by its cause, so a PM Run that handles the same
 * Event again finds the draft it made. It leaves in `reporting` when time alone changes the health next.
 */
export const reportHealth = (key: string, missionId: string, cause: ReportCause, reporting: Reporting) =>
  Effect.gen(function* () {
    const standing = yield* missionStanding(`standing:${key}`, missionId)
    const computed = healthOf(standing)
    const { health, reason } = computed
    const last = lastReported(standing, reporting)
    const occasion = yield* occasionOf(key, missionId, cause, standing.handledUntil)

    reporting.until = nextHealthChange(standing)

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

      return yield* action(`update_not_drafted:${key}`, {
        v: 1,
        at,
        kind: 'update_not_drafted',
        subject: { type: 'mission', id: missionId },
        reason: clipped(`Not drafted: ${draft.reason}: ${why}`)
      })
    }

    delete reporting.refused
    reporting.drafted = { updateId: draft.draftId, health }

    yield* action(`update_drafted:${key}`, {
      v: 1,
      at,
      kind: 'update_drafted',
      subject: { type: 'update', id: draft.draftId },
      reason: why
    })
  })
