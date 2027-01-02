import { sql } from 'drizzle-orm'
import { pgTable, text, timestamp, boolean, integer, jsonb, index, uniqueIndex, check } from 'drizzle-orm/pg-core'

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').default(false).notNull(),
  image: text('image'),
  /** An IANA time zone name the person chose; null until they choose one. */
  timezone: text('timezone'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => sql`now()`)
    .notNull()
})

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    expiresAt: timestamp('expires_at').notNull(),
    token: text('token').notNull().unique(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .$onUpdate(() => sql`now()`)
      .notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    activeOrganizationId: text('active_organization_id'),
    activeTeamId: text('active_team_id')
  },
  table => [index('sessions_userId_idx').on(table.userId)]
)

export const accounts = pgTable(
  'accounts',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at'),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at'),
    scope: text('scope'),
    password: text('password'),
    /** The avatar on the GitHub or GitLab profile this account last signed in or linked with. */
    avatarUrl: text('avatar_url'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .$onUpdate(() => sql`now()`)
      .notNull()
  },
  table => [index('accounts_userId_idx').on(table.userId)]
)

export const verifications = pgTable(
  'verifications',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => sql`now()`)
      .notNull()
  },
  table => [index('verifications_identifier_idx').on(table.identifier)]
)

export const organizations = pgTable(
  'organizations',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique(),
    logo: text('logo'),
    createdAt: timestamp('created_at').notNull(),
    /** Immutable start timestamp for Signal emission/catch-up; set on creation (or migration backfill) and never changed. */
    signalsStartedAt: timestamp('signals_started_at', { withTimezone: true }).defaultNow().notNull(),
    metadata: text('metadata'),
    /** When a Runner may last have lost reach to the Workspace's work; `runnerReachChanged` writes it. */
    runnerReachChangedAt: timestamp('runner_reach_changed_at'),
    /** Days shown in the Decision Inbox caught-up chart; defaults to 14. */
    caughtUpDays: integer('caught_up_days').default(14).notNull()
  },
  table => [check('organizations_caught_up_days_check', sql`${table.caughtUpDays} BETWEEN 1 AND 365`)]
)

export const teams = pgTable(
  'teams',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    memberCount: integer('member_count').default(0).notNull(),
    /** `private` shows the Team and what it holds to its members alone. */
    visibility: text('visibility').$type<'workspace' | 'private'>().default('workspace').notNull(),
    /** When true on a `private` Team, Kitman stops embedding, deletes its vectors and statuses, and stops query embedding in its scope. */
    embeddingOptedOut: boolean('embedding_opted_out').default(false).notNull(),
    createdAt: timestamp('created_at').notNull(),
    updatedAt: timestamp('updated_at').$onUpdate(() => sql`now()`)
  },
  table => [
    index('teams_organizationId_idx').on(table.organizationId),
    uniqueIndex('teams_id_organizationId_uidx').on(table.id, table.organizationId)
  ]
)

export const teamMembers = pgTable(
  'team_members',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    membershipKey: text('membership_key').unique(),
    createdAt: timestamp('created_at')
  },
  table => [
    index('teamMembers_teamId_idx').on(table.teamId),
    index('teamMembers_userId_idx').on(table.userId),
    index('teamMembers_userId_teamId_idx').on(table.userId, table.teamId)
  ]
)

export const members = pgTable(
  'members',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').default('member').notNull(),
    createdAt: timestamp('created_at').notNull(),
    /** When the person first opened onboarding in this Workspace; sign-in lands on the Inbox after. */
    onboardingSeenAt: timestamp('onboarding_seen_at')
  },
  table => [
    index('members_organizationId_idx').on(table.organizationId),
    index('members_userId_idx').on(table.userId),
    index('members_userId_organizationId_idx').on(table.userId, table.organizationId)
  ]
)

export const invitations = pgTable(
  'invitations',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: text('role'),
    teamId: text('team_id'),
    status: text('status').default('pending').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    inviterId: text('inviter_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' })
  },
  table => [
    index('invitations_organizationId_idx').on(table.organizationId),
    index('invitations_email_idx').on(table.email)
  ]
)

export const agentHosts = pgTable(
  'agent_hosts',
  {
    id: text('id').primaryKey(),
    name: text('name'),
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    defaultCapabilities: text('default_capabilities'),
    publicKey: text('public_key'),
    kid: text('kid'),
    jwksUrl: text('jwks_url'),
    enrollmentTokenHash: text('enrollment_token_hash'),
    enrollmentTokenExpiresAt: timestamp('enrollment_token_expires_at'),
    status: text('status').default('active').notNull(),
    activatedAt: timestamp('activated_at'),
    expiresAt: timestamp('expires_at'),
    lastUsedAt: timestamp('last_used_at'),
    createdAt: timestamp('created_at').notNull(),
    updatedAt: timestamp('updated_at').notNull()
  },
  table => [
    index('agentHosts_userId_idx').on(table.userId),
    index('agentHosts_kid_idx').on(table.kid),
    index('agentHosts_enrollmentTokenHash_idx').on(table.enrollmentTokenHash),
    index('agentHosts_status_idx').on(table.status)
  ]
)

