import {
  approveChangeRequest,
  ApproveChangeRequestResult,
  changeRequest,
  ChangeRequestResult,
  comment,
  step,
  writeBack
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export class Opened extends Schema.TaggedClass<Opened>()('Opened', {
  changeRequest: ChangeRequestResult,
  /** Whether the head's approval was recorded, or why not; left out when the caller did not say it is settled. */
  approval: Schema.optionalKey(ApproveChangeRequestResult)
}) {}

/**
 * Opens the Run's ChangeRequest and writes that back to its Task, or reports on the ChangeRequest the Run continues,
 * leaving its title and description alone; then approves the head when nothing is unsettled.
 */
export const opened = step('opened', {
  payload: {
    title: Schema.String.annotate({ description: "A new ChangeRequest's title." }),
    body: Schema.String.annotate({
      description: "A new ChangeRequest's description, or the report on the one the Run continues."
    }),
    writeBack: Schema.optional(Schema.Boolean).annotate({
      description:
        'Whether a new ChangeRequest is written back to the Task, which needs `write_back`; it is when left out.'
    }),
    continues: Schema.optional(
      Schema.Struct({ changeRequestId: Schema.String, number: Schema.String, url: Schema.String })
    ).annotate({ description: 'The open ChangeRequest to report on instead of opening one.' }),
    report: Schema.optional(Schema.String).annotate({
      description:
        'The key of the report on a continued ChangeRequest, which keeps one comment for it: a later report with the same key edits that comment.'
    }),
    settled: Schema.optional(
      Schema.Struct({
        head: Schema.String,
        summary: Schema.String,
        review: Schema.optional(Schema.String)
      })
    ).annotate({
      description:
        'Given only when nothing is unsettled: the head to approve, what the approval says, and the Step of the passing Review it is, as `rallied` names it.'
    })
  },
  success: Opened,
  run: ({ title, body, writeBack: writesBack = true, continues, report, settled }) =>
    Effect.gen(function* () {
      const delivered =
        continues === undefined
          ? yield* changeRequest('change-request', { title, body })
          : yield* comment('report', {
              changeRequestId: continues.changeRequestId,
              body,
              ...(report === undefined ? undefined : { summary: report })
            }).pipe(Effect.as({ id: continues.changeRequestId, number: continues.number, url: continues.url }))

      const runWriteBack =
        continues === undefined && writesBack
          ? writeBack('write-back', { milestone: 'change_request_opened', changeRequestUrl: delivered.url })
          : Effect.void

      const runApprove =
        settled === undefined
          ? Effect.undefined
          : approveChangeRequest('approve', {
              changeRequestId: delivered.id,
              head: settled.head,
              summary: settled.summary,
              ...(settled.review === undefined ? undefined : { review: settled.review })
            }).pipe(
              Effect.catchTag('StepFailed', error => Effect.succeed({ approved: false as const, reason: error.reason }))
            )

      const [, approval] = yield* Effect.all([runWriteBack, runApprove], { concurrency: 'unbounded' })

      return approval === undefined
        ? new Opened({ changeRequest: delivered })
        : new Opened({ changeRequest: delivered, approval })
    })
})
