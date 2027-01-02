import type { BudgetMatch, BudgetPeriod, BudgetRevisionAction } from '@kitman/core'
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
  unique
} from 'drizzle-orm/pg-core'
import { organizations, teams } from './better-auth'

/**
 * Spend budget owned by a Workspace or one of its Teams (ADR-0145 / KIT-850).
 * Names are lowercase slugs unique per Owner; Team budgets shadow Workspace budgets of the same name.
 * Deletions keep the row (`deletedAt`) so revisions remain readable.
 */
export const budgets = pgTable(
  'budgets',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    amountUsd: doublePrecision('amount_usd').notNull(),
    period: text('period').$type<BudgetPeriod>().notNull(),
    matchJson: jsonb('match_json').$type<BudgetMatch | null>(),
    revision: integer('revision').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true })
  },
  table => [
    unique('budgets_owner_name_unique').on(table.workspaceId, table.teamId, table.name).nullsNotDistinct(),
    index('budgets_workspace_team_idx').on(table.workspaceId, table.teamId),
    check('budgets_revision_check', sql`${table.revision} >= 1`),
    check(
      'budgets_amount_usd_positive_check',
      sql`${table.amountUsd} > 0 AND ${table.amountUsd} < 'Infinity'::double precision`
    ),
    check('budgets_period_check', sql`${table.period} IN ('day', 'week', 'month')`),
    check('budgets_name_slug_check', sql`${table.name} ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'`),
    check('budgets_match_object_check', sql`${table.matchJson} IS NULL OR jsonb_typeof(${table.matchJson}) = 'object'`),
    foreignKey({
      name: 'budgets_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)

/**
 * Immutable revision log for every create, update, or delete of a Budget.
 * Deleting a Budget writes a `deleted` revision and leaves every prior revision readable.
 */
export const budgetRevisions = pgTable(
  'budget_revisions',
  {
    id: text('id').primaryKey(),
    budgetId: text('budget_id')
      .notNull()
      .references(() => budgets.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    revision: integer('revision').notNull(),
    action: text('action').$type<BudgetRevisionAction>().notNull(),
    amountUsd: doublePrecision('amount_usd').notNull(),
    period: text('period').$type<BudgetPeriod>().notNull(),
    matchJson: jsonb('match_json').$type<BudgetMatch | null>(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    unique('budget_revisions_budget_revision_unique').on(table.budgetId, table.revision),
    index('budget_revisions_owner_name_idx').on(table.workspaceId, table.teamId, table.name, table.revision),
    check('budget_revisions_revision_check', sql`${table.revision} >= 1`),
    check('budget_revisions_action_check', sql`${table.action} IN ('created', 'updated', 'deleted')`),
    check(
      'budget_revisions_amount_usd_positive_check',
      sql`${table.amountUsd} > 0 AND ${table.amountUsd} < 'Infinity'::double precision`
    ),
    check('budget_revisions_period_check', sql`${table.period} IN ('day', 'week', 'month')`),
    check(
      'budget_revisions_match_object_check',
      sql`${table.matchJson} IS NULL OR jsonb_typeof(${table.matchJson}) = 'object'`
    ),
    foreignKey({
      name: 'budget_revisions_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)

export type BudgetRow = typeof budgets.$inferSelect

export type BudgetRevisionRow = typeof budgetRevisions.$inferSelect
