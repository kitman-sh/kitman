import type { Mutable } from 'effect/Types'
import { currentDate } from '@kitman/core/time'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  createId,
  DefaultSessionStatus,
  LiveEventTypes,
  type Session,
  type SessionCreate,
  type SessionList as SessionListSchema,
  type SessionEnd,
  type SessionUpdate,
  type SessionUpdateCreate
} from '@kitman/core'
import { taskThreadEntries, workSessionUpdates, workSessions } from '@kitman/db'
import { desc, eq } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError, InternalError, NotFoundError } from '../http-error'
import { Db } from '../infra/db'
import { AuditService } from './audit.service'
import { createDomainChangeModule } from './domain-change'
import { taskLiveEvent } from './live-event-builder'
import { LiveEventService } from './live-event.service'
import { createDbTaskAccessModule } from './task-access'
import { WorkspaceAccessService } from './workspace-access.service'
import { threadActorFields } from './task-thread.service'

type SessionListValue = (typeof SessionListSchema)['Type']

export interface SessionServiceValue {
  readonly create: (actor: ActorContext, taskId: string, input: SessionCreate) => Effect.Effect<Session, Error>
  readonly list: (actor: ActorContext, taskId: string) => Effect.Effect<SessionListValue, Error>
  readonly get: (actor: ActorContext, sessionId: string) => Effect.Effect<Session, Error>
  readonly listUpdates: (
    actor: ActorContext,
    sessionId: string
  ) => Effect.Effect<{ readonly items: SessionUpdate[] }, Error>
  readonly end: (actor: ActorContext, sessionId: string, input: SessionEnd) => Effect.Effect<Session, Error>
  readonly recordUpdate: (
    actor: ActorContext,
    sessionId: string,
    input: SessionUpdateCreate
  ) => Effect.Effect<SessionUpdate, Error>
}

export class SessionService extends Context.Service<SessionService, SessionServiceValue>()('SessionService') {}

type WorkSessionRow = typeof workSessions.$inferSelect

type WorkSessionUpdateRow = typeof workSessionUpdates.$inferSelect

function sessionActorFields(actor: ActorContext) {
  let agentName: string | null = null

  if (actor.actorType === 'delegated_agent') agentName = actor.toolName

  if (actor.actorType === 'agent') agentName = actor.agentId

  return {
    actorType: actor.actorType,
    actorId: actor.actorId,
    actorName: actor.actorType === 'human' ? actor.userId : null,
    delegatedByUserId: actor.actorType === 'delegated_agent' ? actor.delegatedByUserId : null,
    agentName
  }
}

function sessionAgentIdentityId(actor: ActorContext, input: SessionCreate) {
  const actorAgentIdentityId = actor.actorType === 'human' ? undefined : actor.actorId

  if (input.agentIdentityId !== undefined && input.agentIdentityId !== actorAgentIdentityId) {
    throw new ForbiddenError('Session AgentIdentity must match authenticated actor')
  }

  return actorAgentIdentityId
}

function toSessionValue(row: WorkSessionRow): Session {
  const value: Mutable<Session> = {
    id: row.id,
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    taskId: row.taskId,
    // SAFETY: the column only stores values this service writes from the same domain union.
    actorType: row.actorType as Session['actorType'],
    actorId: row.actorId,
    // SAFETY: the column only stores values this service writes from the same domain union.
    status: row.status as Session['status'],
    startedAt: row.startedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }

  if (row.actorName !== null) value.actorName = row.actorName

  if (row.delegatedByUserId !== null) value.delegatedByUserId = row.delegatedByUserId

  if (row.agentName !== null) value.agentName = row.agentName

  if (row.agentIdentityId !== null) value.agentIdentityId = row.agentIdentityId
  value.runtimeMetadata = row.runtimeMetadataJson
  value.modelMetadata = row.modelMetadataJson

  if (row.summary !== null) value.summary = row.summary

  if (row.endedAt !== null) value.endedAt = row.endedAt.toISOString()

  return value
}

function toSessionUpdateValue(
  row: WorkSessionUpdateRow,
  session: { readonly id: string; readonly taskId: string }
): SessionUpdate {
  return {
    id: row.id,
    sessionId: session.id,
    taskId: session.taskId,
    // SAFETY: the column only stores values this service writes from the same domain union.
    kind: row.kind as SessionUpdate['kind'],
    content: row.content,
    metadata: row.metadataJson,
    createdAt: row.createdAt.toISOString()
  }
}

