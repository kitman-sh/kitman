import type { RunStart } from '@kitman/core'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { TaskDeliveryStatus as DeliveryStatus } from '@kitman/tasks/domain'

export type TaskDelivery = NonNullable<TeamTask['delivery']>

export type ChangeDelivery = TaskDelivery['changeRequests'][number]

export type TaskDeliveryStatus = TaskDelivery['status']

export const deliveryStatusLabels: Record<TaskDeliveryStatus, string> = {
  unreleased: 'Merged, not released',
  unknown: 'Merged, release not known',
  released: 'Released',
  reverted: 'Reverted'
}

/** Task statuses as Task lists group by them. */
export const deliveryStatuses: readonly TaskDeliveryStatus[] = DeliveryStatus.literals

export const deliveryIcon = (reverted: boolean) => (reverted ? 'i-lucide-undo-2' : 'i-lucide-git-merge')

const endings: Record<ChangeDelivery['status'], string> = {
  merged: 'not released',
  prerelease: 'not released',
  unknown: 'release not known',
  released: 'released in',
  reverted: 'taken out by a revert'
}

/** The prereleases that contain a change still in; a reverted one is in none any more. */
export const prereleasesOf = (change: ChangeDelivery) => (change.status === 'reverted' ? [] : change.prereleases)

const mergedTo = (change: ChangeDelivery) => `merged to ${change.branch}`

const inPrereleases = (change: ChangeDelivery) => {
  const versions = prereleasesOf(change).map(prerelease => prerelease.version)

  return versions.length === 0 ? [] : [`in prerelease${versions.length === 1 ? '' : 's'} ${versions.join(', ')}`]
}

export const runsOn = (change: ChangeDelivery) => (change.status === 'reverted' ? 'still runs on' : 'runs on')

const onTargets = (change: ChangeDelivery) =>
  change.deployTargets.length === 0
    ? []
    : [`${runsOn(change)} ${change.deployTargets.map(({ target }) => target).join(', ')}`]

/** Where one merged change is, in words its prereleases, a released one's version and its Deploy Targets are shown beside. */
export const changeDeliveryLead = (change: ChangeDelivery) => `${mergedTo(change)}, ${endings[change.status]}`

/** Where one merged change is, in full. */
export const changeDeliveryWords = (change: ChangeDelivery) => {
  const version = change.status === 'released' ? change.release?.version : undefined

  return [
    mergedTo(change),
    ...inPrereleases(change),
    version === undefined ? endings[change.status] : `${endings[change.status]} ${version}`,
    ...onTargets(change)
  ].join(', ')
}

/** A chip for each change, naming which one it is when the Task has several. */
export const deliveryChips = (delivery: TaskDelivery) =>
  delivery.changeRequests.map(change => ({
    id: change.changeRequestId,
    status: change.status,
    words:
      delivery.changeRequests.length === 1
        ? changeDeliveryWords(change)
        : `${change.repository}#${change.number} ${changeDeliveryWords(change)}`
  }))

/** The Loop that takes a merged change back out of its branch. */
export const revertLoop = 'revert'

/**
 * A change still in its branch can be reverted from a Task of its own Team, whose Runs may read it; one a revert took
 * out cannot.
 */
export const revertable = (change: ChangeDelivery, teamId: string) =>
  change.status !== 'reverted' && change.teamId === teamId

/** The Run that reverts a Task's merged change: in the Task's Team and the change's repository, for no Task. */
export const revertLaunch = (
  workspaceId: string,
  task: Pick<TeamTask, 'team'>,
  change: ChangeDelivery,
  reason = ''
): RunStart => ({
  workspaceId,
  loop: revertLoop,
  teamId: task.team.id,
  input: { changeRequestId: change.changeRequestId, ...(reason.trim() === '' ? undefined : { reason: reason.trim() }) },
  context: { repoBindingId: change.repoBindingId }
})
