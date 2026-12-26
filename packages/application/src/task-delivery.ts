import { deliveryState } from '@kitman/core'
import type { changeRequests } from '@kitman/db'
import { announceMissionDelivery, announceTaskDelivery } from '@kitman/tasks/infrastructure'
import * as Effect from 'effect/Effect'
import { settleChangeRequestsIn } from './mission-events'
import type { Transaction } from './program-journal'
import { drainMergeIn } from './release-drain'
import { settleChangeRequestTaskReleasesIn } from './task-releases'

type ChangeRequestRow = typeof changeRequests.$inferSelect

/** When a ChangeRequest was last known not to have merged, as of a report that it was `status` at `at`. */
export const mergedAfter = (
  before: Pick<ChangeRequestRow, 'status' | 'mergedAfter'> | undefined,
  status: ChangeRequestRow['status'],
  at: Date
) => {
  const known = before?.mergedAfter ?? null

  if (status === 'merged' || before?.status === 'merged') return known

  return known !== null && known > at ? known : at
}

/** What a Task's delivery shows of a merged ChangeRequest, or reads its Releases by. */
const deliveryFacts = [
  'teamId',
  'repoBindingId',
  'externalId',
  'title',
  'url',
  'targetBranch',
  'mergeRevision'
] as const satisfies readonly (keyof ChangeRequestRow)[]

type Delivered = Pick<
  ChangeRequestRow,
  | 'id'
  | 'workspaceId'
  | 'status'
  | 'sourceBranch'
  | 'mergedAfter'
  | 'providerMetadataJson'
  | (typeof deliveryFacts)[number]
>

/**
 * Announces a ChangeRequest that is merged now or was before, and shows otherwise in its Tasks' deliveries, and has a
 * new merge wait for its Release under `drain`; else, one closed or compared again, which a Project's page may show as
 * delivering its target branch.
 */
export const announceDelivery = (tx: Transaction, before: Delivered | undefined, after: Delivered) => {
  const merged = after.status === 'merged'
  // Only one seen before its merge waits: Kitman may learn of an old merge long after a Release took it.
  const landed = merged && before !== undefined && before.status !== 'merged'

  const changed =
    merged === (before?.status === 'merged')
      ? merged &&
        (deliveryFacts.some(fact => before?.[fact] !== after[fact]) ||
          before?.mergedAfter?.getTime() !== after.mergedAfter?.getTime())
      : true

  if (changed)
    return Effect.andThen(
      Effect.andThen(settleChangeRequestTaskReleasesIn(tx, after.id), landed ? drainMergeIn(tx, after) : Effect.void),
      Effect.andThen(
        announceTaskDelivery(tx, after.workspaceId),
        settleChangeRequestsIn(tx, after.workspaceId, [after.id])
      )
    )

  const restated =
    !merged &&
    before !== undefined &&
    (before.status !== after.status ||
      deliveryState(before.providerMetadataJson) !== deliveryState(after.providerMetadataJson))

  return restated ? announceMissionDelivery(tx, after.workspaceId) : Effect.void
}
