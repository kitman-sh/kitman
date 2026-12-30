import { currentDate, parseDate, toIso } from '@kitman/core/time'
import {
  certifyEnterpriseForgeSetup,
  createId,
  type ForgeCapability,
  type ForgeConnection,
  type ForgeConnectionWrite,
  ForgeKinds,
  ForgeLabels,
  type ForgeGroup,
  type ForgeKind,
  type ForgeRepository,
  type ForgeTokenConnect
} from '@kitman/core'
import { isString, type JsonObject, type StructuredValue, toJsonObject } from '@kitman/core/runtime-type'
import { integrations, repoBindings, type RepoBindingWebhook, repoTokens } from '@kitman/db'
import { rsaSha256Signature } from '@kitman/core/crypto'
import { and, eq, inArray, isNotNull, ne, or, sql } from 'drizzle-orm'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { identity } from 'effect/Function'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Layer from 'effect/Layer'
import { ForgeProviderError, type ApplicationError } from '@kitman/application'
import { BadRequestError, HttpError, type InternalError, NotFoundError, toApiError } from '../http-error'
import { AppConfig } from '../infra/config'
import { forgeFetch, forgeJson, type ForgeTls, withForgeTls } from './forge-http'
import { Db } from '../infra/db'
import { CredentialEncryptionService, type EncryptedCredentialPayload } from './credential-encryption.service'
import { forgeApiBase, forgeProvider } from '../forge-gateway/provider'
import { eventIngress, reportedCapabilities } from '../forge-gateway/capabilities'
import { fullySupported, tokenRequestFailure } from '../forge-gateway/errors'
import {
  discoverGroups,
  discoverRepositories,
  type ForgeRepositoryPage,
  groupRepositories,
  readRepository
} from '../forge-gateway/repositories'
import { ForgeApiError, ForgeNetworkError, type ForgeProvider } from 'forges'

type ConnectionRow = typeof integrations.$inferSelect

/** A connection to make: pasted credentials, or the tokens of a GitLab OAuth authorization. */
export type ForgeConnectionInput =
  | ForgeConnectionWrite
  | (Omit<ForgeConnectionWrite, 'authKind'> & { readonly authKind: 'gitlab_oauth'; readonly refreshToken: string })

type ConnectionSettings = {
  readonly host: string
  readonly authKind: ForgeConnectionInput['authKind'] | 'access_token'
  readonly baseUrl?: string
  /** What the provider reported it can do when a token connected it. */
  readonly capabilities?: readonly ForgeCapability[]
  readonly eventIngress?: ForgeConnection['eventIngress']
  readonly externalAccountId?: string
  readonly externalAccountLogin?: string
  readonly installationId?: string
  readonly appId?: string
  readonly scopes?: readonly string[]
  readonly webhookActive?: boolean
  readonly tls?: ForgeTls
  readonly expiresAt?: string
  readonly lastTestedAt?: string
  readonly healthMessage?: string
}

interface ForgeConnectionServiceValue {
  readonly list: (workspaceId: string) => Effect.Effect<{ readonly items: ForgeConnection[] }, Error>
  readonly connect: (workspaceId: string, input: ForgeConnectionInput) => Effect.Effect<ForgeConnection, Error>
  /** Connects a forge with an access token once the forge accepts it; a refused token stores nothing. */
  readonly connectToken: (workspaceId: string, input: ForgeTokenConnect) => Effect.Effect<ForgeConnection, Error>
  readonly test: (workspaceId: string, connectionId: string) => Effect.Effect<ForgeConnection, Error>
  readonly disconnect: (workspaceId: string, connectionId: string) => Effect.Effect<ForgeConnection, Error>
  readonly discoverRepositories: (
    workspaceId: string,
    connectionId: string,
    page?: number
  ) => Effect.Effect<ForgeRepositoryPage, Error>
  /** The GitLab groups the connection reaches; none for GitHub. */
  readonly discoverGroups: (workspaceId: string, connectionId: string) => Effect.Effect<ForgeGroup[], Error>
  /** The bindable projects of a GitLab group, subgroups included; one past `limit` at most. */
  readonly groupRepositories: (
    workspaceId: string,
    connectionId: string,
    groupPath: string,
    limit: number
  ) => Effect.Effect<ForgeRepository[], Error>
  /** A repository the connection reaches, by full path. */
  readonly readRepository: (
    workspaceId: string,
    connectionId: string,
    fullPath: string
  ) => Effect.Effect<{ readonly repository: ForgeRepository }, Error>
  /** The live connection, in any Workspace, of a GitHub.com App installation. */
  readonly findGithubInstallation: (installationId: string) => Effect.Effect<ForgeConnection | undefined, Error>
  readonly degrade: (connectionId: string, healthMessage: string) => Effect.Effect<void, Error>
  /**
   * A token for the connection's forge, refreshing a GitLab OAuth token that is about to expire. With `repository`, a
   * GitHub App's token reaches that repository alone; any other token stays as wide as its connection's.
   */
  readonly access: (row: ConnectionRow, repository?: RepositoryAccess) => Effect.Effect<ProviderAccess, Error>
}

