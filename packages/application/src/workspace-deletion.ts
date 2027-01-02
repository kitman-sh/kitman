import { canonicalSha256, createId } from '@kitman/core'
import * as schema from '@kitman/db'
import {
  agentHosts,
  agents,
  lifecycleCases,
  lifecycleHolds,
  lifecycleResidue,
  lifecycleTombstones,
  organizations,
  runnerReplicas,
  runners,
  runnerWorkspaceAttachments,
  sessions,
  workUnits
} from '@kitman/db'
import { and, asc, eq, inArray, is, ne, sql } from 'drizzle-orm'
import { getTableConfig, PgTable, type PgColumn } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { KitmanDbValue } from './db'
import { appendLifecycleTransition, lifecycleActorFields, type LifecycleActor } from './lifecycle-transition'
import { noLease } from './program-run/shared'
import { lockRuns, recordRunDisplays } from './run-display-record'
import { recordRunnerReachChange } from './runner-reach'
import { disposalResidueKind, disposalResidueRef, markScopeForDisposal } from './workspace-storage'

/**
 * What deleting a Workspace keeps. Every other table's rows of the Workspace are erased: those with its id in
 * `workspace_id` or `organization_id` directly, and the rest through a cascading foreign key to an erased row.
 */
const retained = {
  audit_events: 'The audit trail, with the deletion itself, outlives the Workspace.',
  lifecycle_cases: 'The lifecycle record, with the erased case that records this deletion.',
  lifecycle_transitions: 'Part of the lifecycle record.',
  lifecycle_events: 'Part of the lifecycle record.',
  lifecycle_outbox: 'Part of the lifecycle record.',
  lifecycle_holds: 'Part of the lifecycle record; an active hold refuses the deletion.',
  lifecycle_export_manifests: 'Part of the lifecycle record.',
  lifecycle_erasures: 'Part of the lifecycle record.',
  lifecycle_tombstones: 'Part of the lifecycle record; the tombstone shows the Workspace was erased.',
  lifecycle_residue: 'Part of the lifecycle record; tracks the stored objects still to delete.',
  lifecycle_revocations: 'Part of the lifecycle record.',
  storage_disposals: 'The stored objects queued for deletion; the worker removes each entry once its object is gone.'
} as const satisfies Record<string, string>

/** Tables that hold no Workspace's rows, so deleting one leaves them as they are. */
const shared = {
  users: 'People outlive the Workspaces they belonged to.',
  accounts: "A person's sign-in accounts.",
  sessions: "A person's sessions; one with the Workspace active loses it.",
  verifications: 'Sign-in verification codes.',
  jwkss: 'The signing keys of Kitman itself.',
  user_agent_preferences: "A person's own Harness preferences.",
  push_subscriptions: "A person's push endpoints.",
  agents: "Agent identities belong to a person; the Workspace's Runners' identities are revoked.",
  agent_hosts: "Agent hosts belong to a person; the Workspace's Runners' hosts are revoked.",
  agent_capability_grants: "Grants to a person's agent identities.",
  approval_requests: "Approvals asked of a person's agent identities.",
  oauth_clients: 'OAuth clients of Kitman and its people.',
  oauth_access_tokens: 'OAuth tokens of people.',
  oauth_refresh_tokens: 'OAuth tokens of people.',
  oauth_consents: "People's OAuth consents.",
  oauth_resources: 'OAuth resources of Kitman.',
  oauth_client_resources: 'OAuth resources of Kitman.',
  oauth_client_assertions: 'OAuth client assertions.',
  kit_bundles: 'Content-addressed Kit bundles, shared by every Workspace that installs one.',
  npm_kit_versions: 'Kit versions published to npm, shared by every Workspace.',
  shipped_kits: 'The Kits Kitman ships, shared by every Workspace.',
  admission_holds: "The control plane's hold on admitting new Runs, which no Workspace owns.",
  kitman_feedback: "Feedback sent to Kitman is Kitman's, filed as a Task in its own Workspace.",
  feedback_fingerprints: "Kitman's fold of its Feedback bugs into Tasks in its own Workspace.",
  feedback_sender_keys:
    'A random key, never derived from the Workspace, that its Feedback still pending is forwarded under.'
} as const satisfies Record<string, string>

