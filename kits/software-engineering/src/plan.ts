import {
  agent,
  Answer,
  artifact,
  ask,
  askingNobody,
  branch,
  needsDecisionOf,
  type StepFailed,
  call,
  changeRequest,
  ChangeRequestResult,
  ChildFailed,
  childRetried,
  childRetryDropped,
  childRuns,
  createTasks,
  CreateTasksResult,
  gateTicketKey,
  withHeldGate,
  defineLoop,
  first,
  integrated,
  leftForPickup,
  mergeChangeRequest,
  PlanAddressed,
  PlanDeclined,
  planReviewNotes,
  type PlanReviewNotes,
  type PlanReview,
  readPlanReview,
  runArtifact,
  runResult,
  planWaves,
  IntegrationBranch,
  PlanTicket,
  retriedChildStep,
  step,
  verify
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { Activity, DurableDeferred } from 'effect/workflow'
import { reviewer } from './agents'
import build from './build'
import { isNothingToDo } from './build-schemas'
import { decisionTable } from './decision-table'
import {
  DeclinedConcern,
  firstConcerns,
  HeldConcern,
  notConverging,
  ReviewRevisions,
  revisedOnce,
  revisionsSpent,
  disputedText,
  outOfScopeText,
  reviewPlan,
  ScopedTickets,
  ticketText,
  type DisputedConcern
} from './plan-review'
import conductor from './conductor'
import { BuildHead, integrationHeads, type MergedBatch } from './plan-integration'
import { BaseBehind, blockersAwaited, planBased } from './blockers'
import { UiWork, uiWorkChange, uiWorkLevels, uiWorkText } from './ui-work'

const planner = agent('planner')

const Scope = Schema.Struct({
  in: Schema.Array(Schema.String).annotate({ description: 'What the plan must cover, one item each.' }),
  out: Schema.Array(Schema.String).annotate({ description: 'What the plan leaves out, one item each.' })
})

/** Why a plan for a Mission delivers to another branch than the Mission's, by the layer its own came from. */
const missionBranchUnusedWords = {
  input: 'this Run was given a branch of its own',
  change_request: 'this Run continues a ChangeRequest, whose target it keeps',
  epic: "its Task delivers to its epic's branch",
  task: 'its Task names a target branch of its own',
  milestone: "its Task's Milestone names a target branch of its own",
  mission: 'its Task is in another Mission, which names a target branch of its own',
  default: "Kitman cannot make branches on this repository's plain git remote"
} as const

const MissionBranchUnused = Schema.Struct({
  branch: Schema.String,
  layer: Schema.Literals(['input', 'change_request', 'epic', 'task', 'milestone', 'mission', 'default'])
})

const Input = Schema.Struct({
  words: Schema.optional(Schema.String).annotate({ description: 'What to plan; required unless mode is file.' }),
  mode: Schema.optional(Schema.Literal('file')).annotate({
    description:
      'file: plans goal and scope with nobody asked, and files the reviewed tickets with the gate into missionId; refused with implement.'
  }),
  goal: Schema.optional(Schema.String).annotate({ description: 'In file mode, the settled goal to plan.' }),
  scope: Schema.optional(Scope).annotate({ description: 'In file mode, the settled scope.' }),
  teamId: Schema.optional(Schema.String).annotate({
    description:
      "In file mode, the Team the Tasks and the gate are filed for; a Task with no repoBindingId uses that Team's default RepoBinding."
  }),
  reviewRevisions: Schema.optional(ReviewRevisions).annotate({
    description:
      'In file mode, how often plan review may have the plan revised: auto (the default) stops once a revision leaves no fewer concerns, or changes nothing about one still held; a number caps it.'
  }),
  fromPlanRunId: Schema.optional(Schema.String).annotate({
    description:
      'In file mode, an earlier Plan Run that filed nothing: this Run goes on from the last plan it kept and the concerns still open on it, or from what the Run before it kept, and plans anew when it finds none it can read. Refused when that plan is for another Mission, goal or scope.'
  }),
  repoBindingId: Schema.optional(Schema.String).annotate({
    description: "The Team's default RepoBinding when left out."
  }),
  branch: Schema.optional(Schema.String).annotate({
    description:
      "The branch the plan is delivered to; its Task's or Mission's target branch when left out, else each repository's default branch."
  }),
  missionId: Schema.optional(Schema.String).annotate({ description: "The Mission the plan's Tasks land in." }),
  missionBranchUnused: Schema.optional(MissionBranchUnused).annotate({
    description: "The Mission's target branch when the Run starts elsewhere; Kitman sets it when the Run starts."
  }),
  implement: Schema.optional(Schema.Boolean).annotate({
    description:
      'Approves each revision and implements it when nobody answers within an hour, unless the plan reviewer still disputes it; files it as Tasks otherwise.'
  })
})

const Plan = Schema.Struct({
  title: Schema.String,
  /** The spec, as Markdown. */
  spec: Schema.String,
  uiWork: UiWork,
  tickets: ScopedTickets,
  /** What the plan leaves out; each becomes a constraint on the Builds of its tickets. */
  outOfScope: Schema.Array(Schema.String),
  /** Outcomes only visible after merge (adoption, a metric moving); never a ticket's criterion. */
  afterMerge: Schema.Array(Schema.String),
  /** The ChangeRequest for the ADR and glossary changes the planner left in the checkout; none when it left none. */
  docs: Schema.optional(Schema.Struct({ title: Schema.String, summary: Schema.String }))
})

type Plan = typeof Plan.Type

/** A revision the planner wrote from a review, with the comments it answered and those it did not act on. */
const Revised = Schema.Struct({
  ...Plan.fields,
  addressed: Schema.Array(PlanAddressed),
  declined: Schema.Array(PlanDeclined)
})

const { docs: _docs, ...reworkedPlan } = Plan.fields

/** A revision the planner wrote from a plan review. */
const Reworked = Schema.Struct({ ...reworkedPlan, declined: Schema.Array(DeclinedConcern) })

/** A revision the planner wrote from a plan review, of a plan that answers a person's review. */
const ReworkedAnswer = Schema.Struct({
  ...Reworked.fields,
  /** The person's comments this revision answers and those it does not, in place of the earlier ones. */
  comments: Schema.Struct({ addressed: Schema.Array(PlanAddressed), declined: Schema.Array(PlanDeclined) })
})

/** A concern the plan reviewer still holds after the revision, and why the planner did not act on it. */
const Disputed = Schema.Struct({
  ticket: Schema.optional(Schema.String),
  concern: Schema.String,
  criterion: Schema.optional(Schema.String),
  declined: Schema.optional(Schema.String)
})

/** The criteria a ticket names that the base branch already meets. */
const CriteriaCheck = Schema.Struct({
  alreadyMet: Schema.Array(Schema.Struct({ key: Schema.String, criterion: Schema.String }))
})

const Rejected = Schema.Struct({ key: Schema.String, reason: Schema.String })

const TicketResult = Schema.Struct({
  key: Schema.String,
  title: Schema.String,
  status: Schema.Literals(['merged', 'failed', 'skipped']),
  repoBindingId: Schema.optional(Schema.String),
  changeRequest: Schema.optional(ChangeRequestResult),
  reason: Schema.optional(Schema.String)
})

type TicketResult = typeof TicketResult.Type

const Undelivered = Schema.Struct({ repoBindingId: Schema.String, reason: Schema.String })

const Output = Schema.Struct({
  title: Schema.String.annotate({ description: "The plan's title." }),
  outOfScope: Schema.Array(Schema.String).annotate({
    description: 'What the plan deliberately leaves out, one item each.'
  }),
  afterMerge: Schema.Array(Schema.String).annotate({ description: 'Outcomes only visible once the work merges.' }),
  rejected: Schema.Array(Rejected).annotate({
    description: 'Tickets the base already does all of, left out of the plan.'
  }),
  stopped: Schema.optional(Schema.String).annotate({
    description: "Why the Run stopped where it did, when it was not a person's choice."
  }),
  implemented: Schema.Boolean.annotate({
    description: 'Whether the plan was implemented, rather than only filed as Tasks.'
  }),
  tickets: Schema.Array(TicketResult).annotate({ description: 'Each ticket of the plan and what became of it.' }),
  deliveries: Schema.Array(ChangeRequestResult).annotate({
    description: 'One ChangeRequest per repository with merged work, from its integration branch into its base branch.'
  }),
  undelivered: Schema.optional(Schema.Array(Undelivered)).annotate({
    description: 'Each repository with merged work that got no delivery, and why.'
  }),
  tasks: Schema.optional(CreateTasksResult.fields.tasks).annotate({
    description: 'The Task made for each ticket by File as Tasks.'
  }),
  docs: Schema.optional(ChangeRequestResult).annotate({
    description: 'The ChangeRequest for the ADRs and glossary the grilling changed.'
  })
})

type Choice = 'implement_now' | 'file_as_tasks' | 'refine' | 'finish'

const menuChoices: readonly {
  readonly id: Choice
  readonly label: string
  readonly consequence: string
  readonly action?: string
}[] = [
  {
    id: 'implement_now',
    label: 'Implement now',
    action: 'Implement now',
    consequence: 'Builds the tickets in dependency order and delivers them.'
  },
  {
    id: 'file_as_tasks',
    label: 'File as Tasks',
    action: 'File as Tasks',
    consequence: 'Makes a Task of each ticket, to build later.'
  },
  {
    id: 'refine',
    label: 'Refine',
    consequence: 'You say what to change and the planner rewrites it.'
  },
  {
    id: 'finish',
    label: 'Finish',
    action: 'Finish',
    consequence: 'Ends the Run with the plan as it is.'
  }
]

/** Menu rounds before the plan is filed as Tasks for a person to pick up. */
const maxRounds = 6

const RefineWords = Answer.describe(
  Answer.struct({ words: Answer.string({ minLength: 1 }) }),
  '{"words":"<what should change in the plan>"}'
)

const SteerWords = Answer.describe(
  Answer.struct({ words: Answer.string({ minLength: 1 }) }),
  '{"words":"<what the retry should do differently>"}'
)

const notesToReview = (request: PlanReviewNotes): PlanReview => ({
  revision: request.revision,
  comments: request.notes.map((entry, index) => ({
    id: entry.id ?? `n${index + 1}`,
    body: entry.ticket === undefined ? entry.note : `[${entry.ticket}] ${entry.note}`,
    ...(entry.quote === undefined ? undefined : { quote: entry.quote }),
    ...(entry.line === undefined ? undefined : { line: entry.line }),
    ...(entry.start === undefined ? undefined : { start: entry.start }),
    ...(entry.end === undefined ? undefined : { end: entry.end }),
    ...(entry.from === undefined ? undefined : { from: entry.from }),
    ...(entry.to === undefined ? undefined : { to: entry.to })
  }))
})

const ticketsTable = (tickets: readonly PlanTicket[]) =>
  decisionTable(
    ['key', 'title', 'domain', 'blockers'],
    tickets.map(ticket => [
      ticket.key,
      ticket.title,
      ticket.domain ?? '—',
      ticket.blockedBy.length === 0 ? '—' : ticket.blockedBy.join(', ')
    ])
  )

const concernsTable = (disputed: readonly DisputedConcern[]) =>
  decisionTable(
    ['Ticket', 'Concern', 'Criterion', 'Declined'],
    disputed.map(entry => [entry.ticket ?? 'Whole plan', entry.concern, entry.criterion ?? '—', entry.declined ?? '—'])
  )

const ticketRules = [
  'Each ticket is one Build: a vertical slice an agent can implement, review and deliver as one ChangeRequest. Give it a short unique key, and list in blockedBy the keys of the tickets whose code it needs; tickets never block each other in a cycle. Set repoBindingId only when it changes another repository than the plan, keep one repository per ticket, and no cycle across repositories. Set outcome to the kind of change: feature, bug, refactor, docs, migration, investigation or performance.',
  'Keep each ticket within one primary domain (`frontend`, `design`, `backend`, `devops`, or `performance`) and set `domain` accordingly. Split cross-domain work along clean contract seams with `blockedBy` instead of bundling full-stack changes into one ticket.',
  'List in `paths` the literal repository-relative file paths the ticket expects to change or create when you can name them; leaving `paths` out is fine. Use file paths only: no absolute paths, no `..` segments, no trailing `/`, and no glob characters (`* ? [ ] { }`). At most 100.',
  "Give each ticket its promise: one sentence that says what is true once it is done. List in its outOfScope the cases it does not handle. Two promises are two tickets. Each acceptance criterion serves its ticket's promise; a criterion for another outcome goes in another ticket.",
  "Each acceptance criterion is something a Build can show before its ChangeRequest: a behaviour a test or a check proves. A text search is never a criterion, nor is something the code already does. Outcomes only visible after merge go under afterMerge, not under a ticket's criteria."
].join('\n\n')

const uiWorkRule = `Set uiWork to the level of UI work the spec and the tickets need, with the reason in one sentence:\n\n${uiWorkLevels}`

const planRules = [ticketRules, uiWorkRule].join('\n\n')

const planPrompt = (words: string) =>
  [
    `Plan this: ${words}`,
    'You run the grill-with-docs skill as a Kitman Step. Interview the person with the Kitman MCP ask tool, one question at a time, and ask only what changes what gets built: a clear goal needs no interview. Write the ADR and glossary changes the grilling settles in the checkout, and no other files.',
    'Then write the spec and the tickets from the goal, the code and the answers.',
    planRules,
    'List in outOfScope what the plan deliberately leaves out, one item each; each holds the Builds of its tickets.',
    'If you left ADR or glossary changes, give docs a ChangeRequest title and a summary of the decisions; Kitman opens it. Your Output is the plan, and Kitman stores it.'
  ].join('\n\n')

const planText = (plan: Plan) =>
  [
    `# ${plan.title}`,
    plan.spec,
    ...uiWorkText(plan.uiWork),
    ...(plan.outOfScope.length === 0 ? [] : ['## Out of scope', plan.outOfScope.map(item => `- ${item}`).join('\n')]),
    ...(plan.afterMerge.length === 0 ? [] : ['## After merge', plan.afterMerge.map(item => `- ${item}`).join('\n')]),
    '## Tickets',
    ...plan.tickets.map(ticketText)
  ].join('\n\n')

/** The plan as a person reads it, with what the plan reviewer still disputes. */
const documentText = (plan: Plan, disputed: readonly DisputedConcern[]) =>
  [planText(plan), ...disputedText(disputed)].join('\n\n')

const refinePrompt = (document: string, words: string) =>
  [`Change the plan as the user asks: ${words}`, planRules, document].join('\n\n')

const commentText = (comment: PlanReview['comments'][number]) => {
  const on =
    comment.quote === undefined
      ? 'on the whole plan'
      : `on ${comment.line === undefined ? '' : `line ${comment.line}: `}"${comment.quote}"`

  return `${comment.id}, ${on}\n${comment.body}`
}

const commentsText = (review: PlanReview) => review.comments.map(commentText).join('\n\n')

const revisePrompt = (document: string, review: PlanReview) =>
  [
    `A person reviewed revision ${review.revision} of the plan and requested changes. Each comment names its id, then the text it quotes and the line of the plan's Markdown below it is on, then what the person said. Revise the plan to answer each comment; list in addressed the id of each comment the new revision answers and how, in one sentence. List in declined the id of each comment you did not act on and why, in one sentence; keep that out of the plan itself.`,
    commentsText(review),
    planRules,
    document
  ].join('\n\n')

const criteriaPrompt = (plan: Plan) =>
  [
    "Check each ticket's acceptance criteria against the base branch as it is now. List under alreadyMet each criterion the code already meets, with its ticket's key and the criterion word for word. Change nothing.",
    planText(plan)
  ].join('\n\n')

const guard = ' (guard: the base already does this)'

/**
 * Labels each criterion the base already meets as a guard, and leaves out a ticket whose every criterion it meets,
 * with its blockers' references to it.
 */
const guarded = (plan: Plan, check: typeof CriteriaCheck.Type) => {
  const met = (ticket: PlanTicket, criterion: string) =>
    check.alreadyMet.some(entry => entry.key === ticket.key && entry.criterion === criterion)

  const rejected = plan.tickets.flatMap(ticket =>
    ticket.acceptanceCriteria.length > 0 && ticket.acceptanceCriteria.every(criterion => met(ticket, criterion))
      ? [{ key: ticket.key, reason: 'The base branch already meets every one of its criteria' }]
      : []
  )

  const gone = new Set(rejected.map(entry => entry.key))

  const tickets = plan.tickets.flatMap(ticket =>
    gone.has(ticket.key)
      ? []
      : [
          {
            ...ticket,
            acceptanceCriteria: ticket.acceptanceCriteria.map(criterion =>
              met(ticket, criterion) ? `${criterion}${guard}` : criterion
            ),
            blockedBy: ticket.blockedBy.filter(key => !gone.has(key))
          }
        ]
  )

  return { plan: { ...plan, tickets }, rejected }
}

/** The review a revision answers, and which of its comments the planner says it addressed or declined. */
type Answered = {
  readonly review: PlanReview
  readonly addressed: readonly PlanAddressed[]
  readonly declined: readonly PlanDeclined[]
}

type Draft = { readonly plan: Plan; readonly answered?: Answered | undefined }

const answeredText = ({ addressed, declined }: Answered) =>
  [
    "The plan answers a person's review, whose comments are in what the person asked for. This is what the plan above did about each. Give comments the same for your revision: list in its addressed the id of each comment your revision answers and how, and in its declined the id of each it does not act on and why, each in one sentence.",
    [
      ...addressed.map(({ comment, how }) => `Comment ${comment}, addressed: ${how}`),
      ...declined.map(({ comment, why }) => `Comment ${comment}, declined: ${why}`)
    ].join('\n')
  ].join('\n\n')

const rework = (step: string, prompt: string, answered: Answered | undefined) =>
  answered === undefined
    ? planner(step, { prompt: [prompt, planRules].join('\n\n'), output: Reworked }).pipe(
        Effect.map(({ declined, ...plan }) => ({ plan: { plan }, declined }))
      )
    : planner(step, {
        prompt: [prompt, planRules, answeredText(answered)].join('\n\n'),
        output: ReworkedAnswer
      }).pipe(
        Effect.map(({ declined, comments, ...plan }) => ({
          plan: { plan, answered: { review: answered.review, ...comments } },
          declined
        }))
      )

/**
 * A plan revision ready for a person: the plan reviewer checked it, the planner answered its concerns, and its criteria
 * were checked against the base, which rejects a ticket with nothing left to do.
 */
const checked = (draft: Draft, asked: readonly string[]) =>
  Effect.gen(function* () {
    const reviewed = yield* reviewPlan('plan-review', {
      plan: draft,
      asked: asked.join('\n\n'),
      text: ({ plan }) => planText(plan),
      revise: (step, prompt) => rework(step, prompt, draft.answered)
    })

    const check = yield* reviewer('criteria-check', {
      prompt: criteriaPrompt(reviewed.plan.plan),
      output: CriteriaCheck
    })

    const { plan, rejected } = guarded(reviewed.plan.plan, check)

    return {
      plan,
      rejected,
      answered: reviewed.plan.answered,
      disputed: reviewed.disputed.filter(entry => !rejected.some(({ key }) => key === entry.ticket))
    }
  })

/**
 * A revision of the plan, as Run artifacts later Runs retrieve, and as the whole document a person reviews with the
 * review it answers.
 */
const storePlan = (
  { plan, disputed, answered }: Draft & { readonly disputed: readonly DisputedConcern[] },
  revision: number
) =>
  Effect.gen(function* () {
    yield* artifact('spec', {
      kind: 'plan_spec',
      title: plan.title,
      text: plan.spec,
      data: { uiWork: { ...plan.uiWork }, outOfScope: [...plan.outOfScope] }
    })
    yield* artifact('tickets', {
      kind: 'plan_tickets',
      title: `Tickets for ${plan.title}`,
      text: plan.tickets.map(ticketText).join('\n\n'),
      data: plan.tickets.map(({ repoBindingId, outcome, domain, paths, priority, ...ticket }) => ({
        ...ticket,
        acceptanceCriteria: [...ticket.acceptanceCriteria],
        blockedBy: [...ticket.blockedBy],
        outOfScope: [...ticket.outOfScope],
        ...(repoBindingId === undefined ? undefined : { repoBindingId }),
        ...(outcome === undefined ? undefined : { outcome }),
        ...(domain === undefined ? undefined : { domain }),
        ...(paths === undefined ? undefined : { paths: [...paths] }),
        ...(priority === undefined ? undefined : { priority })
      }))
    })
    yield* artifact('document', {
      kind: 'plan_document',
      title: plan.title,
      text: documentText(plan, disputed),
      data: {
        revision,
        ...(answered === undefined
          ? undefined
          : {
              review: {
                revision: answered.review.revision,
                comments: answered.review.comments.map(comment => ({ ...comment }))
              },
              addressed: answered.addressed.map(entry => ({ ...entry })),
              declined: answered.declined.map(entry => ({ ...entry }))
            })
      }
    })
  })

/** What a refine changed, ticket by ticket, so the user sees the new revision against the last. */
const changelog = (before: Plan, after: Plan, words: string) => {
  const was = new Map(before.tickets.map(ticket => [ticket.key, ticketText(ticket)]))
  const now = new Map(after.tickets.map(ticket => [ticket.key, ticketText(ticket)]))

  const lines = [
    ...after.tickets.filter(ticket => !was.has(ticket.key)).map(ticket => `- Added ${ticket.key}: ${ticket.title}`),
    ...before.tickets.filter(ticket => !now.has(ticket.key)).map(ticket => `- Removed ${ticket.key}: ${ticket.title}`),
    ...after.tickets
      .filter(ticket => was.has(ticket.key) && was.get(ticket.key) !== now.get(ticket.key))
      .map(ticket => `- Changed ${ticket.key}: ${ticket.title}`),
    ...(before.spec === after.spec ? [] : ['- Changed the spec']),
    ...uiWorkChange(before.uiWork, after.uiWork),
    ...(before.title === after.title ? [] : [`- Renamed the plan from "${before.title}"`])
  ]

  return [`Asked: ${words}`, ...(lines.length === 0 ? ['Nothing changed.'] : lines)].join('\n')
}

/** The ticket as the Build's words, for a ticket that got no Task. */
const buildWords = (ticket: PlanTicket) =>
  [
    ticket.title,
    ticket.body,
    ...(ticket.promise === undefined ? [] : [`Promise: ${ticket.promise}`]),
    ...(ticket.acceptanceCriteria.length === 0
      ? []
      : ['Acceptance criteria:', ...ticket.acceptanceCriteria.map(criterion => `- ${criterion}`)]),
    ...outOfScopeText(ticket)
  ].join('\n\n')

export class Drafted extends Schema.TaggedClass<Drafted>()('Drafted', {
  plan: Plan,
  rejected: Schema.Array(Rejected),
  revision: Schema.Int,
  /** What the plan reviewer still disputes in this revision. */
  disputed: Schema.Array(Disputed),
  /** What the person asked for, in turn: the goal, then each review's comments and each refine's words. */
  asked: Schema.Array(Schema.String),
  /** The ChangeRequest for the ADR and glossary changes, which only the first revision opens. */
  docs: Schema.optionalKey(ChangeRequestResult)
}) {}

export const drafted = step('drafted', {
  payload: { words: Schema.String.annotate({ description: 'What to plan.' }) },
  success: Drafted,
  run: ({ words }) =>
    Effect.gen(function* () {
      const first = yield* planner('plan', { skill: 'grill-with-docs', prompt: planPrompt(words), output: Plan })

      const docs =
        first.docs === undefined
          ? undefined
          : yield* changeRequest('docs', { title: first.docs.title, body: first.docs.summary })

      const asked = [words]
      const { plan, rejected, disputed } = yield* checked({ plan: first }, asked)

      yield* storePlan({ plan, disputed }, 1)

      return new Drafted({
        plan,
        rejected,
        revision: 1,
        disputed,
        asked,
        ...(docs === undefined ? undefined : { docs })
      })
    })
})

export class PlanApproved extends Schema.TaggedClass<PlanApproved>()('PlanApproved', {
  revision: Schema.Int,
  /** Plan review passed it: the plan reviewer disputes nothing, or a person approved it over what it disputes. */
  reviewed: Schema.Boolean
}) {}

export const planReviewed = step('planReviewed', {
  payload: {
    draft: Drafted,
    implement: Schema.Boolean.annotate({ description: 'Approves the revision when nobody answers within an hour.' })
  },
  success: Schema.Union([PlanApproved, Drafted]),
  key: ({ draft }) => String(draft.revision),
  run: ({ draft: { plan, revision, disputed, asked }, implement }) =>
    Effect.gen(function* () {
      const otherPromises = new Set(
        disputed.flatMap(entry => (entry.criterion === undefined ? [] : [entry.ticket ?? '']))
      ).size

      const isHumanOnly = otherPromises > 0 || disputed.length > 0

      const decision = yield* ask('review', {
        question: [
          `Review revision ${revision} of the plan "${plan.title}": approve it, or request changes by noting what should change.`,
          ...(disputed.length === 0
            ? []
            : [
                `The plan reviewer still disputes ${disputed.length} point${disputed.length === 1 ? '' : 's'}, listed at the end of the plan.`,
                ...(otherPromises === 0 ? ["Nobody's silence approves a revision the reviewer disputes."] : [])
              ]),
          ...(otherPromises === 0
            ? []
            : [
                `The plan reviewer holds that ${otherPromises} ticket(s) have an acceptance criterion of another promise, so nobody's silence approves this revision.`
              ])
        ].join(' '),
        body: [ticketsTable(plan.tickets), ...(disputed.length === 0 ? [] : [concernsTable(disputed)])],
        options: [
          {
            id: 'approve',
            label: 'Approve',
            action: 'Approve plan',
            consequence: 'Approves this revision and moves on to build or file its tickets.'
          },
          {
            id: 'request_changes',
            label: 'Request changes',
            consequence: 'Sends your notes back to the planner to write the next revision and review it again.'
          }
        ],
        answer: planReviewNotes(revision),
        recommendation: {
          option: 'approve',
          why: 'Approve it once the plan reads right; until then the Run waits for you.'
        },
        ...(isHumanOnly
          ? { humanOnly: true, unanswered: { waits: true } }
          : {
              unanswered: implement ? { applies: 'approve', on: '1 hour' } : { waits: true },
              unattendedAuto: 'approve'
            })
      })

      if (decision === 'approve') return new PlanApproved({ revision, reviewed: true })

      const request =
        decision === 'request_changes'
          ? yield* ask('review-notes', {
              question: `What should change in revision ${revision} of "${plan.title}"?`,
              body: [ticketsTable(plan.tickets), ...(disputed.length === 0 ? [] : [concernsTable(disputed)])],
              answer: planReviewNotes(revision),
              recommendation: {
                informationOnly: true,
                why: 'You chose to request changes, so only you know which tickets or sections to revise.'
              },
              humanOnly: true,
              unanswered: { waits: true }
            })
          : decision

      const review = readPlanReview(notesToReview(request), documentText(plan, disputed))

      const revised = yield* planner('revise-plan', {
        prompt: revisePrompt(documentText(plan, disputed), review),
        output: Revised
      })

      const { addressed, declined, ...next } = revised
      const count = review.comments.length
      const askedNow = [...asked, commentsText(review)]
      const after = yield* checked({ plan: next, answered: { review, addressed, declined } }, askedNow)

      yield* storePlan(after, revision + 1)
      yield* artifact('changes', {
        kind: 'plan_changes',
        title: `Revision ${revision + 1} of ${after.plan.title}`,
        text: changelog(plan, after.plan, `${count} review comment${count === 1 ? '' : 's'}`)
      })

      return new Drafted({
        plan: after.plan,
        rejected: after.rejected,
        disputed: after.disputed,
        revision: revision + 1,
        asked: askedNow
      })
    })
})

export class ImplementNow extends Schema.TaggedClass<ImplementNow>()('ImplementNow', {}) {}

export class FileAsTasks extends Schema.TaggedClass<FileAsTasks>()('FileAsTasks', {}) {}

export class Refine extends Schema.TaggedClass<Refine>()('Refine', {}) {}

export class Finish extends Schema.TaggedClass<Finish>()('Finish', {}) {}

export const chosen = step('chosen', {
  payload: {
    title: Schema.String.annotate({ description: "The plan's title." }),
    filed: Schema.Boolean.annotate({ description: 'This revision is filed as Tasks already.' }),
    implement: Schema.Boolean.annotate({ description: 'Implements the plan when nobody answers within an hour.' }),
    disputed: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'The plan reviewer still disputes points of this revision, so nobody answering never implements it.'
    })
  },
  success: Schema.Union([ImplementNow, FileAsTasks, Refine, Finish]),
  run: ({ title, filed: isFiled, implement, disputed = false }) =>
    Effect.gen(function* () {
      const options = menuChoices.filter(option => !(option.id === 'file_as_tasks' && isFiled))

      const fallback: Choice = implement && !disputed ? 'implement_now' : isFiled ? 'finish' : 'file_as_tasks'

      const answer = yield* ask('next', {
        question: `What next for the plan "${title}"?`,
        options,
        recommendation: {
          option: fallback,
          why:
            fallback === 'implement_now'
              ? 'You asked for the plan to be implemented.'
              : fallback === 'finish'
                ? 'The plan is filed as Tasks, so nothing is lost by finishing.'
                : 'Filing keeps the plan as Tasks a person or a Build can pick up later.'
        },
        unanswered: { applies: fallback, on: '1 hour' }
      })

      switch (answer) {
        case 'implement_now':
          return new ImplementNow({})
        case 'file_as_tasks':
          return new FileAsTasks({})
        case 'refine':
          return new Refine({})
        case 'finish':
          return new Finish({})
      }
    })
})

