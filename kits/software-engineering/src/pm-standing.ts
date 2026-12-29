import { failureStanding, type FailureStanding } from '@kitman-sh/sdk/loop'
import type { PmCause } from '@kitman/core'
import * as Effect from 'effect/Effect'

/** Whether stalled work still needs the PM; needed when Kitman cannot tell. */
export const standingOf = (name: string, failure: Parameters<typeof failureStanding>[1]) =>
  failureStanding(name, failure).pipe(
    Effect.catchTag('StepFailed', () => Effect.succeed<FailureStanding>({ needed: true }))
  )

export const taskClosed = ({ why }: FailureStanding) => why === 'task_done' || why === 'task_canceled'

/** Why stalled work needs nothing of the PM any more. */
export const settledCause = ({
  why,
  byRunId
}: Pick<FailureStanding, 'why'> & { readonly byRunId?: string | undefined }): PmCause => {
  if (why === undefined) return { kind: 'nothing-needed' }

  switch (why) {
    case 'task_done':
      return { kind: 'task-done' }
    case 'task_canceled':
      return { kind: 'task-canceled' }
    case 'superseded':
      return { kind: 'superseded', ...(byRunId === undefined ? undefined : { byRunId }) }
    case 'before_version':
      return { kind: 'before-version' }
  }
}