export const SessionServiceLive = Layer.effect(
  SessionService,
  Effect.gen(function* () {
    const db = yield* Db
    const audit = yield* AuditService
    const liveEvents = yield* LiveEventService
    const workspaceAccess = yield* WorkspaceAccessService
    const domainChanges = createDomainChangeModule(liveEvents)

    const findSession = (sessionId: string) =>
      Effect.gen(function* () {
        const rows = yield* db.select().from(workSessions).where(eq(workSessions.id, sessionId)).limit(100)
        const session = rows.find(row => row.id === sessionId)

        if (!session) return yield* new NotFoundError('Session not found')

        return session
      })

    const taskAccess = createDbTaskAccessModule(db, workspaceAccess)

    return SessionService.of({
      create: (actor, taskId, input) =>
        Effect.gen(function* () {
          const { task: item } = yield* taskAccess.require(actor, taskId)
          const teamId = item.teamId

          const agentIdentityId = sessionAgentIdentityId(actor, input)
          const now = yield* currentDate

          const inserted = yield* domainChanges.commit<WorkSessionRow>({
            actor,
            taskContext: item,
            change: result => ({ reason: 'session_created', changedEntityType: 'session', changedEntityId: result.id }),
            time: now,
            mutate: ({ db: tx }) =>
              Effect.gen(function* () {
                const [inserted] = yield* tx
                  .insert(workSessions)
                  .values({
                    id: createId(),
                    workspaceId: item.workspaceId,
                    teamId,
                    taskId: item.id,
                    ...sessionActorFields(actor),
                    ...(agentIdentityId === undefined ? undefined : { agentIdentityId }),
                    runtimeMetadataJson: RuntimeType.toJsonObject(input.runtimeMetadata ?? {}),
                    modelMetadataJson: RuntimeType.toJsonObject(input.modelMetadata ?? {}),
                    status: DefaultSessionStatus,
                    summary: input.summary ?? null,
                    startedAt: now,
                    createdAt: now,
                    updatedAt: now
                  })
                  .returning()

                if (!inserted) return yield* Effect.die(new Error('Session insert did not return a row'))

                return {
                  result: inserted,
                  events: [
                    taskLiveEvent({
                      type: LiveEventTypes.SessionCreated,
                      actor,
                      workspaceId: inserted.workspaceId,
                      teamId: inserted.teamId,
                      taskId: inserted.taskId,
                      sessionId: inserted.id,
                      source: `/workspaces/${inserted.workspaceId}/tasks/${inserted.taskId}/sessions/${inserted.id}`,
                      subject: inserted.id,
                      time: inserted.createdAt,
                      data: { sessionId: inserted.id, status: inserted.status }
                    })
                  ]
                }
              })
          })

          if (inserted === undefined)
            return yield* new InternalError({ message: 'Session mutation did not return a row' })

          return toSessionValue(inserted)
        }),
      list: (actor, taskId) =>
        Effect.gen(function* () {
          yield* taskAccess.require(actor, taskId)

          const rows = yield* db
            .select()
            .from(workSessions)
            .where(eq(workSessions.taskId, taskId))
            .orderBy(desc(workSessions.startedAt), desc(workSessions.id))
            .limit(200)

          return { items: rows.map(toSessionValue) }
        }),
      get: (actor, sessionId) =>
        Effect.gen(function* () {
          const session = yield* findSession(sessionId)
          yield* taskAccess.require(actor, session.taskId)

          return toSessionValue(session)
        }),
      listUpdates: (actor, sessionId) =>
        Effect.gen(function* () {
          const session = yield* findSession(sessionId)
          yield* taskAccess.require(actor, session.taskId)

          const rows = yield* db
            .select()
            .from(workSessionUpdates)
            .where(eq(workSessionUpdates.sessionId, sessionId))
            .orderBy(desc(workSessionUpdates.createdAt), desc(workSessionUpdates.id))
            .limit(500)

          return { items: rows.map(row => toSessionUpdateValue(row, session)) }
        }),
      end: (actor, sessionId, input) =>
        Effect.gen(function* () {
          const existing = yield* findSession(sessionId)
          yield* taskAccess.require(actor, existing.taskId)
          const now = yield* currentDate

          const updated = yield* domainChanges.commit<WorkSessionRow>({
            actor,
            taskContext: { id: existing.taskId, workspaceId: existing.workspaceId },
            change: { reason: 'session_ended', changedEntityType: 'session', changedEntityId: existing.id },
            time: now,
            mutate: ({ db: tx }) =>
              Effect.gen(function* () {
                const [updated] = yield* tx
                  .update(workSessions)
                  .set({
                    status: 'ended',
                    ...(input.summary === undefined ? undefined : { summary: input.summary }),
                    endedAt: now,
                    updatedAt: now
                  })
                  .where(eq(workSessions.id, sessionId))
                  .returning()

                if (!updated) return yield* new NotFoundError('Session not found')

                return {
                  result: updated,
                  events: [
                    taskLiveEvent({
                      type: LiveEventTypes.SessionEnded,
                      actor,
                      workspaceId: updated.workspaceId,
                      teamId: updated.teamId,
                      taskId: updated.taskId,
                      sessionId: updated.id,
                      source: `/workspaces/${updated.workspaceId}/tasks/${updated.taskId}/sessions/${updated.id}`,
                      subject: updated.id,
                      time: updated.updatedAt,
                      data: { sessionId: updated.id, status: updated.status }
                    })
                  ]
                }
              })
          })

          if (updated === undefined) return yield* new NotFoundError('Session end did not return a row')

          return toSessionValue(updated)
        }),
      recordUpdate: (actor, sessionId, input) =>
        Effect.gen(function* () {
          const session = yield* findSession(sessionId)
          yield* taskAccess.require(actor, session.taskId)
          const now = yield* currentDate

          const update = yield* domainChanges.commit<SessionUpdate>({
            actor,
            taskContext: { id: session.taskId, workspaceId: session.workspaceId },
            change: result => ({
              reason: 'session_update_created',
              changedEntityType: 'session_update',
              changedEntityId: result.id
            }),
            time: now,
            mutate: ({ db: tx }) =>
              Effect.gen(function* () {
                const [inserted] = yield* tx
                  .insert(workSessionUpdates)
                  .values({
                    id: createId(),
                    sessionId: session.id,
                    taskId: session.taskId,
                    kind: input.kind,
                    content: input.content,
                    metadataJson: RuntimeType.toJsonObject(input.metadata ?? {}),
                    createdAt: now
                  })
                  .returning()

                if (!inserted) return yield* Effect.die(new Error('Session update insert did not return a row'))

                const [threadEntry] = yield* tx
                  .insert(taskThreadEntries)
                  .values({
                    id: createId(),
                    workspaceId: session.workspaceId,
                    taskId: session.taskId,
                    sessionId: session.id,
                    kind: input.kind,
                    content: input.content,
                    metadataJson: RuntimeType.toJsonObject(input.metadata ?? {}),
                    ...threadActorFields(actor)
                  })
                  .returning()

                if (!threadEntry)
                  return yield* Effect.die(new Error('Session update thread entry insert did not return a row'))

                return {
                  result: toSessionUpdateValue(inserted, session),
                  events: [
                    taskLiveEvent({
                      type: LiveEventTypes.SessionUpdateCreated,
                      actor,
                      workspaceId: session.workspaceId,
                      teamId: session.teamId,
                      taskId: session.taskId,
                      sessionId: session.id,
                      source: `/workspaces/${session.workspaceId}/tasks/${session.taskId}/sessions/${session.id}/updates/${inserted.id}`,
                      subject: inserted.id,
                      time: inserted.createdAt,
                      data: { sessionUpdateId: inserted.id, threadEntryId: threadEntry.id, kind: inserted.kind }
                    })
                  ]
                }
              })
          })

          if (update === undefined) return yield* new InternalError({ message: 'Session update did not return a row' })
          yield* audit.record({
            actor,
            workspaceId: session.workspaceId,
            action: 'session_update_recorded',
            entityType: 'session_update',
            entityId: update.id,
            metadata: { sessionId: session.id, taskId: session.taskId, kind: input.kind }
          })

          return update
        })
    })
  })
)
