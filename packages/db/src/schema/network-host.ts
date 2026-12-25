import type { ActorType, NetworkHostEffect } from '@kitman/core'
import { sql } from 'drizzle-orm'
import { check, index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { organizations, teams } from './better-auth'

/**
 * A host the agent Steps and checks of a Workspace or a Team may also reach, or one it blocks; a repository names its own
 * in kitman.config.ts. A row without a Team is the Workspace's. One level may both allow and block a host: the block
 * wins, and lifting it leaves what was allowed.
 */
export const networkHosts = pgTable(
  'network_hosts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    host: text('host').notNull(),
    effect: text('effect').$type<NetworkHostEffect>().notNull().default('allow'),
    addedByActorType: text('added_by_actor_type').$type<ActorType>().notNull(),
    addedByActorId: text('added_by_actor_id').notNull(),
    addedAt: timestamp('added_at').notNull()
  },
  table => [
    check('network_hosts_effect_check', sql`${table.effect} IN ('allow', 'block')`),
    uniqueIndex('network_hosts_workspace_host_uidx')
      .on(table.workspaceId, table.host, table.effect)
      .where(sql`${table.teamId} IS NULL`),
    uniqueIndex('network_hosts_team_host_uidx').on(table.teamId, table.host, table.effect),
    index('network_hosts_workspace_idx').on(table.workspaceId, table.host)
  ]
)
