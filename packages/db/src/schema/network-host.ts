import type { ActorType, NetworkHostEffect } from '@kitman/core'
import { sql } from 'drizzle-orm'
import { check, index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { organizations, teams } from './better-auth'
import { runs } from './kitman'

/**
 * A host the agent Steps and checks of a Workspace, a Team or a Run may also reach, or one a Workspace or Team blocks; a
 * repository names its own in kitman.config.ts. A row without a Team or a Run is the Workspace's. One level may both
 * allow and block a host: the block wins, and lifting it leaves what was allowed. A Run's row outlives its settling, for
 * its page and for a resume.
 */
export const networkHosts = pgTable(
  'network_hosts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    runId: text('run_id').references(() => runs.id, { onDelete: 'cascade' }),
    host: text('host').notNull(),
    effect: text('effect').$type<NetworkHostEffect>().notNull().default('allow'),
    addedByActorType: text('added_by_actor_type').$type<ActorType>().notNull(),
    addedByActorId: text('added_by_actor_id').notNull(),
    addedAt: timestamp('added_at').notNull()
  },
  table => [
    check('network_hosts_effect_check', sql`${table.effect} IN ('allow', 'block')`),
    check('network_hosts_one_level_check', sql`num_nonnulls(${table.teamId}, ${table.runId}) <= 1`),
    check('network_hosts_run_allows_check', sql`${table.runId} IS NULL OR ${table.effect} = 'allow'`),
    uniqueIndex('network_hosts_workspace_host_uidx')
      .on(table.workspaceId, table.host, table.effect)
      .where(sql`${table.teamId} IS NULL AND ${table.runId} IS NULL`),
    uniqueIndex('network_hosts_team_host_uidx').on(table.teamId, table.host, table.effect),
    uniqueIndex('network_hosts_run_host_uidx').on(table.runId, table.host),
    index('network_hosts_workspace_idx').on(table.workspaceId, table.host)
  ]
)
