import { ConverseCredentialHeader } from '@kitman/core/converse-credential'
import { stepCredentialAttemptId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import * as RuntimeType from '@kitman/core/runtime-type'
import { stepAttempts } from '@kitman/db'
import { experimentStepPrefix } from '@kitman/db/runs-below'
import { RunnerHeaders } from '@kitman/live/rpc/runner'
import { APIError } from 'better-auth/api'
import { and, eq, like } from 'drizzle-orm'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import Elysia from 'elysia'
import { BetterAuthService } from '../auth/auth'
import { oauthUserInfoToActorContext, type ActorContext } from '../auth/actor-context'
import { agentSessionActor, type AgentBindings } from '../auth/agent-actor'
import { finishesHeldWork, outdatedClientProtocol, speaksClientProtocol } from '../auth/client-protocol'
import { HttpError, toApiError } from '../http-error'
import { ApplicationError, KitmanDb, RunOperations } from '@kitman/application'
import { converseRefusal, memoryOfWrite } from '../auth/converse-grants'
import { StepCredentialHeader } from '../routes/step-attempts'
import { RunnerService, stepCredentialSecret } from '../services/runner.service'
import { ownOrigins, type AppConfigValue } from '../infra/config'
import { runForRequest, type RunEffect } from './effect'

function hasBearerCredential(headers: Headers) {
  return /^Bearer\s+\S+/i.test(headers.get('authorization') ?? '')
}

function resolveOAuthBearerActor<AuthType>(auth: AuthType, headers: Headers) {
  const oauth2UserInfo = // SAFETY: better-auth does not export the plugin API and adapter types this call needs.
    (
      auth as {
        readonly api?: { readonly oauth2UserInfo?: (input: { readonly headers: Headers }) => Promise<object | null> }
      }
    ).api?.oauth2UserInfo

  if (!oauth2UserInfo) return Effect.succeed(null)

  return Effect.tryPromise(() => oauth2UserInfo({ headers })).pipe(
    Effect.map(oauthUserInfoToActorContext),
    Effect.orElseSucceed(() => null)
  )
}

/** Records the refusal on the Runner the request names when that Runner's own key signed the bearer. */
const credentialRefused = (headers: Headers) =>
  Effect.gen(function* () {
    const runnerId = headers.get(RunnerHeaders.runnerId)
    const token = /^Bearer\s+(\S+)$/i.exec(headers.get('authorization') ?? '')?.[1]
    const runners = Option.getOrUndefined(yield* Effect.serviceOption(RunnerService))

    if (runnerId !== null && token !== undefined && runners?.credentialRefused !== undefined)
      yield* runners.credentialRefused(runnerId, token)
  }).pipe(Effect.ignore)

/** Opens `update_required` on the Runner Kitman refuses for its client protocol, so its owner learns why it stalled. */
const protocolOutdated = (actor: ActorContext, sent: string | null) =>
  Effect.gen(function* () {
    const runners = Option.getOrUndefined(yield* Effect.serviceOption(RunnerService))

    if (actor.actorType === 'agent' && actor.runnerId !== undefined && runners?.clientProtocolOutdated !== undefined)
      yield* runners.clientProtocolOutdated(actor.runnerId, sent ?? undefined)
  }).pipe(Effect.ignore)

const DefaultAgentSessionCacheTtlMs = 15_000

const MaxAgentSessionCacheEntries = 2_000

/** How long a verified agent session is cached per auth instance; tests may set 0 to bypass. */
export const AgentSessionCacheTtlMs = Context.Reference<number>('AgentSessionCacheTtlMs', {
  defaultValue: () => DefaultAgentSessionCacheTtlMs
})

type CachedAgentSession = {
  readonly session: Awaited<ReturnType<BetterAuthService['Service']['auth']['api']['getAgentSession']>>
  readonly agentId: string | undefined
  readonly generation: number
  readonly expiresAt: number
}

const agentSessionCaches = new WeakMap<BetterAuthService['Service']['auth'], Map<string, CachedAgentSession>>()

let globalAgentSessionCacheGeneration = 0

let clearAllAgentSessionGeneration = 0

const revokedAgentGeneration = new Map<string, number>()

const agentIdOfSession = (session: CachedAgentSession['session']) => {
  if (!RuntimeType.isObject(session) || session === null) return undefined
  const agent = Object.getOwnPropertyDescriptor(session, 'agent')?.value

  if (!RuntimeType.isObject(agent) || agent === null) return undefined
  const id = Object.getOwnPropertyDescriptor(agent, 'id')?.value

  return RuntimeType.isString(id) && id.length > 0 ? id : undefined
}

const cacheForAuth = (auth: BetterAuthService['Service']['auth']) => {
  let cache = agentSessionCaches.get(auth)

  if (cache === undefined) {
    cache = new Map<string, CachedAgentSession>()
    agentSessionCaches.set(auth, cache)
  }

  return cache
}

/** Evicts cached verified agent sessions (for a specific agentId when provided, or all entries). */
export function invalidateAgentSessionCache(agentId?: string) {
  globalAgentSessionCacheGeneration += 1

  if (agentId === undefined) {
    clearAllAgentSessionGeneration = globalAgentSessionCacheGeneration
    revokedAgentGeneration.clear()

    return
  }

  if (revokedAgentGeneration.size >= MaxAgentSessionCacheEntries) {
    const oldest = revokedAgentGeneration.keys().next().value

    if (oldest !== undefined) revokedAgentGeneration.delete(oldest)
  }

  revokedAgentGeneration.set(agentId, globalAgentSessionCacheGeneration)
}

const isCachedSessionValid = (entry: CachedAgentSession, now: number) => {
  if (entry.expiresAt <= now) return false

  if (entry.generation < clearAllAgentSessionGeneration) return false

  if (entry.agentId !== undefined) {
    const revokedAt = revokedAgentGeneration.get(entry.agentId)

    if (revokedAt !== undefined && revokedAt > entry.generation) return false
  }

  return true
}

const bearerTokenOf = (headers: Headers) => /^Bearer\s+(\S+)$/i.exec(headers.get('authorization') ?? '')?.[1]

/** Agent Auth refuses a revoked or otherwise unusable agent by throwing; that refusal is the response. */
const agentSessionOf = (auth: BetterAuthService['Service']['auth'], headers: Headers) =>
  Effect.gen(function* () {
    const ttlMs = yield* AgentSessionCacheTtlMs
    const bearer = bearerTokenOf(headers)
    const cacheKey = bearer === undefined || ttlMs <= 0 ? undefined : digestSha256(bearer, 'hex')

    if (cacheKey !== undefined) {
      const now = yield* Clock.currentTimeMillis
      const cache = cacheForAuth(auth)
      const cached = cache.get(cacheKey)

      if (cached !== undefined) {
        if (isCachedSessionValid(cached, now)) return cached.session
        cache.delete(cacheKey)
      }
    }

    const generationBeforeLookup = globalAgentSessionCacheGeneration

    const session = yield* Effect.tryPromise({
      try: () => auth.api.getAgentSession({ headers }),
      catch: error =>
        error instanceof APIError && error.statusCode < 500
          ? new HttpError(error.statusCode, String(error.body?.error ?? error.status), error.message)
          : toApiError(error)
    }).pipe(
      Effect.tapError(error =>
        error instanceof HttpError && error.status < 500 ? credentialRefused(headers) : Effect.void
      )
    )

    if (cacheKey !== undefined && session !== null && session !== undefined) {
      const now = yield* Clock.currentTimeMillis
      const cache = cacheForAuth(auth)

      if (cache.size >= MaxAgentSessionCacheEntries) {
        for (const [key, entry] of cache) if (!isCachedSessionValid(entry, now)) cache.delete(key)

        for (const key of cache.keys()) {
          if (cache.size < MaxAgentSessionCacheEntries) break
          cache.delete(key)
        }
      }

      cache.set(cacheKey, {
        session,
        agentId: agentIdOfSession(session),
        generation: generationBeforeLookup,
        expiresAt: now + ttlMs
      })
    }

    return session
  })

/** The Run's starter, as a converse credential bound to the live lease acts: in the Run's Workspace, with its Step's grants. */
const converseActor = (credential: string) =>
  Effect.gen(function* () {
    const operations = Option.getOrUndefined(yield* Effect.serviceOption(RunOperations))

    const session =
      operations === undefined
        ? undefined
        : yield* operations.converse.session(credential, yield* stepCredentialSecret).pipe(
            Effect.catchIf(
              error => error instanceof ApplicationError && error.code === 'conversation_credential_refused',
              () => Effect.undefined
            )
          )

    if (session === undefined)
      return yield* new HttpError(
        401,
        'converse_credential_refused',
        'The converse credential is not live; claim the conversation again'
      )

    return {
      actorType: 'human',
      actorId: session.userId,
      userId: session.userId,
      credentialType: 'converse',
      workspaceId: session.workspaceId,
      activeWorkspaceId: session.workspaceId,
      converse: { runId: session.runId, step: session.step, lease: session.lease, grants: session.grants }
    } satisfies ActorContext
  })

const reads = new Set(['GET', 'HEAD', 'OPTIONS'])

/** A converse session's write, copied before the route parses it, so the grant check reads its subject. */
const converseBodies = new WeakMap<Request, Request>()

const copyConverseBody = (request: Request) => {
  if (request.headers.has(ConverseCredentialHeader) && !reads.has(request.method.toUpperCase()))
    converseBodies.set(request, request.clone())
}

const jsonBodyOf = (request: Request) => {
  const copy = converseBodies.get(request)

  return copy !== undefined && (copy.headers.get('content-type') ?? '').includes('application/json')
    ? Effect.promise(() =>
        copy
          .json()
          .then(body => RuntimeType.toJsonValue(body))
          .catch(() => undefined)
      )
    : Effect.undefined
}

/** What the Memory a converse session writes to is about, when it is about a Vision or a Mission; none refuses it. */
const memorySubjectOf = (workspaceId: string, method: string, pathname: string) =>
  Effect.gen(function* () {
    const memoryId = memoryOfWrite(method, pathname)
    const operations = Option.getOrUndefined(yield* Effect.serviceOption(RunOperations))

    if (memoryId === undefined || operations === undefined) return undefined

    return yield* operations.converse.memorySubject(workspaceId, memoryId).pipe(Effect.orElseSucceed(() => undefined))
  })

/** The converse session's actor, for a request it may make: a read, its own lease, or a write its Step grants. */
const grantedConverseActor = (credential: string, request: Request, route: string) =>
  Effect.gen(function* () {
    const actor = yield* converseActor(credential)

    const pathname = new URL(request.url).pathname

    const refused = converseRefusal(actor.converse, {
      method: request.method,
      pathname,
      route,
      body: yield* jsonBodyOf(request),
      memorySubject: yield* memorySubjectOf(actor.workspaceId, request.method, pathname)
    })

    if (refused !== undefined)
      return yield* new HttpError(
        403,
        'NotGranted',
        `NotGranted: this converse Step grants no ${refused} about that subject`
      )

    return actor
  })

export const resolveActor = (headers: Headers) =>
  Effect.gen(function* () {
    const { auth } = yield* BetterAuthService

    if (hasBearerCredential(headers)) {
      if (!headers.has('authorization')) return null

      const agentSession = yield* agentSessionOf(auth, headers)
      const actor = yield* agentSessionActor(agentSession, headers)

      if (actor) return actor

      const oauthActor = yield* resolveOAuthBearerActor(auth, headers)

      if (oauthActor) return oauthActor

      return null
    }

    const session = yield* Effect.promise(() => auth.api.getSession({ headers }))

    if (session?.user) {
      const workspaceId = session.session.activeOrganizationId

      const displayName =
        RuntimeType.isString(session.user.name) && session.user.name.length > 0 ? session.user.name : undefined

      const email =
        RuntimeType.isString(session.user.email) && session.user.email.length > 0 ? session.user.email : undefined

      const avatarUrl =
        RuntimeType.isString(session.user.image) && session.user.image.length > 0 ? session.user.image : undefined

      const timezone =
        RuntimeType.isString(session.user.timezone) && session.user.timezone.length > 0
          ? session.user.timezone
          : undefined

      return {
        actorType: 'human',
        actorId: session.user.id,
        userId: session.user.id,
        credentialType: 'human_session',
        ...(displayName === undefined ? undefined : { displayName }),
        ...(email === undefined ? undefined : { email }),
        ...(avatarUrl === undefined ? undefined : { avatarUrl }),
        ...(timezone === undefined ? undefined : { timezone }),
        ...(workspaceId ? { workspaceId, activeWorkspaceId: workspaceId } : undefined)
      } satisfies ActorContext
    }

    if (!headers.has('authorization')) return null

    const agentSession = yield* agentSessionOf(auth, headers)
    const actor = yield* agentSessionActor(agentSession, headers)

    if (actor) return actor

    return null
  })

/** The Kit routes a CI pipeline calls with its job's OIDC ID token, which the routes verify themselves. */
const pipelineRoute = /\/workspaces\/[^/]+\/(?:kits\/(?:plan|deploy)|kit-bundles\/[^/]+)$/

/** The bearer a pipeline route may verify as a CI job's ID token, when no Kitman credential resolved. */
const pipelineToken = (request: Request) => {
  const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1]

  return bearer !== undefined && pipelineRoute.test(new URL(request.url).pathname) ? bearer : undefined
}

