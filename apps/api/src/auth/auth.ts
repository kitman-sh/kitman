import { decodeJsonString } from '@kitman/core/json'
import { jsonSchema } from '@kitman/core/schema'
import { currentDate, toDate, wallClockMillis } from '@kitman/core/time'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { webAddress, webOrigin } from '@kitman/core/web-address'
import { agentAuth } from '@better-auth/agent-auth'
import { oauthProvider, type OAuthOptions, type Scope } from '@better-auth/oauth-provider'
import { createId, DisplayName, ImageUrl, KitmanAgentCapabilities, TimeZone } from '@kitman/core'
import * as dbSchema from '@kitman/db'
import {
  defaultPgIdleInTransactionSessionTimeoutMs,
  defaultPgLockTimeoutMs,
  defaultPgStatementTimeoutMs
} from '@kitman/db/pg'
import { hasAttachedRunner, runnerReachChanged } from '@kitman/db/runner-reach'
import { drizzleAdapter } from '@better-auth/drizzle-adapter/relations-v2'
import { APIError, createAuthMiddleware, getSessionFromCtx, isAPIError } from 'better-auth/api'
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto'
import { betterAuth } from 'better-auth/minimal'
import { jwt, openAPI, organization } from 'better-auth/plugins'
import { drizzle } from 'drizzle-orm/node-postgres'
import { and, defineRelations, eq, inArray, isNotNull, or, sql, type Column } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { Pool } from 'pg'
import { AppConfig, ownOrigins } from '../infra/config'
import {
  accountCreateAvatar,
  accountUpdateAvatar,
  profileAvatarSources,
  recordProviderAvatar
} from './profile-avatar-sources'
import { isUniqueConstraintError } from '../infra/db'
import { isHttpError, toApiError } from '../http-error'
import { onlyServedRoutes } from './auth-routes'

type BetterAuthJsonSchema = {
  readonly [field: string]: JsonValue
}

function isBetterAuthJsonSchema<ValueType>(value: ValueType): value is ValueType & BetterAuthJsonSchema {
  return RuntimeType.isObject(value) && value !== null && !Array.isArray(value)
}

function toJsonSchema<SchemaType>(schema: SchemaType) {
  const serialized = JSON.stringify(schema)
  const parsed: unknown = JSON.parse(serialized)

  if (!isBetterAuthJsonSchema(parsed)) throw new Error('Better Auth produced a non-object JSON schema')

  return parsed
}

/*
 * The relations Better Auth joins along, named as its schema generator names them, so a session and its user, or a
 * member and its organization, come back in one statement.
 */
const authRelations = defineRelations(
  {
    users: dbSchema.users,
    sessions: dbSchema.sessions,
    accounts: dbSchema.accounts,
    organizations: dbSchema.organizations,
    members: dbSchema.members,
    invitations: dbSchema.invitations,
    teams: dbSchema.teams,
    teamMembers: dbSchema.teamMembers
  },
  r => ({
    users: { sessions: r.many.sessions(), accounts: r.many.accounts(), members: r.many.members() },
    sessions: { user: r.one.users({ from: r.sessions.userId, to: r.users.id }) },
    accounts: { user: r.one.users({ from: r.accounts.userId, to: r.users.id }) },
    organizations: { members: r.many.members(), invitations: r.many.invitations(), teams: r.many.teams() },
    members: {
      user: r.one.users({ from: r.members.userId, to: r.users.id }),
      organization: r.one.organizations({ from: r.members.organizationId, to: r.organizations.id })
    },
    invitations: {
      organization: r.one.organizations({ from: r.invitations.organizationId, to: r.organizations.id })
    },
    teams: {
      organization: r.one.organizations({ from: r.teams.organizationId, to: r.organizations.id }),
      teamMembers: r.many.teamMembers()
    },
    teamMembers: {
      team: r.one.teams({ from: r.teamMembers.teamId, to: r.teams.id }),
      user: r.one.users({ from: r.teamMembers.userId, to: r.users.id })
    }
  })
)

