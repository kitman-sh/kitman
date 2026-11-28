import type { ActorType, FollowEventPreset, FollowTarget } from '@kitman/core'
import { sql } from 'drizzle-orm'
import { check, index, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'

export const workFollows = pgTable(
  'work_follows',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    actorType: text('actor_type').$type<ActorType>().notNull(),
    actorId: text('actor_id').notNull(),
    targetKind: text('target_kind').$type<FollowTarget['kind']>().notNull(),
    targetKey: text('target_key').notNull(),
    targetTeamId: text('target_team_id'),
    targetJson: jsonb('target_json').$type<FollowTarget>().notNull(),
    /** `unsubscribed` records that the person left the Task's subscribers. */
    preset: text('preset').$type<FollowEventPreset | 'unsubscribed'>().notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [
    uniqueIndex('work_follows_actor_target_uidx').on(
      table.workspaceId,
      table.actorType,
      table.actorId,
      table.targetKey
    ),
    // A person's Follows oldest first, as the list pages them.
    index('work_follows_workspace_actor_created_idx').on(
      table.workspaceId,
      table.actorType,
      table.actorId,
      table.createdAt,
      table.id
    ),
    index('work_follows_workspace_team_idx').on(table.workspaceId, table.targetTeamId),
    check('work_follows_actor_type_check', sql`${table.actorType} IN ('human', 'delegated_agent', 'agent')`),
    check('work_follows_target_kind_check', sql`${table.targetKind} IN ('task')`),
    check('work_follows_preset_check', sql`${table.preset} IN ('attention', 'all', 'unsubscribed')`)
  ]
)
