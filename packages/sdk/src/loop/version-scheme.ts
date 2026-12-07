import { CalverFormat, calverTokens } from '@kitman/core/calver'
import { releaseVersion } from '@kitman/core/release-trigger'
import type { TagVersions } from '@kitman/core/work-unit'
import * as Context from 'effect/Context'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { Activity } from 'effect/workflow'
import type { LoopServices } from './define'
import type { CapabilityDenied, DuplicateStep, StepFailed } from './steps'
import { versions } from './versions'

/** How far a version moves. */
export const Bump = Schema.Literals(['major', 'minor', 'patch'])

export type Bump = typeof Bump.Type

const bumpRank: Record<Bump, number> = { patch: 0, minor: 1, major: 2 }

/** The farther of two bumps. */
export const fartherBump = (a: Bump, b: Bump): Bump => (bumpRank[b] > bumpRank[a] ? b : a)

/**
 * What a release cuts, in the shape `versions` reads: the tag before it, a later tag that already holds the revision,
 * the free tag each bump gives, and those taken.
 */
export type Versions = Pick<TagVersions, 'revision' | 'previous' | 'containedIn' | 'next' | 'taken'>

export type SchemeError = StepFailed | DuplicateStep | CapabilityDenied

/** What a Release asks a Version Scheme for. */
export type VersionRequest = {
  /** The Step name a scheme takes its Steps under; a scheme that gives no version takes none, so a chain moves on. */
  readonly step: string
  readonly revision: string
  readonly prerelease?: string
  readonly prefix?: string
  /** The Project the release ships, when a Milestone or Project started it. */
  readonly project?: {
    /** Its planned version, a full semver version with an optional leading `v`; the name is never read for one. */
    readonly plannedVersion?: string
    /** Whether this release is a release candidate of the version, as for a Milestone that does not close the Project. */
    readonly candidate: boolean
    /** Whether a revert reopened what closed after the Project's close was released. */
    readonly reopened?: boolean
  }
}

/**
 * How a Release finds its version: `versions` gives the previous tag and the next free tag for each bump, in the shape
 * the `versions` Step reads; a scheme with no bump gives the same tag for each. Undefined when the scheme gives none.
 * A Kit provides its own as a Layer; `testLoop` can replace any of them.
 */
export class VersionScheme extends Context.Service<
  VersionScheme,
  {
    readonly name: string
    readonly versions: (request: VersionRequest) => Effect.Effect<Versions | undefined, SchemeError, LoopServices>
  }
>()('@kitman-sh/sdk/loop/VersionScheme') {}

export type VersionSchemeService = VersionScheme['Service']

const sameForEveryBump = (tag: string) => ({ major: tag, minor: tag, patch: tag })

/** Semver from the repository's tags, read on a Runner by `versions`. */
export const semverTags: VersionSchemeService = {
  name: 'semver-tags',
  versions: request =>
    Effect.map(
      versions(request.step, {
        revision: request.revision,
        ...(request.prerelease === undefined ? undefined : { prerelease: request.prerelease }),
        ...(request.prefix === undefined ? undefined : { prefix: request.prefix })
      }),
      ({ series: _series, ...read }) => read
    )
}

/** The prefix of `previous`'s tag, `v` or none. */
const prefixOf = (previous: Versions['previous']) =>
  previous === undefined ? '' : previous.tag.slice(0, previous.tag.length - previous.version.length)

/**
 * The Project's planned version, such as `0.14.0`: `<version>-rc.N` for a Milestone, N one past the highest such tag,
 * and the plain version at the Project's close, each with the request's prefix, else the one earlier tags use unless the
 * planned version has its own `v`. Once a revert reopened a Project whose close was released, the first patch after the
 * highest tagged in its minor line takes the version's place. None when the Project has no planned version or no
 * Project started the release.
 */
