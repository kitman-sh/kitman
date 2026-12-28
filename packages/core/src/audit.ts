import * as Schema from 'effect/Schema'
import { isDateTime, Numeric } from './schema'

export const AuditEvent = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  actorType: Schema.String,
  actorId: Schema.String,
  delegatedByUserId: Schema.Union([Schema.String, Schema.Null]),
  action: Schema.String,
  entityType: Schema.String,
  entityId: Schema.String,
  metadata: Schema.Record(Schema.String, Schema.Unknown),
  createdAt: Schema.String
})

export const AuditEventListQuery = Schema.Struct({
  /** Only what the caller did, or their own agent did for them; anyone in the Workspace may list those. */
  mine: Schema.optionalKey(Schema.Literal('true')),
  entityType: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
  entityId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
  action: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  actorType: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
  actorId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
  search: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
  target: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
  team: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
  task: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
  loop: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
  proposal: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
  risk: Schema.optionalKey(Schema.Union([Schema.Literal('high'), Schema.Literal('medium'), Schema.Literal('low')])),
  createdAfter: Schema.optionalKey(Schema.String.check(isDateTime)),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000))),
  limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)))
})

const AuditEventListPageInfo = Schema.Struct({
  limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)),
  hasNextPage: Schema.Boolean,
  nextCursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)))
})

export const AuditEventList = Schema.Struct({
  items: Schema.Array(AuditEvent),
  pageInfo: AuditEventListPageInfo
})

export type AuditEvent = (typeof AuditEvent)['Type']

export type AuditEventListQuery = (typeof AuditEventListQuery)['Type']

type AuditEventListPageInfo = (typeof AuditEventListPageInfo)['Type']

export type AuditEventList = (typeof AuditEventList)['Type']
