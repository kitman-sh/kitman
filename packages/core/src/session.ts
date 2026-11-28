import * as Schema from 'effect/Schema'
import { ActorType, Id, Timestamp } from './common'

export const SessionStatuses = ['active', 'ended'] as const

export const DefaultSessionStatus = 'active' satisfies (typeof SessionStatuses)[number]

export const SessionStatus = Schema.Union([Schema.Literal('active'), Schema.Literal('ended')])

export const SessionUpdateKind = Schema.Union([
  Schema.Literal('note'),
  Schema.Literal('question'),
  Schema.Literal('answer'),
  Schema.Literal('decision'),
  Schema.Literal('blocker'),
  Schema.Literal('finding'),
  Schema.Literal('handoff'),
  Schema.Literal('test_result'),
  Schema.Literal('file_reference'),
  Schema.Literal('status_change'),
  Schema.Literal('assignment_change'),
  Schema.Literal('link')
])

export const Session = Schema.Struct({
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  taskId: Id,
  actorType: ActorType,
  actorId: Id,
  actorName: Schema.optionalKey(Schema.String),
  delegatedByUserId: Schema.optionalKey(Id),
  agentName: Schema.optionalKey(Schema.String),
  agentIdentityId: Schema.optionalKey(Id),
  runtimeMetadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  modelMetadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  status: SessionStatus,
  summary: Schema.optionalKey(Schema.String),
  startedAt: Timestamp,
  endedAt: Schema.optionalKey(Timestamp),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export const SessionCreate = Schema.Struct({
  summary: Schema.optionalKey(Schema.String),
  agentIdentityId: Schema.optionalKey(Id),
  runtimeMetadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  modelMetadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
})

export const SessionEnd = Schema.Struct({
  summary: Schema.optionalKey(Schema.String)
})

export const SessionList = Schema.Struct({ items: Schema.Array(Session) })

export const SessionUpdate = Schema.Struct({
  id: Id,
  sessionId: Id,
  taskId: Id,
  kind: SessionUpdateKind,
  content: Schema.String.check(Schema.isMinLength(1)),
  metadata: Schema.Record(Schema.String, Schema.Unknown),
  createdAt: Timestamp
})

export const SessionUpdateList = Schema.Struct({ items: Schema.Array(SessionUpdate) })

export const SessionUpdateCreate = Schema.Struct({
  kind: SessionUpdateKind,
  content: Schema.String.check(Schema.isMinLength(1)),
  metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
})

export type SessionStatus = (typeof SessionStatus)['Type']

export type SessionUpdateKind = (typeof SessionUpdateKind)['Type']

export type Session = (typeof Session)['Type']

export type SessionCreate = (typeof SessionCreate)['Type']

export type SessionEnd = (typeof SessionEnd)['Type']

export type SessionList = (typeof SessionList)['Type']

export type SessionUpdate = (typeof SessionUpdate)['Type']

export type SessionUpdateList = (typeof SessionUpdateList)['Type']

export type SessionUpdateCreate = (typeof SessionUpdateCreate)['Type']