export const refined = step('refined', {
  payload: { draft: Drafted },
  success: Drafted,
  run: ({ draft }) =>
    Effect.gen(function* () {
      const { plan, revision, disputed, asked } = draft

      const answer = yield* ask('refine', {
        question: 'What should change in the plan?',
        body: [ticketsTable(plan.tickets), ...(disputed.length === 0 ? [] : [concernsTable(disputed)])],
        options: [
          {
            id: 'keep_plan',
            label: 'Keep plan as is',
            consequence: 'Leaves the current revision unchanged and returns to the menu.'
          }
        ],
        answer: RefineWords,
        recommendation: {
          option: 'keep_plan',
          why: 'You chose to refine it, so only you know what should change.'
        },
        unanswered: { waits: true }
      })

      if (answer === 'keep_plan') return draft

      const changed = yield* planner('refine-plan', {
        prompt: refinePrompt(documentText(plan, disputed), answer.words),
        output: Plan
      })

      const askedNow = [...asked, answer.words]
      const after = yield* checked({ plan: changed }, askedNow)

      yield* storePlan(after, revision + 1)
      yield* artifact('changes', {
        kind: 'plan_changes',
        title: `Revision ${revision + 1} of ${after.plan.title}`,
        text: changelog(plan, after.plan, answer.words)
      })

      return new Drafted({
        plan: after.plan,
        rejected: after.rejected,
        disputed: after.disputed,
        revision: revision + 1,
        asked: askedNow
      })
    })
})

