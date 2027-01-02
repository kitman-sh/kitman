import type {
  ExperimentArm,
  ExperimentConcludedReason,
  ExperimentDesign,
  ExperimentGuardrail,
  ExperimentMatch,
  ExperimentMeasure,
  ExperimentPairElementStatus,
  ExperimentPairSkipReason,
  ExperimentPinnedProfile,
  ExperimentRevisionAction,
  ExperimentShares,
  ExperimentSideAttemptCheckout,
  ExperimentSideAttemptStatus,
  ExperimentStatus,
  ExperimentStop,
  ExperimentUnit,
  ExperimentVeto,
  ReplaySample,
  ReplaySkipReason,
  ReviewPairedReferenceEntry,
  ReviewUnmatchedSideFinding
} from '@kitman/core'
import type { JsonValue } from '@kitman/core/runtime-type'
import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  type AnyPgColumn
} from 'drizzle-orm/pg-core'
import { organizations, teams } from './better-auth'
import { runs, stepAttempts } from './kitman'

/**
 * Experiment owned by a Workspace or one of its Teams (ADR-0145).
 * Drafts can be edited and soft-deleted while keeping revision history; starting pins arm Profile
 * revisions and locks overlapping starts within the same Owner.
 */
export const experiments = pgTable(
  'experiments',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    matchJson: jsonb('match_json').$type<ExperimentMatch>().notNull(),
    armsJson: jsonb('arms_json').$type<readonly ExperimentArm[]>().notNull(),
    baseline: text('baseline').notNull(),
    design: text('design').$type<ExperimentDesign>().notNull(),
    sharesJson: jsonb('shares_json').$type<ExperimentShares>(),
    stepsJson: jsonb('steps_json').$type<readonly number[]>(),
    currentStepIndex: integer('current_step_index'),
    guardrailsJson: jsonb('guardrails_json').$type<readonly ExperimentGuardrail[]>(),
    vetoJson: jsonb('veto_json').$type<ExperimentVeto>(),
    sampleJson: jsonb('sample_json').$type<ReplaySample>(),
    unit: text('unit').$type<ExperimentUnit>().notNull(),
    measureJson: jsonb('measure_json').$type<ExperimentMeasure>().notNull(),
    errorRate: doublePrecision('error_rate').notNull(),
    stop: text('stop').$type<ExperimentStop>().default('auto').notNull(),
    status: text('status').$type<ExperimentStatus>().default('draft').notNull(),
    revision: integer('revision').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    stoppedAt: timestamp('stopped_at', { withTimezone: true }),
    aaFloor: doublePrecision('aa_floor'),
    aaExperimentId: text('aa_experiment_id'),
    aaErrorRate: doublePrecision('aa_error_rate'),
    concludedReason: text('concluded_reason').$type<ExperimentConcludedReason>(),
    sampleDrawnAt: timestamp('sample_drawn_at', { withTimezone: true }),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true })
  },
  table => [
    uniqueIndex('experiments_id_workspace_uidx').on(table.id, table.workspaceId),
    index('experiments_workspace_team_status_idx').on(table.workspaceId, table.teamId, table.status),
    check('experiments_revision_check', sql`${table.revision} >= 1`),
    check('experiments_error_rate_check', sql`${table.errorRate} > 0 AND ${table.errorRate} < 1`),
    check(
      'experiments_aa_floor_check',
      sql`${table.aaFloor} IS NULL OR (${table.aaFloor} >= 0 AND ${table.aaFloor} <= 1)`
    ),
    check(
      'experiments_aa_error_rate_check',
      sql`${table.aaErrorRate} IS NULL OR (${table.aaErrorRate} > 0 AND ${table.aaErrorRate} < 1)`
    ),
    check(
      'experiments_concluded_reason_check',
      sql`${table.concludedReason} IS NULL OR ${table.concludedReason} IN ('all_decided', 'sample_exhausted')`
    ),
    check(
      'experiments_design_check',
      sql`${table.design} IN ('replay', 'paired', 'shadow', 'split', 'canary', 'bandit')`
    ),
    check('experiments_unit_check', sql`${table.unit} IN ('step', 'run', 'task', 'person')`),
    check('experiments_status_check', sql`${table.status} IN ('draft', 'running', 'stopped', 'concluded')`),
    check('experiments_stop_check', sql`${table.stop} = 'auto'`),
    check(
      'experiments_arms_array_check',
      sql`jsonb_typeof(${table.armsJson}) = 'array' AND jsonb_array_length(${table.armsJson}) >= 2`
    ),
    check(
      'experiments_current_step_index_check',
      sql`${table.currentStepIndex} IS NULL OR ${table.currentStepIndex} >= 0`
    ),
    check(
      'experiments_guardrails_array_check',
      sql`${table.guardrailsJson} IS NULL OR (jsonb_typeof(${table.guardrailsJson}) = 'array' AND jsonb_array_length(${table.guardrailsJson}) >= 1)`
    ),
    check(
      'experiments_steps_array_check',
      sql`${table.stepsJson} IS NULL OR (jsonb_typeof(${table.stepsJson}) = 'array' AND jsonb_array_length(${table.stepsJson}) >= 1)`
    ),
    foreignKey({
      name: 'experiments_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)

/**
 * Immutable revision log for every lifecycle change of an Experiment.
 * Deleting a draft writes a `deleted` revision and leaves every prior revision readable.
 */
export const experimentRevisions = pgTable(
  'experiment_revisions',
  {
    id: text('id').primaryKey(),
    experimentId: text('experiment_id')
      .notNull()
      .references(() => experiments.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    action: text('action').$type<ExperimentRevisionAction>().notNull(),
    name: text('name').notNull(),
    matchJson: jsonb('match_json').$type<ExperimentMatch>().notNull(),
    armsJson: jsonb('arms_json').$type<readonly ExperimentArm[]>().notNull(),
    baseline: text('baseline').notNull(),
    design: text('design').$type<ExperimentDesign>().notNull(),
    sharesJson: jsonb('shares_json').$type<ExperimentShares>(),
    stepsJson: jsonb('steps_json').$type<readonly number[]>(),
    currentStepIndex: integer('current_step_index'),
    guardrailsJson: jsonb('guardrails_json').$type<readonly ExperimentGuardrail[]>(),
    vetoJson: jsonb('veto_json').$type<ExperimentVeto>(),
    sampleJson: jsonb('sample_json').$type<ReplaySample>(),
    unit: text('unit').$type<ExperimentUnit>().notNull(),
    measureJson: jsonb('measure_json').$type<ExperimentMeasure>().notNull(),
    errorRate: doublePrecision('error_rate').notNull(),
    stop: text('stop').$type<ExperimentStop>().notNull(),
    status: text('status').$type<ExperimentStatus>().notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    unique('experiment_revisions_experiment_revision_unique').on(table.experimentId, table.revision),
    index('experiment_revisions_owner_experiment_idx').on(
      table.workspaceId,
      table.teamId,
      table.experimentId,
      table.revision
    ),
    check('experiment_revisions_revision_check', sql`${table.revision} >= 1`),
    check('experiment_revisions_error_rate_check', sql`${table.errorRate} > 0 AND ${table.errorRate} < 1`),
    check(
      'experiment_revisions_action_check',
      sql`${table.action} IN ('created', 'updated', 'started', 'advanced', 'vetoed', 'stopped', 'concluded', 'deleted')`
    ),
    check(
      'experiment_revisions_current_step_index_check',
      sql`${table.currentStepIndex} IS NULL OR ${table.currentStepIndex} >= 0`
    ),
    check(
      'experiment_revisions_design_check',
      sql`${table.design} IN ('replay', 'paired', 'shadow', 'split', 'canary', 'bandit')`
    ),
    check('experiment_revisions_unit_check', sql`${table.unit} IN ('step', 'run', 'task', 'person')`),
    check('experiment_revisions_status_check', sql`${table.status} IN ('draft', 'running', 'stopped', 'concluded')`),
    check('experiment_revisions_stop_check', sql`${table.stop} = 'auto'`),
    check(
      'experiment_revisions_arms_array_check',
      sql`jsonb_typeof(${table.armsJson}) = 'array' AND jsonb_array_length(${table.armsJson}) >= 2`
    ),
    foreignKey({
      name: 'experiment_revisions_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)

/**
 * Sticky per-unit arm assignment written on first assignment with the arm's pinned Profile revisions.
 */
export const experimentAssignments = pgTable(
  'experiment_assignments',
  {
    id: text('id').primaryKey(),
    experimentId: text('experiment_id').notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    unit: text('unit').$type<ExperimentUnit>().notNull(),
    unitKey: text('unit_key').notNull(),
    arm: text('arm').notNull(),
    stepIndex: integer('step_index'),
    vetoedAt: timestamp('vetoed_at', { withTimezone: true }),
    pinnedProfilesJson: jsonb('pinned_profiles_json').$type<readonly ExperimentPinnedProfile[]>().default([]).notNull(),
    assignedAt: timestamp('assigned_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    unique('experiment_assignments_experiment_unit_key_unique').on(table.experimentId, table.unitKey),
    index('experiment_assignments_workspace_idx').on(table.workspaceId),
    index('experiment_assignments_experiment_step_idx').on(table.experimentId, table.stepIndex),
    foreignKey({
      name: 'experiment_assignments_experiment_workspace_fkey',
      columns: [table.experimentId, table.workspaceId],
      foreignColumns: [experiments.id, experiments.workspaceId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'experiment_assignments_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade'),
    check('experiment_assignments_unit_check', sql`${table.unit} IN ('step', 'run', 'task', 'person')`),
    check('experiment_assignments_step_index_check', sql`${table.stepIndex} IS NULL OR ${table.stepIndex} >= 0`),
    check(
      'experiment_assignments_pinned_profiles_array_check',
      sql`jsonb_typeof(${table.pinnedProfilesJson}) = 'array'`
    )
  ]
)

/**
 * Isolated Experiment side attempt (KIT-837).
 * Stores Outputs and overhead token accounting on the Experiment only, never on the Run.
 */
export const experimentSideAttempts = pgTable(
  'experiment_side_attempts',
  {
    id: text('id').primaryKey(),
    experimentId: text('experiment_id').notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    stepAttemptId: text('step_attempt_id')
      .notNull()
      .references(() => stepAttempts.id, { onDelete: 'cascade' }),
    arm: text('arm').notNull(),
    pairElementId: text('pair_element_id').notNull(),
    pinnedCommitSha: text('pinned_commit_sha').notNull(),
    checkout: text('checkout').$type<ExperimentSideAttemptCheckout>().notNull(),
    status: text('status').$type<ExperimentSideAttemptStatus>().default('queued').notNull(),
    attemptNumber: integer('attempt_number').default(1).notNull(),
    yieldedFromAttemptId: text('yielded_from_attempt_id').references((): AnyPgColumn => experimentSideAttempts.id, {
      onDelete: 'set null'
    }),
    failureSummary: text('failure_summary'),
    outputJson: jsonb('output_json').$type<JsonValue>(),
    tokensReported: boolean('tokens_reported'),
    inputTokens: bigint('input_tokens', { mode: 'number' }),
    outputTokens: bigint('output_tokens', { mode: 'number' }),
    cachedTokens: bigint('cached_tokens', { mode: 'number' }),
    overhead: boolean('overhead').default(false).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true })
  },
  table => [
    unique('experiment_side_attempts_step_attempt_unique').on(table.stepAttemptId),
    index('experiment_side_attempts_experiment_status_idx').on(table.experimentId, table.status),
    index('experiment_side_attempts_experiment_pair_idx').on(
      table.experimentId,
      table.pairElementId,
      table.attemptNumber
    ),
    index('experiment_side_attempts_workspace_run_idx').on(table.workspaceId, table.runId),
    foreignKey({
      name: 'experiment_side_attempts_experiment_workspace_fkey',
      columns: [table.experimentId, table.workspaceId],
      foreignColumns: [experiments.id, experiments.workspaceId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'experiment_side_attempts_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade'),
    check('experiment_side_attempts_checkout_check', sql`${table.checkout} IN ('read', 'write')`),
    check(
      'experiment_side_attempts_status_check',
      sql`${table.status} IN ('queued', 'running', 'completed', 'failed', 'canceled', 'yielded')`
    ),
    check('experiment_side_attempts_attempt_number_check', sql`${table.attemptNumber} >= 1`),
    check(
      'experiment_side_attempts_tokens_check',
      sql`(${table.tokensReported} IS TRUE) = (${table.inputTokens} IS NOT NULL AND ${table.outputTokens} IS NOT NULL AND ${table.cachedTokens} IS NOT NULL)`
    ),
    check(
      'experiment_side_attempts_yielded_overhead_check',
      sql`${table.status} <> 'yielded' OR ${table.overhead} IS TRUE`
    )
  ]
)

/**
 * Stored pairing of an Experiment side attempt's Review seat findings against the reference Review's
 * indexed findings (KIT-838). Feeds the `finding_fates` quality measure in s3-verdicts.
 */
export const experimentFindingPairings = pgTable(
  'experiment_finding_pairings',
  {
    id: text('id').primaryKey(),
    experimentId: text('experiment_id').notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    sideAttemptId: text('side_attempt_id')
      .notNull()
      .references(() => experimentSideAttempts.id, { onDelete: 'cascade' }),
    referenceRunId: text('reference_run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    rootRunId: text('root_run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    pairElementId: text('pair_element_id').notNull(),
    arm: text('arm').notNull(),
    seat: text('seat'),
    round: integer('round'),
    referenceCount: integer('reference_count').notNull(),
    foundCount: integer('found_count').notNull(),
    unmatchedCount: integer('unmatched_count').notNull(),
    referencesJson: jsonb('references_json').$type<readonly ReviewPairedReferenceEntry[]>().notNull(),
    unmatchedJson: jsonb('unmatched_json').$type<readonly ReviewUnmatchedSideFinding[]>().notNull(),
    pairedAt: timestamp('paired_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    unique('experiment_finding_pairings_side_attempt_unique').on(table.sideAttemptId),
    unique('experiment_finding_pairings_experiment_pair_arm_unique').on(
      table.experimentId,
      table.pairElementId,
      table.arm
    ),
    index('experiment_finding_pairings_experiment_root_arm_idx').on(table.experimentId, table.rootRunId, table.arm),
    index('experiment_finding_pairings_workspace_reference_run_idx').on(table.workspaceId, table.referenceRunId),
    foreignKey({
      name: 'experiment_finding_pairings_experiment_workspace_fkey',
      columns: [table.experimentId, table.workspaceId],
      foreignColumns: [experiments.id, experiments.workspaceId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'experiment_finding_pairings_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade'),
    check('experiment_finding_pairings_reference_count_check', sql`${table.referenceCount} >= 0`),
    check(
      'experiment_finding_pairings_found_count_check',
      sql`${table.foundCount} >= 0 AND ${table.foundCount} <= ${table.referenceCount}`
    ),
    check('experiment_finding_pairings_unmatched_count_check', sql`${table.unmatchedCount} >= 0`),
    check('experiment_finding_pairings_round_check', sql`${table.round} IS NULL OR ${table.round} >= 1`),
    check('experiment_finding_pairings_references_array_check', sql`jsonb_typeof(${table.referencesJson}) = 'array'`),
    check('experiment_finding_pairings_unmatched_array_check', sql`jsonb_typeof(${table.unmatchedJson}) = 'array'`)
  ]
)

/**
 * Per-attempt skip records written when a Replay Experiment draws its sample or attempts to create
 * a side attempt for an arm (KIT-839).
 */
export const experimentReplaySkips = pgTable(
  'experiment_replay_skips',
  {
    id: text('id').primaryKey(),
    experimentId: text('experiment_id').notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    sourceStepAttemptId: text('source_step_attempt_id')
      .notNull()
      .references(() => stepAttempts.id, { onDelete: 'cascade' }),
    arm: text('arm'),
    stage: text('stage').$type<'sample' | 'enqueue'>().notNull(),
    reason: text('reason').$type<ReplaySkipReason>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    index('experiment_replay_skips_experiment_reason_idx').on(table.experimentId, table.reason),
    index('experiment_replay_skips_workspace_run_idx').on(table.workspaceId, table.runId),
    uniqueIndex('experiment_replay_skips_sample_uidx')
      .on(table.experimentId, table.sourceStepAttemptId)
      .where(sql`${table.arm} IS NULL`),
    uniqueIndex('experiment_replay_skips_arm_uidx')
      .on(table.experimentId, table.sourceStepAttemptId, table.arm)
      .where(sql`${table.arm} IS NOT NULL`),
    foreignKey({
      name: 'experiment_replay_skips_experiment_workspace_fkey',
      columns: [table.experimentId, table.workspaceId],
      foreignColumns: [experiments.id, experiments.workspaceId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'experiment_replay_skips_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade'),
    check('experiment_replay_skips_stage_check', sql`${table.stage} IN ('sample', 'enqueue')`),
    check(
      'experiment_replay_skips_reason_check',
      sql`${table.reason} IN ('no_record', 'no_output', 'no_launch', 'no_pinned_head', 'kit_version_gone', 'not_readable', 'repo_gone', 'commit_gone')`
    )
  ]
)

/**
 * Per-live-StepAttempt pair element tracked for `paired` and `shadow` Experiments (KIT-840).
 * Enforces idempotent queueing via `(experiment_id, pair_element_id)`, records `arm_unavailable`
 * when a live attempt fell back, and marks open elements `incomplete` when the Experiment stops.
 */
export const experimentPairElements = pgTable(
  'experiment_pair_elements',
  {
    id: text('id').primaryKey(),
    experimentId: text('experiment_id').notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    liveStepAttemptId: text('live_step_attempt_id')
      .notNull()
      .references(() => stepAttempts.id, { onDelete: 'cascade' }),
    pairElementId: text('pair_element_id').notNull(),
    design: text('design').$type<'paired' | 'shadow'>().notNull(),
    pinnedCommitSha: text('pinned_commit_sha'),
    status: text('status').$type<ExperimentPairElementStatus>().default('open').notNull(),
    skipReason: text('skip_reason').$type<ExperimentPairSkipReason>(),
    liveArmUnavailable: boolean('live_arm_unavailable').default(false).notNull(),
    liveHasOutput: boolean('live_has_output').default(false).notNull(),
    expectedArmsJson: jsonb('expected_arms_json').$type<readonly string[]>().default([]).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true })
  },
  table => [
    unique('experiment_pair_elements_experiment_pair_unique').on(table.experimentId, table.pairElementId),
    index('experiment_pair_elements_experiment_status_idx').on(table.experimentId, table.status),
    index('experiment_pair_elements_workspace_run_idx').on(table.workspaceId, table.runId),
    index('experiment_pair_elements_live_attempt_idx').on(table.liveStepAttemptId),
    foreignKey({
      name: 'experiment_pair_elements_experiment_workspace_fkey',
      columns: [table.experimentId, table.workspaceId],
      foreignColumns: [experiments.id, experiments.workspaceId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'experiment_pair_elements_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade'),
    check('experiment_pair_elements_design_check', sql`${table.design} IN ('paired', 'shadow')`),
    check(
      'experiment_pair_elements_status_check',
      sql`${table.status} IN ('open', 'complete', 'incomplete', 'arm_unavailable', 'skipped')`
    ),
    check(
      'experiment_pair_elements_skip_reason_check',
      sql`${table.skipReason} IS NULL OR ${table.skipReason} IN ('arm_unavailable', 'no_launch', 'no_pinned_head', 'kit_version_gone', 'not_readable', 'repo_gone', 'commit_gone')`
    ),
    check('experiment_pair_elements_expected_arms_array_check', sql`jsonb_typeof(${table.expectedArmsJson}) = 'array'`)
  ]
)
