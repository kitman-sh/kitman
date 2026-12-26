import { failureStanding, type FailureStanding } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'

/** Whether stalled work still needs the PM; needed when Kitman cannot tell. */
export const standingOf = (name: string, failure: Parameters<typeof failureStanding>[1]) =>
  failureStanding(name, failure).pipe(
    Effect.catchTag('StepFailed', () => Effect.succeed<FailureStanding>({ needed: true }))
  )

export const taskClosed = ({ why }: FailureStanding) => why === 'task_done' || why === 'task_canceled'

export const settledWords = ({
  why,
  byRunId
}: Pick<FailureStanding, 'why'> & { readonly byRunId?: string | undefined }) => {
  switch (why) {
    case 'task_done':
      return 'its Task is Done'
    case 'task_canceled':
      return 'its Task is canceled'
    case 'superseded':
      return `a later Run${byRunId === undefined ? '' : ` ${byRunId}`} took its work on`
    case 'before_version':
      return 'it failed before this PM moved to its Loop version, and the version before had read it'
    case undefined:
      return 'it needs nothing'
  }
}
