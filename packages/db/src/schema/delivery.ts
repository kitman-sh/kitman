import { sql } from 'drizzle-orm'
import { check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import type {
  ActorType,
  DeliveryAttemptStatus,
  DeliveryBranchPin,
  DeliveryIntegrationBranchPolicy,
  DeliveryPolicy,
  DeliveryPolicyOperation,
  DeliveryPolicyTopology,
  DeliveryReconciliationState,
  DeliveryRepositoryIdentity,
  DeliveryWorkUnitFence,
  EpicDeliveryFactKind,
  EpicDeliveryWriterLease,
  SafeDeliveryEvidence
} from '@kitman/core'
import { teams } from './better-auth'
import { changeRequests, externalEffects, repoBindings, tasks } from './kitman'

const digest = (column: string) => text(column).notNull()

export const deliveryPolicies = pgTable(
  'delivery_policies',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id'),
    repoBindingId: text('repo_binding_id').notNull(),
    epicTaskId: text('epic_task_id').notNull(),
    childTaskId: text('child_task_id'),
    version: integer('version').notNull(),
    digest: digest('digest'),
    providerHostClass: text('provider_host_class').$type<DeliveryPolicy['providerHostClass']>().notNull(),
    repositoryIdentityJson: jsonb('repository_identity_json').$type<DeliveryRepositoryIdentity>().notNull(),
    topology: text('topology').$type<DeliveryPolicyTopology>().notNull(),
    integrationBranchJson: jsonb('integration_branch_json').$type<DeliveryIntegrationBranchPolicy>(),
    defaultBranchJson: jsonb('default_branch_json').$type<DeliveryPolicy['defaultBranch']>().notNull(),
    taskBranchJson: jsonb('task_branch_json')
      .$type<{ readonly namespace: string; readonly allowStacked: boolean }>()
      .notNull(),
    operationsJson: jsonb('operations_json').$type<readonly DeliveryPolicyOperation[]>().notNull(),
    verificationJson: jsonb('verification_json').$type<DeliveryPolicy['verification']>().notNull(),
    intermediateReviewJson: jsonb('intermediate_review_json').$type<DeliveryPolicy['intermediateReview']>().notNull(),
    finalReviewJson: jsonb('final_review_json').$type<DeliveryPolicy['finalReview']>().notNull(),
    directDefaultRiskJson: jsonb('direct_default_risk_json').$type<DeliveryPolicy['directDefaultRisk']>().notNull(),
    conflictsJson: jsonb('conflicts_json').$type<DeliveryPolicy['conflicts']>().notNull(),
    concurrencyJson: jsonb('concurrency_json')
      .$type<{ readonly maxActiveWriteAttempts: number; readonly singleWriterIntegrationBranch: boolean }>()
      .notNull(),
    identityJson: jsonb('identity_json')
      .$type<{ readonly allowedDeliveryAgentIdentityId?: string; readonly accountScopeReference: string }>()
      .notNull(),
    evidenceJson: jsonb('evidence_json').$type<{ readonly retentionClass: string }>().notNull(),
    createdByActorType: text('created_by_actor_type').$type<ActorType>().notNull(),
    createdByActorId: text('created_by_actor_id').notNull(),
    createdAt: timestamp('created_at').notNull()
  },
  table => [
    uniqueIndex('delivery_policies_workspace_digest_uidx').on(table.workspaceId, table.digest),
    uniqueIndex('delivery_policies_workspace_repo_epic_version_uidx').on(
      table.workspaceId,
      table.repoBindingId,
      table.epicTaskId,
      table.version
    ),
    uniqueIndex('delivery_policies_id_workspace_uidx').on(table.id, table.workspaceId),
    index('delivery_policies_epic_task_created_idx').on(table.epicTaskId, table.createdAt, table.id),
    index('delivery_policies_repo_binding_created_idx').on(table.repoBindingId, table.createdAt, table.id),
    check('delivery_policies_digest_check', sql`${table.digest} ~ '^[a-f0-9]{64}$'`),
    check('delivery_policies_topology_check', sql`${table.topology} IN ('epic_integration', 'direct_to_default')`),
    check(
      'delivery_policies_topology_branch_check',
      sql`${table.topology} = 'direct_to_default' OR ${table.integrationBranchJson} IS NOT NULL`
    ),
    check(
      'delivery_policies_direct_default_risk_check',
      sql`${table.topology} = 'epic_integration' OR ((${table.directDefaultRiskJson}->>'explicitlyOptedIn')::boolean = true AND length(trim(${table.directDefaultRiskJson}->>'reason')) > 0 AND ${table.directDefaultRiskJson}->>'approverClass' IS NOT NULL)`
    ),
    foreignKey({
      name: 'delivery_policies_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'delivery_policies_repo_binding_fkey',
      columns: [table.repoBindingId],
      foreignColumns: [repoBindings.id]
    }).onDelete('restrict'),
    foreignKey({
      name: 'delivery_policies_epic_task_fkey',
      columns: [table.epicTaskId],
      foreignColumns: [tasks.id]
    }).onDelete('restrict')
  ]
)

