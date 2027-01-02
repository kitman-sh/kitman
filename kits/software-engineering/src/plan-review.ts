import { agent, PlanTicket, planTicketsOf } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Reason } from './text-limits'
import { uiWorkLevels } from './ui-work'

const planReviewer = agent('plan-reviewer')

const { evidence: _planRunsKeepNoRunFiles, ...plannedTicketFields } = PlanTicket.fields

/** Tickets that each state their scope, as the plan reviewer checks it. */
export const ScopedTickets = planTicketsOf(
  Schema.Struct({
    ...plannedTicketFields,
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
    ...(ticket.domain === undefined ? [] : [`Domain: ${ticket.domain}`]),
    ...(ticket.paths === undefined || ticket.paths.length === 0
      ? []
      : [`Planned paths:\n${ticket.paths.map(path => `- ${path}`).join('\n')}`]),
    ...(ticket.priority === undefined ? [] : [`Priority: ${ticket.priority}`]),
    ...(ticket.blockedBy.length === 0 ? [] : [`Blocked by: ${ticket.blockedBy.join(', ')}`])
  ].join('\n\n')

const uiWorkCheck = [
  "Then check the plan's UI work: its level matches the spec and the tickets by these definitions, and its reason says why. A wrong level or reason is a concern on the whole plan: give it no ticket, and name the level that fits.",
  uiWorkLevels
].join('\n\n')

const checksOf = (given: string, planChecks: readonly string[] = []) =>
  [
    "Load skills({ name: 'scope-tasks' }) from the Kitman MCP, read the code the plan is about, and check every ticket for each of these:",
    [
      "- One Promise: the ticket promises one thing, and its Out of scope list names the cases it does not handle. An open-ended Promise is a concern. Every acceptance criterion serves the ticket's Promise: a criterion that serves another outcome, one that could land as its own change, is a concern that names the criterion and the ticket it belongs in, with the criterion in its words in the concern's criterion. Set criterion on such a concern and on no other.",
      '- One Domain: the ticket stays within one primary domain (`frontend`, `design`, `backend`, `devops`, `performance`) and sets `domain` when clear. Bundling multiple unrelated domains (such as DB/API + UI + infra) instead of splitting along a clean contract seam with `blockedBy` is a concern.',
      '- Size: estimate the context one agent session needs from reading the code to a verified change. 200k tokens or more is a concern; give your estimate.',
      '- Decisions: no design decision is left to the implementer.',
      '- Blockers: it is blocked by each ticket whose code it needs, and by no other.'
    ].join('\n'),
    ...planChecks,
    `Give each concern on a ticket the ticket's key, and say what would answer it. ${given} is not a concern. Submit no concerns when every check holds. Change nothing.`
  ].join('\n\n')

const askedFor = 'What the person asked for'

const ticketChecks = checksOf(askedFor)

const checks = checksOf(askedFor, [uiWorkCheck])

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
    ticketChecks,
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

const settledChecks = checksOf('The settled goal and scope', [uiWorkCheck])

const settledText = (asked: string) => `The settled goal and scope, which nobody can be asked about:\n\n${asked}`

const settledCheckPrompt = (asked: string, text: string) =>
  [
    'Review this plan before it is filed as Tasks. Nobody reviews it after you and nobody can be asked anything, so a decision it leaves open is a concern for the planner to settle.',
    settledChecks,
    settledText(asked),
    text
  ].join('\n\n')

const settledRevisePrompt = (asked: string, text: string, concerns: readonly PlanConcern[]) =>
  [
    'A reviewer checked the plan before it is filed as Tasks. Revise it to answer each concern, and keep the settled goal and scope and what no concern is about. Nobody can be asked anything: settle what a concern leaves open from the code. Change no files; a decision a concern asks for goes in the plan. List in declined the id of each concern you did not act on and why; keep that out of the plan itself.',
    concerns.map(concern => answeredConcern(concern)).join('\n\n'),
    settledText(asked),
    text
  ].join('\n\n')

const settledRecheckPrompt = (
  asked: string,
  text: string,
  concerns: readonly PlanConcern[],
  declined: readonly DeclinedConcern[]
) =>
  [
    'The planner revised this plan after your review. Check it once more. Raise again only a concern the revision does not answer, with its id in earlier, also when its ticket was renamed or split; when the planner gave a reason not to act on it, raise it only if you can answer the reason. What you raise goes back to the planner; nobody else reviews the plan.',
    settledChecks,
    'Your concerns on the plan before its revision:',
    concerns.map(concern => answeredConcern(concern, declined)).join('\n\n'),
    settledText(asked),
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

/** Plan review left concerns its revisions did not settle, so the plan is filed nowhere. */
export class ReviewNotConverging extends Schema.TaggedError<ReviewNotConverging>()('ReviewNotConverging', {
  revisions: Schema.Int,
  why: Schema.String,
  concerns: Schema.Array(Schema.String)
}) {
  override get message() {
    return `Plan review did not converge after ${this.revisions} revision${this.revisions === 1 ? '' : 's'}: ${this.why}. Still raised: ${this.concerns.join('; ')}`
  }
}

/** How many revisions plan review may ask for: `auto` stops once a revision stops converging, a number caps them. */
export const ReviewRevisions = Schema.Union([
  Schema.Literal('auto'),
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
])

export type ReviewRevisions = typeof ReviewRevisions.Type

/** A concern the plan reviewer holds, by its id; `earlier` is the id of the concern before the revision it still holds. */
export const HeldConcern = Schema.Struct({
  ...Concern.fields,
  id: Schema.String,
  earlier: Schema.optional(Schema.String)
})

export type HeldConcern = typeof HeldConcern.Type

const concernLine = ({ ticket, concern }: PlanConcern) =>
  `${ticket === undefined ? '' : `${ticket}: `}${oneLine(concern)}`

const numbered = <Raised>(concerns: readonly Raised[]) =>
  concerns.map((concern, index) => ({ ...concern, id: `c${index + 1}` }))

/** Has the calling Loop's `plan-reviewer` check a plan once, each concern numbered. */
export const firstConcerns = (step: string, { asked, text }: { readonly asked: string; readonly text: string }) =>
  Effect.map(planReviewer(step, { prompt: settledCheckPrompt(asked, text), output: Check }), ({ concerns }) =>
    numbered(concerns)
  )

/** Revises the plan against the concerns held, and has the plan reviewer check the revision. */
export const revisedOnce = <Plan, E, R>({
  plan,
  asked,
  text,
  revise,
  held
}: PlanUnderReview<Plan, E, R> & { readonly held: readonly PlanConcern[] }) =>
  Effect.gen(function* () {
    const revised = yield* revise('plan-review:revise', settledRevisePrompt(asked, text(plan), held))

    const again = yield* planReviewer('plan-review:recheck', {
      prompt: settledRecheckPrompt(asked, text(revised.plan), held, revised.declined),
      output: Recheck
    })

    return { plan: revised.plan, concerns: numbered(again.concerns) }
  })

/** Stops plan review before another revision once `revisions` caps it at the `done` it made. */
export const revisionsSpent = (revisions: ReviewRevisions, done: number, held: readonly PlanConcern[]) =>
  revisions === 'auto' || done < revisions
    ? undefined
    : new ReviewNotConverging({
        revisions: done,
        why: `it may revise the plan at most ${revisions} time${revisions === 1 ? '' : 's'}`,
        concerns: held.map(concernLine)
      })

/** A plan as its reviewer read it, with the concerns the reviewer holds on it. */
type Reviewed<Held> = {
  readonly text: string
  readonly tickets: readonly PlanTicket[]
  readonly concerns: readonly Held[]
}

/** Whether two tickets say the same, whatever a renamed one is now called. */
const sameTicket = (was: PlanTicket | undefined, is: PlanTicket | undefined) =>
  was !== undefined &&
  is !== undefined &&
  ticketText(was.key === is.key ? was : { ...was, key: is.key, title: is.title }) === ticketText(is)

/** Whether a revision left all a concern names as it was: its ticket, under its old and new key, or the whole plan. */
const leftAsItWas = (
  raised: PlanConcern,
  held: HeldConcern,
  before: Reviewed<PlanConcern>,
  now: Reviewed<HeldConcern>
) => {
  if (raised.ticket === undefined || held.ticket === undefined) return before.text === now.text

  const ticketIn = ({ tickets }: Reviewed<unknown>, ...keys: readonly string[]) =>
    keys.map(key => tickets.find(ticket => ticket.key === key)).find(ticket => ticket !== undefined)

  return (
    sameTicket(ticketIn(before, raised.ticket), ticketIn(now, raised.ticket, held.ticket)) &&
    sameTicket(ticketIn(before, held.ticket, raised.ticket), ticketIn(now, held.ticket))
  )
}

const heldOn = (raised: PlanConcern, held: HeldConcern) =>
  held.ticket === undefined
    ? 'the whole plan'
    : raised.ticket === undefined || raised.ticket === held.ticket
      ? held.ticket
      : `${held.ticket} (${raised.ticket} before)`

/** Why revision `now` of a plan is no closer to one without concerns than `before`; none while it converges. */
const stalled = (before: Reviewed<PlanConcern>, now: Reviewed<HeldConcern>) => {
  const left = now.concerns.length

  if (left >= before.concerns.length)
    return `it left ${left} concern${left === 1 ? '' : 's'}, no fewer than the ${before.concerns.length} before it`

  for (const held of now.concerns) {
    const raised = before.concerns.find(({ id }) => id === held.earlier)

    if (raised !== undefined && leftAsItWas(raised, held, before, now))
      return `it still holds a concern raised before on ${heldOn(raised, held)}, which the revision left as it was`
  }

  return undefined
}

/**
 * Stops plan review under `auto` once revision `round` leaves no fewer concerns than the one before, or leaves what a
 * concern it still holds names as it was. Each revision it lets pass leaves fewer concerns, so review always ends.
 */
export const notConverging = (
  revisions: ReviewRevisions,
  round: number,
  before: Reviewed<PlanConcern>,
  now: Reviewed<HeldConcern>
) => {
  if (revisions !== 'auto' || now.concerns.length === 0) return undefined

  const why = stalled(before, now)

  return why === undefined
    ? undefined
    : new ReviewNotConverging({ revisions: round, why, concerns: now.concerns.map(concernLine) })
}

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
