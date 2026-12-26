import type { ActorType } from '@kitman/core'
import { sql } from 'drizzle-orm'
import { index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { organizations, teams } from './better-auth'

/** A Workspace's or Team's push credential for one container registry, sealed as a Secret's value is. */
export const registryConnections = pgTable(
  'registry_connections',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    host: text('host').notNull(),
    pathPrefix: text('path_prefix'),
    username: text('username').notNull(),
    ciphertext: text('ciphertext').notNull(),
    wrappedKey: text('wrapped_key').notNull(),
    keyId: text('key_id').notNull(),
    setByActorType: text('set_by_actor_type').$type<ActorType>().notNull(),
    setByActorId: text('set_by_actor_id').notNull(),
    setAt: timestamp('set_at').notNull()
  },
  table => [
    uniqueIndex('registry_connections_workspace_name_uidx')
      .on(table.workspaceId, table.name)
      .where(sql`${table.teamId} IS NULL`),
    uniqueIndex('registry_connections_team_name_uidx')
      .on(table.teamId, table.name)
      .where(sql`${table.teamId} IS NOT NULL`),
    index('registry_connections_workspace_team_name_idx').on(table.workspaceId, table.teamId, table.name)
  ]
)