export const deliveryAttempts = pgTable(
  'delivery_attempts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').notNull(),
    taskId: text('task_id').notNull(),
    deliveryId: text('delivery_id').notNull(),
    workUnitId: text('work_unit_id').notNull(),
    attemptNumber: integer('attempt_number').notNull(),
    policyId: text('policy_id').notNull(),
    changeRequestId: text('change_request_id'),
    policyDigest: digest('policy_digest'),
    snapshotDigest: digest('snapshot_digest'),
    operation: text('operation').$type<DeliveryPolicyOperation>().notNull(),
    repositoryIdentityJson: jsonb('repository_identity_json').$type<DeliveryRepositoryIdentity>().notNull(),
    sourceRef: text('source_ref').notNull(),
    sourceSha: text('source_sha').notNull(),
    targetRef: text('target_ref').notNull(),
    targetSha: text('target_sha').notNull(),
    integrationBranchJson: jsonb('integration_branch_json').$type<DeliveryBranchPin>(),
    verificationSnapshotDigest: digest('verification_snapshot_digest'),
    reviewPolicyDigest: digest('review_policy_digest'),
    effectKeysJson: jsonb('effect_keys_json').$type<readonly string[]>().notNull(),
    authorActorType: text('author_actor_type').$type<ActorType>().notNull(),
    authorActorId: text('author_actor_id').notNull(),
    authorAgentIdentityId: text('author_agent_identity_id'),
    authorLineageJson: jsonb('author_lineage_json').$type<readonly string[]>().default([]).notNull(),
    status: text('status').$type<DeliveryAttemptStatus>().notNull(),
    reconciliationState: text('reconciliation_state').$type<DeliveryReconciliationState>().notNull(),
    failureCode: text('failure_code'),
    closeoutEvidenceJson: jsonb('closeout_evidence_json'),
    createdAt: timestamp('created_at').notNull()
  },
  table => [
    uniqueIndex('delivery_attempts_workspace_delivery_number_uidx').on(
      table.workspaceId,
      table.deliveryId,
      table.attemptNumber
    ),
    uniqueIndex('delivery_attempts_id_workspace_uidx').on(table.id, table.workspaceId),
    uniqueIndex('delivery_attempts_id_team_uidx').on(table.id, table.teamId),
    index('delivery_attempts_task_created_idx').on(table.taskId, table.createdAt, table.id),
    index('delivery_attempts_work_unit_idx').on(table.workUnitId, table.createdAt, table.id),
    index('delivery_attempts_status_reconciliation_idx').on(
      table.status,
      table.reconciliationState,
      table.createdAt,
      table.id
    ),
    index('delivery_attempts_policy_idx').on(table.policyId, table.createdAt, table.id),
    index('delivery_attempts_change_request_idx').on(table.changeRequestId, table.createdAt, table.id),
    check('delivery_attempts_attempt_number_check', sql`${table.attemptNumber} > 0`),
    check(
      'delivery_attempts_sha_check',
      sql`${table.sourceSha} ~ '^[a-fA-F0-9]{7,64}$' AND ${table.targetSha} ~ '^[a-fA-F0-9]{7,64}$'`
    ),
    check(
      'delivery_attempts_status_check',
      sql`${table.status} IN ('prepared', 'running', 'succeeded', 'failed', 'blocked', 'canceled', 'unknown_reconciliation_required', 'superseded')`
    ),
    check(
      'delivery_attempts_reconciliation_check',
      sql`${table.reconciliationState} IN ('not_required', 'pending', 'reconciling', 'resolved', 'manual')`
    ),
    foreignKey({
      name: 'delivery_attempts_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'delivery_attempts_task_fkey',
      columns: [table.taskId],
      foreignColumns: [tasks.id]
    }).onDelete('restrict'),
    foreignKey({
      name: 'delivery_attempts_policy_workspace_fkey',
      columns: [table.policyId, table.workspaceId],
      foreignColumns: [deliveryPolicies.id, deliveryPolicies.workspaceId]
    }).onDelete('restrict'),
    foreignKey({
      name: 'delivery_attempts_change_request_team_fkey',
      columns: [table.changeRequestId, table.teamId],
      foreignColumns: [changeRequests.id, changeRequests.teamId]
    }).onDelete('restrict')
  ]
)

