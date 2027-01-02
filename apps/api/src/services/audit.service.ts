import { decodeJsonStringSync } from '@kitman/core/json'
import { currentDate, toDate } from '@kitman/core/time'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { assertDurableSurfaceClean, createId, type AuditEventList as AuditEventListSchema } from '@kitman/core'
import { auditEvents } from '@kitman/db'
import { cursorInstantOf, isCursorInstant } from '@kitman/db/cursor-instant'
import { goneMemorySubjectForAdmin, readableMemorySubject } from '@kitman/db/memory-reviewer'
import {
  missionExists,
  readableMission,
  readableTeam,
  readableVision,
  visionExists,
  type TeamReaderValue
} from '@kitman/db/team-reader'
import { and, desc, eq, getTableColumns, gte, isNull, ne, or, sql, type SQLWrapper } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError } from '../http-error'
import { Db, type DbValue } from '../infra/db'

export type AuditAction =
  | 'step_output_submitted'
  | 'task_created'
  | 'task_updated'
  | 'task_member_upserted'
  | 'task_member_removed'
  | 'status_changed'
  | 'human_assigned'
  | 'human_unassigned'
  | 'memory_proposed'
  | 'memory_edited'
  | 'memory_approved'
  | 'memory_rejected'
  | 'memory_deprecated'
  | 'memory_withdrawn'
  | 'session_update_recorded'
  | 'context_pack_generated'
  | 'agent_identity_assigned'
  | 'agent_identity_unassigned'
  | 'proposal_proposed'
  | 'proposal_amended'
  | 'proposal_commented'
  | 'proposal_check_recorded'
  | 'proposal_approved'
  | 'proposal_applied'
  | 'proposal_rejected'
  | 'proposal_reverted'
  | 'proposal_withdrawn'
  | 'mcp_approval_approved'
  | 'mcp_approval_rejected'
  | 'follow_created'
  | 'follow_updated'
  | 'follow_deleted'
  | 'runner_registered'
  | 'pairing_code_issued'
  | 'machine_paired'
  | 'personal_agent_identity_created'
  | 'personal_agent_identity_reused'
  | 'personal_agent_team_joined'
  | 'runner_rescoped'
  | 'runner_removed'
  | 'runner_team_grant_added'
  | 'runner_team_grant_removed'
  | 'runner_harness_hold_cleared'
  | 'runner_login_added'
  | 'runner_login_removed'
  | 'run_terminal_opened'
  | 'run_ports_listed'
  | 'run_port_opened'
  | 'run_port_closed'
  | 'runner_workspace_attached'
  | 'runner_workspace_detached'
  | 'runner_setting_changed'
  | 'forge_access_refused'
  | 'registry_push_issued'
  | 'registry_push_refused'
  | 'repo_token_set'
  | 'repo_token_removed'
  | 'surface_offer_declined'
  | 'surface_offer_reopened'
  | 'team_delivery_changed'
  | 'step_attempt_routing_converted'
  | 'question_answered'
  | 'run_file_urls_issued'
  | 'run_file_read'
  | 'run_file_removed'
  | 'marketplace_resource_published'
  | 'workspace_policy_kit_created'
  | 'workspace_policy_kit_updated'
  | 'workspace_policy_kit_deleted'
  | 'workspace_policy_kit_backfill_previewed'
  | 'workspace_policy_kit_backfill_applied'
  | 'workspace_policy_kit_backfill_cancelled'
  | 'workspace_embedder_changed'
  | 'team_embedder_opted_out'
  | 'team_embedder_opted_in'
  | 'team_policy_kit_opted_out'
  | 'team_policy_kit_opt_out_removed'
  | 'team_policy_kits_converged'
  | 'team_policy_kits_reconciled'

export type AuditActorAttribution = Pick<ActorContext, 'actorType' | 'actorId'> & {
  readonly delegatedByUserId?: string
}

export type AuditEventMetadata = {
  readonly [field: string]: JsonValue | undefined
}

interface AuditRecordInput {
  readonly actor: AuditActorAttribution
  readonly workspaceId: string
  readonly action: AuditAction
  readonly entityType: string
  readonly entityId: string
  readonly metadata?: AuditEventMetadata
}

interface AuditListInput {
  readonly workspaceId: string
  readonly entityType?: string
  readonly entityId?: string
  readonly action?: string
  readonly actorType?: string
  readonly actorId?: string
  readonly search?: string
  readonly target?: string
  readonly team?: string
  readonly task?: string
  readonly loop?: string
  readonly proposal?: string
  readonly risk?: 'high' | 'medium' | 'low'
  readonly createdAfter?: string
  readonly cursor?: string
  readonly limit?: number
  /** Leaves out Memory, and decisions made through an agent, about a Vision or Mission this reader cannot see. */
  readonly reader?: TeamReaderValue
  /** Only what this person did, themselves or through an agent acting for them. */
  readonly doneFor?: string
}

type AuditEventListValue = (typeof AuditEventListSchema)['Type']