/** Foreign keys from kept rows to erased ones that the deletion clears first, as `table.column`. */
const detached = new Set(['lifecycle_cases.team_id'])

type Table = PgTable

type ErasedStep = { readonly table: string; readonly where: PgColumn; readonly source: Table }

const exported: readonly unknown[] = Object.values(schema)

const tablesByName = new Map<string, Table>(
  exported.flatMap(value => (is(value, PgTable) ? [[getTableConfig(value).name, value] as const] : []))
)

const references = (table: Table) =>
  getTableConfig(table).foreignKeys.map(foreignKey => {
    const reference = foreignKey.reference()

    return {
      columns: reference.columns.map(column => column.name),
      foreign: getTableConfig(reference.foreignTable).name,
      onDelete: foreignKey.onDelete ?? 'no action'
    }
  })

const workspaceColumn = (table: Table) => {
  const config = getTableConfig(table)

  if (config.name === 'organizations') return config.columns.find(column => column.name === 'id')

  return config.columns.find(column => column.name === 'workspace_id' || column.name === 'organization_id')
}

const isKept = (name: string) => name in retained || name in shared

const direct = [...tablesByName].flatMap(([name, table]) => {
  const where = isKept(name) ? undefined : workspaceColumn(table)

  return where === undefined ? [] : [{ table: name, where, source: table } satisfies ErasedStep]
})

const erased = new Set(direct.map(step => step.table))

// Tables with no Workspace column are erased with a parent they cascade from.
for (let grew = true; grew;) {
  grew = false

  for (const [name, table] of tablesByName)
    if (
      !isKept(name) &&
      !erased.has(name) &&
      references(table).some(reference => reference.onDelete === 'cascade' && erased.has(reference.foreign))
    ) {
      erased.add(name)
      grew = true
    }
}

const isSoft = (onDelete: string) => onDelete === 'cascade' || onDelete === 'set null'

/** Erases children before the rows they reference, and the Workspace itself last. */
const ordered = (steps: readonly ErasedStep[]) => {
  const left = new Map(steps.map(step => [step.table, step]))

  const parentsOf = (step: ErasedStep, setNull: boolean) =>
    new Set(
      references(step.source).flatMap(reference =>
        reference.foreign !== step.table &&
        left.has(reference.foreign) &&
        (setNull || reference.onDelete !== 'set null')
          ? [reference.foreign]
          : []
      )
    )

  // A cycle, such as a Mission's gate Task, is broken only where erasing the parent first sets the reference null.
  const readyBy = (setNull: boolean) =>
    [...left.values()].find(step =>
      [...left.values()].every(other => other === step || !parentsOf(other, setNull).has(step.table))
    )

  const order: ErasedStep[] = []

  while (left.size > 0) {
    const ready = readyBy(true) ?? readyBy(false)

    if (ready === undefined)
      throw new Error(`Workspace erasure has a foreign key cycle among ${[...left.keys()].join(', ')}`)

    order.push(ready)
    left.delete(ready.table)
  }

  return [
    ...order.filter(step => step.table !== 'organizations'),
    ...order.filter(step => step.table === 'organizations')
  ]
}

/** The tables a Workspace's deletion erases directly, in the order it erases them. */
export const workspaceErasureOrder: readonly ErasedStep[] = ordered(direct)

/**
 * The erased tables whose Workspace column has no foreign key to `organizations`. A trigger on each refuses a row for a
 * deleted Workspace and waits on the erasure of one being deleted, so a write racing the deletion leaves no orphan.
 */
export const workspaceFencedColumns = direct
  .flatMap(step =>
    step.table === 'organizations' ||
    references(step.source).some(
      reference => reference.foreign === 'organizations' && reference.columns.includes(step.where.name)
    )
      ? []
      : [{ table: step.table, column: step.where.name }]
  )
  .sort((left, right) => left.table.localeCompare(right.table))

const keptReferences = [...tablesByName].flatMap(([name, table]) =>
  isKept(name)
    ? references(table)
        .filter(
          reference =>
            erased.has(reference.foreign) &&
            !isSoft(reference.onDelete) &&
            // A key with any column cleared references nothing.
            !reference.columns.some(column => detached.has(`${name}.${column}`))
        )
        .map(reference => `${name}.${reference.columns.join(',')} -> ${reference.foreign}`)
    : []
)

