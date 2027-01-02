import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import { ForgeProviderError, runnerServesRepository } from '@kitman/application'
import { currentDate } from '@kitman/core/time'
import {
  auditedThroughAgent,
  createId,
  findForbiddenRepoBindingSecretPath,
  normalizeRepoBindingPathPrefix,
  DefaultEpicBranchTemplate,
  DefaultIsolatedChildBranchTemplate,
  DefaultStandardBranchTemplate,
  validateBranchTemplate,
  branchTemplatesCollide,
  type TeamDeliverySettings,
  type TeamDeliverySettingsUpdate,
  type RepoBinding,
  type RepoBindingCreate,
  type RepoBindingCredentialRef,
  type RunnerAccess,
  type SurfaceOffer,
  ForgeLabels
} from '@kitman/core'
import { randomBase64Url } from '@kitman/core/crypto'
import { isJsonObject, isString } from '@kitman/core/runtime-type'
import { integrations, teamDeliverySettings, repoBindings, teams, type RepoBindingWebhook } from '@kitman/db'
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, notExists, sql, type SQL } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { PersonDeciding } from '../auth/person-deciding'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../http-error'
import { recordAuditEvent, type AuditActorAttribution } from './audit.service'
import { AppConfig } from '../infra/config'
import { Db, type DbValue } from '../infra/db'
import { ForgeClient } from '../forge-gateway/client'
import { forgeProvider } from '../forge-gateway/provider'
import { ForgeConnectionService, forgeConnectionSettings, forgeKind, reachesHost } from './forge-connection.service'
import { forgeFetch } from './forge-http'
import { CredentialEncryptionService } from './credential-encryption.service'
import { forgetUnusedRepoTokens } from './repo-token-retention'
import { runnerAccessOf } from './runner-access'

interface RepoBindingListValue {
  readonly items: RepoBinding[]
}

interface RepoBindingServiceValue {
  /** The Workspace's repositories, or only those `teamId` owns. */
  readonly list: (workspaceId: string, teamId?: string) => Effect.Effect<RepoBindingListValue, Error>
  /** Those whose Runs Runner `runnerId` may take, a private Team's included, whether or not it holds work of it. */
  readonly listServed: (workspaceId: string, runnerId: string) => Effect.Effect<RepoBindingListValue, Error>
  /** Every active binding in the Workspace, whatever its Team. */
  readonly listActive: (workspaceId: string) => Effect.Effect<RepoBinding[], Error>
  /** Adds a repository. One that is there already keeps its settings, unless `may` lets the caller change them. */
  readonly create: (
    workspaceId: string,
    input: RepoBindingCreate,
    may: { readonly changeSettings: boolean }
  ) => Effect.Effect<RepoBinding, Error>
  readonly getTeamSettings: (workspaceId: string, teamId: string) => Effect.Effect<TeamDeliverySettings, Error>
  /** `actor` is audited, in the same transaction, when it changes how the Team delivers. */
  readonly updateTeamSettings: (
    workspaceId: string,
    teamId: string,
    input: TeamDeliverySettingsUpdate,
    actor?: AuditActorAttribution
  ) => Effect.Effect<TeamDeliverySettings, Error>
  readonly resolve: (scope: RepositoryScope, overrideRepoBindingId?: string) => Effect.Effect<RepoBinding, Error>
  /** Disables the binding and deletes the webhook Kitman made for it. */
  readonly remove: (workspaceId: string, repoBindingId: string) => Effect.Effect<RepoBinding, Error>
  /** Records, and audits, that a person declined the Surface onboarding offer for the binding (idempotent). */
  readonly declineSurfaceOffer: (
    workspaceId: string,
    repoBindingId: string,
    decided: PersonDeciding
  ) => Effect.Effect<RepoBinding, Error>
  /** Clears, and audits, a previous refusal of the Surface onboarding offer for the binding (idempotent). */
  readonly reofferSurface: (
    workspaceId: string,
    repoBindingId: string,
    decided: PersonDeciding
  ) => Effect.Effect<RepoBinding, Error>
  /**
   * Turns on the events Kitman's GitLab project hooks send for hooks made before they sent them all, through the
   * connection that made each; one the forge refuses is left for the next sweep.
   */
  readonly subscribeWebhooks: Effect.Effect<{ readonly subscribed: number; readonly failed: number }, Error>
  /** Where Events on an active binding's Kitman-made webhook belong, and the secret they must carry. */
  readonly webhook: (repoBindingId: string) => Effect.Effect<
    {
      readonly workspaceId: string
      readonly provider: RepoBinding['provider']
      readonly host: string
      readonly connectionId: string
      readonly secret: string
    },
    Error
  >
}

