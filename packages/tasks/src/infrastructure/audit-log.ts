import { createId } from '@kitman/core'
import { auditEvents } from '@kitman/db'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { AuditLog } from '../application'
import { TasksDb } from './db'

export const AuditLogLive = Layer.effect(
  AuditLog,
  Effect.map(TasksDb, db =>
    AuditLog.of({
      record: entry =>
        db
          .insert(auditEvents)
          .values({
            id: createId(),
            workspaceId: entry.workspaceId,
            actorType: entry.actor.type,
            actorId: entry.actor.id,
            action: entry.action,
            entityType: entry.entity.type,
            entityId: entry.entity.id
          })
          .pipe(Effect.asVoid, Effect.orDie)
    })
  )
)
