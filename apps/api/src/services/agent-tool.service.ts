import {
  FeedbackDraftIdea,
  FeedbackBugPrepare,
  type FeedbackConfirmQuestion,
  FeedbackConfirmRequest,
  type PreparedBug,
  FeedbackResolve,
  type FeedbackDraft,
  SentFeedbackListQuery,
  type FeedbackResolution,
  type SentFeedback,
  type SentFeedbackList
} from '@kitman/core/kitman-feedback'
import {
  DefaultContextPackMode,
  KitmanAgentCapabilities,
  type TeamReference,
  type RepoBinding,
  type RepoBindingCreate,
  type Task
} from '@kitman/core'
import { TeamReader } from '@kitman/db/team-reader'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { ForbiddenError, HttpError, NotFoundError, toApiError } from '../http-error'
import { ContextPackService } from './context-pack.service'
import { ContextFeedbackService } from './context-feedback.service'
import { MemoryService } from './memory.service'
import { TeamService } from './team-context.service'
import { RepoBindingService } from './repo-binding.service'
import { SessionService } from './session.service'
import { TaskAssetService } from './task-asset.service'
import { TaskDependencyService } from './task-dependency.service'
import { TaskExecutionRecordService } from './task-execution-record.service'
import { TaskLinkService } from './task-link.service'
import { TaskParticipationService } from './task-participation.service'
import { TaskService } from './task.service'
import { TaskThreadService } from './task-thread.service'
import {
  canManageWorkspace,
  requireTeamContentAccessForActor,
  WorkspaceAccessService,
  teamContent
} from './workspace-access.service'
import { WorkspaceService } from './workspace.service'
import { KitmanFeedbackService } from './kitman-feedback.service'

type AgentToolCapability = (typeof KitmanAgentCapabilities)[number]

type AgentToolCapabilityName = AgentToolCapability['name']

type AgentToolCapabilityFor<Name extends AgentToolCapabilityName> = Extract<
  AgentToolCapability,
  { readonly name: Name }
>

type AgentToolCapabilityInput<Name extends AgentToolCapabilityName> = AgentToolCapabilityFor<Name>['input']['Type']

type AgentToolCapabilityOutput<Name extends AgentToolCapabilityName> = AgentToolCapabilityFor<Name>['output']['Type']

export type AgentToolDispatchOutput =
  | AgentToolCapabilityOutput<AgentToolCapabilityName>
  | SentFeedbackList
  | SentFeedback
  | FeedbackResolution
  | FeedbackDraft
  | PreparedBug
  | FeedbackConfirmQuestion

/** Public operations hosted Code Mode reaches by name, with the arguments their SDK descriptors take. */
const feedbackOperationArguments = {
  listFeedback: Schema.Struct({ workspaceId: Schema.String, options: Schema.optionalKey(SentFeedbackListQuery) }),
  getFeedback: Schema.Struct({ workspaceId: Schema.String, feedbackId: Schema.String }),
  resolveFeedback: Schema.Struct({ taskId: Schema.String, input: FeedbackResolve }),
  draftFeedbackIdea: Schema.Struct({ workspaceId: Schema.String, input: FeedbackDraftIdea }),
  prepareFeedbackBug: Schema.Struct({ workspaceId: Schema.String, input: FeedbackBugPrepare }),
  confirmFeedbackQuestion: Schema.Struct({
    workspaceId: Schema.String,
    draftId: Schema.String,
    input: FeedbackConfirmRequest
  })
}

const feedbackOperationArgumentsOf = <Name extends keyof typeof feedbackOperationArguments, ArgsType>(
  name: Name,
  args: ArgsType
) =>
  Schema.decodeUnknownEffect(feedbackOperationArguments[name])(args, { onExcessProperty: 'error' }).pipe(
    Effect.mapError(error => new InvalidAgentCapabilityArgumentsError(name, error.message))
  )

const DefaultSearchLimit = 10

const DefaultTaskLookupLimit = 100

export class UnsupportedAgentCapabilityError extends HttpError {
  constructor(readonly capabilityName: string) {
    super(400, 'unsupported_agent_capability', `Unsupported Agent capability: ${capabilityName}`)
  }
}

export class InvalidAgentCapabilityArgumentsError extends HttpError {
  constructor(
    readonly capabilityName: string,
    readonly reason: string
  ) {
    super(400, 'invalid_agent_capability_arguments', `Invalid arguments for ${capabilityName}: ${reason}`)
  }
}

export interface AgentToolServiceValue {
  readonly dispatch: <ArgsType>(
    actor: ActorContext,
    capabilityName: string,
    args: ArgsType
  ) => Effect.Effect<AgentToolDispatchOutput, Error>
}

export class AgentToolService extends Context.Service<AgentToolService, AgentToolServiceValue>()('AgentToolService') {}

const capabilityNames = new Set<string>(KitmanAgentCapabilities.map(capability => capability.name))

// Arguments carry only what a capability's input models, as its closed JSON Schema tells the agent.
const capabilityValidators = new Map(
  KitmanAgentCapabilities.map(capability => [
    capability.name,
    Schema.toStandardSchemaV1(capability.input.annotate({}), { parseOptions: { onExcessProperty: 'error' } })[
      '~standard'
    ].validate
  ])
)

function findCapability(name: AgentToolCapabilityName) {
  return KitmanAgentCapabilities.find(capability => capability.name === name)
}

function toError<ErrorType>(error: ErrorType) {
  return error instanceof Error ? error : new Error(String(error))
}

function validateAgentToolArgumentsEffect<ArgsType, Name extends AgentToolCapabilityName>(name: Name, args: ArgsType) {
  return Effect.try({
    try: () => validateAgentToolArguments(name, args),
    catch: toApiError
  })
}

function hideForbiddenTaskAccess<R>(effect: Effect.Effect<void, Error, R>) {
  return Effect.catchIf(
    effect,
    error => error instanceof ForbiddenError,
    () => Effect.fail(new NotFoundError('Task not found'))
  )
}