export function createBetterAuthDb(postgresUrl: string) {
  const pool = new Pool({
    connectionString: postgresUrl,
    application_name: 'kitman-api',
    max: 10,
    connectionTimeoutMillis: 5_000,
    options: `-c jit=off -c statement_timeout=${defaultPgStatementTimeoutMs} -c lock_timeout=${defaultPgLockTimeoutMs} -c idle_in_transaction_session_timeout=${defaultPgIdleInTransactionSessionTimeoutMs}`
  })

  // pg-pool drops an idle client whose connection dies (a Postgres restart or failover) and the next
  // query opens a fresh one; without a listener that 'error' event would crash the API process.
  pool.on('error', error => {
    Effect.runSync(
      Effect.logError('auth.pg_pool_error').pipe(
        Effect.annotateLogs({ error_type: error.name, error_message: error.message })
      )
    )
  })

  return drizzle({ client: pool, relations: authRelations })
}

type BetterAuthDb = ReturnType<typeof createBetterAuthDb>

type CreateAuthConfig = {
  readonly db: BetterAuthDb
  readonly secret: string
  readonly baseURL: string
  readonly trustedOrigins?: readonly string[]
  readonly githubClientId?: string
  readonly githubClientSecret?: string
  readonly gitlabClientId?: string
  readonly gitlabClientSecret?: string
  /** A self-managed GitLab; gitlab.com when absent. */
  readonly gitlabBaseUrl?: string
  readonly cliOauthClientId?: string
  /** Where the CLI's OAuth authorization sends a person to sign in. */
  readonly webAppUrl?: string
  /** Shares the session with the web's server rendering on a sibling host, e.g. `kitman.sh` for `api.kitman.sh`. */
  readonly cookieDomain?: string
  /** Lets anyone make an account with an email address nobody checks; off when absent. */
  readonly passwordSignUp?: boolean
  readonly onboarding?: SignInOnboardingSlot['Service']
  readonly erasure?: PersonErasureSlot['Service']
  readonly departure?: MemberDepartureSlot['Service']
}

export type SignedInUser = {
  readonly id: string
  readonly email: string
  readonly emailVerified: boolean
  readonly name: string
}

export type SignInOnboarding = {
  readonly firstSignIn: (user: SignedInUser) => Promise<void>
  readonly signIn: (userId: string) => Promise<void>
}

/** Filled once the services sign-in onboarding needs exist; they depend on auth, so auth cannot take them. */
export class SignInOnboardingSlot extends Context.Service<
  SignInOnboardingSlot,
  { current: SignInOnboarding | undefined }
>()('SignInOnboardingSlot') {}

/** Filled once the services that erase a person exist; a person cannot delete their account before. */
export class PersonErasureSlot extends Context.Service<
  PersonErasureSlot,
  { current: ((userId: string) => Promise<void>) | undefined }
>()('PersonErasureSlot') {}

/** Filled once the services that act on a person leaving a Workspace exist. */
export class MemberDepartureSlot extends Context.Service<
  MemberDepartureSlot,
  { current: ((member: RemovedMember, visionIds: readonly string[]) => Promise<void>) | undefined }
>()('MemberDepartureSlot') {}

type CliOAuthProviderConfig = {
  readonly cliOauthClientId?: string
  readonly baseURL: string
  readonly webAppUrl?: string
}

type AgentToolExecutorInput = {
  readonly agentSession: unknown
  readonly capability: string
  readonly arguments?: unknown
}

type AgentToolExecutor = (input: AgentToolExecutorInput) => Promise<object>

type AgentToolExecutorGetter = () => AgentToolExecutor | undefined

type AgentAuthExecuteInput = {
  readonly capability: string
  readonly arguments?: unknown
  readonly agentSession: unknown
}

let installedAgentToolExecutor: AgentToolExecutor | undefined

export function setAgentToolExecutor(executor: AgentToolExecutor | undefined) {
  installedAgentToolExecutor = executor
}

function agentAuthApiStatus(status: number) {
  switch (status) {
    case 400:
      return 'BAD_REQUEST'
    case 401:
      return 'UNAUTHORIZED'
    case 403:
      return 'FORBIDDEN'
    case 404:
      return 'NOT_FOUND'
    case 501:
      return 'NOT_IMPLEMENTED'
    case 503:
      return 'SERVICE_UNAVAILABLE'
    default:
      return 'INTERNAL_SERVER_ERROR'
  }
}

function agentAuthApiError(status: number, code: string, message: string) {
  return APIError.fromStatus(agentAuthApiStatus(status), { error: code, message })
}

