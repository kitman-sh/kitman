import { createTasks, defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { reviewTickets, ScopedTickets, TicketConcern } from './plan-review'

export const FileTasksInput = Schema.Struct({
  tickets: ScopedTickets.annotateKey({
    description: 'The tickets to file, each with its title, body, Promise, Out of scope and Acceptance Criteria.'
  }),
  projectId: Schema.optional(Schema.String).annotate({
    description: "The Project the Tasks land in; the Project of the Run's Task when left out."
  }),
  repoBindingId: Schema.optional(Schema.String).annotate({
    description: 'The repository the tickets are checked against, and filed for unless a ticket names its own.'
  })
})

const Output = Schema.Struct({
  tasks: Schema.Array(Schema.Struct({ key: Schema.String, taskId: Schema.String })).annotate({
    description: "The Task filed for each ticket, by the ticket's key; none when the review has concerns."
  }),
  concerns: Schema.Array(TicketConcern).annotate({
    description: 'What to revise before starting it again, each by its ticket.'
  })
})

/**
 * Files tickets as Tasks, with their blockers as dependencies, when the plan reviewer has no concerns about them; with
 * concerns it files none and returns them. Another Loop's "File as Tasks" offer starts it.
 */
export default defineLoop({
  id: 'file-tasks',
  version: '2.3.0',
  intent: {
    goal: "File the tickets it was given as Tasks with their blockers, or return the plan reviewer's concerns and file none.",
    doneWhen: ["The Output's `concerns` is empty, or its `tasks` is empty."]
  },
  title: 'File Tasks',
  description: 'Files reviewed tickets as Tasks, with their blockers as dependencies.',
  input: FileTasksInput,
  output: Output,
  agents: { 'plan-reviewer': 'plan-reviewer' },
  checkout: 'read',
  capabilities: ['agent_work', 'create_tasks'],
  run: input =>
    Effect.gen(function* () {
      const { projectId, repoBindingId } = input

      const tickets =
        repoBindingId === undefined
          ? input.tickets
          : input.tickets.map(ticket => ({ ...ticket, repoBindingId: ticket.repoBindingId ?? repoBindingId }))

      const concerns = tickets.length === 0 ? [] : yield* reviewTickets('plan-review', tickets)

      if (concerns.length > 0) return { tasks: [], concerns }

      const { tasks } = yield* createTasks('tasks', {
        tickets,
        planReviewed: true,
        ...(projectId === undefined ? undefined : { projectId })
      })

      return { tasks, concerns }
    })
})
