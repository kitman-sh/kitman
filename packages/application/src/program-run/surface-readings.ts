import type { SurfaceRef } from '@kitman/core'
import { runs, runVerifications } from '@kitman/db'
import { and, desc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from '../program-journal'

/** The Surface as a Runner read it at the reference's `baseCommit` for the Run or one above it. */
export const readDefinitionIn = (
  tx: Pick<Transaction, 'select'>,
  runId: string,
  ref: Pick<SurfaceRef, 'name' | 'repoBindingId' | 'baseCommit'>
) =>
  Effect.gen(function* () {
    const [reading] = yield* tx
      .select({ read: runVerifications.surfacesReadJson })
      .from(runVerifications)
      .where(
        and(
          sql`${runVerifications.runId} IN (
            WITH RECURSIVE above(id, parent_run_id) AS (
              SELECT id, parent_run_id FROM ${runs} WHERE id = ${runId}
              UNION
              SELECT parent.id, parent.parent_run_id FROM ${runs} AS parent JOIN above ON parent.id = above.parent_run_id
            )
            SELECT id FROM above
          )`,
          eq(runVerifications.repoBindingId, ref.repoBindingId),
          eq(runVerifications.status, 'completed'),
          sql`${runVerifications.surfacesReadJson} ->> 'baseCommit' = ${ref.baseCommit}`
        )
      )
      .orderBy(desc(runVerifications.completedAt), desc(runVerifications.id))
      .limit(1)

    return reading?.read?.surfaces.find(({ definition }) => definition.name === ref.name)?.definition
  })
