import { organizations } from '@kitman/db'
import { runnerReachChanged } from '@kitman/db/runner-reach'
import { inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'

/** Records that a Runner may have lost reach to work of these Workspaces, as `runDisplaySince` reads it. */
export const recordRunnerReachChange = (
  tx: Pick<Transaction, 'select' | 'update'>,
  workspaceIds: readonly string[],
  now: Date
) =>
  Effect.gen(function* () {
    if (workspaceIds.length === 0) return

    // In one order, so two of these never wait on each other.
    yield* tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(inArray(organizations.id, [...workspaceIds]))
      .orderBy(organizations.id)
      .for('no key update')
    yield* tx
      .update(organizations)
      .set(runnerReachChanged(now))
      .where(inArray(organizations.id, [...workspaceIds]))
  })
