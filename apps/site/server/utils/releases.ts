import { createMarkdownParser, type MarkdownDocument } from 'comark'
import { githubReleasesUrl, publishedReleases, type GithubRelease } from '../../shared/github-releases'
import {
  mergeVersions,
  readableNotes,
  releaseHighlights,
  releasesShown,
  releaseTitle,
  type Changelog,
  type ReleaseSnapshot
} from '../../shared/releases'
import snapshot from '../../content/releases.json'

/** Only Markdown: HTML and Comark's own components in the notes stay text. */
const parse = createMarkdownParser({ registerDefaultPlugins: false })

/** The page has its own first and second headings, so those of the notes start at the third. */
const lowered = new Map([
  ['h1', 'h3'],
  ['h2', 'h3'],
  ['h3', 'h4']
])

/** Headings lose their ids too: every release has a "Before you upgrade". */
const lowerHeadings = (nodes: MarkdownDocument['nodes']): MarkdownDocument['nodes'] =>
  nodes.map(node => {
    if (!Array.isArray(node) || node[0] === null) return node
    const [tag, , ...children] = node
    const lower = lowered.get(tag)

    return lower === undefined ? node : [lower, {}, ...children]
  })

export const changelogOf = async ({ versions, releases }: ReleaseSnapshot): Promise<Changelog> => ({
  versions: mergeVersions(versions, releases),
  releases: await Promise.all(
    releases.slice(0, releasesShown).map(async ({ version, day, name, body }) => {
      const { nodes } = await parse(readableNotes(body))

      return {
        version,
        day,
        title: releaseTitle(name),
        highlights: releaseHighlights(body),
        notes: lowerHeadings(nodes)
      }
    })
  )
})

const tenMinutes = 10 * 60 * 1000

let known: Promise<Changelog> | undefined

let askedAt = Number.NEGATIVE_INFINITY

const ask = async (before: Promise<Changelog> | undefined) => {
  try {
    const answer = await $fetch<readonly GithubRelease[]>(githubReleasesUrl, { timeout: 5000, retry: 0 })

    return await changelogOf({ versions: snapshot.versions, releases: publishedReleases(answer) })
  } catch (cause) {
    console.warn('GitHub did not give its releases, so the changelog stays as it was.', cause)

    return await (before ?? changelogOf(snapshot))
  }
}

/** The changelog, asked of GitHub at most every ten minutes. When GitHub does not answer, it stays as it was. */
export const readChangelog = () => {
  const now = Date.now()

  if (known === undefined || now - askedAt >= tenMinutes) {
    askedAt = now
    known = ask(known)
  }

  return known
}
