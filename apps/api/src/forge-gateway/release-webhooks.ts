import { parseDate } from '@kitman/core/time'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'

/** A release a forge's webhook reports published, as Kitman records it. */
export type PublishedRelease = {
  readonly owner: string
  readonly name: string
  readonly tag: string
  readonly title?: string
  readonly notes: string
  readonly url?: string
  /** The commit tagged, where the delivery names it. */
  readonly revision?: string
  readonly branch?: string
  /** True where the forge marks it a prerelease; otherwise its tag decides. */
  readonly prerelease?: true
  readonly publishedAt?: Date
}

const optionalText = Schema.optionalKey(Schema.NullOr(Schema.String))

const GitHubRelease = Schema.Struct({
  action: Schema.Literal('published'),
  release: Schema.Struct({
    tag_name: Schema.String,
    name: optionalText,
    body: optionalText,
    html_url: optionalText,
    target_commitish: optionalText,
    prerelease: Schema.optionalKey(Schema.Boolean),
    draft: Schema.optionalKey(Schema.Boolean),
    published_at: optionalText
  }),
  repository: Schema.Struct({ name: Schema.String, owner: Schema.Struct({ login: Schema.String }) })
})

const GitLabRelease = Schema.Struct({
  object_kind: Schema.Literal('release'),
  action: Schema.Literal('create'),
  tag: Schema.String,
  name: optionalText,
  description: optionalText,
  url: optionalText,
  released_at: optionalText,
  commit: Schema.optionalKey(Schema.Struct({ id: Schema.String })),
  project: Schema.Struct({ path_with_namespace: Schema.String })
})

const sha = /^[a-f0-9]{40}([a-f0-9]{24})?$/u

const present = (text: string | null | undefined) =>
  text === null || text === undefined || text === '' ? undefined : text

/** GitLab writes `2026-11-21 09:00:00 UTC`, GitHub an ISO timestamp. */
const dated = (text: string | null | undefined) => {
  const value = present(text)

  return value === undefined
    ? undefined
    : parseDate(value.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/u, '$1T$2Z'))
}

/** The release a GitHub `release` or GitLab `Release Hook` delivery reports published; undefined for anything else. */
export function publishedRelease<Payload>(
  forge: 'github' | 'gitlab',
  eventName: string,
  payload: Payload
): PublishedRelease | undefined {
  if (forge === 'github') {
    if (eventName !== 'release') return undefined
    const read = Option.getOrUndefined(Schema.decodeUnknownOption(GitHubRelease)(payload))

    if (read === undefined || read.release.draft === true) return undefined
    const target = present(read.release.target_commitish)
    const targetIsCommit = target !== undefined && sha.test(target)

    const title = present(read.release.name)
    const url = present(read.release.html_url)
    const publishedAt = dated(read.release.published_at)

    return {
      owner: read.repository.owner.login,
      name: read.repository.name,
      tag: read.release.tag_name,
      notes: read.release.body ?? '',
      ...(title === undefined ? undefined : { title }),
      ...(url === undefined ? undefined : { url }),
      ...(target === undefined ? undefined : targetIsCommit ? { revision: target } : { branch: target }),
      ...(read.release.prerelease === true ? { prerelease: true as const } : undefined),
      ...(publishedAt === undefined ? undefined : { publishedAt })
    }
  }

  if (eventName !== 'Release Hook') return undefined
  const read = Option.getOrUndefined(Schema.decodeUnknownOption(GitLabRelease)(payload))

  if (read === undefined) return undefined
  const path = read.project.path_with_namespace
  const slash = path.lastIndexOf('/')

  if (slash <= 0) return undefined

  const title = present(read.name)
  const url = present(read.url)
  const publishedAt = dated(read.released_at)

  return {
    owner: path.slice(0, slash),
    name: path.slice(slash + 1),
    tag: read.tag,
    notes: read.description ?? '',
    ...(title === undefined ? undefined : { title }),
    ...(url === undefined ? undefined : { url }),
    ...(read.commit === undefined ? undefined : { revision: read.commit.id }),
    ...(publishedAt === undefined ? undefined : { publishedAt })
  }
}
