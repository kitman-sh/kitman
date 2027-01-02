import { decodeJsonStringOption, encodeJsonStringSync } from '@kitman/core/json'
import * as Option from 'effect/Option'
import { currentDate, toIso, wallClockDate } from '@kitman/core/time'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  buildRoutingPreview,
  choiceLack,
  createId,
  CuratedModelCatalogue,
  defaultCaughtUpDays,
  DefaultKitmanHosting,
  DefaultRunnerHeartbeatStaleAfterSeconds,
  EmbedderOptOutDisclosure,
  ImageUrl,
  type AgentFeedbackBugs,
  type EmbedderDisclosure,
  type EmbedderKindEnumeration,
  type EmbedderOptedOutTeam,
  type EmbedderSourceStatusCount,
  type EmbedderStatusCounts,
  isValidEmbedderUsageDay,
  type KitmanHosting,
  providerAcceptance,
  type RunnerEmbedderRoute,
  type RunnerHarnessHold,
  type RunnerHarnessHoldEntry,
  resolveAgentFeedback,
  type TeamEmbedder,
  type TeamEmbedderSet,
  type Workspace,
  type WorkspaceAgentFeedback,
  type WorkspaceAgentFeedbackSet,
  type WorkspaceEmbedder,
  type WorkspaceEmbedderFailed,
  type WorkspaceEmbedderInstanceStatus,
  type WorkspaceEmbedderRetryInput,
  type WorkspaceEmbedderRetryResult,
  type WorkspaceEmbedderRunner,
  type WorkspaceEmbedderRunnerStatus,
  type WorkspaceEmbedderSelection,
  type WorkspaceEmbedderSet,
  type WorkspaceEmbedderSpace,
  type WorkspaceEmbedderStatus,
  type WorkspaceEmbedderUsage,
  type WorkspaceEmbedderUsageQuery,
  type WorkspaceEmbedderUsageRow,
  type WorkspaceFeedbackPolicy,
  type WorkspaceCreate,
  type WorkspaceDelete,
  type WorkspaceDeleteResult,
  type WorkspaceList,
  type WorkspaceModelRouting,
  type WorkspaceModelRoutingFleetRunner,
  type WorkspaceModelRoutingQuery,
  type WorkspaceUpdate
} from '@kitman/core'
import {
  ApplicationError,
  attachedToWorkspace,
  EmbeddingSourceRegistry,
  type EmbeddingSourceRegistryValue,
  eraseWorkspace,
  KitStore,
  listFailedEmbeddingSources,
  onlineRunnersOf,
  retryFailedEmbeddingSources,
  SimilarKindRegistry,
  type SimilarKindRegistryValue,
  takesWork,
  workspaceModelRouting,
  workspaceNotificationPreferences,
  workspaceReleaseChannel,
  workspaceDecisionLimits
} from '@kitman/application'
import {
  embedderKindEnumerations,
  embedders,
  embeddingSources,
  embeddingUsage,
  members,
  organizations,
  runnerEmbedderReports,
  runnerHarnessHolds,
  runnerReplicas,
  runners,
  runnerTeamGrants,
  runnerWorkspaceAttachments,
  taskTeams,
  teamMembers,
  teams as teamRows,
  workspaceEmbedderSelection,
  workspaceEmbedderSpaces,
  workspaceFeedbackSettings
} from '@kitman/db'
import { enqueueTeamEmbeddingSourcesIn, optOutTeamEmbeddingIn } from '@kitman/db/embeddings'
import { readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { TeamCommands } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { and, asc, desc, eq, gt, gte, inArray, isNull, ne, notInArray, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { BetterAuthService } from '../auth/auth'
import { organizationCall } from '../auth/organization'
import { taskActor, teamReaderOf, type ActorContext } from '../auth/actor-context'
import { BadRequestError, ConflictError, ForbiddenError, HttpError, NotFoundError, toApiError } from '../http-error'
import { AppConfig } from '../infra/config'
import { Db, isUniqueConstraintError, type DbValue } from '../infra/db'
import { recordAuditEvent, type AuditActorAttribution } from './audit.service'
import {
  canManageWorkspace,
  humanUserIdForSelfJoin,
  requireWorkspaceOwnerOrAdminForActor,
  WorkspaceAccessService,
  type WorkspaceAccessServiceValue
} from './workspace-access.service'

interface WorkspaceServiceValue {
  readonly list: (actor: ActorContext) => Effect.Effect<WorkspaceList, Error>
  readonly create: (actor: ActorContext, input: WorkspaceCreate, headers: Headers) => Effect.Effect<Workspace, Error>
  readonly get: (actor: ActorContext, workspaceIdOrSlug: string) => Effect.Effect<Workspace, Error>
  readonly modelRouting?: (
    actor: ActorContext,
    workspaceIdOrSlug: string,
    query?: WorkspaceModelRoutingQuery
  ) => Effect.Effect<WorkspaceModelRouting, Error>
  readonly update: (
    actor: ActorContext,
    workspaceIdOrSlug: string,
    input: WorkspaceUpdate
  ) => Effect.Effect<Workspace, Error>
  readonly setActive: (actor: ActorContext, workspaceId: string, headers: Headers) => Effect.Effect<void, Error>
  readonly agentFeedback: (actor: ActorContext, workspaceId: string) => Effect.Effect<WorkspaceAgentFeedback, Error>
  readonly setAgentFeedback: (
    actor: ActorContext,
    workspaceId: string,
    input: WorkspaceAgentFeedbackSet
  ) => Effect.Effect<WorkspaceAgentFeedback, Error>
  readonly embedder?: (actor: ActorContext, workspaceId: string) => Effect.Effect<WorkspaceEmbedder, Error>
  readonly embedderStatus?: (actor: ActorContext, workspaceId: string) => Effect.Effect<WorkspaceEmbedderStatus, Error>
  readonly embedderUsage?: (
    actor: ActorContext,
    workspaceId: string,
    query?: WorkspaceEmbedderUsageQuery
  ) => Effect.Effect<WorkspaceEmbedderUsage, Error>
  readonly embedderFailed?: (actor: ActorContext, workspaceId: string) => Effect.Effect<WorkspaceEmbedderFailed, Error>
  readonly retryEmbedder?: (
    actor: ActorContext,
    workspaceId: string,
    input: WorkspaceEmbedderRetryInput
  ) => Effect.Effect<WorkspaceEmbedderRetryResult, Error>
  readonly setEmbedder?: (
    actor: ActorContext,
    workspaceId: string,
    input: WorkspaceEmbedderSet
  ) => Effect.Effect<WorkspaceEmbedder, Error>
  readonly teamEmbedder?: (
    actor: ActorContext,
    workspaceId: string,
    teamId: string
  ) => Effect.Effect<TeamEmbedder, Error>
  readonly setTeamEmbedder?: (
    actor: ActorContext,
    workspaceId: string,
    teamId: string,
    input: TeamEmbedderSet
  ) => Effect.Effect<TeamEmbedder, Error>
  readonly delete: (
    actor: ActorContext,
    workspaceIdOrSlug: string,
    input: WorkspaceDelete
  ) => Effect.Effect<WorkspaceDeleteResult, Error>
}

export class WorkspaceService extends Context.Service<WorkspaceService, WorkspaceServiceValue>()('WorkspaceService') {}

type OrganizationRecord = {
  readonly id: string
  readonly name: string
  readonly slug: string
  readonly logo?: string | null | undefined
  readonly createdAt: Date | string
  readonly updatedAt?: Date | string | null
  readonly metadata?: unknown
  readonly caughtUpDays?: number | null | undefined
}

type FullOrganizationRecord = OrganizationRecord & {
  readonly members?: readonly { readonly userId: string; readonly role?: string }[]
}

type OrganizationCreationPayload = {
  readonly name: string
  readonly slug: string
  readonly metadata: { readonly plan: 'free' }
  readonly createdAt: Date
}

type ParsedMetadata = { readonly [field: string]: JsonValue }

/** A Workspace, with `userId`'s membership among `members` when they have one. */
type WorkspaceLookupDeps = {
  readonly findById: (workspaceId: string, userId: string) => Effect.Effect<FullOrganizationRecord | null, Error>
  readonly findBySlug: (slug: string, userId: string) => Effect.Effect<FullOrganizationRecord | null, Error>
}

type SetActiveWorkspaceDeps = {
  readonly validateMembership: (actor: ActorContext, workspaceId: string) => Effect.Effect<void, Error>
  readonly setActiveOrganization: (workspaceId: string, headers: Headers) => Effect.Effect<void, Error>
}

type CreateWorkspaceDeps = {
  readonly isSlugTaken: (slug: string) => Effect.Effect<boolean, Error>
  readonly createOrganization: (input: {
    readonly organization: OrganizationCreationPayload
  }) => Effect.Effect<OrganizationRecord, Error>
  readonly createMember: (input: {
    readonly organizationId: string
    readonly userId: string
    readonly role: 'owner'
  }) => Effect.Effect<void, Error>
  readonly createFirstTeam: (input: {
    readonly workspaceId: string
    readonly name: string
    readonly member: string
  }) => Effect.Effect<unknown, Error>
  readonly installDefaultKit?: (actor: ActorContext, workspaceId: string) => Effect.Effect<void, Error>
}

type UpdateWorkspaceDeps = WorkspaceLookupDeps & {
  readonly updateOrganization: (input: {
    readonly organizationId: string
    readonly name?: string
    readonly slug?: string
    readonly logo?: string | null
    readonly settings?: ParsedMetadata
    readonly caughtUpDays?: number
  }) => Effect.Effect<OrganizationRecord, Error>
}

function toError<ErrorType>(error: ErrorType) {
  return error instanceof Error ? error : new Error(String(error))
}

function parseMetadata<MetadataType>(metadata: MetadataType): ParsedMetadata {
  if (!metadata) return {}

  if (RuntimeType.isString(metadata)) {
    return parsedJsonObject(Option.getOrUndefined(decodeJsonStringOption(metadata))) ?? {}
  }

  return parsedJsonObject(metadata) ?? {}
}

function parsedJsonObject<ValueType>(value: ValueType): ParsedMetadata | undefined {
  return isParsedMetadata(value) ? value : undefined
}

function isParsedMetadata<ValueType>(value: ValueType): value is ValueType & ParsedMetadata {
  return RuntimeType.isObject(value) && value !== null && !Array.isArray(value)
}

function toIsoTimestamp(value: Date | string | null | undefined, fallback: Date | string) {
  const timestamp = value ?? fallback

  return timestamp instanceof Date ? timestamp.toISOString() : toIso(timestamp)
}

const isImageUrl = Schema.is(ImageUrl)

// Better Auth's own organization endpoints store any logo; Workspace reads only an image address.
function organizationToWorkspace(organization: OrganizationRecord): Workspace {
  const metadata = parseMetadata(organization.metadata)
  const plan = metadata.plan === 'solo_pro' || metadata.plan === 'team_starter' ? metadata.plan : 'free'

  return {
    id: organization.id,
    name: organization.name,
    slug: organization.slug,
    ...(organization.logo && isImageUrl(organization.logo) ? { logo: organization.logo } : undefined),
    plan,
    notificationPreferences: workspaceNotificationPreferences(organization.metadata),
    releaseChannel: workspaceReleaseChannel(organization.metadata),
    modelRouting: workspaceModelRouting(organization.metadata),
    decisionLimits: workspaceDecisionLimits(organization.metadata),
    caughtUpDays: organization.caughtUpDays ?? defaultCaughtUpDays,
    createdAt: toIsoTimestamp(organization.createdAt, wallClockDate()),
    updatedAt: toIsoTimestamp(organization.updatedAt, organization.createdAt)
  }
}

export const findWorkspaceForActor = (deps: WorkspaceLookupDeps, actor: ActorContext, workspaceIdOrSlug: string) =>
  Effect.gen(function* () {
    const userId = humanUserIdForSelfJoin(actor)

    const organization =
      (yield* deps.findById(workspaceIdOrSlug, userId)) ?? (yield* deps.findBySlug(workspaceIdOrSlug, userId))

    if (!organization) return yield* new NotFoundError('Workspace not found')

    if (!organization.members?.some(member => member.userId === userId))
      return yield* new ForbiddenError('Workspace membership required')

    return organization
  })

function slugFromName(name: string) {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}

function freeSlugForName(deps: CreateWorkspaceDeps, name: string) {
  return Effect.gen(function* () {
    const derived = slugFromName(name)

    if (derived && !(yield* deps.isSlugTaken(derived))) return derived

    return suffixedSlug(name)
  })
}

const suffixedSlug = (name: string) => `${slugFromName(name) || 'workspace'}-${createId().slice(-8)}`

function isWorkspaceAdminRole(role: string | undefined) {
  return role === 'owner' || role === 'admin'
}

function hasBearerCredential(headers: Headers) {
  return /^Bearer\s+\S+/i.test(headers.get('authorization') ?? '')
}

export function createWorkspaceForActor(
  deps: CreateWorkspaceDeps,
  actor: ActorContext,
  input: WorkspaceCreate,
  _headers: Headers
) {
  return Effect.gen(function* () {
    const userId = humanUserIdForSelfJoin(actor)

    const create = (slug: string) =>
      Effect.flatMap(currentDate, createdAt =>
        deps.createOrganization({ organization: { name: input.name, slug, metadata: { plan: 'free' }, createdAt } })
      )

    const organization =
      input.slug === undefined
        ? yield* Effect.flatMap(freeSlugForName(deps, input.name), slug =>
            create(slug).pipe(
              // Two people of the same name signing up at once both found its slug free; the later one takes a suffix.
              Effect.catch(error =>
                Effect.flatMap(deps.isSlugTaken(slug), taken =>
                  taken ? create(suffixedSlug(input.name)) : Effect.fail(error)
                )
              )
            )
          )
        : yield* create(input.slug)

    yield* deps.createMember({
      organizationId: organization.id,
      userId,
      role: 'owner'
    })

    yield* deps.createFirstTeam({ workspaceId: organization.id, name: organization.name, member: userId })

    if (deps.installDefaultKit !== undefined) yield* deps.installDefaultKit(actor, organization.id)

    return organizationToWorkspace(organization)
  })
}

export function setActiveWorkspaceForActor(
  deps: SetActiveWorkspaceDeps,
  actor: ActorContext,
  workspaceId: string,
  headers: Headers
) {
  return Effect.gen(function* () {
    yield* deps.validateMembership(actor, workspaceId)

    if (hasBearerCredential(headers)) return
    yield* deps.setActiveOrganization(workspaceId, headers)
  })
}

export function updateWorkspaceForActor(
  deps: UpdateWorkspaceDeps,
  actor: ActorContext,
  workspaceIdOrSlug: string,
  input: WorkspaceUpdate
) {
  return Effect.gen(function* () {
    const userId = humanUserIdForSelfJoin(actor)

    const organization = yield* findWorkspaceForActor(deps, actor, workspaceIdOrSlug)

    const member = organization.members?.find(candidate => candidate.userId === userId)

    if (!isWorkspaceAdminRole(member?.role)) return yield* new ForbiddenError('Workspace owner or admin role required')

    const name = input.name?.trim()
    const slug = input.slug?.trim() ?? (name ? slugFromName(name) : undefined)

    const settings = {
      ...(input.notificationPreferences === undefined
        ? undefined
        : { notificationPreferences: input.notificationPreferences }),
      ...(input.releaseChannel === undefined ? undefined : { releaseChannel: input.releaseChannel }),
      ...(input.modelRouting === undefined ? undefined : { modelRouting: input.modelRouting }),
      ...(input.decisionLimits === undefined ? undefined : { decisionLimits: input.decisionLimits })
    }

    if (
      !name &&
      !slug &&
      input.logo === undefined &&
      input.caughtUpDays === undefined &&
      Object.keys(settings).length === 0
    )
      return yield* new BadRequestError(
        'Workspace update requires details, a logo, notification preferences, a release channel, a model routing policy, decision limits or caught-up days'
      )

    if (slug !== undefined && slug.length === 0) return yield* new BadRequestError('Workspace slug cannot be empty')

    const updated = yield* deps.updateOrganization({
      organizationId: organization.id,
      ...(name ? { name } : undefined),
      ...(slug ? { slug } : undefined),
      ...(input.logo === undefined ? undefined : { logo: input.logo }),
      ...(input.caughtUpDays === undefined ? undefined : { caughtUpDays: input.caughtUpDays }),
      ...(Object.keys(settings).length === 0 ? undefined : { settings })
    })

    return organizationToWorkspace(updated)
  })
}

type ModelRoutingDeps = WorkspaceLookupDeps & {
  readonly fleet: (workspaceId: string) => Effect.Effect<readonly WorkspaceModelRoutingFleetRunner[], Error>
}

export const effectiveFleetHolds = (
  runners: readonly WorkspaceModelRoutingFleetRunner[]
): readonly RunnerHarnessHold[] => {
  const seen = new Set<string>()
  const fleetHolds: RunnerHarnessHold[] = []

  for (const runner of runners) {
    for (const hold of runner.holds) {
      const key = `${hold.harness}\0${hold.model}\0${hold.wayIn ?? ''}`

      if (seen.has(key)) continue
      seen.add(key)

      const capable = runners.filter(candidate => choiceLack(candidate, hold) === undefined)

      if (
        capable.length > 0 &&
        capable.every(candidate =>
          candidate.holds.some(
            candidateHold =>
              candidateHold.harness === hold.harness &&
              (candidateHold.model === hold.model || candidateHold.model === '') &&
              (candidateHold.wayIn === undefined || candidateHold.wayIn === hold.wayIn)
          )
        )
      ) {
        fleetHolds.push({
          harness: hold.harness,
          model: hold.model,
          ...(hold.wayIn === undefined ? undefined : { wayIn: hold.wayIn }),
          reason: hold.reason
        })
      }
    }
  }

  return fleetHolds
}

/** Resolves a Workspace's model routing policy, curated catalogue, live fleet supply, and routing preview matrix. */
export function modelRoutingForActor(
  deps: ModelRoutingDeps,
  actor: ActorContext,
  workspaceIdOrSlug: string,
  query?: WorkspaceModelRoutingQuery
): Effect.Effect<WorkspaceModelRouting, Error> {
  return Effect.gen(function* () {
    const organization = yield* findWorkspaceForActor(deps, actor, workspaceIdOrSlug)
    const policy = workspaceModelRouting(organization.metadata)
    const fleetRunners = yield* deps.fleet(organization.id)
    const fleetHarnesses = [...new Set(fleetRunners.flatMap(runner => runner.harnesses))].toSorted()
    const fleetHolds = effectiveFleetHolds(fleetRunners)

    const preview = buildRoutingPreview({
      policy,
      fleetRunners,
      fleetHolds,
      ...(query?.domain === undefined ? undefined : { domain: query.domain })
    })

    return {
      policy,
      providerAcceptance: providerAcceptance(policy),
      catalogue: [...CuratedModelCatalogue],
      fleet: {
        onlineRunnerCount: fleetRunners.length,
        harnesses: fleetHarnesses,
        runners: [...fleetRunners]
      },
      preview
    }
  })
}

type AgentFeedbackDeps = Pick<WorkspaceAccessServiceValue, 'requireWorkspaceMember'> & {
  readonly hosting: KitmanHosting
  readonly stored: (workspaceId: string) => Effect.Effect<AgentFeedbackBugs | undefined, Error>
  readonly store: (workspaceId: string, agentFeedbackBugs: AgentFeedbackBugs) => Effect.Effect<void, Error>
}

const feedbackPolicy = (hosting: KitmanHosting, stored: AgentFeedbackBugs | undefined): WorkspaceFeedbackPolicy => ({
  hosting,
  ...(stored === undefined ? undefined : { agentFeedbackBugs: stored })
})

export function agentFeedbackForActor(deps: AgentFeedbackDeps, actor: ActorContext, workspaceId: string) {
  return Effect.gen(function* () {
    yield* deps.requireWorkspaceMember(actor, workspaceId)

    return resolveAgentFeedback(feedbackPolicy(deps.hosting, yield* deps.stored(workspaceId)))
  })
}

export function setAgentFeedbackForActor(
  deps: AgentFeedbackDeps,
  actor: ActorContext,
  workspaceId: string,
  input: WorkspaceAgentFeedbackSet
) {
  return Effect.gen(function* () {
    if (actor.actorType !== 'human')
      return yield* new ForbiddenError('Only a person decides whether agents send Kitman Feedback bugs')

    yield* requireWorkspaceOwnerOrAdminForActor(deps, actor, workspaceId)
    yield* deps.store(workspaceId, input.agentFeedbackBugs)

    return resolveAgentFeedback({ hosting: deps.hosting, agentFeedbackBugs: input.agentFeedbackBugs })
  })
}

const embedderHeartbeatLive = (lastHeartbeatAt: Date | null, now: Date) =>
  lastHeartbeatAt !== null &&
  now.getTime() - lastHeartbeatAt.getTime() <= DefaultRunnerHeartbeatStaleAfterSeconds * 1000

const embedderRouteKey = (route: RunnerEmbedderRoute) => `${route.kind}:${route.host}`

const sortEmbedderRoutes = (routes: Iterable<RunnerEmbedderRoute>): RunnerEmbedderRoute[] => {
  const unique = new Map<string, RunnerEmbedderRoute>()

  for (const route of routes) unique.set(embedderRouteKey(route), route)

  return [...unique.values()].sort((left, right) => embedderRouteKey(left).localeCompare(embedderRouteKey(right)))
}

const embedderAuditActor = (actor: ActorContext): AuditActorAttribution => ({
  actorType: actor.actorType,
  actorId: actor.actorId,
  ...(actor.actorType === 'delegated_agent' ? { delegatedByUserId: actor.delegatedByUserId } : undefined)
})

const runnerStatusOf = (onlineRunnerCount: number): WorkspaceEmbedderRunnerStatus =>
  onlineRunnerCount > 0 ? 'online' : 'no_runner_online'

type WorkspaceEmbedderReader = Pick<DbValue, 'select' | 'selectDistinct'>

export interface ReadWorkspaceEmbedderOptions {
  readonly sourceKinds?: readonly string[] | undefined
  readonly reader?: TeamReaderValue | undefined
}

const sortedKindsOf = (sourceKinds: readonly string[] | undefined): readonly string[] =>
  [...(sourceKinds ?? [])].sort((left, right) => left.localeCompare(right))

const buildDisclosure = (input: {
  readonly sourceKinds: readonly string[]
  readonly searchQueriesSent: boolean
  readonly runners: readonly WorkspaceEmbedderRunner[]
}): EmbedderDisclosure => ({
  sourceKinds: sortedKindsOf(input.sourceKinds),
  searchQueriesSent: input.searchQueriesSent,
  runners: [...input.runners],
  optOutNote: EmbedderOptOutDisclosure
})

export const readWorkspaceEmbedderIn = (
  db: WorkspaceEmbedderReader,
  workspaceId: string,
  now: Date,
  options?: ReadWorkspaceEmbedderOptions
) =>
  Effect.gen(function* () {
    const catalogueRows = yield* db
      .select()
      .from(workspaceEmbedderSpaces)
      .where(eq(workspaceEmbedderSpaces.workspaceId, workspaceId))
      .orderBy(
        asc(workspaceEmbedderSpaces.model),
        asc(workspaceEmbedderSpaces.revision),
        asc(workspaceEmbedderSpaces.dimensions)
      )

    const attachedRows = yield* db
      .select({ runnerId: runnerWorkspaceAttachments.runnerId })
      .from(runnerWorkspaceAttachments)
      .innerJoin(runners, eq(runnerWorkspaceAttachments.runnerId, runners.id))
      .innerJoin(
        members,
        and(eq(members.organizationId, runnerWorkspaceAttachments.workspaceId), eq(members.userId, runners.ownerUserId))
      )
      .where(and(eq(runnerWorkspaceAttachments.workspaceId, workspaceId), eq(runners.scopeKind, 'personal')))

    const attachedRunnerIds = attachedRows.map(row => row.runnerId)

    const runnerFilter =
      attachedRunnerIds.length === 0
        ? eq(runners.workspaceId, workspaceId)
        : or(eq(runners.workspaceId, workspaceId), inArray(runners.id, attachedRunnerIds))

    const spaceKeys = catalogueRows.map(row => row.spaceKey)

    const reportRows =
      spaceKeys.length === 0
        ? []
        : yield* db
            .select({
              spaceKey: runnerEmbedderReports.spaceKey,
              routeKind: runnerEmbedderReports.routeKind,
              routeHost: runnerEmbedderReports.routeHost,
              status: runnerEmbedderReports.status,
              lastHeartbeatAt: runnerReplicas.lastHeartbeatAt,
              runnerId: runners.id,
              runnerName: runners.name
            })
            .from(runnerEmbedderReports)
            .innerJoin(runnerReplicas, eq(runnerEmbedderReports.replicaId, runnerReplicas.id))
            .innerJoin(runners, eq(runnerReplicas.runnerId, runners.id))
            .where(
              and(
                runnerFilter,
                eq(runners.status, 'active'),
                notInArray(runnerReplicas.status, ['stopped', 'disabled']),
                inArray(runnerEmbedderReports.spaceKey, spaceKeys)
              )
            )

    const runnersBySpace = new Map<
      string,
      Map<
        string,
        { readonly runnerId: string; readonly runnerName: string; online: boolean; routes: RunnerEmbedderRoute[] }
      >
    >()

    for (const row of reportRows) {
      let byRunner = runnersBySpace.get(row.spaceKey)

      if (byRunner === undefined) {
        byRunner = new Map()
        runnersBySpace.set(row.spaceKey, byRunner)
      }

      const live = row.status === 'available' && embedderHeartbeatLive(row.lastHeartbeatAt, now)
      const route: RunnerEmbedderRoute = { kind: row.routeKind, host: row.routeHost }
      const existing = byRunner.get(row.runnerId)

      if (existing === undefined) {
        byRunner.set(row.runnerId, {
          runnerId: row.runnerId,
          runnerName: row.runnerName,
          online: live,
          routes: [route]
        })
      } else {
        existing.online = existing.online || live
        existing.routes.push(route)
      }
    }

    const spaces: WorkspaceEmbedderSpace[] = catalogueRows.map(row => {
      const spaceRunners: WorkspaceEmbedderRunner[] = [...(runnersBySpace.get(row.spaceKey)?.values() ?? [])]
        .map(runner => ({
          runnerId: runner.runnerId,
          runnerName: runner.runnerName,
          online: runner.online,
          routes: sortEmbedderRoutes(runner.routes)
        }))
        .sort(
          (left, right) =>
            left.runnerName.localeCompare(right.runnerName) || left.runnerId.localeCompare(right.runnerId)
        )

      const onlineRunnerCount = spaceRunners.filter(runner => runner.online).length

      return {
        spaceKey: row.spaceKey,
        model: row.model,
        revision: row.revision,
        dimensions: row.dimensions,
        firstSeenAt: row.firstSeenAt.toISOString(),
        lastSeenAt: row.lastSeenAt.toISOString(),
        runnerCount: spaceRunners.length,
        onlineRunnerCount,
        runnerStatus: runnerStatusOf(onlineRunnerCount),
        routes: sortEmbedderRoutes(spaceRunners.flatMap(runner => runner.routes)),
        runners: spaceRunners
      }
    })

    const selectionRows = yield* db
      .select({
        embedderId: workspaceEmbedderSelection.embedderId,
        savedBy: workspaceEmbedderSelection.savedBy,
        savedAt: workspaceEmbedderSelection.savedAt,
        spaceKey: embedders.spaceKey,
        model: embedders.model,
        revision: embedders.revision,
        dimensions: embedders.dimensions,
        state: embedders.state
      })
      .from(workspaceEmbedderSelection)
      .leftJoin(embedders, eq(workspaceEmbedderSelection.embedderId, embedders.id))
      .where(eq(workspaceEmbedderSelection.workspaceId, workspaceId))
      .limit(1)

    const selection = selectionRows[0]
    const reader = options?.reader
    const sourceKinds = options?.sourceKinds ?? []

    const optedOutRows =
      reader === undefined
        ? []
        : yield* db
            .select({ id: teamRows.id, name: teamRows.name, key: taskTeams.key })
            .from(teamRows)
            .leftJoin(taskTeams, eq(taskTeams.teamId, teamRows.id))
            .where(
              and(
                eq(teamRows.organizationId, workspaceId),
                eq(teamRows.visibility, 'private'),
                eq(teamRows.embeddingOptedOut, true),
                readableTeam(teamRows.id, reader)
              )
            )
            .orderBy(asc(teamRows.name), asc(teamRows.id))

    const optedOutPrivateTeams: EmbedderOptedOutTeam[] = optedOutRows.map(row => ({
      teamId: row.id,
      teamName: row.name,
      ...(row.key === null ? undefined : { teamKey: row.key })
    }))

    if (
      selection === undefined ||
      selection.embedderId === null ||
      selection.spaceKey === null ||
      selection.model === null ||
      selection.revision === null ||
      selection.dimensions === null ||
      selection.state === null
    )
      return {
        selected: null,
        spaces,
        disclosure: buildDisclosure({ sourceKinds, searchQueriesSent: false, runners: [] }),
        optedOutPrivateTeams
      } satisfies WorkspaceEmbedder

    const selectedSpace = spaces.find(space => space.spaceKey === selection.spaceKey)
    const onlineRunnerCount = selectedSpace?.onlineRunnerCount ?? 0

    return {
      selected: {
        embedderId: selection.embedderId,
        spaceKey: selection.spaceKey,
        model: selection.model,
        revision: selection.revision,
        dimensions: selection.dimensions,
        state: selection.state,
        onlineRunnerCount,
        runnerStatus: runnerStatusOf(onlineRunnerCount),
        savedBy: selection.savedBy,
        savedAt: selection.savedAt.toISOString()
      },
      spaces,
      disclosure: buildDisclosure({
        sourceKinds,
        searchQueriesSent: true,
        runners: selectedSpace?.runners ?? []
      }),
      optedOutPrivateTeams
    } satisfies WorkspaceEmbedder
  }).pipe(Effect.mapError(toError))

export const readTeamEmbedderIn = (
  db: WorkspaceEmbedderReader,
  workspaceId: string,
  teamId: string,
  now: Date,
  options: { readonly sourceKinds: readonly string[]; readonly reader: TeamReaderValue; readonly humanUserId?: string }
) =>
  Effect.gen(function* () {
    const [team] = yield* db
      .select({
        id: teamRows.id,
        visibility: teamRows.visibility,
        embeddingOptedOut: teamRows.embeddingOptedOut
      })
      .from(teamRows)
      .where(
        and(
          eq(teamRows.id, teamId),
          eq(teamRows.organizationId, workspaceId),
          readableTeam(teamRows.id, options.reader)
        )
      )
      .limit(1)

    if (team === undefined) return yield* new NotFoundError('Team not found')

    const teamMemberRows =
      team.visibility !== 'private'
        ? []
        : yield* db.select({ userId: teamMembers.userId }).from(teamMembers).where(eq(teamMembers.teamId, teamId))

    const teamMemberIds = new Set(teamMemberRows.map(row => row.userId))

    const canChangeOptOut =
      team.visibility === 'private' && options.humanUserId !== undefined && teamMemberIds.has(options.humanUserId)

    const selectionRows = yield* db
      .select({
        embedderId: workspaceEmbedderSelection.embedderId,
        savedBy: workspaceEmbedderSelection.savedBy,
        savedAt: workspaceEmbedderSelection.savedAt,
        spaceKey: embedders.spaceKey,
        model: embedders.model,
        revision: embedders.revision,
        dimensions: embedders.dimensions,
        state: embedders.state
      })
      .from(workspaceEmbedderSelection)
      .leftJoin(embedders, eq(workspaceEmbedderSelection.embedderId, embedders.id))
      .where(eq(workspaceEmbedderSelection.workspaceId, workspaceId))
      .limit(1)

    const selection = selectionRows[0]
    const optedOut = team.visibility === 'private' && team.embeddingOptedOut

    if (
      selection === undefined ||
      selection.embedderId === null ||
      selection.spaceKey === null ||
      selection.model === null ||
      selection.revision === null ||
      selection.dimensions === null ||
      selection.state === null
    ) {
      return {
        teamId: team.id,
        visibility: team.visibility,
        optedOut,
        canChangeOptOut,
        selected: null,
        disclosure: buildDisclosure({ sourceKinds: options.sourceKinds, searchQueriesSent: false, runners: [] })
      } satisfies TeamEmbedder
    }

    const attachedRows = yield* db
      .select({ runnerId: runnerWorkspaceAttachments.runnerId })
      .from(runnerWorkspaceAttachments)
      .innerJoin(runners, eq(runnerWorkspaceAttachments.runnerId, runners.id))
      .innerJoin(
        members,
        and(eq(members.organizationId, runnerWorkspaceAttachments.workspaceId), eq(members.userId, runners.ownerUserId))
      )
      .where(and(eq(runnerWorkspaceAttachments.workspaceId, workspaceId), eq(runners.scopeKind, 'personal')))

    const attachedRunnerIds = attachedRows.map(row => row.runnerId)

    const runnerFilter =
      attachedRunnerIds.length === 0
        ? eq(runners.workspaceId, workspaceId)
        : or(eq(runners.workspaceId, workspaceId), inArray(runners.id, attachedRunnerIds))

    const reportRows = yield* db
      .select({
        routeKind: runnerEmbedderReports.routeKind,
        routeHost: runnerEmbedderReports.routeHost,
        status: runnerEmbedderReports.status,
        lastHeartbeatAt: runnerReplicas.lastHeartbeatAt,
        runnerId: runners.id,
        runnerName: runners.name,
        runnerWorkspaceId: runners.workspaceId,
        scopeKind: runners.scopeKind,
        scopeTeamId: runners.scopeTeamId,
        teamAccessMode: runners.teamAccessMode,
        ownerUserId: runners.ownerUserId,
        role: runners.role
      })
      .from(runnerEmbedderReports)
      .innerJoin(runnerReplicas, eq(runnerEmbedderReports.replicaId, runnerReplicas.id))
      .innerJoin(runners, eq(runnerReplicas.runnerId, runners.id))
      .where(
        and(
          runnerFilter,
          eq(runners.status, 'active'),
          notInArray(runnerReplicas.status, ['stopped', 'disabled']),
          eq(runnerEmbedderReports.spaceKey, selection.spaceKey)
        )
      )

    const candidateRunnerIds = [...new Set(reportRows.map(row => row.runnerId))]

    const grantedRows =
      candidateRunnerIds.length === 0
        ? []
        : yield* db
            .select({ runnerId: runnerTeamGrants.runnerId })
            .from(runnerTeamGrants)
            .where(
              and(
                eq(runnerTeamGrants.workspaceId, workspaceId),
                eq(runnerTeamGrants.teamId, teamId),
                inArray(runnerTeamGrants.runnerId, candidateRunnerIds)
              )
            )

    const grantedRunnerIds = new Set(grantedRows.map(row => row.runnerId))

    const byRunner = new Map<
      string,
      { readonly runnerId: string; readonly runnerName: string; online: boolean; routes: RunnerEmbedderRoute[] }
    >()

    for (const row of reportRows) {
      // Mirrors embeddingTeamReachWhere / takesAnyWork: Runners with a role never claim embedding Work Units.
      if (row.role !== null) continue

      const inHomeWorkspace = row.runnerWorkspaceId === workspaceId

      const servesTeam = inHomeWorkspace
        ? (row.scopeKind === 'team' && row.scopeTeamId === teamId) ||
          row.teamAccessMode === 'all' ||
          (row.teamAccessMode === 'selected' && grantedRunnerIds.has(row.runnerId))
        : row.scopeKind === 'personal' && row.teamAccessMode === 'all'

      if (!servesTeam) continue

      // Personal Runners serve a Private Team only when their owner is a member of that Team (ADR-0076).
      if (
        row.scopeKind === 'personal' &&
        team.visibility === 'private' &&
        (row.ownerUserId === null || !teamMemberIds.has(row.ownerUserId))
      ) {
        continue
      }

      const live = row.status === 'available' && embedderHeartbeatLive(row.lastHeartbeatAt, now)
      const route: RunnerEmbedderRoute = { kind: row.routeKind, host: row.routeHost }
      const existing = byRunner.get(row.runnerId)

      if (existing === undefined) {
        byRunner.set(row.runnerId, {
          runnerId: row.runnerId,
          runnerName: row.runnerName,
          online: live,
          routes: [route]
        })
      } else {
        existing.online = existing.online || live
        existing.routes.push(route)
      }
    }

    const eligibleRunners: WorkspaceEmbedderRunner[] = [...byRunner.values()]
      .map(runner => ({
        runnerId: runner.runnerId,
        runnerName: runner.runnerName,
        online: runner.online,
        routes: sortEmbedderRoutes(runner.routes)
      }))
      .sort(
        (left, right) => left.runnerName.localeCompare(right.runnerName) || left.runnerId.localeCompare(right.runnerId)
      )

    const onlineRunnerCount = eligibleRunners.filter(runner => runner.online).length

    const selected: WorkspaceEmbedderSelection = {
      embedderId: selection.embedderId,
      spaceKey: selection.spaceKey,
      model: selection.model,
      revision: selection.revision,
      dimensions: selection.dimensions,
      state: selection.state,
      onlineRunnerCount,
      runnerStatus: runnerStatusOf(onlineRunnerCount),
      savedBy: selection.savedBy,
      savedAt: selection.savedAt.toISOString()
    }

    return {
      teamId: team.id,
      visibility: team.visibility,
      optedOut,
      canChangeOptOut,
      selected,
      disclosure: buildDisclosure({
        sourceKinds: options.sourceKinds,
        searchQueriesSent: !optedOut,
        runners: eligibleRunners
      })
    } satisfies TeamEmbedder
  }).pipe(Effect.mapError(toApiError))

type WorkspaceEmbedderDeps = Pick<WorkspaceAccessServiceValue, 'requireWorkspaceMember'> & {
  readonly db: DbValue
  readonly sourceKinds: readonly string[]
}

export function embedderForActor(deps: WorkspaceEmbedderDeps, actor: ActorContext, workspaceId: string) {
  return Effect.gen(function* () {
    yield* deps.requireWorkspaceMember(actor, workspaceId)
    const now = yield* currentDate

    return yield* readWorkspaceEmbedderIn(deps.db, workspaceId, now, {
      sourceKinds: deps.sourceKinds,
      reader: teamReaderOf(actor)
    })
  })
}

const emptyStatusCounts = () => ({
  pending: 0,
  active: 0,
  stale: 0,
  failed: 0,
  total: 0
})

/**
 * Reads authorized embedding status counts, per-kind enumeration progress, and online Runner replica availability
 * for a Workspace's `active` and any `backfilling` Embedder.
 * Private Teams that `reader` cannot read contribute zero to every count (including for non-member admins/owners).
 */
export const readWorkspaceEmbedderStatusIn = (
  db: WorkspaceEmbedderReader,
  workspaceId: string,
  now: Date,
  options: { readonly reader: TeamReaderValue }
) =>
  Effect.gen(function* () {
    const liveEmbedders = yield* db
      .select({
        id: embedders.id,
        spaceKey: embedders.spaceKey,
        model: embedders.model,
        revision: embedders.revision,
        dimensions: embedders.dimensions,
        state: embedders.state
      })
      .from(embedders)
      .where(and(eq(embedders.workspaceId, workspaceId), inArray(embedders.state, ['active', 'backfilling'])))
      .orderBy(asc(embedders.createdAt), asc(embedders.id))

    if (liveEmbedders.length === 0) {
      return {
        active: null,
        backfilling: null,
        onlineRunnerCount: 0,
        runnerOnline: false,
        runnerStatus: 'no_runner_online'
      } satisfies WorkspaceEmbedderStatus
    }

    const embedderIds = liveEmbedders.map(row => row.id)
    const spaceKeys = [...new Set(liveEmbedders.map(row => row.spaceKey))]

    const [countRows, enumRows, onlineRows] = yield* Effect.all([
      db
        .select({
          embedderId: embeddingSources.embedderId,
          sourceType: embeddingSources.sourceType,
          status: embeddingSources.status,
          count: sql<string>`count(*)::text`
        })
        .from(embeddingSources)
        .where(
          and(
            eq(embeddingSources.workspaceId, workspaceId),
            inArray(embeddingSources.embedderId, embedderIds),
            readableTeam(embeddingSources.ownerTeamId, options.reader)
          )
        )
        .groupBy(embeddingSources.embedderId, embeddingSources.sourceType, embeddingSources.status)
        .orderBy(asc(embeddingSources.embedderId), asc(embeddingSources.sourceType), asc(embeddingSources.status)),
      db
        .select({
          embedderId: embedderKindEnumerations.embedderId,
          kind: embedderKindEnumerations.kind,
          cursor: embedderKindEnumerations.cursor,
          completedAt: embedderKindEnumerations.completedAt
        })
        .from(embedderKindEnumerations)
        .where(inArray(embedderKindEnumerations.embedderId, embedderIds))
        .orderBy(asc(embedderKindEnumerations.embedderId), asc(embedderKindEnumerations.kind)),
      db
        .selectDistinct({
          spaceKey: runnerEmbedderReports.spaceKey,
          runnerId: runners.id
        })
        .from(runnerEmbedderReports)
        .innerJoin(runnerReplicas, eq(runnerEmbedderReports.replicaId, runnerReplicas.id))
        .innerJoin(runners, eq(runnerReplicas.runnerId, runners.id))
        .where(
          and(
            or(eq(runners.workspaceId, workspaceId), attachedToWorkspace(db, workspaceId)),
            isNull(runners.role),
            takesWork(now),
            eq(runnerEmbedderReports.status, 'available'),
            inArray(runnerEmbedderReports.spaceKey, spaceKeys)
          )
        )
    ])

    const countsByEmbedder = new Map<
      string,
      {
        totals: ReturnType<typeof emptyStatusCounts>
        byKind: Map<string, ReturnType<typeof emptyStatusCounts>>
      }
    >()

    for (const row of countRows) {
      let bucket = countsByEmbedder.get(row.embedderId)

      if (bucket === undefined) {
        bucket = { totals: emptyStatusCounts(), byKind: new Map() }
        countsByEmbedder.set(row.embedderId, bucket)
      }

      let kindCounts = bucket.byKind.get(row.sourceType)

      if (kindCounts === undefined) {
        kindCounts = emptyStatusCounts()
        bucket.byKind.set(row.sourceType, kindCounts)
      }

      const value = Number(row.count)
      bucket.totals[row.status] += value
      bucket.totals.total += value
      kindCounts[row.status] += value
      kindCounts.total += value
    }

    const enumsByEmbedder = new Map<string, EmbedderKindEnumeration[]>()

    for (const row of enumRows) {
      let list = enumsByEmbedder.get(row.embedderId)

      if (list === undefined) {
        list = []
        enumsByEmbedder.set(row.embedderId, list)
      }

      const completed = row.completedAt !== null

      list.push({
        kind: row.kind,
        status: completed ? 'completed' : row.cursor === null ? 'pending' : 'in_progress',
        completed,
        completedAt: row.completedAt === null ? null : row.completedAt.toISOString()
      })
    }

    const onlineRunnersBySpace = new Map<string, Set<string>>()
    const allOnlineRunners = new Set<string>()

    for (const row of onlineRows) {
      let runnersForSpace = onlineRunnersBySpace.get(row.spaceKey)

      if (runnersForSpace === undefined) {
        runnersForSpace = new Set()
        onlineRunnersBySpace.set(row.spaceKey, runnersForSpace)
      }

      runnersForSpace.add(row.runnerId)
      allOnlineRunners.add(row.runnerId)
    }

    const toInstance = (row: (typeof liveEmbedders)[number]): WorkspaceEmbedderInstanceStatus | null => {
      if (row.state !== 'active' && row.state !== 'backfilling') return null

      const bucket = countsByEmbedder.get(row.id)
      const totals: EmbedderStatusCounts = bucket?.totals ?? emptyStatusCounts()

      const byKind: EmbedderSourceStatusCount[] = [...(bucket?.byKind.entries() ?? [])]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([sourceType, counts]) => ({ sourceType, ...counts }))

      const onlineRunnerCount = onlineRunnersBySpace.get(row.spaceKey)?.size ?? 0

      return {
        embedderId: row.id,
        spaceKey: row.spaceKey,
        model: row.model,
        revision: row.revision,
        dimensions: row.dimensions,
        state: row.state,
        onlineRunnerCount,
        runnerOnline: onlineRunnerCount > 0,
        runnerStatus: runnerStatusOf(onlineRunnerCount),
        counts: totals,
        byKind,
        enumerations: enumsByEmbedder.get(row.id) ?? []
      }
    }

    const activeRow = liveEmbedders.find(row => row.state === 'active')
    const backfillingRow = liveEmbedders.find(row => row.state === 'backfilling')
    const onlineRunnerCount = allOnlineRunners.size

    return {
      active: activeRow === undefined ? null : toInstance(activeRow),
      backfilling: backfillingRow === undefined ? null : toInstance(backfillingRow),
      onlineRunnerCount,
      runnerOnline: onlineRunnerCount > 0,
      runnerStatus: runnerStatusOf(onlineRunnerCount)
    } satisfies WorkspaceEmbedderStatus
  }).pipe(Effect.mapError(toError))

/** Reads daily aggregated Workspace embedding usage per day and purpose, with cost always `'unknown'`. */
export const readWorkspaceEmbedderUsageIn = (
  db: WorkspaceEmbedderReader,
  workspaceId: string,
  query?: WorkspaceEmbedderUsageQuery
) =>
  Effect.gen(function* () {
    const since = query?.since

    if (since !== undefined && !isValidEmbedderUsageDay(since)) {
      return yield* new BadRequestError(`Expected since as a valid YYYY-MM-DD calendar date, not ${since}`)
    }

    const aggregated = yield* db
      .select({
        day: embeddingUsage.day,
        purpose: embeddingUsage.purpose,
        requests: sql<string>`coalesce(sum(${embeddingUsage.requests}), 0)::text`,
        inputTokens: sql<string>`coalesce(sum(${embeddingUsage.inputTokens}), 0)::text`,
        unreportedRequests: sql<string>`coalesce(sum(${embeddingUsage.unreportedRequests}), 0)::text`
      })
      .from(embeddingUsage)
      .where(
        and(
          eq(embeddingUsage.workspaceId, workspaceId),
          since === undefined ? undefined : gte(embeddingUsage.day, since)
        )
      )
      .groupBy(embeddingUsage.day, embeddingUsage.purpose)
      .orderBy(desc(embeddingUsage.day), asc(embeddingUsage.purpose))

    let totalRequests = 0
    let totalInputTokens = 0
    let totalUnreportedRequests = 0

    const rows: WorkspaceEmbedderUsageRow[] = aggregated.map(row => {
      const requests = Number(row.requests)
      const inputTokens = Number(row.inputTokens)
      const unreportedRequests = Number(row.unreportedRequests)

      totalRequests += requests
      totalInputTokens += inputTokens
      totalUnreportedRequests += unreportedRequests

      return {
        day: row.day,
        purpose: row.purpose,
        requests,
        inputTokens,
        unreportedRequests,
        cost: 'unknown' as const
      }
    })

    return {
      since: since ?? null,
      rows,
      totals: {
        requests: totalRequests,
        inputTokens: totalInputTokens,
        unreportedRequests: totalUnreportedRequests,
        cost: 'unknown' as const
      }
    } satisfies WorkspaceEmbedderUsage
  }).pipe(Effect.mapError(toApiError))

type WorkspaceEmbedderReadDeps = Pick<WorkspaceAccessServiceValue, 'requireWorkspaceMember'> & {
  readonly db: DbValue
}

export function embedderStatusForActor(deps: WorkspaceEmbedderReadDeps, actor: ActorContext, workspaceId: string) {
  return Effect.gen(function* () {
    yield* deps.requireWorkspaceMember(actor, workspaceId)
    const now = yield* currentDate

    return yield* readWorkspaceEmbedderStatusIn(deps.db, workspaceId, now, {
      reader: teamReaderOf(actor)
    })
  })
}

export function embedderUsageForActor(
  deps: WorkspaceEmbedderReadDeps,
  actor: ActorContext,
  workspaceId: string,
  query?: WorkspaceEmbedderUsageQuery
) {
  return Effect.gen(function* () {
    yield* deps.requireWorkspaceMember(actor, workspaceId)

    return yield* readWorkspaceEmbedderUsageIn(deps.db, workspaceId, query)
  })
}

type WorkspaceEmbedderFailedDeps = Pick<WorkspaceAccessServiceValue, 'requireWorkspaceMember'> & {
  readonly db: DbValue
  readonly similarRegistry: SimilarKindRegistryValue
}

type WorkspaceEmbedderRetryDeps = WorkspaceEmbedderFailedDeps & {
  readonly embeddingRegistry: EmbeddingSourceRegistryValue
}

const mapEmbedderRetryError = (error: Error): Error => {
  if (error instanceof ApplicationError) {
    if (error.code === 'not_found') return new NotFoundError(error.message)

    if (error.code === 'forbidden') return new ForbiddenError(error.message)
  }

  return error
}

export function embedderFailedForActor(deps: WorkspaceEmbedderFailedDeps, actor: ActorContext, workspaceId: string) {
  return Effect.gen(function* () {
    const snapshot = yield* deps.requireWorkspaceMember(actor, workspaceId)

    const result = yield* listFailedEmbeddingSources({
      db: deps.db,
      workspaceId,
      reader: teamReaderOf(actor),
      similarRegistry: deps.similarRegistry
    })

    return {
      canRetryAll: canManageWorkspace(snapshot),
      ...result
    } satisfies WorkspaceEmbedderFailed
  })
}

export function retryEmbedderForActor(
  deps: WorkspaceEmbedderRetryDeps,
  actor: ActorContext,
  workspaceId: string,
  input: WorkspaceEmbedderRetryInput
) {
  return Effect.gen(function* () {
    const snapshot = yield* deps.requireWorkspaceMember(actor, workspaceId)
    const canRetryAll = canManageWorkspace(snapshot)

    if (input.source === undefined && !canRetryAll) {
      return yield* new ForbiddenError('Workspace owner/admin approval required')
    }

    return yield* retryFailedEmbeddingSources({
      db: deps.db,
      workspaceId,
      reader: teamReaderOf(actor),
      canRetryAll,
      source: input.source,
      embeddingRegistry: deps.embeddingRegistry,
      similarRegistry: deps.similarRegistry
    }).pipe(Effect.mapError(mapEmbedderRetryError))
  })
}

export function teamEmbedderForActor(
  deps: WorkspaceEmbedderDeps,
  actor: ActorContext,
  workspaceId: string,
  teamId: string
) {
  return Effect.gen(function* () {
    yield* deps.requireWorkspaceMember(actor, workspaceId)
    const now = yield* currentDate

    return yield* readTeamEmbedderIn(deps.db, workspaceId, teamId, now, {
      sourceKinds: deps.sourceKinds,
      reader: teamReaderOf(actor),
      ...(actor.actorType === 'human' ? { humanUserId: actor.userId } : undefined)
    })
  })
}

export function setTeamEmbedderForActor(
  deps: WorkspaceEmbedderDeps,
  actor: ActorContext,
  workspaceId: string,
  teamId: string,
  input: TeamEmbedderSet
) {
  return Effect.gen(function* () {
    yield* deps.requireWorkspaceMember(actor, workspaceId)
    const reader = teamReaderOf(actor)
    const humanUserId = actor.actorType === 'human' ? actor.userId : undefined
    const now = yield* currentDate

    yield* deps.db
      .transaction(tx =>
        Effect.gen(function* () {
          const [locked] = yield* tx
            .select({ id: teamRows.id, visibility: teamRows.visibility, embeddingOptedOut: teamRows.embeddingOptedOut })
            .from(teamRows)
            .where(and(eq(teamRows.id, teamId), eq(teamRows.organizationId, workspaceId)))
            .for('update')
            .limit(1)

          if (locked === undefined) return yield* new NotFoundError('Team not found')

          const isHumanMember =
            humanUserId !== undefined &&
            (yield* tx
              .select({ id: teamMembers.id })
              .from(teamMembers)
              .where(and(eq(teamMembers.teamId, locked.id), eq(teamMembers.userId, humanUserId)))
              .limit(1)).length > 0

          if (locked.visibility === 'private' && !isHumanMember) {
            const [readable] = yield* tx
              .select({ id: teamRows.id })
              .from(teamRows)
              .where(and(eq(teamRows.id, locked.id), readableTeam(teamRows.id, reader)))
              .limit(1)

            if (readable === undefined) return yield* new NotFoundError('Team not found')

            return yield* new ForbiddenError('Only a human member of the Team can change its embedder setting')
          }

          if (!isHumanMember) {
            return yield* new ForbiddenError('Only a human member of the Team can change its embedder setting')
          }

          if (input.optedOut) {
            const result = yield* optOutTeamEmbeddingIn(tx, workspaceId, locked.id, now)

            if (result.status === 'not_found') return yield* new NotFoundError('Team not found')

            if (result.status === 'not_private')
              return yield* new BadRequestError('Only a Private Team can opt out of embedding')

            if (!result.alreadyOptedOut) {
              yield* recordAuditEvent(tx, {
                actor: embedderAuditActor(actor),
                workspaceId,
                action: 'team_embedder_opted_out',
                entityType: 'team_embedder',
                entityId: locked.id,
                metadata: { canceledUnits: result.canceledUnits }
              })
            }

            return
          }

          if (locked.visibility === 'private' && locked.embeddingOptedOut) {
            yield* tx
              .update(teamRows)
              .set({ embeddingOptedOut: false, updatedAt: now })
              .where(eq(teamRows.id, locked.id))

            const enqueuedSources = yield* enqueueTeamEmbeddingSourcesIn(tx, workspaceId, locked.id, now)

            yield* recordAuditEvent(tx, {
              actor: embedderAuditActor(actor),
              workspaceId,
              action: 'team_embedder_opted_in',
              entityType: 'team_embedder',
              entityId: locked.id,
              metadata: { enqueuedSources }
            })
          }
        })
      )
      .pipe(Effect.mapError(toApiError))

    return yield* readTeamEmbedderIn(deps.db, workspaceId, teamId, now, {
      sourceKinds: deps.sourceKinds,
      reader,
      ...(humanUserId === undefined ? undefined : { humanUserId })
    })
  })
}

export function setEmbedderForActor(
  deps: WorkspaceEmbedderDeps,
  actor: ActorContext,
  workspaceId: string,
  input: WorkspaceEmbedderSet
) {
  return Effect.gen(function* () {
    yield* requireWorkspaceOwnerOrAdminForActor(deps, actor, workspaceId)
    const now = yield* currentDate

    yield* deps.db
      .transaction(tx =>
        Effect.gen(function* () {
          const [org] = yield* tx
            .select({ id: organizations.id })
            .from(organizations)
            .where(eq(organizations.id, workspaceId))
            .for('no key update')

          if (org === undefined) return yield* new NotFoundError('Workspace not found')

          const existingEmbedders = yield* tx
            .select({
              id: embedders.id,
              spaceKey: embedders.spaceKey,
              state: embedders.state
            })
            .from(embedders)
            .where(and(eq(embedders.workspaceId, workspaceId), ne(embedders.state, 'retired')))
            .orderBy(asc(embedders.id))
            .for('update')

          const [current] = yield* tx
            .select({
              embedderId: workspaceEmbedderSelection.embedderId,
              spaceKey: embedders.spaceKey,
              state: embedders.state
            })
            .from(workspaceEmbedderSelection)
            .leftJoin(embedders, eq(workspaceEmbedderSelection.embedderId, embedders.id))
            .where(eq(workspaceEmbedderSelection.workspaceId, workspaceId))
            .limit(1)

          if (input.spaceKey === null) {
            if (existingEmbedders.length > 0) {
              yield* tx
                .update(embedders)
                .set({ state: 'retired', updatedAt: now })
                .where(and(eq(embedders.workspaceId, workspaceId), ne(embedders.state, 'retired')))
            }

            if ((current === undefined || current.embedderId === null) && existingEmbedders.length === 0) return

            yield* tx
              .insert(workspaceEmbedderSelection)
              .values({
                workspaceId,
                embedderId: null,
                savedBy: actor.actorId,
                savedAt: now
              })
              .onConflictDoUpdate({
                target: workspaceEmbedderSelection.workspaceId,
                set: { embedderId: null, savedBy: actor.actorId, savedAt: now }
              })

            yield* recordAuditEvent(tx, {
              actor: embedderAuditActor(actor),
              workspaceId,
              action: 'workspace_embedder_changed',
              entityType: 'workspace_embedder',
              entityId: workspaceId,
              metadata: {
                previousEmbedderId: current?.embedderId ?? null,
                previousSpaceKey: current?.spaceKey ?? null,
                embedderId: null,
                spaceKey: null
              }
            })

            return
          }

          const [space] = yield* tx
            .select()
            .from(workspaceEmbedderSpaces)
            .where(
              and(
                eq(workspaceEmbedderSpaces.workspaceId, workspaceId),
                eq(workspaceEmbedderSpaces.spaceKey, input.spaceKey)
              )
            )
            .limit(1)

          if (space === undefined)
            return yield* new HttpError(
              400,
              'embedder_space_not_in_catalogue',
              'That Embedder space is not in this Workspace catalogue'
            )

          if (
            current?.embedderId !== undefined &&
            current.embedderId !== null &&
            current.state !== 'retired' &&
            current.spaceKey === input.spaceKey
          )
            return

          // Retiring any in-flight backfilling Embedder immediately ensures at most one backfilling row per Workspace.
          // The currently active Embedder (if any) keeps serving until the newly selected space finishes backfilling.
          const backfillingIds = existingEmbedders
            .filter(embedder => embedder.state === 'backfilling')
            .map(embedder => embedder.id)

          if (backfillingIds.length > 0) {
            yield* tx
              .update(embedders)
              .set({ state: 'retired', updatedAt: now })
              .where(inArray(embedders.id, backfillingIds))
          }

          const existingActiveSameSpace = existingEmbedders.find(
            embedder => embedder.state === 'active' && embedder.spaceKey === input.spaceKey
          )

          if (existingActiveSameSpace !== undefined) {
            yield* tx
              .insert(workspaceEmbedderSelection)
              .values({
                workspaceId,
                embedderId: existingActiveSameSpace.id,
                savedBy: actor.actorId,
                savedAt: now
              })
              .onConflictDoUpdate({
                target: workspaceEmbedderSelection.workspaceId,
                set: { embedderId: existingActiveSameSpace.id, savedBy: actor.actorId, savedAt: now }
              })

            yield* recordAuditEvent(tx, {
              actor: embedderAuditActor(actor),
              workspaceId,
              action: 'workspace_embedder_changed',
              entityType: 'workspace_embedder',
              entityId: workspaceId,
              metadata: {
                previousEmbedderId: current?.embedderId ?? null,
                previousSpaceKey: current?.spaceKey ?? null,
                embedderId: existingActiveSameSpace.id,
                spaceKey: space.spaceKey,
                model: space.model,
                revision: space.revision,
                dimensions: space.dimensions
              }
            })

            return
          }

          const embedderId = createId()

          yield* tx.insert(embedders).values({
            id: embedderId,
            workspaceId,
            spaceKey: space.spaceKey,
            model: space.model,
            revision: space.revision,
            dimensions: space.dimensions,
            state: 'backfilling',
            createdBy: actor.actorId,
            createdAt: now,
            updatedAt: now
          })

          yield* tx
            .insert(workspaceEmbedderSelection)
            .values({
              workspaceId,
              embedderId,
              savedBy: actor.actorId,
              savedAt: now
            })
            .onConflictDoUpdate({
              target: workspaceEmbedderSelection.workspaceId,
              set: { embedderId, savedBy: actor.actorId, savedAt: now }
            })

          yield* recordAuditEvent(tx, {
            actor: embedderAuditActor(actor),
            workspaceId,
            action: 'workspace_embedder_changed',
            entityType: 'workspace_embedder',
            entityId: workspaceId,
            metadata: {
              previousEmbedderId: current?.embedderId ?? null,
              previousSpaceKey: current?.spaceKey ?? null,
              embedderId,
              spaceKey: space.spaceKey,
              model: space.model,
              revision: space.revision,
              dimensions: space.dimensions
            }
          })
        })
      )
      .pipe(Effect.mapError(toApiError))

    return yield* readWorkspaceEmbedderIn(deps.db, workspaceId, now, {
      sourceKinds: deps.sourceKinds,
      reader: teamReaderOf(actor)
    })
  })
}

type DeleteWorkspaceDeps = WorkspaceLookupDeps & {
  readonly erase: (workspaceId: string, actor: ActorContext) => Effect.Effect<{ readonly caseId: string }, Error>
}

/** Deletes a Workspace for one of its owners, once they have typed its name again. */
export function deleteWorkspaceForActor(
  deps: DeleteWorkspaceDeps,
  actor: ActorContext,
  workspaceIdOrSlug: string,
  input: WorkspaceDelete
) {
  return Effect.gen(function* () {
    if (actor.actorType !== 'human') return yield* new ForbiddenError('Only a person can delete a Workspace')

    const organization = yield* findWorkspaceForActor(deps, actor, workspaceIdOrSlug)
    const member = organization.members?.find(candidate => candidate.userId === actor.userId)

    if (member?.role !== 'owner') return yield* new ForbiddenError('Only a Workspace owner can delete it')

    if (input.confirmation.trim() !== organization.name.trim())
      return yield* new BadRequestError('Type the Workspace name exactly to delete it')

    const { caseId } = yield* deps.erase(organization.id, actor)

    return { deleted: true, lifecycleCaseId: caseId } satisfies WorkspaceDeleteResult
  })
}

/** Stored settings with `settings` over them; decision limits merge limit by limit, so a change to one keeps the others. */
const mergedSettings = (stored: ParsedMetadata, settings: ParsedMetadata) => {
  const limits = parsedJsonObject(settings.decisionLimits)

  return {
    ...stored,
    ...settings,
    ...(limits === undefined ? undefined : { decisionLimits: { ...workspaceDecisionLimits(stored), ...limits } })
  }
}

/** Updates an organization, merging `settings` into its metadata under a row lock so concurrent updates keep each other's. */
export const updateOrganizationIn = (
  db: DbValue,
  updateInput: Parameters<UpdateWorkspaceDeps['updateOrganization']>[0]
) =>
  db
    .transaction(tx =>
      Effect.gen(function* () {
        const stored =
          updateInput.settings === undefined
            ? []
            : yield* tx
                .select({ metadata: organizations.metadata })
                .from(organizations)
                .where(eq(organizations.id, updateInput.organizationId))
                .for('no key update')

        const [updated] = yield* tx
          .update(organizations)
          .set({
            ...(updateInput.name ? { name: updateInput.name } : undefined),
            ...(updateInput.slug ? { slug: updateInput.slug } : undefined),
            ...(updateInput.logo === undefined ? undefined : { logo: updateInput.logo }),
            ...(updateInput.caughtUpDays === undefined ? undefined : { caughtUpDays: updateInput.caughtUpDays }),
            ...(updateInput.settings
              ? {
                  metadata: encodeJsonStringSync(
                    mergedSettings(parseMetadata(stored[0]?.metadata), updateInput.settings)
                  )
                }
              : undefined)
          })
          .where(eq(organizations.id, updateInput.organizationId))
          .returning()

        return updated
      })
    )
    .pipe(
      Effect.mapError(error =>
        isUniqueConstraintError(error) ? new ConflictError('Another Workspace has this slug') : toError(error)
      ),
      Effect.filterOrFail(
        (updated): updated is NonNullable<typeof updated> => updated !== undefined,
        () => new NotFoundError('Workspace not found')
      )
    )

export const WorkspaceServiceLive = Layer.effect(
  WorkspaceService,
  Effect.gen(function* () {
    const { auth } = yield* BetterAuthService
    const db = yield* Db
    const teams = yield* TeamCommands
    const packages = yield* KitStore
    const access = yield* WorkspaceAccessService
    const embeddingRegistry = Option.getOrUndefined(yield* Effect.serviceOption(EmbeddingSourceRegistry))
    const similarRegistry = Option.getOrUndefined(yield* Effect.serviceOption(SimilarKindRegistry))
    const embeddingSourceKinds = embeddingRegistry === undefined ? [] : sortedKindsOf(embeddingRegistry.kinds())

    const hosting = (yield* AppConfig).hosting ?? DefaultKitmanHosting

    const storedFeedback = (workspaceIds: readonly string[]) =>
      workspaceIds.length === 0
        ? Effect.succeed(new Map<string, AgentFeedbackBugs>())
        : db
            .select({
              workspaceId: workspaceFeedbackSettings.workspaceId,
              agentFeedbackBugs: workspaceFeedbackSettings.agentFeedbackBugs
            })
            .from(workspaceFeedbackSettings)
            .where(inArray(workspaceFeedbackSettings.workspaceId, [...workspaceIds]))
            .pipe(
              Effect.map(rows => new Map(rows.map(row => [row.workspaceId, row.agentFeedbackBugs]))),
              Effect.mapError(toError)
            )

    const storedCaughtUpDays = (workspaceIds: readonly string[]) =>
      workspaceIds.length === 0
        ? Effect.succeed(new Map<string, number>())
        : db
            .select({ id: organizations.id, caughtUpDays: organizations.caughtUpDays })
            .from(organizations)
            .where(inArray(organizations.id, [...workspaceIds]))
            .pipe(
              Effect.map(rows => new Map(rows.map(row => [row.id, row.caughtUpDays]))),
              Effect.mapError(toError)
            )

    const withFeedbackPolicies = (workspaces: readonly Workspace[]) => {
      const workspaceIds = workspaces.map(workspace => workspace.id)

      return Effect.all(
        { stored: storedFeedback(workspaceIds), caughtUp: storedCaughtUpDays(workspaceIds) },
        { concurrency: 'unbounded' }
      ).pipe(
        Effect.map(({ stored, caughtUp }) =>
          workspaces.map(workspace => ({
            ...workspace,
            ...feedbackPolicy(hosting, stored.get(workspace.id)),
            caughtUpDays: caughtUp.get(workspace.id) ?? defaultCaughtUpDays
          }))
        )
      )
    }

    const withFeedbackPolicyOf = (workspace: Workspace) =>
      Effect.map(withFeedbackPolicies([workspace]), ([withPolicy]) => withPolicy ?? workspace)

    const agentFeedback: AgentFeedbackDeps = {
      requireWorkspaceMember: access.requireWorkspaceMember,
      hosting,
      stored: workspaceId =>
        db
          .select({ agentFeedbackBugs: workspaceFeedbackSettings.agentFeedbackBugs })
          .from(workspaceFeedbackSettings)
          .where(eq(workspaceFeedbackSettings.workspaceId, workspaceId))
          .pipe(
            Effect.map(rows => rows[0]?.agentFeedbackBugs),
            Effect.mapError(toError)
          ),
      store: (workspaceId, agentFeedbackBugs) =>
        Effect.flatMap(currentDate, updatedAt =>
          db
            .insert(workspaceFeedbackSettings)
            .values({ workspaceId, agentFeedbackBugs, updatedAt })
            .onConflictDoUpdate({
              target: workspaceFeedbackSettings.workspaceId,
              set: { agentFeedbackBugs, updatedAt }
            })
        ).pipe(Effect.asVoid, Effect.mapError(toError))
    }

    // Only the caller's membership is read, so a lookup does not grow with the Workspace.
    const withMembership = (organization: OrganizationRecord | null | undefined, userId: string) =>
      !organization
        ? Effect.succeed(null)
        : Effect.map(
            organizationCall(auth, adapter => adapter.checkMembership({ userId, organizationId: organization.id })),
            member => ({ ...organization, members: member ? [member] : [] })
          )

    const workspaceLookup: WorkspaceLookupDeps = {
      findById: (workspaceId, userId) =>
        organizationCall(auth, adapter => adapter.findOrganizationById(workspaceId)).pipe(
          Effect.flatMap(organization => withMembership(organization, userId))
        ),
      findBySlug: (slug, userId) =>
        organizationCall(auth, adapter => adapter.findOrganizationBySlug(slug)).pipe(
          Effect.flatMap(organization => withMembership(organization, userId))
        )
    }

    return WorkspaceService.of({
      list: actor =>
        organizationCall(auth, adapter => adapter.listOrganizations(humanUserIdForSelfJoin(actor))).pipe(
          Effect.flatMap(organizations => withFeedbackPolicies(organizations.map(organizationToWorkspace))),
          Effect.map(items => ({ items }))
        ),
      create: (actor, input, headers) =>
        createWorkspaceForActor(
          {
            isSlugTaken: slug =>
              organizationCall(auth, adapter => adapter.findOrganizationBySlug(slug)).pipe(
                Effect.map(organization => organization !== null)
              ),
            createOrganization: createInput =>
              organizationCall(auth, adapter => adapter.createOrganization(createInput)),
            createMember: memberInput =>
              Effect.flatMap(currentDate, createdAt =>
                organizationCall(auth, adapter => adapter.createMember({ ...memberInput, createdAt }))
              ).pipe(Effect.asVoid),
            createFirstTeam: teamInput =>
              teams.createFirstTeam({ ...teamInput, member: UserId.make(teamInput.member), actor: taskActor(actor) }),
            installDefaultKit: (creator, workspaceId) =>
              packages.installDefault({
                workspaceId,
                actor: {
                  actorType: creator.actorType,
                  actorId: creator.actorId,
                  userId: humanUserIdForSelfJoin(creator),
                  workspaceRole: 'owner'
                }
              })
          },
          actor,
          input,
          headers
        ).pipe(Effect.flatMap(withFeedbackPolicyOf)),
      get: (actor, workspaceIdOrSlug) =>
        findWorkspaceForActor(workspaceLookup, actor, workspaceIdOrSlug).pipe(
          Effect.map(organizationToWorkspace),
          Effect.flatMap(withFeedbackPolicyOf)
        ),
      modelRouting: (actor, workspaceIdOrSlug, query) =>
        modelRoutingForActor(
          {
            ...workspaceLookup,
            fleet: workspaceId =>
              Effect.gen(function* () {
                const now = yield* currentDate
                const online = yield* onlineRunnersOf(db, { workspaceId, teamIds: [], now })
                const runnerIds = online.map(runner => runner.id)

                const holdRows =
                  runnerIds.length === 0
                    ? []
                    : yield* db
                        .select({
                          runnerId: runnerHarnessHolds.runnerId,
                          harness: runnerHarnessHolds.harness,
                          model: runnerHarnessHolds.model,
                          wayIn: runnerHarnessHolds.wayIn,
                          reason: runnerHarnessHolds.reason,
                          until: runnerHarnessHolds.until,
                          quotaResetsAt: runnerHarnessHolds.quotaResetsAt,
                          createdAt: runnerHarnessHolds.createdAt
                        })
                        .from(runnerHarnessHolds)
                        .where(and(inArray(runnerHarnessHolds.runnerId, runnerIds), gt(runnerHarnessHolds.until, now)))
                        .pipe(Effect.mapError(toError))

                const holdsByRunner = new Map<string, RunnerHarnessHoldEntry[]>()

                for (const row of holdRows) {
                  const entry: RunnerHarnessHoldEntry = {
                    harness: row.harness,
                    model: row.model,
                    ...(row.wayIn === null ? undefined : { wayIn: row.wayIn }),
                    reason: row.reason,
                    until: row.until.toISOString(),
                    ...(row.quotaResetsAt === null ? undefined : { quotaResetsAt: row.quotaResetsAt.toISOString() }),
                    since: row.createdAt.toISOString()
                  }

                  const existing = holdsByRunner.get(row.runnerId)

                  if (existing === undefined) holdsByRunner.set(row.runnerId, [entry])
                  else existing.push(entry)
                }

                return online.map(runner => ({
                  id: runner.id,
                  name: runner.name,
                  harnesses: [...runner.capabilities.harnesses],
                  ...(runner.capabilities.harnessProviders === undefined
                    ? undefined
                    : { harnessProviders: runner.capabilities.harnessProviders }),
                  disabledHarnesses: [...(runner.disabledHarnesses ?? [])],
                  disabledModels: [...(runner.disabledModels ?? [])],
                  holds: holdsByRunner.get(runner.id) ?? []
                }))
              })
          },
          actor,
          workspaceIdOrSlug,
          query
        ),
      update: (actor, workspaceIdOrSlug, input) =>
        updateWorkspaceForActor(
          {
            ...workspaceLookup,
            updateOrganization: updateInput => updateOrganizationIn(db, updateInput)
          },
          actor,
          workspaceIdOrSlug,
          input
        ).pipe(Effect.flatMap(withFeedbackPolicyOf)),
      delete: (actor, workspaceIdOrSlug, input) =>
        deleteWorkspaceForActor(
          {
            ...workspaceLookup,
            erase: (workspaceId, deleter) =>
              Effect.flatMap(currentDate, now =>
                eraseWorkspace(db, {
                  workspaceId,
                  actor: { actorType: deleter.actorType, actorId: deleter.actorId },
                  now
                })
              ).pipe(
                Effect.catchTags({
                  WorkspaceUnderHold: error => Effect.fail(new ConflictError(error.message)),
                  WorkspaceGone: error => Effect.fail(new NotFoundError(error.message))
                })
              )
          },
          actor,
          workspaceIdOrSlug,
          input
        ),
      agentFeedback: (actor, workspaceId) => agentFeedbackForActor(agentFeedback, actor, workspaceId),
      setAgentFeedback: (actor, workspaceId, input) =>
        setAgentFeedbackForActor(agentFeedback, actor, workspaceId, input),
      embedder: (actor, workspaceId) =>
        embedderForActor(
          { requireWorkspaceMember: access.requireWorkspaceMember, db, sourceKinds: embeddingSourceKinds },
          actor,
          workspaceId
        ),
      embedderStatus: (actor, workspaceId) =>
        embedderStatusForActor({ requireWorkspaceMember: access.requireWorkspaceMember, db }, actor, workspaceId),
      embedderUsage: (actor, workspaceId, query) =>
        embedderUsageForActor({ requireWorkspaceMember: access.requireWorkspaceMember, db }, actor, workspaceId, query),
      ...(similarRegistry === undefined
        ? undefined
        : {
            embedderFailed: (actor, workspaceId) =>
              embedderFailedForActor(
                { requireWorkspaceMember: access.requireWorkspaceMember, db, similarRegistry },
                actor,
                workspaceId
              )
          }),
      ...(similarRegistry === undefined || embeddingRegistry === undefined
        ? undefined
        : {
            retryEmbedder: (actor, workspaceId, input) =>
              retryEmbedderForActor(
                { requireWorkspaceMember: access.requireWorkspaceMember, db, embeddingRegistry, similarRegistry },
                actor,
                workspaceId,
                input
              )
          }),
      setEmbedder: (actor, workspaceId, input) =>
        setEmbedderForActor(
          { requireWorkspaceMember: access.requireWorkspaceMember, db, sourceKinds: embeddingSourceKinds },
          actor,
          workspaceId,
          input
        ),
      teamEmbedder: (actor, workspaceId, teamId) =>
        teamEmbedderForActor(
          { requireWorkspaceMember: access.requireWorkspaceMember, db, sourceKinds: embeddingSourceKinds },
          actor,
          workspaceId,
          teamId
        ),
      setTeamEmbedder: (actor, workspaceId, teamId, input) =>
        setTeamEmbedderForActor(
          { requireWorkspaceMember: access.requireWorkspaceMember, db, sourceKinds: embeddingSourceKinds },
          actor,
          workspaceId,
          teamId,
          input
        ),
      setActive: (actor, workspaceId, headers) =>
        setActiveWorkspaceForActor(
          {
            validateMembership: (actualActor, actualWorkspaceId) =>
              Effect.gen(function* () {
                const organization = yield* organizationCall(auth, adapter =>
                  adapter.findOrganizationById(actualWorkspaceId)
                )

                if (!organization) return yield* new NotFoundError('Workspace not found')

                const membership = yield* organizationCall(auth, adapter =>
                  adapter.checkMembership({
                    userId: humanUserIdForSelfJoin(actualActor),
                    organizationId: actualWorkspaceId
                  })
                )

                if (!membership) return yield* new ForbiddenError('Workspace membership required')
              }),
            setActiveOrganization: (actualWorkspaceId, actualHeaders) =>
              Effect.tryPromise({
                try: () =>
                  auth.api.setActiveOrganization({
                    body: { organizationId: actualWorkspaceId },
                    headers: actualHeaders
                  }),
                catch: toApiError
              }).pipe(Effect.asVoid)
          },
          actor,
          workspaceId,
          headers
        )
    })
  })
)