export const missionVersion: VersionSchemeService = {
  name: 'mission-version',
  versions: request =>
    Effect.gen(function* () {
      const project = request.project
      const named = project?.plannedVersion === undefined ? undefined : releaseVersion(project.plannedVersion)

      if (project === undefined || named === undefined) return undefined

      const ownPrefix = request.prefix === undefined && named.startsWith('v')
      const nameVersion = ownPrefix ? named : named.replace(/^v/u, '')
      // Without a prefix, a series is counted across each prefix earlier tags may use.
      const stemsOf = (stem: string) => (request.prefix === undefined && !ownPrefix ? [stem, `v${stem}`] : [stem])
      const candidateStem = (version: string) => `${version}-${request.prerelease ?? 'rc'}.`

      const readSeries = (step: string, series: readonly string[]) =>
        versions(step, {
          revision: request.revision,
          ...(request.prefix === undefined ? undefined : { prefix: request.prefix }),
          ...(series.length === 0 ? undefined : { series })
        })

      const highestOf = (read: { readonly series?: TagVersions['series'] }, stems: readonly string[]) =>
        Math.max(
          -1,
          ...(read.series ?? []).filter(counted => stems.includes(counted.series)).map(counted => counted.highest ?? -1)
        )

      const parts = /^(v?\d+\.\d+\.)(\d+)$/u.exec(nameVersion)
      const minorLine = parts?.[1] ?? nameVersion

      const read = yield* readSeries(request.step, [
        ...(project.candidate ? stemsOf(candidateStem(nameVersion)) : []),
        ...(project.reopened === true ? stemsOf(minorLine) : [])
      ])

      const tagged = project.reopened === true ? highestOf(read, stemsOf(minorLine)) : -1
      const version = tagged >= Number(parts?.[2] ?? 0) ? `${minorLine}${tagged + 1}` : nameVersion

      const candidates =
        !project.candidate || version === nameVersion
          ? read
          : yield* readSeries(`${request.step}:after-${nameVersion}`, stemsOf(candidateStem(version)))

      const prefix = request.prefix ?? (ownPrefix ? '' : prefixOf(read.previous))
      const highest = Math.max(0, highestOf(candidates, stemsOf(candidateStem(version))))

      return {
        revision: read.revision,
        ...(read.previous === undefined ? undefined : { previous: read.previous }),
        ...(read.containedIn === undefined ? undefined : { containedIn: read.containedIn }),
        next: sameForEveryBump(
          project.candidate ? `${prefix}${candidateStem(version)}${highest + 1}` : `${prefix}${version}`
        )
      }
    })
}

export { CalverFormat }

export const defaultCalverFormat = 'YYYY.MM.MICRO'

type CalverToken = 'YYYY' | 'YY' | '0Y' | 'MM' | '0M' | 'DD' | '0D' | 'MICRO'

const isCalverToken = (token: string): token is CalverToken => calverTokenNames.has(token)

const calverTokenNames: ReadonlySet<string> = new Set(['YYYY', 'YY', '0Y', 'MM', '0M', 'DD', '0D', 'MICRO'])

/** The part of a CalVer tag before MICRO, for `date` in UTC. */
export const calverStem = (format: string, date: DateTime.DateTime) => {
  const { year, month, day } = DateTime.toPartsUtc(date)

  const values = {
    YYYY: String(year),
    YY: String(year % 100),
    '0Y': String(year % 100).padStart(2, '0'),
    MM: String(month),
    '0M': String(month).padStart(2, '0'),
    DD: String(day),
    '0D': String(day).padStart(2, '0'),
    MICRO: ''
  } satisfies Record<CalverToken, string>

  return format.replaceAll(calverTokens, token => (isCalverToken(token) ? values[token] : token))
}

/** The CalVer tag after `highest`, the period's highest MICRO tagged so far; 0 when the period has none. */
export const calverTag = (format: string, date: DateTime.DateTime, highest: number | undefined, prefix = '') =>
  `${prefix}${calverStem(format, date)}${highest === undefined ? 0 : highest + 1}`

