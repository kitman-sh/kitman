import { hasCheckpointRef } from '@kitman/application'
import { repoBindings, repoTokens } from '@kitman/db'
import { and, eq, notExists, or } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { DbValue } from '../infra/db'

/**
 * Holds for a `repo_bindings` row whose git transfers Kitman may still allow: an active one, or a removed one while
 * a checkpoint has its ref there, which a Runner deletes later.
 */
export const mayTransfer = (db: Pick<DbValue, 'select'>) =>
  or(eq(repoBindings.status, 'active'), hasCheckpointRef(db, repoBindings.id))

/** Deletes the tokens entered for repositories without transfers left; only those of `repoBindingId` when given. */
export const forgetUnusedRepoTokens = (db: Pick<DbValue, 'select' | 'delete'>, repoBindingId?: string) =>
  Effect.asVoid(
    db.delete(repoTokens).where(
      and(
        repoBindingId === undefined ? undefined : eq(repoTokens.repoBindingId, repoBindingId),
        notExists(
          db
            .select({ id: repoBindings.id })
            .from(repoBindings)
            .where(and(eq(repoBindings.id, repoTokens.repoBindingId), mayTransfer(db)))
        )
      )
    )
  )
