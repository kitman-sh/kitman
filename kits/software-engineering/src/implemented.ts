import {
  Continuing,
  continuingBrief,
  LoopOutcome,
  step,
  verify,
  type VerifyResult,
  WorkDomain
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { implementer, plannedImplementer } from './agents'
import { CriterionAnswer, taskOf } from './build-schemas'
import { Conclusion, conclusionGuidance } from './conclusion'
import { caseOf, numberedCases } from './out-of-scope'
import { changedCheck, Rebinding, rebindPrompt, rebound, runningCheck, setUpWith } from './reproducing-test'
import { splitOffTo, TaskSplitEntry } from './task-split'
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
  /** What an investigation found, with its sources; required for that Outcome. */
  conclusion: Schema.optional(Conclusion),
  /** Each acceptance criterion of the Task, answered; empty when it has none, left out when building from words. */
  criteria: Schema.optional(Schema.Array(CriterionAnswer)),
  /** Checks to run when the base branch declares none: those the change adds, or from its package scripts or CI config. */
  checks: Schema.optional(Schema.Array(SuggestedCheck)),
  /** The command that runs only a bug's reproducing test, when it was renamed or moved. */
  reproducing: Schema.optional(Rebinding),
  /** Each entry of the split a person approved, which Kitman files as a new Task. */
  split: Schema.optional(
    Schema.Array(
      Schema.Struct({
        /** The criteria it moves, in the Task's exact words. */
        criteria: Schema.Array(Schema.String),
        /** The new Task's description. */
        body: Schema.String
      })
    )
  )
})

type SuggestedCheckType = typeof SuggestedCheck.Type

const Criteria = Schema.Struct({ criteria: Schema.Array(CriterionAnswer), reproducing: Schema.optional(Rebinding) })

const proofGuidance =
  "Give each the command itself, with a `name` of letters, digits, `.`, `_`, `:` and `-` that no check of the repository has, unless it is exactly that check's name, command and directory. Kitman runs them on every head; a narrower command than a repository check is its own check."