export class RepoBindingService extends Context.Service<RepoBindingService, RepoBindingServiceValue>()(
  'RepoBindingService'
) {}

/** Changes a binding's Surface offer as a person decided, and audits that only when it changed a row. */
const changeSurfaceOffer = (
  db: DbValue,
  binding: typeof repoBindings.$inferSelect,
  { personId, through }: PersonDeciding,
  change: {
    readonly action: 'surface_offer_declined' | 'surface_offer_reopened'
    readonly surfaceOffer: SurfaceOffer | null
    readonly when: SQL
    readonly at: Date
  }
) =>
  db.transaction(tx =>
    Effect.gen(function* () {
      const [updated] = yield* tx
        .update(repoBindings)
        .set({ surfaceOfferJson: change.surfaceOffer, updatedAt: change.at })
        .where(and(eq(repoBindings.id, binding.id), eq(repoBindings.workspaceId, binding.workspaceId), change.when))
        .returning()

      if (updated === undefined) return binding

      const about = { repository: `${binding.owner}/${binding.name}` }

      const { metadata, ...actor } =
        through === undefined
          ? { actorType: 'human' as const, actorId: personId, metadata: about }
          : auditedThroughAgent(through, about)

      yield* recordAuditEvent(tx, {
        actor,
        workspaceId: binding.workspaceId,
        action: change.action,
        entityType: 'repo_binding',
        entityId: binding.id,
        metadata
      })

      return updated
    })
  )

type SettingsDatabase = Pick<DbValue, 'insert' | 'select'>

type ResolutionDatabase = Pick<DbValue, 'select'>

