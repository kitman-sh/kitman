import { sql } from 'drizzle-orm'
import { organizations } from './schema'

/**
 * Set on a Workspace's `organizations` row by each write that may take work out of a Runner's reach, or changes its
 * reach in a way no row dates: from before then, which Runners were eligible for its Runs is unknown.
 */
export const runnerReachChanged = (at: Date) => ({
  runnerReachChangedAt: sql`greatest(${organizations}.runner_reach_changed_at, ${at.toISOString()}::timestamp)`
})

/** The `organizations` row's Workspace has a personal Runner attached, whose reach follows what its owner may read. */
export const hasAttachedRunner = sql`exists (select 1 from runner_workspace_attachments as attachment where attachment.workspace_id = ${organizations}.id)`
