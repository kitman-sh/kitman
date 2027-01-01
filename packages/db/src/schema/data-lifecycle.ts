import type { JsonValue } from '@kitman/core/runtime-type'
import { sql, type SQLWrapper } from 'drizzle-orm'
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex
} from 'drizzle-orm/pg-core'
import type {
  DataLifecycleCaseHoldStatus,
  DataLifecycleDisposition,
  DataLifecycleErasure,
  DataLifecycleHoldStatus,
  DataLifecycleResidueDisposition,
  DataLifecycleState,
  DataLifecycleSubjectKind
} from '@kitman/core'
import { teams } from './better-auth'

const digestCheck = (column: SQLWrapper, name: string) => check(name, sql`${column} ~ '^[a-f0-9]{64}$'`)

type DataLifecycleMetadata = { readonly [field: string]: JsonValue }

type DataLifecycleEventPayload = { readonly [field: string]: JsonValue }

type DataLifecycleOutboxPayload = { readonly [field: string]: JsonValue }

export const lifecycleCases = pgTable(
  'lifecycle_cases',
  {
    id: text('id').primaryKey(),
    subjectKind: text('subject_kind').$type<DataLifecycleSubjectKind>().notNull(),
    subjectId: text('subject_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    requestedDisposition: text('requested_disposition').$type<DataLifecycleDisposition>().notNull(),
    policyDigest: text('policy_digest').notNull(),
    reasonClass: text('reason_class').notNull(),
    state: text('state').$type<DataLifecycleState>().default('requested').notNull(),
    holdStatus: text('hold_status').$type<DataLifecycleCaseHoldStatus>().default('none').notNull(),
    resourceVersion: integer('resource_version').default(1).notNull(),
    containmentVersion: integer('containment_version').default(0).notNull(),
    ownerActorType: text('owner_actor_type').notNull(),
    ownerActorId: text('owner_actor_id').notNull(),
    delegatedByUserId: text('delegated_by_user_id'),
    requestIdempotencyKey: text('request_idempotency_key').notNull(),
    requestDigest: text('request_digest').notNull(),
    exportManifestId: text('export_manifest_id'),
    erasureId: text('erasure_id'),
    tombstoneId: text('tombstone_id'),
    residueUnknown: boolean('residue_unknown').default(false).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [
    foreignKey({
      name: 'lifecycle_cases_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('restrict'),
    index('lifecycle_cases_workspace_state_idx').on(table.workspaceId, table.state, table.updatedAt, table.id),
    index('lifecycle_cases_subject_idx').on(table.subjectKind, table.subjectId, table.workspaceId),
    index('lifecycle_cases_team_idx').on(table.teamId),
    uniqueIndex('lifecycle_cases_request_uidx').on(table.workspaceId, table.requestDigest),
    uniqueIndex('lifecycle_cases_request_idempotency_uidx').on(table.workspaceId, table.requestIdempotencyKey),
    uniqueIndex('lifecycle_cases_active_subject_uidx')
      .on(table.subjectKind, table.subjectId, table.workspaceId)
      .where(
        sql`${table.state} IN ('requested', 'draining', 'export_evaluated', 'blocked_by_hold', 'residue_unknown')`
      ),
    check(
      'lifecycle_cases_retain_state_check',
      sql`${table.requestedDisposition} <> 'retain' OR ${table.state} NOT IN ('erased', 'tombstoned')`
    ),
    check(
      'lifecycle_cases_subject_kind_check',
      sql`${table.subjectKind} IN ('workspace', 'team', 'task', 'runner', 'runner_replica')`
    ),
    check('lifecycle_cases_disposition_check', sql`${table.requestedDisposition} IN ('retain', 'erase', 'tombstone')`),
    check(
      'lifecycle_cases_state_check',
      sql`${table.state} IN ('active', 'requested', 'draining', 'export_evaluated', 'erased', 'tombstoned', 'blocked_by_hold', 'residue_unknown', 'rejected', 'canceled')`
    ),
    check('lifecycle_cases_hold_status_check', sql`${table.holdStatus} IN ('none', 'active', 'released')`),
    check('lifecycle_cases_resource_version_check', sql`${table.resourceVersion} > 0`),
    check('lifecycle_cases_containment_version_check', sql`${table.containmentVersion} >= 0`),
    check('lifecycle_cases_residue_unknown_check', sql`${table.residueUnknown} IN (true, false)`),
    digestCheck(table.policyDigest, 'lifecycle_cases_policy_digest_check'),
    digestCheck(table.requestDigest, 'lifecycle_cases_request_digest_check')
  ]
)

export const lifecycleTransitions = pgTable(
  'lifecycle_transitions',
  {
    id: text('id').primaryKey(),
    caseId: text('case_id')
      .notNull()
      .references(() => lifecycleCases.id, { onDelete: 'restrict' }),
    fromState: text('from_state').$type<DataLifecycleState>(),
    toState: text('to_state').$type<DataLifecycleState>().notNull(),
    resourceVersionBefore: integer('resource_version_before').notNull(),
    resourceVersionAfter: integer('resource_version_after').notNull(),
    requestIdempotencyKey: text('request_idempotency_key'),
    requestDigest: text('request_digest').notNull(),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    delegatedByUserId: text('delegated_by_user_id'),
    reasonClass: text('reason_class').notNull(),
    metadataJson: jsonb('metadata_json').$type<DataLifecycleMetadata>().default({}).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('lifecycle_transitions_case_created_idx').on(table.caseId, table.createdAt, table.id),
    uniqueIndex('lifecycle_transitions_request_uidx').on(table.caseId, table.requestDigest),
    uniqueIndex('lifecycle_transitions_idempotency_uidx')
      .on(table.caseId, table.requestIdempotencyKey)
      .where(sql`${table.requestIdempotencyKey} IS NOT NULL`),
    check(
      'lifecycle_transitions_resource_version_check',
      sql`${table.resourceVersionAfter} > ${table.resourceVersionBefore}`
    ),
    check(
      'lifecycle_transitions_from_state_check',
      sql`${table.fromState} IS NULL OR ${table.fromState} IN ('active', 'requested', 'draining', 'export_evaluated', 'erased', 'tombstoned', 'blocked_by_hold', 'residue_unknown', 'rejected', 'canceled')`
    ),
    check(
      'lifecycle_transitions_to_state_check',
      sql`${table.toState} IN ('active', 'requested', 'draining', 'export_evaluated', 'erased', 'tombstoned', 'blocked_by_hold', 'residue_unknown', 'rejected', 'canceled')`
    ),
    digestCheck(table.requestDigest, 'lifecycle_transitions_request_digest_check')
  ]
)

export const lifecycleEvents = pgTable(
  'lifecycle_events',
  {
    id: text('id').primaryKey(),
    caseId: text('case_id')
      .notNull()
      .references(() => lifecycleCases.id, { onDelete: 'restrict' }),
    transitionId: text('transition_id').references(() => lifecycleTransitions.id, { onDelete: 'restrict' }),
    kind: text('kind').notNull(),
    payloadJson: jsonb('payload_json').$type<DataLifecycleEventPayload>().default({}).notNull(),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    delegatedByUserId: text('delegated_by_user_id'),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('lifecycle_events_case_created_idx').on(table.caseId, table.createdAt, table.id),
    uniqueIndex('lifecycle_events_transition_uidx').on(table.transitionId)
  ]
)

export const lifecycleOutbox = pgTable(
  'lifecycle_outbox',
  {
    id: text('id').primaryKey(),
    caseId: text('case_id')
      .notNull()
      .references(() => lifecycleCases.id, { onDelete: 'restrict' }),
    eventId: text('event_id')
      .notNull()
      .references(() => lifecycleEvents.id, { onDelete: 'restrict' }),
    effectKey: text('effect_key').notNull(),
    status: text('status').default('pending').notNull(),
    payloadJson: jsonb('payload_json').$type<DataLifecycleOutboxPayload>().default({}).notNull(),
    availableAt: timestamp('available_at').defaultNow().notNull(),
    deliveredAt: timestamp('delivered_at'),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('lifecycle_outbox_pending_idx').on(table.status, table.availableAt, table.createdAt, table.id),
    index('lifecycle_outbox_case_idx').on(table.caseId, table.createdAt, table.id),
    index('lifecycle_outbox_event_idx').on(table.eventId),
    uniqueIndex('lifecycle_outbox_effect_uidx').on(table.effectKey),
    check('lifecycle_outbox_status_check', sql`${table.status} IN ('pending', 'delivered', 'failed')`)
  ]
)

export const lifecycleHolds = pgTable(
  'lifecycle_holds',
  {
    id: text('id').primaryKey(),
    caseId: text('case_id')
      .notNull()
      .references(() => lifecycleCases.id, { onDelete: 'restrict' }),
    scopeKind: text('scope_kind').$type<DataLifecycleSubjectKind>().notNull(),
    scopeRef: text('scope_ref').notNull(),
    categoriesJson: jsonb('categories_json').$type<readonly string[]>().notNull(),
    authorityRef: text('authority_ref').notNull(),
    reasonClass: text('reason_class').notNull(),
    openedAt: timestamp('opened_at').notNull(),
    reviewAt: timestamp('review_at').notNull(),
    releasedAt: timestamp('released_at'),
    policyDigest: text('policy_digest').notNull(),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    delegatedByUserId: text('delegated_by_user_id'),
    status: text('status').$type<DataLifecycleHoldStatus>().default('active').notNull(),
    idempotencyKey: text('idempotency_key'),
    requestDigest: text('request_digest').notNull(),
    releaseIdempotencyKey: text('release_idempotency_key'),
    releaseRequestDigest: text('release_request_digest'),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('lifecycle_holds_case_status_idx').on(table.caseId, table.status, table.reviewAt, table.id),
    index('lifecycle_holds_scope_idx').on(table.scopeKind, table.scopeRef, table.status),
    uniqueIndex('lifecycle_holds_active_uidx')
      .on(table.caseId, table.scopeKind, table.scopeRef)
      .where(sql`${table.status} = 'active'`),
    uniqueIndex('lifecycle_holds_idempotency_uidx')
      .on(table.caseId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
    uniqueIndex('lifecycle_holds_release_idempotency_uidx')
      .on(table.caseId, table.releaseIdempotencyKey)
      .where(sql`${table.releaseIdempotencyKey} IS NOT NULL`),
    uniqueIndex('lifecycle_holds_request_uidx').on(table.caseId, table.requestDigest),
    digestCheck(table.releaseRequestDigest, 'lifecycle_holds_release_request_digest_check'),
    check('lifecycle_holds_status_check', sql`${table.status} IN ('active', 'released', 'superseded')`),
    digestCheck(table.policyDigest, 'lifecycle_holds_policy_digest_check'),
    digestCheck(table.requestDigest, 'lifecycle_holds_request_digest_check'),
    check('lifecycle_holds_review_after_open_check', sql`${table.reviewAt} >= ${table.openedAt}`)
  ]
)

export const lifecycleExportManifests = pgTable(
  'lifecycle_export_manifests',
  {
    id: text('id').primaryKey(),
    caseId: text('case_id')
      .notNull()
      .references(() => lifecycleCases.id, { onDelete: 'restrict' }),
    subjectKind: text('subject_kind').$type<DataLifecycleSubjectKind>().notNull(),
    subjectId: text('subject_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    policyDigest: text('policy_digest').notNull(),
    memberDigestsJson: jsonb('member_digests_json').$type<readonly string[]>().notNull(),
    omissionsJson: jsonb('omissions_json').$type<readonly Record<string, string>[]>().notNull(),
    manifestDigest: text('manifest_digest').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestDigest: text('request_digest').notNull(),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    delegatedByUserId: text('delegated_by_user_id'),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('lifecycle_exports_case_created_idx').on(table.caseId, table.createdAt, table.id),
    uniqueIndex('lifecycle_exports_case_uidx').on(table.caseId),
    uniqueIndex('lifecycle_exports_idempotency_uidx').on(table.caseId, table.idempotencyKey),
    uniqueIndex('lifecycle_exports_request_uidx').on(table.caseId, table.requestDigest),
    digestCheck(table.policyDigest, 'lifecycle_exports_policy_digest_check'),
    digestCheck(table.manifestDigest, 'lifecycle_exports_manifest_digest_check'),
    digestCheck(table.requestDigest, 'lifecycle_exports_request_digest_check')
  ]
)

export const lifecycleErasures = pgTable(
  'lifecycle_erasures',
  {
    id: text('id').primaryKey(),
    caseId: text('case_id')
      .notNull()
      .references(() => lifecycleCases.id, { onDelete: 'restrict' }),
    status: text('status').$type<DataLifecycleErasure['status']>().notNull(),
    reasonClass: text('reason_class').notNull(),
    policyDigest: text('policy_digest').notNull(),
    holdSummary: text('hold_summary').notNull(),
    finalRedactionEpoch: integer('final_redaction_epoch').notNull(),
    tombstoneId: text('tombstone_id'),
    providerOwnedNonclaim: boolean('provider_owned_nonclaim').default(false).notNull(),
    actorType: text('actor_type'),
    actorId: text('actor_id'),
    delegatedByUserId: text('delegated_by_user_id'),
    eventId: text('event_id').references(() => lifecycleEvents.id, { onDelete: 'restrict' }),
    idempotencyKey: text('idempotency_key').notNull(),
    requestDigest: text('request_digest').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [
    index('lifecycle_erasures_case_idx').on(table.caseId, table.createdAt, table.id),
    index('lifecycle_erasures_event_idx')
      .on(table.eventId)
      .where(sql`${table.eventId} IS NOT NULL`),
    uniqueIndex('lifecycle_erasures_case_uidx').on(table.caseId),
    uniqueIndex('lifecycle_erasures_idempotency_uidx').on(table.caseId, table.idempotencyKey),
    uniqueIndex('lifecycle_erasures_request_uidx').on(table.caseId, table.requestDigest),
    check(
      'lifecycle_erasures_status_check',
      sql`${table.status} IN ('requested', 'blocked_by_hold', 'approved', 'completed', 'provider_owned_nonclaim')`
    ),
    check('lifecycle_erasures_redaction_epoch_check', sql`${table.finalRedactionEpoch} > 0`),
    check('lifecycle_erasures_nonclaim_check', sql`${table.providerOwnedNonclaim} IN (true, false)`),
    digestCheck(table.policyDigest, 'lifecycle_erasures_policy_digest_check'),
    digestCheck(table.requestDigest, 'lifecycle_erasures_request_digest_check')
  ]
)

export const lifecycleTombstones = pgTable(
  'lifecycle_tombstones',
  {
    id: text('id').primaryKey(),
    caseId: text('case_id')
      .notNull()
      .references(() => lifecycleCases.id, { onDelete: 'restrict' }),
    subjectKind: text('subject_kind').$type<DataLifecycleSubjectKind>().notNull(),
    subjectId: text('subject_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id'),
    taskId: text('task_id'),
    priorSafeDigest: text('prior_safe_digest'),
    finalRedactionEpoch: integer('final_redaction_epoch').notNull(),
    disposition: text('disposition').$type<DataLifecycleDisposition>().notNull(),
    erasureReasonClass: text('erasure_reason_class').notNull(),
    retentionPolicyDigest: text('retention_policy_digest').notNull(),
    holdSummary: text('hold_summary').notNull(),
    residueDisposition: text('residue_disposition').$type<DataLifecycleResidueDisposition>(),
    eventRef: text('event_ref')
      .notNull()
      .references(() => lifecycleEvents.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('lifecycle_tombstones_subject_idx').on(table.subjectKind, table.subjectId, table.createdAt, table.id),
    index('lifecycle_tombstones_event_ref_idx').on(table.eventRef),
    uniqueIndex('lifecycle_tombstones_case_uidx').on(table.caseId),
    uniqueIndex('lifecycle_tombstones_subject_workspace_uidx').on(
      table.subjectKind,
      table.subjectId,
      table.workspaceId
    ),
    check('lifecycle_tombstones_epoch_check', sql`${table.finalRedactionEpoch} > 0`),
    check('lifecycle_tombstones_disposition_check', sql`${table.disposition} IN ('retain', 'erase', 'tombstone')`),
    check(
      'lifecycle_tombstones_residue_check',
      sql`${table.residueDisposition} IS NULL OR ${table.residueDisposition} IN ('deleted', 'quarantined', 'retained_until', 'unknown')`
    ),
    digestCheck(table.retentionPolicyDigest, 'lifecycle_tombstones_retention_digest_check'),
    check(
      'lifecycle_tombstones_prior_digest_check',
      sql`${table.priorSafeDigest} IS NULL OR ${table.priorSafeDigest} ~ '^[a-f0-9]{64}$'`
    )
  ]
)

export const lifecycleResidue = pgTable(
  'lifecycle_residue',
  {
    id: text('id').primaryKey(),
    caseId: text('case_id')
      .notNull()
      .references(() => lifecycleCases.id, { onDelete: 'restrict' }),
    resourceKind: text('resource_kind').notNull(),
    resourceRef: text('resource_ref').notNull(),
    disposition: text('disposition').$type<DataLifecycleResidueDisposition>().notNull(),
    retainedUntil: timestamp('retained_until'),
    ownerRef: text('owner_ref'),
    policyDigest: text('policy_digest').notNull(),
    nextCheckAt: timestamp('next_check_at'),
    receiptDigest: text('receipt_digest'),
    requestIdempotencyKey: text('request_idempotency_key').notNull(),
    requestDigest: text('request_digest').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('lifecycle_residue_case_idx').on(table.caseId, table.createdAt, table.id),
    index('lifecycle_residue_disposition_idx').on(table.disposition, table.nextCheckAt, table.id),
    uniqueIndex('lifecycle_residue_resource_uidx').on(table.caseId, table.resourceKind, table.resourceRef),
    uniqueIndex('lifecycle_residue_request_uidx').on(
      table.caseId,
      table.requestIdempotencyKey,
      table.resourceKind,
      table.resourceRef
    ),
    uniqueIndex('lifecycle_residue_request_digest_uidx').on(
      table.caseId,
      table.requestDigest,
      table.resourceKind,
      table.resourceRef
    ),
    check(
      'lifecycle_residue_disposition_check',
      sql`${table.disposition} IN ('deleted', 'quarantined', 'retained_until', 'unknown')`
    ),
    check(
      'lifecycle_residue_retention_check',
      sql`${table.disposition} <> 'retained_until' OR (${table.retainedUntil} IS NOT NULL AND ${table.ownerRef} IS NOT NULL AND ${table.nextCheckAt} IS NOT NULL)`
    ),
    digestCheck(table.policyDigest, 'lifecycle_residue_policy_digest_check'),
    digestCheck(table.requestDigest, 'lifecycle_residue_request_digest_check'),
    check(
      'lifecycle_residue_receipt_digest_check',
      sql`${table.receiptDigest} IS NULL OR ${table.receiptDigest} ~ '^[a-f0-9]{64}$'`
    ),
    check(
      'lifecycle_residue_known_disposition_receipt_check',
      sql`${table.disposition} = 'unknown' OR ${table.receiptDigest} IS NOT NULL`
    )
  ]
)

export const lifecycleRevocations = pgTable(
  'lifecycle_revocations',
  {
    id: text('id').primaryKey(),
    caseId: text('case_id')
      .notNull()
      .references(() => lifecycleCases.id, { onDelete: 'restrict' }),
    resourceKind: text('resource_kind').notNull(),
    resourceRef: text('resource_ref').notNull(),
    credentialKind: text('credential_kind').notNull(),
    credentialRefDigest: text('credential_ref_digest').notNull(),
    status: text('status').default('revoked').notNull(),
    revokedAt: timestamp('revoked_at').notNull(),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    delegatedByUserId: text('delegated_by_user_id'),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('lifecycle_revocations_case_idx').on(table.caseId, table.createdAt, table.id),
    uniqueIndex('lifecycle_revocations_resource_uidx').on(
      table.caseId,
      table.resourceKind,
      table.resourceRef,
      table.credentialKind
    ),
    check('lifecycle_revocations_status_check', sql`${table.status} IN ('revoked', 'expired', 'failed')`),
    digestCheck(table.credentialRefDigest, 'lifecycle_revocations_credential_digest_check')
  ]
)

export type LifecycleCaseRow = typeof lifecycleCases.$inferSelect

export type LifecycleTransitionRow = typeof lifecycleTransitions.$inferSelect

export type LifecycleEventRow = typeof lifecycleEvents.$inferSelect

export type LifecycleHoldRow = typeof lifecycleHolds.$inferSelect

export type LifecycleExportManifestRow = typeof lifecycleExportManifests.$inferSelect

export type LifecycleErasureRow = typeof lifecycleErasures.$inferSelect

export type LifecycleTombstoneRow = typeof lifecycleTombstones.$inferSelect

export type LifecycleResidueRow = typeof lifecycleResidue.$inferSelect

export type LifecycleRevocationRow = typeof lifecycleRevocations.$inferSelect
