import { Continuing, LoopOutcome, step, verify, VerifyResult, WorkDomain } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { implementer } from './agents'
import { taskOf } from './build-schemas'
import { withoutOutput } from './change-request-body'
import {
  BoundTest,
  boundCheck,
  boundTest,
  changedCheck,
  Rebinding,
  setUpWith,
  started,
  startFailure,
  unboundRefusal
} from './reproducing-test'
import { refusedCheck, Renamed, renamedChecks, renamePrompt, SuggestedCheck, unstartedRefusal } from './suggested-check'
import { ChangeRequestSummary } from './text-limits'

const ReproducingTest = Schema.Struct({
  /** The check that runs only the test reproducing the bug; verify runs it on the base and on each head. */
  check: SuggestedCheck,
  summary: ChangeRequestSummary,
  /** The branch's commit where the reproducing test is in place and the fix is not yet; the head when none is. */
  revision: Schema.optional(Schema.String)
})

const servicesGuidance =
  "If the test needs a service that a check of the repository gets, such as a Postgres under `sandbox.services` in its `kitman.config.ts`, set `partOf` in `check` to that check's name, such as `test`: Kitman then gives yours the same service, and nothing else. Without it your check gets no service, and a test that skips for want of one proves nothing. Such a database starts empty, so if the test needs its tables, the command must run a script that migrates it first."

const reproducingCheckGuidance = [
  "Give in `check` the command that runs only that test with the runner its package's test script uses, naming the test's file and filtering on its exact title, with a `name` of letters, digits, `.`, `_`, `:` and `-` that no check of the repository has, unless it is exactly that check. Kitman runs it before the fix, where it must fail, and on every head after, where it must pass.",
  servicesGuidance
].join('\n\n')

const reproducePrompt = (task: string) =>
  [
    `Reproduce the bug in ${task} before anyone fixes it.`,
    'Add a test that fails because of the bug, and change nothing else.',
    reproducingCheckGuidance
  ].join('\n\n')

const reproducedOnBranchPrompt = (task: string, targetMerged: string | undefined) =>
  [
    `An earlier Run already worked on fixing the bug in ${task}, on this branch.`,
    ...(targetMerged === undefined
      ? []
      : [
          `Kitman merged \`${targetMerged}\` into this branch before you started. If the reproducing test no longer fails on the current target without this branch's fix, give no \`revision\` so Kitman reports it instead of taking it for a fix.`
        ]),
    'Find the commit on this branch where the test reproducing the bug was in place and the fix was not yet, and give it as `revision`. Change nothing.',
    'If no commit on the branch has the reproducing test without the fix, add a test that fails on the branch head now, change nothing else, and give no `revision`.',
    reproducingCheckGuidance
  ].join('\n\n')

const ReproducingRevision = Schema.Struct({
  /** The branch's commit where the reproducing test is in place and the fix is not yet. */
  revision: Schema.optional(Schema.String)
})

const passedOnHeadPrompt = (check: typeof SuggestedCheck.Type, tree: string, targetMerged: string | undefined) =>
  [
    targetMerged === undefined
      ? `\`${check.name}\` passed on the branch head, tree ${tree}, so the head already holds the fix and is not the tree before it.`
      : `\`${check.name}\` passed on the branch head, tree ${tree}, after merging \`${targetMerged}\`, so either the head already holds the fix or the bug no longer fails on \`${targetMerged}\`.`,
    'Find the commit on this branch where the test reproducing the bug is in place and the fix is not yet, and give it as `revision`. Change nothing.',
    targetMerged === undefined
      ? 'Give no `revision` only if no commit on the branch has that test without the fix.'
      : `Give no \`revision\` if no commit on the branch has that test without the fix, or if it no longer fails on \`${targetMerged}\`.`
  ].join('\n\n')

/**
 * The bug has a check written to reproduce it, and `base` is what verify found without the fix, less what its checks
 * printed. Whether the check failed there is the evidence gate's to say.
 */
export class Reproduced extends Schema.TaggedClass<Reproduced>()('Reproduced', {
  check: SuggestedCheck,
  /** The test the check runs, read from its command. */
  test: BoundTest,
  base: VerifyResult,
  /** The target branch merged in before this check ran, when the reproduction no longer failed on it. */
  passedOnTarget: Schema.optionalKey(Schema.String)
}) {}

/** What verify found before the change, less what its checks printed. */
export class BaseVerified extends Schema.TaggedClass<BaseVerified>()('BaseVerified', { base: VerifyResult }) {}

/** The Outcome needs no proof from before the change. */
export class NotNeeded extends Schema.TaggedClass<NotNeeded>()('NotNeeded', {}) {}

/** Whether `reproduced` collects proof from before the change for `outcome`. */
export const needsProofFromBefore = (outcome: LoopOutcome | undefined) => outcome === 'bug' || outcome === 'refactor'

const reproducedBy = (check: typeof SuggestedCheck.Type, base: VerifyResult) => {
  const test = boundTest(check)

  return test === undefined
    ? Effect.fail(unboundRefusal('reproduced', check))
    : Effect.succeed(new Reproduced({ check, test, base: withoutOutput(base) }))
}

