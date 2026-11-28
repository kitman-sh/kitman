import * as Schema from 'effect/Schema'

export const ReleaseChannels = ['stable', 'next'] as const

/** The releases a Workspace's Runners and unpinned npm Kits follow: `next` adds release candidates. */
export const ReleaseChannel = Schema.Literals(ReleaseChannels)

export type ReleaseChannel = (typeof ReleaseChannel)['Type']

export const DefaultReleaseChannel: ReleaseChannel = 'stable'

const releaseVersion = (version: string) => {
  // Build metadata (+…) takes no part in precedence.
  const parts = /^v?(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.*)?$/u.exec(version)

  if (parts === null) return undefined
  const prerelease = parts[4]

  // A prerelease comes before its X.Y.Z; a `git describe` build (-N-gSHA) comes after it.
  const devBuild = prerelease !== undefined && /(?:^|-)\d+-g[0-9a-f]+$/u.test(prerelease)
  const stage = prerelease === undefined ? 1 : devBuild && /^\d+-g[0-9a-f]+$/u.test(prerelease) ? 2 : 0

  return {
    numbers: [...parts.slice(1, 4).map(Number), stage],
    prerelease: stage === 0 && prerelease !== undefined ? prerelease.split('.') : [],
    stable: prerelease === undefined,
    devBuild
  }
}

/** Semver's order of two prerelease identifiers: numbers by value and before words, words by ASCII. */
const comparePrereleaseIdentifier = (a: string, b: string) => {
  const [numericA, numericB] = [/^\d+$/u.test(a), /^\d+$/u.test(b)]

  if (numericA && numericB) return Number(a) - Number(b)

  if (numericA !== numericB) return numericA ? -1 : 1

  return a < b ? -1 : a > b ? 1 : 0
}

const comparePrerelease = (a: readonly string[], b: readonly string[]) => {
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const order = comparePrereleaseIdentifier(a[index] ?? '', b[index] ?? '')

    if (order !== 0) return order
  }

  return a.length - b.length
}

/** Whether `candidate` is a later release than `running`; a version that is not semver counts as later. */
export const newerKitmanVersion = (candidate: string, running: string) => {
  const [a, b] = [releaseVersion(candidate), releaseVersion(running)]

  if (a === undefined || b === undefined) return true
  const differing = a.numbers.findIndex((part, index) => part !== b.numbers[index])

  if (differing === -1) return comparePrerelease(a.prerelease, b.prerelease) > 0

  return (a.numbers[differing] ?? 0) > (b.numbers[differing] ?? 0)
}

/** A semver prerelease other than a dev build, as a release candidate is. */
export const isPrerelease = (version: string) => {
  const release = releaseVersion(version)

  return release !== undefined && !release.stable && !release.devBuild
}

/** Whether `channel` offers `version`: `stable` only stable releases, `next` release candidates too; never a dev build. */
export const releaseChannelOffers = (channel: ReleaseChannel, version: string) => {
  const release = releaseVersion(version)

  if (release === undefined) return false

  return release.stable || (channel === 'next' && !release.devBuild)
}
