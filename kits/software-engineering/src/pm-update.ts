import {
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
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import { flow } from 'effect/Function'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { Activity } from 'effect/workflow'
import { type ComputedHealth, healthOf, healthWords, needingPersonReason, nextHealthChange } from './mission-health'
import { posted, written, writtenFromOf } from './mission-update'
import { action, refusedCause } from './pm-action'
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
  /** When to look at the health next with no Event: time alone changes it then, or a read that failed is tried again. */
  until?: string | undefined
  /** This Run's last draft: a person who discards it removes its record, but it was reported. */
  drafted?: {
    readonly updateId: string
    readonly health: MissionHealth
    /** The read after it failed, so it may be an earlier PM Run's, with another health; the next standing tells. */
    readonly unconfirmed?: true
  }
  /** A health change not drafted, tried again at each Event, without writing it again when it was written. */
  refused?: {
    readonly health: MissionHealth
    readonly update?: typeof Written.Type | undefined
    readonly reason: string
  }
  /** Why the standing could not be read the last time, until it can. */
  unread?: string
  /** The sorted Task ids needing a person that this Run last reported, so a move from parked to needing a person is reported once. */
  needingPerson?: string
  /** The Milestones that closed while the standing could not be read, each with its key. */
  missed?: readonly { readonly key: string; readonly cause: ReportCause }[]
}

const needingKey = (standing: MissionStanding) =>
  (standing.needingPerson ?? [])
    .map(task => task.id)
    .toSorted()
    .join(',')

const readAgainMillis = 60 * 60 * 1000

const readAgainAfter = (iso: string) => new Date(Date.parse(iso) + readAgainMillis).toISOString()

export const earliest = (one: string | undefined, other: string | undefined) =>
  one === undefined || (other !== undefined && Date.parse(other) < Date.parse(one)) ? other : one

const lastReported = ({ reported }: MissionStanding, { drafted }: Reporting) =>
  drafted === undefined || drafted.updateId === reported?.updateId ? reported?.health : drafted.health

/** When to look at the health next with no Event, within the hour while the last draft is unconfirmed. */
const nextLook = (standing: MissionStanding, { drafted }: Reporting) =>
  earliest(nextHealthChange(standing), drafted?.unconfirmed === true ? readAgainAfter(standing.at) : undefined)

/** Takes an unconfirmed draft's health from the standing, and forgets a draft that is not the one reported. */
const confirmDrafted = ({ reported }: MissionStanding, reporting: Reporting) => {
  const { drafted } = reporting

  if (drafted?.unconfirmed !== true) return

  if (reported?.updateId === drafted.updateId) reporting.drafted = reported
  else delete reporting.drafted
}

/**
 * What the Child Run knows as it starts. A health that already differs from the reported one, or from on track when none
 * was, is due at once, as is a deadline Question: its target date may have passed while no PM ran.
 */
