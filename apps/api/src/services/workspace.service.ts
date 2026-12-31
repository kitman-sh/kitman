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
  ImageUrl,
  type AgentFeedbackBugs,
  type KitmanHosting,
  providerAcceptance,
  type RunnerHarnessHold,
  type RunnerHarnessHoldEntry,
  resolveAgentFeedback,
  type Workspace,
  type WorkspaceAgentFeedback,
  type WorkspaceAgentFeedbackSet,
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
  eraseWorkspace,
  KitStore,
  onlineRunnersOf,
  workspaceModelRouting,
  workspaceNotificationPreferences,
  workspaceReleaseChannel,
  workspaceDecisionLimits
} from '@kitman/application'
import { organizations, runnerHarnessHolds, workspaceFeedbackSettings } from '@kitman/db'
import { TeamCommands } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { and, eq, gt, inArray } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { BetterAuthService } from '../auth/auth'
import { organizationCall } from '../auth/organization'
import { taskActor, type ActorContext } from '../auth/actor-context'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, toApiError } from '../http-error'
import { AppConfig } from '../infra/config'
import { Db, isUniqueConstraintError, type DbValue } from '../infra/db'
import {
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

const effectiveFleetHolds = (runners: readonly WorkspaceModelRoutingFleetRunner[]): readonly RunnerHarnessHold[] => {
  const seen = new Set<string>()
  const fleetHolds: RunnerHarnessHold[] = []

  for (const runner of runners) {
    for (const hold of runner.holds) {
      const key = `${hold.harness}\0${hold.model}`

      if (seen.has(key)) continue
      seen.add(key)

      const capable = runners.filter(candidate => choiceLack(candidate, hold) === undefined)

      if (
        capable.length > 0 &&
        capable.every(candidate =>
          candidate.holds.some(
            candidateHold =>
              candidateHold.harness === hold.harness &&
              (candidateHold.model === hold.model || candidateHold.model === '')
          )
        )
      ) {
        fleetHolds.push({ harness: hold.harness, model: hold.model, reason: hold.reason })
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
