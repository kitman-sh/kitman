import { createId, type KitmanAgentCapabilityName } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import { agentCapabilityGrants, agentHosts, agents } from '@kitman/db'
import { and, eq, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'
import { kitmanApiCapability } from '../auth/agent-actor'
import { BadRequestError, ForbiddenError } from '../http-error'
import { Db, type DbValue } from '../infra/db'

type PublicJsonWebKey = { readonly [field: string]: string | boolean | readonly string[] }

export type DelegatedToolCredentialCreate = {
  readonly toolName: string
  readonly publicKey: PublicJsonWebKey
  readonly capabilityNames: readonly KitmanAgentCapabilityName[]
}

export type DelegatedToolCredentialCreateResult = {
  readonly delegatedToolCredential: {
    readonly credentialId: string
    readonly hostId: string
    readonly status: 'active'
    readonly capabilityNames: readonly KitmanAgentCapabilityName[]
  }
}

type Transaction = Parameters<DbValue['transaction']>[0] extends (tx: infer Tx) => infer _Result ? Tx : never

export class DelegatedToolCredentialService extends Context.Service<
  DelegatedToolCredentialService,
  {
    /**
     * The person's delegated agent for this tool name and key, created on first call, holding `kitman_api` and each
     * requested capability.
     */
    readonly issue: (
      actor: ActorContext,
      input: DelegatedToolCredentialCreate
    ) => Effect.Effect<DelegatedToolCredentialCreateResult, Error>
  }
>()('DelegatedToolCredentialService') {}

export const DelegatedToolCredentialServiceLive = Layer.effect(
  DelegatedToolCredentialService,
  Effect.gen(function* () {
    const db = yield* Db

    const issue = (actor: ActorContext, input: DelegatedToolCredentialCreate) =>
      Effect.gen(function* () {
        if (actor.actorType !== 'human') return yield* new ForbiddenError('Human CLI login required')

        if ('d' in input.publicKey)
          return yield* new BadRequestError('Public key must not contain private key material')

        if (!RuntimeType.isString(input.publicKey.kty) || !RuntimeType.isString(input.publicKey.x))
          return yield* new BadRequestError('Public key must be a public JWK with kty and x')

        const userId = actor.userId
        const publicKey = encodeJsonStringSync(input.publicKey)
        const kid = RuntimeType.isString(input.publicKey.kid) ? input.publicKey.kid : null
        const now = yield* currentDate

        const agent = (tx: Transaction) =>
          Effect.gen(function* () {
            const [existing] = yield* tx
              .select({ id: agents.id, hostId: agents.hostId })
              .from(agents)
              .where(
                and(
                  eq(agents.userId, userId),
                  eq(agents.mode, 'delegated'),
                  eq(agents.status, 'active'),
                  eq(agents.name, input.toolName),
                  eq(agents.publicKey, publicKey)
                )
              )
              .limit(1)

            if (existing !== undefined) return existing

            const created = { id: createId(), hostId: createId() }

            yield* tx.insert(agentHosts).values({
              id: created.hostId,
              name: input.toolName,
              userId,
              publicKey,
              kid,
              status: 'active',
              activatedAt: now,
              createdAt: now,
              updatedAt: now
            })
            yield* tx.insert(agents).values({
              id: created.id,
              name: input.toolName,
              userId,
              hostId: created.hostId,
              status: 'active',
              mode: 'delegated',
              publicKey,
              kid,
              activatedAt: now,
              createdAt: now,
              updatedAt: now
            })

            return created
          })

        const credential = yield* db.transaction((tx: Transaction) =>
          Effect.gen(function* () {
            yield* tx.execute(
              sql`select pg_advisory_xact_lock(hashtextextended(${encodeJsonStringSync(['delegated_tool_credential', userId, input.toolName, publicKey])}, 0))`
            )

            const { id, hostId } = yield* agent(tx)

            const held = yield* tx
              .select({ capability: agentCapabilityGrants.capability, expiresAt: agentCapabilityGrants.expiresAt })
              .from(agentCapabilityGrants)
              .where(and(eq(agentCapabilityGrants.agentId, id), eq(agentCapabilityGrants.status, 'active')))

            const active = new Set(
              held.filter(grant => grant.expiresAt === null || grant.expiresAt > now).map(grant => grant.capability)
            )

            const missing = [kitmanApiCapability, ...input.capabilityNames].filter(name => !active.has(name))

            if (missing.length > 0)
              yield* tx.insert(agentCapabilityGrants).values(
                missing.map(capability => ({
                  id: createId(),
                  agentId: id,
                  capability,
                  grantedBy: userId,
                  status: 'active',
                  reason: 'MCP setup',
                  createdAt: now,
                  updatedAt: now
                }))
              )

            // Agent Auth rebuilds grants from these when a lapsed agent session reactivates: empty, it deletes them all.
            yield* tx
              .update(agentHosts)
              .set({
                defaultCapabilities: encodeJsonStringSync([...new Set([...active, ...missing])]),
                updatedAt: now
              })
              .where(eq(agentHosts.id, hostId))

            return { credentialId: id, hostId }
          })
        )

        return {
          delegatedToolCredential: { ...credential, status: 'active', capabilityNames: input.capabilityNames }
        } satisfies DelegatedToolCredentialCreateResult
      })

    return DelegatedToolCredentialService.of({ issue })
  })
)
