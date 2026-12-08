import { Continuing, continuingBrief, LoopOutcome, step, verify, type VerifyResult } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { implementer, plannedImplementer } from './agents'
import { CriterionAnswer, taskOf } from './build-schemas'
import { caseOf, numberedCases } from './out-of-scope'
import {
  clashingChecks,
  refusedCheck,
  Renamed,
  renamedChecks,
  renamePrompt,
  SuggestedCheck,
  unstartedRefusal
} from './suggested-check'
import { ChangeRequestSummary, ShortStatement } from './text-limits'

const Change = Schema.Struct({
  /** The ChangeRequest's title. */
  title: Schema.String,
  summary: ChangeRequestSummary,
  claims: Schema.Array(ShortStatement),
  /** The checks that run the documented commands, for a docs Outcome; Kitman runs them on every head. */
  documented: Schema.optional(Schema.Array(SuggestedCheck)),
  /** The check that rolls a migration back; Kitman runs it on every head. */
  rollback: Schema.optional(SuggestedCheck),
  /** Each acceptance criterion of the Task, answered; empty when it has none, left out when building from words. */
  criteria: Schema.optional(Schema.Array(CriterionAnswer)),
  /** Checks to run when the repository has none approved, from its package scripts or CI config. */
  checks: Schema.optional(Schema.Array(SuggestedCheck))
})

type SuggestedCheckType = typeof SuggestedCheck.Type

const Criteria = Schema.Struct({ criteria: Schema.Array(CriterionAnswer) })

const proofGuidance =
  "Give each the command itself, with a `name` of letters, digits, `.`, `_`, `:` and `-` that no check of the repository has, unless it is exactly an approved check's name, command and directory. Kitman runs them on every head; a narrower command than an approved check is its own check."

const outcomeGuidance = {
  feature: 'Deliver the whole scope; review checks it was met.',
  bug: 'Your failing test is already in place: make it pass.',
  refactor: 'Keep behaviour exactly as it is; the approved verifications must pass before and after.',
  investigation: 'Investigate and report what you found, with its sources.',
  docs: `Name, in \`documented\`, a check for each command you documented that runs exactly it. ${proofGuidance}`,
  migration: `Name, in \`rollback\`, the check that rolls the migration back. ${proofGuidance}`,
  performance: 'Make it faster without changing behaviour.'
} as const satisfies { readonly [outcome in LoopOutcome]: string }

const criteriaGuidance =
  'If your brief has a Task, answer each of its acceptance criteria in `criteria`: met, with the test or file that shows it; after_merge, with why it can only be seen once merged; or not_met, with why. Give an empty `criteria` when the Task has none.'

const outOfScopeGuidance = (cases: readonly string[]) =>
  cases.length === 0
    ? []
    : [
        [
          "The Task's Out of scope list is these numbered cases. Do not build them: Review reports a problem in one without holding the change for it, unless it is a blocker, such as a security hole or lost data.",
          ...numberedCases(cases),
          "A criterion that is not met only because it falls in one of these is not_met, with `outOfScope` set to the case's number; Review says whether it agrees."
        ].join('\n')
      ]

const checksGuidance =
  'If your brief lists no approved verifications for this repository, name in `checks` the commands from its package scripts or CI config that test, lint and typecheck it, each with a `name` of letters, digits, `.`, `_`, `:` and `-` only, such as `unit-tests`; Kitman runs them and labels them as suggested by you.'

/** How Build and Errand adapt the implement skill to a Step. */
export const implementAdaptation =
  'You run the implement skill as a Kitman Step. The work is in this prompt and your brief, so fetch no ticket. Leave your changes uncommitted: the Run owns the branch. Skip its final code-review: a Review run or a person reviews the change.'

const implementPrompt = (
  task: string,
  outcome: LoopOutcome | undefined,
  continuing: Continuing | undefined,
  cases: readonly string[]
) =>
  [
    ...(continuing === undefined ? [] : [continuingBrief(continuing), 'Fix forward from there.']),
    `Build ${task}`,
    implementAdaptation,
    ...(outcome === undefined ? [] : [outcomeGuidance[outcome]]),
    'Commit nothing yourself: Kitman pushes what you leave in the workspace. Give the ChangeRequest a title and a summary, and list as claims what you believe but Kitman has not checked, such as "the tests pass".',
    ...outOfScopeGuidance(cases),
    criteriaGuidance,
    checksGuidance
  ].join('\n\n')

const criteriaPrompt = (unanswered: boolean, unmet: readonly CriterionAnswer[], cases: readonly string[]) =>
  [
    unanswered
      ? "You did not answer the Task's acceptance criteria. Answer each one before anyone reviews the change."
      : 'These acceptance criteria are not met yet. Meet them, or say why they cannot be met here, such as an answer under Answers so far that put them out of scope; do not ask that Question again:',
    ...unmet.map(answer => `- ${answer.criterion}: ${answer.detail}`),
    ...outOfScopeGuidance(cases),
    criteriaGuidance
  ].join('\n\n')

type ProofLaunch = {
  readonly checks: readonly string[]
  readonly suggested?: readonly SuggestedCheckType[]
  readonly extra: readonly SuggestedCheckType[]
}

type Proofs = Pick<typeof Change.Type, 'documented' | 'rollback'>

/** The checks a docs or migration change names to prove it, which Kitman runs on every head. */
export const proofsOf = (outcome: LoopOutcome | undefined, change: Proofs) => {
  if (outcome === 'docs') return change.documented ?? []

  return outcome === 'migration' && change.rollback !== undefined ? [change.rollback] : []
}

