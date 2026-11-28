import {
  agentWork,
  agentWorkOnce,
  artifact,
  ask,
  call,
  changeRequest,
  ChangeRequestResult,
  ChildFailed,
  createTasks,
  CreateTasksResult,
  defineLoop,
  integrationBranch,
  isPlanApproval,
  mergeChangeRequest,
  PlanAddressed,
  PlanApproval,
  PlanDeclined,
  type PlanReview,
  type PlanTicket,
  readPlanReview,
  planWaves,
  UnattendedPlanApproval,
  type IntegrationBranch
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import build from './build'
import {
  DeclinedConcern,
  disputedText,
  outOfScopeText,
  reviewPlan,
  ScopedTickets,
  ticketText,
  type DisputedConcern
} from './plan-review'

const Input = Schema.Struct({
  /** What to plan. */
  words: Schema.String,
  /** The Team's default RepoBinding when left out. */
  repoBindingId: Schema.optional(Schema.String),
  /** The branch the plan is delivered to; each repository's default branch when left out. */
  branch: Schema.optional(Schema.String),
  /** The Project the plan's Tasks land in. */
  projectId: Schema.optional(Schema.String),
  /** Approves each revision and implements it when nobody answers within an hour; files it as Tasks otherwise. */
  implement: Schema.optional(Schema.Boolean)
})

const Plan = Schema.Struct({
  title: Schema.String,
  /** The spec, as Markdown. */
  spec: Schema.String,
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

const Output = Schema.Struct({
  title: Schema.String,
  outOfScope: Schema.Array(Schema.String),
  afterMerge: Schema.Array(Schema.String),
  /** Tickets the base already does all of, left out of the plan. */
  rejected: Schema.Array(Rejected),
  /** Why the Run stopped where it did, when it was not a person's choice. */
  stopped: Schema.optional(Schema.String),
  implemented: Schema.Boolean,
  tickets: Schema.Array(TicketResult),
  /** One ChangeRequest per repository with merged work, from its integration branch into its base branch. */
  deliveries: Schema.Array(ChangeRequestResult),
  /** The Task made for each ticket by File as Tasks. */
  tasks: Schema.optional(CreateTasksResult.fields.tasks),
  /** The ChangeRequest for the ADRs and glossary the grilling changed. */
  docs: Schema.optional(ChangeRequestResult)
})

const menu = ['Implement now', 'File as Tasks', 'Refine', 'Finish'] as const

type Choice = (typeof menu)[number]

/** Menu rounds before the plan is filed as Tasks for a person to pick up. */
const maxRounds = 6

const menuDescriptions: Record<Choice, string> = {
  'Implement now': 'Builds the tickets in dependency order and delivers them.',
  'File as Tasks': 'Makes a Task of each ticket, to build later.',
  Refine: 'You say what to change and the planner rewrites it.',
  Finish: 'Ends the Run with the plan as it is.'
}

const onConflict = ['Rebuild on the integration branch', 'Skip'] as const

const onHeld = ['Merge again', ...onConflict] as const

const onUnverified = ['Skip', 'Merge'] as const

const onFailure = ['Retry with a steer', 'Skip it and its dependents', 'Stop here'] as const

const ticketRules = [
  'Each ticket is one Build: a vertical slice an agent can implement, review and deliver as one ChangeRequest. Give it a short unique key, and list in blockedBy the keys of the tickets whose code it needs; tickets never block each other in a cycle. Set repoBindingId only when it changes another repository than the plan, keep one repository per ticket, and no cycle across repositories. Set outcome to the kind of change: feature, bug, refactor, docs, migration, investigation or performance.',
  'Give each ticket its promise: one sentence that says what is true once it is done. List in its outOfScope the cases it does not handle. Two promises are two tickets.',
  "Each acceptance criterion is something a Build can show before its ChangeRequest: a behaviour a test or a check proves. A text search is never a criterion, nor is something the code already does. Outcomes only visible after merge go under afterMerge, not under a ticket's criteria."
].join('\n\n')

const planPrompt = (words: string) =>
  [
    `Plan this: ${words}`,
    'You run the grill-with-docs skill as a Kitman Step. Interview the person with the Kitman MCP ask tool, one question at a time, and ask only what changes what gets built: a clear goal needs no interview. Write the ADR and glossary changes the grilling settles in the checkout, and no other files.',
    'Then write the spec and the tickets from the goal, the code and the answers.',
    ticketRules,
    'List in outOfScope what the plan deliberately leaves out, one item each; each holds the Builds of its tickets.',
    'If you left ADR or glossary changes, give docs a ChangeRequest title and a summary of the decisions; Kitman opens it. Your Output is the plan, and Kitman stores it.'
  ].join('\n\n')

const planText = (plan: Plan) =>
  [
    `# ${plan.title}`,
    plan.spec,
    ...(plan.outOfScope.length === 0 ? [] : ['## Out of scope', plan.outOfScope.map(item => `- ${item}`).join('\n')]),
    ...(plan.afterMerge.length === 0 ? [] : ['## After merge', plan.afterMerge.map(item => `- ${item}`).join('\n')]),
    '## Tickets',
    ...plan.tickets.map(ticketText)
  ].join('\n\n')

/** The plan as a person reads it, with what the plan reviewer still disputes. */
const documentText = (plan: Plan, disputed: readonly DisputedConcern[]) =>
  [planText(plan), ...disputedText(disputed)].join('\n\n')

const refinePrompt = (document: string, words: string) =>
  [`Change the plan as the user asks: ${words}`, ticketRules, document].join('\n\n')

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
    ticketRules,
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
    ? agentWorkOnce(step, { agent: 'planner', prompt: [prompt, ticketRules].join('\n\n'), output: Reworked }).pipe(
        Effect.map(({ declined, ...plan }) => ({ plan: { plan }, declined }))
      )
    : agentWorkOnce(step, {
        agent: 'planner',
        prompt: [prompt, ticketRules, answeredText(answered)].join('\n\n'),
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
const checked = (draft: Draft, revision: number, asked: readonly string[]) =>
  Effect.gen(function* () {
    const reviewed = yield* reviewPlan(`plan-review:${revision}`, {
      plan: draft,
      asked: asked.join('\n\n'),
      text: ({ plan }) => planText(plan),
      revise: (step, prompt) => rework(step, prompt, draft.answered)
    })

    const check = yield* agentWork(`criteria-check:${revision}`, {
      agent: 'reviewer',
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
  suffix: string,
  revision: number
) =>
  Effect.gen(function* () {
    yield* artifact(`spec${suffix}`, {
      kind: 'plan_spec',
      title: plan.title,
      text: plan.spec,
      data: { outOfScope: [...plan.outOfScope] }
    })
    yield* artifact(`tickets${suffix}`, {
      kind: 'plan_tickets',
      title: `Tickets for ${plan.title}`,
      text: plan.tickets.map(ticketText).join('\n\n'),
      data: plan.tickets.map(({ repoBindingId, outcome, ...ticket }) => ({
        ...ticket,
        acceptanceCriteria: [...ticket.acceptanceCriteria],
        blockedBy: [...ticket.blockedBy],
        outOfScope: [...ticket.outOfScope],
        ...(repoBindingId === undefined ? undefined : { repoBindingId }),
        ...(outcome === undefined ? undefined : { outcome })
      }))
    })
    yield* artifact(`document${suffix}`, {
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

const settled = (ticket: PlanTicket, result: Omit<TicketResult, 'key' | 'title'>): TicketResult => ({
  key: ticket.key,
  title: ticket.title,
  ...result
})

/**
 * Builds a ticket from the integration head, then merges its ChangeRequest into the integration branch. When verify
 * never ran some of its tests, the user chooses to merge it or skip it. On a conflict the user chooses to rebuild from
 * the head as it is now, or to give the ticket up; on a merge the forge only holds back, also to merge it again.
 * `steer` is a person's words for a retry; `label` names its Steps apart from the first try's.
 */
const buildTicket = (
  ticket: PlanTicket,
  start: IntegrationBranch,
  taskId: string | undefined,
  retry?: { readonly label: string; readonly steer: string }
) =>
  Effect.gen(function* () {
    let head = start
    const name = retry === undefined ? ticket.key : `${ticket.key}:${retry.label}`

    for (let attempt = 1; ; attempt++) {
      const suffix = attempt === 1 ? '' : `:${attempt}`

      const words =
        retry === undefined
          ? taskId === undefined
            ? { words: buildWords(ticket) }
            : undefined
          : { words: `${buildWords(ticket)}\n\nAn earlier Build of this failed. ${retry.steer}` }

      const built = yield* call(`build:${name}${suffix}`, build, {
        ...words,
        ...(taskId === undefined ? undefined : { taskId }),
        repoBindingId: head.repoBindingId,
        branch: head.branch,
        revision: head.revision,
        // Plan merges each Build's ChangeRequest into its integration branch itself.
        land: false
      }).pipe(
        Effect.catchTags({
          ChildFailed: (failure: ChildFailed) => Effect.succeed(failure),
          // Kitman refuses a Build on a Task that already has a Run, such as one pickup started.
          StepFailed: refused =>
            refused.code === 'task_run_unsettled'
              ? Effect.succeed(new ChildFailed({ step: refused.step, loop: build.id, reason: refused.reason }))
              : Effect.fail(refused)
        })
      )

      if (built instanceof ChildFailed)
        return settled(ticket, { status: 'failed', repoBindingId: head.repoBindingId, reason: built.reason })

      const delivered = { repoBindingId: head.repoBindingId, changeRequest: built.changeRequest }

      if (built.notRun !== undefined && built.notRun.length > 0) {
        const unverified = yield* ask(`unverified:${name}${suffix}`, {
          prompt: `Verify never ran some tests of the ChangeRequest for ${ticket.key} (${built.changeRequest.url}):\n${built.notRun.map(item => `- ${item}`).join('\n')}\n\nMerge it once they pass by hand, or skip it and the tickets it blocks?`,
          options: [
            { value: 'Skip', description: 'Leaves it and the tickets it blocks unmerged.' },
            { value: 'Merge', description: 'Merges it into the integration branch, for when the tests pass by hand.' }
          ] satisfies { readonly value: (typeof onUnverified)[number]; readonly description: string }[],
          recommended: 'Skip',
          recommendationReason: 'Nobody has seen these tests pass, so merging would land them as if they had.',
          default: 'Skip',
          timeout: '1 day'
        })

        if (unverified === 'Skip')
          return settled(ticket, { status: 'skipped', ...delivered, reason: 'Verify never ran some of its tests' })
      }

      const rebuild = {
        value: 'Rebuild on the integration branch',
        description: 'Builds the ticket again from the branch as it is now.'
      } as const

      const skip = { value: 'Skip', description: 'Leaves it and the tickets it blocks undelivered.' } as const
      let choice: (typeof onHeld)[number] = 'Merge again'
      let refusal = `It conflicted with ${head.branch}`

      for (let again = 0; choice === 'Merge again'; again++) {
        const label = again === 0 ? suffix : `${suffix}:again:${again}`

        // Only what the Build verified merges; a commit pushed to its branch since is rebuilt or skipped like a
        // conflict. The integration branch's own ChangeRequest is verified again, so one behind it is rebased onto it.
        const merged = yield* mergeChangeRequest(`merge:${name}${label}`, {
          changeRequestId: built.changeRequest.id,
          head: built.revision,
          rebase: true
        })

        if (merged.status === 'merged') return settled(ticket, { status: 'merged', ...delivered })
        const request = `The ChangeRequest for ${ticket.key} (${built.changeRequest.url})`

        if (merged.status === 'conflict' && merged.reason === 'not_ready') {
          refusal = `The forge held it back from ${head.branch}`

          choice = yield* ask(`conflict:${name}${label}`, {
            prompt: `${request} cannot merge into ${head.branch} yet: the forge holds it back, as for approvals, unresolved discussions, a draft or a pipeline that must pass first. Merge it again once that is settled, rebuild ${ticket.key} on the integration branch as it is now, or skip it and the tickets it blocks?`,
            options: [
              {
                value: 'Merge again',
                description: 'Tries the merge again, for once whatever holds it back is settled.'
              },
              rebuild,
              skip
            ] satisfies { readonly value: (typeof onHeld)[number]; readonly description: string }[],
            recommended: 'Merge again',
            recommendationReason:
              'Nothing conflicts, so a rebuild meets the same hold, and skipping also drops every ticket it blocks.',
            default: 'Skip',
            timeout: '1 hour'
          })
        } else {
          const behind = merged.status === 'conflict' && merged.reason === 'behind'
          refusal = `${behind ? 'It stayed behind' : 'It conflicted with'} ${head.branch}`

          choice = yield* ask(`conflict:${name}${label}`, {
            prompt: `${request} ${merged.status === 'moved' ? 'changed after it was built' : `${behind ? 'is behind' : 'conflicts with'} ${head.branch}`}. Rebuild ${ticket.key} on the integration branch as it is now, or skip it and the tickets it blocks?`,
            options: [rebuild, skip] satisfies {
              readonly value: (typeof onConflict)[number]
              readonly description: string
            }[],
            recommended: 'Rebuild on the integration branch',
            recommendationReason:
              'A rebuild on the current branch usually resolves a conflict, and skipping also drops every ticket it blocks.',
            default: 'Skip',
            timeout: '1 hour'
          })
        }
      }

      if (choice === 'Skip') return settled(ticket, { status: 'failed', ...delivered, reason: refusal })

      head = yield* integrationBranch(`rebuild-from:${name}:${attempt + 1}`, {
        repoBindingId: head.repoBindingId
      })
    }
  })

const deliveryBody = (plan: Plan, results: readonly TicketResult[]) => {
  const line = (result: TicketResult) =>
    result.status === 'merged' && result.changeRequest !== undefined
      ? `- **${result.key}** [${result.title}](${result.changeRequest.url}); its evidence is on that ChangeRequest`
      : `- **${result.key}** ${result.title}: ${result.reason ?? result.status}`

  const section = (title: string, status: TicketResult['status']) => {
    const lines = results.flatMap(result => (result.status === status ? [line(result)] : []))

    return lines.length === 0 ? [] : [`## ${title}`, lines.join('\n')]
  }

  return [
    `Delivers the plan "${plan.title}".`,
    ...section('Merged', 'merged'),
    ...section('Failed', 'failed'),
    ...section('Skipped', 'skipped')
  ].join('\n\n')
}

type Filed = { readonly revision: number; readonly tasks: typeof CreateTasksResult.Type.tasks }

/**
 * Makes a Task per ticket (or takes those File as Tasks made of this revision), then builds the tickets in waves on an
 * integration branch per repository: a wave starts from the integration heads once its blockers' ChangeRequests are
 * merged, so each Build contains its blockers' code. A failed ticket asks: retry it with a person's steer, skip it and
 * its dependents (the default), or stop. Finally one ChangeRequest per repository delivers the integration branch.
 */
const implement = (
  input: typeof Input.Type,
  plan: Plan,
  revision: number,
  planReviewed: boolean,
  filed: Filed | undefined
) =>
  Effect.gen(function* () {
    const tasks =
      filed?.revision === revision
        ? filed.tasks
        : (yield* createTasks('tasks', {
            tickets: plan.tickets,
            builds: true,
            planReviewed,
            ...(input.projectId === undefined ? undefined : { projectId: input.projectId })
          })).tasks

    const taskOf = new Map(tasks.map(task => [task.key, task.taskId]))
    const results = new Map<string, TicketResult>()
    const waves = yield* planWaves(plan.tickets)
    let stopped: string | undefined

    for (const [index, wave] of waves.entries()) {
      const ready: PlanTicket[] = []

      for (const ticket of wave) {
        const unmerged = ticket.blockedBy.find(key => results.get(key)?.status !== 'merged')

        if (stopped !== undefined) results.set(ticket.key, settled(ticket, { status: 'skipped', reason: stopped }))
        else if (unmerged === undefined) ready.push(ticket)
        else
          results.set(
            ticket.key,
            settled(ticket, { status: 'skipped', reason: `blocked by ${unmerged}, which was not merged` })
          )
      }

      const repoOf = (ticket: PlanTicket) => ticket.repoBindingId ?? input.repoBindingId
      const heads = new Map<string | undefined, IntegrationBranch>()

      for (const repo of new Set(ready.map(repoOf)))
        heads.set(
          repo,
          yield* integrationBranch(
            `integration:wave-${index + 1}:${repo ?? 'default'}`,
            repo === undefined ? {} : { repoBindingId: repo }
          )
        )

      const built = yield* Effect.forEach(
        ready.flatMap(ticket => {
          const head = heads.get(repoOf(ticket))

          return head === undefined ? [] : [buildTicket(ticket, head, taskOf.get(ticket.key))]
        }),
        building => building,
        { concurrency: 'unbounded' }
      )

      for (const first of built) {
        const ticket = ready.find(entry => entry.key === first.key)
        let result = first

        for (let retry = 1; ticket !== undefined && result.status === 'failed' && stopped === undefined; retry++) {
          const choice = yield* ask(`failed:${ticket.key}:${retry}`, {
            prompt: `The Build of ${ticket.key} failed: ${result.reason ?? 'no reason given'}. Retry it with a steer, skip it and the tickets it blocks, or stop here?`,
            options: onFailure,
            recommended: 'Retry with a steer',
            recommendationReason:
              'The reason it failed is above, so a steer can aim the retry at it; skipping also drops the tickets it blocks.',
            default: 'Skip it and its dependents',
            timeout: '1 hour'
          })

          if (choice === 'Skip it and its dependents') break

          if (choice === 'Stop here') {
            stopped = `Stopped after ${ticket.key} failed`
            break
          }

          const steer = yield* ask(`steer:${ticket.key}:${retry}`, {
            prompt: `What should the retry of ${ticket.key} do differently?`,
            freeText: true,
            recommended: `Address the failure: ${result.reason ?? 'find out why it failed first'}`,
            recommendationReason: 'Pointing the retry at the reason it failed is the least a steer should do.',
            default: null
          })

          const head = yield* integrationBranch(`integration:${ticket.key}:retry-${retry}`, {
            ...(repoOf(ticket) === undefined ? undefined : { repoBindingId: repoOf(ticket) })
          })

          result = yield* buildTicket(ticket, head, taskOf.get(ticket.key), { label: `retry-${retry}`, steer })
        }

        results.set(result.key, result)
      }
    }

    const ordered = plan.tickets.flatMap(ticket => results.get(ticket.key) ?? [])

    const repos = [
      ...new Set(ordered.flatMap(result => (result.status === 'merged' ? (result.repoBindingId ?? []) : [])))
    ]

    const deliveries = yield* Effect.forEach(repos, repo =>
      changeRequest(`deliver:${repo}`, {
        title: plan.title,
        body: deliveryBody(
          plan,
          ordered.filter(result => result.repoBindingId === repo || result.repoBindingId === undefined)
        ),
        integration: repo
      })
    )

    return { tickets: ordered, deliveries, tasks, ...(stopped === undefined ? undefined : { stopped }) }
  })

/**
 * Plans from the goal and the code: the planner runs grill-with-docs, asking only the decisions that change the
 * tickets, and Plan opens a docs ChangeRequest for the ADR and glossary changes it left. A plan reviewer checks each
 * revision, and the planner answers its concerns once. Plan then checks each ticket's criteria against the base, stores
 * the spec and tickets as Run artifacts, and waits for a person to approve the revision, the planner revising it from
 * their review until they do. Then it asks what next, at most six times: build the tickets, file them as Tasks, refine
 * the plan from the user's words, or finish (ADR-0051). Nobody answering the menu files it as Tasks; started with
 * `implement`, nobody answering approves each revision and implements it.
 */
export default defineLoop({
  id: 'plan',
  version: '3.1.0',
  title: 'Plan',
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
    'merge_change_request',
    'read_change_request',
    'post_comment'
  ],
  calls: () => [build],
  run: input =>
    Effect.gen(function* () {
      const drafted = yield* agentWorkOnce('plan', {
        agent: 'planner',
        skill: 'grill-with-docs',
        prompt: planPrompt(input.words),
        output: Plan
      })

      const docs =
        drafted.docs === undefined
          ? undefined
          : yield* changeRequest('docs', { title: drafted.docs.title, body: drafted.docs.summary })

      let revision = 1
      const asked = [input.words]
      let { plan, rejected, disputed } = yield* checked({ plan: drafted }, revision, asked)
      let filed: Filed | undefined
      let planReviewed = false

      yield* storePlan({ plan, disputed }, '', revision)

      const project = input.projectId === undefined ? undefined : { projectId: input.projectId }

      // Filed tickets by key, held from pickup while this Run could still build them as its own Child Runs.
      const held = new Map<string, PlanTicket>()
      let implementing = false

      const file = (step: string) =>
        Effect.gen(function* () {
          const made = yield* createTasks(step, { tickets: plan.tickets, builds: true, planReviewed, ...project })

          for (const ticket of plan.tickets) held.set(ticket.key, ticket)
          filed = { revision, tasks: made.tasks }
        })

      /** Leaves the held Tasks, but for those Implement now builds, for pickup to start. */
      const release = (building: readonly PlanTicket[] = []) => {
        const tickets = [...held.values()].filter(ticket => !building.some(built => built.key === ticket.key))

        held.clear()

        return tickets.length === 0
          ? Effect.void
          : Effect.asVoid(createTasks('release-tasks', { tickets, releases: true, ...project }))
      }

      const ended = (rest: { readonly implemented: boolean; readonly stopped?: string }) => ({
        title: plan.title,
        outOfScope: plan.outOfScope,
        afterMerge: plan.afterMerge,
        rejected,
        tickets: [],
        deliveries: [],
        ...(filed === undefined ? undefined : { tasks: filed.tasks }),
        ...(docs === undefined ? undefined : { docs }),
        ...rest
      })

      /** Asks a person to approve the revision, and has the planner revise it from their comments until they do. */
      const approve = () =>
        Effect.gen(function* () {
          for (;;) {
            const answer = yield* ask(`review:${revision}`, {
              prompt: [
                `Review revision ${revision} of the plan "${plan.title}": approve it, or request changes by commenting on what should change.`,
                ...(disputed.length === 0
                  ? []
                  : [
                      `The plan reviewer still disputes ${disputed.length} point${disputed.length === 1 ? '' : 's'}, listed at the end of the plan.`
                    ])
              ].join(' '),
              freeText: true,
              recommended: PlanApproval,
              recommendationReason: 'Approve it once the plan reads right; until then the Run waits for you.',
              ...(input.implement === true
                ? { default: UnattendedPlanApproval, timeout: '1 hour' }
                : { default: null }),
              unattendedAuto: UnattendedPlanApproval
            })

            if (isPlanApproval(answer)) {
              planReviewed = disputed.length === 0 || answer !== UnattendedPlanApproval

              return
            }

            const review = readPlanReview(answer, revision, documentText(plan, disputed))

            const revised = yield* agentWorkOnce(`revise-plan:${revision}`, {
              agent: 'planner',
              prompt: revisePrompt(documentText(plan, disputed), review),
              output: Revised
            })

            const { addressed, declined, ...next } = revised
            const before = plan
            const count = review.comments.length

            revision++
            asked.push(commentsText(review))

            const ready = yield* checked({ plan: next, answered: { review, addressed, declined } }, revision, asked)

            ;({ plan, rejected, disputed } = ready)
            yield* storePlan(ready, `:review-${revision}`, revision)
            yield* artifact(`changes:review-${revision}`, {
              kind: 'plan_changes',
              title: `Revision ${revision} of ${plan.title}`,
              text: changelog(before, plan, `${count} review comment${count === 1 ? '' : 's'}`)
            })
          }
        })

      const decide = Effect.gen(function* () {
        for (let round = 1; round <= maxRounds; round++) {
          const isFiled = filed?.revision === revision

          const options = menu.filter(option => !(option === 'File as Tasks' && isFiled))

          const fallback: Choice = input.implement === true ? 'Implement now' : isFiled ? 'Finish' : 'File as Tasks'

          const answer = yield* ask(`next:${round}`, {
            prompt: `What next for the plan "${plan.title}"?`,
            options: options.map(option => ({ value: option, description: menuDescriptions[option] })),
            recommended: fallback,
            recommendationReason:
              fallback === 'Implement now'
                ? 'You asked for the plan to be implemented.'
                : fallback === 'Finish'
                  ? 'The plan is filed as Tasks, so nothing is lost by finishing.'
                  : 'Filing keeps the plan as Tasks a person or a Build can pick up later.',
            default: fallback,
            timeout: '1 hour'
          })

          const choice = menu.find(option => option === answer) ?? fallback

          switch (choice) {
            case 'Finish':
              yield* release()

              return ended({ implemented: false })
            case 'Implement now': {
              implementing = true
              yield* release(plan.tickets)

              const delivered = yield* implement(input, plan, revision, planReviewed, filed)

              return { ...ended({ implemented: true }), ...delivered }
            }

            case 'File as Tasks':
              yield* file(`file-tasks:${round}`)
              break

            case 'Refine': {
              const words = yield* ask(`refine:${round}`, {
                prompt: 'What should change in the plan?',
                freeText: true,
                informationOnly: true,
                recommendationReason: 'You chose to refine it, so only you know what should change.'
              })

              const refined = yield* agentWorkOnce(`refine-plan:${round}`, {
                agent: 'planner',
                prompt: refinePrompt(documentText(plan, disputed), words),
                output: Plan
              })

              const before = plan

              revision++
              asked.push(words)
              ;({ plan, rejected, disputed } = yield* checked({ plan: refined }, revision, asked))
              yield* storePlan({ plan, disputed }, `:${round}`, revision)
              yield* artifact(`changes:${round}`, {
                kind: 'plan_changes',
                title: `Revision ${revision} of ${plan.title}`,
                text: changelog(before, plan, words)
              })
              yield* approve()
              break
            }
          }
        }

        if (filed?.revision !== revision) yield* file('file-tasks:last')
        yield* release()

        return ended({
          implemented: false,
          stopped: `No decision after ${maxRounds} rounds, so the tickets are filed as Tasks for a person to pick up`
        })
      })

      yield* approve()

      return yield* decide.pipe(Effect.tapError(() => (implementing ? Effect.void : Effect.ignore(release()))))
    })
})
