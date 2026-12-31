import { approveChangeRequest, ask, call, MergedFinding, step, stepName } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { landingTier, verifyHead } from './change-request-body'
import { decisionTable } from './decision-table'
import { OutOfScopeFinding } from './out-of-scope'
import { ReviewInput, ReviewOutput } from './review'
import { ReviewedScope } from './reviewed-scope'

/** The findings the Review kept apart as out of scope, for the next review and a Build handed the ChangeRequest. */
const keptApart = { outOfScopeFindings: Schema.optionalKey(Schema.Array(OutOfScopeFinding)) }

const kept = (findings: readonly OutOfScopeFinding[] | undefined) =>
  findings === undefined || findings.length === 0 ? undefined : { outOfScopeFindings: findings }

/** Review, by its schemas: Review calls Build, which calls Conductor, which uses this Step. */
const reviewLoop = () => ({ id: 'review', input: ReviewInput, output: ReviewOutput })

/** Kitman approved the head. */
export class Approved extends Schema.TaggedClass<Approved>()('Approved', {
  head: Schema.String,
  /** The id of the approval this Step recorded; left out when the head was approved already. */
  approval: Schema.optionalKey(Schema.String),
  ...keptApart
}) {}

/** The head's approval is a person's: they chose to approve it themselves, or verify never ran some of its tests. */
export class LeftToPerson extends Schema.TaggedError<LeftToPerson>()('LeftToPerson', {
  head: Schema.String,
  why: Schema.String,
  /** The tests verify never ran, when a Review passed the head but left it unapproved for them. */
  notRun: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The Step of that passing Review, which an approval names as its `review` once a person says to merge. */
  review: Schema.optionalKey(Schema.String),
  ...keptApart
}) {}

/** The Review blocks: its findings, blocking or not. */
export class ChangesWanted extends Schema.TaggedError<ChangesWanted>()('ChangesWanted', {
  findings: Schema.Array(MergedFinding),
  /** The Review's scope judgement, when it judged one. */
  scope: Schema.optionalKey(ReviewedScope),
  ...keptApart
}) {}

/** The Review passed, but Kitman refused the approval, as for a Run that pushed to the branch. */
export class ApprovalRefused extends Schema.TaggedError<ApprovalRefused>()('ApprovalRefused', {
  head: Schema.String,
  reason: Schema.String,
  ...keptApart
}) {}

const Unreviewed = Schema.Struct({
  files: Schema.Array(Schema.String),
  /** The head the catch-up that left them pushed; a later head's review reads what changed since it too. */
  caughtUp: Schema.String,
  /** The catch-up's base sync Step, as `level`'s `CaughtUp` names it: its carried approval covers the rest. */
  sync: Schema.String
})

/**
 * Gets a ChangeRequest's head approved: at once when it is approved already; by a Review of only the files a catch-up
 * left unreviewed; or, when a person or a full-auto Team says to, by a Review of what changed since the last approved
 * head, or of the whole change. The calling Loop lists Review in `calls`.
 */
