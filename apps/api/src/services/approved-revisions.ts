import {
  type EventServiceValue,
  inheritedApprovalEvent,
  mergeParents,
  type InheritedApproval,
  type RevisionHistory
} from '@kitman/application'
import { currentDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import type { ForgeClient } from '../forge-gateway/client'

/** A repository's commits through a forge client, for walking a head down to an approved revision. */
export const forgeHistory = (client: Effect.Effect<ForgeClient, Error>): RevisionHistory => ({
  branchHead: branch => Effect.flatMap(client, forge => forge.branch(branch)),
  contains: (revision, ancestor) =>
    revision.toLowerCase() === ancestor.toLowerCase()
      ? Effect.succeed(true)
      : Effect.flatMap(client, forge => forge.isAncestor(ancestor, revision)),
  parents: revision => Effect.flatMap(client, forge => forge.commitParents(revision))
})

/** The parents Kitman keeps of a merge revision, or none where the forge does not say within 3 s. */
export const readMergeParents = (client: ForgeClient, revision: string, head: string | undefined) =>
  client.commitParents(revision).pipe(
    Effect.map(parents => mergeParents(parents, head)),
    Effect.timeout('3 seconds'),
    Effect.orElseSucceed(() => undefined)
  )

/** Admits each inherited approval of a head as the `change_request.approval` Event Kitman's approvals send. */
export const announceInherited = (events: EventServiceValue, inherited: readonly InheritedApproval[]) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    yield* Effect.forEach(inherited, approval => events.ingest(inheritedApprovalEvent(approval, now)), {
      discard: true
    })
  })
