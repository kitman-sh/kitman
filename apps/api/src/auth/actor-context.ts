import type { TeamReaderValue } from '@kitman/db/team-reader'
import type { ConversationGrant } from '@kitman/core/conversation'
import * as RuntimeType from '@kitman/core/runtime-type'
import { UserId, type Actor } from '@kitman/tasks/domain'

export type ActorCredentialType = 'human_session' | 'human_oauth' | 'agent_auth' | 'converse'

/** What a converse credential is bound to: one conversation's live lease, and the writes its Step grants. */
export type ConverseScope = {
  readonly runId: string
  readonly step: string
  readonly lease: string
  readonly grants: readonly ConversationGrant[]
}

export type ActorContext =
  | {
      readonly actorType: 'human'
      readonly actorId: string
      readonly userId: string
      readonly displayName?: string
      readonly email?: string
      readonly avatarUrl?: string
      readonly timezone?: string
      readonly workspaceId?: string
      readonly activeWorkspaceId?: string
      readonly workspaceRole?: string
      readonly credentialType?: ActorCredentialType
      /** The OAuth client the bearer was issued to. */
      readonly oauthClientId?: string
      /** Set for a converse session acting as the Run's starter: its writes are limited to its Step's grants. */
      readonly converse?: ConverseScope
    }
  | {
      readonly actorType: 'delegated_agent'
      readonly actorId: string
      readonly delegatedByUserId: string
      readonly toolName: string
      /** The session its client says it calls from. */
      readonly sessionId?: string
      /** Calls with a Step's credential, so from inside a Run. */
      readonly inStep?: true
      readonly workspaceId?: string
      readonly activeWorkspaceId?: string
      readonly workspaceRole?: string
      readonly credentialType?: ActorCredentialType
    }
  | {
      readonly actorType: 'agent'
      readonly actorId: string
      readonly agentId: string
      readonly runnerId?: string
      /** A personal Runner's owner, whom it reads as. */
      readonly ownerUserId?: string
      readonly workspaceId?: string
      readonly activeWorkspaceId?: string
      readonly credentialType?: ActorCredentialType
    }

/** The actor as Task management records it; a delegated tool acts on behalf of its person. */
export function taskActor(actor: ActorContext): Actor {
  switch (actor.actorType) {
    case 'human':
      return { type: 'human', id: actor.userId }
    case 'delegated_agent':
      return { type: 'agent', id: actor.actorId, onBehalfOf: actor.delegatedByUserId }
    case 'agent':
      return { type: 'agent', id: actor.actorId }
  }
}

/** Whom the actor reads for: its person, or nobody for an agent acting alone. A personal Runner reads as its owner. */
export function teamReaderOf(actor: ActorContext): TeamReaderValue {
  switch (actor.actorType) {
    case 'human':
      return { person: actor.userId }
    case 'delegated_agent':
      return { person: actor.delegatedByUserId }
    case 'agent':
      if (actor.ownerUserId !== undefined) return { person: actor.ownerUserId }

      return { person: undefined, ...(actor.runnerId === undefined ? undefined : { runner: actor.runnerId }) }
  }
}

/** The person viewing, when it is one; agents are members of no Team. */
export function taskViewer(actor: ActorContext) {
  return actor.actorType === 'human' ? UserId.make(actor.userId) : undefined
}

function objectValue<ValueType>(value: ValueType): object | undefined {
  return RuntimeType.isObject(value) && value !== null ? value : undefined
}

function stringProperty<ValueObject extends object>(value: ValueObject | undefined, key: string) {
  if (!value || !(key in value)) return
  const property = Object.getOwnPropertyDescriptor(value, key)?.value

  return RuntimeType.isString(property) && property.length > 0 ? property : undefined
}

/**
 * Stable authorization identity for work that may be initiated by a delegated
 * tool and resolved later by its delegating human. Runtime/session identity is
 * deliberately not used here: a delegated Agent Auth session has a different
 * actor id from the human session that owns its authority.
 */
export function canonicalActorIdentity(actor: ActorContext) {
  if (actor.actorType === 'delegated_agent') return `human:${actor.delegatedByUserId}`

  if (actor.actorType === 'human') return `human:${actor.userId}`

  return `agent:${actor.agentId}`
}

export function oauthUserInfoToActorContext<UserInfoType>(userInfo: UserInfoType): ActorContext | null {
  const value = objectValue(userInfo)
  const sub = stringProperty(value, 'sub')
  const displayName = stringProperty(value, 'name')
  const email = stringProperty(value, 'email')
  const avatarUrl = stringProperty(value, 'picture')
  const timezone = stringProperty(value, 'zoneinfo')
  const oauthClientId = stringProperty(value, 'kitman_client_id')

  if (!sub) return null

  return {
    actorType: 'human',
    actorId: sub,
    userId: sub,
    credentialType: 'human_oauth',
    ...(displayName === undefined ? undefined : { displayName }),
    ...(email === undefined ? undefined : { email }),
    ...(avatarUrl === undefined ? undefined : { avatarUrl }),
    ...(timezone === undefined ? undefined : { timezone }),
    ...(oauthClientId === undefined ? undefined : { oauthClientId })
  }
}
