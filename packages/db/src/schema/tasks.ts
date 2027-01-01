import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex
} from 'drizzle-orm/pg-core'
import { organizations, teams, users } from './better-auth'

/** A Team's task management record; the Team itself, its name and its members are the Better Auth team's. */
export const taskTeams = pgTable(
  'task_teams',
  {
    teamId: text('team_id')
      .primaryKey()
      .references(() => teams.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    description: text('description'),
    defaultStateId: text('default_state_id').notNull(),
    triageEnabled: boolean('triage_enabled').default(true).notNull(),
    triageMemberIds: jsonb('triage_member_ids').$type<readonly string[]>().default([]).notNull(),
    triageIndex: integer('triage_index').default(0).notNull(),
    milestoneMapping: jsonb('milestone_mapping')
      .$type<{ readonly [milestone: string]: string }>()
      .default({})
      .notNull(),
    nextTaskNumber: integer('next_task_number').default(1).notNull(),
    revision: integer('revision').default(1).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [index('task_teams_workspace_idx').on(table.workspaceId)]
)

export type TeamKeyStatus = 'current' | 'previous' | 'reserved'

/** Every key a Team has or had in its Workspace, and the prefixes of migrated keys no Team may take. */
export const teamKeys = pgTable(
  'team_keys',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    teamId: text('team_id').references(() => taskTeams.teamId, { onDelete: 'cascade' }),
    status: text('status').$type<TeamKeyStatus>().notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    primaryKey({ columns: [table.workspaceId, table.key] }),
    index('team_keys_team_idx')
      .on(table.teamId)
      .where(sql`${table.teamId} IS NOT NULL`),
    uniqueIndex('team_keys_team_current_uidx')
      .on(table.teamId)
      .where(sql`${table.status} = 'current'`),
    check('team_keys_status_check', sql`${table.status} IN ('current', 'previous', 'reserved')`),
    check('team_keys_team_check', sql`(${table.status} = 'reserved') = (${table.teamId} IS NULL)`)
  ]
)

export const workflowStates = pgTable(
  'workflow_states',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => taskTeams.teamId, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    category: text('category')
      .$type<'triage' | 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled' | 'duplicate'>()
      .notNull(),
    position: integer('position').notNull(),
    color: text('color').notNull(),
    agentPickup: boolean('agent_pickup').default(false).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [
    index('workflow_states_team_idx').on(table.teamId, table.position),
    uniqueIndex('workflow_states_id_team_uidx').on(table.id, table.teamId),
    check(
      'workflow_states_category_check',
      sql`${table.category} IN ('triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled', 'duplicate')`
    )
  ]
)

/** A named query for one person, one Team or the Workspace; the query is JSON the application validates. */
export const savedViews = pgTable(
  'saved_views',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    scopeKind: text('scope_kind').$type<'personal' | 'team' | 'workspace'>().notNull(),
    scopeUserId: text('scope_user_id').references(() => users.id, { onDelete: 'cascade' }),
    scopeTeamId: text('scope_team_id').references(() => teams.id, { onDelete: 'cascade' }),
    queryJson: jsonb('query_json').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [
    index('saved_views_workspace_idx').on(table.workspaceId),
    check('saved_views_name_check', sql`char_length(${table.name}) BETWEEN 1 AND 80`),
    check(
      'saved_views_scope_check',
      sql`(${table.scopeKind} = 'personal' AND ${table.scopeUserId} IS NOT NULL AND ${table.scopeTeamId} IS NULL)
        OR (${table.scopeKind} = 'team' AND ${table.scopeTeamId} IS NOT NULL AND ${table.scopeUserId} IS NULL)
        OR (${table.scopeKind} = 'workspace' AND ${table.scopeUserId} IS NULL AND ${table.scopeTeamId} IS NULL)`
    )
  ]
)

/** A person's star on a Saved View, which puts it in their Favourites. */
export const savedViewStars = pgTable(
  'saved_view_stars',
  {
    viewId: text('view_id')
      .notNull()
      .references(() => savedViews.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    starredAt: timestamp('starred_at').defaultNow().notNull()
  },
  table => [primaryKey({ columns: [table.viewId, table.userId] }), index('saved_view_stars_user_idx').on(table.userId)]
)

/** A Team's ordered Triage Rules; conditions and actions are validated JSON. */
export const triageRules = pgTable(
  'triage_rules',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id')
      .notNull()
      .references(() => taskTeams.teamId, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    name: text('name').notNull(),
    enabled: boolean('enabled').default(true).notNull(),
    match: text('match').$type<'all' | 'any'>().notNull(),
    conditionsJson: jsonb('conditions_json').notNull(),
    actionsJson: jsonb('actions_json').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [
    index('triage_rules_team_idx').on(table.teamId, table.position),
    // A Task entering Triage reads its Workspace's rules in this order.
    index('triage_rules_workspace_team_position_idx').on(table.workspaceId, table.teamId, table.position, table.id),
    check('triage_rules_name_check', sql`char_length(${table.name}) BETWEEN 1 AND 80`),
    check('triage_rules_match_check', sql`${table.match} IN ('all', 'any')`)
  ]
)
