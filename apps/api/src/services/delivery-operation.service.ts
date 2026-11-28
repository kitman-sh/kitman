import { currentDate } from '@kitman/core/time'
import {
  DeliveryPolicyStore,
  ExternalEffectLedger,
  deliveryAttemptFromRow,
  deliveryPolicyFromRow,
  executeGitHubExternalEffect,
  executeGitLabExternalEffect,
  planGitHubDeliveryOperation,
  planGitLabDeliveryOperation,
  stepAttemptSummaryColumns
} from '@kitman/application'
import {
  canonicalSha256,
  createId,
  DeliveryAttemptStatuses,
  DeliveryReconciliationStates,
  LoopCapabilityKinds,
  type ForgeCapability,
  type DeliveryAttempt,
  type DeliveryOperationAvailability,
  type DeliveryOperationRequest,
  type DeliveryOperationResult,
  type DeliveryPolicy,
  type LoopCapabilityKind
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  changeRequests,
  deliveryAttemptObservations,
  deliveryAttempts,
  deliveryPolicies,
  integrations,
  stepAttempts,
  workUnits,
  teams,
  repoBindings,
  runs,
  tasks
} from '@kitman/db'
import { and, desc, eq, inArray } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, InternalError, NotFoundError } from '../http-error'
import { Db } from '../infra/db'
import { forgeCapabilities, forgeConnectionSettings, ForgeConnectionService } from './forge-connection.service'
import { forgeFetch } from './forge-http'
import { ForgeClient } from '../forge-gateway/client'
import { deliveryRefusal, executeDelivery, lookupDelivery } from '../forge-gateway/delivery'
import { refusal } from '../forge-gateway/errors'
import { DeliveryForge } from '../forge-gateway/forge'
import { forgeProvider } from '../forge-gateway/provider'
import { authorizeDeliveryOperation } from './delivery-operation-authorization'
import { requireTeamContentAccessForActor, WorkspaceAccessService, teamContent } from './workspace-access.service'

interface DeliveryOperationServiceValue {
  readonly list: (
    actor: ActorContext,
    taskId: string
  ) => Effect.Effect<{ readonly items: DeliveryOperationAvailability[] }, Error>
  readonly execute: (
    actor: ActorContext,
    request: DeliveryOperationRequest
  ) => Effect.Effect<DeliveryOperationResult, Error>
}

export class DeliveryOperationService extends Context.Service<
  DeliveryOperationService,
  DeliveryOperationServiceValue
>()('DeliveryOperationService') {}

type IntegrationRow = typeof integrations.$inferSelect

type RepoBindingRow = typeof repoBindings.$inferSelect

type ChangeRequestRow = typeof changeRequests.$inferSelect

type IntegrationSettings = {
  readonly host?: string
  readonly authKind?: string
  readonly installationId?: string
  readonly externalAccountId?: string
  readonly scopes?: readonly string[]
}

export function integrationSettings(row: IntegrationRow): IntegrationSettings {
  const value = row.settingsJson

  return {
    ...(RuntimeType.isString(value.host) ? { host: value.host } : undefined),
    ...(RuntimeType.isString(value.authKind) ? { authKind: value.authKind } : undefined),
    ...(RuntimeType.isString(value.installationId) ? { installationId: value.installationId } : undefined),
    ...(RuntimeType.isString(value.externalAccountId) ? { externalAccountId: value.externalAccountId } : undefined),
    ...(Array.isArray(value.scopes) && value.scopes.every(RuntimeType.isString) ? { scopes: value.scopes } : undefined)
  }
}

function projectedCapabilities(row: IntegrationRow): readonly ForgeCapability[] {
  const settings = integrationSettings(row)

  if (settings.authKind === undefined) return []

  return forgeCapabilities({
    // SAFETY: stored settings are validated against these auth kinds when the connection is saved.
    authKind: settings.authKind as
      | 'github_app'
      | 'gitlab_personal_access_token'
      | 'gitlab_group_token'
      | 'gitlab_project_token',
    ...(settings.installationId === undefined ? undefined : { installationId: settings.installationId }),
    ...(settings.scopes === undefined ? undefined : { scopes: settings.scopes })
  })
}

function deliveryAttemptStatus(value: string) {
  const status = DeliveryAttemptStatuses.find(candidate => candidate === value)

  if (status === undefined) throw new Error('Stored DeliveryAttempt observation status is invalid')

  return status
}

function deliveryReconciliationState(value: string) {
  const state = DeliveryReconciliationStates.find(candidate => candidate === value)

  if (state === undefined) throw new Error('Stored DeliveryAttempt observation reconciliation state is invalid')

  return state
}

