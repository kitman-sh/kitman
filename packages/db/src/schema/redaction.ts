import { index, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import type { RedactionFinding, RedactionSurfaceKind, RedactionWaiver } from '@kitman/core'

export const redactionFindings = pgTable(
  'redaction_findings',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    surfaceKind: text('surface_kind').$type<RedactionSurfaceKind>().notNull(),
    surfaceId: text('surface_id').notNull(),
    findingJson: jsonb('finding_json').$type<RedactionFinding>().notNull(),
    scannerVersion: text('scanner_version').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('redaction_findings_workspace_created_idx').on(table.workspaceId, table.createdAt, table.id),
    index('redaction_findings_surface_idx').on(table.workspaceId, table.surfaceKind, table.surfaceId)
  ]
)

export const redactionWaivers = pgTable(
  'redaction_waivers',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    findingId: text('finding_id')
      .notNull()
      .references(() => redactionFindings.id, { onDelete: 'restrict' }),
    waiverJson: jsonb('waiver_json').$type<RedactionWaiver>().notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('redaction_waivers_workspace_created_idx').on(table.workspaceId, table.createdAt, table.id),
    index('redaction_waivers_finding_idx').on(table.findingId, table.createdAt, table.id)
  ]
)

export const redactionTables = { redactionFindings, redactionWaivers } as const

export type RedactionFindingRow = typeof redactionFindings.$inferSelect

export type RedactionWaiverRow = typeof redactionWaivers.$inferSelect
