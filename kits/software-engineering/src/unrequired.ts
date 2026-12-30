import type { PipelineStatus } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'

/** The checks that fail at a head though its target branch does not require them. */
export const Unrequired = Schema.Struct({
  head: Schema.String,
  checks: Schema.Array(Schema.String),
  /** With a sign-off check among them: the commits without a sign-off, where they could be read. */
  unsigned: Schema.optionalKey(Schema.Array(Schema.String))
})

export type Unrequired = typeof Unrequired.Type

type Judged = Pick<PipelineStatus, 'status' | 'jobs' | 'unrequired'>

const without = (pipeline: Pick<PipelineStatus, 'jobs'>, checks: readonly string[]) =>
  pipeline.jobs.filter(job => job.status !== 'failed' || !checks.includes(job.name))

/** The part of a read its target judges by: without the failing checks the target does not require. */
export const requiredPart = (read: Judged): Pick<PipelineStatus, 'status' | 'jobs'> =>
  read.unrequired === undefined
    ? { status: read.status, jobs: read.jobs }
    : { status: read.unrequired.status, jobs: without(read, read.unrequired.checks) }

export const asRequired = (pipeline: PipelineStatus): PipelineStatus => ({ ...pipeline, ...requiredPart(pipeline) })

export const unrequiredAt = ({ head, unrequired, missingSignOff }: PipelineStatus): readonly Unrequired[] => {
  if (unrequired === undefined) return []

  const unsigned = missingSignOff?.checks.some(name => unrequired.checks.includes(name))
    ? missingSignOff.commits
    : undefined

  return [{ head, checks: unrequired.checks, ...(unsigned === undefined ? undefined : { unsigned }) }]
}

/** What failed at a ChangeRequest's own head, and what failed only on the `train` it landed with. */
export const withTrain = (own: readonly Unrequired[], train: Unrequired | undefined): readonly Unrequired[] => {
  const named = new Set(own.flatMap(({ checks }) => checks))
  const checks = train?.checks.filter(name => !named.has(name)) ?? []

  return train === undefined || checks.length === 0 ? own : [...own, { ...train, checks }]
}

const namedCommits = 10

const unsignedWords = (commits: readonly string[]) => {
  const more = commits.length - namedCommits

  return `${commits.slice(0, namedCommits).join(', ')}${more > 0 ? ` and ${more} more` : ''} ${commits.length === 1 ? 'has' : 'have'} no sign-off`
}

const failureWords = ({ head, checks, unsigned }: Unrequired, target: string) =>
  `${checks.join(', ')} failed at ${head}, which ${target === 'HEAD' ? 'the target branch' : target} does not require${unsigned === undefined ? '' : `; ${unsignedWords(unsigned)}`}`

/** A sentence for each head, without the last full stop; empty when nothing failed. */
export const unrequiredWords = (failures: readonly Unrequired[], target: string) =>
  failures.map(failure => failureWords(failure, target)).join('. ')

/** Why a pipeline whose every failure is a missing sign-off needs a person; undefined when anything else fails. */
export const signOffWanted = ({ head, jobs, missingSignOff }: PipelineStatus) => {
  if (missingSignOff === undefined) return undefined
  const failing = [...new Set(jobs.flatMap(job => (job.status === 'failed' ? [job.name] : [])))]

  if (failing.length === 0 || !failing.every(name => missingSignOff.checks.includes(name))) return undefined
  const { commits } = missingSignOff

  return `${failing.join(', ')} ${failing.length === 1 ? 'fails' : 'fail'} at ${head}: ${commits === undefined ? 'a commit has no sign-off' : unsignedWords(commits)}, and no change to the code adds one. Sign them off, as \`git rebase --signoff\` does, and push`
}

/** The pipeline's failures a fix can mend: those that are not a missing sign-off. */
export const withoutSignOff = (pipeline: PipelineStatus): PipelineStatus =>
  pipeline.missingSignOff === undefined
    ? pipeline
    : { ...pipeline, jobs: without(pipeline, pipeline.missingSignOff.checks) }