/**
 * CalVer by `format`, `YYYY.MM.MICRO` by default: MICRO counts up within the period from 0, from every tag in the
 * repository, and the previous tag is the latest of that format the revision reaches. The date is the Run's,
 * journaled, so a replay cuts the same version; `today` replaces it in a test.
 */
export const calver = (
  options: { readonly format?: string; readonly today?: Effect.Effect<DateTime.Utc> } = {}
): VersionSchemeService => {
  const format = options.format ?? defaultCalverFormat

  return {
    name: 'calver',
    versions: request =>
      Effect.gen(function* () {
        const journaled = yield* Activity.make({
          name: `calver-date/${request.step}`,
          success: Schema.String,
          execute: Effect.map(options.today ?? DateTime.now, DateTime.formatIso)
        })

        const today = DateTime.makeUnsafe(journaled)
        const prefix = request.prefix ?? ''
        const stem = calverStem(format, today)

        const read = yield* versions(request.step, {
          revision: request.revision,
          prefix,
          series: [stem],
          calver: format
        })

        const highest = read.series?.find(counted => counted.series === stem)?.highest
        const next = sameForEveryBump(calverTag(format, today, highest, prefix))

        return {
          revision: read.revision,
          ...(read.previous === undefined ? undefined : { previous: read.previous }),
          ...(read.containedIn === undefined ? undefined : { containedIn: read.containedIn }),
          next
        }
      })
  }
}

/** The first of `schemes` that gives a version. */
export const chain = (...schemes: readonly VersionSchemeService[]): VersionSchemeService => ({
  name: `chain(${schemes.map(scheme => scheme.name).join(', ')})`,
  versions: request =>
    Effect.gen(function* () {
      for (const scheme of schemes) {
        const read = yield* scheme.versions(request)

        if (read !== undefined) return read
      }

      return undefined
    })
})

/** The Project's planned version when it has one, semver from tags otherwise; the default. */
export const auto: VersionSchemeService = { ...chain(missionVersion, semverTags), name: 'auto' }

export const VersionSchemeName = Schema.Literals(['auto', 'semver-tags', 'mission-version', 'calver'])

/** Scheme names that are gone, each with the one that replaced it. */
const retiredSchemeNames: ReadonlyMap<string, VersionSchemeName> = new Map([['project-name', 'mission-version']])

/** Why a Version Scheme name is refused because it is gone; undefined for any other name. */
export const retiredSchemeReason = (name: string) => {
  const replacement = retiredSchemeNames.get(name)

  return replacement === undefined
    ? undefined
    : `The ${name} Version Scheme is gone: name ${replacement}, which reads the Project's planned version`
}

/** Refuses a retired Version Scheme name, naming its replacement. */
export const notRetiredSchemeName = Schema.makeFilter((name: string) => retiredSchemeReason(name) ?? true)

/** A Version Scheme name an Input gives: any but a retired one, which is refused naming its replacement. */
export const VersionSchemeInputName = Schema.String.check(notRetiredSchemeName)

export type VersionSchemeName = typeof VersionSchemeName.Type

/** A shipped Version Scheme by the name an Input gives. */
export const versionScheme = (
  name: VersionSchemeName = 'auto',
  options: { readonly calverFormat?: string } = {}
): VersionSchemeService => {
  const retired = retiredSchemeReason(name)

  if (retired !== undefined) throw new Error(retired)

  switch (name) {
    case 'auto':
      return auto
    case 'semver-tags':
      return semverTags
    case 'mission-version':
      return missionVersion
    case 'calver':
      return calver(options.calverFormat === undefined ? {} : { format: options.calverFormat })
  }
}

export const versionSchemeLayer = (scheme: VersionSchemeService) => {
  const retired = retiredSchemeReason(scheme.name)

  if (retired !== undefined) throw new Error(retired)

  return Layer.succeed(VersionScheme, scheme)
}

/** A Task a release ships, as a Bump Policy reads it. */
export type ReleaseTask = {
  readonly key: string
  /** Its Outcome, such as `feature` or `bug`. */
  readonly outcome?: string
  readonly labels?: readonly string[]
}

