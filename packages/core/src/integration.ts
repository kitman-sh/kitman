import * as Schema from 'effect/Schema'
import { Timestamp } from './common'
import { ForgeKind, RepoBinding } from './repo-binding'
import { SafeProviderMetadataPattern } from './provider-safe-text'

export const ChangeRequestProvider = ForgeKind

const PastedForgeConnectionAuthKinds = [
  'github_app',
  'gitlab_personal_access_token',
  'gitlab_group_token',
  'gitlab_project_token'
] as const

const PastedForgeConnectionAuthKind = Schema.Literals(PastedForgeConnectionAuthKinds)

const ForgeConnectionAuthKind = Schema.Literals([...PastedForgeConnectionAuthKinds, 'gitlab_oauth', 'access_token'])

export const ForgeCapability = Schema.Literals([
  'repository_read',
  'repository_write',
  'change_request_read',
  'change_request_write',
  'check_write',
  'webhook_manage'
])

const ForgeSupportEvidence = Schema.Struct({
  capability: ForgeCapability,
  support: Schema.Literals(['certified', 'detected', 'unsupported']),
  observedAt: Timestamp
})

/** The environment variables a forge connection may name for its custom CA. */
export const customCaReferencePattern = /^KITMAN_FORGE_CA_[A-Z0-9_]+$/

const ForgeTlsPolicy = Schema.Struct({
  customCaRef: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)))
})

const ForgeTlsWrite = Schema.Struct({
  customCaRef: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(240), Schema.isPattern(customCaReferencePattern))
  )
})

export const ForgeConnection = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  provider: ChangeRequestProvider,
  host: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(120),
    Schema.isPattern(new RegExp(SafeProviderMetadataPattern, 'u'))
  ),
  authKind: ForgeConnectionAuthKind,
  /** Where a token-connected forge's API is, as the person gave it. */
  baseUrl: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(400))),
  status: Schema.Literals(['connected', 'degraded', 'disconnected']),
  /** Whether the forge's events reach Kitman; `off` connects it for reading and delivery only. */
  eventIngress: Schema.Literals(['webhooks', 'off']),
  externalAccountId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  externalAccountLogin: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  capabilities: Schema.Array(ForgeCapability),
  credentialConfigured: Schema.Boolean,
  webhookActive: Schema.Boolean,
  /** Across every live Repo Binding from this connection, whatever Team owns it: `active` when one has a webhook reaching Kitman, `missing` when Kitman could not make one, `none` otherwise. Only listings carry it. */
  bindingWebhooks: Schema.optionalKey(Schema.Literals(['active', 'missing', 'none'])),
  /**
   * Whether a GitLab makes Runners a token for each transfer, as 19.2 and newer do, by the version Kitman last read.
   * Absent for other forges and until then.
   */
  makesRunnerTokens: Schema.optionalKey(Schema.Boolean),
  tls: ForgeTlsPolicy,
  supportEvidence: Schema.Array(ForgeSupportEvidence).check(Schema.isMaxLength(20)),
  expiresAt: Schema.optionalKey(Timestamp),
  lastTestedAt: Schema.optionalKey(Timestamp),
  healthMessage: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
  connectedAt: Schema.optionalKey(Timestamp),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export const ForgeConnectionList = Schema.Struct({ items: Schema.Array(ForgeConnection) })

/** A forge to connect with an access token, checked against the forge before anything is stored. */
export const ForgeTokenConnect = Schema.Struct({
  provider: ForgeKind,
  baseUrl: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400), Schema.isPattern(/^https:\/\/\S+$/u)),
  accessToken: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8192)),
  tls: Schema.optionalKey(ForgeTlsWrite)
})

export const ForgeConnectionWrite = Schema.Struct({
  provider: Schema.Literals(['github', 'gitlab']),
  host: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(120),
    Schema.isPattern(new RegExp(SafeProviderMetadataPattern, 'u'))
  ),
  authKind: PastedForgeConnectionAuthKind,
  externalAccountId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  externalAccountLogin: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  appId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  installationId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  accessToken: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8192))),
  privateKey: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32768))),
  webhookSecret: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8192))),
  expiresAt: Schema.optionalKey(Timestamp),
  scopes: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))).check(Schema.isMaxLength(100))
  ),
  webhookActive: Schema.optionalKey(Schema.Boolean),
  tls: Schema.optionalKey(ForgeTlsWrite)
})

