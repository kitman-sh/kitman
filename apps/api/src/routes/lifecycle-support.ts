import type { JsonObject } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { ActorContext } from '../auth/actor-context'
import { OperationalHttpError, toApiError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import type { EventService, RunStore, ScheduleHost, ScheduleVersionStore } from '@kitman/application'
import type { LiveEventService } from '../services/live-event.service'
import type { TeamService } from '../services/team-context.service'
import { TeamService as TeamServiceTag } from '../services/team-context.service'
import {
  requireTeamContentAccessForActor,
  WorkspaceAccessService,
  teamContent
} from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser } from './route-context'

type LifecycleRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<
    | RunStore
    | TeamService
    | EventService
    | ScheduleVersionStore
    | ScheduleHost
    | WorkspaceAccessService
    | LiveEventService
  >
}

export const parseLifecycleRouteContext = createAuthenticatedRouteContextParser<LifecycleRouteContext>()

type LifecycleServices =
  | RunStore
  | TeamService
  | EventService
  | ScheduleVersionStore
  | ScheduleHost
  | WorkspaceAccessService
  | LiveEventService

export function record<ValueType>(value: ValueType, label: string): JsonObject {
  const json = value === null || !RuntimeType.isObject(value) ? undefined : RuntimeType.toJsonValue(value)

  if (json === undefined || !RuntimeType.isJsonObject(json))
    throw new OperationalHttpError(400, 'VALIDATION_FAILED', `${label} must be an object`)

  return json
}

export function stringValue<ValueType>(value: ValueType, label: string): string {
  if (!RuntimeType.isString(value) || value.length === 0)
    throw new OperationalHttpError(400, 'VALIDATION_FAILED', `${label} is required`)

  return value
}

export function enumValue<T extends string, ValueType = unknown>(
  value: ValueType,
  label: string,
  values: readonly T[]
): T {
  const candidate = stringValue(value, label)

  // SAFETY: widening for a membership check; the value itself is not narrowed by this cast.
  if (!values.includes(candidate as T)) throw new OperationalHttpError(400, 'VALIDATION_FAILED', `${label} is invalid`)

  // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
  return candidate as T
}

export function idempotencyKey(request: Request): string {
  const key = request.headers.get('idempotency-key')

  if (key === null || key.trim().length === 0)
    throw new OperationalHttpError(400, 'VALIDATION_FAILED', 'Idempotency-Key is required for mutations')

  return key
}

export function expectedResourceVersion(request: Request): number {
  const value = request.headers.get('if-match')

  if (value === null) throw new OperationalHttpError(428, 'VERSION_CONFLICT', 'If-Match is required for this mutation')
  const match = /^(?:W\/)?"?(\d+)"?$/.exec(value.trim())

  if (match === null)
    throw new OperationalHttpError(400, 'VALIDATION_FAILED', 'If-Match must contain a resource version')
  const version = Number(match[1])

  if (!Number.isSafeInteger(version) || version < 0)
    throw new OperationalHttpError(400, 'VALIDATION_FAILED', 'If-Match must contain a non-negative resource version')

  return version
}

export function actorRef(actor: ActorContext) {
  if (actor.actorType === 'human') return { actorType: 'human' as const, actorId: actor.actorId }

  if (actor.actorType === 'delegated_agent')
    return { actorType: 'delegated_agent' as const, actorId: actor.actorId, delegatedByUserId: actor.delegatedByUserId }

  return {
    actorType: 'agent' as const,
    actorId: actor.actorId,
    agentIdentityId: actor.agentId,
    ...(actor.runnerId === undefined ? undefined : { runnerId: actor.runnerId })
  }
}

function applicationCode<ErrorType>(error: ErrorType) {
  if (error !== null && RuntimeType.isObject(error) && 'code' in error) {
    const code = error.code

    if (RuntimeType.isString(code)) return code
  }
}

function operationalErrorMapping(code: string | undefined): readonly [string, number] {
  switch (code) {
    case 'not_found':
      return ['RESOURCE_NOT_FOUND', 404]
    case 'forbidden':
      return ['FORBIDDEN', 403]
    case 'idempotency_conflict':
      return ['IDEMPOTENCY_CONFLICT', 409]
    case 'version_conflict':
    case 'migration_version_conflict':
    case 'run_resource_version_conflict':
      return ['VERSION_CONFLICT', 409]
    case 'run_control_not_allowed':
    case 'run_step_control_not_allowed':
    case 'run_step_active_lease':
    case 'run_step_lease_missing':
    case 'run_step_required':
    case 'run_step_lease_conflict':
      return ['CONTROL_CONFLICT', 409]
    case 'durability_unavailable':
      return ['DURABILITY_UNAVAILABLE', 503]
    case 'validation_failed':
    case 'bad_request':
    case 'invalid_idempotency_key':
    case 'invalid_step_key':
    case 'required_loop_step_skipped':
      return ['VALIDATION_FAILED', 400]
    default:
      return ['INTERNAL_ERROR', 500]
  }
}

function operationalError<ErrorType>(error: ErrorType): OperationalHttpError {
  if (error instanceof OperationalHttpError) return error
  const code = applicationCode(error)
  const message = error instanceof Error ? error.message : 'Internal error'
  const mapped = operationalErrorMapping(code)

  return new OperationalHttpError(mapped[1], mapped[0], message, {
    retryable: mapped[0] === 'DURABILITY_UNAVAILABLE'
  })
}

export function runOperational<A>(
  run: RunEffect<LifecycleServices>,
  effect: Effect.Effect<A, Error, LifecycleServices>
) {
  return run(effect.pipe(Effect.catchCause(cause => Effect.fail(operationalError(Cause.squash(cause))))))
}

export function requireWorkspaceAccess(actor: ActorContext, workspaceId: string) {
  return Effect.gen(function* () {
    const access = yield* WorkspaceAccessService
    yield* access.requireWorkspaceMember(actor, workspaceId)
  })
}

export function requireTeamAccess(actor: ActorContext, teamId: string) {
  return Effect.gen(function* () {
    const teams = yield* TeamServiceTag
    const access = yield* WorkspaceAccessService

    const team = yield* teams.get(teamId).pipe(Effect.mapError(toApiError))

    yield* requireTeamContentAccessForActor(access, actor, teamContent(team))

    return team
  })
}

export function unsupported(capability: string): never {
  throw new OperationalHttpError(501, 'CAPABILITY_UNSUPPORTED', `${capability} is not implemented in this slice`, {
    details: { capability }
  })
}
