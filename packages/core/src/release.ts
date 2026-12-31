import * as Schema from 'effect/Schema'
import { Timestamp } from './common'
import { Deploy, DeployTargetConsent, DeployTargetRunner, DeployTargetRunning, runsDeployedTag } from './deploy'
import { DeployFilesApproval } from './deploy-review'
import { ReleaseProjectedStatus, RepositoryProjectedStatus } from './projected-status'
import { RepoBindingProvider } from './repo-binding'

/** The Event Kitman records once per Release, as soon as it knows the Release's revision and previous full version. */
export const releasePublishedEvent = 'release.published'

const semver =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/u

/** A tag's version: the tag past a prefix such as `v`, and whether it has a semver prerelease part. */
export const tagVersion = (tag: string) => {
  const start = tag.search(/\d/u)
  const prefix = start <= 0 ? '' : tag.slice(0, start)
  const version = tag.slice(prefix.length)

  return { prefix, version, prerelease: semver.exec(version)?.[4] !== undefined }
}

type Semver = {
  readonly prefix: string
  readonly core: readonly [number, number, number]
  readonly prerelease: readonly string[]
}

const parsed = (tag: string): Semver | undefined => {
  const { prefix, version } = tagVersion(tag)
  const match = semver.exec(version)

  if (match === null) return undefined

  return {
    prefix,
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] === undefined ? [] : match[4].split('.')
  }
}

const compareIdentifier = (a: string, b: string) => {
  const [numericA, numericB] = [/^\d+$/u.test(a), /^\d+$/u.test(b)]

  if (numericA && numericB) return Number(a) - Number(b)

  if (numericA !== numericB) return numericA ? -1 : 1

  return a < b ? -1 : a > b ? 1 : 0
}

/** Semver precedence: a prerelease before its version, build metadata ignored. */
const compare = (a: Semver, b: Semver) => {
  for (let index = 0; index < 3; index++) {
    const order = (a.core[index] ?? 0) - (b.core[index] ?? 0)

    if (order !== 0) return order
  }

  if (a.prerelease.length === 0 || b.prerelease.length === 0) return b.prerelease.length - a.prerelease.length

  for (let index = 0; index < Math.min(a.prerelease.length, b.prerelease.length); index++) {
    const order = compareIdentifier(a.prerelease[index] ?? '', b.prerelease[index] ?? '')

    if (order !== 0) return order
  }

  return a.prerelease.length - b.prerelease.length
}

/** Whether `version` is `tag`'s Release or a later one; never for either not semver. */
export const versionContains = (version: string, tag: string) => {
  const [of, release] = [parsed(version), parsed(tag)]

  return of !== undefined && release !== undefined && compare(of, release) >= 0
}

type PublishedTag = { readonly tag: string; readonly publishedAt: Date }

/** Whether `release` comes before `other`: by version where both are semver with one prefix, else by when each was published. */
export const releasedBefore = (release: PublishedTag, other: PublishedTag) => {
  const [of, than] = [parsed(release.tag), parsed(other.tag)]

  return of !== undefined && than !== undefined && samePrefix(of, than)
    ? compare(of, than) < 0
    : release.publishedAt < other.publishedAt
}

/** `''` and `v` are one family, as the Runner reads versions with no prefix set. */
const prefixFamily = (prefix: string) => (prefix === 'v' ? '' : prefix)

const samePrefix = (a: Semver, b: Semver) => prefixFamily(a.prefix) === prefixFamily(b.prefix)

const highestBelow = (tag: string, tags: readonly string[], counts: (candidate: Semver, of: Semver) => boolean) => {
  const of = parsed(tag)

  if (of === undefined) return undefined
  let best: { readonly tag: string; readonly version: Semver } | undefined

  for (const candidate of tags) {
    const version = parsed(candidate)

    if (version === undefined || !samePrefix(version, of) || compare(version, of) >= 0 || !counts(version, of)) continue

    if (best === undefined || compare(version, best.version) > 0) best = { tag: candidate, version }
  }

  return best?.tag
}

/** The full semver versions among `tags` below `tag`, with its prefix (`''` and `v` alike), highest first; none for a tag that is not semver. */
export const earlierFullTags = (tag: string, tags: readonly string[]) => {
  const of = parsed(tag)

  if (of === undefined) return []

  return tags
    .flatMap(candidate => {
      const version = parsed(candidate)

      return version !== undefined &&
        samePrefix(version, of) &&
        version.prerelease.length === 0 &&
        compare(version, of) < 0
        ? [{ tag: candidate, version }]
        : []
    })
    .sort((a, b) => compare(b.version, a.version))
    .map(candidate => candidate.tag)
}

