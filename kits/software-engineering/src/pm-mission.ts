import { action, defineLoop, nextEvents, type RecordedEvent } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

/** The Events about its Mission a PM's Child Run reads. */
export const missionEventTypes = [
  'mission.status_changed',
  'mission.lead_changed',
  'mission.vision_changed',
  'mission.completed',
  'mission.gate_ready',
  'mission.deploy_finished',
  'milestone.closed',
  'release.finished',
  'task.state_changed',
  'feedback.fixed'
] as const

const Input = Schema.Struct({
  missionId: Schema.String.annotate({ description: 'The Mission this Child Run drives.' }),
  after: Schema.optional(Schema.Int).annotate({
    description: "The Event cursor its PM read up to when it started it; it reads its Mission's Events after it."
  })
})

const Output = Schema.Struct({
  missionId: Schema.String.annotate({ description: 'The Mission it drove.' }),
  status: Schema.Literal('completed').annotate({ description: 'It ends only once its Mission completed.' }),
  reason: Schema.String.annotate({ description: 'Why it ended.' })
})

/** Journals an Event the Child Run read, as an action about its Mission. */
const observed = (missionId: string, event: RecordedEvent) =>
  action(`event:${event.sequence}`, {
    v: 1,
    at: event.occurredAt,
    kind: event.type,
    subject: { type: 'mission', id: missionId },
    reason: `Read ${event.type}`
  })

/**
 * One Mission under a PM, as a Child Run of its PM Loop Run: it reads its Mission's Events and journals each as an
 * action, and ends once it has handled `mission.completed`. Pausing the Mission pauses it, with the Events it has not
 * read yet left for when it resumes.
 */
export default defineLoop({
  id: 'pm-mission',
  version: '1.0.0',
  title: 'PM Mission',
  description: "Drives one Mission for its PM, as a Child Run of the PM's Run, until the Mission completes.",
  intent: {
    goal: "Follow one Mission's Events for its PM until it completes.",
    doneWhen: ["The Output's `status` is `completed`, and its `reason` says it handled its Mission's completion."]
  },
  input: Input,
  output: Output,
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: input =>
    Effect.gen(function* () {
      const missionId = input.missionId
      let after = input.after ?? 0

      for (let round = 1; ; round++) {
        const read = yield* nextEvents(`events:${round}`, {
          types: missionEventTypes,
          correlate: { missionId },
          after
        })

        after = read.cursor

        for (const event of read.events) {
          yield* observed(missionId, event)

          if (event.type === 'mission.completed')
            return { missionId, status: 'completed' as const, reason: 'Its Mission completed' }
        }
      }
    })
})
