import { check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import type {
  LoopDataSchemaRef,
  ScheduleDisposition,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
  ScheduleRule,
  ScheduleVersion
} from '@kitman/core'
import { teams } from './better-auth'
import { repoBindings } from './kitman'

export const scheduleVersions = pgTable(
  'schedule_versions',
  {
    id: text('id').primaryKey(),
    scheduleId: text('schedule_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    /** The Loop's id; nullable only for versions created before Loop binding existed. */
    loopId: text('loop_id'),
    /** The repository its Runs work in, for a Loop's Schedule turned on for one Team and repository. */
    repoBindingId: text('repo_binding_id').references(() => repoBindings.id, { onDelete: 'restrict' }),
    version: integer('version').notNull(),
    name: text('name'),
    status: text('status').$type<ScheduleVersion['status']>().notNull(),
    timezone: text('timezone').notNull(),
    ruleJson: jsonb('rule_json').$type<ScheduleRule>().notNull(),
    misfirePolicy: text('misfire_policy').$type<ScheduleMisfirePolicy>().$type<ScheduleMisfirePolicy>().notNull(),
    overlapPolicy: text('overlap_policy').$type<ScheduleOverlapPolicy>().$type<ScheduleOverlapPolicy>().notNull(),
    maxCatchUp: integer('max_catch_up').notNull(),
    misfireGraceSeconds: integer('misfire_grace_seconds').default(0).notNull(),
    inputSchemaJson: jsonb('input_schema_json').$type<LoopDataSchemaRef>(),
    inputJson: jsonb('input_json').$type<Exclude<ScheduleVersion['input'], undefined>>(),
    definitionDigest: text('definition_digest').notNull(),
    createdByActorType: text('created_by_actor_type').notNull(),
    createdByActorId: text('created_by_actor_id').notNull(),
    createdAt: timestamp('created_at').notNull(),
    publishedAt: timestamp('published_at')
  },
  table => [
    index('schedule_versions_workspace_status_idx').on(table.workspaceId, table.status, table.createdAt, table.id),
    index('schedule_versions_loop_status_idx').on(table.loopId, table.status, table.createdAt, table.id),
    uniqueIndex('schedule_versions_schedule_version_uidx').on(table.scheduleId, table.version),
    index('schedule_versions_schedule_digest_idx').on(table.scheduleId, table.definitionDigest),
    uniqueIndex('schedule_versions_id_workspace_uidx').on(table.id, table.workspaceId),
    uniqueIndex('schedule_versions_id_schedule_uidx').on(table.id, table.scheduleId),
    foreignKey({
      name: 'schedule_versions_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('restrict'),
    check('schedule_versions_version_check', sql`${table.version} > 0`),
    check('schedule_versions_max_catch_up_check', sql`${table.maxCatchUp} BETWEEN 0 AND 200`),
    check('schedule_versions_misfire_grace_check', sql`${table.misfireGraceSeconds} BETWEEN 0 AND 604800`),
    check('schedule_versions_digest_check', sql`${table.definitionDigest} ~ '^[a-f0-9]{64}$'`),
    check('schedule_versions_status_check', sql`${table.status} IN ('draft','published','disabled','archived')`),
    check('schedule_versions_misfire_policy_check', sql`${table.misfirePolicy} IN ('skip','fire_once','catch_up')`),
    check('schedule_versions_overlap_policy_check', sql`${table.overlapPolicy} IN ('allow','skip','coalesce')`)
  ]
)

export const scheduleFireLedger = pgTable(
  'schedule_fire_ledger',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    scheduleId: text('schedule_id').notNull(),
    scheduleVersionId: text('schedule_version_id').notNull(),
    bindingId: text('binding_id').notNull(),
    fireKey: text('fire_key').notNull(),
    timezone: text('timezone').notNull(),
    localDate: text('local_date').notNull(),
    localTime: text('local_time').notNull(),
    fold: integer('fold').notNull(),
    scheduledAt: timestamp('scheduled_at'),
    disposition: text('disposition').$type<ScheduleDisposition>().notNull(),
    dispositionReason: text('disposition_reason'),
    occurrenceId: text('occurrence_id'),
    dispatchId: text('dispatch_id'),
    runId: text('run_id'),
    createdAt: timestamp('created_at').notNull()
  },
  table => [
    uniqueIndex('schedule_fire_ledger_fire_key_uidx').on(table.workspaceId, table.fireKey),
    uniqueIndex('schedule_fire_ledger_schedule_binding_local_uidx').on(
      table.scheduleVersionId,
      table.bindingId,
      table.localDate,
      table.localTime,
      table.fold
    ),
    foreignKey({
      name: 'schedule_fire_ledger_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('restrict'),
    foreignKey({
      name: 'schedule_fire_ledger_version_fkey',
      columns: [table.scheduleVersionId, table.scheduleId],
      foreignColumns: [scheduleVersions.id, scheduleVersions.scheduleId]
    }).onDelete('restrict'),
    check('schedule_fire_ledger_fire_key_check', sql`${table.fireKey} ~ '^[a-f0-9]{64}$'`),
    check('schedule_fire_ledger_fold_check', sql`${table.fold} IN (0,1)`),
    check('schedule_fire_ledger_local_date_check', sql`${table.localDate} ~ '^\\d{4}-\\d{2}-\\d{2}$'`),
    check(
      'schedule_fire_ledger_disposition_check',
      sql`${table.disposition} IN ('on_time','catch_up','catch_up_bounded','misfire_skipped','dst_gap_skipped','overlap_skipped','overlap_coalesced')`
    ),
    check(
      'schedule_fire_ledger_scheduled_at_check',
      sql`${table.disposition} = 'dst_gap_skipped' OR ${table.scheduledAt} IS NOT NULL`
    )
  ]
)

export const scheduleCursors = pgTable(
  'schedule_cursors',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    scheduleId: text('schedule_id').notNull(),
    scheduleVersionId: text('schedule_version_id').notNull(),
    bindingId: text('binding_id').notNull(),
    lastEvaluatedAt: timestamp('last_evaluated_at'),
    lastFireKey: text('last_fire_key'),
    resourceVersion: integer('resource_version').default(1).notNull(),
    updatedAt: timestamp('updated_at').notNull()
  },
  table => [
    uniqueIndex('schedule_cursors_schedule_binding_uidx').on(table.scheduleVersionId, table.bindingId),
    uniqueIndex('schedule_cursors_id_workspace_uidx').on(table.id, table.workspaceId),
    foreignKey({
      name: 'schedule_cursors_version_fkey',
      columns: [table.scheduleVersionId, table.scheduleId],
      foreignColumns: [scheduleVersions.id, scheduleVersions.scheduleId]
    }).onDelete('restrict'),
    check('schedule_cursors_resource_version_check', sql`${table.resourceVersion} > 0`),
    check(
      'schedule_cursors_last_fire_key_check',
      sql`${table.lastFireKey} IS NULL OR ${table.lastFireKey} ~ '^[a-f0-9]{64}$'`
    )
  ]
)

export type ScheduleVersionRow = typeof scheduleVersions.$inferSelect

export type ScheduleFireLedgerRow = typeof scheduleFireLedger.$inferSelect

export type ScheduleCursorRow = typeof scheduleCursors.$inferSelect