function loopCapabilities(value: RuntimeType.JsonValue): LoopCapabilityKind[] {
  if (!Array.isArray(value)) throw new Error('Stored Loop capabilities are invalid')

  return value.map(item => {
    const capability = LoopCapabilityKinds.find(candidate => candidate === item)

    if (capability === undefined) throw new Error('Stored Loop capability is invalid')

    return capability
  })
}

function operationAvailability(input: {
  readonly actor: ActorContext
  readonly attempt: DeliveryAttempt
  readonly policy: DeliveryPolicy
  readonly binding: RepoBindingRow | undefined
  /** What the Run behind the Work Unit was granted. */
  readonly capabilities: readonly string[]
  readonly connection: IntegrationRow | undefined
  readonly changeRequest: ChangeRequestRow | undefined
}): DeliveryOperationAvailability {
  const availability = authorizeDeliveryOperation({
    attempt: input.attempt,
    policy: input.policy,
    repoBindingId: input.binding?.id ?? '',
    repoBindingProvider: input.binding?.provider ?? '',
    providerCapabilities: input.connection === undefined ? [] : projectedCapabilities(input.connection),
    loopCapabilities: loopCapabilities(RuntimeType.toJsonValue(input.capabilities)),
    actorAuthorized:
      input.policy.allowedDeliveryAgentIdentityId === undefined ||
      input.actor.actorType === 'human' ||
      input.actor.actorId === input.policy.allowedDeliveryAgentIdentityId
  })

  const changeRequest = input.changeRequest

  if (changeRequest === undefined) return availability

  const enriched: DeliveryOperationAvailability = {
    ...availability,
    changeRequestId: changeRequest.id,
    draft: changeRequest.draft,
    changeRequestState: changeRequest.status,
    ...(changeRequest.providerMetadataJson.bodyDigest === undefined
      ? undefined
      : { expectedBodyDigest: changeRequest.providerMetadataJson.bodyDigest })
  }

  return enriched
}