export class ForgeConnectionService extends Context.Service<ForgeConnectionService, ForgeConnectionServiceValue>()(
  'ForgeConnectionService'
) {}

export function forgeConnectionSettings(row: ConnectionRow): ConnectionSettings {
  // SAFETY: this jsonb column is only written from a validated value of this shape.
  return row.settingsJson as ConnectionSettings
}

/** Whether the connection is to the forge at `host`. */
export const reachesHost = (row: ConnectionRow, host: string) =>
  forgeConnectionSettings(row).host.toLowerCase() === host.toLowerCase()

/**
 * What a connection made again keeps of when its Runners stop getting its own token: all of it while it was in use at
 * the same host, else nothing, as a new one.
 */
const runnerTokenPolicyAt = (host: string) => {
  const inUse = sql`(${integrations.status} <> 'disconnected' and lower(${integrations.settingsJson} ->> 'host') = ${host.toLowerCase()})`

  return {
    makesRunnerTokens: null,
    runnerTokenNoticeDue: sql`${integrations.runnerTokenNoticeDue} and coalesce(${inUse}, false)`,
    runnerTokenGraceEndsAt: sql`case when ${inUse} then ${integrations.runnerTokenGraceEndsAt} end`
  }
}

/** The forge a connection row reaches. */
export function forgeKind(row: ConnectionRow): ForgeKind {
  // SAFETY: forge connection rows are only written with a ForgeKind provider.
  return row.provider as ForgeKind
}

export function forgeCapabilities(
  value: Pick<ConnectionSettings, 'authKind' | 'installationId' | 'scopes' | 'capabilities'>
): ForgeCapability[] {
  if (value.authKind === 'access_token') return [...(value.capabilities ?? [])]

  const scopes = new Set(value.scopes ?? [])

  if (value.authKind === 'github_app' && value.installationId) {
    const result: ForgeCapability[] = []

    if (scopes.has('contents:read') || scopes.has('contents:write')) result.push('repository_read')

    if (scopes.has('contents:write')) result.push('repository_write')

    if (scopes.has('pull_requests:read') || scopes.has('pull_requests:write')) result.push('change_request_read')

    if (scopes.has('pull_requests:write')) result.push('change_request_write')

    if (scopes.has('checks:write')) result.push('check_write')

    if (scopes.has('webhooks:write')) result.push('webhook_manage')

    return result
  }

  const result: ForgeCapability[] = []

  if (scopes.has('read_repository') || scopes.has('read_api') || scopes.has('api'))
    result.push('repository_read', 'change_request_read')

  if (scopes.has('write_repository') || scopes.has('api')) result.push('repository_write', 'change_request_write')

  if (scopes.has('api')) result.push('check_write', 'webhook_manage')

  return [...new Set(result)]
}

