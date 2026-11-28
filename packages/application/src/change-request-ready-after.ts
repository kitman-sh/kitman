import type { runs } from '@kitman/db'
import * as Effect from 'effect/Effect'
import { changeRequestsReadyAfterIn } from './change-request-ready'
import { storeEventIn } from './event.service'
import { intakeIn } from './program-events'
import type { Transaction } from './program-journal'

/** Stores and takes in the `change_request.ready` each ChangeRequest a finished Run left ready and unworked. */
export const readyAfterRunIn = (tx: Transaction, run: typeof runs.$inferSelect, at: Date) =>
  Effect.gen(function* () {
    for (const ready of yield* changeRequestsReadyAfterIn(tx, run, at))
      yield* intakeIn(tx, yield* storeEventIn(tx, ready))
  })
