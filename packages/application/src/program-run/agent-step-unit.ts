import { runs, workUnits, type ProgramStepLaunch } from '@kitman/db'
import { sql } from 'drizzle-orm'
import type { KitmanDbValue } from '../db'

/** A transaction, or the database inside the caller's ambient one. */
export type Transaction = KitmanDbValue | Parameters<Parameters<KitmanDbValue['transaction']>[0]>[0]

/** When the Run at the top of `runId`'s tree was created, as a value for a new Work Unit. */
export const rootRunCreatedAt = (runId: string) => sql`(
  WITH RECURSIVE tree AS (
    SELECT ${runs.parentRunId} AS parent_id, ${runs.createdAt} AS created_at FROM ${runs} WHERE ${runs.id} = ${runId}
    UNION ALL
    SELECT ${runs.parentRunId}, ${runs.createdAt} FROM ${runs} JOIN tree ON ${runs.id} = tree.parent_id
  )
  SELECT created_at FROM tree WHERE parent_id IS NULL
)`

/** The Work Unit that leases a program's StepAttempt; a retry's `fencingToken` continues from the attempt it retries. */
export const insertAgentStepUnit = (
  tx: Transaction,
  attempt: {
    readonly id: string
    readonly workspaceId: string
    readonly teamId: string | null
    readonly runId: string
    readonly launchJson: Pick<ProgramStepLaunch, 'resourceClass'> | null
    readonly createdAt: Date
  },
  {
    fencingToken = null,
    wakeAt,
    outOfMemoryJson = null
  }: {
    readonly fencingToken?: string | null
    readonly wakeAt?: Date | undefined
    readonly outOfMemoryJson?: (typeof workUnits.$inferSelect)['outOfMemoryJson']
  } = {}
) =>
  tx
    .insert(workUnits)
    .values({
      id: attempt.id,
      workspaceId: attempt.workspaceId,
      teamId: attempt.teamId,
      runId: attempt.runId,
      kind: 'agent_step',
      resourceClass: attempt.launchJson?.resourceClass ?? 'io',
      fencingToken,
      outOfMemoryJson,
      ...(wakeAt === undefined ? undefined : { wakeAt }),
      rootRunCreatedAt: rootRunCreatedAt(attempt.runId),
      createdAt: attempt.createdAt,
      updatedAt: attempt.createdAt
    })
    .returning()