export class Filed extends Schema.TaggedClass<Filed>()('Filed', {
  revision: Schema.Int,
  tasks: CreateTasksResult.fields.tasks
}) {}

/** Holds the Tasks from pickup, so that Plan can build them itself; the gate ticket's Task is held for good. */
export const filed = step('filed', {
  payload: {
    tickets: Schema.Array(PlanTicket),
    revision: Schema.Int,
    missionId: Schema.optional(Schema.String).annotate({ description: 'The Mission the Tasks land in.' }),
    afterMerge: Schema.optional(Schema.Array(Schema.String)).annotate({
      description: "Outcomes only visible once the work merges, which the Mission's gate Task gains as criteria."
    }),
    planReviewed: Schema.Boolean.annotate({
      description:
        'Plan review passed the tickets, so each Task records it and its first Build runs with the planned-implementer.'
    })
  },
  success: Filed,
  run: ({ tickets, revision, missionId, afterMerge, planReviewed }) =>
    Effect.map(
      createTasks('file-tasks', {
        tickets: withHeldGate(tickets),
        builds: true,
        planReviewed,
        ...(afterMerge === undefined || afterMerge.length === 0 ? undefined : { afterMerge }),
        ...(missionId === undefined ? undefined : { missionId })
      }),
      ({ tasks }) => new Filed({ revision, tasks })
    )
})

const unmerged = {
  repoBindingId: Schema.String,
  changeRequest: Schema.optionalKey(ChangeRequestResult),
  reason: Schema.String
}

/** Its change merged, or its Build found the integration branch already had it, with no ChangeRequest. */
export class Merged extends Schema.TaggedClass<Merged>()('Merged', {
  repoBindingId: Schema.String,
  changeRequest: Schema.optionalKey(ChangeRequestResult),
  reason: Schema.optionalKey(Schema.String),
  /** Its checks ran on top of what had merged before it, so its merge broke nothing they cover. */
  caughtUp: Schema.optionalKey(Schema.Literal(true)),
  /** Of a retry: the `landings` of the head it was built on. */
  landings: Schema.optionalKey(Schema.Int)
}) {}

/** A failed Build's Child Run, which a person may retry for the plan to follow. */
const FailedBuild = Schema.Struct({ step: Schema.String, runId: Schema.String })

/** Its Build failed, or a person gave up on its merge. */
export class Failed extends Schema.TaggedClass<Failed>()('Failed', {
  ...unmerged,
  retries: Schema.optionalKey(FailedBuild)
}) {}

export class Skipped extends Schema.TaggedClass<Skipped>()('Skipped', {
  ...unmerged,
  /** It was skipped because it failed, so the Output says it failed. */
  failed: Schema.optionalKey(Schema.Literal(true))
}) {}

/** A person stopped the whole plan. */
export class Stopped extends Schema.TaggedClass<Stopped>()('Stopped', unmerged) {}

const unmergedOf = ({ repoBindingId, changeRequest: open, reason }: Failed) => ({
  repoBindingId,
  reason,
  ...(open === undefined ? undefined : { changeRequest: open })
})

const skippedUnbuilt = ({ key, title }: PlanTicket, reason: string): TicketResult => ({
  key,
  title,
  status: 'skipped',
  reason
})

const resultOf = ({ key, title }: PlanTicket, outcome: Merged | Failed | Skipped | Stopped): TicketResult => {
  if (outcome._tag === 'Merged')
    return {
      key,
      title,
      status: 'merged',
      repoBindingId: outcome.repoBindingId,
      ...(outcome.changeRequest === undefined ? undefined : { changeRequest: outcome.changeRequest }),
      ...(outcome.reason === undefined ? undefined : { reason: outcome.reason })
    }

  return {
    key,
    title,
    status: outcome._tag === 'Skipped' && outcome.failed !== true ? 'skipped' : 'failed',
    repoBindingId: outcome.repoBindingId,
    ...(outcome.changeRequest === undefined ? undefined : { changeRequest: outcome.changeRequest }),
    reason: outcome.reason
  }
}

export class Built extends Schema.TaggedClass<Built>()('Built', {
  changeRequest: ChangeRequestResult,
  revision: Schema.String,
  /** Why each test verify never ran is unverified, which a person said to merge it without. */
  acceptedNotRun: Schema.optionalKey(Schema.Array(Schema.String))
}) {}

const buildOf = {
  ticket: PlanTicket,
  head: IntegrationBranch.annotate({ description: 'The integration branch and head it builds from.' }),
  taskId: Schema.optional(Schema.String).annotate({ description: "The ticket's Task; none when it got none." }),
  steer: Schema.optional(Schema.String).annotate({ description: "A person's words for a retry of a failed ticket." }),
  retried: Schema.optional(Schema.Json).annotate({
    description: 'The Output of a retry a person started of its failed Build, which this Build is then.'
  })
}

export const buildTried = step('buildTried', {
  payload: buildOf,
  success: Schema.Union([Built, Merged, Failed, Skipped]),
  run: ({ ticket, head, taskId, steer, retried }) =>
    Effect.gen(function* () {
      const words =
        steer === undefined
          ? taskId === undefined
            ? { words: buildWords(ticket) }
            : undefined
          : { words: `${buildWords(ticket)}\n\nAn earlier Build of this failed. ${steer}` }

      const built =
        retried === undefined
          ? yield* call(
              'build',
              build,
              {
                ...words,
                ...(taskId === undefined ? undefined : { taskId }),
                ...(ticket.domain === undefined ? undefined : { domain: ticket.domain }),
                repoBindingId: head.repoBindingId,
                branch: head.branch,
                revision: head.revision,
                // Plan merges each Build's ChangeRequest into its integration branch itself.
                land: false
              },
              { followsRetries: true }
            ).pipe(
              Effect.catchTags({
                ChildFailed: (failure: ChildFailed) => Effect.succeed(failure),
                // Kitman refuses a Build on a Task that already has a Run, such as one pickup started.
                StepFailed: refused =>
                  refused.code === 'task_run_unsettled'
                    ? Effect.succeed(new ChildFailed({ step: refused.step, loop: build.id, reason: refused.reason }))
                    : Effect.fail(refused)
              })
            )
          : yield* Schema.decodeEffect(Schema.toCodecJson(build.output))(retried).pipe(
              Effect.catchTag('SchemaError', error =>
                Effect.succeed(
                  new ChildFailed({ step: 'build', loop: build.id, reason: `Its retry's Output: ${error.message}` })
                )
              )
            )

      if (built instanceof ChildFailed)
        return new Failed({
          repoBindingId: head.repoBindingId,
          reason: built.reason,
          ...(built.runId === undefined ? undefined : { retries: { step: built.step, runId: built.runId } })
        })

      if (isNothingToDo(built))
        return new Merged({ repoBindingId: head.repoBindingId, reason: `Nothing needed changing: ${built.summary}` })

      const notRun = built.notRun ?? []

      if (notRun.length > 0) {
        const unverified = yield* ask('unverified', {
          question: `Verify never ran some tests of the ChangeRequest for ${ticket.key} (${built.changeRequest.url}). Merge it once they pass by hand, or skip it and the tickets it blocks?`,
          body: [
            decisionTable(
              ['Not run'],
              notRun.map(item => [item])
            )
          ],
          options: [
            {
              id: 'skip',
              label: 'Skip',
              action: 'Skip ticket',
              consequence: 'Leaves it and the tickets it blocks unmerged.'
            },
            {
              id: 'merge',
              label: 'Merge',
              action: 'Merge unverified',
              consequence: 'Merges it into the integration branch, for when the tests pass by hand.'
            }
          ],
          recommendation: {
            option: 'skip',
            why: 'Nobody has seen these tests pass, so merging would land them as if they had.'
          },
          unanswered: { applies: 'skip', on: '1 day' }
        })

        switch (unverified) {
          case 'skip':
            return new Skipped({
              repoBindingId: head.repoBindingId,
              changeRequest: built.changeRequest,
              reason: 'Verify never ran some of its tests'
            })
          case 'merge':
            break
        }
      }

      return new Built({
        changeRequest: built.changeRequest,
        revision: built.revision,
        ...(notRun.length === 0 ? undefined : { acceptedNotRun: notRun })
      })
    })
})

