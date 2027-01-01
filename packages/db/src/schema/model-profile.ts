import type { AgentEffort, ModelProfileRevisionAction } from '@kitman/core'
import { sql } from 'drizzle-orm'
import { check, foreignKey, index, integer, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core'
import { organizations, teams } from './better-auth'

/**
 * A named Harness, model and optional effort owned by a Workspace or one of its Teams (ADR-0145).
 * Names are lowercase slugs unique per Owner; deletions keep the row (`deletedAt`) so revisions remain readable.
 */
export const modelProfiles = pgTable(
  'model_profiles',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    harness: text('harness').notNull(),
    model: text('model').notNull(),
    effort: text('effort').$type<AgentEffort>(),
    contextWindow: integer('context_window'),
    revision: integer('revision').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true })
  },
  table => [
    unique('model_profiles_owner_name_unique').on(table.workspaceId, table.teamId, table.name).nullsNotDistinct(),
    index('model_profiles_workspace_team_idx').on(table.workspaceId, table.teamId),
    check('model_profiles_revision_check', sql`${table.revision} >= 1`),
    check('model_profiles_context_window_check', sql`${table.contextWindow} IS NULL OR ${table.contextWindow} >= 1`),
    check('model_profiles_name_slug_check', sql`${table.name} ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'`),
    check(
      'model_profiles_effort_check',
      sql`${table.effort} IS NULL OR ${table.effort} IN ('low', 'medium', 'high', 'xhigh')`
    ),
    foreignKey({
      name: 'model_profiles_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)

/**
 * Immutable revision log for every create, update, delete or restore of a Model Profile.
 * Deleting a Profile writes a `deleted` revision and leaves every prior revision readable.
 */
export const modelProfileRevisions = pgTable(
  'model_profile_revisions',
  {
    id: text('id').primaryKey(),
    profileId: text('profile_id')
      .notNull()
      .references(() => modelProfiles.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    revision: integer('revision').notNull(),
    action: text('action').$type<ModelProfileRevisionAction>().notNull(),
    harness: text('harness').notNull(),
    model: text('model').notNull(),
    effort: text('effort').$type<AgentEffort>(),
    contextWindow: integer('context_window'),
    restoredFromRevision: integer('restored_from_revision'),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    unique('model_profile_revisions_profile_revision_unique').on(table.profileId, table.revision),
    index('model_profile_revisions_owner_name_idx').on(table.workspaceId, table.teamId, table.name, table.revision),
    check('model_profile_revisions_revision_check', sql`${table.revision} >= 1`),
    check(
      'model_profile_revisions_action_check',
      sql`${table.action} IN ('created', 'updated', 'deleted', 'restored')`
    ),
    check(
      'model_profile_revisions_context_window_check',
      sql`${table.contextWindow} IS NULL OR ${table.contextWindow} >= 1`
    ),
    check(
      'model_profile_revisions_effort_check',
      sql`${table.effort} IS NULL OR ${table.effort} IN ('low', 'medium', 'high', 'xhigh')`
    ),
    foreignKey({
      name: 'model_profile_revisions_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)