function toAgentAuthApiError<ErrorType>(error: ErrorType) {
  if (isHttpError(error)) return agentAuthApiError(error.status, error.code, error.message)

  return agentAuthApiError(500, 'agent_tool_execution_failed', 'Agent capability execution failed')
}

function executeAgentAuthCapability(input: AgentAuthExecuteInput, executor: AgentToolExecutor | undefined) {
  if (executor === undefined)
    return Promise.reject(agentAuthApiError(503, 'agent_tool_executor_unavailable', 'Agent tool executor unavailable'))

  return executor(input).catch(error => {
    throw toAgentAuthApiError(error)
  })
}

export function createAgentAuthOnExecute(getExecutor: AgentToolExecutorGetter = () => installedAgentToolExecutor) {
  return (input: AgentAuthExecuteInput) => executeAgentAuthCapability(input, getExecutor())
}

/** The scope that makes a token its person's login. */
const cliOAuthLoginScope = 'kitman:cli'

const cliOAuthScopes = ['openid', 'profile', 'email', 'offline_access', cliOAuthLoginScope]

export function createCliOAuthClientValues(config: Pick<CliOAuthProviderConfig, 'cliOauthClientId'>) {
  return {
    clientId: config.cliOauthClientId ?? 'kitman-cli',
    name: 'Kitman CLI',
    // OAuth Provider matches loopback redirects by host/path/protocol and ignores port,
    // allowing the CLI to use an ephemeral local callback port.
    redirectUris: ['http://127.0.0.1/auth/callback'],
    tokenEndpointAuthMethod: 'none',
    grantTypes: ['authorization_code', 'refresh_token'],
    responseTypes: ['code'],
    public: true,
    type: 'native',
    requirePKCE: true,
    scopes: cliOAuthScopes
  }
}

function ensureCliOAuthClient(db: BetterAuthDb, config: Pick<CliOAuthProviderConfig, 'cliOauthClientId'>) {
  return Effect.gen(function* () {
    const { clientId, ...managed } = createCliOAuthClientValues(config)

    const [existing] = yield* Effect.tryPromise({
      try: () => db.select().from(dbSchema.oauthClients).where(eq(dbSchema.oauthClients.clientId, clientId)).limit(1),
      catch: toApiError
    })

    // Every API boot runs this; an unchanged client is not rewritten, since the write's commit waits on a WAL fsync.
    const current =
      existing !== undefined &&
      Object.entries(managed).every(
        // SAFETY: every managed field is an oauth_clients column; the insert below writes them into the row.
        ([field, value]) => JSON.stringify(existing[field as keyof typeof existing]) === JSON.stringify(value)
      )

    if (current) return

    const now = yield* currentDate

    yield* Effect.tryPromise({
      try: () =>
        db
          .insert(dbSchema.oauthClients)
          .values({ id: clientId, clientId, ...managed, createdAt: now, updatedAt: now })
          .onConflictDoUpdate({ target: dbSchema.oauthClients.clientId, set: { ...managed, updatedAt: now } }),
      catch: toApiError
    }).pipe(
      // Another API booting at once inserted the same client between the read and this write.
      Effect.catchIf(isUniqueConstraintError, () => Effect.void)
    )
  })
}

// Outlasts the CLI's 45-second hold on its auth lock, so the process that takes over from a holder that lost the answer
// replays inside it. A replay after it still revokes the login.
const refreshTokenReuseIntervalSeconds = 60

const cliOAuthAccessTokenExpiresInSeconds = 28_800

export function createCliOAuthProviderOptions(config: CliOAuthProviderConfig): OAuthOptions<Scope[]> {
  const { clientId } = createCliOAuthClientValues(config)

  return {
    loginPage: webAddress(config.webAppUrl ?? config.baseURL, '/login'),
    consentPage: '/oauth/consent',
    scopes: cliOAuthScopes,
    accessTokenExpiresIn: cliOAuthAccessTokenExpiresInSeconds,
    cachedTrustedClients: new Set([clientId]),
    // The CLI is the only client, and each boot writes it; nobody registers, reads or changes one.
    clientPrivileges: () => false,
    refreshTokenReuseInterval: refreshTokenReuseIntervalSeconds,
    customUserInfoClaims: ({ jwt, scopes, user }) => {
      const issuedTo = jwt['client_id'] ?? jwt['azp']

      // Whoever user info names is signed in to all of Kitman, so it answers for a login of the CLI alone.
      if (issuedTo !== clientId || !scopes.includes(cliOAuthLoginScope))
        throw APIError.fromStatus('FORBIDDEN', { message: 'This token is not a Kitman CLI login' })

      return {
        kitman_client_id: issuedTo,
        ...(RuntimeType.isString(user['timezone']) && user['timezone'].length > 0
          ? { zoneinfo: user['timezone'] }
          : undefined)
      }
    }
  }
}