export class MergeAgain extends Schema.TaggedClass<MergeAgain>()('MergeAgain', {}) {}

export class Rebuild extends Schema.TaggedClass<Rebuild>()('Rebuild', {}) {}

const rebuild = {
  id: 'rebuild',
  label: 'Rebuild on the integration branch',
  action: 'Rebuild',
  consequence: 'Builds the ticket again from the branch as it is now.'
} as const

const skip = {
  id: 'skip',
  label: 'Skip',
  action: 'Skip ticket',
  consequence: 'Leaves it and the tickets it blocks undelivered.'
} as const

/** Conductor ended without merging it, or could not start. */
export class NotCaughtUp extends Schema.TaggedClass<NotCaughtUp>()('NotCaughtUp', { reason: Schema.String }) {}

const acceptedNotRun = Schema.optional(Schema.Array(Schema.String)).annotate({
  description: 'Why each test verify never ran is unverified, which a person said to merge it without.'
})

/**
 * Merges the integration branch into the ticket's ChangeRequest, verifies the result and lands it, with a review of a
 * head nobody approved.
 */
export const ticketCaughtUp = step('ticketCaughtUp', {
  payload: {
    head: IntegrationBranch,
    changeRequest: ChangeRequestResult,
    taskId: buildOf.taskId,
    acceptedNotRun
  },
  success: Schema.Union([Merged, NotCaughtUp]),
  run: ({ head, changeRequest: open, taskId, acceptedNotRun: notRun }) =>
    call('conductor', conductor, {
      changeRequestId: open.id,
      ...(taskId === undefined ? undefined : { taskId }),
      branch: head.branch,
      merge: true,
      level: true,
      unattended: true,
      ...(notRun === undefined ? undefined : { notRun, notRunAccepted: true }),
      offersBackports: false
    }).pipe(
      Effect.map(({ status, reason }) =>
        status === 'merged'
          ? new Merged({ repoBindingId: head.repoBindingId, changeRequest: open, caughtUp: true })
          : new NotCaughtUp({ reason })
      ),
      Effect.catchTags({
        ChildFailed: ({ reason }) => Effect.succeed(new NotCaughtUp({ reason })),
        StepFailed: ({ reason }) => Effect.succeed(new NotCaughtUp({ reason }))
      })
    )
})

/** The integration branch has every change the ticket needs from Tasks that block it. */
export class Based extends Schema.TaggedClass<Based>()('Based', {
  head: IntegrationBranch,
  /** How many merges into the repository were known when `head` was read; none when it was not read afresh. */
  landings: Schema.optionalKey(Schema.Int)
}) {}

const landingsKnown = Schema.optional(Schema.Int).annotate({
  description: 'How many merges into the integration branch the plan knows of by now.'
})

/** The integration branch as it is now, with the merges known before it was read, so it has at least those. */
const basedAfresh = (repoBindingId: string, landings: number | undefined) =>
  Effect.gen(function* () {
    if (landings === undefined) return new Based({ head: yield* integrated({ repoBindingId }) })

    const known = yield* Activity.make({ name: 'landings', success: Schema.Int, execute: Effect.succeed(landings) })

    return new Based({ head: yield* integrated({ repoBindingId }), landings: known })
  })

/**
 * Waits until the ticket's integration branch, or the branch that is made from, has what another plan delivered of the
 * Tasks that block it.
 */
export const ticketBased = step('ticketBased', {
  payload: { ticketKey: Schema.String, head: IntegrationBranch, taskId: Schema.String, landings: landingsKnown },
  success: Schema.Union([Based, BaseBehind]),
  key: ({ ticketKey }) => ticketKey,
  run: ({ head, taskId, landings }) =>
    Effect.gen(function* () {
      const { repoBindingId } = head
      const awaited = yield* blockersAwaited({ ticket: { taskId, repoBindingId } })

      if (awaited._tag === 'NoneElsewhere') return new Based({ head })

      if (awaited._tag === 'BlockersHeld') return yield* basedAfresh(repoBindingId, landings)

      const { from, blockers } = awaited
      const names = blockers.join(', ')

      yield* artifact('landed', {
        kind: 'blockers',
        title: `${from.branch} has ${names}`,
        text: `What ${names} changed landed on \`${from.branch}\`, which is merged into \`${head.branch}\` before this ticket is built.`
      })

      return awaited
    })
})

/** Merges a commit of the branch an integration branch is made from into it, for the tickets that need what it has. */
export const integrationCaughtUp = step('integrationCaughtUp', {
  payload: { head: IntegrationBranch, from: BaseBehind.fields.from, landings: landingsKnown },
  success: Schema.Union([Based, NotCaughtUp]),
  key: ({ head, from }) => `${head.repoBindingId}:${from.revision.slice(0, 12)}`,
  run: ({ head, from, landings }) =>
    Effect.gen(function* () {
      const { repoBindingId } = head

      // A branch of its own, since Conductor may push to a ChangeRequest's branch to settle a conflict. Kitman links
      // the Tasks a branch or title seems to name, so neither may look like a key.
      const taken = yield* branch('base', {
        branch: `${head.branch}-base/${from.revision.slice(0, 12)}`,
        from: from.branch,
        repoBindingId
      })

      const opened = yield* changeRequest('base-into-integration', {
        title: "Bring a plan's integration branch up to date",
        body: `Brings in what landed on \`${from.branch}\`, which the plan's next tickets build on.`,
        source: taken.branch,
        target: head.branch,
        repoBindingId
      })

      if (opened.status === 'elsewhere')
        return new NotCaughtUp({ reason: `${opened.team} holds the ChangeRequest between them` })

      if (opened.status === 'open') {
        const { id, number, url } = opened
        const merged = yield* mergeChangeRequest('merge-base', { changeRequestId: id, head: taken.revision })

        if (merged.status !== 'merged') {
          const settled = yield* ticketCaughtUp({ head, changeRequest: { id, number, url } })

          if (settled._tag === 'NotCaughtUp') return settled
        }
      }

      return yield* basedAfresh(repoBindingId, landings)
    })
})

/** How often a merge the forge holds back is tried again with nobody answering, an hour apart. */
const heldRetries = 3

export const mergeTried = step('mergeTried', {
  payload: {
    ticketKey: Schema.String,
    head: IntegrationBranch,
    changeRequest: ChangeRequestResult,
    revision: Schema.String.annotate({ description: 'The head its Build verified, the only one Plan itself merges.' }),
    taskId: buildOf.taskId,
    acceptedNotRun,
    rebuilt: Schema.optional(Schema.Boolean).annotate({
      description: 'It was rebuilt over an earlier refused merge, so another rebuild waits for a person.'
    }),
    held: Schema.optional(Schema.Int).annotate({
      description: 'How often its merge was tried again over a hold; past three, another try waits for a person.'
    })
  },
  success: Schema.Union([Merged, MergeAgain, Rebuild, Failed]),
  run: ({
    ticketKey,
    head,
    changeRequest: open,
    revision,
    taskId,
    acceptedNotRun: notRun,
    rebuilt = false,
    held = 0
  }) =>
    Effect.gen(function* () {
      const delivery = { repoBindingId: head.repoBindingId, changeRequest: open }

      // Plan itself merges only what the Build verified; a commit pushed to its branch since is rebuilt or skipped like a
      // conflict. The integration branch's own ChangeRequest is verified again, so one behind it is rebased onto
      // it; one the forge cannot rebase, such as a branch that merged its base in, is caught up instead.
      const merged = yield* mergeChangeRequest('merge', { changeRequestId: open.id, head: revision, rebase: true })

      if (merged.status === 'merged') return new Merged(delivery)
      const request = `The ChangeRequest for ${ticketKey} (${open.url})`

      if (merged.status === 'conflict' && merged.reason === 'not_ready') {
        const settled = yield* ask('conflict', {
          question: `${request} cannot merge into ${head.branch} yet: the forge holds it back, as for approvals, unresolved discussions, a draft or a pipeline that must pass first. Merge it again once that is settled, rebuild ${ticketKey} on the integration branch as it is now, or skip it and the tickets it blocks?`,
          body: [
            decisionTable(
              ['Field', 'Value'],
              [
                ['Ticket', ticketKey],
                ['Target branch', head.branch],
                ['ChangeRequest', open.url],
                ['Reason', 'Held back by the forge']
              ]
            )
          ],
          options: [
            {
              id: 'merge_again',
              label: 'Merge again',
              action: 'Merge again',
              consequence: 'Tries the merge again, for once whatever holds it back is settled.'
            },
            rebuild,
            skip
          ],
          recommendation: {
            option: 'merge_again',
            why: 'Nothing conflicts, so a rebuild meets the same hold, and skipping also drops every ticket it blocks.'
          },
          unanswered: held < heldRetries ? { applies: 'merge_again', on: '1 hour' } : { waits: true }
        })

        switch (settled) {
          case 'merge_again':
            return new MergeAgain({})
          case 'rebuild':
            return new Rebuild({})
          case 'skip':
            return new Failed({ ...delivery, reason: `The forge held it back from ${head.branch}` })
        }
      }

      const behind = merged.status === 'conflict' && merged.reason === 'behind'

      const caughtUp = behind
        ? yield* ticketCaughtUp({ head, changeRequest: open, taskId, acceptedNotRun: notRun })
        : undefined

      if (caughtUp?._tag === 'Merged') return caughtUp

      const refusal =
        merged.status === 'moved'
          ? 'changed after it was built'
          : caughtUp === undefined
            ? `conflicts with ${head.branch}`
            : `is behind ${head.branch} and could not be caught up: ${caughtUp.reason}`

      const conflicting = yield* ask('conflict', {
        question: `${request} ${refusal}. Rebuild ${ticketKey} on the integration branch as it is now, or skip it and the tickets it blocks?`,
        body: [
          decisionTable(
            ['Field', 'Value'],
            [
              ['Ticket', ticketKey],
              ['Target branch', head.branch],
              ['ChangeRequest', open.url],
              ['Reason', refusal]
            ]
          )
        ],
        options: [rebuild, skip],
        recommendation: {
          option: 'rebuild',
          why: 'A rebuild on the current branch usually resolves a conflict, and skipping also drops every ticket it blocks.'
        },
        unanswered: rebuilt ? { waits: true } : { applies: 'rebuild', on: '1 hour' }
      })

      switch (conflicting) {
        case 'rebuild':
          return new Rebuild({})
        case 'skip':
          return new Failed({
            ...delivery,
            reason: `${behind ? 'It stayed behind' : 'It conflicted with'} ${head.branch}`
          })
      }
    })
})

export const ticketBuilt = step('ticketBuilt', {
  payload: buildOf,
  success: Schema.Union([Merged, Failed, Skipped]),
  key: ({ ticket }) => ticket.key,
  run: ({ ticket, head: start, taskId, steer, retried: retriedOutput }) =>
    Effect.gen(function* () {
      let head = start
      let retried = retriedOutput
      let rebuilt = false

      for (;;) {
        const built = yield* buildTried({ ticket, head, taskId, steer, retried })

        retried = undefined

        if (built._tag !== 'Built') return built
        const { changeRequest: open, revision, acceptedNotRun: notRun } = built
        let held = 0

        const merged = yield* Effect.suspend(() =>
          mergeTried({
            ticketKey: ticket.key,
            head,
            changeRequest: open,
            revision,
            taskId,
            held: held++,
            ...(notRun === undefined ? undefined : { acceptedNotRun: notRun }),
            ...(rebuilt ? { rebuilt } : undefined)
          })
        ).pipe(Effect.repeat({ while: tried => tried._tag === 'MergeAgain' }))

        if (merged._tag === 'Merged' || merged._tag === 'Failed') return merged

        rebuilt = true
        head = yield* integrated({ repoBindingId: head.repoBindingId })
      }
    })
})

