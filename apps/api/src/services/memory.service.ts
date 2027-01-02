import type { Mutable } from 'effect/Types'
import { currentDate, parseDate } from '@kitman/core/time'
import {
  createId,
  DefaultMemoryConfidence,
  DefaultMemoryKind,
  DefaultMemoryListLimit,
  DefaultMemoryStatus,
  isMemorySubjectScope,
  LiveEventTypes,
  MaxMemoryContentLength,
  MaxMemoryListLimit,
  type Memory,
  type MemoryEdit,
  memoryScopeOf,
  type MemoryListQuery,
  type MemoryList as MemoryListSchema,
  type MemoryPropose,
  type MemorySourceType,
  type MemoryStatus,
  type MemoryTransitionResult,
  type MemoryWithdrawal,
  type MemoryWritten,
  normalizedMemoryText
} from '@kitman/core'
import { members, memories, repoBindings, tasks } from '@kitman/db'
import { deleteEmbeddingSourceIn, enqueueEmbeddingSourceIn, resolveMemoryEffectiveTeamIn } from '@kitman/db/embeddings'
import { isMemorySubjectScopeSql, memorySubjectReviewer, readableMemorySubject } from '@kitman/db/memory-reviewer'
import { readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { Notifications } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { and, asc, desc, eq, inArray, lt, ne, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { taskActor, teamReaderOf, type ActorContext } from '../auth/actor-context'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../http-error'
import { Db, type DbValue } from '../infra/db'
import { AuditService } from './audit.service'
import { createDomainChangeModule } from './domain-change'
import { liveEvent } from './live-event-builder'
import { LiveEventService } from './live-event.service'
import { createMemoryScopeModule } from './memory-scope'
import { createMemorySubjectModule } from './memory-subject'
import { WorkspaceAccessService, type WorkspaceAccessSnapshot } from './workspace-access.service'

type MemoryListValue = (typeof MemoryListSchema)['Type']

interface MemoryServiceValue {
  readonly list: (
    actor: ActorContext,
    workspaceId: string,
    query?: MemoryListQuery
  ) => Effect.Effect<MemoryListValue, Error>
  /** Every proposed Memory the actor may review, oldest first. */
  readonly proposals: (actor: ActorContext, workspaceId: string) => Effect.Effect<readonly Memory[], Error>
  readonly get: (actor: ActorContext, memoryId: string) => Effect.Effect<Memory, Error>
  /**
   * `within` runs, and the reviewers of Memory about a Vision or Mission are told, in the transaction that inserts it.
   * A proposal about a Vision or Mission whose normalized text an open proposal about it has stores nothing and answers
   * `already_proposed`.
   */
  readonly propose: (
    actor: ActorContext,
    workspaceId: string,
    input: MemoryPropose,
    within?: (tx: Transaction, memory: { readonly id: string }) => Effect.Effect<void, Error>
  ) => Effect.Effect<MemoryWritten, Error>
  readonly edit: (actor: ActorContext, memoryId: string, input: MemoryEdit) => Effect.Effect<Memory, Error>
  readonly approve: (
    actor: ActorContext,
    memoryId: string,
    within?: (tx: Transaction) => Effect.Effect<void, Error>
  ) => Effect.Effect<MemoryTransitionResult, Error>
  readonly reject: (
    actor: ActorContext,
    memoryId: string,
    within?: (tx: Transaction) => Effect.Effect<void, Error>
  ) => Effect.Effect<MemoryTransitionResult, Error>
  readonly deprecate: (actor: ActorContext, memoryId: string) => Effect.Effect<MemoryTransitionResult, Error>
  /** Its author takes back their own proposal. */
  readonly withdraw: (actor: ActorContext, memoryId: string) => Effect.Effect<MemoryWithdrawal, Error>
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
    kind: memory.kind,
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

type MemoryCursor = { readonly createdAt: Date; readonly id: string }

const encodeCursor = (row: Pick<MemoryRow, 'createdAt' | 'id'>) => `${row.createdAt.toISOString()}|${row.id}`

function decodeCursor(cursor: string): MemoryCursor | undefined {
  const separator = cursor.indexOf('|')
  const createdAt = separator < 0 ? undefined : parseDate(cursor.slice(0, separator))

  if (createdAt === undefined) return undefined

  return { createdAt, id: cursor.slice(separator + 1) }
}

/** Rows listed after `cursor`, newest first. */
const olderThan = (cursor: MemoryCursor | undefined) =>
  cursor === undefined
    ? undefined
    : or(
        lt(memories.createdAt, cursor.createdAt),
        and(eq(memories.createdAt, cursor.createdAt), lt(memories.id, cursor.id))
      )

function memoryListWhere(workspaceId: string, status: MemoryStatus, query: MemoryListQuery | undefined) {
  return and(
    eq(memories.workspaceId, workspaceId),
    eq(memories.status, status),
    query?.scopeType === undefined ? undefined : eq(memories.scopeType, query.scopeType),
    query?.scopeId === undefined ? undefined : eq(memories.scopeId, query.scopeId),
    query?.kind === undefined ? undefined : eq(memories.kind, query.kind)
  )
}

/** Memory of a private Team, or of its Tasks or repositories, is read by its members alone; Memory about a Vision or Mission by those who can see it while it exists. */
function readableMemory(reader: TeamReaderValue | undefined) {
  const subject = readableMemorySubject(memories.scopeType, memories.scopeId, memories.workspaceId, reader)

  if (reader === undefined) return subject

  return and(
    or(ne(memories.scopeType, 'team'), readableTeam(memories.scopeId, reader)),
    sql`NOT EXISTS (SELECT 1 FROM ${tasks} WHERE ${memories.scopeType} = 'task' AND ${tasks.id} = ${memories.scopeId} AND NOT ${readableTeam(tasks.teamId, reader)})`,
    sql`NOT EXISTS (SELECT 1 FROM ${repoBindings} WHERE ${memories.scopeType} = 'repository' AND ${repoBindings.id} = ${memories.scopeId} AND NOT ${readableTeam(repoBindings.teamId, reader)})`,
    subject
  )
}

/** Memory that is not accepted, as the actor may see it: about a Vision or Mission only as its human reviewer, of another scope only as a Workspace owner or admin. */
function unacceptedShownTo(actor: ActorContext, workspaceAdmin: boolean) {
  const reviewed =
    actor.actorType === 'human'
      ? memorySubjectReviewer(memories.scopeType, memories.scopeId, memories.workspaceId, actor.userId)
      : sql`false`

  return workspaceAdmin ? or(sql`NOT ${isMemorySubjectScopeSql(memories.scopeType)}`, reviewed) : reviewed
}

const requireContentLength = (content: string) =>
  content.length < 1 || content.length > MaxMemoryContentLength
    ? Effect.fail(new BadRequestError(`Memory content must be 1 to ${MaxMemoryContentLength} characters`))
    : Effect.void

type Transaction = Parameters<Parameters<DbValue['transaction']>[0]>[0]

/**
 * Whether an open proposal of the scope has the same normalized text. Holds a lock on both until the transaction ends,
 * so of two identical proposals made together the second sees the first.
 */
const alreadyProposed = (
  tx: Transaction,
  proposal: Pick<Memory, 'workspaceId' | 'scopeType' | 'scopeId' | 'content'>
) =>
  Effect.gen(function* () {
    const { workspaceId, scopeType, scopeId } = proposal
    const text = normalizedMemoryText(proposal.content)
    const key = `memory_proposal:${workspaceId}:${scopeType}:${scopeId}:${text}`

    yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`)

    const open = yield* tx
      .select({ content: memories.content })
      .from(memories)
      .where(memoryListWhere(workspaceId, 'proposed', { scopeType, scopeId }))

    return open.some(({ content }) => normalizedMemoryText(content) === text)
  })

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
    const subjects = createMemorySubjectModule(db)

    type Scoped = Pick<MemoryRow, 'workspaceId' | 'scopeType' | 'scopeId'>

    type EventScope = Effect.Success<ReturnType<typeof memoryScope.eventScope>>

    const reviewKinds = ['proposal_waiting', 'memory_proposed'] as const

    /** The people who review Memory about its Vision or Mission; undefined for any other scope. */
    const subjectReviewers = (memory: Scoped) =>
      isMemorySubjectScope(memory.scopeType)
        ? subjects.reviewers(memory.workspaceId, memory.scopeType, memory.scopeId)
        : Effect.undefined

    const reviewsAsPerson = (actor: ActorContext, reviewers: readonly string[]) =>
      actor.actorType === 'human' && reviewers.includes(actor.userId)

    const findMemory = (actor: ActorContext, memoryId: string) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select()
          .from(memories)
          .where(and(eq(memories.id, memoryId), readableMemory(teamReaderOf(actor))))
          .limit(1)

        const memory = rows.find(row => row.id === memoryId)

        if (!memory) return yield* new NotFoundError('Memory not found')

        return memory
      })

    const requireReviewer = (actor: ActorContext, memory: Scoped) =>
      Effect.gen(function* () {
        const reviewers = yield* subjectReviewers(memory)

        if (reviewers !== undefined) {
          yield* workspaceAccess.requireWorkspaceMember(actor, memory.workspaceId)

          if (actor.actorType !== 'human') return yield* new ForbiddenError('An agent never reviews Memory')

          if (!reviewers.includes(actor.userId)) {
            return yield* new ForbiddenError(`Only reviewers of Memory about this ${memory.scopeType} may do this`)
          }

          return actor.userId
        }

        const reviewerUserId = reviewerUserIdForActor(actor)
        const snapshot = yield* workspaceAccess.requireWorkspaceMember(actor, memory.workspaceId)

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

    const transitionEvent = (
      actor: ActorContext,
      memory: MemoryRow,
      eventScope: EventScope,
      from: MemoryStatus,
      to: MemoryStatus
    ) =>
      Effect.gen(function* () {
        const type = memoryTransitionEventType(to)

        if (type === undefined) return yield* new BadRequestError('Memory transition does not emit a durable event')

        return liveEvent({
          type,
          actor,
          workspaceId: memory.workspaceId,
          ...eventScope,
          memoryId: memory.id,
          source: `/workspaces/${memory.workspaceId}/memories/${memory.id}`,
          subject: memory.id,
          time: memory.updatedAt,
          data: { memoryId: memory.id, from, to, scopeType: memory.scopeType, scopeId: memory.scopeId }
        })
      })

    const actionByStatus = {
      accepted: 'memory_approved',
      rejected: 'memory_rejected',
      deprecated: 'memory_deprecated',
      proposed: 'memory_deprecated'
    } as const

    const syncMemoryEmbeddingIn = (
      tx: Transaction,
      row: Pick<MemoryRow, 'id' | 'workspaceId' | 'scopeType' | 'scopeId' | 'status'>,
      now: Date
    ) =>
      Effect.gen(function* () {
        if (row.status === 'accepted') {
          const resolved = yield* resolveMemoryEffectiveTeamIn(tx, row.workspaceId, row.scopeType, row.scopeId)

          if (resolved.eligible) {
            yield* enqueueEmbeddingSourceIn(tx, {
              workspaceId: row.workspaceId,
              sourceType: 'memory',
              sourceId: row.id,
              parentType: 'memory',
              parentId: row.id,
              ownerTeamId: resolved.effectiveTeamId,
              now
            })

            return
          }
        }

        yield* deleteEmbeddingSourceIn(tx, {
          workspaceId: row.workspaceId,
          sourceType: 'memory',
          sourceId: row.id
        })
      })

    const transition = (
      actor: ActorContext,
      memoryId: string,
      to: MemoryStatus,
      within?: (tx: Transaction) => Effect.Effect<void, Error>
    ) =>
      Effect.gen(function* () {
        const existing = yield* findMemory(actor, memoryId)
        const reviewerUserId = yield* requireReviewer(actor, existing)
        // SAFETY: the column only stores values this service writes from the same domain union.
        const from = existing.status as MemoryStatus
        assertMemoryTransition(from, to)
        const eventScope = yield* memoryScope.eventScope(existing.workspaceId, existing.scopeType, existing.scopeId)

        const now = yield* currentDate

        const update =
          to === 'accepted'
            ? { status: to, approvedByUserId: reviewerUserId, updatedAt: now }
            : { status: to, updatedAt: now }

        const updated = yield* domainChanges.commit<MemoryRow>({
          actor,
          change: { reason: `memory_${to}`, changedEntityType: 'memory', changedEntityId: memoryId },
          mutate: ({ db: tx }) =>
            Effect.gen(function* () {
              const [updated] = yield* tx
                .update(memories)
                .set(update)
                .where(and(eq(memories.id, memoryId), eq(memories.status, from)))
                .returning()

              if (!updated) return yield* new ConflictError(`This Memory is no longer ${from}`)

              yield* syncMemoryEmbeddingIn(tx, updated, now)

              if (within !== undefined) yield* within(tx)

              const change = { reason: `memory_${to}`, changedEntityType: 'memory', changedEntityId: updated.id }

              const invalidations = contextAffectingMemoryTransition(to)
                ? yield* memoryScope.reach(tx, existing, change, updated.updatedAt)
                : []

              return {
                result: updated,
                events: [yield* transitionEvent(actor, updated, eventScope, from, to)],
                invalidations
              }
            })
        })

        if (updated === undefined) return yield* new NotFoundError('Memory transition did not return a row')
        yield* notifications.resolve({ subject: { kind: 'memory', id: memoryId }, kinds: reviewKinds })

        const memory = toMemoryValue(updated)

        yield* audit.record({
          actor,
          workspaceId: existing.workspaceId,
          action: actionByStatus[to],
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
          const named = memoryScopeOf(query ?? {})

          if (named === undefined) return yield* new BadRequestError('Name one of a scope, a visionId or a missionId')

          const cursor = query?.cursor === undefined ? undefined : decodeCursor(query.cursor)

          if (query?.cursor !== undefined && cursor === undefined) return yield* new BadRequestError('Invalid cursor')

          const scoped = { ...query, ...named }
          const workspaceSnapshot = yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)
          const reader = teamReaderOf(actor)
          const limit = listLimit(query)

          const listed = (shown: ReturnType<typeof unacceptedShownTo> | undefined) =>
            db
              .select()
              .from(memories)
              .where(
                and(memoryListWhere(workspaceId, status, scoped), readableMemory(reader), shown, olderThan(cursor))
              )
              .orderBy(desc(memories.createdAt), desc(memories.id))
              .limit(limit + 1)
              .pipe(
                Effect.map(rows => {
                  const page = rows.slice(0, limit)
                  const last = page.at(-1)

                  return {
                    items: page.map(toMemoryValue),
                    ...(rows.length > limit && last !== undefined ? { nextCursor: encodeCursor(last) } : undefined)
                  }
                })
              )

          if (named.scopeType !== undefined && named.scopeId !== undefined && isMemorySubjectScope(named.scopeType)) {
            yield* subjects.find(workspaceId, named.scopeType, named.scopeId, reader)
            const reviewers = yield* subjects.reviewers(workspaceId, named.scopeType, named.scopeId)
            const reviewer = reviewsAsPerson(actor, reviewers)

            if (status !== 'accepted' && !reviewer) {
              return yield* new ForbiddenError(
                `Only reviewers see Memory about this ${named.scopeType} that is not accepted`
              )
            }

            return { ...(yield* listed(undefined)), review: { reviewer, hasReviewer: reviewers.length > 0 } }
          }

          if (status === 'accepted') return yield* listed(undefined)

          const workspaceAdmin = isWorkspaceReviewer(workspaceSnapshot)

          if (!workspaceAdmin) return yield* new ForbiddenError('Workspace owner or admin required')

          return yield* listed(unacceptedShownTo(actor, workspaceAdmin))
        }),
      proposals: (actor, workspaceId) =>
        Effect.gen(function* () {
          const workspaceSnapshot = yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)

          const rows = yield* db
            .select()
            .from(memories)
            .where(
              and(
                memoryListWhere(workspaceId, 'proposed', undefined),
                readableMemory(teamReaderOf(actor)),
                unacceptedShownTo(actor, isWorkspaceReviewer(workspaceSnapshot))
              )
            )
            .orderBy(asc(memories.createdAt), asc(memories.id))
            .limit(200)

          return rows.map(toMemoryValue)
        }),
      get: (actor, memoryId) =>
        Effect.gen(function* () {
          const existing = yield* findMemory(actor, memoryId)
          const workspaceSnapshot = yield* workspaceAccess.requireWorkspaceMember(actor, existing.workspaceId)
          const reviewers = yield* subjectReviewers(existing)

          const reviewer =
            reviewers === undefined ? isWorkspaceReviewer(workspaceSnapshot) : reviewsAsPerson(actor, reviewers)

          if (existing.status !== 'accepted' && !reviewer) return yield* new NotFoundError('Memory not found')

          return toMemoryValue(existing)
        }),
      propose: (actor, workspaceId, input, within) =>
        Effect.gen(function* () {
          const named = memoryScopeOf(input)

          if (named?.scopeType === undefined || named.scopeId === undefined) {
            return yield* new BadRequestError('Name one of a scopeType and scopeId, a visionId or a missionId')
          }

          yield* requireContentLength(input.content)
          const scope = { scopeType: named.scopeType, scopeId: named.scopeId }
          const workspaceSnapshot = yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)

          const subject = isMemorySubjectScope(scope.scopeType)
            ? yield* subjects.find(workspaceId, scope.scopeType, scope.scopeId, teamReaderOf(actor))
            : undefined

          if (subject === undefined) yield* memoryScope.target(workspaceId, scope.scopeType, scope.scopeId)

          const reviewers = yield* subjectReviewers({ workspaceId, ...scope })

          // A reviewer's own Memory, or a Workspace admin's of another scope, needs no second review.
          const approvedByUserId =
            actor.actorType !== 'human'
              ? undefined
              : reviewers === undefined
                ? isWorkspaceReviewer(workspaceSnapshot)
                  ? actor.userId
                  : undefined
                : reviewsAsPerson(actor, reviewers)
                  ? actor.userId
                  : undefined

          const status: MemoryStatus = approvedByUserId === undefined ? DefaultMemoryStatus : 'accepted'
          const eventScope = yield* memoryScope.eventScope(workspaceId, scope.scopeType, scope.scopeId)

          const now = yield* currentDate

          const inserted = yield* domainChanges.commitOptional<MemoryRow>({
            actor,
            change: {
              reason: status === 'accepted' ? 'memory_accepted' : 'memory_proposed',
              changedEntityType: 'memory'
            },
            mutate: ({ db: tx }) =>
              Effect.gen(function* () {
                if (
                  subject !== undefined &&
                  status === 'proposed' &&
                  (yield* alreadyProposed(tx, { workspaceId, ...scope, content: input.content }))
                )
                  return undefined

                const [inserted] = yield* tx
                  .insert(memories)
                  .values({
                    id: createId(),
                    workspaceId,
                    scopeType: scope.scopeType,
                    scopeId: scope.scopeId,
                    kind: input.kind ?? DefaultMemoryKind,
                    content: input.content,
                    status,
                    confidence: input.confidence ?? DefaultMemoryConfidence,
                    sourceType: input.sourceType ?? defaultSourceTypeForActor(actor),
                    ...(input.sourceId === undefined ? undefined : { sourceId: input.sourceId }),
                    createdByActorType: actor.actorType,
                    createdByActorId: actor.actorId,
                    ...(approvedByUserId === undefined ? undefined : { approvedByUserId }),
                    createdAt: now,
                    updatedAt: now
                  })
                  .returning()

                if (!inserted) return yield* Effect.die(new Error('Memory insert did not return a row'))

                if (within !== undefined) yield* within(tx, inserted)

                const proposed = liveEvent({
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
                    kind: inserted.kind,
                    status: inserted.status,
                    confidence: inserted.confidence
                  }
                })

                if (subject !== undefined && status === 'proposed' && reviewers !== undefined && reviewers.length > 0)
                  yield* notifications.notify({
                    workspaceId,
                    subject: { kind: 'memory', id: inserted.id },
                    kind: 'memory_proposed',
                    deciders: reviewers.map(reviewer => UserId.make(reviewer)),
                    cause: 'proposed',
                    payload: { proposalTitle: subject.name },
                    actor: taskActor(actor)
                  })

                if (status !== 'accepted') return { result: inserted, events: [proposed] }

                yield* syncMemoryEmbeddingIn(tx, inserted, now)

                const change = { reason: 'memory_accepted', changedEntityType: 'memory', changedEntityId: inserted.id }

                return {
                  result: inserted,
                  events: [proposed, yield* transitionEvent(actor, inserted, eventScope, 'proposed', 'accepted')],
                  invalidations: yield* memoryScope.reach(tx, inserted, change, inserted.updatedAt)
                }
              })
          })

          if (inserted === undefined) return { status: 'already_proposed' as const }

          const memory = toMemoryValue(inserted)
          yield* audit.record({
            actor,
            workspaceId,
            action: 'memory_proposed',
            entityType: 'memory',
            entityId: memory.id,
            metadata: { scopeType: scope.scopeType, scopeId: scope.scopeId, status }
          })

          if (status === 'accepted') {
            yield* audit.record({
              actor,
              workspaceId,
              action: 'memory_approved',
              entityType: 'memory',
              entityId: memory.id,
              metadata: { from: 'proposed', to: 'accepted', scopeType: scope.scopeType, scopeId: scope.scopeId }
            })

            return memory
          }

          if (subject !== undefined) return memory

          const workspaceReviewers = yield* db
            .select({ userId: members.userId })
            .from(members)
            .where(and(eq(members.organizationId, workspaceId), inArray(members.role, ['owner', 'admin'])))

          yield* notifications.notify({
            workspaceId,
            subject: { kind: 'memory', id: memory.id },
            kind: 'proposal_waiting',
            deciders: workspaceReviewers.map(reviewer => UserId.make(reviewer.userId)),
            cause: 'proposed',
            payload: { proposalTitle: memory.content.slice(0, 120) },
            actor: taskActor(actor)
          })

          return memory
        }),
      edit: (actor, memoryId, input) =>
        Effect.gen(function* () {
          yield* requireContentLength(input.content)
          const existing = yield* findMemory(actor, memoryId)
          yield* requireReviewer(actor, existing)
          const editable = isMemorySubjectScope(existing.scopeType) ? ['proposed', 'accepted'] : ['proposed']

          if (!editable.includes(existing.status)) {
            return yield* new BadRequestError(
              isMemorySubjectScope(existing.scopeType)
                ? 'Only proposed or accepted Memory can be edited'
                : 'Only proposed Memory can be edited'
            )
          }

          const now = yield* currentDate

          const updated = yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [row] = yield* tx
                .update(memories)
                .set({ content: input.content, updatedAt: now })
                .where(and(eq(memories.id, memoryId), inArray(memories.status, editable)))
                .returning()

              if (row === undefined) return undefined

              if (row.status === 'accepted') yield* syncMemoryEmbeddingIn(tx, row, now)

              return row
            })
          )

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
      approve: (actor, memoryId, within) => transition(actor, memoryId, 'accepted', within),
      reject: (actor, memoryId, within) => transition(actor, memoryId, 'rejected', within),
      deprecate: (actor, memoryId) => transition(actor, memoryId, 'deprecated'),
      withdraw: (actor, memoryId) =>
        Effect.gen(function* () {
          const existing = yield* findMemory(actor, memoryId)
          yield* workspaceAccess.requireWorkspaceMember(actor, existing.workspaceId)

          if (existing.createdByActorId !== actor.actorId) {
            return yield* new ForbiddenError('Only its author withdraws a proposal')
          }

          if (existing.status !== 'proposed') return yield* new BadRequestError('Only proposed Memory can be withdrawn')

          const [removed] = yield* db
            .delete(memories)
            .where(and(eq(memories.id, memoryId), eq(memories.status, 'proposed')))
            .returning({ id: memories.id })

          if (removed === undefined) return yield* new ConflictError('This Memory is no longer proposed')

          yield* notifications.resolve({ subject: { kind: 'memory', id: memoryId }, kinds: reviewKinds })
          yield* audit.record({
            actor,
            workspaceId: existing.workspaceId,
            action: 'memory_withdrawn',
            entityType: 'memory',
            entityId: memoryId,
            metadata: { scopeType: existing.scopeType, scopeId: existing.scopeId }
          })

          return { id: removed.id, withdrawn: true }
        })
    })
  })
)
