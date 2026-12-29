import { ProfileRead } from '@kitman/core/work-unit'
import { DurableDeferred } from 'effect/workflow'
import { StepFailed } from './steps'

export { ProfileRead }

export const profileDeferred = (step: string) =>
  DurableDeferred.make(`profile/${step}`, { success: ProfileRead, error: StepFailed })
