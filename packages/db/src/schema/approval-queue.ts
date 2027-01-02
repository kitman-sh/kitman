import type { ApprovalQueueItem, ApprovalQueueSourceCompleteness } from '@kitman/core'
import { sql } from 'drizzle-orm'
import { check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core'

export const approvalQueueSnapshots = pgTable(
  'approval_queue_snapshots',
  {
    id: text('id').primaryKey(),
    fingerprint: text('fingerprint').notNull(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id'),
    actorDigest: text('actor_digest').notNull(),
    completenessJson: jsonb('completeness_json').$type<readonly ApprovalQueueSourceCompleteness[]>().notNull(),
    actionableCount: integer('actionable_count').notNull(),
    actionableConfidence: text('actionable_confidence').$type<'exact' | 'lower_bound'>().notNull(),
    createdAt: timestamp('created_at').notNull(),
    expiresAt: timestamp('expires_at').notNull()
  },
  table => [
    index('approval_queue_snapshots_scope_created_idx').on(
      table.workspaceId,
      table.teamId,
      table.actorDigest,
      table.createdAt
    ),
    index('approval_queue_snapshots_expiry_idx').on(table.expiresAt),
    check('approval_queue_snapshots_actionable_count_check', sql`${table.actionableCount} >= 0`),
    check('approval_queue_snapshots_confidence_check', sql`${table.actionableConfidence} IN ('exact', 'lower_bound')`)
  ]
)

export const approvalQueueSnapshotItems = pgTable(
  'approval_queue_snapshot_items',
  {
    snapshotId: text('snapshot_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    itemJson: jsonb('item_json').$type<ApprovalQueueItem>().notNull()
  },
  table => [
    primaryKey({ name: 'approval_queue_snapshot_items_pkey', columns: [table.snapshotId, table.ordinal] }),
    foreignKey({
      name: 'approval_queue_snapshot_items_snapshot_id_fkey',
      columns: [table.snapshotId],
      foreignColumns: [approvalQueueSnapshots.id]
    }).onDelete('cascade'),
    check('approval_queue_snapshot_items_ordinal_check', sql`${table.ordinal} >= 0`)
  ]
)
