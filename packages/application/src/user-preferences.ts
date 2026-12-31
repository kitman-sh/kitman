import { defaultUndoWindowSeconds, type UserPreferences, type UserPreferencesUpdate } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { userAgentPreferences } from '@kitman/db'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDb } from './db'
import type { Transaction } from './program-journal'

/** Reads a person's undo window in seconds inside a transaction; defaults to `defaultUndoWindowSeconds` (5). */
export const readUndoWindowSecondsIn = (
  tx: Pick<Transaction, 'select'> | KitmanDb['Service'],
  userId: string
): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select({ undoWindowSeconds: userAgentPreferences.undoWindowSeconds })
      .from(userAgentPreferences)
      .where(eq(userAgentPreferences.userId, userId))
      .limit(1)

    return row?.undoWindowSeconds ?? defaultUndoWindowSeconds
  })

/** Reads a person's preferences across Workspaces. */
export const getUserPreferences = (db: KitmanDb['Service'], userId: string): Effect.Effect<UserPreferences, Error> =>
  Effect.map(readUndoWindowSecondsIn(db, userId), undoWindow => ({ undoWindow }))

/** Updates a person's preferences across Workspaces, creating their row if absent. */
export const updateUserPreferences = (
  db: KitmanDb['Service'],
  userId: string,
  input: UserPreferencesUpdate
): Effect.Effect<UserPreferences, Error> =>
  Effect.gen(function* () {
    if (input.undoWindow === undefined) return yield* getUserPreferences(db, userId)

    const now = yield* currentDate

    const [row] = yield* db
      .insert(userAgentPreferences)
      .values({
        userId,
        undoWindowSeconds: input.undoWindow,
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoUpdate({
        target: userAgentPreferences.userId,
        set: {
          undoWindowSeconds: input.undoWindow,
          updatedAt: now
        }
      })
      .returning({ undoWindowSeconds: userAgentPreferences.undoWindowSeconds })

    return { undoWindow: row?.undoWindowSeconds ?? input.undoWindow }
  })
