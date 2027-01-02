import {
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  check,
  foreignKey,
  boolean,
  bigint,
  unique
} from 'drizzle-orm/pg-core'
import type { ResourceClass } from '@kitman/core/resource-class'
import type { JsonValue } from '@kitman/core/runtime-type'
import { sql } from 'drizzle-orm'
import type {
  AgentEvent,
  CheckStall,
  CheckTests,
  RepositoryCheck,
  SelectedCheck,
  GateProof,
  HeldVerification,
  SkippedCheck,
  VerifyRequest,
  MeasureSpec,
  ResolveSpec,
  DeploySpec,
  DeployFile,
  DeployFiles,
  ReleasedDeploy,
  VersionsSpec,
  CompareSpec,
  DescribedSurfacesReading,
  ProfileChangeSpec,
  SurfacesSpec,
  ReleaseBuildSpec,
  TrainSpec,
  CommandLaunched,
  CommandRepository,
  ControlCommand,
  RunnerExecutionBackend,
  ReviewFindingFate,
  ReviewFindingFateEntry,
  ReviewFindingSeverity,
  RelationSuggestionSource,
  RelationSuggestionState,
  RelationSuggestionVerdict,
  RunClosureKind,
  RunDiffStatFile,
  RunDiffStatJobStatus,
  RunEvent,
  RunMessage,
  RunMessagePayload
} from '@kitman/core'
import type { RunnerHostCause } from '@kitman/core/runner-host-cause'
import type { RanOutOfMemory } from '@kitman/core/runner-size'
import { organizations, teams } from './better-auth'
import { changeRequests, missions, repoBindings, runnerReplicas, runs, stepAttempts, tasks } from './kitman'
import { similarImpressions } from './similar'
import { events } from './trigger-dispatch'

const immutableTimestamps = { createdAt: timestamp('created_at').defaultNow().notNull() }

export const runMessages = pgTable(
  'run_messages',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    rootRunId: text('root_run_id').notNull(),
    senderJson: jsonb('sender_json').$type<RunMessage['sender']>().notNull(),
    recipientJson: jsonb('recipient_json').$type<RunMessage['recipient']>().notNull(),
    type: text('type').$type<RunMessage['type']>().notNull(),
    streamKey: text('stream_key').notNull(),
    sequence: integer('sequence').notNull(),
    correlationId: text('correlation_id'),
    causationId: text('causation_id'),
    replyToMessageId: text('reply_to_message_id'),
    payloadSchemaJson: jsonb('payload_schema_json').$type<NonNullable<RunMessage['payloadSchema']>>(),
    payloadJson: jsonb('payload_json').$type<RunMessagePayload>().notNull(),
    delivery: text('delivery').$type<RunMessage['delivery']>().default('created').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    expiresAt: timestamp('expires_at'),
    ...immutableTimestamps
  },
  table => [
    uniqueIndex('run_messages_stream_idempotency_uidx').on(table.rootRunId, table.streamKey, table.idempotencyKey),
    uniqueIndex('run_messages_stream_sequence_uidx').on(table.rootRunId, table.streamKey, table.sequence)
  ]
)

export const runMessageObservations = pgTable(
  'run_message_observations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    messageId: text('message_id')
      .notNull()
      .references(() => runMessages.id, { onDelete: 'restrict' }),
    kind: text('kind').notNull(),
    actorJson: jsonb('actor_json').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [index('run_message_observations_message_created_idx').on(table.messageId, table.createdAt, table.id)]
)

export const runEvents = pgTable(
  'run_events',
  {
    id: text('id').primaryKey(),
    eventVersion: integer('event_version').default(1).notNull(),
    streamId: text('stream_id').notNull(),
    sequence: integer('sequence').notNull(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    subjectJson: jsonb('subject_json').notNull(),
    rootRunId: text('root_run_id').notNull(),
    type: text('type').notNull(),
    actorJson: jsonb('actor_json'),
    correlationId: text('correlation_id'),
    causationId: text('causation_id'),
    occurredAt: timestamp('occurred_at').notNull(),
    dataJson: jsonb('data_json').notNull(),
    ...immutableTimestamps
  },
  table => [
    index('run_events_root_sequence_idx').on(table.rootRunId, table.sequence, table.id),
    uniqueIndex('run_events_stream_sequence_uidx').on(table.streamId, table.sequence)
  ]
)

export const controlCommands = pgTable(
  'control_commands',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    targetJson: jsonb('target_json').$type<ControlCommand['target']>().notNull(),
    kind: text('kind').$type<ControlCommand['kind']>().notNull(),
    payloadJson: jsonb('payload_json').$type<ControlCommand['payload']>().notNull(),
    requestedByJson: jsonb('requested_by_json').$type<ControlCommand['requestedBy']>().notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    expectedResourceVersion: integer('expected_resource_version'),
    status: text('status').$type<ControlCommand['status']>().default('accepted').notNull(),
    rejectionJson: jsonb('rejection_json'),
    ...immutableTimestamps,
    appliedAt: timestamp('applied_at')
  },
  table => [
    // A target's commands, as listControlCommands reads them: by the target's kind and id, not the whole target_json.
    index('control_commands_workspace_target_created_idx').on(
      table.workspaceId,
      sql`(${table.targetJson}->>'kind')`,
      sql`(${table.targetJson}->>'id')`,
      table.createdAt,
      table.id
    ),
    uniqueIndex('control_commands_target_idempotency_uidx').on(table.workspaceId, table.idempotencyKey),
    check(
      'control_commands_status_check',
      sql`${table.status} IN ('accepted', 'queued', 'applied', 'rejected', 'expired', 'superseded')`
    )
  ]
)

export type WorkUnitKind = 'orchestration' | 'agent_step' | 'verification' | 'embedding'

export type WorkUnitStatus = 'active' | 'suspended' | 'completed' | 'failed' | 'canceled'

