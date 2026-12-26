/**
 * Writes `content/releases.json`: the releases the changelog is made from when a build can't reach GitHub, and every
 * version there has been, from this clone's tags. Run `git fetch --tags` first, then
 * `bun apps/site/scripts/refresh-releases.ts`.
 */
import { githubReleasesUrl, publishedReleases, type GithubRelease } from '../shared/github-releases'
import { releasesShown, type ReleaseSnapshot } from '../shared/releases'

const tags =
  await Bun.$`git for-each-ref refs/tags --sort=creatordate --format=${'%(refname:short) %(creatordate:unix)'}`
    .cwd(import.meta.dir)
    .text()

const versions = tags
  .trim()
  .split('\n')
  .flatMap(line => {
    const [version = '', seconds] = line.split(' ')

    return /^\d+\.\d+\.\d+$/u.test(version)
      ? [{ version, day: new Date(Number(seconds) * 1000).toISOString().slice(0, 10) }]
      : []
  })

const answer = await fetch(githubReleasesUrl)

if (!answer.ok) throw new Error(`GitHub answered ${answer.status}`)

// SAFETY: GitHub documents this answer; a field it left out would fail below, before anything is written.
const releases = publishedReleases((await answer.json()) as readonly GithubRelease[]).slice(0, releasesShown)

const snapshot: ReleaseSnapshot = { versions, releases }

await Bun.write(new URL('../content/releases.json', import.meta.url), `${JSON.stringify(snapshot, undefined, 2)}\n`)

console.log(`${versions.length} versions, ${releases.length} with their notes`)
