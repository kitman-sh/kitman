import { step, type VerifyResult } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { reviewer } from './agents'
import { OneSentence } from './text-limits'

/** A failed check and the end of what it printed. */
const FailedLog = Schema.Struct({ name: Schema.String, log: Schema.String })

type FailedLog = typeof FailedLog.Type

/** The failed checks the Runner stopped before they could judge the code, and what stopped them. */
export const RunnerStopped = Schema.Struct({ stopped: Schema.Array(Schema.String), summary: OneSentence })

export type RunnerStopped = typeof RunnerStopped.Type

const noneStopped: RunnerStopped = { stopped: [], summary: '' }

export const infrastructureReason = (why: string) =>
  `The failing job could not run on the Runner, an infrastructure failure: ${why}`

const runnerStoppedPrompt = (revision: string, logs: readonly FailedLog[]) =>
  [
    `These checks failed on Kitman's Runner at ${revision}, and none names a failing test. The end of each log:`,
    ...logs.map(({ name, log }) => `### ${name}\n\n${log}`),
    "Judge from these logs alone; run and change nothing. In stopped, name each check that the Runner's own machinery stopped before it could judge the code, such as its Docker removing the job's containers or failing to start them, and say in summary what stopped it. A check that reached the repository's own commands and failed there, such as on a lint, type, build or test error, was not stopped by the Runner. Leave out any check whose log does not show what stopped it."
  ].join('\n\n')

/** Judges from their logs which failed Runner checks the Runner itself stopped, so that no fix or merge can mend them. */
export const runnerStopped = step('runnerStopped', {
  payload: { revision: Schema.String, logs: Schema.Array(FailedLog) },
  success: RunnerStopped,
  run: ({ revision, logs }) =>
    reviewer('runner-stopped', { prompt: runnerStoppedPrompt(revision, logs), output: RunnerStopped })
})

/** Which of `logs` the Runner stopped; none when no log is left to judge or the judging failed. */
export const stoppedAmong = (revision: string, logs: readonly FailedLog[]) =>
  logs.length === 0
    ? Effect.succeed(noneStopped)
    : runnerStopped({ revision, logs }).pipe(Effect.catchTag('StepFailed', () => Effect.succeed(noneStopped)))

/** Tells the checks of `failed`, run on the Runner at `revision`, that it stopped from those that failed on their `own`. */
export const failuresJudged = (revision: string, failed: VerifyResult['checks']) =>
  Effect.map(
    stoppedAmong(
      revision,
      failed.flatMap(({ name, failedTests, outputTail }) =>
        (failedTests ?? []).length === 0 && outputTail !== undefined ? [{ name, log: outputTail }] : []
      )
    ),
    ({ stopped, summary }) => ({
      own: failed.filter(({ name }) => !stopped.includes(name)),
      stopped: failed.flatMap(({ name }) => (stopped.includes(name) ? [name] : [])),
      summary
    })
  )
