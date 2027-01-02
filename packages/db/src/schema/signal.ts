import type { SignalAttribution, SignalName, SignalSubjectKind, SignalValueKind } from '@kitman/core'
import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex
} from 'drizzle-orm/pg-core'
import { organizations, teams } from './better-auth'

/**
 * Append-only platform Signal measurements (ADR-0145 / KIT-833).
 *
 * Superseding linear-chain invariant:
 * - `signals_root_key_uidx` enforces at most one initial row (`supersedes IS NULL`)
 *   per `(workspace_id, subject_kind, subject_id, name, key)`, making emission idempotent with `ON CONFLICT DO NOTHING`.
 * - `signals_supersedes_uidx` enforces at most one row referencing any prior row in `supersedes`
 *   (no branching/forking), and the composite `signals_supersedes_fkey` referencing `signals_id_chain_key`
 *   prevents cross-workspace or cross-`(subject_kind, subject_id, name, key)` superseding.
 * - Together every `(workspace_id, subject_kind, subject_id, name, key)` forms a single linear chain
 *   with exactly one active head (the row with no newer row referencing it via `supersedes`).
 * - Queries read ONLY unsuperseded active heads (`NOT EXISTS (SELECT 1 FROM signals s2 WHERE s2.supersedes = signals.id)`).
 */
export const signals = pgTable(
  'signals',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'set null' }),
    subjectKind: text('subject_kind').$type<SignalSubjectKind>().notNull(),
    subjectId: text('subject_id').notNull(),
    name: text('name').$type<SignalName>().notNull(),
    valueKind: text('value_kind').$type<SignalValueKind>().notNull(),
    valueNumber: doublePrecision('value_number'),
    valueBoolean: boolean('value_boolean'),
    valueEnum: text('value_enum'),
    unit: text('unit'),
    at: timestamp('at', { withTimezone: true }).notNull(),
    source: text('source').notNull(),
    key: text('key').notNull(),
    supersedes: text('supersedes'),
    attributionJson: jsonb('attribution_json').$type<SignalAttribution | null>()
  },
  table => [
    unique('signals_id_chain_key').on(
      table.id,
      table.workspaceId,
      table.subjectKind,
      table.subjectId,
      table.name,
      table.key
    ),
    uniqueIndex('signals_root_key_uidx')
      .on(table.workspaceId, table.subjectKind, table.subjectId, table.name, table.key)
      .where(sql`${table.supersedes} IS NULL`),
    uniqueIndex('signals_supersedes_uidx')
      .on(table.supersedes)
      .where(sql`${table.supersedes} IS NOT NULL`),
    index('signals_workspace_name_at_idx').on(table.workspaceId, table.name, table.at, table.id),
    index('signals_workspace_subject_idx').on(table.workspaceId, table.subjectKind, table.subjectId, table.name),
    index('signals_team_name_at_idx')
      .on(table.teamId, table.name, table.at, table.id)
      .where(sql`${table.teamId} IS NOT NULL`),
    foreignKey({
      name: 'signals_supersedes_fkey',
      columns: [table.supersedes, table.workspaceId, table.subjectKind, table.subjectId, table.name, table.key],
      foreignColumns: [table.id, table.workspaceId, table.subjectKind, table.subjectId, table.name, table.key]
    }).onDelete('restrict'),
    check('signals_subject_kind_check', sql`${table.subjectKind} IN ('attempt', 'step', 'run', 'task', 'impression')`),
    check(
      'signals_name_check',
      sql`${table.name} IN ('tokens.input', 'tokens.output', 'tokens.cache', 'price.usd', 'latency.ms', 'served', 'failed.reason', 'holds.hit', 'finding.fate', 'finding.raised', 'attempts.to_serve', 'rounds.to_green', 'ci.result', 'alignment.verdict', 'cr.merged', 'cr.reverted', 'rework', 'classifier.agreement', 'similar.click', 'similar.suggestion_decision')`
    ),
    check('signals_value_kind_check', sql`${table.valueKind} IN ('number', 'boolean', 'enum', 'unknown')`),
    check(
      'signals_value_shape_check',
      sql`(${table.valueKind} = 'number' AND ${table.valueNumber} IS NOT NULL AND ${table.valueBoolean} IS NULL AND ${table.valueEnum} IS NULL) OR (${table.valueKind} = 'boolean' AND ${table.valueBoolean} IS NOT NULL AND ${table.valueNumber} IS NULL AND ${table.valueEnum} IS NULL) OR (${table.valueKind} = 'enum' AND ${table.valueEnum} IS NOT NULL AND ${table.valueNumber} IS NULL AND ${table.valueBoolean} IS NULL) OR (${table.valueKind} = 'unknown' AND ${table.valueNumber} IS NULL AND ${table.valueBoolean} IS NULL AND ${table.valueEnum} IS NULL)`
    ),
    check('signals_supersedes_not_self_check', sql`${table.supersedes} IS NULL OR ${table.supersedes} <> ${table.id}`),
    check('signals_key_nonempty_check', sql`length(trim(${table.key})) > 0`),
    check(
      'signals_attribution_object_check',
      sql`${table.attributionJson} IS NULL OR jsonb_typeof(${table.attributionJson}) = 'object'`
    )
  ]
)

export type SignalRow = typeof signals.$inferSelect
