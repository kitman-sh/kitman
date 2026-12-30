import type { PolicyLevel, PolicyName } from '@kitman/core'
import { policyBlocks, repoBindings, runs } from '@kitman/db'
import { and, eq, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import type { Transaction } from './program-journal'

/**
 * Keeps whether the repository blocks subscription logins, as a Runner read it in the Repository Profile at `branch`:
 * for the repository when that is its default target branch, which the Run then goes by, and else for the Run when it
 * works in that repository. Without a `runId`, it keeps it for the repository alone.
 */
export const recordSubscriptionsBlocked = (
  db: KitmanDbValue,
  read: {
    readonly runId?: string | undefined
    readonly repoBindingId: string
    readonly blocked?: boolean | undefined
    readonly branch?: string | undefined
  }
) =>
  Effect.gen(function* () {
    const { blocked, branch } = read

    if (blocked === undefined || branch === undefined) return

    const readAtDefault = yield* db
      .update(repoBindings)
      .set({ subscriptionsBlocked: blocked })
      .where(and(eq(repoBindings.id, read.repoBindingId), eq(repoBindings.defaultTargetBranch, branch)))
      .returning({ id: repoBindings.id })

    if (read.runId === undefined) return
    const ofRun = readAtDefault.length > 0 ? null : blocked

    yield* db
      .update(runs)
      .set({ subscriptionsBlocked: ofRun })
      .where(
        and(
          eq(runs.id, read.runId),
          eq(runs.repoBindingId, read.repoBindingId),
          sql`${runs.subscriptionsBlocked} IS DISTINCT FROM ${ofRun}`
        )
      )
  })

/**
 * Whether Kitman knows `repository` to block subscription logins, as `run` goes by it; without one, or for a Run of
 * another repository, as its default branch has it.
 */
export const knownToBlockSubscriptions = (
  repository: Pick<typeof repoBindings.$inferSelect, 'id' | 'subscriptionsBlocked'>,
  run?: Pick<typeof runs.$inferSelect, 'repoBindingId' | 'subscriptionsBlocked'>
) =>
  (run?.repoBindingId === repository.id ? run.subscriptionsBlocked : null) ?? repository.subscriptionsBlocked ?? false

/** Whether the Run's repository blocks subscription logins, or `repoBindingId` does, where a Step works in another. */
const repositoryBlocksSubscriptions = (runId: AnyColumn | SQL, repoBindingId: AnyColumn | SQL) => sql`EXISTS (
  SELECT 1
  FROM ${runs} AS run
  JOIN ${repoBindings} AS project ON project.id IN (run.repo_binding_id, ${repoBindingId})
  WHERE run.id = ${runId}
    AND CASE WHEN project.id = run.repo_binding_id
      THEN coalesce(run.subscriptions_blocked, project.subscriptions_blocked)
      ELSE project.subscriptions_blocked
    END
)`

/**
 * The highest level that blocks `policy` for the Run, as `highestBlock` orders them: the Workspace, a Team or a Run,
 * of this Run or one above it, or its repository where `repository` says that blocks it. Null when none does.
 */
const blockedBy = (policy: PolicyName, runId: AnyColumn | SQL, repository: SQL) => sql<PolicyLevel | null>`(
  WITH RECURSIVE lineage(id, workspace_id, team_id, above_id) AS (
    SELECT run.id, run.workspace_id, run.team_id, coalesce(run.parent_run_id, run.started_by_run_id)
    FROM ${runs} AS run
    WHERE run.id = ${runId}
    UNION
    SELECT run.id, lineage.workspace_id, run.team_id, coalesce(run.parent_run_id, run.started_by_run_id)
    FROM ${runs} AS run
    JOIN lineage ON lineage.above_id = run.id
  )
  SELECT blocked.level
  FROM (
    SELECT CASE
      WHEN block.run_id IS NOT NULL THEN 'run'
      WHEN block.team_id IS NOT NULL THEN 'team'
      ELSE 'workspace'
    END AS level
    FROM ${policyBlocks} AS block
    WHERE block.policy = ${policy}::text
      AND block.workspace_id = (SELECT lineage.workspace_id FROM lineage LIMIT 1)
      AND (
        (block.team_id IS NULL AND block.run_id IS NULL)
        OR block.team_id IN (SELECT lineage.team_id FROM lineage)
        OR block.run_id IN (SELECT lineage.id FROM lineage)
      )
    UNION ALL
    SELECT 'repository' WHERE ${repository}
  ) AS blocked
  ORDER BY array_position(ARRAY['workspace', 'team', 'repository', 'run'], blocked.level)
  LIMIT 1
)`

/** The level that blocks subscription logins for a Step of the Run in `repoBindingId`, which a claim holds it to. */
export const subscriptionsBlockedBy = (runId: AnyColumn | SQL, repoBindingId: AnyColumn | SQL) =>
  blockedBy('subscriptions', runId, repositoryBlocksSubscriptions(runId, repoBindingId))

/** `subscriptionsBlockedBy`, read for one Step. */
export const readSubscriptionsBlockedBy = (
  db: Pick<Transaction, 'select'>,
  step: { readonly runId: string; readonly repoBindingId: string | null }
) =>
  Effect.map(
    db
      .select({ level: subscriptionsBlockedBy(sql`${step.runId}::text`, sql`${step.repoBindingId}::text`) })
      .from(runs)
      .where(eq(runs.id, step.runId)),
    ([run]) => run?.level ?? null
  )

/** The level that blocks each policy for the Run. Kitman keeps no repository's `webSearch`: its Runner reads that. */
export const readPoliciesBlockedBy = (db: Pick<Transaction, 'select'>, runId: string) => {
  const run = sql`${runId}::text`

  return Effect.map(
    db
      .select({
        webSearch: blockedBy('webSearch', run, sql`false`),
        subscriptions: subscriptionsBlockedBy(run, sql`NULL::text`)
      })
      .from(runs)
      .where(eq(runs.id, runId)),
    ([levels]) => levels ?? { webSearch: null, subscriptions: null }
  )
}
