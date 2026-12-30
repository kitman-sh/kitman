import type { ActorType, PolicyName } from '@kitman/core'
import { sql } from 'drizzle-orm'
import { check, index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { organizations, teams } from './better-auth'
import { runs } from './kitman'

/**
 * A policy a Workspace, a Team or a Run blocks for its own Runs; a repository sets its own in kitman.config.ts. A row
 * without a Team or a Run is the Workspace's.
 */
export const policyBlocks = pgTable(
  'policy_blocks',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    runId: text('run_id').references(() => runs.id, { onDelete: 'cascade' }),
    policy: text('policy').$type<PolicyName>().notNull(),
    blockedByActorType: text('blocked_by_actor_type').$type<ActorType>().notNull(),
    blockedByActorId: text('blocked_by_actor_id').notNull(),
    blockedAt: timestamp('blocked_at').notNull()
  },
  table => [
    check('policy_blocks_policy_check', sql`${table.policy} IN ('webSearch', 'subscriptions')`),
    check('policy_blocks_level_check', sql`${table.teamId} IS NULL OR ${table.runId} IS NULL`),
    uniqueIndex('policy_blocks_workspace_uidx')
      .on(table.workspaceId, table.policy)
      .where(sql`${table.teamId} IS NULL AND ${table.runId} IS NULL`),
    uniqueIndex('policy_blocks_team_uidx').on(table.teamId, table.policy),
    uniqueIndex('policy_blocks_run_uidx').on(table.runId, table.policy),
    index('policy_blocks_workspace_idx').on(table.workspaceId)
  ]
)
