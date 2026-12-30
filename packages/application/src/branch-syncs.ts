import { Notifications } from '@kitman/tasks/application'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { syncDueBranches } from './branch-sync'
import { KitmanDb } from './db'
import { ForgeWrites } from './host-effect'

/** Keeps each active Mission's, Milestone's and epic's own branch up to date with the branch it is made from. */
export class BranchSyncs extends Context.Service<
  BranchSyncs,
  {
    /** Looks at the branches not looked at in the last hour, and starts a sync of each that is behind. */
    readonly syncDue: Effect.Effect<void, Error>
  }
>()('BranchSyncs') {}

export const BranchSyncsLive = Layer.effect(
  BranchSyncs,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const notifications = yield* Notifications
    const forges = yield* ForgeWrites

    return BranchSyncs.of({
      syncDue: syncDueBranches(forges).pipe(
        Effect.provideService(KitmanDb, db),
        Effect.provideService(Notifications, notifications)
      )
    })
  })
)