/** Where to send the person to install the deployment's GitHub App, carrying a signed `state`. */
export const GithubConnectStart = Schema.Struct({ url: Schema.String })

/** What GitHub hands back to the App's setup URL after an installation. */
export const GithubConnectComplete = Schema.Struct({
  state: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  code: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))),
  installationId: Schema.String.check(Schema.isPattern(/^[0-9]{1,20}$/u))
})

export const GitlabConnectStart = GithubConnectStart

/** What GitLab hands back to the OAuth redirect after the person authorizes Kitman. */
export const GitlabConnectComplete = Schema.Struct({
  state: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
  code: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))
})

/** The scopes a GitLab token needs for everything Kitman does with it, webhooks included. */
export const GitlabTokenScopes = ['api'] as const

/** The instance's new personal access token page, with Kitman's name and scopes filled in. */
export function gitlabTokenPageUrl(host: string) {
  const url = new URL(`https://${host}/-/user_settings/personal_access_tokens`)
  url.searchParams.set('name', 'Kitman')
  url.searchParams.set('scopes', GitlabTokenScopes.join(','))

  return url.toString()
}

/**
 * GitHub's new classic token page, with Kitman's name and scopes filled in: a fine-grained token cannot read checks, and
 * `workflow` lets a Run push a change to a workflow file.
 */
export function githubTokenPageUrl(host: string) {
  const url = new URL(`https://${host}/settings/tokens/new`)
  url.searchParams.set('description', 'Kitman')
  url.searchParams.set('scopes', 'repo,workflow')

  return url.toString()
}

/**
 * Where a person makes the token they enter for one GitLab project: its access tokens page, or the fine-grained token
 * page of their own account where GitLab makes those.
 */
export function gitlabRepositoryTokenPageUrl(
  host: string,
  repository: { readonly owner: string; readonly name: string },
  fineGrained: boolean
) {
  if (fineGrained) return `https://${host}/-/user_settings/personal_access_tokens/granular/new`

  const project = `${repository.owner}/${repository.name}`.split('/').map(encodeURIComponent).join('/')

  return `https://${host}/${project}/-/settings/access_tokens`
}

export const ForgeRepository = Schema.Struct({
  providerRepositoryId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  provider: ChangeRequestProvider,
  host: Schema.String,
  owner: Schema.String,
  name: Schema.String,
  fullPath: Schema.String,
  repositoryUrl: Schema.String,
  defaultTargetBranch: Schema.String
})

/** One page of the repositories a connection reaches, each saying whether the Workspace has bound it already. */
export const ForgeRepositoryList = Schema.Struct({
  items: Schema.Array(ForgeRepository.mapFields(fields => ({ ...fields, bound: Schema.Boolean }))),
  nextPage: Schema.optionalKey(Schema.Int)
})

/** A GitLab group a connection reaches, by full path; choosing it chooses the projects it holds, subgroups included. */
export const ForgeGroup = Schema.Struct({ fullPath: Schema.String, name: Schema.String })

/** The groups a connection reaches; a GitHub connection reaches none. */
export const ForgeGroupList = Schema.Struct({ items: Schema.Array(ForgeGroup) })

/** The most repositories one bind takes, once its groups are expanded. */
export const ForgeBindLimit = 200

/**
 * Repositories and GitLab groups, by full path, to bind into the Workspace, or into one of its Teams when `teamId` names it.
 * A group stands for the projects it holds now.
 */
export const ForgeRepositoryBind = Schema.Struct({
  repositories: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400))).check(
    Schema.isMaxLength(ForgeBindLimit)
  ),
  groups: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400))).check(Schema.isMaxLength(100))
  ),
  teamId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

/** The repositories bound now, and those the Workspace had bound already and kept as they were. */
export const ForgeRepositoryBindResult = Schema.Struct({
  bound: Schema.Array(RepoBinding),
  alreadyBound: Schema.Array(RepoBinding)
})

const ChangeRequestProviderIntegrationAuthKind = Schema.Union([
  Schema.Literal('github_app'),
  Schema.Literal('gitlab_app'),
  Schema.Literal('oauth_app'),
  Schema.Literal('webhook_only')
])

