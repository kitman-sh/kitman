import { standard, standardResponse } from '@kitman/core/schema'
import * as Clock from 'effect/Clock'
import { toDate } from '@kitman/core/time'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import * as RuntimeType from '@kitman/core/runtime-type'
import { createId, LiveTokenCreate, LiveTokenCreateResult, LiveTokenPrefix } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { BetterAuthService } from '../auth/auth'
import { ForbiddenError, InternalError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { WorkspaceAccessService } from '../services/workspace-access.service'

type LiveTokenRouteContext = {
  readonly actor: ActorContext
  readonly request: Request
  readonly run: RunEffect<BetterAuthService | WorkspaceAccessService>
}

const parseLiveTokenRouteContext = createAuthenticatedRouteContextParser<LiveTokenRouteContext>()

type BetterAuthSessionApi = {
  readonly getSession?: (input: {
    readonly headers: Headers
    readonly query: {
      readonly disableCookieCache: true
      readonly disableRefresh: true
    }
  }) => Promise<object | null>
}

type LiveTokenBody = (typeof LiveTokenCreate)['Type']

type LiveTokenResult = (typeof LiveTokenCreateResult)['Type']

type BrowserAuthSession = {
  readonly id: string
  readonly userId: string
  readonly updatedAt: Date
  readonly expiresAt: Date
}

type LiveTokenIssueInput = LiveTokenRouteContext & {
  readonly body: LiveTokenBody
}

const LiveTokenTtlMs = 15 * 60 * 1000

export const LiveTokenRoutes = new Elysia({ tags: ['Live'] }).post(
  '/live-token',
  ({ body, request, ...context }) => {
    const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
    const { actor, run } = parseLiveTokenRouteContext(actorCandidate, runCandidate)

    return issueLiveToken({ actor, request, body, run })
  },
  { body: standard(LiveTokenCreate), response: { 200: standardResponse(LiveTokenCreateResult) } }
)

export function issueLiveToken(input: LiveTokenIssueInput): Promise<LiveTokenResult> {
  return input.run(
    Effect.gen(function* () {
      const actor = input.actor
      const actorUserId = actor.actorType === 'human' ? actor.userId : undefined

      if (actorUserId === undefined || actor.credentialType !== 'human_session') {
        return yield* new ForbiddenError('Live token issuance requires a browser session')
      }

      const { auth } = yield* BetterAuthService
      const session = yield* currentBrowserAuthSession(auth, input.request.headers, actorUserId)

      const nowMillis = yield* Clock.currentTimeMillis

      if (session.expiresAt.getTime() <= nowMillis) {
        return yield* new ForbiddenError('Live authentication session has expired')
      }

      const workspaceAccess = yield* WorkspaceAccessService
      yield* workspaceAccess.requireWorkspaceMember(actor, input.body.workspaceId)

      const clientInstanceId = input.body.clientInstanceId ?? createId()
      const expiresAt = toDate(nowMillis + LiveTokenTtlMs)

      const tokenResult = yield* Effect.tryPromise({
        try: () =>
          auth.api.signJWT?.({
            body: {
              payload: {
                sub: actorUserId,
                kitmanLiveTokenVersion: 1,
                authSessionId: session.id,
                sessionGeneration: sessionGeneration(session),
                workspaceId: input.body.workspaceId,
                clientKind: 'web',
                clientInstanceId,
                permittedScope: {
                  kind: 'workspace',
                  workspaceId: input.body.workspaceId
                },
                revocationState: 'active',
                exp: Math.floor(expiresAt.getTime() / 1000)
              }
            }
          }) ?? Promise.reject(new InternalError({ message: 'JWT signing endpoint is unavailable' })),
        catch: () => new InternalError({ message: 'Live token issuance failed' })
      })

      return {
        token: `${LiveTokenPrefix}${tokenResult.token}`,
        workspaceId: input.body.workspaceId,
        clientKind: 'web' as const,
        clientInstanceId,
        expiresAt: expiresAt.toISOString()
      }
    })
  )
}

function currentBrowserAuthSession<AuthType>(auth: AuthType, headers: Headers, userId: string) {
  return Effect.gen(function* () {
    const sessionResult = yield* Effect.tryPromise({
      try: () =>
        // SAFETY: better-auth does not export the plugin API and adapter types this call needs.
        (auth as { readonly api?: BetterAuthSessionApi }).api?.getSession?.({
          headers,
          query: { disableCookieCache: true, disableRefresh: true }
        }) ?? Promise.reject(new Error('Better Auth session lookup is unavailable')),
      catch: () => new ForbiddenError('Live authentication session could not be verified')
    })

    const session = parseBrowserAuthSession(sessionResult)

    if (session === undefined) {
      return yield* new ForbiddenError('Live authentication session could not be verified')
    }

    if (session.userId !== userId) {
      return yield* new ForbiddenError('Live authentication session could not be verified: user')
    }

    return session
  })
}

function parseBrowserAuthSession<ValueType>(value: ValueType): BrowserAuthSession | undefined {
  const root = objectValue(value)
  const session = objectValue(property(root, 'session'))
  const id = stringProperty(session, 'id')
  const userId = stringProperty(session, 'userId')
  const updatedAt = dateProperty(property(session, 'updatedAt'))
  const expiresAt = dateProperty(property(session, 'expiresAt'))

  if (id === undefined || userId === undefined || updatedAt === undefined || expiresAt === undefined) return undefined

  return { id, userId, updatedAt, expiresAt }
}

function sessionGeneration(session: BrowserAuthSession) {
  // The no-refresh lookup keeps this stable during issuance while preserving an explicit revocation fence.
  return session.updatedAt.toISOString()
}

function objectValue<ValueType>(value: ValueType): object | undefined {
  return RuntimeType.isObject(value) && value !== null ? value : undefined
}

function property<ValueObject extends object>(value: ValueObject | undefined, key: string) {
  if (value === undefined || !(key in value)) return

  return Object.getOwnPropertyDescriptor(value, key)?.value
}

function stringProperty<ValueObject extends object>(value: ValueObject | undefined, key: string) {
  const candidate = property(value, key)

  return RuntimeType.isString(candidate) && candidate.length > 0 ? candidate : undefined
}

function dateProperty<ValueType>(value: ValueType) {
  let date: Date | undefined

  if (RuntimeType.isString(value)) date = toDate(value)
  else if (RuntimeType.isNumber<unknown>(value)) date = toDate(value)
  else if (
    RuntimeType.isObject(value) &&
    value !== null &&
    'getTime' in value &&
    RuntimeType.isFunction(value.getTime)
  ) {
    const timestamp = value.getTime()

    if (RuntimeType.isNumber(timestamp)) date = toDate(timestamp)
  }

  return date !== undefined && !Number.isNaN(date.getTime()) ? date : undefined
}