/** A ChangeRequest a release ships, with its Tasks and the commits it merged; no `changeRequest` for Tasks no ChangeRequest names. */
export type ReleaseChange = {
  readonly changeRequest?: string
  readonly title?: string
  readonly labels?: readonly string[]
  /** Its commits' messages, subject first. */
  readonly commits?: readonly string[]
  readonly tasks?: readonly ReleaseTask[]
}

/** How far a release moves the version, from the ChangeRequests it ships and their Tasks. */
export class BumpPolicy extends Context.Service<
  BumpPolicy,
  {
    readonly name: string
    readonly bump: (changes: readonly ReleaseChange[]) => Effect.Effect<Bump, SchemeError, LoopServices>
  }
>()('@kitman-sh/sdk/loop/BumpPolicy') {}

export type BumpPolicyService = BumpPolicy['Service']

/** `minor` when any Task has the `feature` Outcome, else `patch`; never `major`, as nothing Kitman holds says a change breaks. */
export const outcomeBump: BumpPolicyService = {
  name: 'outcome',
  bump: changes =>
    Effect.succeed(
      changes.some(change => change.tasks?.some(task => task.outcome === 'feature') === true) ? 'minor' : 'patch'
    )
}

const conventionalHeader = /^(?<type>\w+)(?:\([^)]*\))?(?<breaking>!)?:/u

const breakingFooter = /^BREAKING[ -]CHANGE:/mu

/** The bump one Conventional Commits message asks for: `feat` minor, `!` or a `BREAKING CHANGE` footer major, else patch. */
export const conventionalBump = (message: string): Bump => {
  const header = conventionalHeader.exec(message.trimStart())

  if (header?.groups?.breaking !== undefined || breakingFooter.test(message)) return 'major'

  return header?.groups?.type === 'feat' ? 'minor' : 'patch'
}

/** The farthest bump the commits' Conventional Commits messages, and the ChangeRequests' titles, ask for. */
export const conventionalCommits: BumpPolicyService = {
  name: 'conventional-commits',
  bump: changes =>
    Effect.succeed(
      changes
        .flatMap(change => [...(change.commits ?? []), ...(change.title === undefined ? [] : [change.title])])
        .map(conventionalBump)
        .reduce(fartherBump, 'patch')
    )
}

export type BumpLabels = { readonly [bump in Bump]?: string }

/** The farthest bump whose label a Task or ChangeRequest has; patch when none has one. */
export const labelBump = (labels: BumpLabels): BumpPolicyService => ({
  name: 'labels',
  bump: changes => {
    const present = new Set(
      changes.flatMap(change => [...(change.labels ?? []), ...(change.tasks ?? []).flatMap(task => task.labels ?? [])])
    )

    return Effect.succeed(
      Bump.literals.filter(bump => labels[bump] !== undefined && present.has(labels[bump])).reduce(fartherBump, 'patch')
    )
  }
})

/** Always `bump`, such as `patch` for every merge. */
export const fixedBump = (bump: Bump): BumpPolicyService => ({ name: 'fixed', bump: () => Effect.succeed(bump) })

export const BumpPolicyName = Schema.Literals(['outcome', 'conventional-commits', 'labels', 'fixed'])

export type BumpPolicyName = typeof BumpPolicyName.Type

/** A shipped Bump Policy by the name an Input gives. */
export const bumpPolicy = (
  name: BumpPolicyName = 'outcome',
  options: { readonly labels?: BumpLabels; readonly fixed?: Bump } = {}
): BumpPolicyService => {
  switch (name) {
    case 'outcome':
      return outcomeBump
    case 'conventional-commits':
      return conventionalCommits
    case 'labels':
      return labelBump(options.labels ?? {})
    case 'fixed':
      return fixedBump(options.fixed ?? 'patch')
  }
}

export const bumpPolicyLayer = (policy: BumpPolicyService) => Layer.succeed(BumpPolicy, policy)
