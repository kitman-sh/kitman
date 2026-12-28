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

const infrastructurePatterns: readonly { readonly pattern: RegExp; readonly reason: string }[] = [
  {
    pattern:
      /(?:cannot connect to the docker daemon|is the docker daemon running|docker: error during connect|failed to initialize docker|error response from daemon|failed to start (?:service )?containers?|no such container|container\s+\S+\s+(?:was\s+)?removed)/i,
    reason: 'Docker failed to start or keep the job container running'
  },
  {
    pattern: /(?:\booms?[- ]?kill(?:ed)?\b|\bout of memory\b|\bcannot allocate memory\b)/i,
    reason: 'the job ran out of memory'
  },
  {
    pattern: /(?:\bsigkill\b|\bexit(?:ed)? (?:with )?(?:code |status )?137\b)/i,
    reason: 'the job process was killed with SIGKILL (exit 137)'
  },
  {
    pattern: /(?:\bno space left on device\b|\bENOSPC\b)/i,
    reason: 'the Runner ran out of disk space'
  }
]

const codeFailurePattern =
  /(?:\berror TS\d+\b|\bAssertionError\b|\bSyntaxError\b|\bReferenceError\b|\bTypeError\b|^\s*(?:FAIL|✗|×|\(fail\))\s+)/m

/** Returns a short infrastructure reason when `log` unambiguously matches a Runner failure, else undefined. */
export const matchInfrastructureFailure = (log: string): string | undefined => {
  if (log.length === 0 || codeFailurePattern.test(log)) return undefined

  for (const { pattern, reason } of infrastructurePatterns) {
    if (pattern.test(log)) return reason
  }

  return undefined
}

/** Judges from their logs which failed Runner checks the Runner itself stopped, so that no fix or merge can mend them. */
export const runnerStopped = step('runnerStopped', {
  payload: { revision: Schema.String, logs: Schema.Array(FailedLog) },
  success: RunnerStopped,
  run: ({ revision, logs }) =>
    reviewer('runner-stopped', { prompt: runnerStoppedPrompt(revision, logs), output: RunnerStopped })
})

/** Which of `logs` the Runner stopped; matches unmistakable infra failures without an LLM call. */
export const stoppedAmong = (revision: string, logs: readonly FailedLog[]) => {
  if (logs.length === 0) return Effect.succeed(noneStopped)

  const matched: { readonly name: string; readonly reason: string }[] = []
  const ambiguous: FailedLog[] = []

  for (const entry of logs) {
    const reason = matchInfrastructureFailure(entry.log)

    if (reason === undefined) ambiguous.push(entry)
    else matched.push({ name: entry.name, reason })
  }

  const matchedReasons = [...new Set(matched.map(entry => entry.reason))].join('; ')

  const matchedResult: RunnerStopped =
    matched.length === 0 ? noneStopped : { stopped: matched.map(entry => entry.name), summary: matchedReasons }

  if (ambiguous.length === 0) return Effect.succeed(matchedResult)

  return runnerStopped({ revision, logs: ambiguous }).pipe(
    Effect.map(agentResult =>
      matched.length === 0
        ? agentResult
        : {
            stopped: [...matchedResult.stopped, ...agentResult.stopped],
            summary:
              agentResult.summary.length === 0
                ? matchedResult.summary
                : `${matchedResult.summary}; ${agentResult.summary}`
          }
    ),
    Effect.catchTag('StepFailed', () => Effect.succeed(matchedResult))
  )
}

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
