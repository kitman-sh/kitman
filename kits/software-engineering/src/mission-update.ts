import {
  agent,
  defineLoop,
  draftUpdate,
  DraftUpdateRequest,
  MissionHealth,
  missionStanding,
  projectActivity,
  ProjectActivityResult,
  step
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { healthOf, healthWords } from './mission-health'

const writer = agent('writer')

const Input = Schema.Struct({
  missionId: Schema.String.annotate({ description: 'The Mission to draft an Update for.' })
})

const Output = Schema.Struct({
  draftId: Schema.optional(Schema.String).annotate({
    description: 'Left out when nothing happened since the last Update, so there was nothing to draft.'
  }),
  health: Schema.optional(MissionHealth).annotate({
    description:
      'The health the draft gives the Mission, computed from its target date, forecast and parked Tasks: on track, at risk or off track.'
  })
})

const Written = Schema.Struct({
  /** The Update for people to read: what moved, what is stuck and what comes next. */
  note: Schema.String
})

const WrittenFrom = {
  read: ProjectActivityResult,
  /** The Mission's health as Kitman computed it, and why; the writer changes neither. */
  health: MissionHealth,
  healthReason: Schema.String,
  /** What the Update is about besides its activity, such as a Milestone that closed. */
  occasion: Schema.optional(Schema.String)
}

type WrittenFrom = Schema.Struct<typeof WrittenFrom>['Type']

const day = (iso: string) =>
  new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })

const counted = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`

/** What the read left out, which the writer has to know it did not see. */
const leftOut = ({ omitted }: ProjectActivityResult) =>
  omitted === undefined
    ? []
    : [
        `There was more than fits here. Left out, all older: ${counted(omitted.runs, 'Run')}, ${counted(omitted.taskChanges, 'Task change')} and ${counted(omitted.entries, 'Transcript entry', 'Transcript entries')} of the Runs above. Do not write as if this were everything.`
      ]

const prompt = ({ read, health, healthReason, occasion }: WrittenFrom) =>
  [
    `Write a Mission Update for ${read.mission.name} from what happened ${read.since === undefined ? 'so far' : `since its last Update on ${day(read.since)}`}.`,
    ...(occasion === undefined ? [] : [occasion]),
    "Its Runs, each Run's Transcript entries and its Task changes, the newest first:",
    '```json',
    JSON.stringify({ runs: read.runs, taskChanges: read.taskChanges }, null, 2),
    '```',
    ...leftOut(read),
    'Say in a few short paragraphs what moved, what is stuck and what comes next, naming Tasks by key.',
    `Kitman computed its health, which the Update carries beside your note: ${healthWords[health]}, as ${healthReason}. Do not give another.`,
    'A person reviews and posts it, so claim nothing the Runs and Task changes do not show.'
  ].join('\n')

/** The note, opening with why the health moved when it did. */
const noteOf = ({ read, health, healthReason }: WrittenFrom, note: string) =>
  read.health === undefined || read.health === health
    ? note
    : `Health moved from ${healthWords[read.health]} to ${healthWords[health]}: ${healthReason}.\n\n${note}`

const Update = Schema.Struct({
  health: MissionHealth,
  /** The note as it is drafted, opening with why the health moved when it did. */
  note: Schema.String
})

/** The Update with the health given and the note its writer makes of the Mission's Runs and Task changes. The Loop that uses it names a `writer`. */
export const written = step('written', {
  payload: WrittenFrom,
  success: Update,
  run: from =>
    Effect.map(writer('write', { prompt: prompt(from), output: Written }), ({ note }) => ({
      health: from.health,
      note: noteOf(from, note)
    }))
})

/** What a draft says it was written from. */
export const writtenFromOf = (read: ProjectActivityResult): DraftUpdateRequest['writtenFrom'] => ({
  runs: read.runs.length,
  taskChanges: read.taskChanges.length,
  ...(read.since === undefined ? undefined : { since: read.since })
})

/** Drafts the Update for the Mission's lead, its Vision's owner or the person who asked, whoever is first to see the Mission; it replaces this Run's unposted draft. */
export const posted = step('posted', {
  payload: DraftUpdateRequest,
  success: Schema.Struct({ draftId: Schema.String }),
  run: request => Effect.map(draftUpdate('draft', request), draft => ({ draftId: draft.id }))
})

/**
 * Reads a Mission's Runs and Task changes since its latest Update, as the person who asked, and drafts the next Update,
 * with the health Kitman computes, into the Inbox of the first of the Mission's lead, its Vision's owner and that person who can see the Mission. It
 * never posts one: only a person can approve it. With nothing new it
 * drafts nothing. A Team that wants one every week schedules it in its own Kit with the Mission's id as input.
 */
export default defineLoop({
  id: 'mission-update',
  version: '4.0.0',
  intent: {
    goal: "Draft the Mission's next Update from its recent Runs and Task changes, for a person to post; draft nothing when nothing happened.",
    doneWhen: ['The Output has `draftId` and `health`, or neither because nothing happened since the last Update.']
  },
  title: 'Mission Update',
  description: "Drafts a Mission's next Update from its recent Runs and Task changes, for a person to post.",
  input: Input,
  output: Output,
  agents: { writer: 'writer' },
  checkout: 'none',
  capabilities: ['read_mission', 'agent_work', 'draft_update'],
  run: ({ missionId }) =>
    Effect.gen(function* () {
      const read = yield* projectActivity('read', { missionId })

      if (read.runs.length === 0 && read.taskChanges.length === 0) return {}

      const { health, reason } = healthOf(yield* missionStanding('standing', missionId))
      const update = yield* written({ read, health, healthReason: reason })

      const { draftId } = yield* posted({
        missionId,
        ...update,
        writtenFrom: writtenFromOf(read)
      })

      return { draftId, health: update.health }
    })
})
