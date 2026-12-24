import { bigint, check, index, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import type { Event, TriggerSource, TriggerSourceKind } from '@kitman/core'
import { teams } from './better-auth'

export const events = pgTable(
  'events',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    sourceKind: text('source_kind').$type<TriggerSourceKind>().notNull(),
    eventType: text('event_type').notNull(),
    sourceJson: jsonb('source_json').$type<Event['source']>().$type<TriggerSource>().notNull(),
    authJson: jsonb('auth_json').$type<Event['auth']>().notNull(),
    subjectJson: jsonb('subject_json').$type<NonNullable<Event['subject']>>(),
    correlationJson: jsonb('correlation_json').$type<Event['correlation']>().notNull(),
    occurredAt: timestamp('occurred_at').notNull(),
    receivedAt: timestamp('received_at').notNull(),
    orderingJson: jsonb('ordering_json').$type<Event['ordering']>().notNull(),
    payloadSchemaJson: jsonb('payload_schema_json').$type<Event['payload']['schema']>().notNull(),
    payloadJson: jsonb('payload_json').$type<Event['payload']['data']>().notNull(),
    payloadDigest: text('payload_digest').notNull(),
    dedupeScope: text('dedupe_scope').notNull(),
    dedupeKeyDigest: text('dedupe_key_digest').notNull(),
    dedupeBasis: text('dedupe_basis').$type<Event['deduplication']['basis']>().notNull(),
    createdAt: timestamp('created_at').notNull(),
    /** Its place among its Workspace's Events, taken in the transaction that records it, so it is in commit order. */
    sequence: bigint('sequence', { mode: 'number' }).notNull()
  },
  table => [
    uniqueIndex('events_dedupe_uidx').on(table.workspaceId, table.dedupeScope, table.dedupeKeyDigest),
    uniqueIndex('events_id_workspace_uidx').on(table.id, table.workspaceId),
    uniqueIndex('events_workspace_sequence_uidx').on(table.workspaceId, table.sequence),
    // The schedule host's overlap check, on each due fire: a binding's Events, to find a Run of it still going.
    index('events_schedule_binding_idx')
      .on(table.workspaceId, sql`(${table.sourceJson}->>'scheduleId')`, sql`(${table.sourceJson}->>'bindingId')`)
      .where(sql`${table.sourceKind} = 'schedule'`),
    // Whether a ChangeRequest is approved and passing at its head, on each of its approval and pipeline Events.
    index('events_change_request_idx').on(
      table.workspaceId,
      sql`(${table.payloadJson}->>'changeRequestId')`,
      table.eventType,
      table.receivedAt
    ),
    // A Mission's activity, newest first: its Events are few among its Workspace's.
    index('events_mission_idx')
      .on(table.workspaceId, sql`(${table.correlationJson}->>'missionId')`, table.sequence)
      .where(sql`(${table.correlationJson}->>'missionId') is not null`),
    // The commits a repository's pipeline passed at lately, which prove a tree to a gate.
    index('events_pipeline_idx')
      .on(table.workspaceId, table.receivedAt)
      .where(sql`${table.eventType} IN ('branch.pipeline', 'change_request.pipeline')`),
    check('events_payload_digest_chk', sql`${table.payloadDigest} ~ '^[a-f0-9]{64}$'`),
    check('events_dedupe_digest_chk', sql`${table.dedupeKeyDigest} ~ '^[a-f0-9]{64}$'`),
    check(
      'events_source_kind_chk',
      sql`${table.sourceKind} IN ('manual','domain','webhook','schedule','message','result','parent','child')`
    )
  ]
)

/** The last Event sequence each Workspace gave out; its row lock orders the Workspace's recordings by commit. */
export const eventSequences = pgTable('event_sequences', {
  workspaceId: text('workspace_id').primaryKey(),
  last: bigint('last', { mode: 'number' }).notNull()
})

export const triggerDispatchTables = { events, eventSequences } as const

export type EventRow = typeof events.$inferSelect