export const startReporting = (standing: MissionStanding): Reporting => ({
  until:
    healthOf(standing).health === (standing.reported?.health ?? 'on_track') &&
    needingKey(standing) === '' &&
    !deadlineDue(standing)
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
export const doneReport = ({ tasks, omittedTasks = 0 }: MissionWork) => {
  const reported = tasks.map((task): Reported => ({ task, outcome: outcomeOf(task) }))

  for (const longestNote of omittedTasks > 0 ? [] : [Number.POSITIVE_INFINITY, 1000, 300, 80])
    for (const linesOf of [byName, byKey, byReason]) {
      const report = underHeadings(
        reported,
        (heading, under) => `${heading}:\n- ${linesOf(under, longestNote).join('\n- ')}`
      ).join('\n\n')

      if (report.length <= reportChars) return report
    }

  return [
    `Its ${tasks.length + omittedTasks} Tasks are too many to name here.`,
    ...underHeadings(reported, (heading, under) => `${heading}: ${under.length}`),
    ...(omittedTasks > 0 ? [`Too many to read: ${omittedTasks}`] : [])
  ].join('\n')
}

/** The note with the report whole after it, the note cut where both do not fit. */
export const withReport = (note: string, report: string) =>
  report === '' ? note : `${cut(note, noteChars - report.length - 2)}\n\n${report}`

const text = flow(Schema.decodeUnknownOption(Schema.String), Option.getOrUndefined)

type Occasion = {
  readonly why: string
  readonly report: string
  /** Why it names no Tasks and no Milestone; left out when they were read. */
  readonly unread?: string
}

/** What the PM reports whatever the health: a Milestone that closed, or its Mission done, with the done report. */
const occasionOf = (key: string, missionId: string, cause: ReportCause, handledUntil: string | undefined) =>
  Effect.gen(function* () {
    if (cause._tag === 'Time') return undefined
    const { type, data, occurredAt } = cause.event

    if (type !== 'milestone.closed' && type !== 'mission.completed') return undefined

    if (type === 'milestone.closed' && handledUntil !== undefined && Date.parse(occurredAt) < Date.parse(handledUntil))
      return undefined

    const work = yield* missionWork(`work:${key}`, missionId).pipe(
      Effect.catchTag('StepFailed', ({ reason }) =>
        Effect.succeed({ unread: `its Tasks could not be read: ${reason}` })
      )
    )

    if ('unread' in work)
      return type === 'mission.completed'
        ? { why: 'Its Mission completed', report: 'Its Tasks could not be read, so none is named here.', ...work }
        : { why: 'A Milestone closed', report: '', ...work }

    if (type === 'mission.completed') return { why: 'Its Mission completed', report: doneReport(work) }

    const milestoneId = text(data.milestoneId)
    const milestone = work.milestones.find(found => found.id === milestoneId)

    return { why: `Milestone ${milestone?.name ?? milestoneId ?? ''} closed`.replace(/\s+/gu, ' '), report: '' }
  })

const capitalized = (words: string) => `${words.charAt(0).toUpperCase()}${words.slice(1)}`

const Written = Schema.Struct({ note: Schema.String, writtenFrom: DraftUpdateRequest.fields.writtenFrom })

const Drafted = Schema.TaggedStruct('Drafted', {
  draftId: Schema.String,
  /** Why it was written without the Mission's activity; left out when that was read. */
  unread: Schema.optional(Schema.String)
})

const Refused = Schema.TaggedStruct('Refused', {
  reason: Schema.String,
  /** The Update Kitman refused; left out when its activity could not be read to write one. */
  update: Schema.optional(Written)
})

type WrittenUpdate =
  | { readonly update: typeof Written.Type; readonly unread?: string }
  | { readonly update?: undefined; readonly unread: string }

/**
 * The writer's Update, or one in Kitman's own words when the writer gives none. Without the activity it is also in
 * Kitman's own words, and there is one only for an occasion, which no later Event would report.
 */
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
    }),
    Effect.map((update): WrittenUpdate => ({ update })),
    Effect.catchTag('StepFailed', failed => {
      const unread = `its activity could not be read: ${failed.reason}`

      return Effect.succeed<WrittenUpdate>(
        occasion === undefined
          ? { unread }
          : { update: { note: own, writtenFrom: { runs: 0, taskChanges: 0 } }, unread }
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
      const { update, unread }: WrittenUpdate =
        refused === undefined ? yield* writtenUpdate(missionId, { health, reason }, occasion) : { update: refused }

      if (update === undefined) return Refused.make({ reason: unread })

      return yield* posted({
        missionId,
        health,
        note: withReport(update.note, report),
        writtenFrom: update.writtenFrom,
        draftKey
      }).pipe(
        Effect.map(({ draftId }) => Drafted.make({ draftId, unread })),
        Effect.catchTag('StepFailed', failed => Effect.succeed(Refused.make({ reason: failed.reason, update })))
      )
    })
})

const readNow = (key: string) =>
  Activity.make({
    name: `now:${key}`,
    success: Schema.String,
    execute: Effect.map(DateTime.now, DateTime.formatIso)
  })

const isEvent = (cause: ReportCause | undefined, type: string) => cause?._tag === 'Event' && cause.event.type === type

/**
 * Reads the Mission's standing for `reportHealth`, with no `cause` as the Run starts. When it cannot be read it is
 * undefined, and is read again at the next Event or within the hour; `update_not_drafted` is journaled when the reason
 * differs from the last time or an occasion goes unreported. A Milestone that closed meanwhile is left in `reporting`.
 */
export const standingToReport = (
  key: string,
  missionId: string,
  cause: ReportCause | undefined,
  reporting: Reporting
) =>
  missionStanding(`standing:${key}`, missionId).pipe(
    Effect.tap(standing =>
      Effect.sync(() => {
        delete reporting.unread
        confirmDrafted(standing, reporting)
      })
    ),
    Effect.catchTag('StepFailed', ({ reason }: StepFailed) =>
      Effect.gen(function* () {
        const now = yield* readNow(key)
        const milestoneClosed = isEvent(cause, 'milestone.closed')
        const known = reporting.unread === reason

        reporting.until = readAgainAfter(now)
        reporting.unread = reason

        if (cause !== undefined && milestoneClosed) reporting.missed = [...(reporting.missed ?? []), { key, cause }]

        if (!known || milestoneClosed || isEvent(cause, 'mission.completed'))
          yield* action(`update_not_drafted:${key}:standing`, {
            v: 1,
            at: cause?._tag === 'Event' ? cause.event.occurredAt : now,
            kind: 'update_not_drafted',
            subject: { type: 'mission', id: missionId },
            fact: {
              kind: 'update_not_drafted',
              missionId,
              cause: refusedCause({ reason }),
              detail: 'its standing could not be read'
            }
          })

        return undefined
      })
    )
  )