const failedBehind = (head: IntegrationBranch, { from, blockers }: BaseBehind, { reason }: NotCaughtUp) =>
  new Failed({
    repoBindingId: head.repoBindingId,
    reason: `${from.branch} could not be merged into ${head.branch}, which lacks ${blockers.join(', ')}: ${reason}`
  })

/**
 * A steered retry needs the integration branch caught up first. The schedule does that, once for every ticket that needs
 * the same commit, and then runs `retried` again with the same `steer`.
 */
export class RetryBehind extends Schema.TaggedClass<RetryBehind>()('RetryBehind', {
  behind: BaseBehind,
  failure: Failed,
  steer: Schema.String
}) {}

export class Steer extends Schema.TaggedClass<Steer>()('Steer', { words: Schema.String }) {}

export class SkipIt extends Schema.TaggedClass<SkipIt>()('SkipIt', {}) {}

export class StopHere extends Schema.TaggedClass<StopHere>()('StopHere', {}) {}

/** A retry a person started of the failed Build succeeded with this Output. */
export class RetryBuilt extends Schema.TaggedClass<RetryBuilt>()('RetryBuilt', { output: Schema.Json }) {}

/** A retry a person started of the failed Build failed too. */
export class RetryFailed extends Schema.TaggedClass<RetryFailed>()('RetryFailed', {
  reason: Schema.String,
  retries: Schema.optionalKey(FailedBuild)
}) {}

/** A person's answer to a failed Build: retry it with a steer, skip it and its dependents, or stop. */
const answered = (ticketKey: string, reason: string) =>
  Effect.gen(function* () {
    const failureBody = [
      decisionTable(
        ['Field', 'Value'],
        [
          ['Ticket', ticketKey],
          ['Failure', reason]
        ]
      )
    ]

    const choice = yield* ask('failed', {
      question: `The Build of ${ticketKey} failed: ${reason}. Retry it with a steer, skip it and the tickets it blocks, or stop here?`,
      body: failureBody,
      options: [
        {
          id: 'retry_with_steer',
          label: 'Retry with a steer',
          action: 'Retry with steer',
          consequence: 'Asks what to do differently and starts a new Build for this ticket.'
        },
        {
          id: 'skip_and_dependents',
          label: 'Skip it and its dependents',
          action: 'Skip ticket',
          consequence: 'Marks this ticket failed and skips every ticket it blocks.'
        },
        {
          id: 'stop_here',
          label: 'Stop here',
          action: 'Stop plan',
          consequence: 'Starts no more tickets and delivers what already merged.'
        }
      ],
      recommendation: {
        option: 'retry_with_steer',
        why: 'The reason it failed is above, so a steer can aim the retry at it; skipping also drops the tickets it blocks.'
      },
      unanswered: { applies: 'skip_and_dependents', on: '1 hour' }
    })

    switch (choice) {
      case 'skip_and_dependents':
        return new SkipIt({})
      case 'stop_here':
        return new StopHere({})
      case 'retry_with_steer': {
        const words = yield* ask('steer', {
          question: `What should the retry of ${ticketKey} do differently?`,
          body: failureBody,
          options: [
            {
              id: 'address_failure',
              label: 'Address the failure',
              action: 'Retry on failure',
              consequence: 'Retries the Build pointing it directly at the failure reason above.'
            }
          ],
          answer: SteerWords,
          recommendation: {
            option: 'address_failure',
            why: 'Pointing the retry at the reason it failed is the least a steer should do.'
          },
          unanswered: { waits: true }
        })

        return new Steer({ words: words === 'address_failure' ? `Address the failure: ${reason}` : words.words })
      }
    }
  })

const settledRetry = (name: string, failed: typeof FailedBuild.Type) =>
  childRetried(name, failed).pipe(
    Effect.map(output => new RetryBuilt({ output })),
    Effect.catchTag('ChildFailed', failure =>
      Effect.succeed(
        new RetryFailed({
          reason: failure.reason,
          ...(failure.runId === undefined ? undefined : { retries: { step: failure.step, runId: failure.runId } })
        })
      )
    )
  )

/** Waits for the next round of the plan's schedule, which runs what waits again with what has changed. */
const nextRound = DurableDeferred.await(DurableDeferred.make('plan/next-round', { success: Schema.Never }))

const followedChild = ['pending', 'running', 'blocked', 'completed']

export const failureAnswered = step('failureAnswered', {
  payload: {
    ticketKey: Schema.String,
    reason: Schema.String,
    retries: Schema.optional(FailedBuild),
    stopped: Schema.optional(Schema.Boolean).annotate({
      description: 'The plan was stopped, so the ticket is skipped without an answer, but for a retry still building.'
    })
  },
  success: Schema.Union([Steer, SkipIt, StopHere, RetryBuilt, RetryFailed]),
  run: ({ ticketKey, reason, retries, stopped = false }) =>
    Effect.gen(function* () {
      const asked = {
        stopped: stopped ? Effect.succeed(new SkipIt({})) : nextRound,
        answered: answered(ticketKey, reason)
      }

      if (retries === undefined) return (yield* first('answeredOrStopped', asked)).value

      // A person may retry the failed Build itself rather than answer; the plan follows that retry.
      const settled = yield* first(
        'answeredOrRetried',
        { ...asked, retried: settledRetry('retried', retries) },
        { keep: ['retried'] }
      )

      if (settled._tag === 'retried') return settled.value

      if (settled.value._tag === 'SkipIt') {
        // The Question's default and a stopped plan skip it, while a retry a person started may still be building.
        const { children } = yield* childRuns('children')
        const retry = retriedChildStep(retries.step, retries.runId)

        if (children.some(child => child.step === retry && followedChild.includes(child.status)))
          return yield* settledRetry('retried', retries)
      }

      // Cancels a retry the answer overtakes, so a Build steered afresh may take the ticket's Task.
      yield* childRetryDropped('dropped', retries)

      return settled.value
    })
})

/** When a failed ticket may be built again, and on what: the branch as it is then, when no `head` is given. */
const RetryTurn = Schema.Union([
  Schema.Literals(['wait', 'stopped']),
  Schema.Struct({ head: Schema.optional(IntegrationBranch), landings: Schema.optional(Schema.Int) })
])

type RetryTurn = typeof RetryTurn.Type

export const retried = step('retried', {
  payload: {
    ticket: PlanTicket,
    failure: Failed,
    repoBindingId: Schema.optional(Schema.String).annotate({
      description: "The ticket's RepoBinding; the Team's default when left out."
    }),
    taskId: buildOf.taskId,
    failedOn: Schema.optional(BuildHead).annotate({ description: 'What the failed Build was built on.' }),
    turn: Schema.optional(RetryTurn).annotate({
      description:
        'What a retry is built on, `wait` while there is nothing to build on yet, or `stopped` once the plan starts nothing more; the integration branch as it is, when left out.'
    }),
    landings: landingsKnown,
    steer: Schema.optional(Schema.String).annotate({
      description:
        "A person's words for a retry that waited for the integration branch to be caught up, which is built on `failedOn` without asking again."
    })
  },
  success: Schema.Union([Merged, Skipped, Stopped, RetryBehind]),
  key: ({ ticket }) => ticket.key,
  run: ({ ticket, failure: failed, repoBindingId, taskId, failedOn, turn = {}, landings: known, steer }) =>
    Effect.gen(function* () {
      let failure = failed
      let given = failedOn === undefined ? undefined : steer
      let builtOn: { readonly head: IntegrationBranch; readonly landings?: number | undefined } | undefined = failedOn

      for (let retry = 1; ; retry++) {
        const isBased = given !== undefined

        const answer =
          given === undefined
            ? yield* failureAnswered({
                ticketKey: ticket.key,
                reason: failure.reason,
                ...(failure.retries === undefined ? undefined : { retries: failure.retries }),
                stopped: turn === 'stopped'
              })
            : new Steer({ words: given })

        given = undefined

        if (answer._tag === 'SkipIt') return new Skipped({ ...unmergedOf(failure), failed: true })

        if (answer._tag === 'StopHere') return new Stopped(unmergedOf(failure))

        if (answer._tag === 'RetryFailed') {
          failure = new Failed({
            repoBindingId: failure.repoBindingId,
            reason: answer.reason,
            ...(answer.retries === undefined ? undefined : { retries: answer.retries })
          })
          continue
        }

        if ((answer._tag === 'Steer' && !isBased) || builtOn === undefined) {
          // Journaled, so a retry that started keeps its head whatever later rounds of the schedule offer.
          const taken = yield* Activity.make({
            name: `turn:${retry}`,
            success: RetryTurn,
            execute: turn === 'wait' ? nextRound : Effect.succeed(turn)
          })

          if (Predicate.isString(taken)) return new Skipped({ ...unmergedOf(failure), failed: true })

          builtOn = { head: taken.head ?? (yield* integrated({ repoBindingId })), landings: taken.landings }
        }

        if (answer._tag === 'Steer' && !isBased && taskId !== undefined) {
          const { value: based } = yield* first(`basedOrStopped:${retry}`, {
            stopped: turn === 'stopped' ? Effect.succeed(new Stopped(unmergedOf(failure))) : nextRound,
            based: ticketBased({ ticketKey: ticket.key, head: builtOn.head, taskId, landings: known })
          })

          if (based._tag === 'Stopped') return new Skipped({ ...unmergedOf(failure), failed: true })

          if (based._tag === 'BaseBehind') return new RetryBehind({ behind: based, failure, steer: answer.words })

          builtOn = { head: based.head, landings: based.landings ?? builtOn.landings }
        }

        const { head, landings } = builtOn

        const again = yield* ticketBuilt({
          ticket,
          head,
          taskId,
          ...(answer._tag === 'RetryBuilt' ? { retried: answer.output } : { steer: answer.words })
        })

        if (again._tag === 'Merged' && landings !== undefined) {
          const { repoBindingId, changeRequest: landed, reason, caughtUp } = again

          return new Merged({
            repoBindingId,
            landings,
            ...(landed === undefined ? undefined : { changeRequest: landed }),
            ...(reason === undefined ? undefined : { reason }),
            ...(caughtUp === undefined ? undefined : { caughtUp })
          })
        }

        if (again._tag !== 'Failed') return again
        failure = again
      }
    })
})

/** The checks pass on the integration branch at `revision`. */
export class BranchVerified extends Schema.TaggedClass<BranchVerified>()('BranchVerified', {
  revision: Schema.String
}) {}

/** The checks could not run on the integration branch, so nothing says whether it is broken. */
export class BranchUnverified extends Schema.TaggedClass<BranchUnverified>()('BranchUnverified', {
  reason: Schema.String
}) {}

/** The checks fail on the integration branch, and a person stopped the plan there. */
export class BranchBroken extends Schema.TaggedClass<BranchBroken>()('BranchBroken', { reason: Schema.String }) {}

const FailingCheck = Schema.Struct({
  name: Schema.String,
  command: Schema.String,
  failedTests: Schema.Array(Schema.String)
})

/** The checks that fail on the integration branch and not on the branch it delivers to. */
export class BranchFailing extends Schema.TaggedClass<BranchFailing>()('BranchFailing', {
  checks: Schema.Array(FailingCheck)
}) {}

export class RepairTried extends Schema.TaggedClass<RepairTried>()('RepairTried', {}) {}

/** Runs the repository's `inner` checks once at the head of its integration branch. */
export const branchChecked = step('branchChecked', {
  payload: {
    head: IntegrationBranch,
    again: Schema.Boolean.annotate({
      description: 'After a repair, which may have found the failure a flake and changed nothing: failures run again.'
    })
  },
  success: Schema.Union([BranchVerified, BranchUnverified, BranchFailing]),
  run: ({ head: { repoBindingId, revision }, again }) =>
    verify('verify', { revision, repoBindingId, tier: 'inner', ...(again ? { rerunFailed: true } : undefined) }).pipe(
      Effect.map(({ passed, checks }) =>
        passed
          ? new BranchVerified({ revision })
          : new BranchFailing({
              checks: checks.flatMap(({ name, command, status, preExisting, failedTests = [] }) =>
                status === 'failed' && !preExisting ? [{ name, command, failedTests }] : []
              )
            })
      ),
      Effect.catchTag('StepFailed', ({ reason }) => Effect.succeed(new BranchUnverified({ reason })))
    )
})

/** How often a broken integration branch is repaired before a person says whether to go on. */
const branchRepairs = 2

const mergedSince = Schema.Array(Schema.String).annotate({
  description: 'The keys of the tickets merged since the last verified head.'
})

