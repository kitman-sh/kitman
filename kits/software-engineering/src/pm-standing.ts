import { failureStanding, type FailureStanding } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'

/** Whether stalled work still needs the PM; needed when Kitman cannot tell. */
export const standingOf = (name: string, failure: Parameters<typeof failureStanding>[1]) =>
  failureStanding(name, failure).pipe(
    Effect.catchTag('StepFailed', () => Effect.succeed<FailureStanding>({ needed: true }))
  )

export const taskClosed = ({ why }: FailureStanding) => why === 'task_done' || why === 'task_canceled'