export const approved = step('approved', {
  payload: {
    changeRequestId: Schema.String,
    head: Schema.String.annotate({ description: 'The head to approve.' }),
    target: Schema.optional(Schema.String).annotate({
      description:
        'The branch the ChangeRequest merges into, which the Review diffs against; the default branch when left out.'
    }),
    approved: Schema.optional(Schema.String).annotate({
      description: 'The last approved head, other than `head`: the Review reads only what changed since it.'
    }),
    unreviewed: Schema.optional(Unreviewed).annotate({
      description: "The files a catch-up merge settled or rewrote, as `level`'s `CaughtUp` names them."
    }),
    which: Schema.optional(Schema.String).annotate({
      description: 'What the head is, as the Question to review it names it, such as "the head whose pipeline passed".'
    }),
    unasked: Schema.optional(Schema.Boolean).annotate({
      description:
        'Has Kitman review the head without asking whether to, as for a catch-up merge a Run told to merge pushed.'
    }),
    notRun: Schema.optional(Schema.Array(Schema.String)).annotate({
      description: 'Why each test verify never ran is unverified, besides those verify at the head finds.'
    }),
    earlier: Schema.optional(Schema.Array(MergedFinding)).annotate({
      description: "An earlier review's findings, for a Review of the fix for them."
    }),
    reviewed: Schema.optional(Schema.String).annotate({ description: 'The head that earlier review read.' }),
    scope: Schema.optional(ReviewedScope).annotate({
      description: "That earlier review's scope judgement, for a Review of the whole change or what changed since."
    }),
    outOfScopeFindings: Schema.optional(Schema.Array(OutOfScopeFinding)).annotate({
      description: "Earlier reviews' findings kept apart as out of scope."
    })
  },
  success: Approved,
  error: Schema.Union([LeftToPerson, ChangesWanted, ApprovalRefused]),
  run: ({
    changeRequestId,
    head,
    target = 'HEAD',
    approved: since,
    unreviewed,
    which,
    unasked = false,
    notRun: known = [],
    earlier = [],
    reviewed,
    scope,
    outOfScopeFindings
  }) =>
    Effect.gen(function* () {
      const fixOf = {
        deliveredBy: changeRequestId,
        ...(earlier.length === 0 ? undefined : { earlier }),
        ...(reviewed === undefined ? undefined : { reviewed }),
        ...kept(outOfScopeFindings)
      }

      if (unreviewed !== undefined) {
        const files = yield* call('review', reviewLoop(), {
          base: `origin/${target}`,
          head,
          files: unreviewed.files,
          ...(head === unreviewed.caughtUp ? undefined : { since: unreviewed.caughtUp }),
          ...fixOf
        })

        const filesKept = kept(files.outOfScopeFindings)

        if (files.blocking) return yield* new ChangesWanted({ findings: files.findings, ...filesKept })

        const approval = yield* approveChangeRequest('approve', {
          changeRequestId,
          head,
          summary: `A review of the files merging ${target} in changed (${unreviewed.files.join(', ')}) passed with nothing blocking.`,
          review: 'review',
          carries: unreviewed.sync
        }).pipe(
          Effect.catchTag('StepFailed', error => Effect.succeed({ approved: false as const, reason: error.reason }))
        )

        if (!approval.approved) return yield* new ApprovalRefused({ head, reason: approval.reason, ...filesKept })

        return new Approved({ head, approval: approval.reviewId, ...filesKept })
      }

      if (since === head) return new Approved({ head, ...kept(outOfScopeFindings) })

      const reviewIt = unasked
        ? ('review' as const)
        : yield* ask('unapproved', {
            question: `Nobody has approved ${head}${which === undefined ? '' : `, ${which}`}. Have Kitman review it?`,
            body: [
              decisionTable(
                ['Field', 'Value'],
                [
                  ['Head', head],
                  ...(since === undefined ? [] : [['Last approved', since]]),
                  ...(which === undefined ? [] : [['State', which]]),
                  ['Target', target]
                ]
              )
            ],
            options: [
              {
                id: 'review',
                label: 'Review',
                action: 'Review head',
                consequence:
                  since === undefined
                    ? "Kitman's Review reads the whole change at this head and approves it if nothing blocks."
                    : `Kitman's Review reads what changed since ${since}, the last approved head, and approves it if nothing there blocks.`
              },
              {
                id: 'wait',
                label: 'Wait',
                consequence: 'Waits for a person to approve this head.'
              }
            ],
            recommendation: {
              option: 'review',
              why: 'A passing Review of the change is what approved the head Build shipped.'
            },
            unanswered: { applies: 'wait', on: '1 hour' },
            // A full-auto Team merges what its Review approved, including heads a Loop pushed itself.
            auto: 'review'
          })

      switch (reviewIt) {
        case 'wait':
          return yield* new LeftToPerson({ head, why: `A person approves ${head}`, ...kept(outOfScopeFindings) })
        case 'review':
          break
      }

      const tier = yield* landingTier('forge-checks', changeRequestId)
      const { notRun: headNotRun } = yield* verifyHead('verify', head, tier)
      const notRun = [...new Set([...known, ...headNotRun])]

      const change = yield* call('review', reviewLoop(), {
        base: `origin/${target}`,
        head,
        ...(notRun.length === 0 ? undefined : { notRun }),
        ...(since === undefined ? undefined : { approved: since }),
        ...fixOf,
        ...(scope === undefined ? undefined : { scope })
      })

      const changeKept = kept(change.outOfScopeFindings)

      if (change.blocking)
        return yield* new ChangesWanted({
          findings: change.findings,
          ...(change.scope === undefined ? undefined : { scope: change.scope }),
          ...changeKept
        })

      if (notRun.length > 0)
        return yield* new LeftToPerson({
          head,
          why: `A review of ${head} passed, but verify never ran some of its tests`,
          notRun,
          review: yield* stepName('review'),
          ...changeKept
        })

      const recorded = yield* approveChangeRequest('approve', {
        changeRequestId,
        head,
        summary:
          since === undefined
            ? `A review of the whole change at ${head} passed with nothing blocking.`
            : `A review of what changed between ${since}, the last approved head, and ${head} passed with nothing blocking.`,
        review: 'review'
      }).pipe(
        Effect.catchTag('StepFailed', error => Effect.succeed({ approved: false as const, reason: error.reason }))
      )

      if (!recorded.approved) return yield* new ApprovalRefused({ head, reason: recorded.reason, ...changeKept })

      return new Approved({ head, approval: recorded.reviewId, ...changeKept })
    })
})