/** One Build that repairs the integration branch, once a person said so when `tried` repairs did not mend it. */
export const branchRepaired = step('branchRepaired', {
  payload: {
    head: IntegrationBranch,
    merged: mergedSince,
    checks: Schema.Array(FailingCheck),
    tried: Schema.Int
  },
  success: Schema.Union([RepairTried, BranchBroken]),
  run: ({ head, merged, checks, tried }) =>
    Effect.gen(function* () {
      const tickets = merged.join(', ')
      const names = checks.map(check => check.name).join(', ')
      const reason = `${head.branch} fails ${names} since ${tickets} merged`

      if (tried >= branchRepairs) {
        const next = yield* ask('broken', {
          question: `${reason}, and ${tried} repairs did not mend it. Repair it again, or stop here?`,
          body: [
            decisionTable(
              ['Check', 'Command', 'Failed tests'],
              checks.map(check => [check.name, check.command, check.failedTests.slice(0, 20).join('; ') || '—'])
            )
          ],
          options: [
            {
              id: 'repair_again',
              label: 'Repair it again',
              action: 'Repair again',
              consequence: 'Builds another fix on the integration branch as it is now.'
            },
            {
              id: 'stop_here',
              label: 'Stop here',
              action: 'Stop plan',
              consequence: 'Builds no more tickets and delivers what merged, checks failing.'
            }
          ],
          recommendation: {
            option: 'repair_again',
            why: 'Every ticket still to come builds on this branch, and so on what is broken in it.'
          },
          unanswered: { waits: true }
        })

        switch (next) {
          case 'stop_here':
            return new BranchBroken({ reason })
          case 'repair_again':
            break
        }
      }

      // A repair that failed leaves the branch as it was, which its next check finds failing again.
      yield* ticketBuilt({
        ticket: {
          key: 'repair',
          title: `Repair ${head.branch}`,
          body: [
            `The checks fail on \`${head.branch}\` at ${head.revision}. These tickets merged since its last verified head: ${tickets}. Each passed the checks on its own branch, which may have lacked other changes that merged here, of another ticket or of the branch this one is made from.`,
            checks
              .map(({ name, command, failedTests }) =>
                [`- ${name}: \`${command}\``, ...failedTests.slice(0, 20).map(test => `  - ${test}`)].join('\n')
              )
              .join('\n'),
            'Find what those changes broke together and fix it, keeping what each ticket delivered.'
          ].join('\n\n'),
          acceptanceCriteria: [`These checks pass on ${head.branch}: ${names}`],
          blockedBy: [],
          repoBindingId: head.repoBindingId
        },
        head
      })

      return new RepairTried({})
    })
})

/**
 * Verifies an integration branch once for all the tickets that merged since its last verified head, each of which its
 * Build verified without the others. One they broke together is repaired by a Build before anything else merges.
 */
export const branchVerified = step('branchVerified', {
  payload: {
    repoBindingId: Schema.String,
    merged: mergedSince,
    verified: Schema.optional(Schema.String).annotate({
      description: 'The last verified head, which is not verified again.'
    })
  },
  success: Schema.Union([BranchVerified, BranchUnverified, BranchBroken]),
  key: ({ repoBindingId }) => repoBindingId,
  run: ({ repoBindingId, merged, verified }) =>
    Effect.gen(function* () {
      for (let tried = 0; ; tried++) {
        const head = yield* integrated({ repoBindingId })

        if (head.revision === verified) return new BranchVerified({ revision: head.revision })

        const checked = yield* branchChecked({ head, again: tried > 0 })

        if (checked._tag !== 'BranchFailing') return checked

        const repaired = yield* branchRepaired({ head, merged, checks: checked.checks, tried })

        if (repaired._tag === 'BranchBroken') return repaired
      }
    })
})

const deliveryBody = (title: string, results: readonly TicketResult[]) => {
  const line = (result: TicketResult) =>
    result.status === 'merged' && result.changeRequest !== undefined
      ? `- **${result.key}** [${result.title}](${result.changeRequest.url}); its evidence is on that ChangeRequest`
      : `- **${result.key}** ${result.title}: ${result.reason ?? result.status}`

  const section = (heading: string, status: TicketResult['status']) => {
    const lines = results.flatMap(result => (result.status === status ? [line(result)] : []))

    return lines.length === 0 ? [] : [`## ${heading}`, lines.join('\n')]
  }

  return [
    `Delivers the plan "${title}".`,
    ...section('Merged', 'merged'),
    ...section('Failed', 'failed'),
    ...section('Skipped', 'skipped')
  ].join('\n\n')
}

export class Delivered extends Schema.TaggedClass<Delivered>()('Delivered', {
  deliveries: Schema.Array(ChangeRequestResult),
  undelivered: Schema.Array(Undelivered)
}) {}

export const delivered = step('delivered', {
  payload: {
    title: Schema.String.annotate({ description: "The plan's title." }),
    results: Schema.Array(TicketResult),
    integrations: Schema.Array(Schema.Struct({ repoBindingId: Schema.String, branch: Schema.String })).annotate({
      description: "Each repository's integration branch."
    })
  },
  success: Delivered,
  run: ({ title, results, integrations }) =>
    Effect.gen(function* () {
      const merged = [
        ...new Set(results.flatMap(result => (result.status === 'merged' ? (result.repoBindingId ?? []) : [])))
      ].flatMap(repo => integrations.filter(integration => integration.repoBindingId === repo))

      const opened = yield* Effect.forEach(merged, ({ repoBindingId, branch }) =>
        changeRequest(`deliver:${repoBindingId}`, {
          title,
          body: deliveryBody(
            title,
            results.filter(result => result.repoBindingId === repoBindingId || result.repoBindingId === undefined)
          ),
          source: branch,
          repoBindingId
        }).pipe(Effect.map(delivery => ({ repoBindingId, branch, delivery })))
      )

      return new Delivered({
        deliveries: opened.flatMap(({ delivery }) =>
          delivery.status === 'open' ? [{ id: delivery.id, number: delivery.number, url: delivery.url }] : []
        ),
        undelivered: opened.flatMap(({ repoBindingId, branch, delivery }) =>
          delivery.status === 'open'
            ? []
            : [
                {
                  repoBindingId,
                  reason:
                    delivery.status === 'nothing'
                      ? `${branch} has nothing its target lacks`
                      : delivery.team === 'no Team'
                        ? `a ChangeRequest in no Team is open from ${branch}`
                        : `${delivery.team} holds the ChangeRequest from ${branch}`
                }
              ]
        )
      })
    })
})

/** The draft a person approved, and whether plan review passed it. */
const approvedDraft = (first: Drafted, implement: boolean) =>
  Effect.gen(function* () {
    let draft = first

    for (;;) {
      const reviewed = yield* planReviewed({ draft, implement })

      if (reviewed._tag === 'PlanApproved') return { draft, reviewed: reviewed.reviewed }
      draft = reviewed
    }
  })

/**
 * Waits until any of the entries settles and gives all that have by then, leaving the rest going for the next call to
 * take, but for those in `dropped`, which it stops. Which settled is journaled, so a replay takes them in the same order.
 */
const settledTogether = <A, E, R>(
  name: string,
  entries: { readonly [entry: string]: Effect.Effect<A, E, R> },
  dropped: readonly string[]
) =>
  Effect.gen(function* () {
    const keep = Object.keys(entries).filter(entry => !dropped.includes(entry))
    const settled: string[] = []

    const won = yield* first(
      name,
      Object.fromEntries(
        Object.entries(entries).map(([entry, effect]) => [
          entry,
          Effect.tap(effect, () => Effect.sync(() => settled.push(entry)))
        ])
      ),
      { keep }
    )

    const others = yield* Activity.make({
      name: `${name}/others`,
      success: Schema.Array(Schema.String),
      execute: Effect.sync(() => settled.filter(entry => entry !== won._tag && keep.includes(entry)))
    })

    // Each has settled, so asking for it again reads the journal.
    const values = yield* Effect.forEach(others, entry => entries[entry] ?? Effect.die(`"${entry}" is no entry`))

    return [won.value, ...values]
  })

type BuildStart = { readonly ticket: PlanTicket; readonly taskId: string | undefined } & BuildHead

type FailedTicket = {
  readonly start: BuildStart
  readonly failure: Failed
  /** The words of its retry, once `start` has the head to build that on. */
  readonly steer?: string
}

/** A ticket that needs a commit in its integration branch, for its first Build or for a steered retry. */
type Behind = {
  readonly start: BuildStart
  readonly behind: BaseBehind
  readonly retry?: { readonly failure: Failed; readonly steer: string }
}

/** A merge of one commit into an integration branch, and the tickets that need what it has. */
type CatchUp = Pick<Parameters<typeof integrationCaughtUp>[0], 'head' | 'from'> & {
  readonly needed: readonly Behind[]
}

/** A piece of a plan's work that ended. */
type Settlement =
  | { readonly work: 'unstarted'; readonly reason: string }
  | { readonly work: 'based'; readonly start: BuildStart; readonly outcome: Based | BaseBehind }
  | { readonly work: 'caughtUp'; readonly commit: string; readonly outcome: Based | NotCaughtUp }
  | { readonly work: 'built'; readonly start: BuildStart; readonly outcome: Merged | Failed | Skipped }
  | { readonly work: 'retried'; readonly start: BuildStart; readonly outcome: Merged | Skipped | Stopped | RetryBehind }
  | {
      readonly work: 'verified'
      readonly batch: MergedBatch
      readonly outcome: BranchVerified | BranchUnverified | BranchBroken
    }

/**
 * Builds each ticket on an integration branch per repository as soon as its own blockers' ChangeRequests are merged,
 * from a head that contains them and what other plans delivered of the Tasks that block it. A failed ticket is retried,
 * skipped with its dependents, or stops what has not started, as a person says, one failed ticket at a time; a retry a
 * person starts of its Build is its Build. Tickets that merged into one branch without being checked together are
 * verified there once, before their dependents are built.
 */
