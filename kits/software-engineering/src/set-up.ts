import { ask, step, verify, VerifyResult, VerifyTier } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { decisionTable } from './decision-table'
import { SuggestedCheck } from './suggested-check'

const CheckRun = Schema.Struct({
  check: SuggestedCheck,
  /** The commit it runs at; the workspace when left out. */
  revision: Schema.optional(Schema.String),
  /** The approved checks that run with it; all of them when left out. */
  checks: Schema.optional(Schema.Array(Schema.String)),
  /** The tier of the approved checks that run with it; every tier when left out. */
  tier: Schema.optional(VerifyTier),
  /** The checks that run with it when the repository has none approved. */
  suggested: Schema.optional(Schema.Array(SuggestedCheck)),
  /** The other checks an agent named that run with it; one of its name is left out. */
  extra: Schema.optional(Schema.Array(SuggestedCheck))
})

/** The person chose to stop rather than set the checkout up. */
export class NotSetUp extends Schema.TaggedClass<NotSetUp>()('NotSetUp', {}) {}

/** The check was to run again, but verify failed before it started, as when the setup itself fails. */
export class RerunFailed extends Schema.TaggedClass<RerunFailed>()('RerunFailed', { reason: Schema.String }) {}

/** The check ran again, and `verified` is what verify found. */
export class RanAgain extends Schema.TaggedClass<RanAgain>()('RanAgain', { verified: VerifyResult }) {}

/**
 * Asks a person to set a checkout up for a check that could not start in it, and runs that check, with those verified
 * with it, again once they say so. The Question has no default, so a Run nobody attends waits for its answer with the
 * work done so far. No agent answers it, since the unchanged check would fail again until the setup is fixed.
 */
export const setUp = step('setUp', {
  payload: {
    prompt: Schema.String.annotate({ description: 'What the checkout lacks, and how to set it up.' }),
    run: CheckRun.annotate({ description: 'The check to run again, and where.' })
  },
  success: Schema.Union([RanAgain, RerunFailed, NotSetUp]),
  run: ({ prompt, run: { check, revision, checks, tier, suggested, extra = [] } }) =>
    Effect.gen(function* () {
      const answer = yield* ask('ask', {
        question: prompt,
        body: [
          decisionTable(
            ['Field', 'Value'],
            [
              ['Check', check.name],
              ['Command', check.command],
              ...(check.workingDirectory === undefined ? [] : [['Directory', check.workingDirectory]]),
              ...(revision === undefined ? [] : [['Revision', revision]]),
              ...(tier === undefined ? [] : [['Tier', tier]])
            ]
          )
        ],
        options: [
          {
            id: 'run_again',
            label: 'Run it again',
            action: 'Run check again',
            consequence:
              'Runs the same check, and the checks verified with it, on the same tree once the setup is fixed; the work done so far is kept.'
          },
          {
            id: 'stop',
            label: 'Stop',
            consequence:
              'Fails the Run for good, so the work starts over in a new one. To fix the setup later, leave this open.'
          }
        ],
        recommendation: {
          option: 'run_again',
          why: 'The check cannot pass until the checkout has what it runs; once a setup command installs that, the same check shows the fix.'
        },
        unanswered: { waits: true },
        humanOnly: true
      })

      switch (answer) {
        case 'stop':
          return new NotSetUp()
        case 'run_again':
          break
      }

      return yield* verify('verify', {
        ...(revision === undefined ? undefined : { revision }),
        ...(checks === undefined ? undefined : { checks }),
        ...(tier === undefined ? undefined : { tier }),
        ...(suggested === undefined ? undefined : { suggested }),
        extra: [check, ...extra.filter(entry => entry.name !== check.name)]
      }).pipe(
        Effect.map(verified => new RanAgain({ verified })),
        Effect.catchTag('StepFailed', ({ reason }) => Effect.succeed(new RerunFailed({ reason })))
      )
    })
})