export function createAgentAuthPluginOptions(getExecutor?: AgentToolExecutorGetter) {
  const modes: Array<'delegated' | 'autonomous'> = ['delegated', 'autonomous']

  return {
    providerName: 'Kitman',
    providerDescription: 'Cloud-first work orchestration and memory for human-agent software teams.',
    modes,
    capabilities: KitmanAgentCapabilities.map(capability => ({
      name: capability.name,
      description: capability.description,
      input: toJsonSchema(jsonSchema(capability.input))
    })),
    onExecute: createAgentAuthOnExecute(getExecutor)
  }
}

export function socialProvidersForConfig(config: CreateAuthConfig) {
  const github =
    config.githubClientId && config.githubClientSecret
      ? {
          github: {
            clientId: config.githubClientId,
            clientSecret: config.githubClientSecret,
            mapProfileToUser: recordProviderAvatar('github')
          }
        }
      : undefined

  const gitlab =
    config.gitlabClientId && config.gitlabClientSecret
      ? {
          gitlab: {
            clientId: config.gitlabClientId,
            clientSecret: config.gitlabClientSecret,
            mapProfileToUser: recordProviderAvatar('gitlab'),
            ...(config.gitlabBaseUrl ? { issuer: config.gitlabBaseUrl } : undefined)
          }
        }
      : undefined

  return github || gitlab ? { ...github, ...gitlab } : undefined
}

/** The API sets this on every request to Better Auth, over what the client sent, so its rate limits count each client apart. */
export const ClientAddressHeader = 'x-kitman-client-address'

export function createAuthOptions(config: CreateAuthConfig) {
  const socialProviders = socialProvidersForConfig(config)

  const trustedOrigins = trustedOriginsForConfig(config)

  return {
    appName: 'Kitman',
    basePath: '/v1/auth',
    secret: config.secret,
    baseURL: config.baseURL,
    ...(trustedOrigins.length > 0 ? { trustedOrigins } : undefined),
    ...(socialProviders ? { socialProviders } : undefined),
    advanced: {
      database: {
        generateId: () => createId(),
        joins: true
      },
      ipAddress: { ipAddressHeaders: [ClientAddressHeader] },
      ...(config.cookieDomain ? { crossSubDomainCookies: { enabled: true, domain: config.cookieDomain } } : undefined)
    },
    database: drizzleAdapter(config.db, {
      provider: 'pg',
      usePlural: true,
      schema: dbSchema
    }),
    // An account that has a password can still sign in with it.
    emailAndPassword: {
      enabled: true
    },
    disabledPaths: config.passwordSignUp === true ? [] : ['/sign-up/email'],
    session: {
      cookieCache: {
        enabled: true,
        maxAge: 300
      }
    },
    account: { encryptOAuthTokens: true },
    user: {
      additionalFields: {
        timezone: {
          type: 'string',
          required: false,
          input: true,
          validator: { input: Schema.toStandardSchemaV1(TimeZone) }
        } as const
      },
      deleteUser: {
        enabled: true,
        beforeDelete: (user: { readonly id: string }) => {
          const erase = config.erasure?.current

          return erase === undefined ? Promise.reject(APIError.fromStatus('SERVICE_UNAVAILABLE')) : erase(user.id)
        }
      }
    },
    hooks: {
      before: createAuthMiddleware(ctx => {
        if (ctx.path === '/update-user' || ctx.path === '/sign-up/email') refuseInvalidProfile(ctx.body)

        if (ctx.path === '/organization/invite-member') refuseTeamInvitation(ctx.body)

        return Promise.resolve()
      }),
      after: createAuthMiddleware(ctx => {
        const removed = ctx.path === '/organization/leave' || ctx.path === '/organization/remove-member'

        const member = removed ? removedMember(ctx.context.returned) : undefined

        const departed = (member: RemovedMember) =>
          removeScopedMemberships(config.db, member).then(visionIds => config.departure?.current?.(member, visionIds))

        if (member !== undefined) return departed(member)

        // A leave whose cleanup failed has already removed the member, so its retry finishes the cleanup.
        return ctx.path === '/organization/leave' && isMemberNotFound(ctx.context.returned)
          ? getSessionFromCtx(ctx).then(session => {
              const organizationId =
                RuntimeType.isObject(ctx.body) && ctx.body !== null
                  ? RuntimeType.jsonProperty(ctx.body, 'organizationId')
                  : undefined

              return session !== null && RuntimeType.isString(organizationId)
                ? departed({ userId: session.user.id, organizationId })
                : undefined
            })
          : Promise.resolve()
      })
    },
    databaseHooks: {
      account: {
        create: {
          before: (account: { readonly providerId?: string; readonly accountId?: string }) =>
            accountCreateAvatar(account).then(withoutIdToken)
        },
        update: {
          before: (account: { readonly providerId?: string }) => accountUpdateAvatar(account).then(withoutIdToken)
        }
      },
      user: {
        create: { after: (user: SignedInUser) => config.onboarding?.current?.firstSignIn(user) ?? Promise.resolve() }
      },
      session: {
        create: {
          after: (session: { readonly userId: string }) =>
            config.onboarding?.current?.signIn(session.userId) ?? Promise.resolve()
        }
      }
    }
  }
}