/** The highest full semver version among `tags` below `tag`, with its prefix (`''` and `v` alike); undefined for a tag that is not semver. */
export const previousFullTag = (tag: string, tags: readonly string[]) => earlierFullTags(tag, tags)[0]

/** For a prerelease, the highest earlier prerelease of the same version among `tags`. */
export const previousPrereleaseTag = (tag: string, tags: readonly string[]) =>
  highestBelow(
    tag,
    tags,
    (candidate, of) =>
      of.prerelease.length > 0 &&
      candidate.prerelease.length > 0 &&
      candidate.core.every((part, index) => part === of.core[index])
  )

/**
 * `pending` until Kitman has read from the forge the commits between its previous full version and its revision,
 * `read` once it has, and `unreadable` once the forge kept refusing them.
 */
export const ReleaseState = Schema.Literals(['pending', 'read', 'unreadable'])

export type ReleaseState = typeof ReleaseState.Type

/** `run` when a Run's `release` Step cut it, `forge` when it was published on the forge outside Kitman. */
export const ReleaseSource = Schema.Literals(['run', 'forge'])

export const ReleaseTask = Schema.Struct({ id: Schema.String, key: Schema.String, title: Schema.String })

/** A ChangeRequest a Release contains: it merged as a commit between the previous full version and the revision. */
export const ReleaseChangeRequest = Schema.Struct({
  id: Schema.String,
  /** The forge it is on, which decides how its number is written. */
  provider: RepoBindingProvider,
  number: Schema.String,
  title: Schema.String,
  url: Schema.String,
  sourceBranch: Schema.String,
  targetBranch: Schema.String,
  mergeRevision: Schema.String,
  /** The Tasks it delivers that the reader may see. */
  tasks: Schema.Array(ReleaseTask),
  /** When a revert took its change back out of its branch, and the first Release the reader may see that has the revert. */
  reverted: Schema.optionalKey(
    Schema.Struct({
      at: Timestamp,
      revision: Schema.optionalKey(Schema.String),
      release: Schema.optionalKey(Schema.Struct({ id: Schema.String, tag: Schema.String, version: Schema.String }))
    })
  )
})

export type ReleaseChangeRequest = typeof ReleaseChangeRequest.Type

export const Release = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  teamId: Schema.optionalKey(Schema.String),
  repoBindingId: Schema.String,
  /** The repository's `owner/name` on its forge. */
  repository: Schema.String,
  tag: Schema.String,
  /** The tag past its prefix, such as `1.3.0` for `v1.3.0`. */
  version: Schema.String,
  /** Whether the version has a semver prerelease part, such as `-rc.1`, or the forge or its Run marks it one. */
  prerelease: Schema.Boolean,
  /** The commit tagged; absent while the forge has not said. */
  revision: Schema.optionalKey(Schema.String),
  /** The branch it was cut from, where known. */
  branch: Schema.optionalKey(Schema.String),
  /**
   * The previous full version's tag, for a prerelease one that may itself be a prerelease's; absent for a first release
   * or while not yet read.
   */
  previousTag: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  notes: Schema.String,
  url: Schema.optionalKey(Schema.String),
  /** The Run that cut it; absent for one published on the forge outside Kitman. */
  runId: Schema.optionalKey(Schema.String),
  source: ReleaseSource,
  state: ReleaseState,
  publishedAt: Timestamp,
  createdAt: Timestamp,
  /** Whether it is its repository's newest Release, and whether a Deploy of it failed; the same in every read. */
  projectedStatus: ReleaseProjectedStatus
})

export type Release = typeof Release.Type

/** A Deploy Target a Deploy of a Release's tag went to. */
export const ReleaseDeployTarget = Schema.Struct({
  target: Schema.String,
  /** Since when it runs the Release; absent when it does not. */
  since: Schema.optionalKey(Timestamp),
  /** The latest Deploy of the Release to it, whatever its status. */
  latest: Deploy
})

export type ReleaseDeployTarget = typeof ReleaseDeployTarget.Type

/** A Release with the ChangeRequests it contains that the reader may see, as a list of Releases shows it. */
export const ReleaseListItem = Schema.Struct({
  ...Release.fields,
  /** The ChangeRequests it contains that the reader may see, most recently updated first; empty unless `read`. */
  changeRequests: Schema.Array(ReleaseChangeRequest),
  /** Where it was deployed: the repository's listed Deploy Targets in its order, then any others by name. */
  deployTargets: Schema.Array(ReleaseDeployTarget)
})