export const DeliveryOperationServiceLive = Layer.effect(
  DeliveryOperationService,
  Effect.gen(function* () {
    const db = yield* Db
    const workspaceAccess = yield* WorkspaceAccessService
    const forgeConnections = yield* ForgeConnectionService
    const policies = yield* DeliveryPolicyStore
    const ledger = yield* ExternalEffectLedger

    /** Each Run's granted capabilities, which bound what its Work Units may deliver. */
    const grantedCapabilities = (runIds: readonly string[]) =>
      Effect.gen(function* () {
        const rows =
          runIds.length === 0
            ? []
            : yield* db
                .select({ id: runs.id, granted: runs.grantedCapabilities })
                .from(runs)
                .where(inArray(runs.id, [...new Set(runIds)]))

        return new Map(rows.map(row => [row.id, row.granted ?? []]))
      })

    const loadTeam = (actor: ActorContext, teamId: string) =>
      Effect.gen(function* () {
        const [team] = yield* db
          .select({ id: teams.id, workspaceId: teams.organizationId, name: teams.name })
          .from(teams)
          .where(eq(teams.id, teamId))
          .limit(1)

        if (team === undefined) return yield* new NotFoundError('Team not found')
        yield* requireTeamContentAccessForActor(workspaceAccess, actor, teamContent(team))

        return team
      })

    const loadAuthority = (actor: ActorContext, attemptId: string) =>
      Effect.gen(function* () {
        const [attemptRow] = yield* db
          .select()
          .from(deliveryAttempts)
          .where(eq(deliveryAttempts.id, attemptId))
          .limit(1)

        if (attemptRow === undefined) return yield* new NotFoundError('DeliveryAttempt not found')
        yield* loadTeam(actor, attemptRow.teamId)
        const storedAttempt = yield* policies.getAttempt(attemptRow.workspaceId, attemptRow.id)

        const [latestObservation] = yield* db
          .select({
            status: deliveryAttemptObservations.status,
            reconciliationState: deliveryAttemptObservations.reconciliationState
          })
          .from(deliveryAttemptObservations)
          .where(eq(deliveryAttemptObservations.deliveryAttemptId, storedAttempt.id))
          .orderBy(desc(deliveryAttemptObservations.createdAt), desc(deliveryAttemptObservations.id))
          .limit(1)

        const attempt =
          latestObservation === undefined
            ? storedAttempt
            : {
                ...storedAttempt,
                status: deliveryAttemptStatus(latestObservation.status),
                reconciliationState: deliveryReconciliationState(latestObservation.reconciliationState)
              }

        const policy = yield* policies.getPolicy(attempt.workspaceId, attempt.policyId)

        const [binding] = yield* db
          .select()
          .from(repoBindings)
          .where(
            and(
              eq(repoBindings.id, policy.repoBindingId),
              eq(repoBindings.teamId, attempt.teamId),
              eq(repoBindings.status, 'active')
            )
          )
          .limit(1)

        const [loopAttempt] = yield* db
          .select()
          .from(stepAttempts)
          .where(
            and(
              eq(stepAttempts.id, attempt.workUnitId),
              eq(stepAttempts.taskId, attempt.taskId),
              eq(stepAttempts.teamId, attempt.teamId)
            )
          )
          .limit(1)

        const granted =
          loopAttempt === undefined
            ? []
            : ((yield* grantedCapabilities([loopAttempt.runId])).get(loopAttempt.runId) ?? [])

        const connectionRows = yield* db
          .select()
          .from(integrations)
          .where(
            and(
              eq(integrations.workspaceId, attempt.workspaceId),
              eq(integrations.provider, policy.repositoryIdentity.provider),
              eq(integrations.status, 'connected')
            )
          )
          .limit(100)

        const connection = connectionRows.find(
          row => integrationSettings(row).host?.toLowerCase() === policy.repositoryIdentity.host.toLowerCase()
        )

        const [changeRequest] =
          attemptRow.changeRequestId === null
            ? []
            : yield* db.select().from(changeRequests).where(eq(changeRequests.id, attemptRow.changeRequestId)).limit(1)

        const availability = operationAvailability({
          actor,
          attempt,
          policy,
          binding,
          capabilities: granted,
          connection,
          changeRequest
        })

        return {
          attemptRow,
          attempt,
          policy,
          binding,
          loopAttempt,
          granted,
          connection,
          changeRequest,
          availability
        }
      })

    const list = (actor: ActorContext, taskId: string) =>
      Effect.gen(function* () {
        const [task] = yield* db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1)

        if (task === undefined) return yield* new NotFoundError('Task not found')
        yield* requireTeamContentAccessForActor(workspaceAccess, actor, task)

        const teamId = task.teamId

        if (teamId === null) return { items: [] }

        const attemptRows = yield* db
          .select()
          .from(deliveryAttempts)
          .where(eq(deliveryAttempts.taskId, task.id))
          .orderBy(desc(deliveryAttempts.createdAt))
          .limit(100)

        if (attemptRows.length === 0) return { items: [] }

        const attemptIds = attemptRows.map(row => row.id)
        const policyIds = [...new Set(attemptRows.map(row => row.policyId))]
        const workUnitIds = [...new Set(attemptRows.map(row => row.workUnitId))]

        const changeRequestIds = [
          ...new Set(attemptRows.flatMap(row => (row.changeRequestId === null ? [] : [row.changeRequestId])))
        ]

        const workspaceIds = [...new Set(attemptRows.map(row => row.workspaceId))]

        const [policyRows, observationRows, bindingRows, loopAttemptRows, connectionRows, changeRequestRows] =
          yield* Effect.all(
            [
              db.select().from(deliveryPolicies).where(inArray(deliveryPolicies.id, policyIds)),
              db
                .select()
                .from(deliveryAttemptObservations)
                .where(inArray(deliveryAttemptObservations.deliveryAttemptId, attemptIds))
                .orderBy(desc(deliveryAttemptObservations.createdAt), desc(deliveryAttemptObservations.id)),
              db.select().from(repoBindings).where(eq(repoBindings.teamId, teamId)),
              db
                .select(stepAttemptSummaryColumns)
                .from(stepAttempts)
                .leftJoin(workUnits, eq(workUnits.id, stepAttempts.id))
                .where(inArray(stepAttempts.id, workUnitIds)),
              db
                .select()
                .from(integrations)
                .where(and(inArray(integrations.workspaceId, workspaceIds), eq(integrations.status, 'connected'))),
              changeRequestIds.length === 0
                ? Effect.succeed([])
                : db.select().from(changeRequests).where(inArray(changeRequests.id, changeRequestIds))
            ],
            { concurrency: 'unbounded' }
          )

        const capabilitiesByRun = yield* grantedCapabilities(loopAttemptRows.map(row => row.runId))

        const policiesById = new Map(policyRows.map(row => [row.id, deliveryPolicyFromRow(row)]))

        const observationsByAttemptId = new Map<
          string,
          { readonly status: string; readonly reconciliationState: string }
        >()

        for (const row of observationRows)
          if (!observationsByAttemptId.has(row.deliveryAttemptId))
            observationsByAttemptId.set(row.deliveryAttemptId, row)
        const bindingsById = new Map(bindingRows.map(row => [row.id, row]))
        const loopAttemptsById = new Map(loopAttemptRows.map(row => [row.id, row]))
        const changeRequestsById = new Map(changeRequestRows.map(row => [row.id, row]))

        const items = attemptRows.map(attemptRow => {
          const storedAttempt = deliveryAttemptFromRow(attemptRow)
          const observation = observationsByAttemptId.get(attemptRow.id)

          const attempt =
            observation === undefined
              ? storedAttempt
              : {
                  ...storedAttempt,
                  status: deliveryAttemptStatus(observation.status),
                  reconciliationState: deliveryReconciliationState(observation.reconciliationState)
                }

          const policy = policiesById.get(attempt.policyId)

          if (policy === undefined) throw new InternalError({ message: 'DeliveryPolicy not found for DeliveryAttempt' })
          const binding = bindingsById.get(policy.repoBindingId)

          const activeBinding = binding?.status === 'active' && binding.teamId === attempt.teamId ? binding : undefined

          const loopAttempt = loopAttemptsById.get(attempt.workUnitId)

          const authorizedLoopAttempt =
            loopAttempt?.taskId === attempt.taskId && loopAttempt.teamId === attempt.teamId ? loopAttempt : undefined

          const capabilities =
            authorizedLoopAttempt === undefined ? [] : (capabilitiesByRun.get(authorizedLoopAttempt.runId) ?? [])

          const connection = connectionRows.find(
            row =>
              row.workspaceId === attempt.workspaceId &&
              row.provider === policy.repositoryIdentity.provider &&
              integrationSettings(row).host?.toLowerCase() === policy.repositoryIdentity.host.toLowerCase()
          )

          const changeRequest =
            attemptRow.changeRequestId === null ? undefined : changeRequestsById.get(attemptRow.changeRequestId)

          return operationAvailability({
            actor,
            attempt,
            policy,
            binding: activeBinding,
            capabilities,
            connection,
            changeRequest
          })
        })

        return { items }
      })

    const execute = (actor: ActorContext, request: DeliveryOperationRequest) =>
      Effect.gen(function* () {
        const authority = yield* loadAuthority(actor, request.deliveryAttemptId)

        if (authority.attempt.operation !== request.operation)
          return yield* new BadRequestError('Delivery operation must match the immutable DeliveryAttempt operation')

        if (!authority.availability.available)
          return yield* new ForbiddenError(
            `Delivery operation is not authorized: ${authority.availability.reasons.join(', ')}`
          )
        const { binding, connection, loopAttempt } = authority

        if (binding === undefined || connection === undefined || loopAttempt === undefined)
          return yield* new ForbiddenError('Delivery operation authority is incomplete')
        const forgeKind = connection.provider

        // The delivery ledger certifies GitHub and GitLab only; other forges deliver through a Run's steps.
        if (forgeKind !== 'github' && forgeKind !== 'gitlab') return yield* refusal(forgeKind, request.operation)
        const encrypted = connection.encryptedCredentialsJson
        const settings = integrationSettings(connection)

        if (
          encrypted === null ||
          encrypted.version !== 1 ||
          encrypted.algorithm !== 'AES-256-GCM' ||
          settings.externalAccountId === undefined
        )
          return yield* new ForbiddenError('Forge delivery credentials or provider principal are unavailable')

        const providerAccess = yield* forgeConnections.access(connection)

        const liveCapabilities = forgeCapabilities({
          // SAFETY: stored settings are validated against these auth kinds when the connection is saved.
          authKind: settings.authKind as
            | 'github_app'
            | 'gitlab_personal_access_token'
            | 'gitlab_group_token'
            | 'gitlab_project_token'
            | 'gitlab_oauth',
          ...(settings.installationId === undefined ? undefined : { installationId: settings.installationId }),
          ...(providerAccess.scopes === undefined
            ? settings.scopes === undefined
              ? undefined
              : { scopes: settings.scopes }
            : { scopes: providerAccess.scopes })
        })

        const liveAvailability = authorizeDeliveryOperation({
          attempt: authority.attempt,
          policy: authority.policy,
          repoBindingId: binding.id,
          repoBindingProvider: binding.provider,
          providerCapabilities: liveCapabilities,
          loopCapabilities: loopCapabilities(RuntimeType.toJsonValue(authority.granted)),
          actorAuthorized: true
        })

        if (!liveAvailability.available)
          return yield* new ForbiddenError(`${connection.provider} token lacks capability for ${request.operation}`)

        const accountScopeDigest = canonicalSha256({
          contract: `${connection.provider}-account-scope.v1`,
          connectionId: connection.id,
          host: authority.policy.repositoryIdentity.host,
          externalAccountId: settings.externalAccountId
        })

        const now = (yield* currentDate).toISOString()

        const identity = authority.policy.repositoryIdentity

        const provider = forgeProvider(
          {
            forge: forgeKind,
            host: identity.host,
            token: providerAccess.token,
            installation: settings.authKind === 'github_app'
          },
          yield* forgeFetch(connection.provider, forgeConnectionSettings(connection).tls)
        )

        const refused = deliveryRefusal(provider, request.operation)

        if (refused !== undefined) return yield* refused

        const forge = new DeliveryForge(
          new ForgeClient(provider, {
            owner: identity.owner,
            name: identity.repositoryName,
            id: identity.providerRepositoryId
          }),
          settings.externalAccountId
        )

        const planInput = {
          request,
          attempt: authority.attempt,
          policy: authority.policy,
          accountScopeDigest,
          runId: loopAttempt.runId,
          loopStepKey: loopAttempt.stepKey,
          actorType: actor.actorType,
          actorId: actor.actorId,
          now
        }

        const result =
          connection.provider === 'gitlab'
            ? yield* (() => {
                const plan = planGitLabDeliveryOperation({
                  ...planInput,
                  ...(authority.changeRequest === undefined
                    ? undefined
                    : { mergeRequestIid: authority.changeRequest.externalId }),
                  providerAdapterVersion: 'gitlab.v1'
                })

                return executeGitLabExternalEffect(ledger, {
                  preparation: plan.preparation,
                  expectation: plan.expectation,
                  policy: authority.policy,
                  attempt: authority.attempt,
                  operation: request.operation,
                  execute: () =>
                    executeDelivery({ forge, request, expectation: plan.expectation, policy: authority.policy }),
                  lookup: () => lookupDelivery({ forge, request, expectation: plan.expectation }),
                  ownerId: actor.actorId,
                  now,
                  leaseDurationSeconds: 30
                })
              })()
            : yield* (() => {
                const plan = planGitHubDeliveryOperation({
                  ...planInput,
                  ...(authority.changeRequest === undefined
                    ? undefined
                    : { pullRequestNumber: authority.changeRequest.externalId }),
                  providerAdapterVersion: 'github.v1'
                })

                return executeGitHubExternalEffect(ledger, {
                  preparation: plan.preparation,
                  expectation: plan.expectation,
                  policy: authority.policy,
                  attempt: authority.attempt,
                  operation: request.operation,
                  providerAdapterVersion: 'github.v1',
                  accountScopeDigest,
                  execute: executeDelivery({ forge, request, expectation: plan.expectation, policy: authority.policy }),
                  lookup: lookupDelivery({ forge, request, expectation: plan.expectation }),
                  ownerId: actor.actorId,
                  now,
                  leaseDurationSeconds: 30
                })
              })()

        yield* policies.linkExternalEffect({
          id: createId(),
          workspaceId: authority.attempt.workspaceId,
          teamId: authority.attempt.teamId,
          deliveryAttemptId: authority.attempt.id,
          externalEffectId: result.effect.id,
          operation: request.operation,
          createdAt: now
        })
        yield* policies.appendAttemptObservation({
          id: createId(),
          workspaceId: authority.attempt.workspaceId,
          teamId: authority.attempt.teamId,
          deliveryAttemptId: authority.attempt.id,
          status:
            result.disposition === 'applied' || result.disposition === 'reconciled_applied'
              ? 'succeeded'
              : result.disposition === 'unknown'
                ? 'unknown_reconciliation_required'
                : result.disposition === 'reconciled_absent'
                  ? 'prepared'
                  : 'blocked',
          reconciliationState:
            result.disposition === 'unknown'
              ? 'pending'
              : result.disposition === 'manual' || result.disposition === 'conflict'
                ? 'manual'
                : 'resolved',
          sourceSha: authority.attempt.source.sha,
          targetSha: authority.attempt.target.sha,
          externalEffectId: result.effect.id,
          safeEvidence: {
            operation: request.operation,
            disposition: result.disposition,
            externalEffectState: result.effect.state
          },
          createdAt: now
        })

        return {
          deliveryAttemptId: authority.attempt.id,
          operation: request.operation,
          externalEffectId: result.effect.id,
          disposition: result.disposition,
          state: result.effect.state,
          ...(result.effect.lastReasonCode === null ? undefined : { reasonCode: result.effect.lastReasonCode }),
          observedAt: now
        }
      })

    return DeliveryOperationService.of({ list, execute })
  })
)
