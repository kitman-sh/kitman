import { runsDeployedTag, type Deploy } from './deploy'
import {
  projectedStatusRoles,
  type ProjectedStatusAction,
  type ReleaseProjectedStatus,
  type RepositoryProjectedStatus
} from './projected-status'

type StatusDeploy = Pick<Deploy, 'target' | 'status' | 'deployedAt'>

export type ReleaseStatusInput = {
  readonly createdAt: string
  /** When the first newer Release of its repository was created; absent for the newest. */
  readonly supersededAt?: string | undefined
  /** Every Deploy of it, oldest first. */
  readonly deploys: readonly StatusDeploy[]
}

const latestOf = (first: string, ...others: readonly (string | undefined)[]) =>
  others.reduce<string>((latest, at) => (at !== undefined && Date.parse(at) > Date.parse(latest) ? at : latest), first)

/** The Deploys that failed on their targets and were not cleared, and when a failure last was. */
const failuresOf = (deploys: readonly StatusDeploy[]) => {
  const standing = new Map<string, StatusDeploy>()
  let clearedAt: string | undefined

  for (const deploy of deploys) {
    if (!runsDeployedTag(deploy.status)) standing.set(deploy.target, deploy)
    else if (standing.delete(deploy.target)) clearedAt = latestOf(deploy.deployedAt, clearedAt)
  }

  return { standing: [...standing.values()], clearedAt }
}

const failureReason = (failed: StatusDeploy, others: readonly StatusDeploy[]) => {
  if (others.length > 0) return `Deploys to ${[failed, ...others].map(({ target }) => target).join(' and ')} failed`

  return failed.status === 'rollback_failed'
    ? `The rollback on ${failed.target} failed`
    : `The deploy to ${failed.target} failed`
}

type EnteredRelease = Pick<ReleaseProjectedStatus, 'kind' | 'word' | 'reason' | 'since'>

const enteredRelease = (
  { createdAt, supersededAt }: ReleaseStatusInput,
  { standing, clearedAt }: ReturnType<typeof failuresOf>
): EnteredRelease => {
  const [failed, ...others] = standing.toSorted((a, b) => Date.parse(a.deployedAt) - Date.parse(b.deployedAt))

  if (failed !== undefined)
    return {
      kind: 'deploy-failed',
      word: 'Deploy failed',
      reason: failureReason(failed, others),
      since: failed.deployedAt
    }

  return supersededAt === undefined
    ? { kind: 'latest', word: 'Latest', since: latestOf(createdAt, clearedAt) }
    : { kind: 'superseded', word: 'Superseded', since: latestOf(supersededAt, clearedAt) }
}

/** A Release's projected status: a deploy that failed on some target over whether a newer Release exists. */
export const projectReleaseStatus = (release: ReleaseStatusInput): ReleaseProjectedStatus => {
  const failures = failuresOf(release.deploys)
  const entered = enteredRelease(release, failures)

  return {
    entity: 'release',
    ...entered,
    role: projectedStatusRoles.release[entered.kind],
    facts: { failedDeploys: failures.standing.length }
  }
}

export type RepositoryStatusInput = {
  readonly repoBindingId: string
  readonly latestRelease?: { readonly createdAt: string; readonly publishedAt: string } | undefined
  readonly changesWaiting: number
  /** When the first of them began to wait, where known. */
  readonly firstWaitingAt?: string | undefined
  /** The Missions whose waiting work the reader may release. */
  readonly releasable: Extract<ProjectedStatusAction, { readonly kind: 'release-now' }>['missions']
}

type EnteredRepository = Pick<RepositoryProjectedStatus, 'kind' | 'word' | 'reason' | 'since'>

const enteredRepository = ({
  latestRelease,
  changesWaiting,
  firstWaitingAt
}: RepositoryStatusInput): EnteredRepository => {
  const waiting = `${changesWaiting} ${changesWaiting === 1 ? 'change' : 'changes'} waiting`

  if (latestRelease === undefined)
    return {
      kind: 'never-released',
      word: 'Never released',
      ...(changesWaiting === 0 ? undefined : { reason: waiting }),
      since: null
    }

  if (changesWaiting === 0) return { kind: 'up-to-date', word: 'Up to date', since: latestRelease.createdAt }

  return {
    kind: 'changes-waiting',
    word: waiting,
    // A merge the Release left out waits from that Release on.
    since: firstWaitingAt === undefined ? null : latestOf(firstWaitingAt, latestRelease.publishedAt)
  }
}

/** A repository's projected status, by whether it was ever released and whether merged changes wait. */
export const projectRepositoryStatus = (repository: RepositoryStatusInput): RepositoryProjectedStatus => {
  const { repoBindingId, changesWaiting, releasable } = repository
  const entered = enteredRepository(repository)

  return {
    entity: 'repository',
    ...entered,
    role: projectedStatusRoles.repository[entered.kind],
    ...(changesWaiting === 0 || releasable.length === 0
      ? undefined
      : { action: { kind: 'release-now', repoBindingId, missions: releasable } }),
    facts: { changesWaiting }
  }
}
