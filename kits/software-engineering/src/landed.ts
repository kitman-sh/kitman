import { ask, call, step } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as Struct from 'effect/Struct'
import conductor from './conductor'
import { ConductorInput } from './conductor-input'
import { ConductorOutput } from './conductor-output'

const tryAgainAnswer = 'Try again'

const takenOverAnswer = 'Taken over'

/** Kitman found no Conductor to start, for `reason`. */
export class ConductorUnpublished extends Schema.TaggedClass<ConductorUnpublished>()('ConductorUnpublished', {
  reason: Schema.String
}) {}

const started = (name: string, landing: ConductorInput) =>
  call(name, conductor, landing).pipe(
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
    landing: ConductorInput.annotate({ description: "Conductor's Input." }),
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
        // No default and no full-auto answer: either would leave the ChangeRequest open with nobody told.
        default: null
      })

      if (answer === tryAgainAnswer) return yield* started('land', landing)

      return {
        status: 'needs_you',
        reason: `Conductor could not start: ${reason}`,
        fixRounds: 0,
        replies: 0,
        notStarted: reason,
        unsettled: [`The ChangeRequest is open for a person to merge, as Conductor could not start: ${reason}`]
      } satisfies typeof ConductorOutput.Type
    })
})

/**
 * Calls Conductor on a finished ChangeRequest as the Step `name`, asking what to do while Kitman finds no Conductor to
 * start. The calling Loop lists Conductor in `calls`, needs `ask`, and reports `unlanded` in its Output.
 */
export const conducted = (name: string, landing: ConductorInput) =>
  Effect.gen(function* () {
    let outcome = yield* started(name, landing)

    while (outcome instanceof ConductorUnpublished) outcome = yield* relanded({ landing, reason: outcome.reason })

    return outcome
  })

const Landing = Schema.Struct(
  Struct.pick(ConductorInput.fields, ['changeRequestId', 'notRun', 'taskId', 'branch', 'deliveryTarget'])
)

/** Has Conductor see a ChangeRequest through to merge, as `conducted` does. */
export const landed = step('landed', {
  payload: Landing.fields,
  success: ConductorOutput,
  run: ({ changeRequestId, notRun, taskId, branch, deliveryTarget }) =>
    conducted('land', {
      changeRequestId,
      ...(notRun === undefined ? undefined : { notRun }),
      ...(taskId === undefined ? undefined : { taskId }),
      ...(branch === undefined ? undefined : { branch }),
      ...(deliveryTarget === undefined ? undefined : { deliveryTarget })
    })
})
