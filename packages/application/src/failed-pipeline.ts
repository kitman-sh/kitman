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

/** The failing checks a branch does not require, and the pipeline's status without them. */
export type Unrequired = {
  readonly checks: readonly string[]
  readonly status: 'running' | 'success' | 'failed'
}

/** Undefined when every failing check is required, or `required` is not known. */
const unrequiredOf = (
  jobs: readonly PipelineJob[],
  required: readonly string[] | undefined
): Unrequired | undefined => {
  const checks = required === undefined ? [] : failedNames(jobs).filter(name => !required.includes(name))

  return checks.length === 0
    ? undefined
    : { checks, status: pipelineOf(jobs.filter(job => !checks.includes(job.name))) }
}

const requiredBy = (reader: Pick<RunChangeRequests, 'requiredChecks'>, branch: string) =>
  reader
    .requiredChecks({ branch })
    .pipe(Effect.catch(error => Effect.as(Effect.logWarning('required_checks_unread', error.message), undefined)))

/**
 * What a failing pipeline on a branch comes to by the checks `requiredBy` requires. One that never reports there does
 * not keep it running: a forge can run some checks for ChangeRequests alone.
 */
export const branchFailureRead = (
  reader: Pick<RunChangeRequests, 'requiredChecks'>,
  { requiredBy: target, jobs }: { readonly requiredBy: string; readonly jobs: readonly PipelineJob[] }
): Effect.Effect<{ readonly unrequired?: Unrequired }> =>
  Effect.map(requiredBy(reader, target), required => {
    const unrequired = unrequiredOf(jobs, required)

    return unrequired === undefined ? {} : { unrequired }
  })

/** The names a sign-off check reports under: `sign-off` alone can be an approval of a design or a release. */
const signOffCheck = /(?<![a-z0-9])(?:dco|signed[-_ ]?off[-_ ]?by|commits?[-_ ]sign[-_ ]?off)(?![a-z0-9])/iu

/**
 * What a Loop needs to know of a forge's failing pipeline before it fixes anything: which failing checks the target
 * does not require, and which only miss a commit's sign-off. The status without the first is `running` until every
 * required check has a result, as the forge holds the merge for it. What the forge does not say is left out.
 */
export const failureRead = (
  reader: Pick<RunChangeRequests, 'requiredChecks' | 'unsignedCommits'>,
  { branch, head, jobs }: { readonly branch: string; readonly head: string; readonly jobs: readonly PipelineJob[] }
): Effect.Effect<Pick<PipelineState, 'unrequired' | 'missingSignOff'>> =>
  Effect.gen(function* () {
    const required = yield* requiredBy(reader, branch)

    const signOffs = failedNames(jobs).filter(name => signOffCheck.test(name))

    const commits =
      signOffs.length === 0
        ? undefined
        : yield* reader
            .unsignedCommits({ branch, head })
            .pipe(
              Effect.catch(error => Effect.as(Effect.logWarning('unsigned_commits_unread', error.message), undefined))
            )

    const judged = unrequiredOf(jobs, required)
    const reported = required?.every(name => jobs.some(job => job.name === name)) === true

    const unrequired = judged?.status === 'success' && !reported ? { ...judged, status: 'running' as const } : judged

    // With every commit signed off, the check fails for a reason of its own.
    const missing = signOffs.length > 0 && commits?.length !== 0

    return {
      ...(unrequired === undefined ? undefined : { unrequired }),
      ...(missing
        ? { missingSignOff: { checks: signOffs, ...(commits === undefined ? undefined : { commits }) } }
        : undefined)
    }
  })
