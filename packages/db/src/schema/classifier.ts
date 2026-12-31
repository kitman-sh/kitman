import type { ClassifierCardinality, ClassifierRevisionAction, ClassifierStage, ClassifierTag } from '@kitman/core'
import { sql } from 'drizzle-orm'
import { check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core'
import { organizations, teams } from './better-auth'

/**
 * A named Classifier mapping Facts into a closed tag set, owned by a Workspace or one of its Teams (ADR-0145).
 * Names are lowercase slugs unique per Owner; deletions keep the row (`deletedAt`) so revisions remain readable.
 */
export const classifiers = pgTable(
  'classifiers',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull(),
    cardinality: text('cardinality').$type<ClassifierCardinality>().notNull(),
    tagsJson: jsonb('tags_json').$type<readonly ClassifierTag[]>().notNull(),
    stagesJson: jsonb('stages_json').$type<readonly ClassifierStage[]>().notNull(),
    revision: integer('revision').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true })
  },
  table => [
    unique('classifiers_owner_name_unique').on(table.workspaceId, table.teamId, table.name).nullsNotDistinct(),
    index('classifiers_workspace_team_idx').on(table.workspaceId, table.teamId),
    check('classifiers_revision_check', sql`${table.revision} >= 1`),
    check('classifiers_name_slug_check', sql`${table.name} ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'`),
    check('classifiers_cardinality_check', sql`${table.cardinality} IN ('one', 'many')`),
    foreignKey({
      name: 'classifiers_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)

/**
 * Immutable revision log for every create, update, delete or restore of a Classifier.
 * Deleting a Classifier writes a `deleted` revision and leaves every prior revision readable.
 */
export const classifierRevisions = pgTable(
  'classifier_revisions',
  {
    id: text('id').primaryKey(),
    classifierId: text('classifier_id')
      .notNull()
      .references(() => classifiers.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    revision: integer('revision').notNull(),
    action: text('action').$type<ClassifierRevisionAction>().notNull(),
    description: text('description').notNull(),
    cardinality: text('cardinality').$type<ClassifierCardinality>().notNull(),
    tagsJson: jsonb('tags_json').$type<readonly ClassifierTag[]>().notNull(),
    stagesJson: jsonb('stages_json').$type<readonly ClassifierStage[]>().notNull(),
    restoredFromRevision: integer('restored_from_revision'),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    unique('classifier_revisions_classifier_revision_unique').on(table.classifierId, table.revision),
    index('classifier_revisions_owner_name_idx').on(table.workspaceId, table.teamId, table.name, table.revision),
    check('classifier_revisions_revision_check', sql`${table.revision} >= 1`),
    check('classifier_revisions_action_check', sql`${table.action} IN ('created', 'updated', 'deleted', 'restored')`),
    check('classifier_revisions_cardinality_check', sql`${table.cardinality} IN ('one', 'many')`),
    foreignKey({
      name: 'classifier_revisions_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)