/** The stated rule for every table, and what would break it. */
export const workspaceDataRules = {
  retained,
  shared,
  erased: [...erased].sort(),
  /** Kept tables that no longer exist. */
  unruled: Object.keys({ ...retained, ...shared }).filter(name => !tablesByName.has(name)),
  /** Tables neither kept nor reachable from the Workspace, whose rows deletion would orphan. */
  unreachable: [...tablesByName.keys()].filter(name => !isKept(name) && !erased.has(name)).sort(),
  /** Keys from kept rows to erased ones that would refuse the erasure. */
  blockingReferences: keptReferences
}

/** The digest of the rules a deletion followed, recorded on its lifecycle case. */
export const workspaceDataPolicyDigest = canonicalSha256({
  retained,
  shared,
  erased: workspaceDataRules.erased
})

export class WorkspaceUnderHold extends Schema.TaggedError<WorkspaceUnderHold>()('WorkspaceUnderHold', {}) {
  override get message() {
    return "A legal hold keeps this Workspace's data, so it cannot be deleted until the hold is released"
  }
}

export class WorkspaceGone extends Schema.TaggedError<WorkspaceGone>()('WorkspaceGone', {}) {
  override get message() {
    return 'Workspace not found'
  }
}

/**
 * Deletes a Workspace in one transaction: erases its rows by `workspaceDataRules`, revokes its Runners' identities,
 * queues its stored objects for deletion, and records the deletion as an erased lifecycle case with a tombstone.
 */
export const eraseWorkspace = (
  db: KitmanDbValue,
  input: { readonly workspaceId: string; readonly actor: LifecycleActor; readonly now: Date }
) =>
  db.transaction(tx =>
    Effect.gen(function* () {
      const { workspaceId, now } = input

      const [workspace] = yield* tx
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, workspaceId))
        .for('update')

      if (workspace === undefined) return yield* new WorkspaceGone()

      // Lets its append-only records' triggers allow their deletion in this transaction only.
      yield* tx.execute(sql`select set_config('kitman.erasing_workspace', ${workspaceId}, true)`)

      // Waits out a hold being opened on one of its cases, which holds that case's row until it commits.
      yield* tx
        .select({ id: lifecycleCases.id })
        .from(lifecycleCases)
        .where(eq(lifecycleCases.workspaceId, workspaceId))
        .orderBy(asc(lifecycleCases.id))
        .for('update')

      const [hold] = yield* tx
        .select({ id: lifecycleHolds.id })
        .from(lifecycleHolds)
        .innerJoin(lifecycleCases, eq(lifecycleCases.id, lifecycleHolds.caseId))
        .where(and(eq(lifecycleCases.workspaceId, workspaceId), eq(lifecycleHolds.status, 'active')))
        .limit(1)

      if (hold !== undefined) return yield* new WorkspaceUnderHold()

      yield* tx.update(lifecycleCases).set({ teamId: null }).where(eq(lifecycleCases.workspaceId, workspaceId))

      const disposalIds = yield* markScopeForDisposal(tx, { workspaceId, kind: 'workspace', id: workspaceId })

      const identities = yield* tx
        .select({ agentId: runners.agentIdentityId, hostId: runners.credentialHostId })
        .from(runners)
        .where(eq(runners.workspaceId, workspaceId))

      const agentIds = identities.map(identity => identity.agentId)
      const hostIds = identities.flatMap(identity => (identity.hostId === null ? [] : [identity.hostId]))

      if (agentIds.length > 0)
        yield* tx.update(agents).set({ status: 'revoked', updatedAt: now }).where(inArray(agents.id, agentIds))

      if (hostIds.length > 0)
        yield* tx.update(agentHosts).set({ status: 'revoked', updatedAt: now }).where(inArray(agentHosts.id, hostIds))

      // Its personal Runners may hold leases in Workspaces they are attached to; those go back to be claimed again.
      const heldByItsRunners = inArray(
        workUnits.leaseRunnerReplicaId,
        tx.select({ id: runnerReplicas.id }).from(runnerReplicas).where(eq(runnerReplicas.workspaceId, workspaceId))
      )

      const orchestrated = yield* tx
        .selectDistinct({ runId: workUnits.runId })
        .from(workUnits)
        .where(and(heldByItsRunners, eq(workUnits.kind, 'orchestration'), eq(workUnits.status, 'active')))

      const orchestratedIds = orchestrated.flatMap(({ runId }) => (runId === null ? [] : [runId]))

      if (orchestratedIds.length > 0) yield* lockRuns(tx, orchestratedIds)
      yield* tx
        .update(workUnits)
        .set({ ...noLease, updatedAt: now })
        .where(heldByItsRunners)
      yield* recordRunDisplays(tx, orchestratedIds, now)

      yield* tx
        .update(sessions)
        .set({ activeOrganizationId: null })
        .where(eq(sessions.activeOrganizationId, workspaceId))

      const caseId = yield* recordDeletion(tx, { ...input, disposalIds })

      const servedElsewhere = yield* tx
        .selectDistinct({ workspaceId: runnerWorkspaceAttachments.workspaceId })
        .from(runnerWorkspaceAttachments)
        .innerJoin(runners, eq(runners.id, runnerWorkspaceAttachments.runnerId))
        .where(and(eq(runners.workspaceId, workspaceId), ne(runnerWorkspaceAttachments.workspaceId, workspaceId)))

      for (const step of workspaceErasureOrder) yield* tx.delete(step.source).where(eq(step.where, workspaceId))

      yield* recordRunnerReachChange(
        tx,
        servedElsewhere.map(served => served.workspaceId),
        now
      )

      return { caseId }
    })
  )

