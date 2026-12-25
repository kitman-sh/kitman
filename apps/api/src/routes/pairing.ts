import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { wallClockMillis } from '@kitman/core/time'
import {
  PairingCode,
  PairingMint,
  PairingProgress,
  PairingRedeem,
  PairingRedemption,
  PairingReport,
  PairingStatus
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { HttpError } from '../http-error'
import { fixedWindowLimit } from '../infra/fixed-window-limit'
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

const CodeAttemptsPerWindow = 10

const CodeWindowMs = 60_000

// ponytail: per API process and in memory; a shared store when the API runs as several replicas.
const redeemAttempts = fixedWindowLimit(CodeWindowMs)

// Counted apart, so a machine's reports never use up its redeem attempts.
const reportAttempts = fixedWindowLimit(CodeWindowMs)

const tooManyAttempts = () => new HttpError(429, 'rate_limited', 'Too many Pairing Code attempts; wait a minute')

/** Prefer Cloudflare's edge header when present; otherwise use the last `X-Forwarded-For` hop added by our proxy. */
export function clientOf(
  request: Request,
  server: { requestIP: (request: Request) => { address: string } | null } | null
) {
  const cfConnectingIp = request.headers.get('cf-connecting-ip')?.trim()

  if (cfConnectingIp) return cfConnectingIp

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

/** These are unauthenticated: the Pairing Code is the credential. */
export const PairingPublicRoutes = new Elysia({ tags: ['Pairing'] })
  .post(
    '/pairing-codes/redeem',
    ({ body, request, server, ...context }) => {
      const { run } = parsePublic(routeContextCandidates(context).run)

      if (!redeemAttempts(clientOf(request, server), wallClockMillis(), CodeAttemptsPerWindow))
        return run(Effect.fail(tooManyAttempts()))

      return run(Effect.flatMap(PairingService, service => service.redeem(body)))
    },
    { body: standard(PairingRedeem), response: { 200: standardResponse(PairingRedemption) } }
  )
  .post(
    '/pairing-codes/report',
    ({ body, request, server, ...context }) => {
      const { run } = parsePublic(routeContextCandidates(context).run)

      if (!reportAttempts(clientOf(request, server), wallClockMillis(), CodeAttemptsPerWindow))
        return run(Effect.fail(tooManyAttempts()))

      return run(Effect.flatMap(PairingService, service => service.report(body)))
    },
    { body: standard(PairingReport), response: { 200: standardResponse(PairingProgress) } }
  )
