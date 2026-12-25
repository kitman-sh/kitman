import { failureStanding, type FailureStanding } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import conductor from './conductor'

export const conductorLoop = { id: conductor.id }

export const pmConductorPurpose = 'pm:conductor'

/** A Conductor the PM started once after a Conductor or Land failed on its infrastructure. */
export const pmConductorAgainPurpose = 'pm:conductor-again'

export const pmConductorPurposes: ReadonlySet<string> = new Set([pmConductorPurpose, pmConductorAgainPurpose])

/** Whether stalled work still needs the PM; needed when Kitman cannot tell. */
export const standingOf = (name: string, failure: Parameters<typeof failureStanding>[1]) =>
  failureStanding(name, failure).pipe(
    Effect.catchTag('StepFailed', () => Effect.succeed<FailureStanding>({ needed: true }))
  )

export const settledWords = ({ why, byRunId }: FailureStanding) => {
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
