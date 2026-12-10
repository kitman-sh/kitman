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
  Schema.Literal('agent_auth'),
  Schema.Literal('converse')
])

/** `converse`: a converse session's credential, acting as the Run's starter with only its Step's grants. */
const HumanCredentialType = Schema.Union([
  Schema.Literal('human_session'),
  Schema.Literal('human_oauth'),
  Schema.Literal('converse')
])

function isTimeZone(value: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })

    return true
  } catch {
    return false
  }
}

/** An IANA time zone name, such as Europe/Copenhagen. */
export const TimeZone = Schema.String.check(
  Schema.isMaxLength(80),
  Schema.makeFilter((value: string) => isTimeZone(value) || 'an IANA time zone, such as Europe/Copenhagen')
)

export const DisplayName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))

const HumanPresentationFields = {
  displayName: Schema.optionalKey(DisplayName),
  email: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(320))),
  avatarUrl: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_048))),
  timezone: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)))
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
