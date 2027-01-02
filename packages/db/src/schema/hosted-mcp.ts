import type { JsonValue } from '@kitman/core/runtime-type'
import { sql } from 'drizzle-orm'
import { check, index, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core'

export type HostedMcpApprovalStatus =
  | 'waiting_for_interaction'
  | 'accepted'
  | 'rejected'
  | 'settled'
  | 'unknown'
  | 'expired'

export type HostedMcpApprovalAction = 'accept' | 'reject' | 'decline' | 'cancel'

export type HostedMcpInteractionJson = { readonly [field: string]: JsonValue }

export const hostedMcpApprovals = pgTable(
  'hosted_mcp_approvals',
  {
    executionId: text('execution_id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    approvalActorKey: text('approval_actor_key').notNull(),
    ownerDigest: text('owner_digest').notNull(),
    status: text('status').$type<HostedMcpApprovalStatus>().notNull(),
    interactionJson: jsonb('interaction_json').$type<HostedMcpInteractionJson>().notNull(),
    safeSearchText: text('safe_search_text').default('').notNull(),
    decisionAction: text('decision_action').$type<HostedMcpApprovalAction>(),
    decidedByActorKey: text('decided_by_actor_key'),
    decidedAt: timestamp('decided_at'),
    createdAt: timestamp('created_at').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    updatedAt: timestamp('updated_at').notNull()
  },
  table => [
    index('hosted_mcp_approvals_workspace_status_idx').on(table.workspaceId, table.status, table.createdAt),
    index('hosted_mcp_approvals_actor_status_idx').on(table.approvalActorKey, table.status, table.createdAt),
    index('hosted_mcp_approvals_expiry_idx').on(table.status, table.expiresAt),
    index('hosted_mcp_approvals_safe_search_trgm_idx').using('gin', table.safeSearchText.asc().op('gin_trgm_ops')),
    check(
      'hosted_mcp_approvals_status_check',
      sql`${table.status} IN ('waiting_for_interaction', 'accepted', 'rejected', 'settled', 'unknown', 'expired')`
    ),
    check(
      'hosted_mcp_approvals_decision_action_check',
      sql`${table.decisionAction} IS NULL OR ${table.decisionAction} IN ('accept', 'reject', 'decline', 'cancel')`
    )
  ]
)