export const deliveryAttemptObservations = pgTable(
  'delivery_attempt_observations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').notNull(),
    deliveryAttemptId: text('delivery_attempt_id').notNull(),
    status: text('status').notNull(),
    reconciliationState: text('reconciliation_state').notNull(),
    sourceSha: text('source_sha'),
    targetSha: text('target_sha'),
    externalEffectId: text('external_effect_id'),
    safeEvidenceJson: jsonb('safe_evidence_json').notNull(),
    createdAt: timestamp('created_at').notNull()
  },
  table => [
    index('delivery_attempt_observations_attempt_created_idx').on(table.deliveryAttemptId, table.createdAt, table.id),
    index('delivery_attempt_observations_effect_created_idx').on(table.externalEffectId, table.createdAt, table.id),
    check(
      'delivery_attempt_observations_status_check',
      sql`${table.status} IN ('prepared', 'running', 'succeeded', 'failed', 'blocked', 'canceled', 'unknown_reconciliation_required', 'superseded')`
    ),
    check(
      'delivery_attempt_observations_reconciliation_check',
      sql`${table.reconciliationState} IN ('not_required', 'pending', 'reconciling', 'resolved', 'manual')`
    ),
    foreignKey({
      name: 'delivery_attempt_observations_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'delivery_attempt_observations_attempt_team_fkey',
      columns: [table.deliveryAttemptId, table.teamId],
      foreignColumns: [deliveryAttempts.id, deliveryAttempts.teamId]
    }).onDelete('restrict'),
    foreignKey({
      name: 'delivery_attempt_observations_effect_workspace_fkey',
      columns: [table.externalEffectId, table.workspaceId],
      foreignColumns: [externalEffects.id, externalEffects.workspaceId]
    }).onDelete('restrict')
  ]
)

export const deliveryAttemptEffects = pgTable(
  'delivery_attempt_effects',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').notNull(),
    deliveryAttemptId: text('delivery_attempt_id').notNull(),
    externalEffectId: text('external_effect_id').notNull(),
    operation: text('operation').$type<DeliveryPolicyOperation>().notNull(),
    createdAt: timestamp('created_at').notNull()
  },
  table => [
    uniqueIndex('delivery_attempt_effects_attempt_effect_uidx').on(table.deliveryAttemptId, table.externalEffectId),
    index('delivery_attempt_effects_effect_idx').on(table.externalEffectId, table.createdAt, table.id),
    foreignKey({
      name: 'delivery_attempt_effects_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'delivery_attempt_effects_attempt_team_fkey',
      columns: [table.deliveryAttemptId, table.teamId],
      foreignColumns: [deliveryAttempts.id, deliveryAttempts.teamId]
    }).onDelete('restrict'),
    foreignKey({
      name: 'delivery_attempt_effects_effect_workspace_fkey',
      columns: [table.externalEffectId, table.workspaceId],
      foreignColumns: [externalEffects.id, externalEffects.workspaceId]
    }).onDelete('restrict')
  ]
)

