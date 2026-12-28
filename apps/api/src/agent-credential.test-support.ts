import * as BunServices from '@effect/platform-bun/BunServices'
import type { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import { agentCapabilityGrants, agentHosts, agents, personalAgentIdentityDefaults } from '@kitman/db'
import { createAgentAuthBearerToken } from '@kitman/mcp/agent-auth'
import * as Effect from 'effect/Effect'
import { apiOrigin } from './signed-in.test-support'

const exportJwk = (key: CryptoKey) =>
  Effect.map(
    Effect.promise(() => crypto.subtle.exportKey('jwk', key)),
    ({ kty = '', crv = '', x = '', d }): JsonObject => ({ kty, crv, x, ...(d === undefined ? undefined : { d }) })
  )

/**
 * An Agent Auth agent with the rows its setup leaves: delegated for the person, or with `workspaceId` the autonomous
 * AgentIdentity they keep in that Workspace. `bearer` signs a fresh token, as Agent Auth takes each once.
 */
export const agentCredential = (
  db: <A, E>(use: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => Effect.Effect<A>,
  input: { readonly userId: string; readonly name: string; readonly workspaceId?: string }
) =>
  Effect.gen(function* () {
    // SAFETY: Ed25519 generateKey always returns a key pair.
    const pair = (yield* Effect.promise(() =>
      crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])
    )) as CryptoKeyPair

    const privateKeyJwk = yield* exportJwk(pair.privateKey)
    const publicKeyJwk = yield* exportJwk(pair.publicKey)
    const hostId = createId()
    const agentId = createId()
    const now = yield* currentDate

    const { workspaceId } = input

    const row = {
      userId: input.userId,
      publicKey: encodeJsonStringSync(publicKeyJwk),
      status: 'active',
      activatedAt: now,
      createdAt: now,
      updatedAt: now
    } as const

    yield* db(db => db.insert(agentHosts).values({ ...row, id: hostId, name: 'host' }))
    yield* db(db =>
      db.insert(agents).values({
        ...row,
        id: agentId,
        name: input.name,
        hostId,
        mode: workspaceId === undefined ? 'delegated' : 'autonomous'
      })
    )
    yield* db(db =>
      db.insert(agentCapabilityGrants).values({
        id: createId(),
        agentId,
        capability: 'kitman_api',
        grantedBy: input.userId,
        status: 'active',
        createdAt: now,
        updatedAt: now
      })
    )

    if (workspaceId !== undefined)
      yield* db(db =>
        db.insert(personalAgentIdentityDefaults).values({
          id: createId(),
          workspaceId,
          userId: input.userId,
          purpose: 'runner',
          agentIdentityId: agentId
        })
      )

    return {
      agentId,
      bearer: createAgentAuthBearerToken({
        credential: { agentId, hostId, privateKeyJwk, publicKeyJwk },
        audience: apiOrigin,
        capabilities: ['kitman_api']
      }).pipe(Effect.provide(BunServices.layer), Effect.orDie)
    }
  })