const outcomeGuidance = {
  feature: 'Deliver the whole scope; review checks it was met.',
  bug: 'Your failing test is already in place: make it pass.',
  refactor: "Keep behaviour exactly as it is; the repository's checks must pass before and after.",
  investigation: `Investigate, and make the change to the repository the work asks for, such as a research note. ${conclusionGuidance}`,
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

const namedChecksGuidance =
  'Name in `checks` the commands that test, lint and typecheck it: the checks your change adds, each by the command that runs it, such as `mise run test`, or else the commands of its package scripts or CI config. Give each a `name` of letters, digits, `.`, `_`, `:` and `-` only, such as `unit-tests`; Kitman runs them and labels them as suggested by you.'

const checksGuidance = `Kitman reads a repository's checks at the base branch, as it was before your change. If it declared none there, in a kitman.config.ts or as conventional tasks, Kitman runs only the ones you name, even when your change adds the repository's first checks. ${namedChecksGuidance}`

const conclusionPrompt = `You gave no conclusion for this investigation. Change nothing in the workspace. ${conclusionGuidance}`

const checksPrompt = [
  'The base branch declares no checks, in a kitman.config.ts or as conventional tasks, and you named none in `checks`, so Kitman has nothing to verify your change with. Kitman does not read the checks your change adds until it is merged.',
  namedChecksGuidance,
  'Name only commands that run in the workspace as you left it, and change nothing in it.'
].join('\n\n')

/** How Build and Errand adapt the implement skill to a Step. */
export const implementAdaptation =
  'You run the implement skill as a Kitman Step. The work is in this prompt and your brief, so fetch no ticket. Leave your changes uncommitted: the Run owns the branch. Skip its final code-review: a Review run or a person reviews the change.'

const splitOfferGuidance = [
  "Before changing anything, read the Task's Promise and acceptance criteria. If the criteria serve more than one promise, meaning two outcomes that could each land as their own change, ask the person one Question with the Kitman `ask` tool and its `split` argument: one entry for each promise that would move to a new Task, with a `title`, a `promise` and its `criteria` in the Task's exact words. The options are exactly `Split` (build the first promise now; the rest becomes a new Task that starts when this one lands) and `Build it whole`; recommend one. If Kitman refuses the proposal, correct it as the refusal says, or build the Task whole. Ask it at most once: an answer under Answers so far settles it.",
  "On `Split`, build only the first promise, give each approved entry in `split` with its `criteria` in the Task's exact words and a `body`, the new Task's description, and answer each criterion it moves `split`. Otherwise give no `split`."
].join(' ')

const movedGuidance = (moved: readonly TaskSplitEntry[]) =>
  [
    'These acceptance criteria of the Task moved to another Task. Build none of them, and answer each `split`:',
    ...moved.flatMap(entry => entry.criteria.map(criterion => `- ${criterion} (${splitOffTo(entry)})`))
  ].join('\n')

const splitGuidance = (offersSplit: boolean, moved: readonly TaskSplitEntry[]) => [
  ...(offersSplit ? [splitOfferGuidance] : []),
  ...(moved.length === 0 ? [] : [movedGuidance(moved)])
]

const implementPrompt = (
  task: string,
  outcome: LoopOutcome | undefined,
  continuing: Continuing | undefined,
  cases: readonly string[],
  split: readonly string[],
  reproducing: SuggestedCheckType | undefined
) =>
  [
    ...(continuing === undefined ? [] : [continuingBrief(continuing), 'Fix forward from there.']),
    `Build ${task}`,
    implementAdaptation,
    ...(outcome === undefined ? [] : [outcomeGuidance[outcome]]),
    ...(reproducing === undefined ? [] : [rebindPrompt(reproducing)]),
    'Commit nothing yourself: Kitman pushes what you leave in the workspace. Give the ChangeRequest a title and a summary, and list as claims what you believe but Kitman has not checked, such as "the tests pass".',
    "For fast feedback before submitting, run scoped checks with `kitman verify run --changed` (or named checks) instead of the whole repository suite; Kitman's `verify` Step runs the repository's inner checks on what you leave, in every round, and its gate checks, such as its pipeline, run once before the change lands.",
    ...split,
    ...outOfScopeGuidance(cases),
    criteriaGuidance,
    checksGuidance
  ].join('\n\n')

const criteriaPrompt = (
  unanswered: boolean,
  unmet: readonly CriterionAnswer[],
  cases: readonly string[],
  reproducing: SuggestedCheckType | undefined
) =>
  [
    unanswered
      ? "You did not answer the Task's acceptance criteria. Answer each one before anyone reviews the change."
      : 'These acceptance criteria are not met yet. Meet them, or say why they cannot be met here, such as an answer under Answers so far that put them out of scope; do not ask that Question again:',
    ...unmet.map(answer => `- ${answer.criterion}: ${answer.detail}`),
    ...(reproducing === undefined ? [] : [rebindPrompt(reproducing)]),
    ...outOfScopeGuidance(cases),
    criteriaGuidance
  ].join('\n\n')

type ProofLaunch = {
  readonly tier: 'inner'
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
        : verified({
            tier: 'inner',
            checks: [],
            ...(checks.length === 0 ? undefined : { suggested: checks }),
            extra: proofs
          }).pipe(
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

const Concluded = Schema.Struct({ conclusion: Conclusion })

/** An investigation's conclusion, asked for once more when the implementer gave none; no other Outcome has one. */
const concluded = (outcome: LoopOutcome | undefined, given: Conclusion | undefined, domain: WorkDomain | undefined) => {
  if (outcome !== 'investigation') return Effect.undefined

  return given === undefined
    ? Effect.map(
        implementer('conclusion', {
          prompt: conclusionPrompt,
          output: Concluded,
          ...(domain === undefined ? undefined : { domain })
        }),
        answer => answer.conclusion
      )
    : Effect.succeed(given)
}

const NamedChecks = Schema.Struct({ checks: Schema.Array(SuggestedCheck) })

/**
 * The checks the implementer named, asked for once more when it named none and the base branch declares none. A verify
 * that names no check runs none, so it only shows whether the base branch declares any; what else fails it is left for
 * the verify of the change to report.
 */
const checksNamed = (checks: readonly SuggestedCheckType[] | undefined, domain: WorkDomain | undefined) =>
  checks !== undefined && checks.length > 0
    ? Effect.succeed(checks)
    : verify('declared', { tier: 'inner', checks: [], resourceClass: 'io' }).pipe(
        Effect.as(checks),
        Effect.catchTag('StepFailed', error =>
          error.code === 'NoChecks'
            ? Effect.map(
                implementer('checks', {
                  prompt: checksPrompt,
                  output: NamedChecks,
                  ...(domain === undefined ? undefined : { domain })
                }),
                named => named.checks
              )
            : Effect.succeed(checks)
        )
      )

const caution = { met: 0, after_merge: 1, split: 2, not_met: 3 } as const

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
  criteria: Schema.Array(CriterionAnswer),
  /** The bug's reproducing check re-bound by the implementer, who renamed or moved its test. */
  reproducing: Schema.optionalKey(SuggestedCheck)
}) {}

/**
 * Has the Loop's `implementer`, or its `planned-implementer` for a plan-reviewed Task's first implementation, implement the Task or words and answer the Task's acceptance criteria, sending what is
 * missing or unmet back once, and asking it once for checks when it named none and the base branch declares none, and once for
 * an investigation's conclusion when it gave none.
 */
export const implemented = step('implemented', {
  payload: {
    words: Schema.optional(Schema.String).annotate({ description: 'What to build; the Task when left out.' }),
    taskId: Schema.optional(Schema.String).annotate({
      description: 'The Task whose acceptance criteria the change answers.'
    }),
    outcome: Schema.optional(LoopOutcome).annotate({ description: 'The Outcome the change must prove.' }),
    domain: Schema.optional(WorkDomain).annotate({
      description: 'Primary work domain override for dynamic model routing.'
    }),
    continuing: Schema.optional(Continuing).annotate({
      description: 'The earlier Run whose branch this one continues.'
    }),
    cases: Schema.optional(Schema.Array(Schema.String)).annotate({
      description: "The Task's Out of scope list, which the implementer does not build."
    }),
    reproducing: Schema.optional(SuggestedCheck).annotate({
      description:
        "The bug's reproducing check, which runs one test: the implementer re-binds it when that test is renamed or moved, it must run that test on the workspace written, a person is asked to set the checkout up when it lacks the test runner, and the implementer's checks may not take its name for another command."
    }),
    planReviewed: Schema.optional(Schema.Boolean).annotate({
      description:
        'Plan review passed the Task and this is its first implementation: the `planned-implementer` makes it.'
    }),
    offersSplit: Schema.optional(Schema.Boolean).annotate({
      description: 'The implementer may ask whether to split a Task whose criteria serve more than one promise.'
    }),
    taskSplit: Schema.optional(Schema.Array(TaskSplitEntry)).annotate({
      description: "The Task's criteria that moved to another Task, which the implementer builds none of."
    }),
    verifyReproducing: Schema.optional(Schema.Boolean).annotate({
      description:
        'When false, skip the standalone reproducing check unless the implementer rebound it, because the caller verifies it immediately next.'
    })
  },
  success: Implemented,
  run: ({
    words,
    taskId,
    outcome,
    domain,
    continuing,
    cases = [],
    reproducing,
    planReviewed,
    offersSplit = false,
    taskSplit = [],
    verifyReproducing = true
  }) =>
    Effect.gen(function* () {
      const work = {
        skill: 'implement',
        prompt: implementPrompt(
          taskOf(words),
          outcome,
          continuing,
          cases,
          splitGuidance(offersSplit, taskSplit),
          reproducing
        ),
        output: Change,
        round: 1,
        ...(domain === undefined ? undefined : { domain })
      }

      const {
        reproducing: rebinding,
        conclusion: given,
        ...change
      } = yield* planReviewed === true ? plannedImplementer('implement', work) : implementer('implement', work)

      const implementedWith =
        reproducing === undefined || rebinding === undefined ? reproducing : rebound(reproducing, rebinding)

      const conclusion = yield* concluded(outcome, given, domain)

      // An empty list says the Task has none; only a missing one goes back.
      const unanswered = taskId !== undefined && change.criteria === undefined

      // A criterion the implementer puts in an Out of scope case is Review's to judge, not sent back.
      const unmet = (change.criteria ?? []).filter(
        answer => answer.status === 'not_met' && caseOf(cases, answer) === undefined
      )

      const { criteria, reproducing: rebindingAgain } =
        !unanswered && unmet.length === 0
          ? { criteria: change.criteria ?? [], reproducing: undefined }
          : yield* implementer('criteria', {
              prompt: criteriaPrompt(unanswered, unmet, cases, implementedWith),
              output: Criteria,
              ...(domain === undefined ? undefined : { domain })
            })

      const written =
        implementedWith === undefined || rebindingAgain === undefined
          ? implementedWith
          : rebound(implementedWith, rebindingAgain)

      // Only run standalone when rebound or when the caller will not immediately run `rallied` with it.
      const shouldVerifyReproducing =
        written !== undefined && (verifyReproducing || rebinding !== undefined || rebindingAgain !== undefined)

      const running = shouldVerifyReproducing
        ? yield* runningCheck(
            'implemented',
            written,
            (name, prompt) =>
              implementer(name, { prompt, output: Rebinding, ...(domain === undefined ? undefined : { domain }) }),
            (attempt, check) =>
              verify(attempt === 'first' ? 'reproducing' : 'reproducing-rebound', { checks: [], extra: [check] }),
            setUpWith({ checks: [] })
          )
        : written

      const reproducingNow = changedCheck(reproducing, running)

      const checks = yield* checksNamed(change.checks, domain)
      const named = { ...change, ...(checks === undefined ? undefined : { checks }) }

      return new Implemented({
        ...named,
        ...(yield* runnableProofs(outcome, named, reproducingNow ?? reproducing)),
        ...(conclusion === undefined ? undefined : { conclusion }),
        criteria: oneAnswerEach(criteria),
        ...(reproducingNow === undefined ? undefined : { reproducing: reproducingNow })
      })
    })
})
