import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { LoopOutcome } from './define'

/** One unit of a plan, which Implement now turns into a Task and builds. */
export const PlanTicket = Schema.Struct({
  /** Short and unique within the plan; blockers name it. */
  key: Schema.String,
  title: Schema.String,
  body: Schema.String,
  acceptanceCriteria: Schema.Array(Schema.String),
  /** What is true once the ticket is done, in one sentence. */
  promise: Schema.optional(Schema.String),
  /** The cases the ticket does not handle. */
  outOfScope: Schema.optional(Schema.Array(Schema.String)),
  /** The repository it changes; the Team's default when left out. */
  repoBindingId: Schema.optional(Schema.String),
  /** Keys of the tickets that must be built first. */
  blockedBy: Schema.Array(Schema.String),
  /** The kind of change; its Task gets the first Task Type with this Outcome. */
  outcome: Schema.optional(LoopOutcome)
})

export type PlanTicket = typeof PlanTicket.Type

const cycleMessage = (keys: readonly string[]) =>
  `These tickets block each other in a cycle, so none can start: ${keys.join(', ')}`

const ticketsProblem = (tickets: readonly PlanTicket[]) => {
  const keys = new Set<string>()

  for (const ticket of tickets) {
    if (keys.has(ticket.key)) return `Two tickets have the key "${ticket.key}"`
    keys.add(ticket.key)
  }

  for (const ticket of tickets)
    for (const blocker of ticket.blockedBy)
      if (!keys.has(blocker)) return `Ticket "${ticket.key}" is blocked by "${blocker}", which is not a ticket`

  const { blocked } = wavesOf(tickets)

  return blocked.length === 0 ? undefined : cycleMessage(blocked)
}

/** `PlanTickets` of a ticket that asks more than `PlanTicket`, such as a required Promise. */
export const planTicketsOf = <Ticket extends Schema.Codec<PlanTicket, unknown>>(ticket: Ticket) =>
  Schema.Array(ticket).check(Schema.makeFilter(tickets => ticketsProblem(tickets) ?? true))

/** A plan's tickets; a blocker must name another ticket, and no tickets may block each other in a cycle. */
export const PlanTickets = planTicketsOf(PlanTicket)

export class BlockingCycle extends Schema.TaggedError<BlockingCycle>()('BlockingCycle', {
  tickets: Schema.Array(Schema.String)
}) {
  override get message() {
    return cycleMessage(this.tickets)
  }
}

const byRepoBinding = (left: PlanTicket, right: PlanTicket) =>
  (left.repoBindingId ?? '').localeCompare(right.repoBindingId ?? '')

/** The tickets in waves, each after its last blocker's and grouped by RepoBinding, and the keys left in a cycle. */
function wavesOf(tickets: readonly PlanTicket[]) {
  const placed = new Set<string>()
  const waves: PlanTicket[][] = []
  let left = tickets

  while (left.length > 0) {
    const ready = left.filter(ticket => ticket.blockedBy.every(blocker => placed.has(blocker)))

    if (ready.length === 0) break

    for (const ticket of ready) placed.add(ticket.key)
    waves.push(ready.toSorted(byRepoBinding))
    left = left.filter(ticket => !placed.has(ticket.key))
  }

  return { waves, blocked: left.map(ticket => ticket.key) }
}

/**
 * Orders tickets into waves: a ticket is in the wave after its last blocker's, and each wave is grouped by
 * RepoBinding. Every ticket in a wave can be built at once.
 */
export const planWaves = (tickets: readonly PlanTicket[]): Effect.Effect<readonly PlanTicket[][], BlockingCycle> =>
  Effect.suspend(() => {
    const { waves, blocked } = wavesOf(tickets)

    return blocked.length === 0 ? Effect.succeed(waves) : Effect.fail(new BlockingCycle({ tickets: blocked }))
  })
