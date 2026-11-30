import * as Schema from 'effect/Schema'
import { Id } from './common'

const ActorWorkspaceFields = {
  workspaceId: Schema.optionalKey(Id),
  activeWorkspaceId: Schema.optionalKey(Id),
  workspaceRole: Schema.optionalKey(Schema.String)
}

export const ActorCredentialType = Schema.Union([
  Schema.Literal('human_session'),
  Schema.Literal('human_oauth'),
  Schema.Literal('agent_auth')
])

const HumanCredentialType = Schema.Union([Schema.Literal('human_session'), Schema.Literal('human_oauth')])

const HumanPresentationFields = {
  displayName: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
  email: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(320))),
  avatarUrl: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_048)))
}

export const Me = Schema.Union([
  Schema.Struct({
    actorType: Schema.Literal('human'),
    actorId: Id,
    userId: Id,
    credentialType: HumanCredentialType,
    ...HumanPresentationFields,
    ...ActorWorkspaceFields
  }),
  Schema.Struct({
    actorType: Schema.Literal('delegated_agent'),
    actorId: Id,
    delegatedByUserId: Id,
    toolName: Schema.String,
    credentialType: Schema.Literal('agent_auth'),
    ...ActorWorkspaceFields
  }),
  Schema.Struct({
    actorType: Schema.Literal('agent'),
    actorId: Id,
    agentId: Id,
    credentialType: Schema.Literal('agent_auth'),
    ...ActorWorkspaceFields
  })
])

export type Me = (typeof Me)['Type']