function normalizedSearchQuery(query: string | undefined) {
  const value = query?.trim().toLocaleLowerCase()

  return value === undefined || value.length === 0 ? undefined : value
}

function matchesSearchQuery(item: Task, query: string | undefined) {
  if (query === undefined) return true

  return (
    item.title.toLocaleLowerCase().includes(query) ||
    item.description?.toLocaleLowerCase().includes(query) === true ||
    item.taskKey.toLocaleLowerCase().includes(query) ||
    item.labels.join(' ').toLocaleLowerCase().includes(query)
  )
}

function matchesState(item: Task, state: string | undefined) {
  if (state === undefined) return true

  const wanted = state.toLocaleLowerCase()

  return item.state.name.toLocaleLowerCase() === wanted || item.state.category === wanted
}

function normalizeExactTaskName(value: string) {
  return value.trim().toLocaleLowerCase()
}

function namesTask(item: Task, normalizedTaskName: string) {
  return (
    normalizeExactTaskName(item.title) === normalizedTaskName ||
    normalizeExactTaskName(item.taskKey) === normalizedTaskName
  )
}

function taskLookupLabel(item: Task) {
  return `${item.taskKey}: ${item.title} (${item.id})`
}

function taskLookupSimilarity(item: Task, query: string) {
  const candidates = [item.title, item.taskKey, item.id].flatMap(value => {
    const normalized = normalizeExactTaskName(value)

    return normalized.length > 0 ? [normalized] : []
  })

  if (candidates.some(candidate => candidate.includes(query) || query.includes(candidate))) return 2
  const queryTokens = query.split(/[^a-z0-9]+/).filter(token => token.length > 0)

  if (queryTokens.length > 0 && candidates.some(candidate => queryTokens.some(token => candidate.includes(token))))
    return 1

  return 0
}

function taskLookupSuggestions(items: readonly Task[], query: string) {
  return items
    .flatMap(item => {
      const score = taskLookupSimilarity(item, query)

      return score > 0 ? [{ item, score }] : []
    })
    .sort((left, right) => right.score - left.score || left.item.title.localeCompare(right.item.title))
    .slice(0, 5)
    .map(({ item }) => taskLookupLabel(item))
}

function workspaceIdForActor(capabilityName: AgentToolCapabilityName, actor: ActorContext) {
  const workspaceId = actor.activeWorkspaceId ?? actor.workspaceId

  if (workspaceId === undefined) {
    throw new InvalidAgentCapabilityArgumentsError(capabilityName, 'actor workspace is required')
  }

  return workspaceId
}

function markdownList(title: string, items: readonly string[] | undefined) {
  if (items === undefined || items.length === 0) return ''

  return `\n## ${title}\n\n${items.map(item => `- ${item}`).join('\n')}\n`
}

function handoffMarkdown(input: AgentToolCapabilityInput<'kitman_generate_handoff'>) {
  return `# Handoff\n\n## Summary\n\n${input.summary}\n${markdownList('Next Steps', input.nextSteps)}${markdownList('Open Questions', input.openQuestions)}`.trim()
}