export const agents = pgTable(
  'agents',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    hostId: text('host_id')
      .notNull()
      .references(() => agentHosts.id, { onDelete: 'cascade' }),
    status: text('status').default('active').notNull(),
    mode: text('mode').default('delegated').notNull(),
    publicKey: text('public_key').notNull(),
    kid: text('kid'),
    jwksUrl: text('jwks_url'),
    lastUsedAt: timestamp('last_used_at'),
    activatedAt: timestamp('activated_at'),
    expiresAt: timestamp('expires_at'),
    metadata: text('metadata'),
    createdAt: timestamp('created_at').notNull(),
    updatedAt: timestamp('updated_at').notNull()
  },
  table => [
    index('agents_userId_idx').on(table.userId),
    index('agents_hostId_idx').on(table.hostId),
    index('agents_status_idx').on(table.status),
    index('agents_kid_idx').on(table.kid)
  ]
)

export const agentCapabilityGrants = pgTable(
  'agent_capability_grants',
  {
    id: text('id').primaryKey(),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    capability: text('capability').notNull(),
    deniedBy: text('denied_by').references(() => users.id, {
      onDelete: 'cascade'
    }),
    grantedBy: text('granted_by').references(() => users.id, {
      onDelete: 'cascade'
    }),
    expiresAt: timestamp('expires_at'),
    createdAt: timestamp('created_at').notNull(),
    updatedAt: timestamp('updated_at').notNull(),
    status: text('status').default('active').notNull(),
    reason: text('reason'),
    constraints: text('constraints')
  },
  table => [
    index('agentCapabilityGrants_agentId_idx').on(table.agentId),
    index('agentCapabilityGrants_capability_idx').on(table.capability),
    index('agentCapabilityGrants_grantedBy_idx').on(table.grantedBy),
    index('agentCapabilityGrants_status_idx').on(table.status)
  ]
)

export const approvalRequests = pgTable(
  'approval_requests',
  {
    id: text('id').primaryKey(),
    method: text('method').notNull(),
    agentId: text('agent_id').references(() => agents.id, {
      onDelete: 'cascade'
    }),
    hostId: text('host_id').references(() => agentHosts.id, {
      onDelete: 'cascade'
    }),
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    capabilities: text('capabilities'),
    status: text('status').default('pending').notNull(),
    userCodeHash: text('user_code_hash'),
    loginHint: text('login_hint'),
    bindingMessage: text('binding_message'),
    clientNotificationToken: text('client_notification_token'),
    clientNotificationEndpoint: text('client_notification_endpoint'),
    deliveryMode: text('delivery_mode'),
    interval: integer('interval').notNull(),
    lastPolledAt: timestamp('last_polled_at'),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').notNull(),
    updatedAt: timestamp('updated_at').notNull()
  },
  table => [
    index('approvalRequests_agentId_idx').on(table.agentId),
    index('approvalRequests_hostId_idx').on(table.hostId),
    index('approvalRequests_userId_idx').on(table.userId),
    index('approvalRequests_status_idx').on(table.status)
  ]
)

export const jwkss = pgTable('jwkss', {
  id: text('id').primaryKey(),
  publicKey: text('public_key').notNull(),
  privateKey: text('private_key').notNull(),
  createdAt: timestamp('created_at').notNull(),
  expiresAt: timestamp('expires_at'),
  alg: text('alg'),
  crv: text('crv')
})

export const oauthClients = pgTable(
  'oauth_clients',
  {
    id: text('id').primaryKey(),
    clientId: text('client_id').notNull().unique(),
    clientSecret: text('client_secret'),
    disabled: boolean('disabled').default(false),
    skipConsent: boolean('skip_consent'),
    enableEndSession: boolean('enable_end_session'),
    subjectType: text('subject_type'),
    scopes: text('scopes').array(),
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at'),
    updatedAt: timestamp('updated_at'),
    name: text('name'),
    uri: text('uri'),
    icon: text('icon'),
    contacts: text('contacts').array(),
    tos: text('tos'),
    policy: text('policy'),
    softwareId: text('software_id'),
    softwareVersion: text('software_version'),
    softwareStatement: text('software_statement'),
    redirectUris: text('redirect_uris').array().notNull(),
    postLogoutRedirectUris: text('post_logout_redirect_uris').array(),
    tokenEndpointAuthMethod: text('token_endpoint_auth_method'),
    grantTypes: text('grant_types').array(),
    responseTypes: text('response_types').array(),
    public: boolean('public'),
    type: text('type'),
    requirePKCE: boolean('require_pkce'),
    referenceId: text('reference_id'),
    metadata: jsonb('metadata'),
    clientDiscoveryId: text('client_discovery_id'),
    clientCredentialsScopes: text('client_credentials_scopes').array().default([]),
    backchannelLogoutUri: text('backchannel_logout_uri'),
    backchannelLogoutSessionRequired: boolean('backchannel_logout_session_required'),
    applicationType: text('application_type'),
    jwks: text('jwks'),
    jwksUri: text('jwks_uri'),
    dpopBoundAccessTokens: boolean('dpop_bound_access_tokens').default(false)
  },
  table => [index('oauthClients_userId_idx').on(table.userId)]
)