const renameReproducingPrompt = (reason: string, check: typeof SuggestedCheck.Type) =>
  [
    renamePrompt(reason, [check]),
    "A command you give must still run only the test reproducing the bug, naming the test's file and filtering on its exact title.",
    "If its test skipped for want of a service, such as a Postgres, give the same command with `partOf`, the name of the repository's check that gets that service.",
    'If the command is right and only the checkout lacks the program it runs, such as packages that are not installed, give no command: Kitman then asks a person to set the checkout up.'
  ].join('\n\n')

/**
 * Collects the proof an Outcome needs from before the change: a bug's reproducing check, which the Loop's `implementer`
 * writes, or a refactor's base. Continuing an earlier Run's branch, a bug's proof comes from the commit on it that has the
 * test and not the fix.
 */
export const reproduced = step('reproduced', {
  payload: {
    words: Schema.optional(Schema.String).annotate({ description: 'What to build; the Task when left out.' }),
    outcome: Schema.optional(LoopOutcome).annotate({ description: 'The Outcome the change must prove.' }),
    domain: Schema.optional(WorkDomain).annotate({
      description: 'Primary work domain override for dynamic model routing.'
    }),
    continuing: Schema.optional(Continuing).annotate({
      description: 'The earlier Run whose branch this one continues.'
    }),
    targetMerged: Schema.optional(Schema.String).annotate({
      description: 'The target branch merged into the continued branch before this check ran.'
    })
  },
  success: Schema.Union([Reproduced, BaseVerified, NotNeeded]),
  run: ({ words, outcome, domain, continuing, targetMerged }) =>
    Effect.gen(function* () {
      if (!needsProofFromBefore(outcome)) return new NotNeeded()

      if (outcome === 'refactor')
        return new BaseVerified({ base: withoutOutput(yield* verify('verify', { tier: 'inner' })) })

      const task = taskOf(words)

      const written = yield* implementer('reproduce', {
        prompt: continuing === undefined ? reproducePrompt(task) : reproducedOnBranchPrompt(task, targetMerged),
        output: ReproducingTest,
        ...(domain === undefined ? undefined : { domain })
      })

      const named = written.revision

      const check = yield* boundCheck('reproduced', written.check, prompt =>
        implementer('bind', { prompt, output: Rebinding, ...(domain === undefined ? undefined : { domain }) })
      )

      const runAt = (revision: string | undefined) => (name: string, reproducing: typeof SuggestedCheck.Type) =>
        boundTest(reproducing) === undefined
          ? Effect.fail(unboundRefusal('reproduced', reproducing))
          : verify(name, {
              tier: 'inner',
              ...(revision === undefined ? undefined : { revision }),
              extra: [reproducing]
            })

      // A reproducing check bound to no single test, or that did not start, has not shown the bug, so it is refused.
      const provenBy = (
        name: string,
        reproducing: typeof SuggestedCheck.Type,
        verified: VerifyResult,
        revision = named
      ) =>
        Effect.gen(function* () {
          const base = yield* started(
            'reproduced',
            reproducing,
            'the tree before the fix',
            verified,
            setUpWith({ tier: 'inner', ...(revision === undefined ? undefined : { revision }) })
          )

          const refusal = unstartedRefusal(name, base, [reproducing])

          return yield* refusal === undefined ? reproducedBy(reproducing, base) : Effect.fail(refusal)
        })

      const runNamed = runAt(named)

      /** The check corrected once by its agent; one that could not start and is right as it is waits for its setup. */
      const corrected = (reason: string, verified?: VerifyResult) =>
        Effect.gen(function* () {
          const renamed = yield* implementer('rename', {
            prompt: renameReproducingPrompt(reason, check),
            output: Renamed
          })

          const [reproducing = check] = renamedChecks([check], renamed)

          return verified !== undefined &&
            startFailure(verified, check) !== undefined &&
            changedCheck(check, reproducing) === undefined
            ? yield* provenBy('verify', check, verified)
            : yield* provenBy('verify-renamed', reproducing, yield* runNamed('verify-renamed', reproducing))
        })

      const found = yield* runNamed('verify', check).pipe(
        Effect.map(base => () => {
          const refusal = unstartedRefusal('verify', base, [check])

          return refusal === undefined ? provenBy('verify', check, base) : corrected(refusal.reason, base)
        }),
        Effect.catchTag('StepFailed', error =>
          refusedCheck(error) ? Effect.succeed(() => corrected(error.reason)) : Effect.fail(error)
        ),
        Effect.flatMap(next => next())
      )

      // Continuing, a check that passes on the head it ran on proves nothing: the earlier Run's fix may be there.
      const passedOnHead =
        continuing !== undefined &&
        named === undefined &&
        found.base.checks.some(entry => entry.name === found.check.name && entry.status === 'passed')

      if (!passedOnHead) return found

      const { revision } = yield* implementer('before', {
        prompt: passedOnHeadPrompt(found.check, found.base.tree, targetMerged),
        output: ReproducingRevision
      })

      return revision === undefined
        ? targetMerged === undefined
          ? found
          : new Reproduced({ check: found.check, test: found.test, base: found.base, passedOnTarget: targetMerged })
        : yield* provenBy('verify-before', found.check, yield* runAt(revision)('verify-before', found.check), revision)
    })
})
