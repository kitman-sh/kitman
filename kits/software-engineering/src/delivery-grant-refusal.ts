import { StepFailed } from '@kitman-sh/sdk/loop'

/** Kitman refused a merge, tag or deploy that nobody approved and the Mission's delivery grant does not cover. */
export const isGrantRefusal = (error: unknown): error is StepFailed =>
  error instanceof StepFailed && error.code === 'DeliveryGrantRequired'
