import type { Mutable } from 'effect/Types'
import { currentDate } from '@kitman/core/time'
import {
  createId,
  DefaultMemoryConfidence,
  DefaultMemoryListLimit,
  DefaultMemoryStatus,
  LiveEventTypes,
  MaxMemoryListLimit,
  type Memory,
  type MemoryEdit,
  type MemoryListQuery,
  type MemoryList as MemoryListSchema,
  type MemoryPropose,
  type MemorySourceType,
  type MemoryStatus,
  type MemoryTransitionResult
} from '@kitman/core'
import { members, memories, repoBindings, tasks } from '@kitman/db'
import { readableTeam, TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { Notifications } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { and, asc, desc, eq, inArray, ne, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { taskActor, type ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, InternalError, NotFoundError } from '../http-error'
import { Db, type DbValue } from '../infra/db'
import { AuditService } from './audit.service'
import { createDomainChangeModule } from './domain-change'
import { liveEvent } from './live-event-builder'
import { LiveEventService } from './live-event.service'
import { createMemoryScopeModule } from './memory-scope'
import { WorkspaceAccessService, type WorkspaceAccessSnapshot } from './workspace-access.service'

type MemoryListValue = (typeof MemoryListSchema)['Type']

interface MemoryServiceValue {
  readonly list: (
    actor: ActorContext,
    workspaceId: string,
    query?: MemoryListQuery
  ) => Effect.Effect<MemoryListValue, Error>
  /** Every proposed Memory a Workspace owner or admin may review, oldest first. */
  readonly proposals: (actor: ActorContext, workspaceId: string) => Effect.Effect<readonly Memory[], Error>
  readonly get: (actor: ActorContext, memoryId: string) => Effect.Effect<Memory, Error>
  /** `within` runs in the transaction that inserts the Memory. */
  readonly propose: (
    actor: ActorContext,
    workspaceId: string,
    input: MemoryPropose,
    within?: (tx: Transaction, memory: { readonly id: string }) => Effect.Effect<void, Error>
  ) => Effect.Effect<Memory, Error>
  readonly edit: (actor: ActorContext, memoryId: string, input: MemoryEdit) => Effect.Effect<Memory, Error>
  readonly approve: (actor: ActorContext, memoryId: string) => Effect.Effect<MemoryTransitionResult, Error>
  readonly reject: (actor: ActorContext, memoryId: string) => Effect.Effect<MemoryTransitionResult, Error>
  readonly deprecate: (actor: ActorContext, memoryId: string) => Effect.Effect<MemoryTransitionResult, Error>
}

export class MemoryService extends Context.Service<MemoryService, MemoryServiceValue>()('MemoryService') {}

type MemoryRow = typeof memories.$inferSelect

export function assertMemoryTransition(from: MemoryStatus, to: MemoryStatus) {
  if (from === 'proposed' && (to === 'accepted' || to === 'rejected')) return

  if (from === 'accepted' && to === 'deprecated') return

  throw new BadRequestError(`Invalid Memory transition: ${from} -> ${to}`)
}

export function reviewerUserIdForActor(actor: ActorContext) {
  if (actor.actorType === 'human') return actor.userId

  if (actor.actorType === 'delegated_agent') return actor.delegatedByUserId

  throw new ForbiddenError('Human Workspace owner or admin required')
}

function isWorkspaceReviewer(snapshot: WorkspaceAccessSnapshot) {
  return snapshot.workspaceRole === 'owner' || snapshot.workspaceRole === 'admin'
}

function defaultSourceTypeForActor(actor: ActorContext): MemorySourceType {
  return actor.actorType === 'human' ? 'user' : 'agent'
}

function toMemoryValue(memory: MemoryRow): Memory {
  const value: Mutable<Memory> = {
    id: memory.id,
    workspaceId: memory.workspaceId,
    // SAFETY: the column only stores values this service writes from the same domain union.
    scopeType: memory.scopeType as Memory['scopeType'],
    scopeId: memory.scopeId,
    content: memory.content,
    // SAFETY: the column only stores values this service writes from the same domain union.
    status: memory.status as Memory['status'],
    // SAFETY: the column only stores values this service writes from the same domain union.
    confidence: memory.confidence as Memory['confidence'],
    // SAFETY: the column only stores values this service writes from the same domain union.
    createdByActorType: memory.createdByActorType as Memory['createdByActorType'],
    createdByActorId: memory.createdByActorId,
    createdAt: memory.createdAt.toISOString(),
    updatedAt: memory.updatedAt.toISOString()
  }

  if (memory.sourceType !== null) {
    // SAFETY: the column only stores values this service writes from the same domain union.
    value.sourceType = memory.sourceType as MemorySourceType
  }

  if (memory.sourceId !== null) value.sourceId = memory.sourceId

  if (memory.approvedByUserId !== null) value.approvedByUserId = memory.approvedByUserId

  return value
}

function listLimit(query: MemoryListQuery | undefined) {
  return Math.min(query?.limit ?? DefaultMemoryListLimit, MaxMemoryListLimit)
}

function memoryListWhere(workspaceId: string, status: MemoryStatus, query: MemoryListQuery | undefined) {
  if (query?.scopeType !== undefined && query.scopeId !== undefined) {
    return and(
      eq(memories.workspaceId, workspaceId),
      eq(memories.status, status),
      eq(memories.scopeType, query.scopeType),
      eq(memories.scopeId, query.scopeId)
    )
  }

  if (query?.scopeType !== undefined) {
    return and(
      eq(memories.workspaceId, workspaceId),
      eq(memories.status, status),
      eq(memories.scopeType, query.scopeType)
    )
  }

  if (query?.scopeId !== undefined) {
    return and(eq(memories.workspaceId, workspaceId), eq(memories.status, status), eq(memories.scopeId, query.scopeId))
  }

  return and(eq(memories.workspaceId, workspaceId), eq(memories.status, status))
}

/** Memory of a private Team, or of its Tasks or repositories, is read by its members alone. */
function readableMemory(reader: TeamReaderValue | undefined) {
  if (reader === undefined) return undefined

  return and(
    or(ne(memories.scopeType, 'team'), readableTeam(memories.scopeId, reader)),
    sql`NOT EXISTS (SELECT 1 FROM ${tasks} WHERE ${memories.scopeType} = 'task' AND ${tasks.id} = ${memories.scopeId} AND NOT ${readableTeam(tasks.teamId, reader)})`,
    sql`NOT EXISTS (SELECT 1 FROM ${repoBindings} WHERE ${memories.scopeType} = 'repository' AND ${repoBindings.id} = ${memories.scopeId} AND NOT ${readableTeam(repoBindings.teamId, reader)})`
  )
}

type Transaction = Parameters<Parameters<DbValue['transaction']>[0]>[0]

export const MemoryServiceLive = Layer.effect(
  MemoryService,
  Effect.gen(function* () {
    const db = yield* Db
    const audit = yield* AuditService
    const liveEvents = yield* LiveEventService
    const workspaceAccess = yield* WorkspaceAccessService
    const notifications = yield* Notifications
    const domainChanges = createDomainChangeModule(liveEvents)
    const memoryScope = createMemoryScopeModule(db)

    const findMemory = (memoryId: string) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select()
          .from(memories)
          .where(and(eq(memories.id, memoryId), readableMemory(yield* TeamReader)))
          .limit(100)

        const memory = rows.find(row => row.id === memoryId)

        if (!memory) return yield* new NotFoundError('Memory not found')

        return memory
      })

    const requireReviewer = (actor: ActorContext, workspaceId: string) =>
      Effect.gen(function* () {
        const reviewerUserId = reviewerUserIdForActor(actor)
        const snapshot = yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)

        if (!isWorkspaceReviewer(snapshot)) {
          return yield* new ForbiddenError('Workspace owner or admin required')
        }

        return reviewerUserId
      })

    const memoryTransitionEventType = (to: MemoryStatus) => {
      if (to === 'accepted') return LiveEventTypes.MemoryAccepted

      if (to === 'rejected') return LiveEventTypes.MemoryRejected

      if (to === 'deprecated') return LiveEventTypes.MemoryDeprecated
    }

    const contextAffectingMemoryTransition = (to: MemoryStatus) => to === 'accepted' || to === 'deprecated'

    const transition = (actor: ActorContext, memoryId: string, to: MemoryStatus) =>
      Effect.gen(function* () {
        const existing = yield* findMemory(memoryId)
        const reviewerUserId = yield* requireReviewer(actor, existing.workspaceId)
        // SAFETY: the column only stores values this service writes from the same domain union.
        const from = existing.status as MemoryStatus
        assertMemoryTransition(from, to)
        const eventScope = yield* memoryScope.eventScope(existing.workspaceId, existing.scopeType, existing.scopeId)

        const now = yield* currentDate

        const update =
          to === 'accepted'
            ? { status: to, approvedByUserId: reviewerUserId, updatedAt: now }
            : { status: to, updatedAt: now }

        const type = memoryTransitionEventType(to)

        if (type === undefined) return yield* new BadRequestError('Memory transition does not emit a durable event')

        const updated = yield* domainChanges.commit<MemoryRow>({
          actor,
          change: { reason: `memory_${to}`, changedEntityType: 'memory', changedEntityId: memoryId },
          mutate: ({ db: tx }) =>
            Effect.gen(function* () {
              const [updated] = yield* tx.update(memories).set(update).where(eq(memories.id, memoryId)).returning()

              if (!updated) return yield* new NotFoundError('Memory not found')

              const change = { reason: `memory_${to}`, changedEntityType: 'memory', changedEntityId: updated.id }

              const invalidations = contextAffectingMemoryTransition(to)
                ? yield* memoryScope.reach(tx, existing, change, updated.updatedAt)
                : []

              return {
                result: updated,
                events: [
                  liveEvent({
                    type,
                    actor,
                    workspaceId: updated.workspaceId,
                    ...eventScope,
                    memoryId: updated.id,
                    source: `/workspaces/${updated.workspaceId}/memories/${updated.id}`,
                    subject: updated.id,
                    time: updated.updatedAt,
                    data: { memoryId: updated.id, from, to, scopeType: existing.scopeType, scopeId: existing.scopeId }
                  })
                ],
                invalidations
              }
            })
        })

        if (updated === undefined) return yield* new NotFoundError('Memory transition did not return a row')
        yield* notifications.resolve({ subject: { kind: 'memory', id: memoryId }, kinds: ['proposal_waiting'] })

        const memory = toMemoryValue(updated)

        const actionByStatus = {
          accepted: 'memory_approved',
          rejected: 'memory_rejected',
          deprecated: 'memory_deprecated',
          proposed: 'memory_deprecated'
        } as const

        const action = actionByStatus[to]
        yield* audit.record({
          actor,
          workspaceId: existing.workspaceId,
          action,
          entityType: 'memory',
          entityId: memory.id,
          metadata: { from, to, scopeType: existing.scopeType, scopeId: existing.scopeId }
        })

        return { memory }
      })

    return MemoryService.of({
      list: (actor, workspaceId, query) =>
        Effect.gen(function* () {
          const status = query?.status ?? 'accepted'
          const workspaceSnapshot = yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)
          const reviewer = isWorkspaceReviewer(workspaceSnapshot)

          if (status !== 'accepted' && !reviewer) {
            return yield* new ForbiddenError('Workspace owner or admin required')
          }

          const rows = yield* db
            .select()
            .from(memories)
            .where(and(memoryListWhere(workspaceId, status, query), readableMemory(yield* TeamReader)))
            .orderBy(desc(memories.createdAt), desc(memories.id))
            .limit(listLimit(query))

          return { items: rows.map(toMemoryValue) }
        }),
      proposals: (actor, workspaceId) =>
        Effect.gen(function* () {
          const workspaceSnapshot = yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)

          if (!isWorkspaceReviewer(workspaceSnapshot)) {
            return yield* new ForbiddenError('Workspace owner or admin required')
          }

          const rows = yield* db
            .select()
            .from(memories)
            .where(and(memoryListWhere(workspaceId, 'proposed', undefined), readableMemory(yield* TeamReader)))
            .orderBy(asc(memories.createdAt), asc(memories.id))

          return rows.map(toMemoryValue)
        }),
      get: (actor, memoryId) =>
        Effect.gen(function* () {
          const existing = yield* findMemory(memoryId)
          const workspaceSnapshot = yield* workspaceAccess.requireWorkspaceMember(actor, existing.workspaceId)
          const reviewer = isWorkspaceReviewer(workspaceSnapshot)

          if (existing.status !== 'accepted' && !reviewer) return yield* new NotFoundError('Memory not found')

          return toMemoryValue(existing)
        }),
      propose: (actor, workspaceId, input, within) =>
        Effect.gen(function* () {
          yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)
          yield* memoryScope.target(workspaceId, input.scopeType, input.scopeId)
          const eventScope = yield* memoryScope.eventScope(workspaceId, input.scopeType, input.scopeId)

          const now = yield* currentDate

          const inserted = yield* domainChanges.commit<MemoryRow>({
            actor,
            change: { reason: 'memory_proposed', changedEntityType: 'memory' },
            mutate: ({ db: tx }) =>
              Effect.gen(function* () {
                const [inserted] = yield* tx
                  .insert(memories)
                  .values({
                    id: createId(),
                    workspaceId,
                    scopeType: input.scopeType,
                    scopeId: input.scopeId,
                    content: input.content,
                    status: DefaultMemoryStatus,
                    confidence: input.confidence ?? DefaultMemoryConfidence,
                    sourceType: input.sourceType ?? defaultSourceTypeForActor(actor),
                    ...(input.sourceId === undefined ? undefined : { sourceId: input.sourceId }),
                    createdByActorType: actor.actorType,
                    createdByActorId: actor.actorId,
                    createdAt: now,
                    updatedAt: now
                  })
                  .returning()

                if (!inserted) return yield* Effect.die(new Error('Memory insert did not return a row'))

                if (within !== undefined) yield* within(tx, inserted)

                return {
                  result: inserted,
                  events: [
                    liveEvent({
                      type: LiveEventTypes.MemoryProposed,
                      actor,
                      workspaceId: inserted.workspaceId,
                      ...eventScope,
                      memoryId: inserted.id,
                      source: `/workspaces/${inserted.workspaceId}/memories/${inserted.id}`,
                      subject: inserted.id,
                      time: inserted.createdAt,
                      data: {
                        memoryId: inserted.id,
                        scopeType: inserted.scopeType,
                        scopeId: inserted.scopeId,
                        status: inserted.status,
                        confidence: inserted.confidence
                      }
                    })
                  ]
                }
              })
          })

          if (inserted === undefined)
            return yield* new InternalError({ message: 'Memory proposal did not return a row' })

          const memory = toMemoryValue(inserted)
          yield* audit.record({
            actor,
            workspaceId,
            action: 'memory_proposed',
            entityType: 'memory',
            entityId: memory.id,
            metadata: { scopeType: input.scopeType, scopeId: input.scopeId, status: DefaultMemoryStatus }
          })

          // Someone who could approve this note does not need to approve it again: accept it now.
          if (actor.actorType === 'human') {
            const snapshot = yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)

            if (isWorkspaceReviewer(snapshot)) return (yield* transition(actor, memory.id, 'accepted')).memory
          }

          const reviewers = yield* db
            .select({ userId: members.userId })
            .from(members)
            .where(and(eq(members.organizationId, workspaceId), inArray(members.role, ['owner', 'admin'])))

          yield* notifications.notify({
            workspaceId,
            subject: { kind: 'memory', id: memory.id },
            kind: 'proposal_waiting',
            deciders: reviewers.map(reviewer => UserId.make(reviewer.userId)),
            cause: 'proposed',
            payload: { proposalTitle: memory.content.slice(0, 120) },
            actor: taskActor(actor)
          })

          return memory
        }),
      edit: (actor, memoryId, input) =>
        Effect.gen(function* () {
          const existing = yield* findMemory(memoryId)
          yield* requireReviewer(actor, existing.workspaceId)

          if (existing.status !== 'proposed') return yield* new BadRequestError('Only proposed Memory can be edited')

          const [updated] = yield* db
            .update(memories)
            .set({ content: input.content, updatedAt: yield* currentDate })
            .where(and(eq(memories.id, memoryId), eq(memories.status, 'proposed')))
            .returning()

          if (updated === undefined) return yield* new NotFoundError('Memory not found')

          yield* audit.record({
            actor,
            workspaceId: existing.workspaceId,
            action: 'memory_edited',
            entityType: 'memory',
            entityId: memoryId,
            metadata: { scopeType: existing.scopeType, scopeId: existing.scopeId }
          })

          return toMemoryValue(updated)
        }),
      approve: (actor, memoryId) => transition(actor, memoryId, 'accepted'),
      reject: (actor, memoryId) => transition(actor, memoryId, 'rejected'),
      deprecate: (actor, memoryId) => transition(actor, memoryId, 'deprecated')
    })
  })
)