export type DeliveryPolicyRow = typeof deliveryPolicies.$inferSelect

export type DeliveryAttemptRow = typeof deliveryAttempts.$inferSelect

export type DeliveryAttemptObservationRow = typeof deliveryAttemptObservations.$inferSelect

export const epicDeliveryWriterLeases = pgTable(
  'epic_delivery_writer_leases',
  {
    key: text('key').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').notNull(),
    epicTaskId: text('epic_task_id').notNull(),
    repoBindingId: text('repo_binding_id').notNull(),
    provider: text('provider').$type<EpicDeliveryWriterLease['provider']>().notNull(),
    host: text('host').notNull(),
    providerRepositoryId: text('provider_repository_id').notNull(),
    policyDigest: digest('policy_digest'),
    integrationBranchRef: text('integration_branch_ref').notNull(),
    integrationBranchSha: text('integration_branch_sha').notNull(),
    ownerId: text('owner_id').notNull(),
    workUnitId: text('work_unit_id').notNull(),
    fenceJson: jsonb('fence_json').$type<DeliveryWorkUnitFence>().notNull(),
    resourceVersion: integer('resource_version').notNull(),
    status: text('status').$type<EpicDeliveryWriterLease['status']>().notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').notNull(),
    updatedAt: timestamp('updated_at').notNull()
  },
  table => [
    index('epic_delivery_writer_leases_epic_idx').on(table.workspaceId, table.epicTaskId, table.updatedAt),
    index('epic_delivery_writer_leases_expiry_idx').on(table.status, table.expiresAt),
    check('epic_delivery_writer_leases_resource_version_check', sql`${table.resourceVersion} > 0`),
    check('epic_delivery_writer_leases_sha_check', sql`${table.integrationBranchSha} ~ '^[a-fA-F0-9]{7,64}$'`),
    check('epic_delivery_writer_leases_policy_digest_check', sql`${table.policyDigest} ~ '^[a-f0-9]{64}$'`),
    check('epic_delivery_writer_leases_status_check', sql`${table.status} IN ('held', 'released')`),
    foreignKey({
      name: 'epic_delivery_writer_leases_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'epic_delivery_writer_leases_epic_task_fkey',
      columns: [table.epicTaskId],
      foreignColumns: [tasks.id]
    }).onDelete('restrict'),
    foreignKey({
      name: 'epic_delivery_writer_leases_repo_binding_fkey',
      columns: [table.repoBindingId],
      foreignColumns: [repoBindings.id]
    }).onDelete('restrict')
  ]
)