function toRepoBinding(row: typeof repoBindings.$inferSelect, runnerAccess?: RunnerAccess): RepoBinding {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    provider: row.provider === 'gitlab' || row.provider === 'generic_git' ? row.provider : 'github',
    host: row.host,
    owner: row.owner,
    name: row.name,
    ...(row.repositoryUrl === null ? undefined : { repositoryUrl: row.repositoryUrl }),
    ...(row.pathPrefix === null ? undefined : { pathPrefix: row.pathPrefix }),
    defaultTargetBranch: row.defaultTargetBranch,
    ...(row.expectedBranch === null ? undefined : { expectedBranch: row.expectedBranch }),
    ...(row.expectedCommitSha === null ? undefined : { expectedCommitSha: row.expectedCommitSha }),
    credentialRefs: row.credentialRefsJson,
    status: row.status === 'disabled' ? 'disabled' : 'active',
    ...(row.webhookJson === null
      ? undefined
      : {
          webhook: {
            status: row.webhookJson.status,
            ...(row.webhookJson.message === undefined ? undefined : { message: row.webhookJson.message })
          }
        }),
    ...(runnerAccess === undefined ? undefined : { runnerAccess }),
    ...(row.surfaceOfferJson === null ? undefined : { surfaceOffer: row.surfaceOfferJson }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

function assertSafeRepoBinding(input: RepoBindingCreate) {
  const forbiddenPath = findForbiddenRepoBindingSecretPath(input)

  if (forbiddenPath !== undefined)
    throw new BadRequestError(`RepoBinding must not contain raw secrets: ${forbiddenPath}`)

  if (input.pathPrefix !== undefined && normalizeRepoBindingPathPrefix(input.pathPrefix) === undefined)
    throw new BadRequestError(
      'RepoBinding pathPrefix must be a repository-relative path without absolute, parent, empty, backslash, or whitespace segments'
    )
}

function credentialRefs(input: RepoBindingCreate): RepoBindingCredentialRef[] {
  return input.credentialRefs === undefined ? [{ kind: 'none' }] : [...input.credentialRefs]
}

function settingsValue(row: typeof teamDeliverySettings.$inferSelect): TeamDeliverySettings {
  return {
    ...(row.defaultRepoBindingId === null ? undefined : { defaultRepoBindingId: row.defaultRepoBindingId }),
    standardBranchTemplate: row.standardBranchTemplate,
    epicBranchTemplate: row.epicBranchTemplate,
    isolatedChildBranchTemplate: row.isolatedChildBranchTemplate,
    delivery: row.delivery,
    hoursPerPriorityLevel: row.hoursPerPriorityLevel,
    agentsStateScope: row.agentsStateScope,
    revision: row.revision
  }
}

function validateDeliveryTemplates(input: TeamDeliverySettingsUpdate) {
  if (
    (input.standardBranchTemplate !== undefined && !validateBranchTemplate(input.standardBranchTemplate, 'standard')) ||
    (input.epicBranchTemplate !== undefined && !validateBranchTemplate(input.epicBranchTemplate, 'epic')) ||
    (input.isolatedChildBranchTemplate !== undefined &&
      !validateBranchTemplate(input.isolatedChildBranchTemplate, 'isolated_child'))
  )
    throw new BadRequestError('Branch templates must contain only the TaskKey placeholders required for their kind')
}

export function requireTeamDeliveryRevision(currentRevision: number, expectedRevision: number) {
  if (currentRevision !== expectedRevision) throw new ConflictError('Team delivery settings revision is stale')
}

/** Where a repository is looked for: any of the Workspace's, defaulting to the Team's default. */
export type RepositoryScope = { readonly workspaceId: string; readonly teamId: string | null }

export function resolveRepoBindingRow(
  database: ResolutionDatabase,
  scope: RepositoryScope,
  overrideRepoBindingId?: string
) {
  return Effect.gen(function* () {
    const { teamId } = scope

    const bindingId =
      overrideRepoBindingId ??
      (teamId === null
        ? undefined
        : (yield* database
            .select({ defaultRepoBindingId: teamDeliverySettings.defaultRepoBindingId })
            .from(teamDeliverySettings)
            .where(eq(teamDeliverySettings.teamId, teamId))
            .limit(1))[0]?.defaultRepoBindingId)

    if (bindingId === undefined || bindingId === null)
      return yield* new BadRequestError('Team has no default RepoBinding and no override was provided')

    const reader = yield* TeamReader

    const [binding] = yield* database
      .select()
      .from(repoBindings)
      .where(
        and(
          eq(repoBindings.id, bindingId),
          eq(repoBindings.workspaceId, scope.workspaceId),
          readableTeam(repoBindings.teamId, reader),
          eq(repoBindings.status, 'active')
        )
      )
      .limit(1)

    if (binding === undefined) return yield* new BadRequestError('Selected RepoBinding is not active in this Workspace')

    return binding
  })
}

/** The Workspace's connected ForgeConnection for the binding's forge and host, which Kitman reaches it through. */
export const bindingForgeConnection = (db: DbValue, binding: typeof repoBindings.$inferSelect) =>
  Effect.map(
    db
      .select()
      .from(integrations)
      .where(
        and(
          eq(integrations.workspaceId, binding.workspaceId),
          eq(integrations.provider, binding.provider),
          eq(integrations.status, 'connected')
        )
      )
      .orderBy(asc(integrations.createdAt), asc(integrations.id)),
    candidates => candidates.find(row => reachesHost(row, binding.host))
  )

/** GitLab's own events Kitman's project hook sends. */
const gitlabHookEvents = ['merge_requests_events', 'pipeline_events', 'note_events', 'releases_events']

export const RepoBindingServiceLive = Layer.effect(
  RepoBindingService,
  Effect.gen(function* () {
    const db = yield* Db
    const config = yield* AppConfig
    const connections = yield* ForgeConnectionService
    const encryption = yield* CredentialEncryptionService

    /** The binding's repository on its forge, through the connection's credentials. */
    const forgeClient = (connection: typeof integrations.$inferSelect, binding: typeof repoBindings.$inferSelect) =>
      Effect.gen(function* () {
        const access = yield* connections.access(connection)
        const settings = forgeConnectionSettings(connection)
        const forge = forgeKind(connection)
        const fetch = yield* forgeFetch(forge, settings.tls)

        const provider = forgeProvider(
          {
            forge,
            host: binding.host,
            ...(settings.baseUrl === undefined ? undefined : { baseUrl: settings.baseUrl }),
            token: access.token
          },
          fetch
        )

        return new ForgeClient(provider, { owner: binding.owner, name: binding.name })
      })

    const hookUrl = (binding: typeof repoBindings.$inferSelect) =>
      `${config.betterAuthUrl.replace(/\/+$/u, '')}/v1/repo-bindings/${binding.id}/${binding.provider === 'gitlab' ? 'gitlab-events' : 'forge-events'}`

    const kept = (binding: typeof repoBindings.$inferSelect, webhook: RepoBindingWebhook, secret?: string) =>
      Effect.gen(function* () {
        const [updated] = yield* db
          .update(repoBindings)
          .set({
            webhookJson: webhook,
            encryptedWebhookSecretJson: secret === undefined ? null : yield* encryption.encryptJson({ secret }),
            updatedAt: yield* currentDate
          })
          .where(eq(repoBindings.id, binding.id))
          .returning()

        return updated ?? binding
      })

    /**
     * Creates the binding's webhook through the forge connection for its host, or records why there is none.
     * GitHub's Events arrive on the App's own webhook, so a GitHub binding makes none.
     */
    const createWebhook = (binding: typeof repoBindings.$inferSelect) =>
      Effect.gen(function* () {
        if (binding.provider === 'github' || binding.provider === 'generic_git') return binding

        const connection = yield* bindingForgeConnection(db, binding)

        if (connection === undefined) return binding
        const label = ForgeLabels[binding.provider]

        if (forgeConnectionSettings(connection).eventIngress === 'off')
          return yield* kept(binding, {
            connectionId: connection.id,
            status: 'unavailable',
            message: `${label} makes no webhooks Kitman can use, so Task automation from its events is unavailable. Kitman reads and delivers there only.`
          })

        const secret = randomBase64Url(32)

        const hook =
          binding.provider === 'gitlab'
            ? { url: hookUrl(binding), secret, nativeEvents: gitlabHookEvents }
            : { url: hookUrl(binding), secret, nativeEvents: [], events: ['state_change' as const] }

        const webhook: RepoBindingWebhook = yield* forgeClient(connection, binding).pipe(
          Effect.flatMap(client => client.createWebhook(hook)),
          Effect.match({
            onSuccess: hookId => ({
              connectionId: connection.id,
              status: 'active' as const,
              hookId,
              ...(binding.provider === 'gitlab' ? { nativeEvents: gitlabHookEvents } : undefined)
            }),
            onFailure: error => {
              const status = error instanceof ForgeProviderError ? /_HTTP_(\d+)$/u.exec(error.code)?.[1] : undefined

              return {
                connectionId: connection.id,
                status: 'missing' as const,
                message: (status === undefined
                  ? error.message
                  : `${label} refused to create the ${binding.provider === 'gitlab' ? 'project ' : ''}webhook with status ${status}`
                ).slice(0, 240)
              }
            }
          })
        )

        return yield* kept(binding, webhook, webhook.status === 'active' ? secret : undefined)
      })

    const subscribeWebhook = (binding: typeof repoBindings.$inferSelect, webhook: RepoBindingWebhook, hookId: string) =>
      Effect.gen(function* () {
        const [connection] = yield* db
          .select()
          .from(integrations)
          .where(and(eq(integrations.id, webhook.connectionId), ne(integrations.status, 'disconnected')))
          .limit(1)

        if (connection === undefined) return false
        const client = yield* forgeClient(connection, binding)

        yield* client.subscribeWebhook(hookId, gitlabHookEvents)
        yield* db
          .update(repoBindings)
          .set({ webhookJson: { ...webhook, nativeEvents: gitlabHookEvents }, updatedAt: yield* currentDate })
          .where(
            and(
              eq(repoBindings.id, binding.id),
              eq(repoBindings.status, 'active'),
              sql`${repoBindings.webhookJson}->>'status' = 'active'`,
              sql`${repoBindings.webhookJson}->>'hookId' = ${hookId}`
            )
          )

        return true
      })

    const subscribeWebhooks = Effect.gen(function* () {
      const bindings = yield* db
        .select()
        .from(repoBindings)
        .where(and(eq(repoBindings.provider, 'gitlab'), eq(repoBindings.status, 'active')))

      const results = yield* Effect.forEach(
        bindings,
        binding => {
          const webhook = binding.webhookJson
          const hookId = webhook?.hookId

          if (
            webhook === null ||
            webhook.status !== 'active' ||
            hookId === undefined ||
            gitlabHookEvents.every(event => webhook.nativeEvents?.includes(event) === true)
          )
            return Effect.undefined

          return subscribeWebhook(binding, webhook, hookId).pipe(
            Effect.catch(error =>
              Effect.as(
                Effect.logWarning('repo_binding.webhook_subscribe_failed').pipe(
                  Effect.annotateLogs({ repo_binding_id: binding.id, error: error.message.slice(0, 240) })
                ),
                false
              )
            )
          )
        },
        { concurrency: 4 }
      )

      return {
        subscribed: results.filter(result => result === true).length,
        failed: results.filter(result => result === false).length
      }
    })

    const deleteWebhook = (binding: typeof repoBindings.$inferSelect) =>
      Effect.gen(function* () {
        const webhook = binding.webhookJson

        if (webhook?.hookId === undefined) return

        const [connection] = yield* db
          .select()
          .from(integrations)
          .where(and(eq(integrations.id, webhook.connectionId), ne(integrations.status, 'disconnected')))
          .limit(1)

        if (connection === undefined) return
        const client = yield* forgeClient(connection, binding)

        yield* client.deleteWebhook(webhook.hookId)
      })

    const ensureSettings = (database: SettingsDatabase, workspaceId: string, teamId: string) =>
      Effect.gen(function* () {
        const now = yield* currentDate
        yield* database
          .insert(teamDeliverySettings)
          .values({
            workspaceId,
            teamId,
            standardBranchTemplate: DefaultStandardBranchTemplate,
            epicBranchTemplate: DefaultEpicBranchTemplate,
            isolatedChildBranchTemplate: DefaultIsolatedChildBranchTemplate,
            revision: 1,
            createdAt: now,
            updatedAt: now
          })
          .onConflictDoNothing({ target: teamDeliverySettings.teamId })

        const [settings] = yield* database
          .select()
          .from(teamDeliverySettings)
          .where(and(eq(teamDeliverySettings.teamId, teamId), eq(teamDeliverySettings.workspaceId, workspaceId)))
          .limit(1)

        if (settings === undefined) return yield* new NotFoundError('Team delivery settings not found')

        return settings
      })

    const withRunnerAccess = (workspaceId: string, rows: readonly (typeof repoBindings.$inferSelect)[]) =>
      Effect.map(runnerAccessOf(db, workspaceId, rows), access =>
        rows.map(row => toRepoBinding(row, access.get(row.id)))
      )

    const oneWithRunnerAccess = (row: typeof repoBindings.$inferSelect) =>
      Effect.map(runnerAccessOf(db, row.workspaceId, [row]), access => toRepoBinding(row, access.get(row.id)))

    const listWhere = (workspaceId: string, only: SQL | undefined) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select()
          .from(repoBindings)
          .where(and(eq(repoBindings.workspaceId, workspaceId), only))
          .orderBy(asc(repoBindings.owner), asc(repoBindings.name), asc(repoBindings.id))

        return { items: yield* withRunnerAccess(workspaceId, rows) }
      })

    return RepoBindingService.of({
      subscribeWebhooks,
      list: (workspaceId, teamId) =>
        Effect.flatMap(TeamReader, reader =>
          listWhere(
            workspaceId,
            and(
              readableTeam(repoBindings.teamId, reader),
              teamId === undefined ? undefined : eq(repoBindings.teamId, teamId)
            )
          )
        ),
      listServed: (workspaceId, runnerId) => listWhere(workspaceId, runnerServesRepository(runnerId, repoBindings)),
      listActive: workspaceId =>
        Effect.map(
          Effect.flatMap(TeamReader, reader =>
            db
              .select()
              .from(repoBindings)
              .where(
                and(
                  eq(repoBindings.workspaceId, workspaceId),
                  readableTeam(repoBindings.teamId, reader),
                  eq(repoBindings.status, 'active')
                )
              )
          ),
          rows => rows.map(row => toRepoBinding(row))
        ),
      create: (workspaceId, input, may) =>
        Effect.gen(function* () {
          assertSafeRepoBinding(input)

          if (input.teamId !== undefined) {
            const [team] = yield* db
              .select({ id: teams.id })
              .from(teams)
              .where(and(eq(teams.id, input.teamId), eq(teams.organizationId, workspaceId)))
              .limit(1)

            if (team === undefined) return yield* new NotFoundError('Team not found')
          }

          const pathPrefix =
            input.pathPrefix === undefined ? undefined : normalizeRepoBindingPathPrefix(input.pathPrefix)

          const now = yield* currentDate
          const readable = readableTeam(repoBindings.teamId, yield* TeamReader)

          const sameRepository = and(
            eq(repoBindings.workspaceId, workspaceId),
            eq(repoBindings.provider, input.provider),
            sql`lower(${repoBindings.host}) = lower(${input.host})`,
            // A forge finds a repository by its name in any capitals. A plain git server may hold two.
            ...(input.provider === 'generic_git'
              ? [eq(repoBindings.owner, input.owner), eq(repoBindings.name, input.name)]
              : [
                  sql`lower(${repoBindings.owner}) = lower(${input.owner})`,
                  sql`lower(${repoBindings.name}) = lower(${input.name})`
                ])
          )

          // One that is there keeps its spelling, by which the insert below finds it.
          const [address = { host: input.host, owner: input.owner, name: input.name }] = yield* db
            .select({ host: repoBindings.host, owner: repoBindings.owner, name: repoBindings.name })
            .from(repoBindings)
            .where(and(sameRepository, eq(repoBindings.status, 'active')))
            .limit(1)

          // Adding a repository, again or not, makes Kitman forget the platform it read.
          const fresh = {
            teamId: input.teamId ?? null,
            repositoryUrl: input.repositoryUrl ?? null,
            pathPrefix: pathPrefix ?? null,
            defaultTargetBranch: input.defaultTargetBranch,
            expectedBranch: input.expectedBranch ?? null,
            expectedCommitSha: input.expectedCommitSha ?? null,
            credentialRefsJson: credentialRefs(input),
            status: 'active',
            projectPlatform: null,
            updatedAt: now
          }

          const changes = {
            ...(input.repositoryUrl === undefined ? undefined : { repositoryUrl: input.repositoryUrl }),
            ...(pathPrefix === undefined ? undefined : { pathPrefix }),
            defaultTargetBranch: input.defaultTargetBranch,
            ...(input.expectedBranch === undefined ? undefined : { expectedBranch: input.expectedBranch }),
            ...(input.expectedCommitSha === undefined ? undefined : { expectedCommitSha: input.expectedCommitSha }),
            ...(input.credentialRefs === undefined ? undefined : { credentialRefsJson: credentialRefs(input) })
          }

          // A removed binding holds its Team's history, so only a person who may read it binds it again.
          const [again] = yield* db
            .update(repoBindings)
            .set(fresh)
            .where(
              and(
                ne(repoBindings.status, 'active'),
                inArray(
                  repoBindings.id,
                  db
                    .select({ id: repoBindings.id })
                    .from(repoBindings)
                    .where(and(sameRepository, ne(repoBindings.status, 'active'), readable))
                    .orderBy(desc(repoBindings.updatedAt), desc(repoBindings.id))
                    .limit(1)
                ),
                notExists(
                  db
                    .select({ id: repoBindings.id })
                    .from(repoBindings)
                    .where(and(sameRepository, eq(repoBindings.status, 'active')))
                )
              )
            )
            .returning()

          const [bound] =
            again !== undefined
              ? [again]
              : yield* db
                  .insert(repoBindings)
                  .values({
                    id: createId(),
                    workspaceId,
                    provider: input.provider,
                    ...address,
                    ...fresh,
                    createdAt: now
                  })
                  .onConflictDoUpdate({
                    target: [
                      repoBindings.workspaceId,
                      repoBindings.provider,
                      repoBindings.host,
                      repoBindings.owner,
                      repoBindings.name
                    ],
                    targetWhere: sql`${repoBindings.status} = 'active'`,
                    set: {
                      ...(may.changeSettings ? changes : undefined),
                      projectPlatform: null,
                      updatedAt: now
                    },
                    ...(readable === undefined ? undefined : { setWhere: readable })
                  })
                  .returning()

          // Saying why would tell them of a private Team's repository.
          if (bound === undefined) return yield* new ForbiddenError('You cannot add this repository')

          return yield* oneWithRunnerAccess(bound.webhookJson === null ? yield* createWebhook(bound) : bound)
        }),
      getTeamSettings: (workspaceId, teamId) =>
        db.transaction(tx => ensureSettings(tx, workspaceId, teamId).pipe(Effect.map(settingsValue))),
      updateTeamSettings: (workspaceId, teamId, input, actor) =>
        Effect.gen(function* () {
          validateDeliveryTemplates(input)

          if (input.delivery !== undefined && actor === undefined)
            return yield* Effect.die(new Error('A change to how a Team delivers needs the actor to audit'))

          return yield* db.transaction(tx =>
            Effect.gen(function* () {
              const current = yield* ensureSettings(tx, workspaceId, teamId)
              requireTeamDeliveryRevision(current.revision, input.expectedRevision)

              const currentTemplates = [
                current.standardBranchTemplate,
                current.epicBranchTemplate,
                current.isolatedChildBranchTemplate
              ]

              const templates = [
                input.standardBranchTemplate ?? current.standardBranchTemplate,
                input.epicBranchTemplate ?? current.epicBranchTemplate,
                input.isolatedChildBranchTemplate ?? current.isolatedChildBranchTemplate
              ]

              const templatesChange = templates.some((template, index) => template !== currentTemplates[index])

              if (templatesChange && branchTemplatesCollide(templates))
                return yield* new BadRequestError(
                  'Branch templates must not name a branch inside another, as feature/KIT-1 and feature/KIT-1/KIT-2: git cannot hold both'
                )

              if (input.defaultRepoBindingId !== undefined && input.defaultRepoBindingId !== null) {
                const [binding] = yield* tx
                  .select({ id: repoBindings.id })
                  .from(repoBindings)
                  .where(
                    and(
                      eq(repoBindings.id, input.defaultRepoBindingId),
                      eq(repoBindings.workspaceId, workspaceId),
                      eq(repoBindings.status, 'active')
                    )
                  )
                  .limit(1)

                if (binding === undefined)
                  return yield* new BadRequestError('Default RepoBinding must be active in this Team')
              }

              const [updated] = yield* tx
                .update(teamDeliverySettings)
                .set({
                  ...(input.defaultRepoBindingId === undefined
                    ? undefined
                    : { defaultRepoBindingId: input.defaultRepoBindingId }),
                  ...(input.standardBranchTemplate === undefined
                    ? undefined
                    : { standardBranchTemplate: input.standardBranchTemplate }),
                  ...(input.epicBranchTemplate === undefined
                    ? undefined
                    : { epicBranchTemplate: input.epicBranchTemplate }),
                  ...(input.isolatedChildBranchTemplate === undefined
                    ? undefined
                    : { isolatedChildBranchTemplate: input.isolatedChildBranchTemplate }),
                  ...(input.delivery === undefined ? undefined : { delivery: input.delivery }),
                  ...(input.hoursPerPriorityLevel === undefined
                    ? undefined
                    : { hoursPerPriorityLevel: input.hoursPerPriorityLevel }),
                  ...(input.agentsStateScope === undefined ? undefined : { agentsStateScope: input.agentsStateScope }),
                  revision: sql`${teamDeliverySettings.revision} + 1`,
                  updatedAt: yield* currentDate
                })
                .where(
                  and(
                    eq(teamDeliverySettings.teamId, teamId),
                    eq(teamDeliverySettings.workspaceId, workspaceId),
                    eq(teamDeliverySettings.revision, input.expectedRevision)
                  )
                )
                .returning()

              if (updated === undefined) return yield* new ConflictError('Team delivery settings revision is stale')

              if (actor !== undefined && updated.delivery !== current.delivery)
                yield* recordAuditEvent(tx, {
                  actor,
                  workspaceId,
                  action: 'team_delivery_changed',
                  entityType: 'team',
                  entityId: teamId,
                  metadata: { from: current.delivery, to: updated.delivery }
                })

              return settingsValue(updated)
            })
          )
        }),
      resolve: (scope, overrideRepoBindingId) =>
        resolveRepoBindingRow(db, scope, overrideRepoBindingId).pipe(Effect.flatMap(oneWithRunnerAccess)),
      remove: (workspaceId, repoBindingId) =>
        Effect.gen(function* () {
          const binding = yield* resolveRepoBindingRow(db, { workspaceId, teamId: null }, repoBindingId)
          // ponytail: a webhook the forge will not delete is left behind; its Events then find no binding.
          yield* Effect.ignore(deleteWebhook(binding))

          const now = yield* currentDate

          const [removed] = yield* db.transaction(tx =>
            Effect.tap(
              tx
                .update(repoBindings)
                .set({
                  status: 'disabled',
                  webhookJson: null,
                  encryptedWebhookSecretJson: null,
                  updatedAt: now
                })
                .where(eq(repoBindings.id, binding.id))
                .returning(),
              () => forgetUnusedRepoTokens(tx, binding.id)
            )
          )

          if (!removed) return yield* Effect.die(new Error('RepoBinding removal did not return a row'))

          return toRepoBinding(removed)
        }),
      declineSurfaceOffer: (workspaceId, repoBindingId, decided) =>
        Effect.gen(function* () {
          const binding = yield* resolveRepoBindingRow(db, { workspaceId, teamId: null }, repoBindingId).pipe(
            Effect.catchIf(
              error => error instanceof BadRequestError,
              () => Effect.fail(new NotFoundError('Repository not found'))
            )
          )

          const now = yield* currentDate

          return yield* changeSurfaceOffer(db, binding, decided, {
            action: 'surface_offer_declined',
            surfaceOffer: { declined: true, by: decided.personId, at: now.toISOString() },
            when: isNull(repoBindings.surfaceOfferJson),
            at: now
          }).pipe(Effect.flatMap(oneWithRunnerAccess))
        }),
      reofferSurface: (workspaceId, repoBindingId, decided) =>
        Effect.gen(function* () {
          const binding = yield* resolveRepoBindingRow(db, { workspaceId, teamId: null }, repoBindingId).pipe(
            Effect.catchIf(
              error => error instanceof BadRequestError,
              () => Effect.fail(new NotFoundError('Repository not found'))
            )
          )

          return yield* changeSurfaceOffer(db, binding, decided, {
            action: 'surface_offer_reopened',
            surfaceOffer: null,
            when: isNotNull(repoBindings.surfaceOfferJson),
            at: yield* currentDate
          }).pipe(Effect.flatMap(oneWithRunnerAccess))
        }),
      webhook: repoBindingId =>
        Effect.gen(function* () {
          const [binding] = yield* db
            .select()
            .from(repoBindings)
            .where(and(eq(repoBindings.id, repoBindingId), eq(repoBindings.status, 'active')))
            .limit(1)

          const webhook = binding?.webhookJson
          const encrypted = binding?.encryptedWebhookSecretJson

          if (binding === undefined || webhook?.status !== 'active' || encrypted === null || encrypted === undefined)
            return yield* new NotFoundError('RepoBinding webhook not found')

          const decrypted = yield* encryption.decryptJson({
            version: 1,
            algorithm: 'AES-256-GCM',
            iv: encrypted.iv,
            ciphertext: encrypted.ciphertext
          })

          const secret = isJsonObject(decrypted) ? decrypted.secret : undefined

          if (!isString(secret)) return yield* new NotFoundError('RepoBinding webhook not found')

          return {
            workspaceId: binding.workspaceId,
            provider: binding.provider,
            host: binding.host,
            connectionId: webhook.connectionId,
            secret
          }
        })
    })
  })
)
