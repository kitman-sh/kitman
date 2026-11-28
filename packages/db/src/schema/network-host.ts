import type { ActorType } from '@kitman/core'
import { sql } from 'drizzle-orm'
import { check, index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { organizations, teams } from './better-auth'
import { repoBindings } from './kitman'

/** A host a Team's or a RepoBinding's agent Steps and checks may also reach. */
export const networkHosts = pgTable(
  'network_hosts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    repoBindingId: text('repo_binding_id').references(() => repoBindings.id, { onDelete: 'cascade' }),
    host: text('host').notNull(),
    addedByActorType: text('added_by_actor_type').$type<ActorType>().notNull(),
    addedByActorId: text('added_by_actor_id').notNull(),
    addedAt: timestamp('added_at').notNull()
  },
  table => [
    check('network_hosts_one_scope_check', sql`num_nonnulls(${table.teamId}, ${table.repoBindingId}) = 1`),
    uniqueIndex('network_hosts_team_host_uidx')
      .on(table.teamId, table.host)
      .where(sql`${table.teamId} IS NOT NULL`),
    uniqueIndex('network_hosts_repo_binding_host_uidx')
      .on(table.repoBindingId, table.host)
      .where(sql`${table.repoBindingId} IS NOT NULL`),
    index('network_hosts_workspace_idx').on(table.workspaceId, table.host)
  ]
)