export const epicDeliveryFacts = pgTable(
  'epic_delivery_facts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').notNull(),
    epicTaskId: text('epic_task_id').notNull(),
    taskId: text('task_id'),
    deliveryAttemptId: text('delivery_attempt_id'),
    workUnitId: text('work_unit_id').notNull(),
    factKey: text('fact_key').notNull(),
    factDigest: digest('fact_digest'),
    kind: text('kind').$type<EpicDeliveryFactKind>().notNull(),
    provider: text('provider').$type<EpicDeliveryWriterLease['provider']>().notNull(),
    host: text('host').notNull(),
    providerRepositoryId: text('provider_repository_id').notNull(),
    integrationBranchRef: text('integration_branch_ref').notNull(),
    integrationBranchSha: text('integration_branch_sha'),
    sourceRef: text('source_ref'),
    sourceSha: text('source_sha'),
    targetRef: text('target_ref'),
    targetSha: text('target_sha'),
    resultingSha: text('resulting_sha'),
    changeRequestExternalId: text('change_request_external_id'),
    policyDigest: digest('policy_digest'),
    snapshotDigest: digest('snapshot_digest'),
    reconciliationState: text('reconciliation_state').$type<DeliveryReconciliationState>().notNull(),
    fenceJson: jsonb('fence_json').$type<DeliveryWorkUnitFence>().notNull(),
    dependencySnapshotJson: jsonb('dependency_snapshot_json')
      .$type<readonly DeliveryDependencyEvidenceJson[]>()
      .notNull(),
    reviewSnapshotJson: jsonb('review_snapshot_json'),
    safeEvidenceJson: jsonb('safe_evidence_json').$type<SafeDeliveryEvidence>().notNull(),
    createdAt: timestamp('created_at').notNull()
  },
  table => [
    uniqueIndex('epic_delivery_facts_workspace_fact_key_uidx').on(table.workspaceId, table.factKey),
    index('epic_delivery_facts_epic_created_idx').on(table.workspaceId, table.epicTaskId, table.createdAt, table.id),
    index('epic_delivery_facts_task_created_idx').on(table.workspaceId, table.taskId, table.createdAt, table.id),
    index('epic_delivery_facts_attempt_idx').on(table.deliveryAttemptId, table.createdAt, table.id),
    index('epic_delivery_facts_reconciliation_idx').on(
      table.workspaceId,
      table.reconciliationState,
      table.createdAt,
      table.id
    ),
    check(
      'epic_delivery_facts_kind_check',
      sql`${table.kind} IN ('integration_branch_observed', 'task_branch_observed', 'task_change_request_opened', 'task_intermediate_merged', 'shared_branch_contribution_accepted', 'shared_branch_contribution_lost', 'task_failed', 'task_reverted', 'effect_unknown', 'target_moved', 'review_invalidated', 'final_change_request_opened', 'final_change_request_closed', 'final_merge_reconciled')`
    ),
    check(
      'epic_delivery_facts_reconciliation_check',
      sql`${table.reconciliationState} IN ('not_required', 'pending', 'reconciling', 'resolved', 'manual')`
    ),
    check(
      'epic_delivery_facts_sha_check',
      sql`(${table.integrationBranchSha} IS NULL OR ${table.integrationBranchSha} ~ '^[a-fA-F0-9]{7,64}$') AND (${table.sourceSha} IS NULL OR ${table.sourceSha} ~ '^[a-fA-F0-9]{7,64}$') AND (${table.targetSha} IS NULL OR ${table.targetSha} ~ '^[a-fA-F0-9]{7,64}$') AND (${table.resultingSha} IS NULL OR ${table.resultingSha} ~ '^[a-fA-F0-9]{7,64}$')`
    ),
    foreignKey({
      name: 'epic_delivery_facts_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'epic_delivery_facts_epic_task_fkey',
      columns: [table.epicTaskId],
      foreignColumns: [tasks.id]
    }).onDelete('restrict'),
    foreignKey({
      name: 'epic_delivery_facts_task_fkey',
      columns: [table.taskId],
      foreignColumns: [tasks.id]
    }).onDelete('restrict'),
    foreignKey({
      name: 'epic_delivery_facts_attempt_team_fkey',
      columns: [table.deliveryAttemptId, table.teamId],
      foreignColumns: [deliveryAttempts.id, deliveryAttempts.teamId]
    }).onDelete('restrict')
  ]
)

type DeliveryDependencyEvidenceJson = {
  readonly id: string
  readonly dependentTaskId: string
  readonly blockingTaskId: string
  readonly state: 'unsatisfied' | 'satisfied' | 'waived'
  readonly blockingTaskStatus: string
}

export type DeliveryAttemptEffectRow = typeof deliveryAttemptEffects.$inferSelect

export type EpicDeliveryWriterLeaseRow = typeof epicDeliveryWriterLeases.$inferSelect

export type EpicDeliveryFactRow = typeof epicDeliveryFacts.$inferSelect
