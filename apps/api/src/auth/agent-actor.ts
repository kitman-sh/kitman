import { agentSessionHeader } from '@kitman/core/persons-decision'
import * as RuntimeType from '@kitman/core/runtime-type'
import { agentHosts, agents, members, personalAgentIdentityDefaults, runners } from '@kitman/db'
import { RunnerHeaders } from '@kitman/live/rpc/runner'
import { StepCredentialHeader } from '../routes/step-attempts'
import { and, eq, isNotNull, ne, notInArray, or } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { ForbiddenError } from '../http-error'
import { Db } from '../infra/db'
import type { ActorContext } from './actor-context'

/** The Workspace, and the Runner, that Kitman's own rows give an autonomous agent identity (ADR-0068). */
export type AgentBinding = { readonly workspaceId: string; readonly runnerId?: string; readonly ownerUserId?: string }

export class AgentBindings extends Context.Service<
  AgentBindings,
  {
    /** `runnerId` is the Runner the request names; naming one the identity was not provisioned for is refused. */
    readonly find: (agentId: string, runnerId: string | undefined) => Effect.Effect<AgentBinding | undefined, Error>
    /**
     * Whether the identity still holds Runner `runnerId`, read from rows only: a lapsed session (`expired`) still
     * does, since Agent Auth reactivates it on the next signed request.
     */
    readonly holdsRunner: (agentId: string, runnerId: string) => Effect.Effect<boolean, Error>
  }
>()('AgentBindings') {}

export const AgentBindingsLive = Layer.effect(
  AgentBindings,
  Effect.gen(function* () {
    const db = yield* Db

    const find = (agentId: string, requestedRunnerId: string | undefined) =>
      Effect.gen(function* () {
        const [runner] = yield* db
          .select({
            id: runners.id,
            workspaceId: runners.workspaceId,
            scopeKind: runners.scopeKind,
            owner: members.userId
          })
          .from(runners)
          .leftJoin(
            members,
            and(eq(members.organizationId, runners.workspaceId), eq(members.userId, runners.ownerUserId))
          )
          .where(and(eq(runners.agentIdentityId, agentId), isNotNull(runners.credentialProvisionedAt)))
          .limit(1)

        if (requestedRunnerId !== undefined && runner?.id !== requestedRunnerId)
          return yield* new ForbiddenError('Runner credential required')

        if (runner !== undefined && (runner.scopeKind !== 'personal' || runner.owner !== null))
          return {
            workspaceId: runner.workspaceId,
            runnerId: runner.id,
            ...(runner.scopeKind === 'personal' && runner.owner !== null ? { ownerUserId: runner.owner } : undefined)
          }

        const [personal] = yield* db
          .select({ workspaceId: personalAgentIdentityDefaults.workspaceId })
          .from(personalAgentIdentityDefaults)
          .innerJoin(
            members,
            and(
              eq(members.organizationId, personalAgentIdentityDefaults.workspaceId),
              eq(members.userId, personalAgentIdentityDefaults.userId)
            )
          )
          .where(eq(personalAgentIdentityDefaults.agentIdentityId, agentId))
          .limit(1)

        return personal
      })

    const holdsRunner = (agentId: string, runnerId: string) =>
      db
        .select({ id: runners.id })
        .from(runners)
        .innerJoin(agents, eq(agents.id, runners.agentIdentityId))
        .innerJoin(agentHosts, eq(agentHosts.id, agents.hostId))
        .leftJoin(
          members,
          and(eq(members.organizationId, runners.workspaceId), eq(members.userId, runners.ownerUserId))
        )
        .where(
          and(
            eq(runners.id, runnerId),
            eq(runners.agentIdentityId, agentId),
            isNotNull(runners.credentialProvisionedAt),
            notInArray(agents.status, ['revoked', 'rejected', 'pending']),
            ne(agentHosts.status, 'revoked'),
            or(ne(runners.scopeKind, 'personal'), isNotNull(members.userId))
          )
        )
        .limit(1)
        .pipe(Effect.map(rows => rows.length > 0))

    return AgentBindings.of({ find, holdsRunner })
  })
)

function objectProperty<ValueType>(value: ValueType, key: string): object | undefined {
  if (!RuntimeType.isObject(value) || value === null) return
  const property = Object.getOwnPropertyDescriptor(value, key)?.value

  return RuntimeType.isObject(property) && property !== null ? property : undefined
}

function stringProperty<ValueType>(value: ValueType, key: string) {
  if (!RuntimeType.isObject(value) || value === null) return
  const property = Object.getOwnPropertyDescriptor(value, key)?.value

  return RuntimeType.isString(property) && property.length > 0 ? property : undefined
}

/** The grant only Kitman's own MCP setup gives a delegated tool, to act as its person on the Kitman API. */
export const kitmanApiCapability = 'kitman_api'

/** Whether the session's grants, narrowed by the JWT's capabilities claim, include an active `kitman_api`. */
function holdsKitmanApi<AgentType>(agent: AgentType) {
  const grants =
    RuntimeType.isObject(agent) && agent !== null
      ? Object.getOwnPropertyDescriptor(agent, 'capabilityGrants')?.value
      : undefined

  return (
    Array.isArray(grants) &&
    grants.some(
      grant =>
        stringProperty(grant, 'capability') === kitmanApiCapability && stringProperty(grant, 'status') === 'active'
    )
  )
}

const sessionIdPattern = /^[\w-]{1,120}$/u

/** The session the client names; one that is no plain id is as good as none. */
const sessionIdOf = (headers: Headers) => {
  const sessionId = headers.get(agentSessionHeader)

  return sessionId !== null && sessionIdPattern.test(sessionId) ? sessionId : undefined
}

/**
 * The actor an Agent Auth session acts as. The agent's metadata is display only and never read here. A delegated
 * session acts on the Kitman API only with `kitman_api`; capability execution runs on the plugin's own grants.
 */
export const agentSessionActor = <AgentSessionType>(
  agentSession: AgentSessionType,
  headers: Headers,
  access: 'api' | 'capability' = 'api'
) =>
  Effect.gen(function* () {
    const agent = objectProperty(agentSession, 'agent')
    const agentId = stringProperty(agent, 'id')

    if (agentId === undefined) return null

    if (stringProperty(agent, 'mode') === 'delegated') {
      const userId = stringProperty(objectProperty(agentSession, 'user'), 'id')

      if (userId === undefined) return null

      if (access === 'api' && !holdsKitmanApi(agent))
        return yield* new ForbiddenError('This tool has no Kitman API grant; run `kitman mcp setup` to give it one')

      const sessionId = sessionIdOf(headers)

      return {
        actorType: 'delegated_agent',
        actorId: agentId,
        delegatedByUserId: userId,
        toolName: stringProperty(agent, 'name') ?? 'agent',
        ...(sessionId === undefined ? undefined : { sessionId }),
        ...(headers.has(StepCredentialHeader) ? { inStep: true as const } : undefined),
        credentialType: 'agent_auth'
      } satisfies ActorContext
    }

    const binding = yield* (yield* AgentBindings).find(agentId, headers.get(RunnerHeaders.runnerId) ?? undefined)

    return {
      actorType: 'agent',
      actorId: agentId,
      agentId,
      credentialType: 'agent_auth',
      ...(binding?.runnerId === undefined ? undefined : { runnerId: binding.runnerId }),
      ...(binding?.ownerUserId === undefined ? undefined : { ownerUserId: binding.ownerUserId }),
      ...(binding === undefined
        ? undefined
        : { workspaceId: binding.workspaceId, activeWorkspaceId: binding.workspaceId })
    } satisfies ActorContext
  })
