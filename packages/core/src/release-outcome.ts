import * as Predicate from 'effect/Predicate'
import type { Run } from './loop'

type ReleaseOutput = Run['output']

export const releaseLoop = 'release'

export const releaseSetLoop = 'release-set'

/** A Release's and a Release Set's ends that are no failure, once they published a tag. */
export const releaseSucceededStatuses: readonly string[] = ['deployed', 'published', 'already_released', 'released']

/** A Release's and a Release Set's ends that published nothing and are no failure. */
export const releaseUnreleasedStatuses: readonly string[] = ['nothing_to_release', 'not_due', 'drafted', 'rejected']

/** A Release Run, of any Loop that declares the release role, or a Release Set Run. */
export const isReleaseRun = (run: { readonly loopId: string; readonly role?: string | null }) =>
  run.role === 'release' || run.loopId === releaseLoop || run.loopId === releaseSetLoop

const stringField = (value: ReleaseOutput, key: string) => {
  const field = Predicate.hasProperty(value, key) ? value[key] : undefined

  return Predicate.isString(field) ? field : undefined
}

/** The tags a Release's or Release Set's Output says it published. */
export const releaseTags = (output: ReleaseOutput): readonly string[] => {
  const repositories = Predicate.hasProperty(output, 'repositories') ? output.repositories : undefined

  return [
    stringField(output, 'tag'),
    ...(Array.isArray(repositories) ? repositories.map(repository => stringField(repository, 'tag')) : [])
  ].filter(tag => tag !== undefined)
}

/**
 * How a completed Release or Release Set Run's Output reads when it published no tag: `failed`, or `unreleased` for an
 * end with nothing to publish and no failure; with its status and reason. `undefined` when it published as it should.
 */
export const releaseShortfall = (output: ReleaseOutput) => {
  const status = stringField(output, 'status')
  const reason = stringField(output, 'reason')
  const unreleased = status !== undefined && releaseUnreleasedStatuses.includes(status)

  if (
    !unreleased &&
    status !== undefined &&
    releaseSucceededStatuses.includes(status) &&
    releaseTags(output).length > 0
  )
    return undefined

  const end =
    status === undefined
      ? 'It published no tag'
      : unreleased || !releaseSucceededStatuses.includes(status)
        ? status
        : `${status}, but it published no tag`

  return {
    kind: unreleased ? ('unreleased' as const) : ('failed' as const),
    summary: reason === undefined || reason.length === 0 ? end : `${end}: ${reason}`
  }
}
