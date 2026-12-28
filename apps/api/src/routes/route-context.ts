import * as RuntimeType from '@kitman/core/runtime-type'
import { TeamReader } from '@kitman/db/team-reader'
import * as Effect from 'effect/Effect'
import { teamReaderOf, type ActorContext, type ActorCredentialType, type ConverseScope } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'

export type RouteContextCandidates = {
  readonly actor?: unknown
  readonly run?: unknown
}

type PublicRouteContextContract = {
  readonly run: RunEffect<never>
}

type AuthenticatedRouteContextContract = PublicRouteContextContract & {
  readonly actor: ActorContext
}

/** The actor and run values the auth and effect plugins attach to an Elysia handler context. */
export function routeContextCandidates<ContextValue extends object>(context: ContextValue): RouteContextCandidates {
  return {
    actor: Object.getOwnPropertyDescriptor(context, 'actor')?.value,
    run: Object.getOwnPropertyDescriptor(context, 'run')?.value
  }
}

function nonEmptyStringProperty<ValueObject extends object>(value: ValueObject, key: string): string | undefined {
  const property: RouteContextCandidates['actor'] = Object.getOwnPropertyDescriptor(value, key)?.value

  return RuntimeType.isString(property) && property.length > 0 ? property : undefined
}

function credentialTypeProperty<ValueObject extends object>(value: ValueObject): ActorCredentialType | undefined {
  const credentialType = nonEmptyStringProperty(value, 'credentialType')

  return credentialType === 'human_session' ||
    credentialType === 'human_oauth' ||
    credentialType === 'agent_auth' ||
    credentialType === 'converse'
    ? credentialType
    : undefined
}

/** The converse scope the actor plugin attached; it only ever comes from a verified converse credential. */
function converseProperty<ValueObject extends object>(value: ValueObject): ConverseScope | undefined {
  const scope: unknown = Object.getOwnPropertyDescriptor(value, 'converse')?.value

  if (!RuntimeType.isObject(scope) || scope === null) return undefined

  const runId = nonEmptyStringProperty(scope, 'runId')
  const step = nonEmptyStringProperty(scope, 'step')
  const lease = nonEmptyStringProperty(scope, 'lease')
  const grants: unknown = Object.getOwnPropertyDescriptor(scope, 'grants')?.value

  if (runId === undefined || step === undefined || lease === undefined || !Array.isArray(grants)) return undefined

  // SAFETY: the actor plugin builds this scope from the Step's recorded grants.
  return { runId, step, lease, grants: grants as ConverseScope['grants'] }
}

function optionalActorProperties<ValueObject extends object>(value: ValueObject) {
  const workspaceId = nonEmptyStringProperty(value, 'workspaceId')
  const activeWorkspaceId = nonEmptyStringProperty(value, 'activeWorkspaceId')
  const workspaceRole = nonEmptyStringProperty(value, 'workspaceRole')
  const credentialType = credentialTypeProperty(value)

  return {
    ...(workspaceId === undefined ? undefined : { workspaceId }),
    ...(activeWorkspaceId === undefined ? undefined : { activeWorkspaceId }),
    ...(workspaceRole === undefined ? undefined : { workspaceRole }),
    ...(credentialType === undefined ? undefined : { credentialType })
  }
}

function parseActorContext<CandidateType>(candidate: CandidateType): ActorContext | null {
  if (!RuntimeType.isObject(candidate) || candidate === null || Array.isArray(candidate)) return null
  const actorType = nonEmptyStringProperty(candidate, 'actorType')
  const actorId = nonEmptyStringProperty(candidate, 'actorId')

  if (actorId === undefined) return null

  if (actorType === 'human') {
    const userId = nonEmptyStringProperty(candidate, 'userId')

    if (userId === undefined) return null
    const displayName = nonEmptyStringProperty(candidate, 'displayName')
    const email = nonEmptyStringProperty(candidate, 'email')
    const avatarUrl = nonEmptyStringProperty(candidate, 'avatarUrl')
    const timezone = nonEmptyStringProperty(candidate, 'timezone')
    const converse = converseProperty(candidate)

    return {
      actorType,
      actorId,
      userId,
      ...(displayName === undefined ? undefined : { displayName }),
      ...(email === undefined ? undefined : { email }),
      ...(avatarUrl === undefined ? undefined : { avatarUrl }),
      ...(timezone === undefined ? undefined : { timezone }),
      ...(converse === undefined ? undefined : { converse }),
      ...optionalActorProperties(candidate)
    }
  }

  if (actorType === 'delegated_agent') {
    const delegatedByUserId = nonEmptyStringProperty(candidate, 'delegatedByUserId')
    const toolName = nonEmptyStringProperty(candidate, 'toolName')

    if (delegatedByUserId === undefined || toolName === undefined) return null
    const sessionId = nonEmptyStringProperty(candidate, 'sessionId')

    return {
      actorType,
      actorId,
      delegatedByUserId,
      toolName,
      ...(sessionId === undefined ? undefined : { sessionId }),
      ...('inStep' in candidate && candidate.inStep === true ? { inStep: true as const } : undefined),
      ...optionalActorProperties(candidate)
    }
  }

  if (actorType === 'agent') {
    const agentId = nonEmptyStringProperty(candidate, 'agentId')

    if (agentId === undefined) return null
    const runnerId = nonEmptyStringProperty(candidate, 'runnerId')
    const ownerUserId = nonEmptyStringProperty(candidate, 'ownerUserId')

    return {
      actorType,
      actorId,
      agentId,
      ...(runnerId === undefined ? undefined : { runnerId }),
      ...(ownerUserId === undefined ? undefined : { ownerUserId }),
      ...optionalActorProperties(candidate)
    }
  }

  return null
}

function routeRun<Requirements, CandidateType>(candidate: CandidateType): RunEffect<Requirements> {
  if (!RuntimeType.isFunction(candidate)) throw new TypeError('Route context is missing run')

  // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
  return candidate as RunEffect<Requirements>
}

export function createPublicRouteContextParser<ContextType extends PublicRouteContextContract>() {
  return <RunCandidateType>(runCandidate: RunCandidateType): Pick<ContextType, 'run'> => ({
    run: routeRun<never, RunCandidateType>(runCandidate)
  })
}

export function createAuthenticatedRouteContextParser<ContextType extends AuthenticatedRouteContextContract>() {
  return <ActorCandidateType, RunCandidateType>(
    actorCandidate: ActorCandidateType,
    runCandidate: RunCandidateType
  ): Pick<ContextType, 'actor' | 'run'> => {
    const actor = parseActorContext(actorCandidate)

    if (actor === null) throw new TypeError('Route context has an invalid actor')

    const run = routeRun<never, RunCandidateType>(runCandidate)
    const reader = teamReaderOf(actor)

    return { actor, run: effect => run(Effect.provideService(effect, TeamReader, reader)) }
  }
}