/**
 * Kitman refuses a check it will not run as soon as the implementer names one, so it can correct it before the review:
 * it runs the proofs at once, and refuses every name it will not take and every command that does not start together.
 */
const runnableProofs = (
  outcome: LoopOutcome | undefined,
  change: Proofs & Pick<typeof Change.Type, 'checks'>,
  reproducing: SuggestedCheckType | undefined
) =>
  Effect.gen(function* () {
    const kept = reproducing === undefined ? [] : [reproducing]

    const checked = <E, R>(
      {
        checks,
        proofs
      }: { readonly checks: readonly SuggestedCheckType[]; readonly proofs: readonly SuggestedCheckType[] },
      verified: (launch: ProofLaunch) => Effect.Effect<VerifyResult, E, R>
    ) =>
      proofs.length === 0
        ? Effect.suspend(() => {
            const clash = clashingChecks('implemented', [...kept, ...checks])

            return clash === undefined ? Effect.void : Effect.fail(clash)
          })
        : verified({ checks: [], ...(checks.length === 0 ? undefined : { suggested: checks }), extra: proofs }).pipe(
            Effect.flatMap(result => {
              const refusal = unstartedRefusal('implemented', result, proofs)

              return refusal === undefined ? Effect.void : Effect.fail(refusal)
            })
          )

    const named = { checks: change.checks ?? [], proofs: proofsOf(outcome, change) }

    const { checks, proofs } = yield* checked(named, launch => verify('proofs', launch)).pipe(
      Effect.as(named),
      Effect.catchTag('StepFailed', error =>
        refusedCheck(error)
          ? Effect.gen(function* () {
              const all = [...named.checks, ...named.proofs]

              const renamed = renamedChecks(
                all,
                yield* implementer('rename', { prompt: renamePrompt(error.reason, all, kept), output: Renamed })
              )

              const again = {
                checks: renamed.slice(0, named.checks.length),
                proofs: renamed.slice(named.checks.length)
              }

              yield* checked(again, launch => verify('proofs-renamed', launch))

              return again
            })
          : Effect.fail(error)
      )
    )

    return {
      ...(change.checks === undefined ? undefined : { checks }),
      ...(outcome === 'docs' && change.documented !== undefined ? { documented: proofs } : undefined),
      ...(outcome === 'migration' && change.rollback !== undefined ? { rollback: proofs[0] } : undefined)
    }
  })

const caution = { met: 0, after_merge: 1, not_met: 2 } as const

/** One answer per criterion; one answered two ways counts as the less settled. */
const oneAnswerEach = (criteria: readonly CriterionAnswer[]) => [
  ...criteria
    .reduce((answers, answer) => {
      const known = answers.get(answer.criterion)

      return known === undefined || caution[answer.status] > caution[known.status]
        ? answers.set(answer.criterion, answer)
        : answers
    }, new Map<string, CriterionAnswer>())
    .values()
]

/** The change is in the workspace, with the Task's acceptance criteria answered; none when it has none. */
export class Implemented extends Schema.TaggedClass<Implemented>()('Implemented', {
  ...Change.fields,
  criteria: Schema.Array(CriterionAnswer)
}) {}

/**
 * Has the Loop's `implementer`, or its `planned-implementer` for a plan-reviewed Task's first implementation, implement the Task or words and answer the Task's acceptance criteria, sending what is
 * missing or unmet back once.
 */
export const implemented = step('implemented', {
  payload: {
    words: Schema.optional(Schema.String).annotate({ description: 'What to build; the Task when left out.' }),
    taskId: Schema.optional(Schema.String).annotate({
      description: 'The Task whose acceptance criteria the change answers.'
    }),
    outcome: Schema.optional(LoopOutcome).annotate({ description: 'The Outcome the change must prove.' }),
    continuing: Schema.optional(Continuing).annotate({
      description: 'The earlier Run whose branch this one continues.'
    }),
    cases: Schema.optional(Schema.Array(Schema.String)).annotate({
      description: "The Task's Out of scope list, which the implementer does not build."
    }),
    reproducing: Schema.optional(SuggestedCheck).annotate({
      description: "The bug's reproducing check, whose name the implementer's checks may not take for another command."
    }),
    planReviewed: Schema.optional(Schema.Boolean).annotate({
      description:
        'Plan review passed the Task and this is its first implementation: the `planned-implementer` makes it.'
    })
  },
  success: Implemented,
  run: ({ words, taskId, outcome, continuing, cases = [], reproducing, planReviewed }) =>
    Effect.gen(function* () {
      const work = {
        skill: 'implement',
        prompt: implementPrompt(taskOf(words), outcome, continuing, cases),
        output: Change
      }

      const change = yield* planReviewed === true
        ? plannedImplementer('implement', work)
        : implementer('implement', work)

      // An empty list says the Task has none; only a missing one goes back.
      const unanswered = taskId !== undefined && change.criteria === undefined

      // A criterion the implementer puts in an Out of scope case is Review's to judge, not sent back.
      const unmet = (change.criteria ?? []).filter(
        answer => answer.status === 'not_met' && caseOf(cases, answer) === undefined
      )

      const { criteria } =
        !unanswered && unmet.length === 0
          ? { criteria: change.criteria ?? [] }
          : yield* implementer('criteria', { prompt: criteriaPrompt(unanswered, unmet, cases), output: Criteria })

      return new Implemented({
        ...change,
        ...(yield* runnableProofs(outcome, change, reproducing)),
        criteria: oneAnswerEach(criteria)
      })
    })
})
