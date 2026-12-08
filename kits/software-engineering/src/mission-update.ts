import {
  agent,
  defineLoop,
  draftUpdate,
  DraftUpdateRequest,
  projectActivity,
  ProjectActivityResult,
  step
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

const writer = agent('writer')

const Health = Schema.Literals(['on_track', 'at_risk', 'off_track'])

const Input = Schema.Struct({
  missionId: Schema.String.annotate({ description: 'The Mission to draft an Update for.' })
})

const Output = Schema.Struct({
  draftId: Schema.optional(Schema.String).annotate({
    description: 'Left out when nothing happened since the last Update, so there was nothing to draft.'
  }),
  health: Schema.optional(Health).annotate({
    description: 'The health the draft gives the Mission: on track, at risk or off track.'
  })
})

const Written = Schema.Struct({
  /** How the Mission is going, judged from its Runs and Task changes. */
  health: Health,
  /** The Update for people to read: what moved, what is stuck and what comes next. */
  note: Schema.String,
  /** Why the health differs from the last Update's, naming the Runs or Tasks that moved it. */
  healthReason: Schema.optional(Schema.String)
})

const label = { on_track: 'on track', at_risk: 'at risk', off_track: 'off track' } as const

const day = (iso: string) =>
  new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })

const prompt = (read: ProjectActivityResult) =>
  [
    `Write a Mission Update for ${read.mission.name} from what happened ${read.since === undefined ? 'so far' : `since its last Update on ${day(read.since)}`}.`,
    '```json',
    JSON.stringify({ health: read.health, runs: read.runs, taskChanges: read.taskChanges }, null, 2),
    '```',
    'Say in a few short paragraphs what moved, what is stuck and what comes next, naming Tasks by key. Suggest a health: on_track, at_risk or off_track.',
    ...(read.health === undefined
      ? []
      : [
          `The last Update said ${read.health}. If your health differs, give in healthReason one sentence on why, naming the Runs or Tasks that moved it.`
        ]),
    'A person reviews and posts it, so claim nothing the Runs and Task changes do not show.'
  ].join('\n')

/** The note, opening with why the health moved when it did. */
const noteOf = (read: ProjectActivityResult, written: typeof Written.Type) => {
  if (read.health === undefined || read.health === written.health) return written.note

  const moved = `Health moved from ${label[read.health]} to ${label[written.health]}`

  return `${written.healthReason === undefined ? `${moved}.` : `${moved}: ${written.healthReason}`}\n\n${written.note}`
}

const Update = Schema.Struct({
  health: Health,
  /** The note as it is drafted, opening with why the health moved when it did. */
  note: Schema.String
})

/** The writer's Update from what the Mission's Runs and Task changes show. The Loop that uses it names a `writer`. */
export const written = step('written', {
  payload: { read: ProjectActivityResult },
  success: Update,
  run: ({ read }) =>
    Effect.map(writer('write', { prompt: prompt(read), output: Written }), written => ({
      health: written.health,
      note: noteOf(read, written)
    }))
})

/** Drafts the Update for the Mission's lead, its Vision's owner or the person who asked, whoever is first to see the Mission; it replaces this Run's unposted draft. */
export const posted = step('posted', {
  payload: DraftUpdateRequest,
  success: Schema.Struct({ draftId: Schema.String }),
  run: request => Effect.map(draftUpdate('draft', request), draft => ({ draftId: draft.id }))
})

/**
 * Reads a Mission's Runs and Task changes since its latest Update, as the person who asked, and drafts the next Update
 * into the Inbox of the first of the Mission's lead, its Vision's owner and that person who can see the Mission. It
 * never posts one: only a person can approve it. With nothing new it
 * drafts nothing. A Team that wants one every week schedules it in its own Kit with the Mission's id as input.
 */
export default defineLoop({
  id: 'mission-update',
  version: '3.1.0',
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

      const update = yield* written({ read })

      const { draftId } = yield* posted({
        missionId,
        ...update,
        writtenFrom: {
          runs: read.runs.length,
          taskChanges: read.taskChanges.length,
          ...(read.since === undefined ? undefined : { since: read.since })
        }
      })

      return { draftId, health: update.health }
    })
})
