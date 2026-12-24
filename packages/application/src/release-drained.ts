import { currentDate } from '@kitman/core/time'
import { releaseDrainMerges } from '@kitman/db'
import * as Effect from 'effect/Effect'
import { KitmanDb } from './db'
import { storeEventIn } from './event.service'
import { intakeIn } from './program-events'
import { drainedReleaseIn } from './release-drain'

/**
 * Starts the Release of each repository whose merges waited for its line to drain, and gives how many. One reader
 * decides, after the merges and the Runs that landed them have committed, so none of those transactions can miss
 * another's.
 */
export const releaseDrained = (candidateNow?: Date) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const now = candidateNow ?? (yield* currentDate)
    const waiting = yield* db.selectDistinct({ id: releaseDrainMerges.repoBindingId }).from(releaseDrainMerges)

    const started = yield* Effect.forEach(waiting, repository =>
      db
        .transaction(tx =>
          Effect.gen(function* () {
            const due = yield* drainedReleaseIn(tx, repository.id, now)

            if (due === undefined) return 0

            yield* intakeIn(tx, yield* storeEventIn(tx, due))

            return 1
          })
        )
        .pipe(
          // One repository's failure holds no other's back; its merges still wait, for the next pass.
          Effect.catch(error =>
            Effect.as(
              Effect.logWarning('release_drain_failed', { error_type: error.name, repository: repository.id }),
              0
            )
          )
        )
    )

    return started.reduce((total, count) => total + count, 0)
  })
