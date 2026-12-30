import { step, verify, type VerifyResult } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { reviewer } from './agents'
import { OneSentence, withinOneSentence } from './text-limits'

/** A failed check and the end of what it printed. */
const FailedLog = Schema.Struct({ name: Schema.String, log: Schema.String })

type FailedLog = typeof FailedLog.Type

/** The failed checks the Runner stopped before they could judge the code, and what stopped them. */
export const RunnerStopped = Schema.Struct({ stopped: Schema.Array(Schema.String), summary: OneSentence })

export type RunnerStopped = typeof RunnerStopped.Type

const noneStopped: RunnerStopped = { stopped: [], summary: '' }

/** Why a failure says nothing of the code, whether the Runner stopped the job or was too slow for it. */
export const infrastructureReason = (why: string) =>
  `The Runner kept the failing job from judging the code, an infrastructure failure: ${why}`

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

type Check = VerifyResult['checks'][number]

type Verified = Pick<VerifyResult, 'revision' | 'environment'>

/** The 1 minute load for each core from which a Runner is overloaded: tests then wait for a processor, not on the code. */
const overloadPerCore = 1.5

const overloadOf = ({ environment }: Verified) => {
  if (environment === undefined) return undefined

  const { isolated, started, finished } = environment
  const cores = Math.max(environment.cores, environment.machineCores ?? 0)
  // An isolated run starts as the Runner's other work ends, whose load its first sample still holds.
  const samples = isolated ? [finished] : [started, finished]
  const load = Math.max(...samples.map(({ loadAverage }) => loadAverage[0] ?? 0))

  return load < cores * overloadPerCore
    ? undefined
    : `its tests only ran past their time limits, likely because the Runner was overloaded, at a load of ${Math.round(load)} on ${cores} cores`
}

/** The checks of `failed` that show the Runner's overload rather than the code: their tests did nothing but time out. */
const slowedByOverload = (verified: Verified, failed: readonly Check[]) =>
  overloadOf(verified) === undefined ? [] : failed.filter(check => check.timedOut === true)

/** The failures the baseline lacks. */
export const newFailures = (failed: readonly Check[]) => failed.filter(check => !check.preExisting)

/**
 * `verify`, which verifies again when all that counts against the change is checks that did nothing but time out on an
 * overloaded Runner: once, as `<name>-alone`, with no other compute work beside it. Kitman reuses there what passed
 * and runs what failed. `judged` picks the failures the caller judges. Gives the result that stands and the Step that
 * found it, which holds every check.
 */
export const settledPastOverload = (
  name: string,
  request: Parameters<typeof verify>[1],
  judged: (failed: readonly Check[]) => readonly Check[] = newFailures
) =>
  Effect.gen(function* () {
    const first = { step: name, result: yield* verify(name, request) }

    const failed = judged(first.result.checks.filter(check => check.status === 'failed'))

    if (failed.length === 0 || slowedByOverload(first.result, failed).length < failed.length) return first
    const step = `${name}-alone`

    return yield* verify(step, {
      ...request,
      revision: first.result.revision,
      rerunFailed: true,
      isolated: true
    }).pipe(
      Effect.map(result => ({ step, result })),
      Effect.catchTag('StepFailed', () => Effect.succeed(first))
    )
  })

/** The result of `settledPastOverload`. */
export const verifyPastOverload = (...asked: Parameters<typeof settledPastOverload>) =>
  Effect.map(settledPastOverload(...asked), ({ result }) => result)

/**
 * Tells the checks of `failed`, run on the Runner as `verified` says, that it stopped or was too overloaded to judge
 * from those that failed on their `own`.
 */
export const failuresJudged = (verified: Verified, failed: VerifyResult['checks']) => {
  const slowed = slowedByOverload(verified, failed)

  return Effect.map(
    stoppedAmong(
      verified.revision,
      failed.flatMap(({ name, failedTests, outputTail }) =>
        (failedTests ?? []).length === 0 && outputTail !== undefined ? [{ name, log: outputTail }] : []
      )
    ),
    judged => {
      const stopped = [...judged.stopped, ...slowed.map(({ name }) => name)]
      const overload = slowed.length === 0 ? undefined : overloadOf(verified)

      return {
        own: failed.filter(({ name }) => !stopped.includes(name)),
        stopped: failed.flatMap(({ name }) => (stopped.includes(name) ? [name] : [])),
        summary: withinOneSentence(
          [overload, judged.summary].filter(reason => reason !== undefined && reason !== '').join('; ')
        )
      }
    }
  )
}
