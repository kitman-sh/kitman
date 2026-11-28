import { sql } from 'drizzle-orm'
import { bigint, check, index, integer, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'

export type StoragePurpose = 'run_file' | 'task_asset' | 'checkpoint'

const bytes = (name: string) => bigint(name, { mode: 'number' }).default(0).notNull()

/** A Workspace's stored and reserved bytes by purpose; every change takes this row's lock. */
export const workspaceStorage = pgTable(
  'workspace_storage',
  {
    workspaceId: text('workspace_id').primaryKey(),
    runFileUsedBytes: bytes('run_file_used_bytes'),
    runFileReservedBytes: bytes('run_file_reserved_bytes'),
    taskAssetUsedBytes: bytes('task_asset_used_bytes'),
    taskAssetReservedBytes: bytes('task_asset_reserved_bytes'),
    checkpointUsedBytes: bytes('checkpoint_used_bytes'),
    checkpointReservedBytes: bytes('checkpoint_reserved_bytes'),
    /** Run Files expire this many days after their Run settles; null keeps them as long as the Run. */
    runFileRetentionDays: integer('run_file_retention_days'),
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [
    check(
      'workspace_storage_bytes_check',
      sql`LEAST(${table.runFileUsedBytes}, ${table.runFileReservedBytes}, ${table.taskAssetUsedBytes}, ${table.taskAssetReservedBytes}, ${table.checkpointUsedBytes}, ${table.checkpointReservedBytes}) >= 0`
    ),
    check(
      'workspace_storage_run_file_retention_days_check',
      sql`${table.runFileRetentionDays} IS NULL OR ${table.runFileRetentionDays} BETWEEN 1 AND 3650`
    )
  ]
)

/**
 * Objects marked for disposal. The worker deletes each, then frees its bytes and removes the entry. An entry whose key
 * ends in `/` deletes everything under that prefix.
 */
export const storageDisposals = pgTable(
  'storage_disposals',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    objectKey: text('object_key').notNull(),
    bytes: bigint('bytes', { mode: 'number' }).default(0).notNull(),
    purpose: text('purpose').$type<StoragePurpose>(),
    /** An unfinished multipart upload, aborted before the key is deleted. */
    uploadId: text('upload_id'),
    attempts: integer('attempts').default(0).notNull(),
    nextAttemptAt: timestamp('next_attempt_at').defaultNow().notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    uniqueIndex('storage_disposals_object_key_uidx').on(table.objectKey),
    index('storage_disposals_due_idx').on(table.nextAttemptAt, table.id),
    index('storage_disposals_workspace_idx').on(table.workspaceId),
    check('storage_disposals_bytes_check', sql`${table.bytes} >= 0`),
    check(
      'storage_disposals_purpose_check',
      sql`${table.purpose} IS NULL OR ${table.purpose} IN ('run_file', 'task_asset', 'checkpoint')`
    )
  ]
)
