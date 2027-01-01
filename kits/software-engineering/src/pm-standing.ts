import { failureStanding, type DeployedByRelease, type FailureStanding } from '@kitman-sh/sdk/loop'
import type { PmCause } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { deployedByWords } from './deployed-by'

/** Whether stalled work still needs the PM; needed when Kitman cannot tell. */
export const standingOf = (name: string, failure: Parameters<typeof failureStanding>[1]) =>
  failureStanding(name, failure).pipe(
    Effect.catchTag('StepFailed', () => Effect.succeed<FailureStanding>({ needed: true }))
  )

export const taskClosed = ({ why }: FailureStanding) => why === 'task_done' || why === 'task_canceled'

/** Why stalled work needs nothing of the PM any more. */
export const settledCause = ({
  why,
  byRunId,
  deployedBy
}: Pick<FailureStanding, 'why'> & {
  readonly byRunId?: string | undefined
  readonly deployedBy?: DeployedByRelease | undefined
}): PmCause => {
  if (why === undefined) return { kind: 'nothing-needed' }

  switch (why) {
    case 'task_done':
      return { kind: 'task-done' }
    case 'task_canceled':
      return { kind: 'task-canceled' }
    case 'superseded': {
      const supersedingRunId = deployedBy?.runId ?? byRunId

      return {
        kind: 'superseded',
        ...(supersedingRunId === undefined ? undefined : { byRunId: supersedingRunId }),
        ...(deployedBy === undefined ? undefined : { detail: deployedByWords(deployedBy) })
      }
    }

    case 'before_version':
      return { kind: 'before-version' }
  }
}
