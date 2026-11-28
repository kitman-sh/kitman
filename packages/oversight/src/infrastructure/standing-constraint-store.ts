import { createId } from '@kitman/core'
import { standingConstraints } from '@kitman/db'
import { and, asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { StandingConstraintStore } from '../application/ports'
import type { Queryable } from './intent-store'

/** Standing constraints in Postgres, beside the repository's approved verifications. */
export const standingConstraintStoreOn = (db: Queryable) =>
  Layer.succeed(StandingConstraintStore)({
    list: repoBindingId =>
      db
        .select()
        .from(standingConstraints)
        .where(eq(standingConstraints.repoBindingId, repoBindingId))
        .orderBy(asc(standingConstraints.createdAt), asc(standingConstraints.id)),
    add: constraint =>
      Effect.flatMap(
        db
          .insert(standingConstraints)
          .values({ id: createId(), ...constraint })
          .onConflictDoNothing({ target: [standingConstraints.repoBindingId, standingConstraints.text] }),
        () =>
          Effect.flatMap(
            db
              .select()
              .from(standingConstraints)
              .where(
                and(
                  eq(standingConstraints.repoBindingId, constraint.repoBindingId),
                  eq(standingConstraints.text, constraint.text)
                )
              )
              .limit(1),
            ([row]) => (row === undefined ? Effect.die('standing constraint vanished') : Effect.succeed(row))
          )
      ),
    remove: (repoBindingId, id) =>
      Effect.map(
        db
          .delete(standingConstraints)
          .where(and(eq(standingConstraints.repoBindingId, repoBindingId), eq(standingConstraints.id, id)))
          .returning({ id: standingConstraints.id }),
        removed => removed.length > 0
      )
  })
