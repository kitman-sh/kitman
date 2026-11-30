import { calverNumbers, compareCalver, type TagVersions, type VersionsSpec } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { runCommand } from './command'

type Bump = 'major' | 'minor' | 'patch'

const bumps: readonly Bump[] = ['major', 'minor', 'patch']

const semver =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u

/** Semver precedence: prereleases before their release, build metadata ignored. */
export const compareVersions = (a: string, b: string) => Bun.semver.order(a, b)

type Tag = {
  readonly name: string
  readonly commit: string
  readonly ancestor: boolean
  /** It is at a descendant of the revision, not at the revision itself. */
  readonly descendant?: boolean
}

type Version = {
  readonly tag: Tag
  readonly prefix: string
  readonly version: string
  readonly core: readonly [number, number, number]
  readonly prerelease: string | undefined
}

const versionOf = (tag: Tag, prefix: string): Version | undefined => {
  if (!tag.name.startsWith(prefix)) return undefined

  const version = tag.name.slice(prefix.length)
  const parsed = semver.exec(version)

  if (parsed === null) return undefined

  return {
    tag,
    prefix,
    version,
    core: [Number(parsed[1]), Number(parsed[2]), Number(parsed[3])],
    prerelease: parsed[4]
  }
}

const latest = (versions: readonly Version[]) =>
  versions.reduce<Version | undefined>(
    (best, version) => (best === undefined || compareVersions(version.version, best.version) > 0 ? version : best),
    undefined
  )

const bumped = ([major, minor, patch]: readonly [number, number, number] | undefined = [0, 0, 0], bump: Bump) => {
  switch (bump) {
    case 'major':
      return `${major + 1}.0.0`
    case 'minor':
      return `${major}.${minor + 1}.0`
    case 'patch':
      return `${major}.${minor}.${patch + 1}`
  }
}

const regexSpecial = /[.*+?^$()|[\]{}\\]/gu

/** The highest N of a tag that is `stem` then N. */
const highestNumbered = (tags: readonly Tag[], stem: string) => {
  const numbered = new RegExp(`^${stem.replaceAll(regexSpecial, '\\$&')}(0|[1-9]\\d*)$`, 'u')

  return tags.reduce<number | undefined>((highest, tag) => {
    const number = numbered.exec(tag.name)?.[1]

    return number === undefined || (highest !== undefined && highest >= Number(number)) ? highest : Number(number)
  }, undefined)
}

/** The latest of `tags` that is `prefix` then a version of the CalVer `format`. */
const latestCalver = (tags: readonly Tag[], format: string, prefix: string) =>
  tags.reduce<{ readonly tag: Tag; readonly version: string; readonly numbers: readonly number[] } | undefined>(
    (best, tag) => {
      if (!tag.name.startsWith(prefix)) return best

      const version = tag.name.slice(prefix.length)
      const numbers = calverNumbers(format, version)

      return numbers === undefined || (best !== undefined && compareCalver(numbers, best.numbers) <= 0)
        ? best
        : { tag, version, numbers }
    },
    undefined
  )

/**
 * What `tags` say of `revision`: the latest full version among its ancestors, and the free tag each bump of it gives.
 * Without a prefix, a tag with `v` or none counts, and the next tags keep the prefix of the latest earlier one. With
 * `calver`, `previous` and `containedIn` are the latest of that format instead, and there is no `next`.
 */
export const tagVersions = (revision: string, tags: readonly Tag[], spec: VersionsSpec): TagVersions => {
  const prefixes = spec.prefix === undefined ? ['', 'v'] : [spec.prefix]

  const versions = tags.flatMap(tag =>
    prefixes.flatMap(prefix => {
      const version = versionOf(tag, prefix)

      return version === undefined ? [] : [version]
    })
  )

  const releases = versions.filter(version => version.prerelease === undefined)
  const previous = latest(releases.filter(version => version.tag.ancestor))
  const prefix = spec.prefix ?? previous?.prefix ?? latest(versions)?.prefix ?? ''
  const next: { [bump in Bump]?: string } = {}
  const taken: { [bump in Bump]?: string } = {}

  for (const bump of bumps) {
    const version = bumped(previous?.core, bump)

    // Without a prefix, a version tagged with `v` or none is taken either way.
    const released = releases.find(release => compareVersions(release.version, version) === 0)

    if (released !== undefined) {
      taken[bump] = released.tag.name
      continue
    }

    if (spec.prerelease === undefined) {
      next[bump] = `${prefix}${version}`
      continue
    }

    const stem = `${version}-${spec.prerelease}.`
    const highest = Math.max(0, ...prefixes.map(counted => highestNumbered(tags, `${counted}${stem}`) ?? 0))

    next[bump] = `${prefix}${stem}${highest + 1}`
  }

  const seriesPrefix = spec.prefix ?? ''
  const calver = spec.calver

  const before =
    calver === undefined
      ? previous
      : latestCalver(
          tags.filter(tag => tag.ancestor),
          calver,
          seriesPrefix
        )

  const containedIn =
    calver === undefined
      ? latest(releases.filter(version => version.tag.descendant === true))
      : latestCalver(
          tags.filter(tag => tag.descendant === true),
          calver,
          seriesPrefix
        )

  return {
    revision,
    ...(before === undefined
      ? undefined
      : { previous: { tag: before.tag.name, version: before.version, revision: before.tag.commit } }),
    ...(containedIn === undefined
      ? undefined
      : {
          containedIn: { tag: containedIn.tag.name, version: containedIn.version, revision: containedIn.tag.commit }
        }),
    ...(spec.calver === undefined
      ? { next, ...(Object.keys(taken).length === 0 ? undefined : { taken }) }
      : { next: {} }),
    ...(spec.series === undefined
      ? undefined
      : {
          series: spec.series.map(series => {
            const highest = highestNumbered(tags, `${seriesPrefix}${series}`)

            return highest === undefined ? { series } : { series, highest }
          })
        })
  }
}

const lines = (output: string) => output.split('\n').filter(line => line !== '')

/** Reads the tags of a clone whose tags are fetched, and what `spec.revision` reaches of them. */
export const readTagVersions = (checkout: string, spec: VersionsSpec & { readonly revision: string }) =>
  Effect.gen(function* () {
    const git = (...args: string[]) => runCommand('git', ['-C', checkout, ...args])

    const revision = (yield* git(
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${spec.revision}^{commit}`
    )).trim()

    // `*objectname` is an annotated tag's commit, empty for a lightweight tag.
    const listed = lines(
      yield* git('for-each-ref', '--format=%(refname:strip=2) %(objectname) %(*objectname)', 'refs/tags')
    )

    const reached = new Set(lines(yield* git('tag', '--merged', revision)))
    const containing = new Set(lines(yield* git('tag', '--contains', revision)))

    const tags = listed.flatMap(line => {
      const [name, object, peeled] = line.split(' ')

      if (name === undefined || object === undefined) return []

      const commit = peeled === undefined || peeled === '' ? object : peeled

      return [{ name, commit, ancestor: reached.has(name), descendant: containing.has(name) && commit !== revision }]
    })

    return tagVersions(revision, tags, spec)
  })
