import { sql } from 'drizzle-orm'
import {
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique
} from 'drizzle-orm/pg-core'
import { organizations, teams } from './better-auth'
import { modelProfiles } from './model-profile'

/**
 * Active Workspace or Team USD-per-1M-token price overrides per model or Model Profile (ADR-0145 / KIT-848).
 * Any field may be null (inherits from the next layer) or 0 (e.g. subscriptions).
 */
export const modelPriceOverrides = pgTable(
  'model_price_overrides',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    profileId: text('profile_id').references(() => modelProfiles.id, { onDelete: 'cascade' }),
    harness: text('harness'),
    model: text('model').notNull(),
    inputUsdPerMillion: doublePrecision('input_usd_per_million'),
    outputUsdPerMillion: doublePrecision('output_usd_per_million'),
    cacheUsdPerMillion: doublePrecision('cache_usd_per_million'),
    revision: integer('revision').notNull(),
    currentRevisionId: text('current_revision_id').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    unique('model_price_overrides_scope_key_unique')
      .on(table.workspaceId, table.teamId, table.model, table.harness, table.profileId)
      .nullsNotDistinct(),
    index('model_price_overrides_workspace_model_idx').on(table.workspaceId, table.model),
    index('model_price_overrides_workspace_profile_idx')
      .on(table.workspaceId, table.profileId)
      .where(sql`${table.profileId} IS NOT NULL`),
    check('model_price_overrides_revision_check', sql`${table.revision} >= 1`),
    check('model_price_overrides_model_nonempty_check', sql`length(trim(${table.model})) > 0`),
    check(
      'model_price_overrides_harness_nonempty_check',
      sql`${table.harness} IS NULL OR length(trim(${table.harness})) > 0`
    ),
    check(
      'model_price_overrides_prices_non_negative_check',
      sql`(${table.inputUsdPerMillion} IS NULL OR (${table.inputUsdPerMillion} >= 0 AND ${table.inputUsdPerMillion} < 'Infinity'::double precision)) AND (${table.outputUsdPerMillion} IS NULL OR (${table.outputUsdPerMillion} >= 0 AND ${table.outputUsdPerMillion} < 'Infinity'::double precision)) AND (${table.cacheUsdPerMillion} IS NULL OR (${table.cacheUsdPerMillion} >= 0 AND ${table.cacheUsdPerMillion} < 'Infinity'::double precision))`
    ),
    foreignKey({
      name: 'model_price_overrides_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)

/**
 * Immutable revision log for every create or update of a model price override.
 * Each revision's `id` is recorded on `price.usd` Signals for provenance.
 */
export const modelPriceOverrideRevisions = pgTable(
  'model_price_override_revisions',
  {
    id: text('id').primaryKey(),
    overrideId: text('override_id')
      .notNull()
      .references(() => modelPriceOverrides.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    profileId: text('profile_id').references(() => modelProfiles.id, { onDelete: 'cascade' }),
    harness: text('harness'),
    model: text('model').notNull(),
    inputUsdPerMillion: doublePrecision('input_usd_per_million'),
    outputUsdPerMillion: doublePrecision('output_usd_per_million'),
    cacheUsdPerMillion: doublePrecision('cache_usd_per_million'),
    revision: integer('revision').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    unique('model_price_override_revisions_override_revision_unique').on(table.overrideId, table.revision),
    index('model_price_override_revisions_workspace_model_idx').on(
      table.workspaceId,
      table.model,
      table.teamId,
      table.profileId,
      table.revision
    ),
    check('model_price_override_revisions_revision_check', sql`${table.revision} >= 1`),
    check('model_price_override_revisions_model_nonempty_check', sql`length(trim(${table.model})) > 0`),
    check(
      'model_price_override_revisions_harness_nonempty_check',
      sql`${table.harness} IS NULL OR length(trim(${table.harness})) > 0`
    ),
    check(
      'model_price_override_revisions_prices_non_negative_check',
      sql`(${table.inputUsdPerMillion} IS NULL OR (${table.inputUsdPerMillion} >= 0 AND ${table.inputUsdPerMillion} < 'Infinity'::double precision)) AND (${table.outputUsdPerMillion} IS NULL OR (${table.outputUsdPerMillion} >= 0 AND ${table.outputUsdPerMillion} < 'Infinity'::double precision)) AND (${table.cacheUsdPerMillion} IS NULL OR (${table.cacheUsdPerMillion} >= 0 AND ${table.cacheUsdPerMillion} < 'Infinity'::double precision))`
    ),
    foreignKey({
      name: 'model_price_override_revisions_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)

export type ModelPriceOverrideRow = typeof modelPriceOverrides.$inferSelect

export type ModelPriceOverrideRevisionRow = typeof modelPriceOverrideRevisions.$inferSelect
