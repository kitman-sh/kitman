import * as Effect from 'effect/Effect'
import type { PipelineJob, PipelineState, RunChangeRequests } from './host-effect'

/** One failed job fails the pipeline; one still going keeps it running. */
export const pipelineOf = (jobs: readonly PipelineJob[]) =>
  jobs.some(job => job.status === 'failed')
    ? 'failed'
    : jobs.some(job => job.status === 'running')
      ? 'running'
      : 'success'

const failedNames = (jobs: readonly PipelineJob[]) => [
  ...new Set(jobs.flatMap(job => (job.status === 'failed' ? [job.name] : [])))
]

/**
 * The failing checks `required` does not name, and the pipeline's status without them: `running` until every required
 * check has a result, as the forge holds the merge for it. Undefined when every failing check is required.
 */
const unrequiredOf = (jobs: readonly PipelineJob[], required: readonly string[]): PipelineState['unrequired'] => {
  const checks = failedNames(jobs).filter(name => !required.includes(name))

  if (checks.length === 0) return undefined
  const status = pipelineOf(jobs.filter(job => !checks.includes(job.name)))
  const reported = required.every(name => jobs.some(job => job.name === name))

  return { checks, status: status === 'success' && !reported ? 'running' : status }
}

/** The names a sign-off check reports under, such as `DCO`, `dco-check` and `Signed-off-by`. */
const signOffCheck = /\bdco\b|\bsign(?:ed)?[-_ ]?off\b/iu

/**
 * What a Loop needs to know of a forge's failing pipeline before it fixes anything: which failing checks the target
 * does not require, and which only miss a commit's sign-off. What the forge does not say is left out.
 */
export const failureRead = (
  reader: Pick<RunChangeRequests, 'requiredChecks' | 'unsignedCommits'>,
  { branch, head, jobs }: { readonly branch: string; readonly head: string; readonly jobs: readonly PipelineJob[] }
): Effect.Effect<Pick<PipelineState, 'unrequired' | 'missingSignOff'>> =>
  Effect.gen(function* () {
    const required = yield* reader
      .requiredChecks({ branch })
      .pipe(Effect.catch(error => Effect.as(Effect.logWarning('required_checks_unread', error.message), undefined)))

    const signOffs = failedNames(jobs).filter(name => signOffCheck.test(name))

    const commits =
      signOffs.length === 0
        ? undefined
        : yield* reader
            .unsignedCommits({ branch, head })
            .pipe(
              Effect.catch(error => Effect.as(Effect.logWarning('unsigned_commits_unread', error.message), undefined))
            )

    const unrequired = required === undefined ? undefined : unrequiredOf(jobs, required)

    // With every commit signed off, the check fails for a reason of its own.
    const missing = signOffs.length > 0 && commits?.length !== 0

    return {
      ...(unrequired === undefined ? undefined : { unrequired }),
      ...(missing
        ? { missingSignOff: { checks: signOffs, ...(commits === undefined ? undefined : { commits }) } }
        : undefined)
    }
  })