const builtOnceUnblocked = (input: typeof Input.Type, plan: Plan, tasks: Filed['tasks']) =>
  Effect.gen(function* () {
    const taskOf = new Map(tasks.map(task => [task.key, task.taskId]))
    const repoOf = (ticket: PlanTicket) => ticket.repoBindingId ?? input.repoBindingId
    const heads = integrationHeads()
    const results = new Map<string, TicketResult>()
    // Each after its blockers, so one pass over them skips a ticket's every dependent.
    let waiting: readonly PlanTicket[] = (yield* planWaves(plan.tickets)).flat()
    /** Each ticket's blockers, direct and transitive. */
    const blockersOf = new Map<string, readonly string[]>()

    for (const { key, blockedBy } of waiting)
      blockersOf.set(key, [...new Set(blockedBy.flatMap(blocker => [blocker, ...(blockersOf.get(blocker) ?? [])]))])

    const basing = new Map<string, BuildStart & { readonly taskId: string }>()
    /** By repository and commit, so tickets that need the same one, retries included, share its merge. */
    const catchingUp = new Map<string, CatchUp>()
    /** Tickets with a head to build on, whose Builds start next round. */
    let based: readonly BuildStart[] = []
    const building = new Map<string, BuildStart>()
    const verifying = new Map<string, MergedBatch>()
    let failed: readonly FailedTicket[] = []
    let retrying: FailedTicket | undefined
    /** A steered retry whose catch-up ended, which goes on next round. */
    let resuming: FailedTicket | undefined
    let stopped: string | undefined

    const end = ({ ticket, landings }: BuildStart, outcome: Merged | Failed | Skipped | Stopped) => {
      results.set(ticket.key, resultOf(ticket, outcome))

      if (outcome._tag !== 'Merged') return

      if (outcome.changeRequest === undefined) heads.foundUnchanged(ticket.key, outcome.repoBindingId)
      else heads.landed(ticket.key, outcome, outcome.landings ?? landings)
    }

    const headFor = (build: 'first' | 'retry', ticket: PlanTicket, repoBindingId: string | undefined) =>
      heads.headFor(build, repoBindingId, blockersOf.get(ticket.key) ?? [])

    /** Skips what can no longer be built, and gives the tickets whose blockers are all merged. */
    const unblocked = () => {
      const ready: PlanTicket[] = []

      waiting = waiting.filter(ticket => {
        const unmerged = ticket.blockedBy.filter(key => results.get(key)?.status !== 'merged')
        const lost = unmerged.find(key => results.has(key))

        const skipped = stopped ?? (lost === undefined ? undefined : `blocked by ${lost}, which was not merged`)

        if (skipped !== undefined) results.set(ticket.key, skippedUnbuilt(ticket, skipped))
        else if (unmerged.length === 0) ready.push(ticket)

        return skipped === undefined
      })

      return ready
    }

    const basedEntry = (key: string) => `ticketBased[${key}]`
    const caughtUpEntry = (commit: string) => `integrationCaughtUp[${commit}]`

    const gettingBasedNames = () => [
      ...[...basing.keys()].map(basedEntry),
      ...[...catchingUp.keys()].map(caughtUpEntry)
    ]

    const needing = () => [...catchingUp.values()].flatMap(({ needed }) => needed)

    const catchUp = (entry: Behind) => {
      const { start, behind } = entry
      const commit = `${start.head.repoBindingId}:${behind.from.revision}`
      const { head, needed } = catchingUp.get(commit) ?? { head: start.head, needed: [] }

      catchingUp.set(commit, { head, from: behind.from, needed: [...needed, entry] })
    }

    const gettingBased = () => ({
      ...Object.fromEntries(
        [...basing.values()].map(start => [
          basedEntry(start.ticket.key),
          Effect.map(
            ticketBased({
              ticketKey: start.ticket.key,
              head: start.head,
              taskId: start.taskId,
              landings: heads.landings(start.head.repoBindingId)
            }),
            (outcome): Settlement => ({ work: 'based', start, outcome })
          )
        ])
      ),
      ...Object.fromEntries(
        [...catchingUp].map(([commit, { head, from }]) => [
          caughtUpEntry(commit),
          Effect.map(
            integrationCaughtUp({ head, from, landings: heads.landings(head.repoBindingId) }),
            (outcome): Settlement => ({ work: 'caughtUp', commit, outcome })
          )
        ])
      )
    })

    /** Skips the tickets no Build started for, whose waits and catch-ups were dropped. */
    const skipUnstarted = (reason: string) => {
      for (const { ticket } of basing.values()) results.set(ticket.key, skippedUnbuilt(ticket, reason))

      for (const { start, retry } of needing())
        if (retry === undefined) results.set(start.ticket.key, skippedUnbuilt(start.ticket, reason))
        else retrying = { start, failure: retry.failure }
      basing.clear()
      catchingUp.clear()
    }

    const takeUp = Effect.gen(function* () {
      for (const start of based)
        if (stopped === undefined) building.set(start.ticket.key, start)
        else results.set(start.ticket.key, skippedUnbuilt(start.ticket, stopped))
      based = []

      for (const batch of heads.takeDue()) verifying.set(batch.repoBindingId, batch)

      const fresh = new Map<string | undefined, BuildHead>()
      const taken = new Set<string>()

      for (const ticket of unblocked()) {
        const repoBindingId = repoOf(ticket)
        let from = headFor('first', ticket, repoBindingId)

        if (from === 'fresh') {
          const read = fresh.get(repoBindingId) ?? heads.read(repoBindingId, yield* integrated({ repoBindingId }))

          fresh.set(repoBindingId, read)
          // Reading the default repository's says which it is, and it may have merges to verify.
          const known = headFor('first', ticket, repoBindingId)

          from = known === 'fresh' ? read : known
        }

        if (from === undefined) continue
        const taskId = taskOf.get(ticket.key)

        taken.add(ticket.key)

        if (taskId === undefined) building.set(ticket.key, { ticket, taskId, ...from })
        else basing.set(ticket.key, { ticket, taskId, ...from })
      }

      waiting = waiting.filter(ticket => !taken.has(ticket.key))

      if (stopped !== undefined) {
        for (const { start, failure } of failed) end(start, failure)
        failed = []
      }

      // Its retry has not started, so it is ended like one not steered yet.
      if (stopped !== undefined && resuming !== undefined)
        resuming = { start: resuming.start, failure: resuming.failure }

      retrying ??= resuming
      resuming = undefined

      if (retrying === undefined && needing().every(({ retry }) => retry === undefined)) {
        retrying = failed.find(({ start }) => headFor('retry', start.ticket, start.head.repoBindingId))
        failed = failed.filter(entry => entry !== retrying)
      }
    })

    const turnOf = ({ ticket, head: { repoBindingId } }: BuildStart): RetryTurn => {
      if (stopped !== undefined) return 'stopped'
      const from = headFor('retry', ticket, repoBindingId) ?? 'wait'

      return from === 'fresh' ? { landings: heads.landings(repoBindingId) } : from
    }

    const retriedOf = ({ start, failure, steer }: FailedTicket) =>
      Effect.map(
        retried({
          ticket: start.ticket,
          failure,
          repoBindingId: repoOf(start.ticket),
          taskId: start.taskId,
          failedOn: { head: start.head, landings: start.landings },
          turn: turnOf(start),
          landings: heads.landings(start.head.repoBindingId),
          ...(steer === undefined ? undefined : { steer })
        }),
        (outcome): Settlement => ({ work: 'retried', start, outcome })
      )

    const going = () => ({
      // Wins at once, which drops `gettingBased`.
      ...(stopped === undefined || basing.size + catchingUp.size === 0
        ? undefined
        : { unstarted: Effect.succeed<Settlement>({ work: 'unstarted', reason: stopped }) }),
      // First, so it reads its head before a Build that settles in the same pass merges into it.
      ...(retrying === undefined ? undefined : { [`retried[${retrying.start.ticket.key}]`]: retriedOf(retrying) }),
      ...Object.fromEntries(
        [...building.values()].map(start => [
          `ticketBuilt[${start.ticket.key}]`,
          Effect.map(ticketBuilt(start), (outcome): Settlement => ({ work: 'built', start, outcome }))
        ])
      ),
      ...gettingBased(),
      ...Object.fromEntries(
        [...verifying.values()].map(batch => [
          `branchVerified[${batch.repoBindingId}]`,
          Effect.map(branchVerified(batch), (outcome): Settlement => ({ work: 'verified', batch, outcome }))
        ])
      )
    })

    for (let round = 1; ; round++) {
      yield* takeUp

      if (basing.size + catchingUp.size + building.size + verifying.size === 0 && retrying === undefined) break

      for (const ended of yield* settledTogether(
        `settled:${round}`,
        going(),
        stopped === undefined ? [] : gettingBasedNames()
      ))
        switch (ended.work) {
          case 'unstarted':
            skipUnstarted(ended.reason)
            break

          case 'based': {
            const { start, outcome } = ended

            basing.delete(start.ticket.key)

            if (outcome._tag === 'Based')
              based = [...based, { ...start, head: outcome.head, landings: outcome.landings ?? start.landings }]
            else catchUp({ start, behind: outcome })
            break
          }

          case 'caughtUp': {
            const { commit, outcome } = ended
            const { head, needed = [] } = catchingUp.get(commit) ?? {}

            catchingUp.delete(commit)

            if (head !== undefined && outcome._tag === 'Based') heads.caughtUp(head.repoBindingId)

            for (const { start, behind, retry } of needed)
              if (outcome._tag === 'Based') {
                // The head has this catch-up too, which was not known yet when it was read.
                const on = { ...start, head: outcome.head, landings: (outcome.landings ?? start.landings) + 1 }

                if (retry === undefined) based = [...based, on]
                else resuming = { start: on, ...retry }
              } else {
                const failure = failedBehind(start.head, behind, outcome)

                if (retry === undefined) failed = [...failed, { start, failure }]
                else resuming = { start, failure }
              }

            break
          }

          case 'built':
            building.delete(ended.start.ticket.key)

            if (ended.outcome._tag === 'Failed') failed = [...failed, { start: ended.start, failure: ended.outcome }]
            else end(ended.start, ended.outcome)
            break

          case 'retried':
            retrying = undefined

            if (ended.outcome._tag === 'RetryBehind') {
              const { behind, failure, steer } = ended.outcome

              catchUp({ start: ended.start, behind, retry: { failure, steer } })
              break
            }

            if (ended.outcome._tag === 'Stopped') stopped ??= `Stopped after ${ended.start.ticket.key} failed`
            end(ended.start, ended.outcome)
            break

          case 'verified':
            verifying.delete(ended.batch.repoBindingId)
            heads.checked(ended.batch.repoBindingId, ended.outcome)

            if (ended.outcome._tag === 'BranchBroken') stopped ??= `Stopped because ${ended.outcome.reason}`
        }
    }

    return {
      tickets: plan.tickets.flatMap(ticket => results.get(ticket.key) ?? []),
      integrations: heads.branches(),
      stopped
    }
  })

/** Filed tickets by key, held from pickup while this Run could still build them as its own Child Runs. */
type Held = Map<string, PlanTicket>

/** The plan filed with its gate, its Tasks held from pickup. */
const filedPlan = (plan: Plan, revision: number, missionId: string | undefined, planReviewed: boolean) =>
  filed({ tickets: plan.tickets, revision, missionId, afterMerge: plan.afterMerge, planReviewed })

const filedAndHeld = (held: Held, { plan, revision }: Drafted, missionId: string | undefined, planReviewed: boolean) =>
  Effect.tap(filedPlan(plan, revision, missionId, planReviewed), () =>
    Effect.sync(() => {
      for (const ticket of plan.tickets) held.set(ticket.key, ticket)
    })
  )

/** Leaves the held Tasks for pickup, but for those of the tickets this Run builds. */
const heldLeftForPickup = (held: Held, missionId: string | undefined, building: readonly PlanTicket[] = []) =>
  Effect.suspend(() => {
    const tickets = [...held.values()].filter(ticket => !building.some(built => built.key === ticket.key))

    held.clear()

    return tickets.length === 0 ? Effect.void : leftForPickup({ tickets, missionId })
  })

/** The Output fields the plan itself gives, before any of its tickets is built. */
const outputOfPlan = ({ plan, rejected }: Drafted, docs: Drafted['docs'], asTasks: Filed | undefined) => ({
  title: plan.title,
  outOfScope: plan.outOfScope,
  afterMerge: plan.afterMerge,
  rejected,
  implemented: false,
  tickets: [],
  deliveries: [],
  ...(asTasks === undefined ? undefined : { tasks: asTasks.tasks }),
  ...(docs === undefined ? undefined : { docs })
})

/** The plan as file mode's planner writes it: no docs, since it changes no files. */
const FilePlan = Schema.Struct(reworkedPlan)

/** A plan as file mode last had it, for a later Run to go on from. */
const KeptPlan = Schema.Struct({
  missionId: Schema.String,
  /** The goal and scope it planned. */
  asked: Schema.String,
  plan: FilePlan,
  /** What the reviewer last held on it or on the plan it revises; none when left out, as no review ended yet. */
  concerns: Schema.optional(Schema.Array(HeldConcern))
})

type KeptPlan = typeof KeptPlan.Type

const keptPlanKind = 'plan_unsettled'

/** Keeps the plan for a later Run to go on from; without it that Run plans anew, so failing to keep it fails nothing. */
const keepPlan = (step: string, kept: KeptPlan) =>
  Schema.encodeEffect(Schema.toCodecJson(KeptPlan))(kept).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
    Effect.flatMap(data =>
      artifact(step, {
        kind: keptPlanKind,
        title: `In plan review: ${kept.plan.title}`,
        text: documentText(kept.plan, kept.concerns ?? []),
        data
      })
    ),
    Effect.ignore
  )

export class PlanFound extends Schema.TaggedClass<PlanFound>()('PlanFound', { runId: Schema.String, kept: KeptPlan }) {}

/** Kitman did not let this Run read what that Run kept, which a Run in the Plan's Team may still read. */
export class PlanUnread extends Schema.TaggedClass<PlanUnread>()('PlanUnread', { runId: Schema.String }) {}

export class NoPlanKept extends Schema.TaggedClass<NoPlanKept>()('NoPlanKept', {
  /** The Run it was itself to go on from. */
  fromPlanRunId: Schema.optional(Schema.String)
}) {}

const wentOnFrom = Schema.decodeUnknownOption(Schema.Struct({ fromPlanRunId: Schema.String }))

/** Reads the newest plan one Plan Run kept. */
export const keptPlanRead = step('keptPlanRead', {
  payload: { runId: Schema.String },
  success: Schema.Union([PlanFound, PlanUnread, NoPlanKept]),
  key: ({ runId }) => runId,
  run: ({ runId }) =>
    Effect.gen(function* () {
      const read = yield* runArtifact('kept-plan', { runId, kind: keptPlanKind }).pipe(
        Effect.catchTag('StepFailed', () => Effect.undefined)
      )

      if (read === undefined) return new PlanUnread({ runId })

      const kept = Schema.decodeUnknownOption(Schema.toCodecJson(KeptPlan))(read.artifact?.data)

      if (Option.isSome(kept)) return new PlanFound({ runId, kept: kept.value })

      const input = yield* runResult('kept-plan-run', runId).pipe(
        Effect.map(result => result.input),
        Effect.catchTag('StepFailed', () => Effect.undefined)
      )

      return new NoPlanKept(Option.getOrElse(wentOnFrom(input), () => ({})))
    })
})

