import type { ActorType } from '@kitman/core'
import { index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { organizations, teams } from './better-auth'

/** A host a Team's agent Steps and checks may also reach; a repository names its own in kitman.config.ts. */
export const networkHosts = pgTable(
  'network_hosts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    host: text('host').notNull(),
    addedByActorType: text('added_by_actor_type').$type<ActorType>().notNull(),
    addedByActorId: text('added_by_actor_id').notNull(),
    addedAt: timestamp('added_at').notNull()
  },
  table => [
    uniqueIndex('network_hosts_team_host_uidx').on(table.teamId, table.host),
    index('network_hosts_workspace_idx').on(table.workspaceId, table.host)
  ]
)