/** The heartbeats that keep a Runner's leases live, and its replica's stop: all a Runner finishing its held work sends. */
const heldWorkRoute = /\/runners\/[^/]+\/(?:heartbeat|replicas\/[^/]+\/(?:heartbeat|stop))$/

type Resolved = { readonly actor: ActorContext | undefined; readonly ciIdToken: string | undefined }

/**
 * Refuses a write a page of another origin sent with the person's cookie. The cookie is `SameSite=Lax`, so a browser
 * also sends it for a page on a sibling subdomain or another port, whose form needs no CORS preflight. A browser names
 * the page's origin on every such write.
 */
/**
 * Refuses any non-read authenticated Kitman API request carrying an Experiment side attempt's step credential,
 * including ChangeRequest creation and any Kitman write.
 */
const refuseSideAttemptWrite = (request: Request) =>
  Effect.gen(function* () {
    const method = request.method.toUpperCase()

    if (reads.has(method)) return

    const credential = request.headers.get(StepCredentialHeader)
    const attemptId = credential === null ? undefined : stepCredentialAttemptId(credential)

    if (attemptId === undefined) return

    const db = Option.getOrUndefined(yield* Effect.serviceOption(KitmanDb))

    if (db === undefined) return

    const [side] = yield* db
      .select({ id: stepAttempts.id })
      .from(stepAttempts)
      .where(and(eq(stepAttempts.id, attemptId), like(stepAttempts.deferredName, `${experimentStepPrefix}%`)))
      .limit(1)

    if (side !== undefined)
      return yield* new HttpError(
        403,
        'NotGranted',
        'An Experiment side attempt has a read-only Kitman grant and cannot write or open ChangeRequests'
      )
  })