const isDisplayName = Schema.is(DisplayName)

const isImageUrl = Schema.is(ImageUrl)

/** Better Auth stores any name and image; GET /v1/me reads them back only within these bounds. */
function refuseInvalidProfile<BodyType>(body: BodyType) {
  const name = RuntimeType.isObject(body) && body !== null ? RuntimeType.jsonProperty(body, 'name') : undefined
  const image = RuntimeType.isObject(body) && body !== null ? RuntimeType.jsonProperty(body, 'image') : undefined

  if (name !== undefined && !(RuntimeType.isString(name) && isDisplayName(name)))
    throw APIError.fromStatus('BAD_REQUEST', { message: 'Enter a display name of at most 240 characters' })

  if (image !== undefined && image !== null && !(RuntimeType.isString(image) && isImageUrl(image)))
    throw APIError.fromStatus('BAD_REQUEST', { message: 'An avatar is the http or https address of an image' })
}

/** Kitman's own routes decide who joins a Team; a private one takes nobody its members did not invite. */
function refuseTeamInvitation<BodyType>(body: BodyType) {
  if (RuntimeType.isObject(body) && body !== null && RuntimeType.jsonProperty(body, 'teamId') !== undefined)
    throw APIError.fromStatus('BAD_REQUEST', { message: 'An invitation is to a Workspace, not to a Team' })
}

type RemovedMember = { readonly userId: string; readonly organizationId: string }

/** Leave answers with the member; remove-member with `{ member }`. */
function removedMember<ReturnedType>(returned: ReturnedType): RemovedMember | undefined {
  if (returned === undefined || returned === null || isAPIError(returned) || !RuntimeType.isObject(returned))
    return undefined

  const nested = RuntimeType.jsonProperty(returned, 'member')
  const member = RuntimeType.isObject(nested) && nested !== null ? nested : returned
  const userId = RuntimeType.jsonProperty(member, 'userId')
  const organizationId = RuntimeType.jsonProperty(member, 'organizationId')

  return RuntimeType.isString(userId) && RuntimeType.isString(organizationId) ? { userId, organizationId } : undefined
}

/**
 * Better Auth removes a departing member's Team memberships; this removes their Project and Vision ones, records that a
 * Runner they attached may have lost its reach, and gives the Visions they left.
 */
