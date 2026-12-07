import { call, DeliveryTarget, step } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'
import shepherd from './shepherd'
import { ShepherdOutput } from './shepherd-output'

/** Has Shepherd see a ChangeRequest through to merge. The calling Loop lists Shepherd in `calls`. */
export const landed = step('landed', {
  payload: {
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
  },
  success: ShepherdOutput,
  run: ({ changeRequestId, notRun, taskId, branch, deliveryTarget }) =>
    call('land', shepherd, {
      changeRequestId,
      ...(notRun === undefined ? undefined : { notRun }),
      ...(taskId === undefined ? undefined : { taskId }),
      ...(branch === undefined ? undefined : { branch }),
      ...(deliveryTarget === undefined ? undefined : { deliveryTarget })
    })
})
