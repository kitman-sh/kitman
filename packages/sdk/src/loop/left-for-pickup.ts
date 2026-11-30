import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { createTasks } from './activities'
import { PlanTicket } from './plan'
import { step } from './step'

/** Leaves Tasks filed with `builds`, which pickup passes over, for pickup to start. */
export const leftForPickup = step('leftForPickup', {
  payload: {
    tickets: Schema.Array(PlanTicket),
    projectId: Schema.optional(Schema.String).annotate({ description: 'The Project the Tasks are in.' })
  },
  run: ({ tickets, projectId }) =>
    Effect.asVoid(
      createTasks('release-tasks', {
        tickets,
        releases: true,
        ...(projectId === undefined ? undefined : { projectId })
      })
    )
})