/** Every Work Unit and its lease. `active` is offered or leased; the other statuses are settled. */
export const workUnits = pgTable(
  'work_units',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    runId: text('run_id').references(() => runs.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<WorkUnitKind>().notNull(),
    /** The pool of a Runner's slots it takes, and whether other compute may run beside it. */
    resourceClass: text('resource_class').$type<ResourceClass>().default('io').notNull(),
    status: text('status').$type<WorkUnitStatus>().default('active').notNull(),
    payloadJson: jsonb('payload_json').$type<JsonValue>().default({}).notNull(),
    leaseOwnerId: text('lease_owner_id'),
    leaseRunnerReplicaId: text('lease_runner_replica_id'),
    leaseId: text('lease_id'),
    fencingToken: text('fencing_token'),
    capacitySlot: text('capacity_slot'),
    leaseExpiresAt: timestamp('lease_expires_at'),
    lastHeartbeatAt: timestamp('last_heartbeat_at'),
    claimIdempotencyKey: text('claim_idempotency_key'),
    leaseAttempt: integer('lease_attempt').default(0).notNull(),
    /** Releases in a row whose program crashed; a release without a crash resets it. */
    consecutiveCrashes: integer('consecutive_crashes').default(0).notNull(),
    /**
     * An orchestration's leases in a row, its latest included, with nothing recorded in the Run's journal. A lease given
     * back, or cut short as its Runner no longer serves the Work Unit, starts the count again.
     */
    unrecordedLeases: integer('unrecorded_leases').default(0).notNull(),
    /** An orchestration's claims in a row, however each lease ended, with nothing recorded in the Run's journal. */
    unrecordedClaims: integer('unrecorded_claims').default(0).notNull(),
    /** When the first of `unrecorded_claims` was made. */
    unrecordedSince: timestamp('unrecorded_since'),
    settledAt: timestamp('settled_at'),
    /** The cause on its own host its Runner reported failing it for: a retry fails the same way until a person fixes it. */
    hostCause: text('host_cause').$type<RunnerHostCause>(),
    /** The Runner that held it when it failed for `host_cause`. */
    hostRunnerId: text('host_runner_id'),
    /**
     * When idle Runners are woken for it: the next quota reset that gives an agent Step a choice back, or the end of a
     * fresh start's wait. A verification is not offered before it.
     */
    wakeAt: timestamp('wake_at'),
    /** The index in `StoredClaimRanks`. */
    claimRank: integer('claim_rank').default(0).notNull(),
    /**
     * How often an agent Step or a program ran out of memory, and with how much last; null while it never did. A Run's
     * resumed program keeps the raised memory with `times` reset to 0, so it still requires a Runner that gives more.
     */
    outOfMemoryJson: jsonb('out_of_memory_json').$type<RanOutOfMemory & { readonly times: number }>(),
    /** When it was recorded past its overdue bound while queued: it keeps its place among overdue work from then. */
    overdueSince: timestamp('overdue_since'),
    /** When the Run at the top of this Run's tree was created: a claim serves the oldest first. */
    rootRunCreatedAt: timestamp('root_run_created_at').defaultNow().notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [
    uniqueIndex('work_units_one_active_orchestration_per_run_uidx')
      .on(table.runId)
      .where(sql`${table.status} = 'active' AND ${table.kind} = 'orchestration'`),
    // A Runner's retried claim finds the lease it already holds by this key.
    index('work_units_claim_key_idx')
      .on(table.claimIdempotencyKey)
      .where(sql`${table.claimIdempotencyKey} IS NOT NULL`),
    index('work_units_claim_idx')
      .on(table.kind, table.teamId, table.claimRank, table.rootRunCreatedAt, table.createdAt)
      .where(sql`${table.status} = 'active'`),
    // A Runner of every Team claims by Workspace; without it that claim reads every Workspace's active Work Units.
    index('work_units_workspace_claim_idx')
      .on(table.workspaceId, table.claimRank, table.rootRunCreatedAt, table.createdAt, table.id)
      .where(sql`${table.status} = 'active'`),
    // The worker looks for expired leases every second, among the leased ones. Not on lease_expires_at, which every
    // heartbeat moves: an index on it makes each heartbeat write a new entry in every index rather than update in place.
    index('work_units_leased_idx')
      .on(table.createdAt)
      .where(sql`${table.status} = 'active' AND ${table.leaseId} IS NOT NULL`),
    // A claim reads each Workspace's throughput from the Work Units settled in the hours before.
    index('work_units_served_idx')
      .on(table.workspaceId, table.settledAt)
      .where(sql`${table.status} IN ('completed', 'failed')`),
    // The place shown for a queued Run puts work not yet recorded overdue behind the latest recorded in its Workspace.
    index('work_units_overdue_idx')
      .on(table.workspaceId, table.overdueSince)
      .where(sql`${table.status} = 'active' AND ${table.overdueSince} IS NOT NULL`),
    index('work_units_run_idx').on(table.runId),
    index('work_units_active_lease_replica_idx')
      .on(table.leaseRunnerReplicaId)
      .where(sql`${table.status} = 'active' AND ${table.leaseId} IS NOT NULL`),
    index('work_units_lease_replica_fk_idx')
      .on(table.leaseRunnerReplicaId)
      .where(sql`${table.leaseRunnerReplicaId} IS NOT NULL`),
    index('work_units_wake_idx')
      .on(table.wakeAt)
      .where(sql`${table.status} = 'active' AND ${table.wakeAt} IS NOT NULL`),
    index('work_units_embedding_idx')
      .on(table.createdAt)
      .where(sql`${table.status} = 'active' AND ${table.kind} = 'embedding'`),
    // Not the Work Unit's Workspace: a personal Runner its owner attached elsewhere leases there too.
    foreignKey({
      name: 'work_units_lease_replica_fkey',
      columns: [table.leaseRunnerReplicaId],
      foreignColumns: [runnerReplicas.id]
    }),
    check('work_units_kind_check', sql`${table.kind} IN ('orchestration', 'agent_step', 'verification', 'embedding')`),
    check('work_units_embedding_run_id_check', sql`(${table.kind} = 'embedding') = (${table.runId} IS NULL)`),
    check(
      'work_units_embedding_capacity_slot_check',
      sql`${table.kind} <> 'embedding' OR ${table.capacitySlot} IS NULL`
    ),
    check('work_units_resource_class_check', sql`${table.resourceClass} IN ('io', 'compute', 'exclusive')`),
    check('work_units_status_check', sql`${table.status} IN ('active', 'suspended', 'completed', 'failed', 'canceled')`)
  ]
)

/** An Activity's encoded Exit, recorded once per Run, name and attempt. */
export const runJournalActivities = pgTable(
  'run_journal_activities',
  {
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    attempt: integer('attempt').notNull(),
    exitJson: jsonb('exit_json').$type<JsonValue>().notNull(),
    ...immutableTimestamps
  },
  table => [primaryKey({ columns: [table.runId, table.name, table.attempt] })]
)

/** A deferred's encoded Exit; the primary key makes a second resolution fail. */
export const runJournalDeferreds = pgTable(
  'run_journal_deferreds',
  {
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    exitJson: jsonb('exit_json').$type<JsonValue>().notNull(),
    /** The resource a claim was granted, or a let-go's. */
    resource: text('resource'),
    /** The claim deferreds a let-go ended; none of them is granted again. */
    ends: text('ends').array(),
    ...immutableTimestamps
  },
  table => [primaryKey({ columns: [table.runId, table.name] })]
)

/** A durable clock: when it fires, the worker resolves `deferredName`. */
export const runJournalClocks = pgTable(
  'run_journal_clocks',
  {
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    deferredName: text('deferred_name').notNull(),
    firesAt: timestamp('fires_at').notNull(),
    firedAt: timestamp('fired_at'),
    ...immutableTimestamps
  },
  table => [
    primaryKey({ columns: [table.runId, table.name] }),
    index('run_journal_clocks_due_idx')
      .on(table.firesAt)
      .where(sql`${table.firedAt} IS NULL`)
  ]
)

/** An Event that settles a wait besides its own; `since` is an ISO time. */
export type EventWaitAlternative = {
  readonly event: string
  readonly filter?: JsonValue
  readonly since?: string
}

/** A program's `waitFor`: the first matching Event after `startedAt` resolves `deferredName`, else it times out. */
export const runEventWaits = pgTable(
  'run_event_waits',
  {
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    deferredName: text('deferred_name').notNull(),
    step: text('step').notNull(),
    /** A `waitFor` on `eventType`, or a `nextEvents` read whose `filterJson` names its types, correlation and cursor. */
    kind: text('kind').$type<'event' | 'next_events'>().notNull().default('event'),
    eventType: text('event_type').notNull(),
    filterJson: jsonb('filter_json').$type<JsonValue>(),
    /** Other Events that settle the wait too, each with its own filter and `since`. */
    orJson: jsonb('or_json').$type<readonly EventWaitAlternative[]>(),
    startedAt: timestamp('started_at').notNull(),
    timeoutAt: timestamp('timeout_at').notNull(),
    eventId: text('event_id').references(() => events.id, { onDelete: 'set null' }),
    settledAt: timestamp('settled_at'),
    ...immutableTimestamps
  },
  table => [
    primaryKey({ columns: [table.runId, table.deferredName] }),
    index('run_event_waits_open_type_idx')
      .on(table.eventType)
      .where(sql`${table.settledAt} IS NULL`),
    index('run_event_waits_open_timeout_idx')
      .on(table.timeoutAt)
      .where(sql`${table.settledAt} IS NULL`),
    check('run_event_waits_kind_chk', sql`${table.kind} IN ('event','next_events')`)
  ]
)

/**
 * A program's `converse` Step: an attended conversation the Run's starter claims with a lease, which no Runner takes.
 * Open until its Output or an end settles `deferredName`; an expired lease leaves it open to be claimed again.
 */
export const runConversations = pgTable(
  'run_conversations',
  {
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    deferredName: text('deferred_name').notNull(),
    step: text('step').notNull(),
    /** The Loop's own name for the Agent, and the Agent it resolved to. */
    role: text('role').notNull(),
    agentId: text('agent_id').notNull(),
    prompt: text('prompt').notNull(),
    outputSchemaJson: jsonb('output_schema_json').$type<JsonValue>().notNull(),
    grants: text('grants').array(),
    /** The live lease; a claim replaces it, so an older one is refused. */
    leaseId: text('lease_id'),
    /** Counts the claims, so each lease is told apart from the ones before it. */
    epoch: integer('epoch').default(0).notNull(),
    leaseExpiresAt: timestamp('lease_expires_at'),
    settledAt: timestamp('settled_at'),
    ...immutableTimestamps
  },
  table => [
    primaryKey({ columns: [table.runId, table.deferredName] }),
    uniqueIndex('run_conversations_lease_uidx').on(table.leaseId),
    index('run_conversations_open_idx')
      .on(table.runId)
      .where(sql`${table.settledAt} IS NULL`)
  ]
)

/**
 * A Run's hold on a shared resource, such as a deploy target, by name in its Workspace. A Run whose program died
 * without ending keeps its claims, with why, until another Run takes them over or a person releases them; a deleted
 * Run's claims go with it.
 */
export const resourceClaims = pgTable(
  'resource_claims',
  {
    workspaceId: text('workspace_id').notNull(),
    resource: text('resource').notNull(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** Set when the holder's program died without ending; the claim stays held for a takeover. */
    keptAt: timestamp('kept_at'),
    keptReason: text('kept_reason'),
    claimedAt: timestamp('claimed_at').notNull()
  },
  table => [
    primaryKey({ columns: [table.workspaceId, table.resource] }),
    index('resource_claims_run_idx').on(table.runId)
  ]
)

/**
 * A person holding a resource by hand: no Run gets it until they let it go, but for a Run claiming it for a
 * ChangeRequest they let through.
 */
export const resourceHolds = pgTable(
  'resource_holds',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    resource: text('resource').notNull(),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    reason: text('reason').notNull(),
    letThrough: text('let_through')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    heldAt: timestamp('held_at').notNull()
  },
  table => [primaryKey({ columns: [table.workspaceId, table.resource] })]
)

/** A Run waiting, with no Step running, for a held resource; the release that frees it grants it to the oldest. */
export const runClaimWaits = pgTable(
  'run_claim_waits',
  {
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    deferredName: text('deferred_name').notNull(),
    workspaceId: text('workspace_id').notNull(),
    resource: text('resource').notNull(),
    changeRequestId: text('change_request_id'),
    takeOver: boolean('take_over').notNull().default(false),
    /** What the claim shows the Run holding the resource, such as the head it would merge. */
    offerJson: jsonb('offer_json').$type<JsonValue>(),
    startedAt: timestamp('started_at').notNull(),
    settledAt: timestamp('settled_at'),
    ...immutableTimestamps
  },
  table => [
    primaryKey({ columns: [table.runId, table.deferredName] }),
    index('run_claim_waits_open_idx')
      .on(table.workspaceId, table.resource, table.startedAt)
      .where(sql`${table.settledAt} IS NULL`)
  ]
)

/** What one Event did to one program Loop: the Run it started, or why it started none. */
export const eventLoopStarts = pgTable(
  'event_loop_starts',
  {
    eventId: text('event_id').notNull(),
    // The Event's own, copied so a Team's newest starts read this table's index instead of scanning Events.
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id'),
    loopSlug: text('loop_slug').notNull(),
    runId: text('run_id').references(() => runs.id, { onDelete: 'set null' }),
    rejection: text('rejection'),
    ...immutableTimestamps
  },
  table => [
    primaryKey({ columns: [table.eventId, table.loopSlug] }),
    index('event_loop_starts_run_idx').on(table.runId),
    index('event_loop_starts_workspace_created_idx').on(table.workspaceId, table.createdAt),
    foreignKey({
      name: 'event_loop_starts_event_workspace_fkey',
      columns: [table.eventId, table.workspaceId],
      foreignColumns: [events.id, events.workspaceId]
    }).onDelete('cascade')
  ]
)

/** The control plane's hold on admitting new Runs: one row while held, none while open. */
export const admissionHolds = pgTable(
  'admission_holds',
  {
    scope: text('scope').primaryKey().default('control_plane'),
    reason: text('reason').notNull(),
    heldBy: text('held_by').notNull(),
    heldAt: timestamp('held_at').defaultNow().notNull()
  },
  table => [check('admission_holds_scope_chk', sql`${table.scope} = 'control_plane'`)]
)

/** A Task pickup the admission gate deferred, as its launch saw it; only pickup itself writes one. */
export type DeferredPickup = {
  readonly taskId: string
  readonly teamId: string
  readonly trigger: 'picked_up' | 'unblocked'
  readonly mover?: string
  readonly actor: { readonly type: 'human' | 'agent' | 'system'; readonly id: string }
}

/**
 * An Event's dispatch to what it starts, written as the Event is recorded, so `position` is recording order. A closed
 * admission gate queues it; the worker dispatches the queue in order once the hold is released.
 */
export const eventDispatches = pgTable(
  'event_dispatches',
  {
    eventId: text('event_id')
      .primaryKey()
      .references(() => events.id, { onDelete: 'cascade' }),
    position: bigint('position', { mode: 'number' }).notNull().generatedAlwaysAsIdentity(),
    queuedAt: timestamp('queued_at'),
    dispatchedAt: timestamp('dispatched_at'),
    pickupJson: jsonb('pickup_json').$type<DeferredPickup>(),
    ...immutableTimestamps
  },
  table => [
    index('event_dispatches_queue_idx')
      .on(table.position)
      .where(sql`${table.queuedAt} IS NOT NULL AND ${table.dispatchedAt} IS NULL`)
  ]
)

/** A Team turning one Loop's When Clause on or off; with no row, an opt-in clause is off and any other on. */
export const teamWhenClauses = pgTable(
  'team_when_clauses',
  {
    teamId: text('team_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    loopSlug: text('loop_slug').notNull(),
    eventType: text('event_type').notNull(),
    on: boolean('on').notNull(),
    changedByUserId: text('changed_by_user_id').notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [
    primaryKey({ columns: [table.teamId, table.loopSlug, table.eventType] }),
    foreignKey({
      name: 'team_when_clauses_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)

/**
 * An Input Default: values for a Loop's Input fields that the Workspace, a Team or a Project sets for every Run of it
 * there, or, with `whenClause`, for the Runs that When Clause starts; `off` stops that clause starting Runs there.
 */
export const loopInputDefaults = pgTable(
  'loop_input_defaults',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    missionId: text('mission_id').references(() => missions.id, { onDelete: 'cascade' }),
    loopSlug: text('loop_slug').notNull(),
    whenClause: text('when_clause'),
    valuesJson: jsonb('values_json').$type<{ readonly [field: string]: JsonValue }>().notNull(),
    off: boolean('off').default(false).notNull(),
    changedByUserId: text('changed_by_user_id').notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [
    unique('loop_input_defaults_scope_unique')
      .on(table.workspaceId, table.teamId, table.missionId, table.loopSlug, table.whenClause)
      .nullsNotDistinct(),
    index('loop_input_defaults_loop_idx').on(table.workspaceId, table.loopSlug),
    check('loop_input_defaults_one_layer_check', sql`${table.teamId} IS NULL OR ${table.missionId} IS NULL`),
    check('loop_input_defaults_off_check', sql`NOT ${table.off} OR ${table.whenClause} IS NOT NULL`)
  ]
)

const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' })

/** A document a Run stored in Kitman, such as a plan, findings or a conclusion; found by full-text search. */
export const runArtifacts = pgTable(
  'run_artifacts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** The Run lineage's root, so a Child Run's artifacts are found with its parent's. */
    rootRunId: text('root_run_id').notNull(),
    /** The Step that stored it; a replay stores nothing twice. */
    step: text('step').notNull(),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    text: text('text').notNull(),
    dataJson: jsonb('data_json').$type<JsonValue>(),
    /** The Run Files the artifact shows. */
    fileIds: text('file_ids')
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    search: tsvector('search')
      .notNull()
      .generatedAlwaysAs(
        (): ReturnType<typeof sql> =>
          sql`setweight(to_tsvector('english', ${runArtifacts.title}), 'A') || to_tsvector('english', ${runArtifacts.text})`
      ),
    ...immutableTimestamps
  },
  table => [
    uniqueIndex('run_artifacts_run_step_uidx').on(table.runId, table.step),
    index('run_artifacts_team_created_idx').on(table.teamId, table.createdAt),
    index('run_artifacts_root_run_idx').on(table.rootRunId),
    index('run_artifacts_search_idx').using('gin', table.search)
  ]
)

/** Searchable text rows extracted from `review-findings` artifacts, ordered by `ordinal` within each artifact. */
export const reviewFindingTexts = pgTable(
  'review_finding_texts',
  {
    artifactId: text('artifact_id')
      .notNull()
      .references(() => runArtifacts.id, { onDelete: 'cascade' }),
    findingId: text('finding_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    detail: text('detail').notNull(),
    search: tsvector('search')
      .notNull()
      .generatedAlwaysAs((): ReturnType<typeof sql> => sql`to_tsvector('english', ${reviewFindingTexts.detail})`)
  },
  table => [
    primaryKey({ columns: [table.artifactId, table.findingId] }),
    index('review_finding_texts_artifact_ordinal_idx').on(table.artifactId, table.ordinal),
    index('review_finding_texts_search_idx').using('gin', table.search),
    check('review_finding_texts_ordinal_check', sql`${table.ordinal} >= 0`)
  ]
)

export type RunFileMaker = 'program' | 'agent' | 'check'

export type RunFilePurpose = 'evidence' | 'checkpoint'

export type RunFileKind = 'image' | 'video' | 'html' | 'text' | 'other'

export type RunFileEncoding = 'zstd'

export type RunFileStatus = 'uploading' | 'available' | 'rejected' | 'refused' | 'removing' | 'removed' | 'expired'

/** An immutable file a Run keeps in object storage under `workspaces/<workspace>/runs/<run>/files/<id>`. */
export const runFiles = pgTable(
  'run_files',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    step: text('step').notNull(),
    stepAttemptId: text('step_attempt_id').references(() => stepAttempts.id, { onDelete: 'cascade' }),
    verificationId: text('verification_id').references(() => runVerifications.id, { onDelete: 'cascade' }),
    /** The verification's try that kept it, each of which names its files alike. */
    verificationAttempt: integer('verification_attempt'),
    madeBy: text('made_by').$type<RunFileMaker>().notNull(),
    purpose: text('purpose').$type<RunFilePurpose>().default('evidence').notNull(),
    name: text('name').notNull(),
    caption: text('caption'),
    contentType: text('content_type').notNull(),
    kind: text('kind').$type<RunFileKind>().notNull(),
    /** The stored object's bytes and digest, which the quota counts; `content_bytes` is what an encoded one holds. */
    byteSize: bigint('byte_size', { mode: 'number' }).notNull(),
    sha256: text('sha256').notNull(),
    encoding: text('encoding').$type<RunFileEncoding>(),
    contentBytes: bigint('content_bytes', { mode: 'number' }),
    status: text('status').$type<RunFileStatus>().notNull(),
    reason: text('reason'),
    refusedLimit: bigint('refused_limit', { mode: 'number' }),
    refusedActual: bigint('refused_actual', { mode: 'number' }),
    removedBy: text('removed_by'),
    removedAt: timestamp('removed_at'),
    objectKey: text('object_key').notNull(),
    uploadId: text('upload_id'),
    slotExpiresAt: timestamp('slot_expires_at').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [
    uniqueIndex('run_files_name_uidx')
      .on(
        table.runId,
        table.step,
        sql`coalesce(${table.stepAttemptId}, ${table.verificationId}, '')`,
        sql`coalesce(${table.verificationAttempt}, 1)`,
        table.name
      )
      .where(sql`${table.status} NOT IN ('refused', 'rejected')`),
    index('run_files_run_idx').on(table.runId),
    index('run_files_step_attempt_idx')
      .on(table.stepAttemptId)
      .where(sql`${table.stepAttemptId} IS NOT NULL`),
    index('run_files_verification_idx')
      .on(table.verificationId)
      .where(sql`${table.verificationId} IS NOT NULL`),
    index('run_files_workspace_run_idx').on(table.workspaceId, table.runId, table.createdAt),
    index('run_files_workspace_team_idx').on(table.workspaceId, table.teamId),
    index('run_files_workspace_task_idx').on(table.workspaceId, table.taskId),
    index('run_files_workspace_object_key_removing_idx')
      .on(table.workspaceId, table.objectKey)
      .where(sql`${table.status} = 'removing'`),
    index('run_files_workspace_slot_expires_idx').on(table.workspaceId, table.slotExpiresAt),
    check('run_files_made_by_check', sql`${table.madeBy} IN ('program', 'agent', 'check')`),
    check('run_files_purpose_check', sql`${table.purpose} IN ('evidence', 'checkpoint')`),
    check('run_files_kind_check', sql`${table.kind} IN ('image', 'video', 'html', 'text', 'other')`),
    check(
      'run_files_status_check',
      sql`${table.status} IN ('uploading', 'available', 'rejected', 'refused', 'removing', 'removed', 'expired')`
    ),
    check('run_files_byte_size_check', sql`${table.byteSize} >= 0`),
    check(
      'run_files_encoding_check',
      sql`(${table.encoding} IS NULL AND ${table.contentBytes} IS NULL) OR (${table.encoding} = 'zstd' AND ${table.contentBytes} >= 0)`
    )
  ]
)

/**
 * A Run File a Task keeps as evidence, linked, never copied: the Run that filed the Task made it. Retention and quota
 * pruning skip it while the Task is open.
 */
export const taskEvidence = pgTable(
  'task_evidence',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    runFileId: text('run_file_id')
      .notNull()
      .references(() => runFiles.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    /** Where the ticket listed it. */
    position: integer('position').notNull(),
    ...immutableTimestamps
  },
  table => [
    primaryKey({ columns: [table.taskId, table.runFileId] }),
    index('task_evidence_run_file_idx').on(table.runFileId)
  ]
)

/** A human's decision about a top-level Run; append-only, so earlier decisions stay in its history. */
export const runClosures = pgTable(
  'run_closures',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<RunClosureKind>().notNull(),
    reason: text('reason'),
    closedByUserId: text('closed_by_user_id').notNull(),
    ...immutableTimestamps
  },
  table => [
    index('run_closures_run_created_idx').on(table.runId, table.createdAt),
    check('run_closures_kind_check', sql`${table.kind} IN ('complete', 'abandoned')`),
    check('run_closures_reason_check', sql`char_length(${table.reason}) <= 2000`)
  ]
)

/** Each version of a Run's Intent, append-only: version 1 is seeded at admission, each amendment adds the next. */
export const runIntents = pgTable(
  'run_intents',
  {
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    intentJson: jsonb('intent_json').$type<JsonValue>().notNull(),
    change: text('change').notNull(),
    authorActorType: text('author_actor_type').notNull(),
    authorActorId: text('author_actor_id').notNull(),
    ...immutableTimestamps
  },
  table => [primaryKey({ columns: [table.runId, table.version] })]
)

/**
 * An agent Step whose Output was accepted, or a command that pushed to the Run's branch, with the evidence of that
 * moment, or why rules went unchecked.
 */
export const runBoundaries = pgTable(
  'run_boundaries',
  {
    /** The agent StepAttempt, or the `command` verification, whose change reached it. */
    stepAttemptId: text('step_attempt_id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    stepKey: text('step_key').notNull(),
    intentVersion: integer('intent_version'),
    evidenceJson: jsonb('evidence_json').$type<JsonValue>(),
    uncheckedReason: text('unchecked_reason'),
    ...immutableTimestamps
  },
  table => [index('run_boundaries_run_idx').on(table.runId, table.createdAt)]
)

/** What a check found against one of a Run's constraints. Its resolutions are append-only. */
export const driftReports = pgTable(
  'drift_reports',
  {
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** The Run's Workspace, so My Teams reads one Workspace's escalated reports rather than every Workspace's. */
    workspaceId: text('workspace_id').notNull(),
    constraintId: text('constraint_id').notNull(),
    constraintText: text('constraint_text').notNull(),
    kind: text('kind').notNull(),
    severity: text('severity').notNull(),
    intentVersion: integer('intent_version').notNull(),
    citedPathsJson: jsonb('cited_paths_json').$type<readonly string[]>().notNull(),
    truncated: boolean('truncated').notNull(),
    status: text('status').notNull(),
    ...immutableTimestamps
  },
  table => [
    primaryKey({ columns: [table.runId, table.constraintId] }),
    index('drift_reports_workspace_status_idx').on(table.workspaceId, table.status)
  ]
)

export const driftReportResolutions = pgTable(
  'drift_report_resolutions',
  {
    runId: text('run_id').notNull(),
    constraintId: text('constraint_id').notNull(),
    sequence: integer('sequence').notNull(),
    status: text('status').notNull(),
    intentVersion: integer('intent_version').notNull(),
    reason: text('reason'),
    actorType: text('actor_type'),
    actorId: text('actor_id'),
    at: timestamp('at').notNull()
  },
  table => [
    primaryKey({ columns: [table.runId, table.constraintId, table.sequence] }),
    foreignKey({
      columns: [table.runId, table.constraintId],
      foreignColumns: [driftReports.runId, driftReports.constraintId]
    }).onDelete('cascade')
  ]
)

/**
 * A `judge` StepAttempt's Judgement of a Run's semantic constraints, or at the finish of its goal and doneWhen too. At
 * most one runs and one waits per Run; the waiting one is judged on the newest evidence when it starts.
 */
export const runJudgements = pgTable(
  'run_judgements',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    final: boolean('final').notNull(),
    status: text('status').$type<'queued' | 'running' | 'judged' | 'skipped'>().notNull(),
    stepAttemptId: text('step_attempt_id'),
    /** The boundary whose evidence the judge was shown. */
    boundaryStepAttemptId: text('boundary_step_attempt_id'),
    intentVersion: integer('intent_version'),
    readingJson: jsonb('reading_json').$type<JsonValue>(),
    skipReason: text('skip_reason'),
    settledAt: timestamp('settled_at'),
    ...immutableTimestamps
  },
  table => [
    index('run_judgements_run_idx').on(table.runId, table.createdAt),
    uniqueIndex('run_judgements_running_uidx')
      .on(table.runId)
      .where(sql`${table.status} = 'running'`),
    uniqueIndex('run_judgements_queued_uidx')
      .on(table.runId)
      .where(sql`${table.status} = 'queued'`),
    uniqueIndex('run_judgements_step_attempt_uidx').on(table.stepAttemptId),
    check('run_judgements_status_check', sql`${table.status} IN ('queued', 'running', 'judged', 'skipped')`)
  ]
)

/** A program's `verify` Step: the checks to run at a revision, leased as the Work Unit of the same id. */
export const runVerifications = pgTable(
  'run_verifications',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    repoBindingId: text('repo_binding_id')
      .notNull()
      .references(() => repoBindings.id, { onDelete: 'cascade' }),
    step: text('step').notNull(),
    deferredName: text('deferred_name').notNull(),
    revision: text('revision').notNull(),
    /** The checks to run, selected from the base's Repository Profile once its Runner has read it. */
    checksJson: jsonb('checks_json').$type<readonly SelectedCheck[]>().notNull(),
    /** The checks Kitman left out of `checksJson` for the files the change touched. */
    skippedJson: jsonb('skipped_json').$type<readonly SkippedCheck[]>(),
    /** Every check of the Repository Profile its Runner read at the base, which pipeline and target reads go by. */
    profileChecksJson: jsonb('profile_checks_json').$type<readonly RepositoryCheck[]>(),
    /** The branch and commit its Runner read that Repository Profile at; null before Runners reported them. */
    profileBranch: text('profile_branch'),
    profileRevision: text('profile_revision'),
    /** What a `verify` asked for, which its checks are selected by once its Runner has read the Repository Profile. */
    requestJson: jsonb('request_json').$type<VerifyRequest>(),
    /** A `measure` Step's benchmark, which it runs in place of checks. */
    measureJson: jsonb('measure_json').$type<MeasureSpec>(),
    /** A `resolveRevisions` Step's revisions, which it resolves to commits in place of checks. */
    resolveJson: jsonb('resolve_json').$type<ResolveSpec>(),
    /** A `deploy` Step's tag, which it deploys with the repository's `deploy` command in place of checks. */
    deployJson: jsonb('deploy_json').$type<DeploySpec>(),
    /**
     * When a Runner that may not run the deploy script found it; from then only the Run owner's personal Runner is offered
     * it, unless its Deploy Target names Runners.
     */
    deployScriptFoundAt: timestamp('deploy_script_found_at'),
    /** What a deploy to a target that names Runners runs from, its tags at the commits their Releases recorded; null for any other. */
    releasedJson: jsonb('released_json').$type<ReleasedDeploy>(),
    /** Its target's deploy files at the tag that supplies the script, as the forge gave them; null until Kitman read them. */
    deployFilesJson: jsonb('deploy_files_json').$type<DeployFiles>(),
    /** A `versions` Step's request, which reads the repository's tags for the next version in place of checks. */
    versionsJson: jsonb('versions_json').$type<VersionsSpec>(),
    /** A `compare` Step's revisions, whose histories it reads in place of checks. */
    compareJson: jsonb('compare_json').$type<CompareSpec>(),
    /** What a `surfaces`, `changedSurfaces` or `deletedFiles` Step reads in place of checks. */
    surfacesJson: jsonb('surfaces_json').$type<SurfacesSpec>(),
    /** The Surfaces a `surfaces` Step's Runner read, with the definitions a Step given one of them is held to. */
    surfacesReadJson: jsonb('surfaces_read_json').$type<DescribedSurfacesReading>(),
    /** A `profileChange` Step's revisions, between which it reads the Repository Profile's difference in place of checks. */
    profileChangeJson: jsonb('profile_change_json').$type<ProfileChangeSpec>(),
    /** A `releaseBuild` Step's tag, whose commit and platforms it reads in place of checks. */
    releaseBuildJson: jsonb('release_build_json').$type<ReleaseBuildSpec>(),
    /** A `buildTrain` Step's heads, which it merges and pushes as one branch in place of checks. */
    trainJson: jsonb('train_json').$type<TrainSpec>(),
    /** A `command` Step's request, which runs one Repository Command in place of checks. */
    commandJson: jsonb('command_json').$type<CommandLaunched>(),
    /** The finished commit of its command or train the forge refused, kept to be pushed once a person has answered. */
    heldWorkJson: jsonb('held_work_json').$type<HeldVerification>(),
    /** The further repositories its command may use, as the default branch's Repository Profile lists them. */
    repositoriesJson: jsonb('repositories_json').$type<readonly CommandRepository[]>(),
    /** A check whose evidence at the tree failed runs again, and its new evidence replaces the failure. */
    rerunFailed: boolean('rerun_failed').default(false).notNull(),
    /** How often it ran out of memory, and what of it did last; null while it never did. */
    outOfMemoryJson: jsonb('out_of_memory_json').$type<RanOutOfMemory & { readonly times: number }>(),
    status: text('status').$type<'waiting' | 'completed' | 'failed' | 'canceled'>().default('waiting').notNull(),
    attempt: integer('attempt').default(1).notNull(),
    /** What its Runner said its commands ran in; null from one that does not say. */
    ranIn: text('ran_in').$type<RunnerExecutionBackend>(),
    /** Each check its Runner ended as stalled, oldest first. */
    stallsJson: jsonb('stalls_json').$type<readonly CheckStall[]>().default([]).notNull(),
    /** When its Run last resumed it after it failed: its earlier stalls and results no longer count. */
    resumedAt: timestamp('resumed_at'),
    treeFingerprint: text('tree_fingerprint'),
    baselineTreeFingerprint: text('baseline_tree_fingerprint'),
    /** The target branch's head when its Runner checked it out, which its checks that read the target ran against. */
    targetHead: text('target_head'),
    /** The pipeline that proved its tree, and the checks that then did not run again. */
    proofJson: jsonb('proof_json').$type<GateProof>(),
    /** The Step's result as the program received it. */
    resultJson: jsonb('result_json').$type<JsonValue>(),
    failureSummary: text('failure_summary'),
    completedAt: timestamp('completed_at'),
    ...immutableTimestamps,
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [
    uniqueIndex('run_verifications_run_deferred_uidx').on(table.runId, table.deferredName),
    index('run_verifications_workspace_claim_idx')
      .on(table.workspaceId, table.createdAt, table.id)
      .where(sql`${table.status} = 'waiting'`),
    index('run_verifications_repo_binding_idx').on(table.repoBindingId),
    index('run_verifications_repo_profile_idx')
      .on(table.repoBindingId, table.createdAt)
      .where(sql`${table.profileChecksJson} IS NOT NULL`),
    check('run_verifications_status_check', sql`${table.status} IN ('waiting', 'completed', 'failed', 'canceled')`)
  ]
)

/** The deploy files a person last approved for a Deploy Target that names Runners; its Secrets go only to a deploy that matches. */
export const deployApprovals = pgTable(
  'deploy_approvals',
  {
    repoBindingId: text('repo_binding_id')
      .notNull()
      .references(() => repoBindings.id, { onDelete: 'cascade' }),
    target: text('target').notNull(),
    workspaceId: text('workspace_id').notNull(),
    tag: text('tag').notNull(),
    revision: text('revision').notNull(),
    filesJson: jsonb('files_json').$type<readonly DeployFile[]>().notNull(),
    /** The deploy it was asked for, the only one it lets run when a hash could not be read. */
    verificationId: text('verification_id').notNull(),
    questionId: text('question_id').notNull(),
    approvedByUserId: text('approved_by_user_id').notNull(),
    approvedAt: timestamp('approved_at').notNull()
  },
  table => [primaryKey({ name: 'deploy_approvals_pkey', columns: [table.repoBindingId, table.target] })]
)

/**
 * The last checkpoint of an agent StepAttempt: its workspace on a hidden ref of the forge and its Harness session
 * as a checkpoint Run File. Deleted, with both, once the Run settles.
 */
export const stepAttemptCheckpoints = pgTable(
  'step_attempt_checkpoints',
  {
    stepAttemptId: text('step_attempt_id')
      .primaryKey()
      .references(() => stepAttempts.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    stepKey: text('step_key').notNull(),
    attempt: integer('attempt').notNull(),
    repoBindingId: text('repo_binding_id').references(() => repoBindings.id, { onDelete: 'cascade' }),
    ref: text('ref'),
    /** The checkpoint commit; its parent is the HEAD the agent had. */
    revision: text('revision'),
    harness: text('harness'),
    sessionId: text('session_id'),
    /** The session file's name in the Harness's session location. */
    sessionName: text('session_name'),
    sessionFileId: text('session_file_id').references(() => runFiles.id, { onDelete: 'set null' }),
    ...immutableTimestamps,
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [
    index('step_attempt_checkpoints_run_idx').on(table.runId, table.stepKey, table.attempt),
    index('step_attempt_checkpoints_repo_binding_idx')
      .on(table.repoBindingId)
      .where(sql`${table.repoBindingId} IS NOT NULL`),
    index('step_attempt_checkpoints_session_file_idx')
      .on(table.sessionFileId)
      .where(sql`${table.sessionFileId} IS NOT NULL`)
  ]
)

/** One check's result at a tree: evidence for every revision of the repository with that tree. */
export const verificationEvidence = pgTable(
  'verification_evidence',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    repoBindingId: text('repo_binding_id')
      .notNull()
      .references(() => repoBindings.id, { onDelete: 'cascade' }),
    treeFingerprint: text('tree_fingerprint').notNull(),
    revision: text('revision').notNull(),
    name: text('name').notNull(),
    command: text('command').notNull(),
    /** Where the check ran, relative to the checkout; empty at its root. */
    workingDirectory: text('working_directory').notNull().default(''),
    status: text('status').$type<'passed' | 'failed'>().notNull(),
    exitCode: integer('exit_code'),
    durationMs: integer('duration_ms').notNull(),
    outputTail: text('output_tail').notNull(),
    verificationId: text('verification_id').references(() => runVerifications.id, { onDelete: 'set null' }),
    /** The Run Files the check kept, under that verification. */
    fileIds: text('file_ids')
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    /** What the check's JUnit reports said of its tests; absent from older Runners. */
    testsJson: jsonb('tests_json').$type<CheckTests>(),
    /** A digest of how the checkout was set up for the check; absent from older Runners. */
    setupDigest: text('setup_digest'),
    /** What the check found holds only for the target it read, so each verification that ran it has a row of its own. */
    readsTarget: boolean('reads_target').notNull().default(false),
    /** The head of the target branch such a check read; absent from older Runners. */
    targetHead: text('target_head'),
    ...immutableTimestamps
  },
  table => [
    uniqueIndex('verification_evidence_tree_check_uidx')
      .on(table.repoBindingId, table.treeFingerprint, table.name, table.command, table.workingDirectory)
      .where(sql`${table.readsTarget} = false`),
    index('verification_evidence_repo_tree_idx').on(table.repoBindingId, table.treeFingerprint),
    index('verification_evidence_verification_idx')
      .on(table.verificationId)
      .where(sql`${table.verificationId} IS NOT NULL`),
    check('verification_evidence_status_check', sql`${table.status} IN ('passed', 'failed')`)
  ]
)

/** A StepAttempt's agent session: one AgentEvent per sequence number, redacted when written (ADR-0073). */
export const transcriptEntries = pgTable(
  'transcript_entries',
  {
    stepAttemptId: text('step_attempt_id')
      .notNull()
      .references(() => stepAttempts.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),
    /** Sequence assigned by the Runner; null for server-recorded entries such as `terminal_opened`. */
    runnerSequence: integer('runner_sequence'),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    eventJson: jsonb('event_json').$type<AgentEvent>().notNull(),
    /** Whose words a steer or an answer carries, so erasing them removes those words. */
    authorUserId: text('author_user_id'),
    ...immutableTimestamps
  },
  table => [
    primaryKey({ columns: [table.stepAttemptId, table.sequence] }),
    uniqueIndex('transcript_entries_runner_sequence_idx')
      .on(table.stepAttemptId, table.runnerSequence)
      .where(sql`${table.runnerSequence} IS NOT NULL`),
    index('transcript_entries_run_idx').on(table.runId),
    index('transcript_entries_workspace_created_idx').on(table.workspaceId, table.createdAt),
    index('transcript_entries_author_idx')
      .on(table.authorUserId)
      .where(sql`${table.authorUserId} IS NOT NULL`),
    check('transcript_entries_sequence_check', sql`${table.sequence} >= 1`)
  ]
)

/** A Workspace that keeps Transcripts for fewer days than their Runs; without a row, each lasts as its Run. */
export const workspaceTranscriptSettings = pgTable(
  'workspace_transcript_settings',
  {
    workspaceId: text('workspace_id').primaryKey(),
    retentionDays: integer('retention_days').notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [check('workspace_transcript_settings_retention_check', sql`${table.retentionDays} >= 1`)]
)

/** Each Review finding, keyed by its lineage and finding id, linked to its raising attempts and fate history. */
export const reviewFindings = pgTable(
  'review_findings',
  {
    reviewLineage: text('review_lineage').notNull(),
    findingId: text('finding_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    reviewRunId: text('review_run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    changeRequestId: text('change_request_id').references(() => changeRequests.id, { onDelete: 'set null' }),
    raisedBy: text('raised_by').array().notNull(),
    seats: text('seats').array().notNull(),
    severity: text('severity').$type<ReviewFindingSeverity>().notNull(),
    blocking: boolean('blocking').notNull(),
    fate: text('fate').$type<ReviewFindingFate>().notNull(),
    fateHistoryJson: jsonb('fate_history_json').$type<readonly ReviewFindingFateEntry[]>().notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [
    primaryKey({ columns: [table.reviewLineage, table.findingId] }),
    index('review_findings_review_run_idx').on(table.reviewRunId, table.findingId),
    index('review_findings_change_request_idx').on(table.changeRequestId, table.reviewLineage, table.findingId),
    index('review_findings_workspace_lineage_idx').on(table.workspaceId, table.reviewLineage),
    check('review_findings_severity_check', sql`${table.severity} IN ('blocker', 'major', 'minor')`),
    check(
      'review_findings_fate_check',
      sql`${table.fate} IN ('open', 'fixed', 'changed', 'still_there', 'dismissed', 'out_of_scope', 'merged_unfixed', 'abandoned')`
    ),
    check('review_findings_fate_history_array_check', sql`jsonb_typeof(${table.fateHistoryJson}) = 'array'`)
  ]
)

/** A Run's diff stat against its base at one head SHA it reached (ADR-0145 / KIT-818). */
export const runDiffStats = pgTable(
  'run_diff_stats',
  {
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    baseSha: text('base_sha').notNull(),
    headSha: text('head_sha').notNull(),
    filesJson: jsonb('files_json').$type<readonly RunDiffStatFile[]>().notNull(),
    complete: boolean('complete').notNull(),
    at: timestamp('at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    primaryKey({ columns: [table.runId, table.headSha] }),
    check('run_diff_stats_files_array_check', sql`jsonb_typeof(${table.filesJson}) = 'array'`)
  ]
)

/** Suggested duplicate/related Task candidates surfaced for a person to judge (KIT-885). */
export const relationSuggestions = pgTable(
  'relation_suggestions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    candidateTaskId: text('candidate_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    source: text('source').$type<RelationSuggestionSource>().notNull(),
    runId: text('run_id').references(() => runs.id, { onDelete: 'set null' }),
    step: text('step'),
    verdict: text('verdict').$type<RelationSuggestionVerdict>(),
    reason: text('reason'),
    state: text('state').$type<RelationSuggestionState>().notNull().default('open'),
    decidedBy: text('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    impressionId: text('impression_id').references(() => similarImpressions.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    uniqueIndex('relation_suggestions_task_candidate_uidx').on(table.taskId, table.candidateTaskId),
    index('relation_suggestions_task_state_idx').on(table.taskId, table.state),
    index('relation_suggestions_candidate_idx').on(table.candidateTaskId),
    index('relation_suggestions_workspace_idx').on(table.workspaceId),
    index('relation_suggestions_impression_idx').on(table.impressionId),
    check('relation_suggestions_not_self_check', sql`${table.taskId} <> ${table.candidateTaskId}`),
    check('relation_suggestions_source_check', sql`${table.source} IN ('similar', 'run')`),
    check(
      'relation_suggestions_verdict_check',
      sql`${table.verdict} IS NULL OR ${table.verdict} IN ('duplicate_of', 'related', 'distinct')`
    ),
    check('relation_suggestions_state_check', sql`${table.state} IN ('open', 'accepted', 'dismissed')`)
  ]
)

/** Durable queue of diff stat reads keyed by `(run_id, head_sha)`. */
export const runDiffStatJobs = pgTable(
  'run_diff_stat_jobs',
  {
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    headSha: text('head_sha').notNull(),
    changeRequestId: text('change_request_id').references(() => changeRequests.id, { onDelete: 'set null' }),
    status: text('status').$type<RunDiffStatJobStatus>().notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    enqueuedAt: timestamp('enqueued_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    primaryKey({ columns: [table.runId, table.headSha] }),
    index('run_diff_stat_jobs_pending_idx')
      .on(table.status, table.enqueuedAt)
      .where(sql`${table.status} = 'pending'`),
    index('run_diff_stat_jobs_running_lease_idx')
      .on(table.lockedUntil)
      .where(sql`${table.status} = 'running'`),
    check('run_diff_stat_jobs_status_check', sql`${table.status} IN ('pending', 'running', 'done', 'failed')`)
  ]
)

export const runTables = {
  runMessages,
  runMessageObservations,
  runEvents,
  controlCommands
} as const

export type RunMessageRow = typeof runMessages.$inferSelect

export type RunEventRow = typeof runEvents.$inferSelect

export type ControlCommandRow = typeof controlCommands.$inferSelect

// Keep the imports above type-only and make the contract shapes discoverable to schema consumers.
export type RunRows = {
  message: RunMessage
  event: RunEvent
  control: ControlCommand
}