function removeScopedMemberships(db: BetterAuthDb, member: RemovedMember) {
  const { organizations } = dbSchema

  const workspaceProjects = db
    .select({ id: dbSchema.missions.id })
    .from(dbSchema.missions)
    .where(eq(dbSchema.missions.workspaceId, member.organizationId))

  const workspaceVisions = db
    .select({ id: dbSchema.visions.id })
    .from(dbSchema.visions)
    .where(eq(dbSchema.visions.workspaceId, member.organizationId))

  return db
    .transaction(tx =>
      tx
        .delete(dbSchema.missionMembers)
        .where(
          and(
            eq(dbSchema.missionMembers.userId, member.userId),
            inArray(dbSchema.missionMembers.missionId, workspaceProjects)
          )
        )
        .then(() =>
          tx
            .delete(dbSchema.visionMembers)
            .where(
              and(
                eq(dbSchema.visionMembers.userId, member.userId),
                inArray(dbSchema.visionMembers.visionId, workspaceVisions)
              )
            )
            .returning({ visionId: dbSchema.visionMembers.visionId })
        )
        .then(left =>
          tx
            .update(organizations)
            .set(runnerReachChanged(toDate(wallClockMillis())))
            .where(and(eq(organizations.id, member.organizationId), hasAttachedRunner))
            .then(() => left)
        )
    )
    .then(left => left.map(row => row.visionId))
}

function isMemberNotFound<ReturnedType>(returned: ReturnedType) {
  return isAPIError(returned) && RuntimeType.isObject(returned.body) && returned.body !== null
    ? RuntimeType.jsonProperty(returned.body, 'code') === 'MEMBER_NOT_FOUND'
    : false
}

/** Kitman never reads an ID token, so it keeps none. */
const withoutIdToken = <Avatar extends object>(avatar: Avatar | undefined) => ({ data: { ...avatar, idToken: null } })

/** Better Auth's test for a token it has encrypted: an envelope, or even-length hex. */
const isEncrypted = (token: string) =>
  token.startsWith('$ba$') || (token.length % 2 === 0 && /^[0-9a-f]+$/i.test(token))

const unchanged = (column: Column, read: string | null) => sql`${column} is not distinct from ${read}`

/**
 * Encrypts the plaintext tokens stored before Better Auth encrypted them, and clears stored ID tokens. Each row is
 * written only while it still holds what was read, so replicas booting together and later boots change nothing.
 */
function encryptStoredOAuthTokens(db: BetterAuthDb, auth: ReturnType<typeof createAuth>) {
  return Effect.gen(function* () {
    const { secretConfig } = yield* Effect.promise(() => auth.$context)

    const encrypt = (token: string | null) =>
      token === null || isEncrypted(token)
        ? Promise.resolve(token)
        : symmetricEncrypt({ key: secretConfig, data: token })

    const stored = yield* Effect.tryPromise({
      try: () =>
        db
          .select({
            id: dbSchema.accounts.id,
            accessToken: dbSchema.accounts.accessToken,
            refreshToken: dbSchema.accounts.refreshToken,
            idToken: dbSchema.accounts.idToken
          })
          .from(dbSchema.accounts)
          .where(
            or(
              isNotNull(dbSchema.accounts.accessToken),
              isNotNull(dbSchema.accounts.refreshToken),
              isNotNull(dbSchema.accounts.idToken)
            )
          ),
      catch: toApiError
    })

    for (const row of stored) {
      const accessToken = yield* Effect.promise(() => encrypt(row.accessToken))
      const refreshToken = yield* Effect.promise(() => encrypt(row.refreshToken))

      if (accessToken === row.accessToken && refreshToken === row.refreshToken && row.idToken === null) continue

      yield* Effect.tryPromise({
        try: () =>
          db
            .update(dbSchema.accounts)
            .set({ accessToken, refreshToken, idToken: null })
            .where(
              and(
                eq(dbSchema.accounts.id, row.id),
                unchanged(dbSchema.accounts.accessToken, row.accessToken),
                unchanged(dbSchema.accounts.refreshToken, row.refreshToken),
                unchanged(dbSchema.accounts.idToken, row.idToken)
              )
            ),
        catch: toApiError
      })
    }
  })
}

/**
 * Deletes the signing keys another secret encrypted. Better Auth signs with the newest key and fails on one it cannot
 * open, so after `BETTER_AUTH_SECRET` changed no live token could be issued; without one it makes a new key.
 */