export function toConnection(row: ConnectionRow): ForgeConnection {
  const value = forgeConnectionSettings(row)
  const configured = row.encryptedCredentialsJson !== null
  const projectedCapabilities = row.status === 'connected' && configured ? forgeCapabilities(value) : []

  const status =
    row.status === 'disconnected' ? 'disconnected' : projectedCapabilities.length > 0 ? 'connected' : 'degraded'

  return {
    id: row.id,
    workspaceId: row.workspaceId,
    provider: forgeKind(row),
    host: value.host,
    authKind: value.authKind,
    ...(value.baseUrl === undefined ? undefined : { baseUrl: value.baseUrl }),
    status,
    eventIngress: value.eventIngress ?? 'webhooks',
    ...(value.externalAccountId === undefined ? undefined : { externalAccountId: value.externalAccountId }),
    ...(value.externalAccountLogin === undefined ? undefined : { externalAccountLogin: value.externalAccountLogin }),
    capabilities: projectedCapabilities,
    credentialConfigured: configured,
    webhookActive: value.webhookActive === true,
    ...(row.makesRunnerTokens === null ? undefined : { makesRunnerTokens: row.makesRunnerTokens }),
    tls: value.tls?.customCaRef === undefined ? {} : { customCaRef: value.tls.customCaRef },
    supportEvidence: projectedCapabilities.map(capability => ({
      capability,
      support: value.lastTestedAt === undefined ? 'detected' : 'certified',
      observedAt: value.lastTestedAt ?? row.updatedAt.toISOString()
    })),
    ...(value.expiresAt === undefined ? undefined : { expiresAt: value.expiresAt }),
    ...(value.lastTestedAt === undefined ? undefined : { lastTestedAt: value.lastTestedAt }),
    ...(value.healthMessage === undefined ? undefined : { healthMessage: value.healthMessage }),
    ...(row.connectedAt === null ? undefined : { connectedAt: row.connectedAt.toISOString() }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

/** What the webhooks of the bindings made through a connection say, read across the whole Workspace. */
export function bindingWebhooks(
  connectionId: string,
  webhooks: readonly Pick<RepoBindingWebhook, 'connectionId' | 'status'>[]
): NonNullable<ForgeConnection['bindingWebhooks']> {
  const own = webhooks.filter(webhook => webhook.connectionId === connectionId)

  if (own.some(webhook => webhook.status === 'active')) return 'active'

  return own.some(webhook => webhook.status === 'missing') ? 'missing' : 'none'
}

export function validateProviderAuth(input: ForgeConnectionInput) {
  try {
    certifyEnterpriseForgeSetup({
      provider: input.provider,
      host: input.host,
      ...(input.tls === undefined ? undefined : { tls: input.tls }),
      capabilities: []
    })
  } catch (error) {
    throw new BadRequestError(error instanceof Error ? error.message : 'Forge connection setup is invalid')
  }

  if (input.provider === 'github' && input.host === 'gitlab.com')
    throw new BadRequestError('Forge connection host must match its provider')

  if (input.provider === 'gitlab' && input.host === 'github.com')
    throw new BadRequestError('Forge connection host must match its provider')

  if (input.provider === 'github' && input.authKind !== 'github_app')
    throw new BadRequestError('GitHub connections require GitHub App authentication')

  if (input.provider === 'gitlab' && input.authKind === 'github_app')
    throw new BadRequestError('GitLab connections require a personal, group, or project access token profile')

  if (input.authKind === 'github_app' && (!input.installationId || !input.privateKey))
    throw new BadRequestError('GitHub App installation id, app id, and private key are required')

  if (input.authKind === 'github_app' && !input.appId)
    throw new BadRequestError('GitHub App installation id, app id, and private key are required')

  if (input.authKind !== 'github_app' && !input.accessToken)
    throw new BadRequestError('GitLab connection token is required')
}

function connectionSettings(input: ForgeConnectionInput): ConnectionSettings {
  return {
    host: input.host,
    authKind: input.authKind,
    ...(input.externalAccountId === undefined ? undefined : { externalAccountId: input.externalAccountId }),
    ...(input.externalAccountLogin === undefined ? undefined : { externalAccountLogin: input.externalAccountLogin }),
    ...(input.installationId === undefined ? undefined : { installationId: input.installationId }),
    ...(input.appId === undefined ? undefined : { appId: input.appId }),
    ...(input.scopes === undefined ? undefined : { scopes: input.scopes }),
    ...(input.webhookActive === undefined ? undefined : { webhookActive: input.webhookActive }),
    ...(input.tls?.customCaRef === undefined ? undefined : { tls: { customCaRef: input.tls.customCaRef } }),
    ...(input.expiresAt === undefined ? undefined : { expiresAt: input.expiresAt })
  }
}

function credentials(input: ForgeConnectionInput) {
  return {
    ...(input.accessToken === undefined ? undefined : { accessToken: input.accessToken }),
    ...('refreshToken' in input ? { refreshToken: input.refreshToken } : undefined),
    ...(input.privateKey === undefined ? undefined : { privateKey: input.privateKey }),
    ...(input.webhookSecret === undefined ? undefined : { webhookSecret: input.webhookSecret })
  }
}

function connectionKey(input: ForgeConnectionInput) {
  return input.installationId ?? input.externalAccountId ?? input.externalAccountLogin ?? input.authKind
}

function encryptedCredentials(row: ConnectionRow): EncryptedCredentialPayload {
  const value = row.encryptedCredentialsJson

  if (!value || value.version !== 1 || value.algorithm !== 'AES-256-GCM')
    throw new BadRequestError('Forge credentials are invalid')

  return { version: 1, algorithm: 'AES-256-GCM', iv: value.iv, ciphertext: value.ciphertext }
}

function objectValue(value: StructuredValue): JsonObject {
  try {
    return toJsonObject(value)
  } catch {
    throw new BadRequestError('Provider response is invalid')
  }
}

function requiredString(value: StructuredValue, field: string) {
  const candidate = objectValue(value)[field]

  if (!isString(candidate) || candidate.length === 0) throw new BadRequestError(`Provider response is missing ${field}`)

  return candidate
}

function githubAppJwt(appId: string, privateKey: string, nowMillis: number) {
  const now = Math.floor(nowMillis / 1000)
  const encoded = (value: JsonObject) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const unsigned = `${encoded({ alg: 'RS256', typ: 'JWT' })}.${encoded({ iat: now - 60, exp: now + 540, iss: appId })}`

  return `${unsigned}.${rsaSha256Signature(privateKey, unsigned)}`
}

/** One repository, and what a token may do there. */
export type RepositoryAccess = {
  readonly owner: string
  readonly name: string
  readonly contents: 'read' | 'write'
  /** It may also change workflow files, where the installation has that permission. */
  readonly workflows?: boolean
  /** What else it may do, as GitHub names each permission; none is made for an installation that lacks one. */
  readonly also?: Readonly<Record<string, 'read' | 'write'>>
}

export type ProviderAccess = { readonly token: string; readonly scopes: readonly string[] | undefined }

/*
 * GitHub installation tokens last an hour, and a reconciliation pass refreshes up to 100 ChangeRequests of one
 * connection, so each token is kept until shortly before it expires. The key holds the IV of the stored credentials,
 * which every credential write draws anew, so a token never outlives the credentials that minted it, and the repository
 * and access a token is narrowed to.
 * ponytail: per process and unbounded but for expiry; a few concurrent first calls may each mint a token.
 */
const installationTokens = new Map<string, { readonly access: ProviderAccess; readonly expiresAt: number }>()

const InstallationTokenMargin = 5 * 60 * 1_000

/** GitHub makes no token with a permission the installation lacks. */
const permissionMissing = 'forge_permission_missing'

export function forgeProviderAccess(row: ConnectionRow, credentialsValue: JsonObject, repository?: RepositoryAccess) {
  return Effect.gen(function* () {
    const value = forgeConnectionSettings(row)

    if (row.provider === 'gitlab' || value.authKind === 'access_token')
      return {
        token: yield* parseProviderResponse(() => requiredString(credentialsValue, 'accessToken')),
        scopes: undefined
      }

    if (!value.appId || !value.installationId) return yield* new BadRequestError('GitHub App identity is incomplete')

    const appId = value.appId
    const nowMillis = yield* Clock.currentTimeMillis
    const fullName = repository === undefined ? undefined : `${repository.owner}/${repository.name}`.toLowerCase()

    const key = [
      row.id,
      row.encryptedCredentialsJson?.iv,
      value.host,
      value.installationId,
      fullName,
      repository?.contents,
      repository?.workflows,
      ...Object.entries(repository?.also ?? {}).flat()
    ].join('\n')

    const kept = installationTokens.get(key)

    if (kept !== undefined && kept.expiresAt > nowMillis) return kept.access

    for (const [entry, { expiresAt }] of installationTokens)
      if (expiresAt <= nowMillis) installationTokens.delete(entry)
    const privateKey = yield* parseProviderResponse(() => requiredString(credentialsValue, 'privateKey'))

    const request = HttpClientRequest.post(
      `${forgeApiBase('github', value.host)}/app/installations/${encodeURIComponent(value.installationId)}/access_tokens`,
      {
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${githubAppJwt(appId, privateKey, nowMillis)}`,
          'x-github-api-version': '2022-11-28'
        }
      }
    )

    const minted = (more: NonNullable<RepositoryAccess['also']> = {}) =>
      forgeJson<HttpError>(
        request.pipe(
          repository === undefined
            ? identity
            : HttpClientRequest.bodyJsonUnsafe({
                repositories: [repository.name],
                permissions: { contents: repository.contents, ...repository.also, ...more }
              })
        ),
        status =>
          status === 422 && (Object.keys(more).length > 0 || repository?.also !== undefined)
            ? new HttpError(
                status,
                permissionMissing,
                `The GitHub installation lacks a permission asked for its token: ${Object.entries({
                  ...repository?.also,
                  ...more
                })
                  .map(([name, access]) => `${name}:${access}`)
                  .join(', ')}`
              )
            : tokenRequestFailure('GitHub installation token request', status)
      ).pipe(withForgeTls(value.tls))

    // Without the permission the token still pushes everything but workflow files.
    const payload = yield* repository?.workflows === true
      ? minted({ workflows: 'write' }).pipe(
          Effect.catchIf(
            error => error instanceof HttpError && error.code === permissionMissing,
            () => minted()
          )
        )
      : minted()

    const access: ProviderAccess = yield* parseProviderResponse(() => {
      const reached = objectValue(payload).repositories

      // GitHub takes a name without its owner, so an installation on another account can have one of the same name.
      if (
        repository !== undefined &&
        !(
          Array.isArray(reached) &&
          reached.length === 1 &&
          requiredString(reached[0], 'full_name').toLowerCase() === fullName
        )
      )
        throw new BadRequestError(`The GitHub connection does not reach ${repository.owner}/${repository.name}`)

      const permissions = objectValue(objectValue(payload).permissions)

      const scopes = Object.entries(permissions).flatMap(([name, access]) => {
        if (!isString(access) || (access !== 'read' && access !== 'write')) return []

        return [`${name}:${access}`]
      })

      return { token: requiredString(payload, 'token'), scopes }
    })

    const expiry = objectValue(payload).expires_at
    const expiresAt = isString(expiry) ? (parseDate(expiry)?.getTime() ?? 0) - InstallationTokenMargin : 0

    // A token without the workflows permission is not kept as one that has it: a person may grant it any moment.
    const lacksWorkflows = repository?.workflows === true && access.scopes?.includes('workflows:write') !== true

    if (expiresAt > nowMillis && !lacksWorkflows) installationTokens.set(key, { access, expiresAt })

    return access
  })
}

/** The response parsers throw BadRequestError; this keeps those failures typed. */
function parseProviderResponse<A>(parse: () => A) {
  return Effect.try({ try: parse, catch: toApiError })
}

const GitlabTokens = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
  expires_in: Schema.Finite
})

/** GitLab's answer to an OAuth token request, as the credentials and expiry Kitman stores. */
export function gitlabOAuthTokens(body: StructuredValue, nowMillis: number) {
  return Schema.decodeUnknownEffect(GitlabTokens)(body).pipe(
    Effect.map(tokens => ({
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: toIso(nowMillis + tokens.expires_in * 1000)
    })),
    Effect.mapError(() => new BadRequestError('GitLab token response is invalid'))
  )
}

const GitlabTokenRefreshMargin = 5 * 60 * 1_000

const reconnectGitlab = 'GitLab no longer accepts this connection; connect GitLab again.'

class GitlabGrantRefused extends HttpError {
  constructor() {
    super(400, 'forge_reconnect_required', reconnectGitlab)
  }
}

function expiresSoon(settings: ConnectionSettings, nowMillis: number) {
  return (
    settings.authKind === 'gitlab_oauth' &&
    (parseDate(settings.expiresAt ?? '')?.getTime() ?? 0) - GitlabTokenRefreshMargin <= nowMillis
  )
}

export { forgeApiBase }

/** Where a token-connected forge is: its https origin and any path below it, with nothing else. */
function forgeAddress(baseUrl: string) {
  const url = URL.parse(baseUrl)

  if (
    url === null ||
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  )
    throw new BadRequestError('A forge address is an https URL with no credentials, query or fragment')

  return { host: url.hostname.toLowerCase(), baseUrl: `${url.origin}${url.pathname.replace(/\/+$/u, '')}` }
}

/** Calls the forge with the token being checked, naming why it failed in the person's terms. */
function tokenCall<A>(provider: ForgeProvider, host: string, call: () => Promise<A>) {
  // SAFETY: every provider here comes from forgeProvider, which builds only ForgeKinds.
  const label = ForgeLabels[provider.forge as ForgeKind]

  return Effect.tryPromise({
    try: call,
    catch: cause => {
      if (cause instanceof ForgeNetworkError && cause.cause instanceof HttpError) return cause.cause

      if (cause instanceof ForgeApiError)
        return new BadRequestError(
          cause.status === 401 || cause.status === 403
            ? `${label} refused the access token (${cause.status})`
            : `${label} answered the token check with status ${cause.status}`
        )

      return new BadRequestError(`${label} at ${host} could not be reached`)
    }
  })
}

/** The account the token belongs to; a forge that cannot name it is checked by listing one repository. */
function tokenAccount(provider: ForgeProvider, host: string) {
  if (fullySupported(provider, 'users.me'))
    return Effect.map(
      tokenCall(provider, host, () => provider.users.me()),
      user => ({ id: user.id, login: user.login })
    )

  return Effect.as(
    tokenCall(provider, host, () => provider.repos.list({ perPage: 1 })[Symbol.asyncIterator]().next()),
    undefined
  )
}

type ForgeFailure = BadRequestError | ApplicationError | HttpError | InternalError

/** The gateway provider for a connection, with gateway failures in the service's error shape. */
function gateway<A, E>(
  current: ConnectionRow,
  token: string,
  call: (provider: ForgeProvider, host: string) => Effect.Effect<A, E>
): Effect.Effect<A, ForgeFailure> {
  const settings = forgeConnectionSettings(current)
  const forge = forgeKind(current)

  return Effect.gen(function* () {
    const provider = forgeProvider(
      {
        forge,
        host: settings.host,
        ...(settings.baseUrl === undefined ? undefined : { baseUrl: settings.baseUrl }),
        token,
        installation: settings.authKind === 'github_app'
      },
      yield* forgeFetch(forge, settings.tls)
    )

    return yield* call(provider, settings.host)
  }).pipe(
    Effect.mapError(error =>
      error instanceof ForgeProviderError
        ? new BadRequestError(error.message)
        : error instanceof HttpError
          ? error
          : toApiError(error)
    )
  )
}

export const ForgeConnectionServiceLive = Layer.effect(
  ForgeConnectionService,
  Effect.gen(function* () {
    const db = yield* Db
    const encryption = yield* CredentialEncryptionService
    const config = yield* AppConfig

    const decrypted = (row: ConnectionRow) =>
      Effect.gen(function* () {
        if (!row.encryptedCredentialsJson) return yield* new BadRequestError('Forge credentials are not configured')

        return toJsonObject(yield* encryption.decryptJson(encryptedCredentials(row)))
      })

    const refreshGitlab = (host: string, refreshToken: string) =>
      Effect.gen(function* () {
        if (config.gitlabClientId === undefined || config.gitlabClientSecret === undefined)
          return yield* new GitlabGrantRefused()

        const body = yield* forgeJson<GitlabGrantRefused | HttpError>(
          HttpClientRequest.post(`https://${host}/oauth/token`, { headers: { accept: 'application/json' } }).pipe(
            HttpClientRequest.bodyUrlParams({
              client_id: config.gitlabClientId,
              client_secret: Redacted.value(config.gitlabClientSecret),
              grant_type: 'refresh_token',
              refresh_token: refreshToken
            })
          ),
          status =>
            status === 400 || status === 401
              ? new GitlabGrantRefused()
              : tokenRequestFailure('GitLab token refresh', status)
        ).pipe(
          Effect.catchTag('InternalError', () =>
            Effect.fail(new HttpError(503, 'forge_unavailable', 'GitLab token refresh got no answer'))
          )
        )

        return yield* gitlabOAuthTokens(body, yield* Clock.currentTimeMillis)
      })

    /* The row lock makes a concurrent refresh wait and then use the tokens this one stored, since GitLab accepts each refresh token once. */
    const refreshed = (connectionId: string) =>
      db
        .transaction(tx =>
          Effect.gen(function* () {
            const [current] = yield* tx
              .select()
              .from(integrations)
              .where(eq(integrations.id, connectionId))
              .limit(1)
              .for('update')

            if (current === undefined) return yield* new NotFoundError('Forge connection not found')
            const settings = forgeConnectionSettings(current)
            const credentialsValue = yield* decrypted(current)
            const accessToken = yield* parseProviderResponse(() => requiredString(credentialsValue, 'accessToken'))

            if (!expiresSoon(settings, yield* Clock.currentTimeMillis))
              return { token: accessToken, scopes: undefined, refused: false }

            const refreshToken = yield* parseProviderResponse(() => requiredString(credentialsValue, 'refreshToken'))

            const tokens = yield* refreshGitlab(settings.host, refreshToken).pipe(
              Effect.asSome,
              Effect.catchIf(
                error => error instanceof GitlabGrantRefused,
                () => Effect.succeedNone
              )
            )

            if (Option.isNone(tokens)) {
              yield* tx
                .update(integrations)
                .set({
                  status: 'degraded',
                  settingsJson: { ...settings, healthMessage: reconnectGitlab },
                  updatedAt: yield* currentDate
                })
                .where(eq(integrations.id, connectionId))

              return { token: accessToken, scopes: undefined, refused: true }
            }

            const { expiresAt, ...stored } = tokens.value

            yield* tx
              .update(integrations)
              .set({
                encryptedCredentialsJson: yield* encryption.encryptJson({ ...credentialsValue, ...stored }),
                settingsJson: { ...settings, expiresAt },
                updatedAt: yield* currentDate
              })
              .where(eq(integrations.id, connectionId))

            return { token: stored.accessToken, scopes: undefined, refused: false }
          })
        )
        .pipe(
          Effect.flatMap(({ refused, ...access }) =>
            refused ? Effect.fail(new GitlabGrantRefused()) : Effect.succeed(access)
          )
        )

    const access = (row: ConnectionRow, repository?: RepositoryAccess) =>
      Effect.gen(function* () {
        if (expiresSoon(forgeConnectionSettings(row), yield* Clock.currentTimeMillis)) return yield* refreshed(row.id)

        return yield* forgeProviderAccess(row, yield* decrypted(row), repository)
      })

    const find = (workspaceId: string, connectionId: string) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select()
          .from(integrations)
          .where(and(eq(integrations.id, connectionId), eq(integrations.workspaceId, workspaceId)))
          .limit(1)

        if (!row) return yield* new NotFoundError('Forge connection not found')

        return row
      })

    const connected = (workspaceId: string, connectionId: string) =>
      Effect.gen(function* () {
        const current = yield* find(workspaceId, connectionId)

        if (current.status !== 'connected' || !current.encryptedCredentialsJson)
          return yield* new BadRequestError('Forge connection is not connected')

        return current
      })

    /** What a GitLab refused under the credentials before says nothing of the new ones. */
    const forgetTokenRefusals = (connection: ConnectionRow) =>
      connection.provider === 'gitlab'
        ? db
            .update(repoBindings)
            .set({ runnerFetchTokenRefusedAt: null, runnerPushTokenRefusedAt: null })
            .where(
              and(
                eq(repoBindings.workspaceId, connection.workspaceId),
                eq(repoBindings.provider, 'gitlab'),
                eq(sql`lower(${repoBindings.host})`, forgeConnectionSettings(connection).host.toLowerCase()),
                or(isNotNull(repoBindings.runnerFetchTokenRefusedAt), isNotNull(repoBindings.runnerPushTokenRefusedAt))
              )
            )
        : Effect.void

    return ForgeConnectionService.of({
      access,
      list: workspaceId =>
        Effect.gen(function* () {
          const rows = yield* db
            .select()
            .from(integrations)
            .where(and(eq(integrations.workspaceId, workspaceId), inArray(integrations.provider, [...ForgeKinds])))

          // Not filtered by Team visibility: the state is about the connection, not any one binding.
          const webhooks = yield* db
            .select({ webhook: repoBindings.webhookJson })
            .from(repoBindings)
            .where(
              and(
                eq(repoBindings.workspaceId, workspaceId),
                eq(repoBindings.status, 'active'),
                isNotNull(repoBindings.webhookJson)
              )
            )

          const known = webhooks.flatMap(row => (row.webhook === null ? [] : [row.webhook]))

          return {
            items: rows.map(row => ({ ...toConnection(row), bindingWebhooks: bindingWebhooks(row.id, known) }))
          }
        }),
      connect: (workspaceId, input) =>
        Effect.gen(function* () {
          validateProviderAuth(input)
          const now = yield* currentDate
          const encryptedCredentialsJson = yield* encryption.encryptJson(credentials(input))

          const [row] = yield* db
            .insert(integrations)
            .values({
              id: createId(),
              workspaceId,
              provider: input.provider,
              connectionKey: connectionKey(input),
              status: 'degraded',
              encryptedCredentialsJson,
              settingsJson: connectionSettings(input),
              connectedAt: now,
              createdAt: now,
              updatedAt: now
            })
            .onConflictDoUpdate({
              target: [integrations.workspaceId, integrations.provider, integrations.connectionKey],
              set: {
                status: 'degraded',
                encryptedCredentialsJson,
                settingsJson: connectionSettings(input),
                connectedAt: now,
                disconnectedAt: null,
                ...runnerTokenPolicyAt(input.host),
                updatedAt: now
              }
            })
            .returning()

          if (!row) return yield* Effect.die(new Error('Forge connection write did not return a row'))

          yield* forgetTokenRefusals(row)

          return toConnection(row)
        }),
      connectToken: (workspaceId, input) =>
        Effect.gen(function* () {
          const { host, baseUrl } = forgeAddress(input.baseUrl)

          yield* Effect.try({
            try: () =>
              certifyEnterpriseForgeSetup({
                provider: input.provider,
                host,
                ...(input.tls === undefined ? undefined : { tls: input.tls }),
                capabilities: []
              }),
            catch: error =>
              new BadRequestError(error instanceof Error ? error.message : 'Forge connection setup is invalid')
          })

          const tls = input.tls?.customCaRef === undefined ? undefined : { customCaRef: input.tls.customCaRef }

          const provider = forgeProvider(
            { forge: input.provider, host, baseUrl, token: input.accessToken },
            yield* forgeFetch(input.provider, tls)
          )

          const account = yield* tokenAccount(provider, host)
          const now = yield* currentDate

          const settings: ConnectionSettings = {
            host,
            baseUrl,
            authKind: 'access_token',
            ...(account === undefined
              ? undefined
              : { externalAccountId: account.id, externalAccountLogin: account.login }),
            capabilities: reportedCapabilities(provider),
            eventIngress: eventIngress(provider),
            ...(tls === undefined ? undefined : { tls }),
            lastTestedAt: now.toISOString(),
            healthMessage: 'The forge accepted the access token.'
          }

          const encryptedCredentialsJson = yield* encryption.encryptJson({ accessToken: input.accessToken })

          const [row] = yield* db
            .insert(integrations)
            .values({
              id: createId(),
              workspaceId,
              provider: input.provider,
              connectionKey: account?.id ?? baseUrl,
              status: 'connected',
              encryptedCredentialsJson,
              settingsJson: settings,
              connectedAt: now,
              createdAt: now,
              updatedAt: now
            })
            .onConflictDoUpdate({
              target: [integrations.workspaceId, integrations.provider, integrations.connectionKey],
              set: {
                status: 'connected',
                encryptedCredentialsJson,
                settingsJson: settings,
                connectedAt: now,
                disconnectedAt: null,
                ...runnerTokenPolicyAt(host),
                updatedAt: now
              }
            })
            .returning()

          if (!row) return yield* Effect.die(new Error('Forge connection write did not return a row'))

          yield* forgetTokenRefusals(row)

          return toConnection(row)
        }),
      test: (workspaceId, connectionId) =>
        Effect.gen(function* () {
          const current = yield* find(workspaceId, connectionId)
          const provider = yield* access(current)
          yield* gateway(current, provider.token, discoverRepositories)

          const [row] = yield* db
            .update(integrations)
            .set({
              settingsJson: {
                ...forgeConnectionSettings(yield* find(workspaceId, connectionId)),
                ...(provider.scopes === undefined ? undefined : { scopes: provider.scopes }),
                lastTestedAt: (yield* currentDate).toISOString(),
                healthMessage: 'Provider credentials and repository access verified.'
              },
              status: 'connected',
              updatedAt: yield* currentDate
            })
            .where(eq(integrations.id, current.id))
            .returning()

          if (!row) return yield* Effect.die(new Error('Forge connection test did not return a row'))

          return toConnection(row)
        }),
      discoverRepositories: (workspaceId, connectionId, page = 1) =>
        Effect.gen(function* () {
          const current = yield* connected(workspaceId, connectionId)
          const provider = yield* access(current)

          return yield* gateway(current, provider.token, (forge, host) => discoverRepositories(forge, host, page))
        }),
      discoverGroups: (workspaceId, connectionId) =>
        Effect.gen(function* () {
          const current = yield* connected(workspaceId, connectionId)

          if (current.provider !== 'gitlab') return []

          return yield* gateway(current, (yield* access(current)).token, discoverGroups)
        }),
      groupRepositories: (workspaceId, connectionId, groupPath, limit) =>
        Effect.gen(function* () {
          const current = yield* connected(workspaceId, connectionId)

          if (current.provider !== 'gitlab') return yield* new BadRequestError('Only a GitLab connection has groups')

          return yield* gateway(current, (yield* access(current)).token, (forge, host) =>
            groupRepositories(forge, host, groupPath, limit)
          )
        }),
      readRepository: (workspaceId, connectionId, fullPath) =>
        Effect.gen(function* () {
          const current = yield* connected(workspaceId, connectionId)
          const provider = yield* access(current)

          return yield* gateway(current, provider.token, (forge, host) => readRepository(forge, host, fullPath))
        }),
      findGithubInstallation: installationId =>
        Effect.gen(function* () {
          const rows = yield* db
            .select()
            .from(integrations)
            .where(
              and(
                eq(integrations.provider, 'github'),
                eq(integrations.connectionKey, installationId),
                ne(integrations.status, 'disconnected')
              )
            )

          const row = rows.find(candidate => forgeConnectionSettings(candidate).host === 'github.com')

          return row === undefined ? undefined : toConnection(row)
        }),
      degrade: (connectionId, healthMessage) =>
        Effect.gen(function* () {
          const [current] = yield* db.select().from(integrations).where(eq(integrations.id, connectionId)).limit(1)

          if (current === undefined) return

          yield* db
            .update(integrations)
            .set({
              status: 'degraded',
              settingsJson: { ...forgeConnectionSettings(current), healthMessage },
              updatedAt: yield* currentDate
            })
            .where(eq(integrations.id, connectionId))
        }),
      disconnect: (workspaceId, connectionId) =>
        Effect.gen(function* () {
          const current = yield* find(workspaceId, connectionId)
          const now = yield* currentDate

          const [row] = yield* db.transaction(tx =>
            Effect.andThen(
              tx.delete(repoTokens).where(eq(repoTokens.connectionId, current.id)),
              tx
                .update(integrations)
                .set({
                  status: 'disconnected',
                  encryptedCredentialsJson: null,
                  disconnectedAt: now,
                  updatedAt: now
                })
                .where(eq(integrations.id, current.id))
                .returning()
            )
          )

          if (!row) return yield* Effect.die(new Error('Forge connection disconnect did not return a row'))

          return toConnection(row)
        })
    })
  })
)
