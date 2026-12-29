import { ask, call, DeliveryTarget, step } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import conductor from './conductor'
import { ConductorOutput } from './conductor-output'

const tryAgainAnswer = 'Try again'

const takenOverAnswer = 'Taken over'

const Landing = Schema.Struct({
  changeRequestId: Schema.String.annotate({ description: 'The open ChangeRequest to land.' }),
  notRun: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: 'Why each test verify never ran on its head is unverified.'
  }),
  taskId: Schema.optional(Schema.String).annotate({ description: 'The Task it delivers.' }),
  branch: Schema.optional(Schema.String).annotate({
    description: "The base branch it merges into, when the Run's Input named one."
  }),
  deliveryTarget: Schema.optional(DeliveryTarget).annotate({
    description: "The Run's own delivery target, over its Mission's, Team's and Workspace's."
  })
})

/** Kitman found no Conductor to start, for `reason`. */
export class ConductorUnpublished extends Schema.TaggedClass<ConductorUnpublished>()('ConductorUnpublished', {
  reason: Schema.String
}) {}

const conducted = ({ changeRequestId, notRun, taskId, branch, deliveryTarget }: typeof Landing.Type) =>
  call('land', conductor, {
    changeRequestId,
    ...(notRun === undefined ? undefined : { notRun }),
    ...(taskId === undefined ? undefined : { taskId }),
    ...(branch === undefined ? undefined : { branch }),
    ...(deliveryTarget === undefined ? undefined : { deliveryTarget })
  }).pipe(
    Effect.catchTag('StepFailed', refused =>
      refused.code === 'loop_not_published'
        ? Effect.succeed(new ConductorUnpublished({ reason: refused.reason }))
        : Effect.fail(refused)
    )
  )

/**
 * Asks what to do with a finished ChangeRequest while Kitman finds no Conductor to land it: a person takes it over, or
 * Conductor is started again.
 */
export const relanded = step('relanded', {
  payload: {
    landing: Landing.annotate({ description: 'What `landed` was given.' }),
    reason: Schema.String.annotate({ description: 'Why Kitman started no Conductor.' })
  },
  success: Schema.Union([ConductorUnpublished, ConductorOutput]),
  run: ({ landing, reason }) =>
    Effect.gen(function* () {
      const answer = yield* ask('unpublished', {
        prompt: `The ChangeRequest is finished and open, but nothing lands it: ${reason}.`,
        options: [
          { value: takenOverAnswer, description: 'A person merges it from here; this Run ends and leaves it open.' },
          {
            value: tryAgainAnswer,
            description: 'Starts Conductor again, once a Kit that has it is installed or deployed.'
          }
        ],
        recommended: takenOverAnswer,
        recommendationReason: 'The work is done, and Conductor cannot start until someone publishes a Kit that has it.',
        // No default: an unattended Run would take it at once and end with nobody asked.
        default: null,
        unattendedAuto: takenOverAnswer
      })

      if (answer === tryAgainAnswer) return yield* conducted(landing)

      return {
        status: 'needs_you',
        reason: `Conductor could not start: ${reason}`,
        fixRounds: 0,
        replies: 0,
        unsettled: [`The ChangeRequest is open for a person to merge, as Conductor could not start: ${reason}`]
      } satisfies typeof ConductorOutput.Type
    })
})

/**
 * Has Conductor see a ChangeRequest through to merge, asking what to do while Kitman finds no Conductor to start. The
 * calling Loop lists Conductor in `calls` and needs `ask`.
 */
export const landed = step('landed', {
  payload: Landing.fields,
  success: ConductorOutput,
  run: landing =>
    Effect.gen(function* () {
      let outcome = yield* conducted(landing)

      while (outcome instanceof ConductorUnpublished) outcome = yield* relanded({ landing, reason: outcome.reason })

      return outcome
    })
})
