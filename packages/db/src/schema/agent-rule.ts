import type { AgentRuleFlag, AgentRuleMatch, AgentRuleRevisionAction, AgentRuleSet } from '@kitman/core'
import { sql } from 'drizzle-orm'
import { check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core'
import { organizations, teams } from './better-auth'

/**
 * Unconditional Agent Rule owned by a Workspace or one of its Teams (ADR-0145).
 * Ordered by `position` per Owner; deletions keep the row (`deletedAt`) so revisions remain readable.
 */
export const agentRules = pgTable(
  'agent_rules',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    matchJson: jsonb('match_json').$type<AgentRuleMatch>().notNull(),
    setJson: jsonb('set_json').$type<AgentRuleSet>().notNull(),
    position: integer('position').notNull(),
    revision: integer('revision').notNull(),
    flagsJson: jsonb('flags_json').$type<readonly AgentRuleFlag[]>().default([]).notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true })
  },
  table => [
    index('agent_rules_workspace_team_position_idx').on(table.workspaceId, table.teamId, table.position),
    check('agent_rules_position_check', sql`${table.position} >= 0`),
    check('agent_rules_revision_check', sql`${table.revision} >= 1`),
    foreignKey({
      name: 'agent_rules_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)

/**
 * Immutable revision log for every create, update, reorder, delete, or restore of an Agent Rule.
 * Deleting a rule writes a `deleted` revision and leaves every prior revision readable.
 */
export const agentRuleRevisions = pgTable(
  'agent_rule_revisions',
  {
    id: text('id').primaryKey(),
    ruleId: text('rule_id')
      .notNull()
      .references(() => agentRules.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    action: text('action').$type<AgentRuleRevisionAction>().notNull(),
    matchJson: jsonb('match_json').$type<AgentRuleMatch>().notNull(),
    setJson: jsonb('set_json').$type<AgentRuleSet>().notNull(),
    position: integer('position').notNull(),
    restoredFromRevision: integer('restored_from_revision'),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    unique('agent_rule_revisions_rule_revision_unique').on(table.ruleId, table.revision),
    index('agent_rule_revisions_owner_rule_idx').on(table.workspaceId, table.teamId, table.ruleId, table.revision),
    check('agent_rule_revisions_revision_check', sql`${table.revision} >= 1`),
    check('agent_rule_revisions_position_check', sql`${table.position} >= 0`),
    check(
      'agent_rule_revisions_action_check',
      sql`${table.action} IN ('created', 'updated', 'reordered', 'deleted', 'restored')`
    ),
    foreignKey({
      name: 'agent_rule_revisions_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)
