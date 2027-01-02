import type { ActorType } from '@kitman/core'
import { sql } from 'drizzle-orm'
import { check, index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { organizations, teams } from './better-auth'
import { repoBindings, runs } from './kitman'

/** A Workspace's or Team's Secret, encrypted with a data key of its own that a keyring key wraps. */
export const secrets = pgTable(
  'secrets',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** The repository's Deploy Target it is for, whose approved deploys alone get it; null for any other Secret. */
    deployRepoBindingId: text('deploy_repo_binding_id').references(() => repoBindings.id, { onDelete: 'cascade' }),
    deployTarget: text('deploy_target'),
    ciphertext: text('ciphertext').notNull(),
    wrappedKey: text('wrapped_key').notNull(),
    keyId: text('key_id').notNull(),
    /** Where a Step's reference to it may be swapped for its value; empty, no Step may take it. */
    hosts: text('hosts')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    setByActorType: text('set_by_actor_type').$type<ActorType>().notNull(),
    setByActorId: text('set_by_actor_id').notNull(),
    setAt: timestamp('set_at').notNull()
  },
  table => [
    uniqueIndex('secrets_workspace_name_uidx')
      .on(table.workspaceId, table.name)
      .where(sql`${table.teamId} IS NULL AND ${table.deployTarget} IS NULL`),
    uniqueIndex('secrets_team_name_uidx')
      .on(table.teamId, table.name)
      .where(sql`${table.teamId} IS NOT NULL AND ${table.deployTarget} IS NULL`),
    uniqueIndex('secrets_workspace_deploy_name_uidx')
      .on(table.deployRepoBindingId, table.deployTarget, table.name)
      .where(sql`${table.teamId} IS NULL AND ${table.deployTarget} IS NOT NULL`),
    uniqueIndex('secrets_team_deploy_name_uidx')
      .on(table.deployRepoBindingId, table.deployTarget, table.teamId, table.name)
      .where(sql`${table.teamId} IS NOT NULL AND ${table.deployTarget} IS NOT NULL`),
    check('secrets_deploy_target_check', sql`(${table.deployRepoBindingId} IS NULL) = (${table.deployTarget} IS NULL)`),
    // The unique indexes are partial, so none serves a Workspace's whole list (in this order) or its deletion.
    index('secrets_workspace_team_name_idx').on(table.workspaceId, table.teamId, table.name),
    index('secrets_team_idx')
      .on(table.teamId)
      .where(sql`${table.teamId} IS NOT NULL`),
    index('secrets_deploy_repo_binding_idx')
      .on(table.deployRepoBindingId)
      .where(sql`${table.deployRepoBindingId} IS NOT NULL`)
  ]
)

/** A sealed copy of each Secret value delivered to a Run, so the Run's redaction outlives a replacement or deletion. */
export const runSecretDeliveries = pgTable(
  'run_secret_deliveries',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id'),
    name: text('name').notNull(),
    deployRepoBindingId: text('deploy_repo_binding_id'),
    deployTarget: text('deploy_target'),
    ciphertext: text('ciphertext').notNull(),
    wrappedKey: text('wrapped_key').notNull(),
    keyId: text('key_id').notNull()
  },
  table => [
    uniqueIndex('run_secret_deliveries_run_ciphertext_uidx').on(table.runId, table.ciphertext),
    index('run_secret_deliveries_key_idx').on(table.keyId)
  ]
)
