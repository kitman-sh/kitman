import type {
  SimilarActorType,
  SimilarCallSite,
  SimilarImpressionRef,
  SimilarKind,
  SimilarLexicalReason,
  SimilarMode
} from '@kitman/core'
import { sql } from 'drizzle-orm'
import { check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { organizations } from './better-auth'
import { experiments } from './experiment'

/**
 * Recorded impression for a person-facing `similar()` call (KIT-894).
 * An impression without a corresponding click row forms the no-click denominator.
 */
export const similarImpressions = pgTable(
  'similar_impressions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    actorType: text('actor_type').$type<SimilarActorType>().notNull(),
    actorId: text('actor_id').notNull(),
    callSite: text('call_site').$type<SimilarCallSite>().notNull(),
    unitKind: text('unit_kind'),
    unitId: text('unit_id'),
    experimentId: text('experiment_id'),
    arm: text('arm'),
    assignedMode: text('assigned_mode').$type<SimilarMode>(),
    mode: text('mode').$type<SimilarMode>().notNull(),
    lexicalReason: text('lexical_reason').$type<SimilarLexicalReason>(),
    returnedRefsJson: jsonb('returned_refs_json').$type<readonly SimilarImpressionRef[]>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    uniqueIndex('similar_impressions_id_workspace_uidx').on(table.id, table.workspaceId),
    index('similar_impressions_workspace_site_created_idx').on(table.workspaceId, table.callSite, table.createdAt),
    index('similar_impressions_workspace_actor_idx').on(table.workspaceId, table.actorType, table.actorId),
    index('similar_impressions_workspace_unit_idx').on(table.workspaceId, table.unitKind, table.unitId),
    index('similar_impressions_experiment_id_idx')
      .on(table.experimentId)
      .where(sql`${table.experimentId} IS NOT NULL`),
    foreignKey({
      name: 'similar_impressions_experiment_workspace_fkey',
      columns: [table.experimentId, table.workspaceId],
      foreignColumns: [experiments.id, experiments.workspaceId]
    }).onDelete('set null'),
    check('similar_impressions_actor_type_check', sql`${table.actorType} IN ('human', 'delegated_agent', 'agent')`),
    check(
      'similar_impressions_call_site_check',
      sql`${table.callSite} IN ('search', 'related', 'create_dialog', 'task_suggestions', 'classifier', 'dedupe')`
    ),
    check(
      'similar_impressions_assigned_mode_check',
      sql`${table.assignedMode} IS NULL OR ${table.assignedMode} IN ('hybrid', 'lexical_only')`
    ),
    check('similar_impressions_mode_check', sql`${table.mode} IN ('hybrid', 'lexical_only')`),
    check(
      'similar_impressions_lexical_reason_check',
      sql`${table.lexicalReason} IS NULL OR ${table.lexicalReason} IN ('no_embedder', 'no_vectors', 'opted_out', 'no_runner', 'timed_out')`
    ),
    check('similar_impressions_returned_refs_array_check', sql`jsonb_typeof(${table.returnedRefsJson}) = 'array'`),
    check('similar_impressions_unit_pair_check', sql`(${table.unitKind} IS NULL) = (${table.unitId} IS NULL)`)
  ]
)

/**
 * Recorded click on a result returned in a `similar()` impression (KIT-894).
 * Unique on `(impression_id, ref_kind, ref_id)` so repeated clicks on the same ref are stored once.
 */
export const similarClicks = pgTable(
  'similar_clicks',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    impressionId: text('impression_id')
      .notNull()
      .references(() => similarImpressions.id, { onDelete: 'cascade' }),
    actorType: text('actor_type').$type<SimilarActorType>().notNull(),
    actorId: text('actor_id').notNull(),
    refKind: text('ref_kind').$type<SimilarKind>().notNull(),
    refId: text('ref_id').notNull(),
    rank: integer('rank').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    uniqueIndex('similar_clicks_impression_ref_uidx').on(table.impressionId, table.refKind, table.refId),
    index('similar_clicks_workspace_created_idx').on(table.workspaceId, table.createdAt),
    foreignKey({
      name: 'similar_clicks_impression_workspace_fkey',
      columns: [table.impressionId, table.workspaceId],
      foreignColumns: [similarImpressions.id, similarImpressions.workspaceId]
    }).onDelete('cascade'),
    check('similar_clicks_actor_type_check', sql`${table.actorType} IN ('human', 'delegated_agent', 'agent')`),
    check(
      'similar_clicks_ref_kind_check',
      sql`${table.refKind} IN ('task', 'memory', 'decision', 'run_output', 'review_finding', 'kitman_feedback', 'doc')`
    ),
    check('similar_clicks_rank_check', sql`${table.rank} >= 1`)
  ]
)