export const oauthResources = pgTable('oauth_resources', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull().unique(),
  name: text('name').notNull(),
  accessTokenTtl: integer('access_token_ttl'),
  refreshTokenTtl: integer('refresh_token_ttl'),
  signingAlgorithm: text('signing_algorithm'),
  signingKeyId: text('signing_key_id'),
  allowedScopes: text('allowed_scopes').array(),
  customClaims: jsonb('custom_claims'),
  dpopBoundAccessTokensRequired: boolean('dpop_bound_access_tokens_required').default(false),
  disabled: boolean('disabled').default(false),
  createdAt: timestamp('created_at'),
  updatedAt: timestamp('updated_at'),
  policyVersion: integer('policy_version').default(1),
  metadata: jsonb('metadata')
})

export const oauthClientResources = pgTable(
  'oauth_client_resources',
  {
    id: text('id').primaryKey(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: 'cascade' }),
    resourceId: text('resource_id')
      .notNull()
      .references(() => oauthResources.identifier, { onDelete: 'cascade' }),
    metadata: jsonb('metadata'),
    createdAt: timestamp('created_at')
  },
  table => [
    index('oauthClientResources_clientId_idx').on(table.clientId),
    index('oauthClientResources_resourceId_idx').on(table.resourceId)
  ]
)

export const oauthClientAssertions = pgTable('oauth_client_assertions', {
  id: text('id').primaryKey(),
  expiresAt: timestamp('expires_at').notNull()
})

export const oauthRefreshTokens = pgTable(
  'oauth_refresh_tokens',
  {
    id: text('id').primaryKey(),
    token: text('token').notNull().unique(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: 'cascade' }),
    sessionId: text('session_id').references(() => sessions.id, {
      onDelete: 'set null'
    }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    referenceId: text('reference_id'),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').notNull(),
    revoked: timestamp('revoked'),
    authTime: timestamp('auth_time'),
    scopes: text('scopes').array().notNull(),
    authorizationCodeId: text('authorization_code_id'),
    resources: text('resources').array(),
    requestedUserInfoClaims: text('requested_user_info_claims').array(),
    rotatedAt: timestamp('rotated_at'),
    rotationReplayResponse: text('rotation_replay_response'),
    rotationReplayExpiresAt: timestamp('rotation_replay_expires_at'),
    confirmation: jsonb('confirmation')
  },
  table => [
    index('oauthRefreshTokens_clientId_idx').on(table.clientId),
    index('oauthRefreshTokens_authorizationCodeId_idx').on(table.authorizationCodeId),
    index('oauthRefreshTokens_sessionId_idx').on(table.sessionId),
    index('oauthRefreshTokens_userId_idx').on(table.userId)
  ]
)

export const oauthAccessTokens = pgTable(
  'oauth_access_tokens',
  {
    id: text('id').primaryKey(),
    token: text('token').unique(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: 'cascade' }),
    sessionId: text('session_id').references(() => sessions.id, {
      onDelete: 'set null'
    }),
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    referenceId: text('reference_id'),
    refreshId: text('refresh_id').references(() => oauthRefreshTokens.id, {
      onDelete: 'cascade'
    }),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').notNull(),
    scopes: text('scopes').array().notNull(),
    authorizationCodeId: text('authorization_code_id'),
    resources: text('resources').array(),
    requestedUserInfoClaims: text('requested_user_info_claims').array(),
    revoked: timestamp('revoked'),
    confirmation: jsonb('confirmation')
  },
  table => [
    index('oauthAccessTokens_clientId_idx').on(table.clientId),
    index('oauthAccessTokens_authorizationCodeId_idx').on(table.authorizationCodeId),
    index('oauthAccessTokens_sessionId_idx').on(table.sessionId),
    index('oauthAccessTokens_userId_idx').on(table.userId),
    index('oauthAccessTokens_refreshId_idx').on(table.refreshId),
    index('oauthAccessTokens_expiresAt_idx').on(table.expiresAt)
  ]
)

export const oauthConsents = pgTable(
  'oauth_consents',
  {
    id: text('id').primaryKey(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: 'cascade' }),
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    referenceId: text('reference_id'),
    scopes: text('scopes').array().notNull(),
    resources: text('resources').array(),
    requestedUserInfoClaims: text('requested_user_info_claims').array(),
    createdAt: timestamp('created_at').notNull(),
    updatedAt: timestamp('updated_at').notNull()
  },
  table => [index('oauthConsents_clientId_idx').on(table.clientId), index('oauthConsents_userId_idx').on(table.userId)]
)
