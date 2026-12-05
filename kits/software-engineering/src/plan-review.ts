import { agent, PlanTicket, planTicketsOf } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Reason } from './text-limits'

const planReviewer = agent('plan-reviewer')

/** Tickets that each state their scope, as the plan reviewer checks it. */
export const ScopedTickets = planTicketsOf(
  Schema.Struct({
    ...PlanTicket.fields,
    promise: Schema.String.check(Schema.isPattern(/\S/)),
    outOfScope: Schema.Array(Schema.String)
  })
)

/** The acceptance criterion, in the ticket's words, that serves another outcome than the ticket's Promise. */
const criterion = Schema.optional(Schema.String)

const Concern = Schema.Struct({
  /** The key of the ticket it is about; the whole plan when left out. */
  ticket: Schema.optional(Schema.String),
  concern: Reason,
  criterion
})

export const TicketConcern = Schema.Struct({ ticket: Schema.String, concern: Reason, criterion })

const Check = Schema.Struct({ concerns: Schema.Array(Concern) })

const Recheck = Schema.Struct({
  concerns: Schema.Array(
    Schema.Struct({
      ...Concern.fields,
      /** The id of the concern of the first check this one still holds; none for a new one. */
      earlier: Schema.optional(Schema.String)
    })
  )
})

/** Why the planner did not act on a concern, by the concern's id. */
export const DeclinedConcern = Schema.Struct({ concern: Schema.String, why: Reason })

export type DeclinedConcern = typeof DeclinedConcern.Type

export type PlanConcern = typeof Concern.Type & { readonly id: string }

/** A concern the reviewer holds after the revision, and why the planner did not act on it when it said so. */
export type DisputedConcern = typeof Concern.Type & { readonly declined?: string | undefined }

type Revision<Plan> = { readonly plan: Plan; readonly declined: readonly DeclinedConcern[] }

type PlanUnderReview<Plan, E, R> = {
  readonly plan: Plan
  /** What the person asked for, which neither the review nor the revision may go against. */
  readonly asked: string
  readonly text: (plan: Plan) => string
  /** Revises the plan as the Step it is named, from a prompt that holds the concerns. */
  readonly revise: (step: string, prompt: string) => Effect.Effect<Revision<Plan>, E, R>
}

export const outOfScopeText = ({ outOfScope = [] }: PlanTicket) =>
  outOfScope.length === 0 ? [] : ['Out of scope:', ...outOfScope.map(item => `- ${item}`)]

export const ticketText = (ticket: PlanTicket) =>
  [
    `### ${ticket.key}: ${ticket.title}`,
    ticket.body,
    ...(ticket.promise === undefined ? [] : [`Promise: ${ticket.promise}`]),
    ...ticket.acceptanceCriteria.map(criterion => `- [ ] ${criterion}`),
    ...outOfScopeText(ticket),
    ...(ticket.repoBindingId === undefined ? [] : [`Repository (repoBindingId): ${ticket.repoBindingId}`]),
    ...(ticket.outcome === undefined ? [] : [`Outcome: ${ticket.outcome}`]),
    ...(ticket.blockedBy.length === 0 ? [] : [`Blocked by: ${ticket.blockedBy.join(', ')}`])
  ].join('\n\n')

const checks = [
  "Load skills({ name: 'scope-tasks' }) from the Kitman MCP, read the code the plan is about, and check every ticket for each of these:",
  [
    "- One Promise: the ticket promises one thing, and its Out of scope list names the cases it does not handle. An open-ended Promise is a concern. Every acceptance criterion serves the ticket's Promise: a criterion that serves another outcome, one that could land as its own change, is a concern that names the criterion and the ticket it belongs in, with the criterion in its words in the concern's criterion. Set criterion on such a concern and on no other.",
    '- Size: estimate the context one agent session needs from reading the code to a verified change. 200k tokens or more is a concern; give your estimate.',
    '- Decisions: no design decision is left to the implementer.',
    '- Blockers: it is blocked by each ticket whose code it needs, and by no other.'
  ].join('\n'),
  "Give each concern its ticket's key, and say what would answer it. What the person asked for is not a concern. Submit no concerns when every ticket holds. Change nothing."
].join('\n\n')

const askedText = (asked: string) =>
  `What the person asked for, in turn; where two differ, the later one holds:\n\n${asked}`