type AuditServiceListValue = Omit<AuditEventListValue, 'pageInfo'> & {
  readonly pageInfo?: AuditEventListValue['pageInfo']
}

export interface AuditServiceValue {
  readonly record: (input: AuditRecordInput) => Effect.Effect<void, Error>
  readonly recordMany: (inputs: readonly AuditRecordInput[]) => Effect.Effect<void, Error>
  readonly list: (input: AuditListInput) => Effect.Effect<AuditServiceListValue, Error>
}

export class AuditService extends Context.Service<AuditService, AuditServiceValue>()('AuditService') {}

function auditEventInsertValues(input: AuditRecordInput, createdAt: Date): typeof auditEvents.$inferInsert {
  const metadata = input.metadata ?? {}
  assertDurableSurfaceClean(metadata, 'audit.metadata')

  return {
    id: createId(),
    workspaceId: input.workspaceId,
    actorType: input.actor.actorType,
    actorId: input.actor.actorId,
    delegatedByUserId: input.actor.delegatedByUserId ?? null,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    metadataJson: RuntimeType.toJsonObject(metadata),
    createdAt
  }
}

export function recordAuditEvent(database: Pick<DbValue, 'insert'>, input: AuditRecordInput) {
  return Effect.gen(function* () {
    const [inserted] = yield* database
      .insert(auditEvents)
      .values(auditEventInsertValues(input, yield* currentDate))
      .returning()

    if (!inserted) return yield* Effect.die(new Error('Audit event insert did not return a row'))
  })
}

function recordAuditEvents(database: Pick<DbValue, 'insert'>, inputs: readonly AuditRecordInput[]) {
  if (inputs.length === 0) return Effect.void

  return Effect.gen(function* () {
    const createdAt = yield* currentDate

    const inserted = yield* database
      .insert(auditEvents)
      .values(inputs.map(input => auditEventInsertValues(input, createdAt)))
      .returning()

    if (inserted.length !== inputs.length)
      return yield* Effect.die(new Error('Audit event batch insert did not return every row'))
  })
}

function toAuditEvent(row: typeof auditEvents.$inferSelect): AuditEventListValue['items'][number] {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    actorType: row.actorType,
    actorId: row.actorId,
    delegatedByUserId: row.delegatedByUserId,
    action: row.action,
    entityType: row.entityType,
    entityId: row.entityId,
    metadata: row.metadataJson,
    createdAt: row.createdAt.toISOString()
  }
}

// v2 carries created_at to the microsecond, as Postgres stores it: v1's milliseconds skipped the rest of a page's
// last instant, such as the events one transaction records at now().
const AuditCursorPrefix = 'v2.'

/** created_at as the cursor carries it. */
const cursorAt = cursorInstantOf(auditEvents.createdAt)

function encodeAuditCursor(row: { readonly cursorAt: string; readonly id: string }) {
  const payload = Buffer.from(JSON.stringify([row.cursorAt, row.id]), 'utf8').toString('base64url')

  return `${AuditCursorPrefix}${payload}`
}

function decodeAuditCursor(cursor: string) {
  try {
    if (!cursor.startsWith(AuditCursorPrefix)) throw new Error('invalid cursor version')
    const encoded = cursor.slice(AuditCursorPrefix.length)

    if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error('invalid cursor encoding')
    const decoded = Buffer.from(encoded, 'base64url').toString('utf8')

    if (Buffer.from(decoded, 'utf8').toString('base64url') !== encoded) throw new Error('non-canonical cursor')
    const value = decodeJsonStringSync(decoded)

    if (!Array.isArray(value) || value.length !== 2) throw new Error('invalid cursor payload')
    const [createdAtValue, id] = value

    if (!RuntimeType.isString(createdAtValue) || !RuntimeType.isString(id) || id.length === 0 || id.length > 160)
      throw new Error('invalid cursor values')

    if (!isCursorInstant(createdAtValue)) throw new Error('invalid cursor timestamp')

    return { createdAt: createdAtValue, id }
  } catch {
    throw new BadRequestError('Invalid audit event cursor')
  }
}

function containsText(column: SQLWrapper, value: string) {
  const escaped = value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')

  return sql`${column} ILIKE ${`%${escaped}%`} ESCAPE '\\'`
}

function metadataText(key: string) {
  return sql<string>`${auditEvents.metadataJson}->>${key}`
}

function createdAfter(value: string | undefined) {
  if (value === undefined) return
  const date = toDate(value)

  if (Number.isNaN(date.getTime())) throw new BadRequestError('Invalid audit event date filter')

  return date
}

