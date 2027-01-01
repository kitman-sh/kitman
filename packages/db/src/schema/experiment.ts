import type {
  ExperimentArm,
  ExperimentDesign,
  ExperimentMatch,
  ExperimentMeasure,
  ExperimentPinnedProfile,
  ExperimentRevisionAction,
  ExperimentStatus,
  ExperimentStop,
  ExperimentUnit
} from '@kitman/core'
import { sql } from 'drizzle-orm'
import {
  check,
  doublePrecision,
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

/**
 * Experiment owned by a Workspace or one of its Teams (ADR-0145).
 * Drafts can be edited and soft-deleted while keeping revision history; starting pins arm Profile
 * revisions and locks overlapping starts within the same Owner.
 */
export const experiments = pgTable(
  'experiments',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    matchJson: jsonb('match_json').$type<ExperimentMatch>().notNull(),
    armsJson: jsonb('arms_json').$type<readonly ExperimentArm[]>().notNull(),
    baseline: text('baseline').notNull(),
    design: text('design').$type<ExperimentDesign>().notNull(),
    unit: text('unit').$type<ExperimentUnit>().notNull(),
    measureJson: jsonb('measure_json').$type<ExperimentMeasure>().notNull(),
    errorRate: doublePrecision('error_rate').notNull(),
    stop: text('stop').$type<ExperimentStop>().default('auto').notNull(),
    status: text('status').$type<ExperimentStatus>().default('draft').notNull(),
    revision: integer('revision').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    stoppedAt: timestamp('stopped_at', { withTimezone: true }),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true })
  },
  table => [
    uniqueIndex('experiments_id_workspace_uidx').on(table.id, table.workspaceId),
    index('experiments_workspace_team_status_idx').on(table.workspaceId, table.teamId, table.status),
    check('experiments_revision_check', sql`${table.revision} >= 1`),
    check('experiments_error_rate_check', sql`${table.errorRate} > 0 AND ${table.errorRate} < 1`),
    check(
      'experiments_design_check',
      sql`${table.design} IN ('replay', 'paired', 'shadow', 'split', 'canary', 'bandit')`
    ),
    check('experiments_unit_check', sql`${table.unit} IN ('step', 'run', 'task')`),
    check('experiments_status_check', sql`${table.status} IN ('draft', 'running', 'stopped', 'concluded')`),
    check('experiments_stop_check', sql`${table.stop} = 'auto'`),
    check(
      'experiments_arms_array_check',
      sql`jsonb_typeof(${table.armsJson}) = 'array' AND jsonb_array_length(${table.armsJson}) >= 2`
    ),
    foreignKey({
      name: 'experiments_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)

/**
 * Immutable revision log for every lifecycle change of an Experiment.
 * Deleting a draft writes a `deleted` revision and leaves every prior revision readable.
 */
export const experimentRevisions = pgTable(
  'experiment_revisions',
  {
    id: text('id').primaryKey(),
    experimentId: text('experiment_id')
      .notNull()
      .references(() => experiments.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    action: text('action').$type<ExperimentRevisionAction>().notNull(),
    name: text('name').notNull(),
    matchJson: jsonb('match_json').$type<ExperimentMatch>().notNull(),
    armsJson: jsonb('arms_json').$type<readonly ExperimentArm[]>().notNull(),
    baseline: text('baseline').notNull(),
    design: text('design').$type<ExperimentDesign>().notNull(),
    unit: text('unit').$type<ExperimentUnit>().notNull(),
    measureJson: jsonb('measure_json').$type<ExperimentMeasure>().notNull(),
    errorRate: doublePrecision('error_rate').notNull(),
    stop: text('stop').$type<ExperimentStop>().notNull(),
    status: text('status').$type<ExperimentStatus>().notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    unique('experiment_revisions_experiment_revision_unique').on(table.experimentId, table.revision),
    index('experiment_revisions_owner_experiment_idx').on(
      table.workspaceId,
      table.teamId,
      table.experimentId,
      table.revision
    ),
    check('experiment_revisions_revision_check', sql`${table.revision} >= 1`),
    check('experiment_revisions_error_rate_check', sql`${table.errorRate} > 0 AND ${table.errorRate} < 1`),
    check(
      'experiment_revisions_action_check',
      sql`${table.action} IN ('created', 'updated', 'started', 'stopped', 'concluded', 'deleted')`
    ),
    check(
      'experiment_revisions_design_check',
      sql`${table.design} IN ('replay', 'paired', 'shadow', 'split', 'canary', 'bandit')`
    ),
    check('experiment_revisions_unit_check', sql`${table.unit} IN ('step', 'run', 'task')`),
    check('experiment_revisions_status_check', sql`${table.status} IN ('draft', 'running', 'stopped', 'concluded')`),
    check('experiment_revisions_stop_check', sql`${table.stop} = 'auto'`),
    check(
      'experiment_revisions_arms_array_check',
      sql`jsonb_typeof(${table.armsJson}) = 'array' AND jsonb_array_length(${table.armsJson}) >= 2`
    ),
    foreignKey({
      name: 'experiment_revisions_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)

/**
 * Sticky per-unit arm assignment written on first assignment with the arm's pinned Profile revisions.
 */
export const experimentAssignments = pgTable(
  'experiment_assignments',
  {
    id: text('id').primaryKey(),
    experimentId: text('experiment_id').notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    unit: text('unit').$type<ExperimentUnit>().notNull(),
    unitKey: text('unit_key').notNull(),
    arm: text('arm').notNull(),
    pinnedProfilesJson: jsonb('pinned_profiles_json').$type<readonly ExperimentPinnedProfile[]>().default([]).notNull(),
    assignedAt: timestamp('assigned_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    unique('experiment_assignments_experiment_unit_key_unique').on(table.experimentId, table.unitKey),
    index('experiment_assignments_workspace_idx').on(table.workspaceId),
    foreignKey({
      name: 'experiment_assignments_experiment_workspace_fkey',
      columns: [table.experimentId, table.workspaceId],
      foreignColumns: [experiments.id, experiments.workspaceId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'experiment_assignments_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade'),
    check('experiment_assignments_unit_check', sql`${table.unit} IN ('step', 'run', 'task')`),
    check(
      'experiment_assignments_pinned_profiles_array_check',
      sql`jsonb_typeof(${table.pinnedProfilesJson}) = 'array'`
    )
  ]
)