function dropUnreadableSigningKeys(db: BetterAuthDb, auth: ReturnType<typeof createAuth>) {
  return Effect.gen(function* () {
    const { secretConfig } = yield* Effect.promise(() => auth.$context)

    const keys = yield* Effect.tryPromise({
      try: () => db.select({ id: dbSchema.jwkss.id, privateKey: dbSchema.jwkss.privateKey }).from(dbSchema.jwkss),
      catch: toApiError
    })

    const unreadable = yield* Effect.filter(keys, ({ privateKey }) =>
      decodeJsonString(privateKey).pipe(
        Effect.flatMap(data =>
          Effect.tryPromise(() => symmetricDecrypt({ key: secretConfig, data: RuntimeType.isString(data) ? data : '' }))
        ),
        Effect.as(false),
        Effect.orElseSucceed(() => true)
      )
    )

    if (unreadable.length === 0) return

    yield* Effect.tryPromise({
      try: () =>
        db.delete(dbSchema.jwkss).where(
          inArray(
            dbSchema.jwkss.id,
            unreadable.map(key => key.id)
          )
        ),
      catch: toApiError
    })
  })
}

function trustedOriginsForConfig(config: CreateAuthConfig) {
  const origins = new Set<string>()

  for (const origin of config.trustedOrigins ?? []) {
    const trusted = webOrigin(origin.trim())

    if (trusted.length > 0 && trusted !== webOrigin(config.baseURL)) origins.add(trusted)
  }

  return [...origins]
}

export function createAuth(config: CreateAuthConfig) {
  return betterAuth({
    ...createAuthOptions(config),
    // Keep plugins inline so Better Auth infers plugin API and session extensions.
    plugins: [
      onlyServedRoutes,
      organization({
        creatorRole: 'owner',
        // Its delete drops only the organization row; Kitman's own deletion erases the Workspace's data with it.
        disableOrganizationDeletion: true,
        teams: {
          enabled: true,
          defaultTeam: { enabled: false }
        }
      }),
      agentAuth(createAgentAuthPluginOptions()),
      // Nothing reads `set-auth-jwt`; signing one on every session lookup cost a JWKS read and a signature per request.
      jwt({ disableSettingJwtHeader: true }),
      oauthProvider(createCliOAuthProviderOptions(config)),
      profileAvatarSources(),
      openAPI()
    ]
  })
}

export class BetterAuthService extends Context.Service<
  BetterAuthService,
  { readonly auth: ReturnType<typeof createAuth> }
>()('BetterAuthService') {}

const BetterAuthServiceLive = Layer.effect(
  BetterAuthService,
  Effect.gen(function* () {
    const config = yield* AppConfig
    const onboarding = yield* SignInOnboardingSlot
    const erasure = yield* PersonErasureSlot
    const departure = yield* MemberDepartureSlot

    const db = yield* Effect.acquireRelease(
      Effect.sync(() => createBetterAuthDb(Redacted.value(config.postgresUrl))),
      db => Effect.promise(() => db.$client.end())
    )

    yield* ensureCliOAuthClient(db, { cliOauthClientId: config.cliOauthClientId })

    const auth = createAuth({
      db,
      secret: Redacted.value(config.betterAuthSecret),
      baseURL: config.betterAuthUrl,
      trustedOrigins: [...ownOrigins(config)],
      ...(config.githubClientId ? { githubClientId: config.githubClientId } : undefined),
      ...(config.githubClientSecret ? { githubClientSecret: Redacted.value(config.githubClientSecret) } : undefined),
      ...(config.gitlabClientId ? { gitlabClientId: config.gitlabClientId } : undefined),
      ...(config.gitlabClientSecret ? { gitlabClientSecret: Redacted.value(config.gitlabClientSecret) } : undefined),
      ...(config.gitlabBaseUrl ? { gitlabBaseUrl: config.gitlabBaseUrl } : undefined),
      ...(config.webAppUrl ? { webAppUrl: config.webAppUrl } : undefined),
      cliOauthClientId: config.cliOauthClientId,
      ...(config.authCookieDomain ? { cookieDomain: config.authCookieDomain } : undefined),
      ...(config.passwordSignUp === undefined ? undefined : { passwordSignUp: config.passwordSignUp }),
      onboarding,
      erasure,
      departure
    })

    yield* encryptStoredOAuthTokens(db, auth)
    yield* dropUnreadableSigningKeys(db, auth)

    return { auth }
  })
)

export const BetterAuthLive = BetterAuthServiceLive.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.sync(SignInOnboardingSlot, () => ({ current: undefined })),
      Layer.sync(PersonErasureSlot, () => ({ current: undefined })),
      Layer.sync(MemberDepartureSlot, () => ({ current: undefined }))
    )
  )
)
