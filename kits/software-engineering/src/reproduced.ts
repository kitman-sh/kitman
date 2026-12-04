import { Continuing, LoopOutcome, step, verify, VerifyResult } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { implementer } from './agents'
import { taskOf } from './build-schemas'
import { withoutOutput } from './change-request-body'
import { refusedCheck, Renamed, renamedChecks, renamePrompt, SuggestedCheck, unstartedRefusal } from './suggested-check'
import { ChangeRequestSummary } from './text-limits'

const ReproducingTest = Schema.Struct({
  /** The check that runs only the test reproducing the bug; verify runs it on the base and on each head. */
  check: SuggestedCheck,
  summary: ChangeRequestSummary,
  /** The branch's commit where the reproducing test is in place and the fix is not yet; the head when none is. */
  revision: Schema.optional(Schema.String)
})

const reproducingCheckGuidance =
  'Give in `check` the command that runs only that test, with a `name` of letters, digits, `.`, `_`, `:` and `-` that no approved verification of the repository has, unless it is exactly that approved check. Kitman runs it before the fix, where it must fail, and on every head after, where it must pass.'

const reproducePrompt = (task: string) =>
  [
    `Reproduce the bug in ${task} before anyone fixes it.`,
    'Add a test that fails because of the bug, and change nothing else.',
    reproducingCheckGuidance
  ].join('\n\n')

const reproducedOnBranchPrompt = (task: string) =>
  [
    `An earlier Run already worked on fixing the bug in ${task}, on this branch.`,
    'Find the commit on this branch where the test reproducing the bug was in place and the fix was not yet, and give it as `revision`. Change nothing.',
    'If no commit on the branch has the reproducing test without the fix, add a test that fails on the branch head now, change nothing else, and give no `revision`.',
    reproducingCheckGuidance
  ].join('\n\n')

/**
 * The bug has a check written to reproduce it, and `base` is what verify found without the fix, less what its checks
 * printed. Whether the check failed there is the evidence gate's to say.
 */
export class Reproduced extends Schema.TaggedClass<Reproduced>()('Reproduced', {
  check: SuggestedCheck,
  base: VerifyResult
}) {}

/** What verify found before the change, less what its checks printed. */
export class BaseVerified extends Schema.TaggedClass<BaseVerified>()('BaseVerified', { base: VerifyResult }) {}

/** The Outcome needs no proof from before the change. */
export class NotNeeded extends Schema.TaggedClass<NotNeeded>()('NotNeeded', {}) {}

/**
 * Collects the proof an Outcome needs from before the change: a bug's reproducing check, which the Loop's `implementer`
 * writes, or a refactor's base. Continuing an earlier Run's branch, a bug's proof comes from the commit on it that has the
 * test and not the fix.
 */
export const reproduced = step('reproduced', {
  payload: {
    words: Schema.optional(Schema.String).annotate({ description: 'What to build; the Task when left out.' }),
    outcome: Schema.optional(LoopOutcome).annotate({ description: 'The Outcome the change must prove.' }),
    continuing: Schema.optional(Continuing).annotate({
      description: 'The earlier Run whose branch this one continues.'
    })
  },
  success: Schema.Union([Reproduced, BaseVerified, NotNeeded]),
  run: ({ words, outcome, continuing }) =>
    Effect.gen(function* () {
      if (outcome === 'refactor') return new BaseVerified({ base: withoutOutput(yield* verify('verify', {})) })

      if (outcome !== 'bug') return new NotNeeded()

      const task = taskOf(words)

      const { check, revision } = yield* implementer('reproduce', {
        prompt: continuing === undefined ? reproducePrompt(task) : reproducedOnBranchPrompt(task),
        output: ReproducingTest
      })

      // A reproducing check that did not start has not shown the bug, so it is refused rather than counted as failing.
      const verifyAt = (name: string, reproducing: typeof SuggestedCheck.Type) =>
        verify(name, { ...(revision === undefined ? undefined : { revision }), extra: [reproducing] }).pipe(
          Effect.flatMap(base => {
            const refusal = unstartedRefusal(name, base, [reproducing])

            return refusal === undefined
              ? Effect.succeed(new Reproduced({ check: reproducing, base: withoutOutput(base) }))
              : Effect.fail(refusal)
          })
        )

      return yield* verifyAt('verify', check).pipe(
        Effect.catchTag('StepFailed', error =>
          refusedCheck(error)
            ? Effect.gen(function* () {
                const renamed = yield* implementer('rename', {
                  prompt: renamePrompt(error.reason, [check]),
                  output: Renamed
                })

                const [reproducing = check] = renamedChecks([check], renamed)

                return yield* verifyAt('verify-renamed', reproducing)
              })
            : Effect.fail(error)
        )
      )
    })
})
