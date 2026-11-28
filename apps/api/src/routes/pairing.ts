import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { wallClockMillis } from '@kitman/core/time'
import { PairingCode, PairingMint, PairingRedeem, PairingRedemption, PairingStatus } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { HttpError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { PairingService } from '../services/pairing.service'
import type { WorkspaceAccessService } from '../services/workspace-access.service'
import {
  createAuthenticatedRouteContextParser,
  createPublicRouteContextParser,
  routeContextCandidates
} from './route-context'

type PairingRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<PairingService | WorkspaceAccessService>
}

const parseMint = createAuthenticatedRouteContextParser<PairingRouteContext>()

const parsePublic = createPublicRouteContextParser<{ readonly run: RunEffect<PairingService> }>()

const RedeemAttemptsPerWindow = 10

const RedeemWindowMs = 60_000

// ponytail: per API process and in memory; a shared store when the API runs as several replicas.
const redeemAttempts = new Map<string, { count: number; resetAt: number }>()

function allowRedeem(client: string, now: number) {
  if (redeemAttempts.size > 10_000)
    for (const [key, window] of redeemAttempts) if (window.resetAt <= now) redeemAttempts.delete(key)

  const window = redeemAttempts.get(client)

  if (window === undefined || window.resetAt <= now) {
    redeemAttempts.set(client, { count: 1, resetAt: now + RedeemWindowMs })

    return true
  }

  window.count += 1

  return window.count <= RedeemAttemptsPerWindow
}

/** The last `X-Forwarded-For` hop is the one the API's own proxy added, so a client cannot choose it. */
function clientOf(request: Request, server: { requestIP: (request: Request) => { address: string } | null } | null) {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim()

  return forwarded || server?.requestIP(request)?.address || 'unknown'
}

export const PairingRoutes = new Elysia({ tags: ['Pairing'] })
  .post(
    '/workspaces/:workspaceId/pairing-codes',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseMint(actorCandidate, runCandidate)

      return run(Effect.flatMap(PairingService, service => service.mint(actor, params.workspaceId, body?.target)))
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      body: standard(Schema.UndefinedOr(PairingMint)),
      response: { 200: standardResponse(PairingCode) }
    }
  )
  .get(
    '/workspaces/:workspaceId/pairing-codes/:pairingId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseMint(actorCandidate, runCandidate)

      return run(Effect.flatMap(PairingService, service => service.status(actor, params.workspaceId, params.pairingId)))
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, pairingId: Schema.String })),
      response: { 200: standardResponse(PairingStatus) }
    }
  )

/** Redeeming is unauthenticated: the Pairing Code is the credential. */
export const PairingPublicRoutes = new Elysia({ tags: ['Pairing'] }).post(
  '/pairing-codes/redeem',
  ({ body, request, server, ...context }) => {
    const { run } = parsePublic(routeContextCandidates(context).run)

    if (!allowRedeem(clientOf(request, server), wallClockMillis()))
      return run(Effect.fail(new HttpError(429, 'rate_limited', 'Too many Pairing Code attempts; wait a minute')))

    return run(Effect.flatMap(PairingService, service => service.redeem(body)))
  },
  { body: standard(PairingRedeem), response: { 200: standardResponse(PairingRedemption) } }
)