export type ReleaseListItem = typeof ReleaseListItem.Type

export const ReleaseDetail = Schema.Struct({
  ...ReleaseListItem.fields,
  /** For a prerelease, the previous prerelease of its version that Kitman recorded. */
  previousPrerelease: Schema.optionalKey(Schema.String),
  /** For a prerelease, the ids of its ChangeRequests that previous prerelease lacks. */
  sincePrerelease: Schema.optionalKey(Schema.Array(Schema.String))
})

export type ReleaseDetail = typeof ReleaseDetail.Type

export const ReleaseList = Schema.Struct({
  items: Schema.Array(ReleaseListItem),
  /** Lists the older Releases after these; absent at the oldest. */
  nextCursor: Schema.optionalKey(Schema.String)
})

export type ReleaseList = typeof ReleaseList.Type

/** One branch's merged ChangeRequests that no Release contains yet: what the next Release from it ships. */
export const UnreleasedBranch = Schema.Struct({
  branch: Schema.String,
  default: Schema.Boolean,
  /** The tag of the newest Release cut from it, if Kitman recorded one the reader may see. */
  since: Schema.optionalKey(Schema.String),
  /** Whether the newest Release cut from it is one the reader may not see, so `since` is absent. */
  sinceHidden: Schema.Boolean,
  /** The merged ChangeRequests into it that the reader may see and no Release contains, most recently merged first. */
  changeRequests: Schema.Array(ReleaseChangeRequest),
  /** Whether more merged ChangeRequests wait than are listed. */
  truncated: Schema.Boolean,
  /**
   * Whether some that wait, listed or not, may already be released: they merged by when a Release of the repository
   * whose contents Kitman has not read was published, or a full version it never recorded must have been; or the forge
   * has not said which commit they merged as, and they merged by when the newest Release was published.
   */
  mayBeReleased: Schema.Boolean
})

export type UnreleasedBranch = typeof UnreleasedBranch.Type

export const UnreleasedBranches = Schema.Struct({
  repoBindingId: Schema.String,
  repository: Schema.String,
  /** The default branch first, then the others by name. */
  branches: Schema.Array(UnreleasedBranch)
})

export type UnreleasedBranches = typeof UnreleasedBranches.Type

/** One repository's release standing: its latest Release, what merged since, and whose work that is. */
export const RepositoryReleaseStatus = Schema.Struct({
  repoBindingId: Schema.String,
  /** The repository's `owner/name`. */
  repository: Schema.String,
  /** Absent when it was never released, or when that Release is one the reader may not see. */
  latestRelease: Schema.optionalKey(
    Schema.Struct({ id: Schema.String, tag: Schema.String, version: Schema.String, publishedAt: Timestamp })
  ),
  /** Whether its latest Release is one the reader may not see, so `latestRelease` is absent. */
  latestReleaseHidden: Schema.Boolean,
  /** The ChangeRequests merged since, or ever, that the reader may see, most recently merged first. */
  changeRequests: Schema.Array(ReleaseChangeRequest),
  /** Whether more wait than are listed; `projectedStatus.facts.changesWaiting` counts them all. */
  truncated: Schema.Boolean,
  /** The Missions the reader may see whose Tasks those ChangeRequests deliver, by name. */
  missions: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  projectedStatus: RepositoryProjectedStatus
})

export type RepositoryReleaseStatus = typeof RepositoryReleaseStatus.Type

export const RepositoryReleaseStatusList = Schema.Struct({ items: Schema.Array(RepositoryReleaseStatus) })

export type RepositoryReleaseStatusList = typeof RepositoryReleaseStatusList.Type

/** What a Release has that an earlier one lacks: the ChangeRequests and Tasks between them. */
export const ReleaseComparison = Schema.Struct({
  from: Release,
  to: Release,
  /** The ChangeRequests `to` contains, with the Releases before it, that `from` and the Releases before it do not. */
  changeRequests: Schema.Array(ReleaseChangeRequest),
  /**
   * Whether some may be missing or extra: a Release between them is not read yet or unreadable, or Kitman's records do
   * not link `to` back to `from` by previous full versions.
   */
  incomplete: Schema.Boolean
})

export type ReleaseComparison = typeof ReleaseComparison.Type

/** A Release cut after the one a Deploy Target runs, which has not reached it. */
export const WaitingRelease = Schema.Struct({
  ...Release.fields,
  /** The ChangeRequests it contains that the reader may see, with their Tasks; empty unless `read`. */
  changeRequests: Schema.Array(ReleaseChangeRequest),
  /** Its latest Deploy to the target, whatever its status; absent when it never went there. */
  latestDeploy: Schema.optionalKey(Deploy)
})

