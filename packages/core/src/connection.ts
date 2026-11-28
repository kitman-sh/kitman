import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { RunActorRef, RunSchemaRef } from './run'

const ConnectionEventRule = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(160)),
  schema: RunSchemaRef
})

const ConnectionSecretRef = Schema.Struct({
  kind: Schema.Literal('secret_ref'),
  ref: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
})

export const Connection = Schema.Struct({
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  owner: RunActorRef,
  provider: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  scopes: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))).check(
    Schema.isMaxLength(100),
    Schema.isUnique()
  ),
  allowedEvents: Schema.Array(ConnectionEventRule).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  secretRefs: Schema.Array(ConnectionSecretRef).check(Schema.isMaxLength(20)),
  health: Schema.Literals(['healthy', 'degraded', 'unavailable']),
  deliveryCursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export type Connection = (typeof Connection)['Type']

type ConnectionEventRule = (typeof ConnectionEventRule)['Type']

type ConnectionSecretRef = (typeof ConnectionSecretRef)['Type']
