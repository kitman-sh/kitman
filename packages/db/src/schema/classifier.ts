import type {
  ClassifierCardinality,
  ClassifierModelCachedStatus,
  ClassifierModelExcerptStatus,
  ClassifierModelMode,
  ClassifierModelUnknownReason,
  ClassifierRevisionAction,
  ClassifierStage,
  ClassifierTag,
  RunClassificationStatus
} from '@kitman/core'
import { sql } from 'drizzle-orm'
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex
} from 'drizzle-orm/pg-core'
import { organizations, teams } from './better-auth'
import { runs, stepAttempts, tasks } from './kitman'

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
    uniqueIndex('classifiers_id_workspace_uidx').on(table.id, table.workspaceId),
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

/**
 * Visibility-partitioned cache of successful Classifier model stage answers (`tags` or `unsure`).
 * Failures and invalid Outputs are NEVER written here.
 * Security: NEVER store `promptText` or diff content.
 */
export const classifierModelCache = pgTable(
  'classifier_model_cache',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    classifierId: text('classifier_id').notNull(),
    classifierRevision: integer('classifier_revision').notNull(),
    visibilityPartition: text('visibility_partition').notNull(),
    inputHash: text('input_hash').notNull(),
    status: text('status').$type<ClassifierModelCachedStatus>().notNull(),
    tagsJson: jsonb('tags_json').$type<readonly string[]>(),
    tentativeTagsJson: jsonb('tentative_tags_json').$type<readonly string[]>(),
    reason: text('reason'),
    model: text('model'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    unique('classifier_model_cache_key_unique').on(
      table.classifierId,
      table.classifierRevision,
      table.visibilityPartition,
      table.inputHash
    ),
    index('classifier_model_cache_workspace_idx').on(table.workspaceId),
    foreignKey({
      name: 'classifier_model_cache_classifier_workspace_fkey',
      columns: [table.classifierId, table.workspaceId],
      foreignColumns: [classifiers.id, classifiers.workspaceId]
    }).onDelete('cascade'),
    check('classifier_model_cache_revision_check', sql`${table.classifierRevision} >= 1`),
    check('classifier_model_cache_status_check', sql`${table.status} IN ('tags', 'unsure')`),
    check(
      'classifier_model_cache_tags_array_check',
      sql`${table.tagsJson} IS NULL OR jsonb_typeof(${table.tagsJson}) = 'array'`
    ),
    check(
      'classifier_model_cache_tentative_tags_array_check',
      sql`${table.tentativeTagsJson} IS NULL OR jsonb_typeof(${table.tentativeTagsJson}) = 'array'`
    )
  ]
)

/**
 * Per-Run model stage classification records keyed by `(run_id, classifier_id, input_hash)`.
 * Security: NEVER store `promptText` or diff content (only in the classification Step's brief).
 */
export const runClassifications = pgTable(
  'run_classifications',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    runId: text('run_id').notNull(),
    classifierId: text('classifier_id').notNull(),
    classifierName: text('classifier_name').notNull(),
    classifierRevision: integer('classifier_revision').notNull(),
    inputHash: text('input_hash').notNull(),
    baseInputHash: text('base_input_hash'),
    headSha: text('head_sha'),
    excerpt: text('excerpt').$type<ClassifierModelExcerptStatus>().notNull(),
    mode: text('mode').$type<ClassifierModelMode>().notNull(),
    stepAttemptId: text('step_attempt_id').references(() => stepAttempts.id, { onDelete: 'set null' }),
    status: text('status').$type<RunClassificationStatus>().notNull(),
    tagsJson: jsonb('tags_json').$type<readonly string[]>(),
    unknownReason: text('unknown_reason').$type<ClassifierModelUnknownReason>(),
    reason: text('reason'),
    tentativeTagsJson: jsonb('tentative_tags_json').$type<readonly string[]>(),
    model: text('model'),
    at: timestamp('at', { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    unique('run_classifications_run_classifier_input_unique').on(table.runId, table.classifierId, table.inputHash),
    index('run_classifications_workspace_idx').on(table.workspaceId),
    index('run_classifications_step_attempt_idx').on(table.stepAttemptId),
    index('run_classifications_run_classifier_rev_idx').on(table.runId, table.classifierId, table.classifierRevision),
    index('run_classifications_run_classifier_rev_head_base_idx').on(
      table.runId,
      table.classifierId,
      table.classifierRevision,
      table.headSha,
      table.baseInputHash
    ),
    foreignKey({
      name: 'run_classifications_run_workspace_fkey',
      columns: [table.runId, table.workspaceId],
      foreignColumns: [runs.id, runs.workspaceId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'run_classifications_classifier_workspace_fkey',
      columns: [table.classifierId, table.workspaceId],
      foreignColumns: [classifiers.id, classifiers.workspaceId]
    }).onDelete('cascade'),
    check('run_classifications_revision_check', sql`${table.classifierRevision} >= 1`),
    check('run_classifications_excerpt_check', sql`${table.excerpt} IN ('included', 'left_out', 'none')`),
    check('run_classifications_mode_check', sql`${table.mode} IN ('live', 'shadow')`),
    check('run_classifications_status_check', sql`${table.status} IN ('pending', 'tags', 'unknown')`),
    check(
      'run_classifications_unknown_reason_check',
      sql`${table.unknownReason} IS NULL OR ${table.unknownReason} IN ('unsure', 'invalid_output', 'step_failed')`
    ),
    check(
      'run_classifications_tags_array_check',
      sql`${table.tagsJson} IS NULL OR jsonb_typeof(${table.tagsJson}) = 'array'`
    ),
    check(
      'run_classifications_tentative_tags_array_check',
      sql`${table.tentativeTagsJson} IS NULL OR jsonb_typeof(${table.tentativeTagsJson}) = 'array'`
    )
  ]
)

/**
 * Append-only history of human Classifier tag corrections for a Task (KIT-830).
 * The latest row per `(task_id, classifier_id)` (highest `revision`) is the current correction;
 * `tags_json = NULL` records a clear while preserving prior history.
 */
export const taskClassifierCorrections = pgTable(
  'task_classifier_corrections',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    taskId: text('task_id').notNull(),
    classifierId: text('classifier_id').notNull(),
    classifierRevision: integer('classifier_revision').notNull(),
    revision: integer('revision').notNull(),
    tagsJson: jsonb('tags_json').$type<readonly string[] | null>(),
    by: text('by').notNull(),
    at: timestamp('at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    unique('task_classifier_corrections_task_classifier_revision_unique').on(
      table.taskId,
      table.classifierId,
      table.revision
    ),
    index('task_classifier_corrections_workspace_idx').on(table.workspaceId),
    index('task_classifier_corrections_task_classifier_idx').on(table.taskId, table.classifierId),
    foreignKey({
      name: 'task_classifier_corrections_task_workspace_fkey',
      columns: [table.taskId, table.workspaceId],
      foreignColumns: [tasks.id, tasks.workspaceId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'task_classifier_corrections_classifier_workspace_fkey',
      columns: [table.classifierId, table.workspaceId],
      foreignColumns: [classifiers.id, classifiers.workspaceId]
    }).onDelete('cascade'),
    check('task_classifier_corrections_classifier_revision_check', sql`${table.classifierRevision} >= 1`),
    check('task_classifier_corrections_revision_check', sql`${table.revision} >= 1`),
    check(
      'task_classifier_corrections_tags_array_check',
      sql`${table.tagsJson} IS NULL OR (jsonb_typeof(${table.tagsJson}) = 'array' AND jsonb_array_length(${table.tagsJson}) >= 1)`
    )
  ]
)