/**
 * Computes the Mission's health from the standing just read and drafts an Update with it when it differs from the last
 * the PM reported, when a Milestone closed, and when the Mission completed, journaling `update_drafted`, or
 * `update_not_drafted` with why not, when that differs from the last time. The draft is keyed by its cause, so a PM
 * Run that handles the same Event again finds the draft it made; a health that changed since is then due at once. It
 * leaves in `reporting` when to look at the health next with no Event.
 */
const reportCause = (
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

    reporting.until = nextLook(standing, reporting)

    const occasion: Occasion | undefined = yield* occasionOf(key, missionId, cause, standing.handledUntil)

    if (reporting.refused?.health !== health) delete reporting.refused

    const needing = needingKey(standing)
    const needingTasks = standing.needingPerson ?? []
    const newlyNeeding = needing !== '' && needing !== (reporting.needingPerson ?? '')

    if (health === last && occasion === undefined && !newlyNeeding) {
      if (needing === '') delete reporting.needingPerson

      return
    }

    const reportReason =
      newlyNeeding && health === 'off_track' && needingTasks.length > 0
        ? `${reason}; ${needingPersonReason(needingTasks)}`
        : reason

    const moved =
      health === last && !newlyNeeding
        ? []
        : [
            last === undefined
              ? `first health reported, ${healthWords[health]}: ${reportReason}`
              : health === last
                ? `health remains ${healthWords[health]}: ${reportReason}`
                : `health moved from ${healthWords[last]} to ${healthWords[health]}: ${reportReason}`
          ]

    const why = clipped(`${capitalized([...(occasion === undefined ? [] : [occasion.why]), ...moved].join('; '))}.`)
    const refusedBefore = occasion === undefined ? reporting.refused : undefined
    const at = cause._tag === 'Event' ? cause.event.occurredAt : standing.at

    const draft = yield* reported({
      cause: key,
      missionId,
      draftKey: cause._tag === 'Event' ? `${cause.event.sequence}:${cause.event.type}` : `time:${cause.due}`,
      health,
      reason: reportReason,
      occasion: occasion === undefined ? undefined : `${occasion.why}.`,
      report: occasion?.report ?? '',
      update: refusedBefore?.update
    })

    if (draft._tag === 'Refused') {
      if (occasion === undefined) reporting.refused = { health, update: draft.update, reason: draft.reason }

      if (draft.update === undefined) reporting.until = earliest(reporting.until, readAgainAfter(standing.at))

      if (draft.reason === refusedBefore?.reason) return

      return yield* action(`update_not_drafted:${key}`, {
        v: 1,
        at,
        kind: 'update_not_drafted',
        subject: { type: 'mission', id: missionId },
        fact: { kind: 'update_not_drafted', missionId, health, cause: refusedCause(draft), detail: why }
      })
    }

    delete reporting.refused

    const now =
      health === last
        ? undefined
        : yield* missionStanding(`standing:${key}:drafted`, missionId).pipe(
            Effect.catchTag('StepFailed', failed =>
              Effect.succeed({ unconfirmed: `whether it has this health could not be read: ${failed.reason}` })
            )
          )

    const unconfirmed = now !== undefined && 'unconfirmed' in now ? now.unconfirmed : undefined

    // An earlier PM Run's draft for this Event stands; the change of health since is due at once, under its own key.
    if (now !== undefined && !('unconfirmed' in now) && now.reported?.updateId !== draft.draftId) {
      reporting.until = now.at

      return
    }

    const stillUnconfirmed = unconfirmed !== undefined || (now === undefined && reporting.drafted?.unconfirmed === true)

    reporting.drafted = {
      updateId: draft.draftId,
      health,
      ...(stillUnconfirmed ? { unconfirmed: true } : undefined)
    }

    if (needing === '') delete reporting.needingPerson
    else reporting.needingPerson = needing

    reporting.until = nextLook(standing, reporting)

    yield* action(`update_drafted:${key}`, {
      v: 1,
      at,
      kind: 'update_drafted',
      subject: { type: 'update', id: draft.draftId },
      fact: {
        kind: 'update_drafted',
        missionId,
        updateId: draft.draftId,
        health,
        detail: clipped(
          [
            why,
            ...[occasion?.unread, draft.unread, unconfirmed].flatMap(unread =>
              unread === undefined ? [] : [capitalized(unread)]
            )
          ].join(' ')
        )
      }
    })
  })

/** Reports the health as `reportCause` does, first for each Milestone that closed while the standing could not be read. */
export const reportHealth = (
  key: string,
  missionId: string,
  standing: MissionStanding,
  cause: ReportCause,
  reporting: Reporting
) =>
  Effect.gen(function* () {
    const missed = reporting.missed ?? []

    delete reporting.missed

    for (const { key, cause } of missed) yield* reportCause(key, missionId, standing, cause, reporting)

    yield* reportCause(key, missionId, standing, cause, reporting)
  })