const writesFromElsewhere = (request: Request, actor: ActorContext, origins: ReadonlySet<string>) => {
  if (actor.credentialType !== 'human_session' || !request.headers.has('cookie')) return false

  const origin = request.headers.get('origin')

  return !reads.has(request.method.toUpperCase()) && (origin === null || !origins.has(origin))
}

export function actorPlugin(
  run: RunEffect<BetterAuthService | AgentBindings>,
  config: Pick<AppConfigValue, 'cliOauthClientId' | 'betterAuthUrl' | 'webAppUrl' | 'corsOrigins'>
) {
  const { cliOauthClientId } = config
  const origins = ownOrigins(config)

  return new Elysia({ name: 'kitman/actor' })
    .onRequest(({ request }) => copyConverseBody(request))
    .resolve({ as: 'scoped' }, ({ request, set, route, params }) => {
      const runForThis = runForRequest(run, { request, route, params })
      const converseCredential = request.headers.get(ConverseCredentialHeader)

      if (converseCredential !== null)
        return runForThis(grantedConverseActor(converseCredential, request, route)).then((actor): Resolved => ({
          actor,
          ciIdToken: undefined
        }))

      const sent = request.headers.get(RunnerHeaders.protocolVersion)

      const outdatedFor = (actor: ActorContext) =>
        speaksClientProtocol(actor, cliOauthClientId) ? outdatedClientProtocol(sent) : undefined

      const heldWorkCall = request.method === 'POST' && heldWorkRoute.test(new URL(request.url).pathname)

      return runForThis(
        Effect.gen(function* () {
          const actor = yield* resolveActor(request.headers)

          if (actor !== null) yield* refuseSideAttemptWrite(request)

          if (actor === null || outdatedFor(actor) === undefined) return { actor, finishingHeldWork: false }
          yield* protocolOutdated(actor, sent)

          return {
            actor,
            finishingHeldWork: actor.actorType === 'agent' && heldWorkCall && (yield* finishesHeldWork(sent))
          }
        })
      ).then(({ actor, finishingHeldWork }): Resolved => {
        if (actor) {
          if (writesFromElsewhere(request, actor, origins))
            throw new HttpError(
              403,
              'origin_refused',
              "A signed-in browser changes something only from this Kitman's own pages: set KITMAN_WEB_URL or CORS_ORIGINS to the web app's address"
            )

          const outdated = outdatedFor(actor)

          if (outdated && !finishingHeldWork) throw new HttpError(outdated.status, outdated.code, outdated.message)

          return { actor, ciIdToken: undefined }
        }

        const ciIdToken = pipelineToken(request)

        if (ciIdToken !== undefined) return { actor: undefined, ciIdToken }

        set.status = 401
        throw new Error('Authentication required')
      })
    })
}
