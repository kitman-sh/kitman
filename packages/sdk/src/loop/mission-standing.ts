import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { cutText, fitByCutting, jsonBytes, leadingWithin, resultMaxBytes } from './fit'
import { defineStep } from './host-step'

export const MissionHealth = Schema.Literals(['on_track', 'at_risk', 'off_track'])

export type MissionHealth = typeof MissionHealth.Type

const OfMission = { missionId: Schema.String }

/** The facts a Mission's health is computed from, over all its Tasks, whoever may read them. */
export const MissionStanding = Schema.Struct({
  /** When Kitman read it. */
  at: Schema.String,
  status: Schema.String,
  targetDate: Schema.optionalKey(Schema.String),
  /** Its Tasks not completed, canceled or duplicate. */
  openTasks: Schema.Int,
  /** Its Tasks with the "Parked by PM" Label. `key` is the id of one someone who may read the calling Run may not read. */
  parked: Schema.Array(Schema.Struct({ id: Schema.String, key: Schema.String })),
  /**
   * Its open Tasks blocked by a Kitman bug whose Feedback could not be delivered, so they need a person.
   * `key` is the id of one someone who may read the calling Run may not read.
   */
  needingPerson: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String, key: Schema.String, reason: Schema.String }))
  ),
  /**
   * The median milliseconds from a Task's latest move into a pickup state to its completion, over the Mission's
   * completed Tasks, and, when they give none, over those completed since it became active in the Teams of its open Tasks.
   */
  leadTimes: Schema.Struct({ mission: Schema.optionalKey(Schema.Int), teams: Schema.optionalKey(Schema.Int) }),
  /** The latest Update a PM Run drafted for it, posted or not. */
  reported: Schema.optionalKey(Schema.Struct({ updateId: Schema.String, health: MissionHealth })),
  /** When the Loop version the Run was moved from last read Events; left out when it never moved. */
  handledUntil: Schema.optionalKey(Schema.String),
  /** A PM asked about its present target date, in this Run or an earlier one, and the Question was not canceled. */
  deadlineAsked: Schema.optionalKey(Schema.Literal(true)),
  /** The latest Question answered with a new target date that no PM Run carried out yet. */
  unappliedMove: Schema.optionalKey(Schema.String)
})

export type MissionStanding = typeof MissionStanding.Type

export const MissionStandingStep = defineStep({
  id: 'missionStanding',
  kind: 'mission_standing',
  capability: 'read_mission',
  request: Schema.Struct(OfMission),
  result: MissionStanding,
  double: () =>
    Effect.succeed({
      at: '1970-01-01T00:00:00.000Z',
      status: 'active',
      openTasks: 0,
      parked: [],
      leadTimes: {},
      reported: { updateId: 'update', health: 'on_track' as const }
    })
})

/** A Task of the Mission as its done report names it. */
export const MissionWorkTask = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  title: Schema.String,
  /** Its state's category, such as `completed`, `canceled` or `duplicate`. */
  stateCategory: Schema.String,
  /**
   * How the changes it merged stand, whoever may see them; left out when it merged none. `unknown` when Kitman cannot
   * tell whether a Release has one.
   */
  delivery: Schema.optionalKey(Schema.Literals(['unreleased', 'unknown', 'released', 'reverted'])),
  /** The tags of the full Releases its changes are in, but those of a Team someone who may read the calling Run may not. */
  releaseTags: Schema.Array(Schema.String),
  /** The PM parked it, with the note it gave when Kitman has it. */
  parked: Schema.optionalKey(Schema.Struct({ note: Schema.optionalKey(Schema.String) })),
  /** Someone who may read the calling Run may not read its Team: its key and title are its id, and its tags and note are left out. */
  withheld: Schema.optionalKey(Schema.Literal(true))
})

export type MissionWorkTask = typeof MissionWorkTask.Type

export const MissionWork = Schema.Struct({
  tasks: Schema.Array(MissionWorkTask),
  milestones: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  /** How many more Tasks it has than fit here; left out when `tasks` has them all. */
  omittedTasks: Schema.optionalKey(Schema.Int)
})

export type MissionWork = typeof MissionWork.Type

const withTexts =
  ({ title, note }: { readonly title: number; readonly note: number }) =>
  (work: MissionWork): MissionWork => ({
    ...work,
    tasks: work.tasks.map(task => ({
      ...task,
      title: cutText(task.title, title),
      ...(task.parked?.note === undefined
        ? undefined
        : { parked: note === 0 ? {} : { note: cutText(task.parked.note, note) } })
    }))
  })

const shortestTexts = { title: 40, note: 0 }

const shorterTexts = [{ title: 200, note: 300 }, { title: 80, note: 80 }, shortestTexts]

const asManyAsFit = (work: MissionWork): MissionWork => {
  const short = withTexts(shortestTexts)(work)
  const around = jsonBytes({ ...short, tasks: [], omittedTasks: Number.MAX_SAFE_INTEGER })
  const { kept } = leadingWithin(short.tasks, resultMaxBytes - around)

  return { ...short, tasks: kept, omittedTasks: work.tasks.length - kept.length }
}

export const MissionWorkStep = defineStep({
  id: 'missionWork',
  kind: 'mission_work',
  capability: 'read_mission',
  request: Schema.Struct(OfMission),
  result: MissionWork,
  fit: work => fitByCutting(work, [...shorterTexts.map(withTexts), asManyAsFit]),
  double: () => Effect.succeed({ tasks: [], milestones: [] })
})

/**
 * Reads the facts a Mission's health is computed from, and the health its PM last reported. A Mission the Run's Delivery
 * Owner cannot see fails with `not_found`.
 */
export const missionStanding = (name: string, missionId: string) => MissionStandingStep.step(name, { missionId })

/** Reads every Task of a Mission, released, landed or not done, with its Milestones; refused as `missionStanding` is. */
export const missionWork = (name: string, missionId: string) => MissionWorkStep.step(name, { missionId })
