import { agentWork, defineLoop, draftUpdate, projectActivity, type ProjectActivityResult } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

const Health = Schema.Literals(['on_track', 'at_risk', 'off_track'])

const Input = Schema.Struct({ projectId: Schema.String })

const Output = Schema.Struct({
  /** Left out when nothing happened since the last Update, so there was nothing to draft. */
  draftId: Schema.optional(Schema.String),
  health: Schema.optional(Health)
})

const Written = Schema.Struct({
  /** How the Project is going, judged from its Runs and Task changes. */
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
    `Write a Project Update for ${read.project.name} from what happened ${read.since === undefined ? 'so far' : `since its last Update on ${day(read.since)}`}.`,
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

/**
 * Reads a Project's Runs and Task changes since its latest Update, as the person who asked, and drafts the next Update
 * into that person's Inbox, replacing their unposted draft. It never posts one: only a person can. With nothing new it
 * drafts nothing. A Team that wants one every week schedules it in its own Kit with the Project's id as input.
 */
export default defineLoop({
  id: 'project-update',
  version: '2.0.1',
  title: 'Project update',
  input: Input,
  output: Output,
  agents: { writer: 'writer' },
  checkout: 'none',
  capabilities: ['read_project', 'agent_work', 'draft_update'],
  run: ({ projectId }) =>
    Effect.gen(function* () {
      const read = yield* projectActivity('read', { projectId })

      if (read.runs.length === 0 && read.taskChanges.length === 0) return {}

      const written = yield* agentWork('write', { agent: 'writer', prompt: prompt(read), output: Written })

      const draft = yield* draftUpdate('draft', {
        projectId,
        health: written.health,
        note: noteOf(read, written),
        writtenFrom: {
          runs: read.runs.length,
          taskChanges: read.taskChanges.length,
          ...(read.since === undefined ? undefined : { since: read.since })
        }
      })

      return { draftId: draft.id, health: written.health }
    })
})