export const ChangeRequestProviderIntegrationMetadata = Schema.Struct({
  provider: ChangeRequestProvider,
  host: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(120),
    Schema.isPattern(new RegExp(SafeProviderMetadataPattern, 'u'))
  ),
  authKind: ChangeRequestProviderIntegrationAuthKind,
  externalAccountId: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
      Schema.isPattern(new RegExp(SafeProviderMetadataPattern, 'u'))
    )
  ),
  externalAccountLogin: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
      Schema.isPattern(new RegExp(SafeProviderMetadataPattern, 'u'))
    )
  ),
  appId: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
      Schema.isPattern(new RegExp(SafeProviderMetadataPattern, 'u'))
    )
  ),
  appSlug: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
      Schema.isPattern(new RegExp(SafeProviderMetadataPattern, 'u'))
    )
  ),
  installationId: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
      Schema.isPattern(new RegExp(SafeProviderMetadataPattern, 'u'))
    )
  ),
  scopes: Schema.optionalKey(
    Schema.Array(
      Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(120),
        Schema.isPattern(new RegExp(SafeProviderMetadataPattern, 'u'))
      )
    ).check(Schema.isMaxLength(100))
  ),
  webhookActive: Schema.optionalKey(Schema.Boolean),
  connectedAt: Schema.optionalKey(Timestamp)
})

export const ProviderChangeRequestWebhookEvent = Schema.Union([
  Schema.Literal('change_request_opened'),
  Schema.Literal('change_request_updated'),
  Schema.Literal('change_request_ready_for_review'),
  Schema.Literal('change_request_checks_changed'),
  Schema.Literal('change_request_merged')
])

export const ChangeRequestProviderWebhookReceipt = Schema.Struct({
  provider: ChangeRequestProvider,
  eventName: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(120),
    Schema.isPattern(new RegExp(SafeProviderMetadataPattern, 'u'))
  ),
  deliveryId: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
      Schema.isPattern(new RegExp(SafeProviderMetadataPattern, 'u'))
    )
  ),
  normalizedEvent: Schema.optionalKey(ProviderChangeRequestWebhookEvent),
  changeRequestCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  admittedLoopDispatchCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type ChangeRequestProvider = (typeof ChangeRequestProvider)['Type']

type ForgeConnectionAuthKind = (typeof ForgeConnectionAuthKind)['Type']

export type ForgeCapability = (typeof ForgeCapability)['Type']

type ForgeSupportEvidence = (typeof ForgeSupportEvidence)['Type']

type ForgeTlsPolicy = (typeof ForgeTlsPolicy)['Type']

export type ForgeConnection = (typeof ForgeConnection)['Type']

export type ForgeConnectionList = (typeof ForgeConnectionList)['Type']

export type ForgeConnectionWrite = (typeof ForgeConnectionWrite)['Type']

export type ForgeTokenConnect = (typeof ForgeTokenConnect)['Type']

export type GitlabConnectStart = GithubConnectStart

export type GitlabConnectComplete = (typeof GitlabConnectComplete)['Type']

export type GithubConnectStart = (typeof GithubConnectStart)['Type']

export type GithubConnectComplete = (typeof GithubConnectComplete)['Type']

export type ForgeRepository = (typeof ForgeRepository)['Type']

export type ForgeRepositoryList = (typeof ForgeRepositoryList)['Type']

export type ForgeRepositoryBind = (typeof ForgeRepositoryBind)['Type']

export type ForgeGroup = (typeof ForgeGroup)['Type']

export type ForgeGroupList = (typeof ForgeGroupList)['Type']

export type ForgeRepositoryBindResult = (typeof ForgeRepositoryBindResult)['Type']

type ChangeRequestProviderIntegrationAuthKind = (typeof ChangeRequestProviderIntegrationAuthKind)['Type']

export type ChangeRequestProviderIntegrationMetadata = (typeof ChangeRequestProviderIntegrationMetadata)['Type']

export type ProviderChangeRequestWebhookEvent = (typeof ProviderChangeRequestWebhookEvent)['Type']

export type ChangeRequestProviderWebhookReceipt = (typeof ChangeRequestProviderWebhookReceipt)['Type']