export function listAuditEvents(database: Pick<DbValue, 'select'>, input: AuditListInput) {
  return Effect.gen(function* () {
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 100)
    const cursor = input.cursor === undefined ? undefined : decodeAuditCursor(input.cursor)
    const after = createdAfter(input.createdAfter)

    const filters = [
      eq(auditEvents.workspaceId, input.workspaceId),
      input.entityType === undefined ? undefined : eq(auditEvents.entityType, input.entityType),
      input.entityId === undefined ? undefined : eq(auditEvents.entityId, input.entityId),
      input.action === undefined ? undefined : eq(auditEvents.action, input.action),
      input.actorType === undefined ? undefined : eq(auditEvents.actorType, input.actorType),
      input.actorId === undefined ? undefined : eq(auditEvents.actorId, input.actorId),
      input.search === undefined
        ? undefined
        : or(
            containsText(auditEvents.actorType, input.search),
            containsText(auditEvents.actorId, input.search),
            containsText(auditEvents.delegatedByUserId, input.search),
            containsText(auditEvents.action, input.search),
            containsText(auditEvents.entityType, input.search),
            containsText(auditEvents.entityId, input.search),
            containsText(metadataText('summary'), input.search),
            containsText(metadataText('safeSummary'), input.search),
            containsText(metadataText('title'), input.search),
            containsText(metadataText('agentName'), input.search),
            containsText(metadataText('personsWords'), input.search)
          ),
      input.target === undefined
        ? undefined
        : or(
            containsText(auditEvents.entityType, input.target),
            containsText(auditEvents.entityId, input.target),
            containsText(metadataText('title'), input.target)
          ),
      input.team === undefined
        ? undefined
        : or(
            and(eq(auditEvents.entityType, 'team'), containsText(auditEvents.entityId, input.team)),
            containsText(metadataText('teamId'), input.team)
          ),
      input.task === undefined
        ? undefined
        : or(
            and(eq(auditEvents.entityType, 'task'), containsText(auditEvents.entityId, input.task)),
            containsText(metadataText('taskId'), input.task)
          ),
      input.loop === undefined
        ? undefined
        : or(
            and(eq(auditEvents.entityType, 'run'), containsText(auditEvents.entityId, input.loop)),
            containsText(metadataText('runId'), input.loop),
            containsText(metadataText('loopId'), input.loop)
          ),
      input.proposal === undefined
        ? undefined
        : or(
            and(eq(auditEvents.entityType, 'proposal'), containsText(auditEvents.entityId, input.proposal)),
            containsText(metadataText('proposalId'), input.proposal)
          ),
      input.risk === undefined
        ? undefined
        : or(eq(metadataText('risk'), input.risk), eq(metadataText('riskLevel'), input.risk)),
      after === undefined ? undefined : gte(auditEvents.createdAt, after),
      input.reader === undefined
        ? undefined
        : or(ne(auditEvents.entityType, 'team_embedder'), readableTeam(auditEvents.entityId, input.reader)),
      input.reader === undefined
        ? undefined
        : or(
            ne(auditEvents.entityType, 'memory'),
            readableMemorySubject(
              sql`coalesce(${metadataText('scopeType')}, '')`,
              metadataText('scopeId'),
              auditEvents.workspaceId,
              input.reader
            ),
            goneMemorySubjectForAdmin(
              sql`coalesce(${metadataText('scopeType')}, '')`,
              metadataText('scopeId'),
              auditEvents.workspaceId,
              input.reader
            )
          ),
      input.reader === undefined
        ? undefined
        : or(
            isNull(metadataText('personsWords')),
            and(
              readableVision(metadataText('visionId'), input.reader),
              readableMission(metadataText('missionId'), input.reader),
              or(
                and(visionExists(metadataText('visionId')), missionExists(metadataText('missionId'))),
                eq(auditEvents.delegatedByUserId, input.reader.person ?? '')
              )
            )
          ),
      input.doneFor === undefined
        ? undefined
        : or(
            and(eq(auditEvents.actorType, 'human'), eq(auditEvents.actorId, input.doneFor)),
            eq(auditEvents.delegatedByUserId, input.doneFor)
          ),
      // A row comparison, so the index starts at the cursor rather than filtering every newer event.
      cursor === undefined
        ? undefined
        : sql`(${auditEvents.createdAt}, ${auditEvents.id}) < (${cursor.createdAt}::timestamp, ${cursor.id})`
    ].filter(filter => filter !== undefined)

    const rows = yield* database
      .select({ ...getTableColumns(auditEvents), cursorAt })
      .from(auditEvents)
      .where(and(...filters))
      .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
      .limit(limit + 1)

    const hasNextPage = rows.length > limit
    const pageRows = rows.slice(0, limit)
    const lastRow = pageRows.at(-1)

    return {
      items: pageRows.map(toAuditEvent),
      pageInfo: {
        limit,
        hasNextPage,
        ...(hasNextPage && lastRow !== undefined ? { nextCursor: encodeAuditCursor(lastRow) } : undefined)
      }
    }
  })
}

export const AuditServiceLive = Layer.effect(
  AuditService,
  Effect.gen(function* () {
    const db = yield* Db

    return AuditService.of({
      record: input => recordAuditEvent(db, input),
      recordMany: inputs => recordAuditEvents(db, inputs),
      list: input => listAuditEvents(db, input)
    })
  })
)
