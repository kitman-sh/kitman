import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { createTasks } from './activities'
import { gateTicketKey, PlanTicket } from './plan'
import { step } from './step'

/** The tickets to file, the gate ticket held. */
export const withHeldGate = (tickets: readonly PlanTicket[]) =>
  tickets.map(ticket => (ticket.key === gateTicketKey ? { ...ticket, hold: true } : ticket))

/** Leaves Tasks filed with `builds`, which pickup passes over, for pickup to start; the gate ticket's stays held. */
export const leftForPickup = step('leftForPickup', {
  payload: {
    tickets: Schema.Array(PlanTicket),
    missionId: Schema.optional(Schema.String).annotate({ description: 'The Mission the Tasks are in.' })
  },
  run: ({ tickets, missionId }) =>
    Effect.asVoid(
      createTasks('release-tasks', {
        tickets: withHeldGate(tickets),
        releases: true,
        ...(missionId === undefined ? undefined : { missionId })
      })
    )
})