export type WaitingRelease = typeof WaitingRelease.Type

/** One Deploy Target as its view shows it: what it runs, what has not reached it, and its Deploys. */
export const DeployTargetView = Schema.Struct({
  target: Schema.String,
  /** Whether the repository's ordered list names it. */
  listed: Schema.Boolean,
  /** The only Runners that deploy to it; absent when it names none. */
  runners: Schema.optionalKey(Schema.Array(DeployTargetRunner)),
  /** Absent when it names no Runners, or no machine can accept a repository or target of its name. */
  consent: Schema.optionalKey(DeployTargetConsent),
  /** The deploy files last approved for it; absent until a person approved some. */
  approval: Schema.optionalKey(DeployFilesApproval),
  /** Absent until a Deploy left it running a tag. */
  running: Schema.optionalKey(DeployTargetRunning),
  /** The Release of the tag it runs, when Kitman recorded one the reader may see. */
  runningRelease: Schema.optionalKey(Release),
  /**
   * The Releases published after the one it runs, newest first; while it runs a tag with no Release of its revision
   * recorded, those published after that Deploy; while it runs nothing, every Release.
   */
  waiting: Schema.Array(WaitingRelease),
  /** Whether more Releases wait than are listed. */
  waitingTruncated: Schema.Boolean,
  /** Its Deploys newest first: deploys, failures and rollbacks, each with the Run that recorded it. */
  history: Schema.Array(Deploy),
  /** Whether it has older Deploys than are listed. */
  historyTruncated: Schema.Boolean
})

export type DeployTargetView = typeof DeployTargetView.Type

/** A repository's Deploy Targets in its order, then any other with a Deploy or Runners, each with what waits to reach it. */
export const DeployTargetsView = Schema.Struct({
  repoBindingId: Schema.String,
  repository: Schema.String,
  /** The repository's Team, whose Loops a Deploy from the view runs; absent for a Workspace repository. */
  teamId: Schema.optionalKey(Schema.String),
  targets: Schema.Array(DeployTargetView)
})

export type DeployTargetsView = typeof DeployTargetsView.Type

/** The distinct Tasks of some ChangeRequests, in the order they first appear. */
export const releaseTasks = (changeRequests: readonly ReleaseChangeRequest[]) => {
  const seen = new Map<string, typeof ReleaseTask.Type>()

  for (const changeRequest of changeRequests)
    for (const task of changeRequest.tasks) if (!seen.has(task.id)) seen.set(task.id, task)

  return [...seen.values()]
}

/** What a Deploy Target a Release went to has of it now, in words, each time beside what it is the time of. */
export const releaseDeployState = ({ since, latest }: ReleaseDeployTarget, formatTime: (time: string) => string) => {
  const failed = runsDeployedTag(latest.status) ? undefined : latest.status.replaceAll('_', ' ')

  if (since !== undefined)
    return `runs it since ${formatTime(since)}${failed === undefined ? '' : `, latest deploy ${failed}`}`

  return `${failed ?? 'no longer runs it'}, latest deploy ${formatTime(latest.deployedAt)}`
}

const bangProviders = new Set<RepoBindingProvider>(['gitlab', 'azure-devops', 'gitee'])

/** A ChangeRequest's number as its forge writes it: `!42` on GitLab, Azure DevOps and Gitee, `#42` elsewhere. */
export const changeRequestReference = (changeRequest: Pick<ReleaseChangeRequest, 'provider' | 'number'>) =>
  `${bangProviders.has(changeRequest.provider) ? '!' : '#'}${changeRequest.number}`

/** What a repository's `kitman.config.ts` declares for `commands.release`, read from the forge on its default branch. */
export const RepositoryReleaseCommand = Schema.Union([
  Schema.Struct({ status: Schema.Literal('none') }),
  Schema.Struct({
    status: Schema.Literal('configured'),
    command: Schema.String,
    directory: Schema.optionalKey(Schema.String),
    configFile: Schema.String
  }),
  Schema.Struct({ status: Schema.Literal('unread'), reason: Schema.String })
])

export type RepositoryReleaseCommand = typeof RepositoryReleaseCommand.Type

/** A repository's configured `commands.release`, for disclosing what a `tag` or `deploy` delivery grant permits. */
export const RepoReleaseCommand = Schema.Struct({
  repoBindingId: Schema.String,
  repository: Schema.String,
  releaseCommand: RepositoryReleaseCommand
})

export type RepoReleaseCommand = typeof RepoReleaseCommand.Type