type Transaction = Parameters<Parameters<KitmanDbValue['transaction']>[0]>[0]

const recordDeletion = (
  tx: Transaction,
  input: {
    readonly workspaceId: string
    readonly actor: LifecycleActor
    readonly now: Date
    readonly disposalIds: readonly string[]
  }
) =>
  Effect.gen(function* () {
    const { workspaceId, now, disposalIds } = input
    const caseId = createId()
    const tombstoneId = createId()
    const reasonClass = 'workspace_deleted'
    const requestDigest = canonicalSha256({ workspaceId, caseId, policyDigest: workspaceDataPolicyDigest })
    const actor = lifecycleActorFields(input.actor)

    yield* tx.insert(lifecycleCases).values({
      id: caseId,
      subjectKind: 'workspace',
      subjectId: workspaceId,
      workspaceId,
      requestedDisposition: 'erase',
      policyDigest: workspaceDataPolicyDigest,
      reasonClass,
      state: 'erased',
      holdStatus: 'none',
      resourceVersion: 1,
      containmentVersion: 0,
      ownerActorType: actor.actorType,
      ownerActorId: actor.actorId,
      delegatedByUserId: actor.delegatedByUserId,
      requestIdempotencyKey: caseId,
      requestDigest,
      tombstoneId,
      residueUnknown: disposalIds.length > 0,
      createdAt: now,
      updatedAt: now
    })

    const { eventId } = yield* appendLifecycleTransition(tx, {
      caseId,
      fromState: null,
      toState: 'erased',
      resourceVersionBefore: 0,
      resourceVersionAfter: 1,
      requestDigest,
      reasonClass,
      actor: input.actor,
      metadata: { workspaceId },
      now
    })

    yield* tx.insert(lifecycleTombstones).values({
      id: tombstoneId,
      caseId,
      subjectKind: 'workspace',
      subjectId: workspaceId,
      workspaceId,
      finalRedactionEpoch: 1,
      disposition: 'erase',
      erasureReasonClass: reasonClass,
      retentionPolicyDigest: workspaceDataPolicyDigest,
      holdSummary: 'none',
      residueDisposition: disposalIds.length > 0 ? 'unknown' : null,
      eventRef: eventId,
      createdAt: now
    })

    // The disposal worker resolves these as it deletes each object, and settles the case's residue after the last.
    if (disposalIds.length > 0)
      yield* tx.insert(lifecycleResidue).values(
        disposalIds.map(disposalId => {
          const resourceRef = disposalResidueRef(disposalId)

          return {
            id: createId(),
            caseId,
            resourceKind: disposalResidueKind,
            resourceRef,
            disposition: 'unknown' as const,
            policyDigest: workspaceDataPolicyDigest,
            requestIdempotencyKey: caseId,
            requestDigest: canonicalSha256({ caseId, resourceRef }),
            createdAt: now
          }
        })
      )

    return caseId
  })