/** The newest plan the Plan Run kept, or the Run it went on from, and so on back; none when none of them kept one. */
export const newestKeptPlan = (fromPlanRunId: string) =>
  Effect.gen(function* () {
    let runId: string | undefined = fromPlanRunId

    while (runId !== undefined) {
      const read: PlanFound | PlanUnread | NoPlanKept = yield* keptPlanRead({ runId })

      if (read._tag !== 'NoPlanKept') return read

      runId = read.fromPlanRunId
    }

    return undefined
  })

export class ReviewRevised extends Schema.TaggedClass<ReviewRevised>()('ReviewRevised', {
  plan: FilePlan,
  concerns: Schema.Array(HeldConcern)
}) {}

/** One revision of file mode's plan against the concerns plan review holds, and the review of it. */
export const reviewRevised = step('reviewRevised', {
  payload: {
    plan: FilePlan,
    concerns: Schema.Array(HeldConcern),
    asked: Schema.String.annotate({ description: 'The settled goal and scope.' }),
    round: Schema.Int,
    missionId: Schema.optional(Schema.String).annotate({
      description: 'The Mission it plans; given it, the Step keeps the revision for a later Run to go on from.'
    })
  },
  success: ReviewRevised,
  key: ({ round }) => String(round),
  run: ({ plan, concerns, asked, missionId }) =>
    revisedOnce({
      plan,
      asked,
      held: concerns,
      text: planText,
      revise: (name, prompt) =>
        planner(name, { prompt: [prompt, planRules].join('\n\n'), output: Reworked }).pipe(
          Effect.map(({ declined, ...revised }) => ({ plan: revised, declined })),
          Effect.tap(revised =>
            missionId === undefined
              ? Effect.void
              : keepPlan('revised-plan', { missionId, asked, plan: revised.plan, concerns })
          )
        )
    }).pipe(
      Effect.tap(rechecked =>
        missionId === undefined ? Effect.void : keepPlan('rechecked-plan', { missionId, asked, ...rechecked })
      ),
      Effect.map(revised => new ReviewRevised(revised))
    )
})

/** The Plan Input asks for what Plan cannot do, so it plans nothing. */
export class PlanInputRefused extends Schema.TaggedError<PlanInputRefused>()('PlanInputRefused', {
  reason: Schema.String
}) {
  override get message() {
    return `Plan refused its Input: ${this.reason}`
  }
}

const fileModePrompt = (goal: string, scope: typeof Scope.Type) =>
  [
    `Plan this goal: ${goal}`,
    'The goal and the scope below are settled decisions. Nobody can be asked anything: decide what they leave open from the code and say so in the spec. Change no files.',
    ...(scope.in.length === 0 ? [] : ['In scope:', scope.in.map(item => `- ${item}`).join('\n')]),
    ...(scope.out.length === 0 ? [] : ['Out of scope:', scope.out.map(item => `- ${item}`).join('\n')]),
    'Write the spec and the tickets from the goal, the scope and the code.',
    planRules,
    "List in outOfScope what the plan leaves out, one item each, the scope's own included; each holds the Builds of its tickets."
  ].join('\n\n')

/** A file-mode Input with each field it needs, refused when it lacks one or asks to implement. */
const fileModeOf = ({ implement, missionId, goal, scope, teamId }: typeof Input.Type) =>
  implement === true
    ? Effect.fail(
        new PlanInputRefused({ reason: 'mode file only files the plan, so it is refused with implement true' })
      )
    : missionId === undefined || goal === undefined || scope === undefined || teamId === undefined
      ? Effect.fail(new PlanInputRefused({ reason: 'mode file needs missionId, goal, scope and teamId' }))
      : Effect.succeed({ missionId, goal, scope, teamId })

/** Fails a Step's refused Question as the NeedsDecision it is. */
const asNeedsDecision = (failed: StepFailed) => Effect.fail(needsDecisionOf(failed) ?? failed)

/**
 * Plans the goal and scope with nobody to ask: every Question is refused with NeedsDecision, plan review revises until
 * it has no concerns or stops converging, and the reviewed tickets are filed with the gate into the Mission. It keeps the
 * plan as it goes; given `fromPlanRunId`, it starts from the newest plan kept and the concerns still open on it.
 */
const filedUnattended = (input: typeof Input.Type) =>
  Effect.gen(function* () {
    const { missionId, goal, scope, teamId } = yield* fileModeOf(input)

    yield* planBased

    const asked = [
      goal,
      ...scope.in.map(item => `In scope: ${item}`),
      ...scope.out.map(item => `Out of scope: ${item}`)
    ].join('\n\n')

    const found = input.fromPlanRunId === undefined ? undefined : yield* newestKeptPlan(input.fromPlanRunId)
    const kept = found?._tag === 'PlanFound' ? found.kept : undefined

    if (kept !== undefined && (kept.missionId !== missionId || kept.asked !== asked))
      return yield* new PlanInputRefused({
        reason: `Run ${found?.runId} planned another Mission, goal or scope, so this Run cannot go on from it`
      })

    const revisions = input.reviewRevisions ?? 'auto'

    let reviewed =
      kept?.plan ??
      (yield* planner('plan', { prompt: fileModePrompt(goal, scope), output: FilePlan }).pipe(
        Effect.tap(plan => keepPlan('drafted-plan', { missionId, asked, plan }))
      ))

    let held: readonly HeldConcern[] =
      kept?.concerns ??
      (yield* firstConcerns('plan-review', { asked, text: planText(reviewed) }).pipe(
        Effect.tap(concerns => keepPlan('reviewed-plan', { missionId, asked, plan: reviewed, concerns }))
      ))

    for (let round = 1; held.length > 0; round++) {
      const spent = revisionsSpent(revisions, round - 1, held)

      if (spent !== undefined) return yield* spent

      const revised = yield* reviewRevised({ plan: reviewed, concerns: held, asked, round, missionId })

      const stopped = notConverging(
        revisions,
        round,
        { text: planText(reviewed), tickets: reviewed.tickets, concerns: held },
        { text: planText(revised.plan), tickets: revised.plan.tickets, concerns: revised.concerns }
      )

      if (stopped !== undefined) return yield* stopped

      reviewed = revised.plan
      held = revised.concerns
    }

    const check = yield* reviewer('criteria-check', { prompt: criteriaPrompt(reviewed), output: CriteriaCheck })
    const { plan, rejected } = guarded(reviewed, check)

    yield* storePlan({ plan, disputed: [] }, 1)

    const tickets =
      input.repoBindingId === undefined
        ? plan.tickets
        : plan.tickets.map(ticket => ({ ...ticket, repoBindingId: ticket.repoBindingId ?? input.repoBindingId }))

    const { tasks } = yield* createTasks('file-tasks', {
      tickets: withHeldGate(tickets),
      planReviewed: true,
      missionId,
      teamId,
      ...(plan.afterMerge.length === 0 ? undefined : { afterMerge: plan.afterMerge })
    })

    return {
      ...outputOfPlan(new Drafted({ plan, rejected, revision: 1, disputed: [], asked: [asked] }), undefined, undefined),
      tasks
    }
  }).pipe(askingNobody, Effect.catchTag('StepFailed', asNeedsDecision))

/**
 * Plans from the goal and the code: the planner runs grill-with-docs, asking only the decisions that change the
 * tickets, and Plan opens a docs ChangeRequest for the ADR and glossary changes it left. A plan reviewer checks each
 * revision, and the planner answers its concerns once. Plan then checks each ticket's criteria against the base, stores
 * the spec and tickets as Run artifacts, and waits for a person to approve the revision, the planner revising it from
 * their review until they do. Then it asks what next, at most six times: build the tickets, file them as Tasks, refine
 * the plan from the user's words, or finish (ADR-0051). Nobody answering the menu files it as Tasks; started with `implement`, nobody answering
 * approves each revision and implements it. Started with mode `file`, it asks nobody: it plans the given goal and scope,
 * revises against plan review until it has no concerns, fails with ReviewNotConverging once a revision stops
 * converging, and files the tickets with the gate into the Mission. It keeps each plan and its open concerns for a Run
 * given `fromPlanRunId`, however it ends.
 */
export default defineLoop({
  id: 'plan',
  version: '5.12.0',
  intent: {
    goal: 'Plan the goal it was given into reviewed tickets, then build them, file them as Tasks or leave them, as the person chose.',
    doneWhen: [
      "The Output's `title`, `outOfScope` and `afterMerge` give the plan it made.",
      'When `implemented` is true, each entry of `tickets` says whether that ticket merged, failed or was skipped. When `implemented` is false, `tasks` lists the Tasks the plan was filed as when it was filed, and is absent otherwise.',
      'When `stopped` is present, it says why the Run stopped.',
      'In mode file, `tasks` lists every Task filed into the Mission; a NeedsDecision or ReviewNotConverging fails the Run with nothing filed.'
    ]
  },
  title: 'Plan',
  description: 'Plans a goal into reviewed tickets and a spec, then builds them or files them as Tasks.',
  input: Input,
  output: Output,
  agents: { planner: 'planner', reviewer: 'reviewer', 'plan-reviewer': 'plan-reviewer' },
  checkout: 'write',
  // A Child Run gets no more than its parent was granted, so this covers what each ticket's Build needs too.
  capabilities: [
    'agent_work',
    'ask',
    'call',
    'verify',
    'change_request',
    'write_back',
    'create_tasks',
    'create_branch',
    'merge_change_request',
    'read_change_request',
    'post_comment'
  ],
  calls: () => [build, conductor],
  run: input => {
    const { missionId, implement = false, words } = input
    const held: Held = new Map()

    return Effect.gen(function* () {
      if (input.mode === 'file') return yield* filedUnattended(input)

      const fileModeFields = (['goal', 'scope', 'teamId', 'reviewRevisions', 'fromPlanRunId'] as const).filter(
        field => input[field] !== undefined
      )

      if (fileModeFields.length > 0)
        return yield* new PlanInputRefused({ reason: `${fileModeFields.join(', ')} only apply in mode file` })

      if (words === undefined) return yield* new PlanInputRefused({ reason: 'words is required unless mode is file' })

      if (input.missionBranchUnused !== undefined) {
        const { branch: unused, layer } = input.missionBranchUnused

        yield* artifact('mission-branch', {
          kind: 'delivery',
          title: `Not delivered to the Mission's branch ${unused}`,
          text: `The Mission's target branch is \`${unused}\`. This plan neither builds on it nor delivers to it, because ${missionBranchUnusedWords[layer]}.`
        })
      }

      yield* planBased

      const first = yield* drafted({ words })
      const { docs } = first
      let { draft, reviewed: planReviewed } = yield* approvedDraft(first, implement)
      let asTasks: Filed | undefined

      for (let round = 1; round <= maxRounds; round++) {
        const { plan, revision } = draft
        const { tickets } = plan
        const isFiled = asTasks?.revision === revision

        const choice = yield* chosen({
          title: plan.title,
          filed: isFiled,
          implement,
          ...(draft.disputed.length === 0 ? undefined : { disputed: true })
        })

        switch (choice._tag) {
          case 'ImplementNow': {
            yield* heldLeftForPickup(held, missionId, tickets)

            if (asTasks?.revision !== revision) asTasks = yield* filedPlan(plan, revision, missionId, planReviewed)

            // The gate is held in Backlog, never built.
            const built = yield* builtOnceUnblocked(
              input,
              { ...plan, tickets: tickets.filter(ticket => ticket.key !== gateTicketKey) },
              asTasks.tasks
            )

            const { integrations, stopped } = built
            const delivery = yield* delivered({ title: plan.title, results: built.tickets, integrations })

            return {
              ...outputOfPlan(draft, docs, asTasks),
              implemented: true,
              tickets: built.tickets,
              deliveries: delivery.deliveries,
              ...(delivery.undelivered.length === 0 ? undefined : { undelivered: delivery.undelivered }),
              ...(stopped === undefined ? undefined : { stopped })
            }
          }

          case 'FileAsTasks':
            asTasks = yield* filedAndHeld(held, draft, missionId, planReviewed)
            break

          case 'Refine': {
            const after = yield* refined({ draft })

            if (after.revision !== draft.revision)
              ({ draft, reviewed: planReviewed } = yield* approvedDraft(after, implement))
            break
          }

          case 'Finish':
            yield* heldLeftForPickup(held, missionId)

            return outputOfPlan(draft, docs, asTasks)
        }
      }

      if (asTasks?.revision !== draft.revision) asTasks = yield* filedAndHeld(held, draft, missionId, planReviewed)

      yield* heldLeftForPickup(held, missionId)

      return {
        ...outputOfPlan(draft, docs, asTasks),
        stopped: `No decision after ${maxRounds} rounds, so the tickets are filed as Tasks for a person to pick up`
      }
    }).pipe(Effect.tapError(() => Effect.ignore(heldLeftForPickup(held, missionId))))
  }
})