function isCanonicalId(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

function optionalContextId(
  value: string | undefined,
  repoIdentity: AgentToolCapabilityInput<'kitman_resolve_team_context'>['repoIdentity']
) {
  if (value === undefined) return
  const trimmed = value.trim()

  if (repoIdentity !== undefined && !isCanonicalId(trimmed)) return

  return trimmed
}

function uniqueStrings(values: readonly (string | undefined)[]) {
  const items = new Set<string>()

  for (const value of values) {
    if (value !== undefined && value.length > 0) items.add(value)
  }

  return [...items]
}

function repoResolutionSource(matchCount: number, hasWorkspace: boolean) {
  if (matchCount === 1) return 'repo_binding' as const

  if (matchCount === 0 && !hasWorkspace) return 'unresolved' as const

  return 'workspace' as const
}

function repoResolutionWarnings(matchCount: number, hasWorkspace: boolean) {
  if (matchCount === 0) {
    return [
      hasWorkspace
        ? 'No accessible Team RepoBinding matched the current repository in the selected Workspace.'
        : 'No accessible Team RepoBinding matched the current repository in any accessible Workspace.'
    ]
  }

  if (matchCount > 1) {
    return [
      'Multiple accessible Teams have RepoBindings matching the current repository; retry with an explicit teamId.'
    ]
  }

  return []
}

function repoBindingMatchesIdentity(
  binding: RepoBinding,
  identity: NonNullable<AgentToolCapabilityInput<'kitman_resolve_team_context'>['repoIdentity']>
) {
  if (
    identity.normalizedUrl !== undefined &&
    normalizeRepoUrl(binding.repositoryUrl) === normalizeRepoUrl(identity.normalizedUrl)
  )
    return true

  return (
    binding.host.toLocaleLowerCase() === identity.host.toLocaleLowerCase() &&
    binding.owner.toLocaleLowerCase() === identity.owner.toLocaleLowerCase() &&
    binding.name.replace(/\.git$/u, '').toLocaleLowerCase() === identity.name.replace(/\.git$/u, '').toLocaleLowerCase()
  )
}

function normalizeRepoUrl(repositoryUrl: string | undefined) {
  if (repositoryUrl === undefined) return

  try {
    const url = new URL(
      repositoryUrl.includes('://')
        ? repositoryUrl
        : `ssh://${repositoryUrl.replace(/^[^@/]+@/u, '').replace(':', '/')}`
    )

    const parts = url.pathname
      .replace(/^\/+|\.git$/gu, '')
      .split('/')
      .filter(part => part.length > 0)

    const name = parts[parts.length - 1]
    const ownerParts = parts.slice(0, -1)

    if (url.hostname.length === 0 || ownerParts.length === 0 || name === undefined) return

    return `https://${url.hostname.toLocaleLowerCase()}/${ownerParts.join('/')}/${name}.git`
  } catch {}
}

export function isAgentToolCapabilityName(name: string): name is AgentToolCapabilityName {
  return capabilityNames.has(name)
}

export function validateAgentToolArguments<ArgsType, Name extends AgentToolCapabilityName>(
  name: Name,
  args: ArgsType
): AgentToolCapabilityInput<Name> {
  const capability = findCapability(name)

  if (capability === undefined) throw new UnsupportedAgentCapabilityError(name)
  const validator = capabilityValidators.get(name)

  if (validator === undefined) throw new UnsupportedAgentCapabilityError(name)

  const result = validator(args)

  if (result instanceof Promise) throw new UnsupportedAgentCapabilityError(name)

  if (result.issues !== undefined) {
    const [issue] = result.issues
    const segments = (issue?.path ?? []).map(segment => String(Predicate.isObject(segment) ? segment.key : segment))
    throw new InvalidAgentCapabilityArgumentsError(
      name,
      validationErrorReason(name, `/${segments.join('/')}`, issue?.message)
    )
  }

  // SAFETY: the value decoded through the capability's input schema, which the name selects.
  return result.value as AgentToolCapabilityInput<Name>
}

function validationErrorReason(name: AgentToolCapabilityName, path: string, message: string | undefined) {
  return `${path}: ${message ?? 'invalid arguments'}`
}

export const AgentToolServiceLive = Layer.effect(
  AgentToolService,
  Effect.gen(function* () {
    const teamService = yield* TeamService
    const taskService = yield* TaskService
    const contextPackService = yield* ContextPackService
    const contextFeedbackService = yield* ContextFeedbackService
    const memoryService = yield* MemoryService
    const sessionService = yield* SessionService
    const taskThreadService = yield* TaskThreadService
    const taskLinkService = yield* TaskLinkService
    const taskParticipationService = yield* TaskParticipationService
    const taskAssetService = yield* TaskAssetService
    const taskDependencyService = yield* TaskDependencyService
    const taskExecutionRecordService = yield* TaskExecutionRecordService
    const repoBindingService = yield* RepoBindingService
    const workspaceAccess = yield* WorkspaceAccessService
    const workspaceService = yield* WorkspaceService
    const kitmanFeedback = yield* KitmanFeedbackService

    const requireTeamContentAccess = (
      actor: ActorContext,
      team: { readonly workspaceId: string; readonly teamId: string | null | undefined }
    ) => requireTeamContentAccessForActor(workspaceAccess, actor, team)

    const listAccessibleTeams = (actor: ActorContext, workspaceId: string) =>
      Effect.gen(function* () {
        yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)

        return yield* teamService.listDirectory(workspaceId).pipe(Effect.mapError(toError))
      })

    const actorWorkspaceId = (capabilityName: AgentToolCapabilityName, actor: ActorContext) =>
      Effect.try({
        try: () => workspaceIdForActor(capabilityName, actor),
        catch: toApiError
      })

    const actorWorkspaceIdsForRepoResolution = (capabilityName: AgentToolCapabilityName, actor: ActorContext) =>
      Effect.gen(function* () {
        const configuredWorkspaceId = actor.activeWorkspaceId ?? actor.workspaceId

        if (actor.actorType === 'agent') {
          if (configuredWorkspaceId !== undefined) return [configuredWorkspaceId]

          return yield* new InvalidAgentCapabilityArgumentsError(capabilityName, 'actor workspace is required')
        }

        const listedWorkspaceIds = yield* workspaceService.list(actor).pipe(
          Effect.map(list => list.items.map(item => item.id)),
          Effect.mapError(toError),
          Effect.catchIf(
            error => error instanceof ForbiddenError && configuredWorkspaceId !== undefined,
            () => Effect.succeed([configuredWorkspaceId])
          )
        )

        const workspaceIds = uniqueStrings([configuredWorkspaceId, ...listedWorkspaceIds])

        if (workspaceIds.length === 0) {
          return yield* new InvalidAgentCapabilityArgumentsError(capabilityName, 'actor workspace is required')
        }

        return workspaceIds
      })

    const resolveTeamContext = (actor: ActorContext, input: AgentToolCapabilityInput<'kitman_resolve_team_context'>) =>
      Effect.gen(function* () {
        const workspaceIdInput = optionalContextId(input.workspaceId, input.repoIdentity)
        const teamIdInput = optionalContextId(input.teamId, input.repoIdentity)

        if (teamIdInput !== undefined) {
          const repoIdentity = input.repoIdentity

          const team = yield* teamService.get(teamIdInput, workspaceIdInput).pipe(
            Effect.mapError(toError),
            Effect.catchIf(
              error => error instanceof NotFoundError && repoIdentity !== undefined,
              () =>
                repoIdentity === undefined
                  ? Effect.fail(new NotFoundError('Team not found'))
                  : resolveTeamContextFromRepoBinding(actor, {
                      ...input,
                      ...(workspaceIdInput === undefined ? undefined : { workspaceId: workspaceIdInput }),
                      teamId: teamIdInput,
                      repoIdentity
                    })
            )
          )

          if ('resolutionSource' in team) return team
          yield* requireTeamContentAccess(actor, teamContent(team))
          const workspaceId = team.workspaceId

          const repoMatches =
            input.repoIdentity === undefined
              ? []
              : yield* repoBindingTeamMatches(
                  workspaceId,
                  yield* listAccessibleTeams(actor, workspaceId),
                  input.repoIdentity
                )

          if (
            input.repoIdentity !== undefined &&
            repoMatches.length > 0 &&
            !repoMatches.some(match => match.id === team.id)
          ) {
            return {
              workspaceId,
              preferredTeamId: team.id,
              repoIdentity: input.repoIdentity,
              resolutionSource: 'workspace' as const,
              warnings: [
                'Preferred Team and current repository RepoBinding point to different Teams; retry with an explicit teamId after choosing the intended Team.'
              ],
              candidates: [team, ...repoMatches]
            }
          }

          return {
            workspaceId,
            preferredTeamId: team.id,
            ...(input.repoIdentity === undefined ? undefined : { repoIdentity: input.repoIdentity }),
            resolutionSource: 'explicit' as const,
            warnings: [],
            candidates: [team]
          }
        }

        if (workspaceIdInput === undefined && input.repoIdentity !== undefined) {
          return yield* resolveTeamContextFromRepoBinding(actor, {
            ...(teamIdInput === undefined ? undefined : { teamId: teamIdInput }),
            repoIdentity: input.repoIdentity
          })
        }

        const workspaceId = workspaceIdInput ?? (yield* actorWorkspaceId('kitman_resolve_team_context', actor))
        const candidates = yield* listAccessibleTeams(actor, workspaceId)

        const repoMatches =
          input.repoIdentity === undefined
            ? []
            : yield* repoBindingTeamMatches(workspaceId, candidates, input.repoIdentity)

        if (input.repoIdentity !== undefined) {
          const matches = repoMatches
          const [match] = matches

          return {
            workspaceId,
            repoIdentity: input.repoIdentity,
            ...(matches.length === 1 && match !== undefined ? { preferredTeamId: match.id } : undefined),
            resolutionSource: repoResolutionSource(matches.length, true),
            warnings: repoResolutionWarnings(matches.length, true),
            candidates: matches.length === 0 ? candidates : matches
          }
        }

        return {
          workspaceId,
          resolutionSource: 'workspace' as const,
          warnings: candidates.length === 0 ? ['No accessible Teams found in the current Workspace.'] : [],
          candidates
        }
      })

    const resolveTeamContextFromRepoBinding = (
      actor: ActorContext,
      input: AgentToolCapabilityInput<'kitman_resolve_team_context'> & {
        readonly repoIdentity: NonNullable<AgentToolCapabilityInput<'kitman_resolve_team_context'>['repoIdentity']>
      }
    ) =>
      Effect.gen(function* () {
        const workspaceIds =
          input.workspaceId === undefined
            ? yield* actorWorkspaceIdsForRepoResolution('kitman_resolve_team_context', actor)
            : [input.workspaceId]

        const { candidates, matches } = yield* repoBindingTeamMatchesInWorkspaces(
          actor,
          workspaceIds,
          input.repoIdentity
        )

        const [match] = matches
        const matchedWorkspaceIds = uniqueStrings(matches.map(item => item.workspaceId))
        const selectedWorkspaceIds = matchedWorkspaceIds.length === 0 ? workspaceIds : matchedWorkspaceIds
        const selectedWorkspaceId = selectedWorkspaceIds.length === 1 ? selectedWorkspaceIds[0] : undefined

        return {
          ...(selectedWorkspaceId === undefined ? undefined : { workspaceId: selectedWorkspaceId }),
          repoIdentity: input.repoIdentity,
          ...(matches.length === 1 && match !== undefined ? { preferredTeamId: match.id } : undefined),
          resolutionSource: repoResolutionSource(matches.length, input.workspaceId !== undefined),
          warnings: [
            ...(input.teamId === undefined
              ? []
              : [`Explicit Team ${input.teamId} was not found; resolved from repository RepoBinding instead.`]),
            ...repoResolutionWarnings(matches.length, input.workspaceId !== undefined)
          ],
          candidates: matches.length === 0 ? candidates : matches
        }
      })

    const repoBindingTeamMatchesInWorkspaces = (
      actor: ActorContext,
      workspaceIds: readonly string[],
      identity: NonNullable<AgentToolCapabilityInput<'kitman_resolve_team_context'>['repoIdentity']>
    ) =>
      Effect.gen(function* () {
        const candidates: TeamReference[] = []
        const matches: TeamReference[] = []

        for (const workspaceId of workspaceIds) {
          const teams = yield* listAccessibleTeams(actor, workspaceId)
          candidates.push(...teams)
          matches.push(...(yield* repoBindingTeamMatches(workspaceId, teams, identity)))
        }

        return { candidates, matches }
      })

    const repoBindingTeamMatches = (
      workspaceId: string,
      teams: readonly TeamReference[],
      identity: NonNullable<AgentToolCapabilityInput<'kitman_resolve_team_context'>['repoIdentity']>
    ) =>
      Effect.gen(function* () {
        const bindings = yield* repoBindingService.listActive(workspaceId).pipe(Effect.mapError(toError))

        const owners = new Set(
          bindings.filter(binding => repoBindingMatchesIdentity(binding, identity)).map(binding => binding.teamId)
        )

        return teams.filter(team => owners.has(team.id))
      })

    const getAuthorizedTask = (actor: ActorContext, taskId: string) =>
      Effect.gen(function* () {
        const item = yield* taskService.get(taskId)

        yield* hideForbiddenTaskAccess(requireTeamContentAccess(actor, item))

        return item
      })

    const getTask = (actor: ActorContext, input: AgentToolCapabilityInput<'kitman_get_task'>) =>
      Effect.gen(function* () {
        const fallbackTeamId = input.teamId

        const item = yield* getAuthorizedTask(actor, input.taskId).pipe(
          Effect.catchIf(
            error => error instanceof NotFoundError && fallbackTeamId !== undefined,
            () =>
              fallbackTeamId === undefined
                ? Effect.fail(new NotFoundError('Task not found'))
                : getTaskByExactName(actor, fallbackTeamId, input.taskId)
          ),
          Effect.catchIf(
            error => error instanceof NotFoundError && fallbackTeamId === undefined && !isCanonicalId(input.taskId),
            () => getTaskByExactNameAcrossAccessibleTeams(actor, input.taskId)
          )
        )

        return { task: item }
      })

    /**
     * Feeds `take` the Team's Tasks a page at a time, most recently changed first, until `enough` or the last page.
     * The first page is the latest Tasks, which a common query fills cheaply; later pages are only those `narrow` keeps.
     */
    const scanTeamTasks = (
      teamId: string,
      take: (items: readonly Task[]) => void,
      enough: () => boolean,
      narrow: { readonly named?: string; readonly containing?: string }
    ) =>
      Effect.gen(function* () {
        let cursor: string | undefined

        do {
          const page = yield* taskService.list(teamId, {
            limit: DefaultTaskLookupLimit,
            ...(cursor === undefined ? undefined : { cursor, ...narrow })
          })

          take(page.items)
          cursor = page.nextCursor
        } while (cursor !== undefined && !enough())
      })

    const getTaskByExactNameAcrossAccessibleTeams = (actor: ActorContext, taskName: string) =>
      Effect.gen(function* () {
        const workspaceId = yield* actorWorkspaceId('kitman_get_task', actor)
        const teams = yield* listAccessibleTeams(actor, workspaceId)
        const normalizedTaskName = normalizeExactTaskName(taskName)
        const matches: Task[] = []

        // Every page of the Tasks the query narrows to: a name matched only among a Team's latest Tasks would miss older ones, and hide ambiguity.
        for (const team of teams)
          yield* scanTeamTasks(
            team.id,
            items => matches.push(...items.filter(item => namesTask(item, normalizedTaskName))),
            () => false,
            { named: taskName.trim() }
          )

        if (matches.length === 0) return yield* new NotFoundError('Task not found')

        if (matches.length > 1) {
          return yield* new InvalidAgentCapabilityArgumentsError(
            'kitman_get_task',
            `task name ${taskName} is ambiguous across accessible Teams; use the canonical taskId. Matches: ${matches.map(taskLookupLabel).join('; ')}`
          )
        }

        const [match] = matches

        if (match === undefined) return yield* new NotFoundError('Task not found')

        return match
      })

    const getTaskByExactName = (actor: ActorContext, teamId: string, taskName: string) =>
      Effect.gen(function* () {
        const team = yield* teamService.get(teamId).pipe(Effect.mapError(toError))
        yield* requireTeamContentAccess(actor, teamContent(team))

        const normalizedTaskName = normalizeExactTaskName(taskName)
        const matches: Task[] = []
        // Suggestions come from the most recently changed Tasks; matches from every page.
        let recent: readonly Task[] | undefined

        yield* scanTeamTasks(
          team.id,
          items => {
            recent ??= items
            matches.push(...items.filter(item => namesTask(item, normalizedTaskName)))
          },
          () => false,
          { named: taskName.trim() }
        )

        if (matches.length === 0) {
          const suggestions = taskLookupSuggestions(recent ?? [], normalizedTaskName)

          if (suggestions.length === 0) return yield* new NotFoundError('Task not found')

          return yield* new InvalidAgentCapabilityArgumentsError(
            'kitman_get_task',
            `no exact task match for ${taskName} in team ${team.id}; similar Tasks: ${suggestions.join('; ')}`
          )
        }

        if (matches.length > 1) {
          return yield* new InvalidAgentCapabilityArgumentsError(
            'kitman_get_task',
            `task name ${taskName} is ambiguous in team ${team.id}; use the canonical taskId`
          )
        }

        const [match] = matches

        if (match === undefined) return yield* new NotFoundError('Task not found')

        return match
      })

    const searchTasks = (actor: ActorContext, input: AgentToolCapabilityInput<'kitman_search_tasks'>) =>
      Effect.gen(function* () {
        const scope =
          input.teamId === undefined
            ? { kind: 'workspace' as const, workspaceId: yield* actorWorkspaceId('kitman_search_tasks', actor) }
            : { kind: 'team' as const, teamId: input.teamId }

        const teams =
          scope.kind === 'workspace'
            ? yield* listAccessibleTeams(actor, scope.workspaceId)
            : [yield* teamService.get(scope.teamId).pipe(Effect.mapError(toError))]

        const query = normalizedSearchQuery(input.query)
        const limit = input.limit === undefined ? DefaultSearchLimit : Number(input.limit)
        const items: Task[] = []

        for (const team of teams) {
          if (items.length >= limit) break
          yield* requireTeamContentAccess(actor, teamContent(team))

          // Pages on past a Team's latest Tasks until enough match, so older Tasks are found too.
          yield* scanTeamTasks(
            team.id,
            page =>
              items.push(...page.filter(item => matchesState(item, input.status) && matchesSearchQuery(item, query))),
            () => items.length >= limit,
            query === undefined ? {} : { containing: query }
          )
        }

        return {
          items: items.slice(0, limit),
          resolvedScope: scope,
          resolutionSource: scope.kind === 'workspace' ? 'workspace' : 'explicit',
          resolutionWarnings:
            scope.kind === 'workspace' && teams.length === 0
              ? ['No accessible Teams found in the current Workspace.']
              : []
        }
      })

    const listTaskMembers = (actor: ActorContext, input: AgentToolCapabilityInput<'kitman_list_task_members'>) =>
      Effect.gen(function* () {
        yield* getAuthorizedTask(actor, input.taskId)

        return yield* taskParticipationService.listMembers(actor, input.taskId)
      })

    const addTaskMember = (actor: ActorContext, input: AgentToolCapabilityInput<'kitman_add_task_member'>) =>
      Effect.gen(function* () {
        yield* getAuthorizedTask(actor, input.taskId)
        const member = yield* taskParticipationService.addMember(actor, input.taskId, input.member)

        return { member }
      })

    const removeTaskMember = (actor: ActorContext, input: AgentToolCapabilityInput<'kitman_remove_task_member'>) =>
      Effect.gen(function* () {
        yield* getAuthorizedTask(actor, input.taskId)

        return yield* taskParticipationService.removeMember(actor, input.taskId, input.memberId)
      })

    const listTaskDependencies = (
      actor: ActorContext,
      input: AgentToolCapabilityInput<'kitman_list_task_dependencies'>
    ) => taskDependencyService.list(actor, input.taskId)

    const getTaskExecutionRecord = (
      actor: ActorContext,
      input: AgentToolCapabilityInput<'kitman_get_task_execution_record'>
    ) =>
      Effect.gen(function* () {
        const item = yield* getAuthorizedTask(actor, input.taskId)
        const { taskId: _taskId, ...query } = input

        return yield* taskExecutionRecordService.list({ taskId: item.id, workspaceId: item.workspaceId, query })
      })

    const repositoryOwner = (
      actor: ActorContext,
      capabilityName: AgentToolCapabilityName,
      input: { readonly workspaceId?: string; readonly teamId?: string }
    ) =>
      Effect.gen(function* () {
        if (input.teamId !== undefined) {
          const team = yield* teamService.get(input.teamId, input.workspaceId).pipe(Effect.mapError(toError))
          yield* requireTeamContentAccess(actor, teamContent(team))

          return { workspaceId: team.workspaceId, teamId: team.id }
        }

        const workspaceId = input.workspaceId ?? (yield* actorWorkspaceId(capabilityName, actor))
        yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)

        return { workspaceId, teamId: undefined }
      })

    const listRepoBindings = (actor: ActorContext, input: AgentToolCapabilityInput<'kitman_list_repo_bindings'>) =>
      Effect.gen(function* () {
        const owner = yield* repositoryOwner(actor, 'kitman_list_repo_bindings', input)

        return yield* repoBindingService.list(owner.workspaceId, owner.teamId)
      })

    const createRepoBinding = (actor: ActorContext, input: AgentToolCapabilityInput<'kitman_create_repo_binding'>) =>
      Effect.gen(function* () {
        const owner = yield* repositoryOwner(actor, 'kitman_create_repo_binding', input)

        const repoBindingInput: RepoBindingCreate = {
          ...(owner.teamId === undefined ? undefined : { teamId: owner.teamId }),
          provider: input.provider,
          host: input.host,
          owner: input.owner,
          name: input.name,
          ...(input.repositoryUrl === undefined ? undefined : { repositoryUrl: input.repositoryUrl }),
          ...(input.pathPrefix === undefined ? undefined : { pathPrefix: input.pathPrefix }),
          defaultTargetBranch: input.defaultTargetBranch,
          ...(input.expectedBranch === undefined ? undefined : { expectedBranch: input.expectedBranch }),
          ...(input.expectedCommitSha === undefined ? undefined : { expectedCommitSha: input.expectedCommitSha }),
          ...(input.credentialRefs === undefined ? undefined : { credentialRefs: input.credentialRefs })
        }

        const repoBinding = yield* repoBindingService.create(owner.workspaceId, repoBindingInput, {
          changeSettings: canManageWorkspace(yield* workspaceAccess.requireWorkspaceMember(actor, owner.workspaceId))
        })

        return { repoBinding }
      })

    const listTaskThreadEntries = (
      actor: ActorContext,
      input: AgentToolCapabilityInput<'kitman_list_task_thread_entries'>
    ) => {
      const options =
        input.limit === undefined && input.cursor === undefined
          ? undefined
          : {
              ...(input.limit === undefined ? undefined : { limit: input.limit }),
              ...(input.cursor === undefined ? undefined : { cursor: input.cursor })
            }

      return taskThreadService.list(actor, input.taskId, options)
    }

    const getContextPackSnapshot = (
      actor: ActorContext,
      input: AgentToolCapabilityInput<'kitman_get_context_pack_snapshot'>
    ) => contextPackService.get(actor, input.contextPackId)

    const getLatestContextPack = (
      actor: ActorContext,
      input: AgentToolCapabilityInput<'kitman_get_latest_context_pack'>
    ) =>
      input.mode === undefined
        ? contextPackService.latest(actor, input.taskId)
        : contextPackService.latest(actor, input.taskId, { mode: input.mode })

    const getContextPackRetrievalRef = (
      actor: ActorContext,
      input: AgentToolCapabilityInput<'kitman_get_context_pack_retrieval_ref'>
    ) => contextPackService.retrieve(actor, input)

    const recordContextRelevanceFeedback = (
      actor: ActorContext,
      input: AgentToolCapabilityInput<'kitman_record_context_relevance_feedback'>
    ) => contextFeedbackService.record(actor, input)

    const listMemories = (actor: ActorContext, input: AgentToolCapabilityInput<'kitman_list_memories'>) =>
      Effect.gen(function* () {
        const workspaceId =
          input.workspaceId ??
          (yield* Effect.try({
            try: () => workspaceIdForActor('kitman_list_memories', actor),
            catch: toApiError
          }))

        const query = {
          ...(input.status === undefined ? undefined : { status: input.status }),
          ...(input.kind === undefined ? undefined : { kind: input.kind }),
          ...(input.scopeType === undefined ? undefined : { scopeType: input.scopeType }),
          ...(input.scopeId === undefined ? undefined : { scopeId: input.scopeId }),
          ...(input.limit === undefined ? undefined : { limit: input.limit })
        }

        return yield* memoryService.list(actor, workspaceId, Object.keys(query).length === 0 ? undefined : query)
      })

    const getContextPack = (actor: ActorContext, input: AgentToolCapabilityInput<'kitman_get_context_pack'>) =>
      contextPackService.generate(actor, input.taskId, { mode: input.mode ?? DefaultContextPackMode })

    const recordSessionUpdateFor = (
      actor: ActorContext,
      taskId: string,
      sessionId: string | undefined,
      updateInput: Parameters<typeof sessionService.recordUpdate>[2]
    ) =>
      Effect.gen(function* () {
        const resolvedSessionId = sessionId ?? (yield* sessionService.create(actor, taskId, {})).id
        const update = yield* sessionService.recordUpdate(actor, resolvedSessionId, updateInput)

        return { sessionId: resolvedSessionId, sessionUpdateId: update.id, kind: update.kind }
      })

    const recordSessionUpdate = (
      actor: ActorContext,
      input: AgentToolCapabilityInput<'kitman_record_session_update'>
    ) =>
      recordSessionUpdateFor(actor, input.taskId, input.sessionId, {
        kind: input.kind,
        content: input.content,
        ...(input.metadata === undefined ? undefined : { metadata: input.metadata })
      })

    const recordTaskThreadEntry = (
      actor: ActorContext,
      input: AgentToolCapabilityInput<'kitman_record_task_thread_entry'>
    ) =>
      Effect.gen(function* () {
        const entry = yield* taskThreadService.create(actor, input.taskId, {
          kind: input.kind,
          content: input.content,
          ...(input.replyToEntryId === undefined ? undefined : { replyToEntryId: input.replyToEntryId }),
          ...(input.sessionId === undefined ? undefined : { sessionId: input.sessionId }),
          ...(input.metadata === undefined ? undefined : { metadata: input.metadata })
        })

        return { threadEntryId: entry.id, kind: entry.kind }
      })

    const postTaskQuestion = (actor: ActorContext, input: AgentToolCapabilityInput<'kitman_post_task_question'>) =>
      Effect.gen(function* () {
        const entry = yield* taskThreadService.create(actor, input.taskId, {
          kind: 'question',
          content: input.content,
          ...(input.sessionId === undefined ? undefined : { sessionId: input.sessionId }),
          ...(input.metadata === undefined ? undefined : { metadata: input.metadata })
        })

        return { threadEntryId: entry.id, kind: entry.kind }
      })

    const recordDecision = (actor: ActorContext, input: AgentToolCapabilityInput<'kitman_record_decision'>) =>
      recordSessionUpdateFor(actor, input.taskId, input.sessionId, {
        kind: 'decision',
        content: input.content,
        ...(input.rationale === undefined ? undefined : { metadata: { rationale: input.rationale } })
      })

    const recordBlocker = (actor: ActorContext, input: AgentToolCapabilityInput<'kitman_record_blocker'>) =>
      recordSessionUpdateFor(actor, input.taskId, input.sessionId, {
        kind: 'blocker',
        content: input.content,
        ...(input.severity === undefined ? undefined : { metadata: { severity: input.severity } })
      })

    const linkTaskArtifact = (actor: ActorContext, input: AgentToolCapabilityInput<'kitman_link_task_artifact'>) =>
      Effect.gen(function* () {
        const result = yield* taskLinkService.create(actor, input.taskId, {
          kind: input.kind,
          url: input.url,
          ...(input.title === undefined ? undefined : { title: input.title }),
          ...(input.provider === undefined ? undefined : { provider: input.provider }),
          ...(input.externalId === undefined ? undefined : { externalId: input.externalId }),
          ...(input.metadata === undefined ? undefined : { metadata: input.metadata })
        })

        return { linkId: result.link.id, threadEntryId: result.threadEntryId }
      })

    const createTaskAssetUpload = (
      actor: ActorContext,
      input: AgentToolCapabilityInput<'kitman_create_task_asset_upload'>
    ) =>
      taskAssetService.createUpload(actor, input.taskId, {
        filename: input.filename,
        contentType: input.contentType,
        byteSize: input.byteSize,
        checksumSha256: input.checksumSha256,
        ...(input.sessionId === undefined ? undefined : { sessionId: input.sessionId }),
        ...(input.description === undefined ? undefined : { description: input.description })
      })

    const proposeMemory = (actor: ActorContext, input: AgentToolCapabilityInput<'kitman_propose_memory'>) =>
      Effect.gen(function* () {
        const workspaceId = yield* Effect.try({
          try: () => workspaceIdForActor('kitman_propose_memory', actor),
          catch: toApiError
        })

        const source =
          input.source?.sessionId === undefined
            ? {}
            : { sourceType: 'session' as const, sourceId: input.source.sessionId }

        const memory = yield* memoryService.propose(actor, workspaceId, {
          scopeType: input.scopeType,
          scopeId: input.scopeId,
          ...(input.kind === undefined ? undefined : { kind: input.kind }),
          content: input.content,
          ...(input.confidence === undefined ? undefined : { confidence: input.confidence }),
          ...source
        })

        if (memory.status === 'already_proposed') return { status: memory.status }

        return { memoryId: memory.id, status: 'proposed' as const }
      })

    const generateHandoff = (actor: ActorContext, input: AgentToolCapabilityInput<'kitman_generate_handoff'>) =>
      Effect.gen(function* () {
        const resolvedSessionId = input.sessionId ?? (yield* sessionService.create(actor, input.taskId, {})).id
        const content = handoffMarkdown(input)

        const metadata = {
          ...(input.target === undefined ? undefined : { target: input.target }),
          summary: input.summary,
          ...(input.nextSteps === undefined ? undefined : { nextSteps: input.nextSteps }),
          ...(input.openQuestions === undefined ? undefined : { openQuestions: input.openQuestions })
        }

        const update = yield* sessionService.recordUpdate(actor, resolvedSessionId, {
          kind: 'handoff',
          content,
          metadata
        })

        yield* sessionService.end(actor, resolvedSessionId, { summary: input.summary })

        return { sessionId: resolvedSessionId, sessionUpdateId: update.id, ended: true, handoffMarkdown: content }
      })

    return AgentToolService.of({
      dispatch: (actor, capabilityName, args) =>
        Effect.gen(function* () {
          if (capabilityName === 'listFeedback') {
            const input = yield* feedbackOperationArgumentsOf('listFeedback', args)

            return yield* kitmanFeedback.list(actor, input.workspaceId, input.options)
          }

          if (capabilityName === 'getFeedback') {
            const input = yield* feedbackOperationArgumentsOf('getFeedback', args)

            return yield* kitmanFeedback.get(actor, input.workspaceId, input.feedbackId)
          }

          if (capabilityName === 'draftFeedbackIdea') {
            const input = yield* feedbackOperationArgumentsOf('draftFeedbackIdea', args)

            return yield* kitmanFeedback.draftIdea(actor, input.workspaceId, input.input)
          }

          if (capabilityName === 'prepareFeedbackBug') {
            const input = yield* feedbackOperationArgumentsOf('prepareFeedbackBug', args)

            return yield* kitmanFeedback.prepareBug(actor, input.workspaceId, input.input)
          }

          if (capabilityName === 'confirmFeedbackQuestion') {
            const input = yield* feedbackOperationArgumentsOf('confirmFeedbackQuestion', args)

            return yield* kitmanFeedback.confirmQuestion(actor, input.workspaceId, input.draftId, input.input)
          }

          if (capabilityName === 'resolveFeedback') {
            const input = yield* feedbackOperationArgumentsOf('resolveFeedback', args)

            return yield* kitmanFeedback.resolve(actor, input.taskId, input.input)
          }

          if (!isAgentToolCapabilityName(capabilityName)) {
            return yield* new UnsupportedAgentCapabilityError(capabilityName)
          }

          if (capabilityName === 'kitman_resolve_team_context') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_resolve_team_context', args)

            return yield* resolveTeamContext(actor, input)
          }

          if (capabilityName === 'kitman_list_accessible_teams') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_list_accessible_teams', args)

            const workspaceId = input.workspaceId ?? (yield* actorWorkspaceId('kitman_list_accessible_teams', actor))

            const items = yield* listAccessibleTeams(actor, workspaceId)

            return { items }
          }

          if (capabilityName === 'kitman_get_task') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_get_task', args)

            return yield* getTask(actor, input)
          }

          if (capabilityName === 'kitman_search_tasks') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_search_tasks', args)

            return yield* searchTasks(actor, input)
          }

          if (capabilityName === 'kitman_list_task_dependencies') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_list_task_dependencies', args)

            return yield* listTaskDependencies(actor, input)
          }

          if (capabilityName === 'kitman_list_repo_bindings') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_list_repo_bindings', args)

            return yield* listRepoBindings(actor, input)
          }

          if (capabilityName === 'kitman_create_repo_binding') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_create_repo_binding', args)

            return yield* createRepoBinding(actor, input)
          }

          if (capabilityName === 'kitman_list_task_members') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_list_task_members', args)

            return yield* listTaskMembers(actor, input)
          }

          if (capabilityName === 'kitman_add_task_member') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_add_task_member', args)

            return yield* addTaskMember(actor, input)
          }

          if (capabilityName === 'kitman_remove_task_member') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_remove_task_member', args)

            return yield* removeTaskMember(actor, input)
          }

          if (capabilityName === 'kitman_list_task_thread_entries') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_list_task_thread_entries', args)

            return yield* listTaskThreadEntries(actor, input)
          }

          if (capabilityName === 'kitman_list_task_sessions') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_list_task_sessions', args)

            return yield* sessionService.list(actor, input.taskId)
          }

          if (capabilityName === 'kitman_get_session') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_get_session', args)
            const session = yield* sessionService.get(actor, input.sessionId)

            return { session }
          }

          if (capabilityName === 'kitman_list_session_updates') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_list_session_updates', args)

            return yield* sessionService.listUpdates(actor, input.sessionId)
          }

          if (capabilityName === 'kitman_get_context_pack_snapshot') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_get_context_pack_snapshot', args)

            return yield* getContextPackSnapshot(actor, input)
          }

          if (capabilityName === 'kitman_get_latest_context_pack') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_get_latest_context_pack', args)

            return yield* getLatestContextPack(actor, input)
          }

          if (capabilityName === 'kitman_get_context_pack_retrieval_ref') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_get_context_pack_retrieval_ref', args)

            return yield* getContextPackRetrievalRef(actor, input)
          }

          if (capabilityName === 'kitman_record_context_relevance_feedback') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_record_context_relevance_feedback', args)

            return yield* recordContextRelevanceFeedback(actor, input)
          }

          if (capabilityName === 'kitman_get_task_execution_record') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_get_task_execution_record', args)

            return yield* getTaskExecutionRecord(actor, input)
          }

          if (capabilityName === 'kitman_list_memories') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_list_memories', args)

            return yield* listMemories(actor, input)
          }

          if (capabilityName === 'kitman_get_memory') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_get_memory', args)
            const memory = yield* memoryService.get(actor, input.memoryId)

            return { memory }
          }

          if (capabilityName === 'kitman_get_context_pack') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_get_context_pack', args)

            return yield* getContextPack(actor, input)
          }

          if (capabilityName === 'kitman_record_session_update') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_record_session_update', args)

            return yield* recordSessionUpdate(actor, input)
          }

          if (capabilityName === 'kitman_record_task_thread_entry') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_record_task_thread_entry', args)

            return yield* recordTaskThreadEntry(actor, input)
          }

          if (capabilityName === 'kitman_post_task_question') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_post_task_question', args)

            return yield* postTaskQuestion(actor, input)
          }

          if (capabilityName === 'kitman_record_decision') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_record_decision', args)

            return yield* recordDecision(actor, input)
          }

          if (capabilityName === 'kitman_record_blocker') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_record_blocker', args)

            return yield* recordBlocker(actor, input)
          }

          if (capabilityName === 'kitman_link_task_artifact') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_link_task_artifact', args)

            return yield* linkTaskArtifact(actor, input)
          }

          if (capabilityName === 'kitman_create_task_asset_upload') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_create_task_asset_upload', args)

            return yield* createTaskAssetUpload(actor, input)
          }

          if (capabilityName === 'kitman_complete_task_asset_upload') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_complete_task_asset_upload', args)

            return yield* taskAssetService.complete(actor, input.assetId)
          }

          if (capabilityName === 'kitman_get_task_asset_download_url') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_get_task_asset_download_url', args)

            return yield* taskAssetService.getDownloadUrl(actor, input.assetId)
          }

          if (capabilityName === 'kitman_delete_task_asset') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_delete_task_asset', args)

            return yield* taskAssetService.delete(actor, input.assetId, { requireCreatedByActor: true })
          }

          if (capabilityName === 'kitman_propose_memory') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_propose_memory', args)

            return yield* proposeMemory(actor, input)
          }

          if (capabilityName === 'kitman_generate_handoff') {
            const input = yield* validateAgentToolArgumentsEffect('kitman_generate_handoff', args)

            return yield* generateHandoff(actor, input)
          }

          // Every known capability returns above, so validation rejects whatever reaches this point.
          return yield* validateAgentToolArgumentsEffect(capabilityName, args)
        }).pipe(Effect.provideService(TeamReader, teamReaderOf(actor)))
    })
  })
)
