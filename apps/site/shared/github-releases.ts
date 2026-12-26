import type { PublishedRelease } from './releases'

/** The part of GitHub's answer the site reads. */
export type GithubRelease = {
  readonly tag_name: string
  readonly name: string | null
  readonly body: string | null
  readonly published_at: string | null
  readonly draft: boolean
  readonly prerelease: boolean
}

/** The newest hundred, which is the most GitHub gives at once. */
export const githubReleasesUrl = 'https://api.github.com/repos/kitman-sh/kitman/releases?per_page=100'

/** What is out, newest first. */
export const publishedReleases = (releases: readonly GithubRelease[]): readonly PublishedRelease[] =>
  releases.flatMap(({ tag_name: version, name, body, published_at: published, draft, prerelease }) =>
    draft || prerelease || published === null
      ? []
      : [{ version, day: published.slice(0, 10), name: name ?? version, body: body ?? '' }]
  )