const answeredConcern = (concern: PlanConcern, declined: readonly DeclinedConcern[] = []) => {
  const why = declined.find(entry => entry.concern === concern.id)?.why

  return [
    `${concern.id}${concern.ticket === undefined ? '' : `, on ${concern.ticket}`}: ${concern.concern}`,
    ...(why === undefined ? [] : [`The planner did not act on it: ${why}`])
  ].join('\n')
}

const checkPrompt = (asked: string, text: string) =>
  ['Review this plan before a person is asked to approve it.', checks, askedText(asked), text].join('\n\n')

const ticketsPrompt = (tickets: typeof ScopedTickets.Type) =>
  [
    'Review these tickets before they are filed as Tasks. Every concern names one of them: what concerns them all goes on the ticket that would change. With any concern none is filed, and whoever wrote them gets your concerns to revise them.',
    checks,
    ...tickets.map(ticketText)
  ].join('\n\n')

const revisePrompt = (asked: string, text: string, concerns: readonly PlanConcern[]) =>
  [
    'A reviewer checked the plan before a person is asked to approve it. Revise it to answer each concern, and keep what the person asked for and what no concern is about. Change no files; a decision a concern asks for goes in the plan. List in declined the id of each concern you did not act on and why; keep that out of the plan itself.',
    concerns.map(concern => answeredConcern(concern)).join('\n\n'),
    askedText(asked),
    text
  ].join('\n\n')

const recheckPrompt = (
  asked: string,
  text: string,
  concerns: readonly PlanConcern[],
  declined: readonly DeclinedConcern[]
) =>
  [
    'The planner revised this plan after your review. Check it once more. Raise again only a concern the revision does not answer, with its id in earlier; when the planner gave a reason not to act on it, raise it only if you can answer the reason. What you raise is shown to the person with the plan as still disputed.',
    checks,
    'Your concerns on the plan before its revision:',
    concerns.map(concern => answeredConcern(concern, declined)).join('\n\n'),
    askedText(asked),
    text
  ].join('\n\n')

/**
 * Has the calling Loop's `plan-reviewer` check a plan; when it has concerns, the plan is revised once and checked
 * again. Returns the plan to show a person and what the reviewer still disputes.
 */
export const reviewPlan = <Plan, E, R>(step: string, { plan, asked, text, revise }: PlanUnderReview<Plan, E, R>) =>
  Effect.gen(function* () {
    const first = yield* planReviewer(step, {
      prompt: checkPrompt(asked, text(plan)),
      output: Check
    })

    if (first.concerns.length === 0) return { plan, disputed: [] }

    const concerns = first.concerns.map((concern, index) => ({ ...concern, id: `c${index + 1}` }))
    const revised = yield* revise(`${step}:revise`, revisePrompt(asked, text(plan), concerns))

    const again = yield* planReviewer(`${step}:recheck`, {
      prompt: recheckPrompt(asked, text(revised.plan), concerns, revised.declined),
      output: Recheck
    })

    const disputed = again.concerns.map(({ earlier, ...concern }): DisputedConcern => {
      const declined = revised.declined.find(entry => entry.concern === earlier)?.why

      return declined === undefined ? concern : { ...concern, declined }
    })

    return { plan: revised.plan, disputed }
  })

/** Has the calling Loop's `plan-reviewer` check tickets once, each concern on one of them. */
export const reviewTickets = (step: string, tickets: typeof ScopedTickets.Type) =>
  planReviewer(step, {
    prompt: ticketsPrompt(tickets),
    output: Schema.Struct({
      concerns: Schema.Array(
        Schema.Struct({ ...TicketConcern.fields, ticket: Schema.Literals(tickets.map(({ key }) => key)) })
      )
    })
  }).pipe(Effect.map(({ concerns }) => concerns))

const oneLine = (text: string) => text.replace(/\s+/gu, ' ').trim()

/** What is still disputed, as the section of the plan's Markdown a person reads it in. */
export const disputedText = (disputed: readonly DisputedConcern[]) =>
  disputed.length === 0
    ? []
    : [
        '## Still disputed',
        disputed
          .flatMap(({ ticket, concern, criterion, declined }) => [
            `- ${ticket === undefined ? '' : `${ticket}: `}${oneLine(concern)}`,
            ...(criterion === undefined ? [] : [`  - Criterion of another promise: ${oneLine(criterion)}`]),
            ...(declined === undefined ? [] : [`  - The planner did not act on it: ${oneLine(declined)}`])
          ])
          .join('\n')
      ]
