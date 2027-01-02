import { currentDate } from './clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  decideTask,
  evolveTask,
  type LastMember,
  membersWithout,
  InvalidPlannedVersion,
  isPlannedVersion,
  GateInMilestone,
  GateTaskNotAllowed,
  GateTaskNotInMission,
  MissionNotDone,
  MissionNotActive,
  TaskId,
  PlannedVersionNotAllowed,
  LeadTransferNotAllowed,
  TargetDateMoveRefused,
  Mission,
  MissionChanged,
  MissionId,
  MissionName,
  MissionNotFound,
  missionProgress,
  MissionProjectedStatus,
  MissionStatus,
  MemberNotInWorkspace,
  Milestone,
  MilestoneId,
  MilestoneName,
  MilestoneNotInMission,
  newestFirst,
  DraftNotFound,
  Drafter,
  NoDraftRecipient,
  PeopleOnly,
  PlanTask,
  MissionHealth,
  missionHealth,
  MissionUpdate,
  MissionUpdateDraft,
  MissionUpdateId,
  MissionUpdateNote,
  WrittenFrom,
  AutoPosted,
  AutoPostNotAllowed,
  MissionPmPostGrant,
  DeliveryGrantNotAllowed,
  deliveryGrantProblem,
  InvalidDeliveryGrant,
  isLiveDeliveryGrant,
  MissionDeliveryCeiling,
  MissionDeliveryGrant,
  MissionDeliveryGrantAct,
  missionEndedReason,
  namedDeployTargets,
  Progress,
  TargetDate,
  TeamId,
  UserId,
  Visibility,
  VisionId,
  withVisibility,
  type Actor,
  type Task,
  type Team,
  allCatalogMeasures,
  sameMembers
} from '../domain'
import { Notifications } from './inbox'
import {
  AuditLog,
  CatalogMeasures,
  Ids,
  MissionCompletion,
  MissionEvents,
  MissionRepository,
  MissionStatuses,
  LabelRepository,
  TaskTypeRepository,
  TaskEventSink,
  TaskRepository,
  TeamDirectory,
  TeamRepository,
  VisionRepository,
  WorkTransaction,
  type DecisionThroughAgent
} from './ports'
import { TaskView, taskView, taskViewFacts } from './task-queries'

export const MilestoneView = Schema.Struct({
  id: MilestoneId,
  name: Schema.String,
  position: Schema.Int,
  targetDate: Schema.optionalKey(Schema.String)
})

/** A Vision the Project served until it could serve only one. */
export const RemovedVisionLinkView = Schema.Struct({
  projectId: MissionId,
  projectName: Schema.String,
  visionId: VisionId,
  visionName: Schema.String,
  linkedAt: Schema.String,
  removedAt: Schema.String
})

export type RemovedVisionLinkView = typeof RemovedVisionLinkView.Type

export const MissionView = Schema.Struct({
  id: MissionId,
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  leadId: Schema.optionalKey(UserId),
  status: MissionStatus,
  targetDate: Schema.optionalKey(Schema.String),
  /** The full semver version its Releases cut under the mission-version Version Scheme; left out when it has none. */
  plannedVersion: Schema.optionalKey(Schema.String),
  promise: Schema.optionalKey(Schema.String),
  /** Left out when it has none, or the reader cannot see its Team. */
  gateTaskId: Schema.optionalKey(TaskId),
  /** The accepted mission Proposal revision whose scope, rationale and Team it was created from. */
  proposal: Schema.optionalKey(Schema.Struct({ id: Schema.String, revision: Schema.Int })),
  milestones: Schema.Array(MilestoneView),
  progress: Progress,
  /** Left out while the Project has no Update. */
  health: Schema.optionalKey(MissionHealth),
  projectedStatus: MissionProjectedStatus,
  /** The Teams whose Tasks it holds. */
  teams: Schema.Array(Schema.Struct({ id: TeamId, key: Schema.String, name: Schema.String })),
  /** The one Vision it serves; left out when it serves none, or one the reader cannot see. */
  visionId: Schema.optionalKey(VisionId),
  /** Only those whose Vision the reader can also see. */
  removedVisionLinks: Schema.Array(RemovedVisionLinkView),
  visibility: Visibility,
  memberIds: Schema.Array(UserId),
  revision: Schema.Int
})

export type MissionView = typeof MissionView.Type

export const MissionUpdateView = Schema.Struct({
  id: MissionUpdateId,
  projectId: MissionId,
  /** Who posted it: its approver, or for an auto-posted Update the person who allowed auto-post; draftedBy names the PM. */
  authorId: UserId,
  draftedBy: Drafter,
  /** Unset when it posted without approval under the Mission's auto-post grant. */
  approvedBy: Schema.optionalKey(UserId),
  /** The grant it posted under without approval, and who gave it. */
  autoPosted: Schema.optionalKey(AutoPosted),
  health: MissionHealth,
  note: Schema.String,
  postedAt: Schema.String
})

export type MissionUpdateView = typeof MissionUpdateView.Type

/** Newest first. */
export const MissionUpdateList = Schema.Struct({ items: Schema.Array(MissionUpdateView) })

export type MissionUpdateList = typeof MissionUpdateList.Type

export const MissionUpdatePost = Schema.Struct({ health: MissionHealth, note: MissionUpdateNote })

export const MissionUpdateDraftView = Schema.Struct({
  id: MissionUpdateId,
  projectId: MissionId,
  addresseeId: UserId,
  draftedBy: Drafter,
  draftKey: Schema.String,
  health: MissionHealth,
  note: Schema.String,
  writtenFrom: WrittenFrom,
  draftedAt: Schema.String,
  /** Set when the draft under this key was already posted. */
  postedAt: Schema.optionalKey(Schema.String),
  /** Set when it posted at once under the Mission's auto-post grant. */
  autoPosted: Schema.optionalKey(AutoPosted)
})

export type MissionUpdateDraftView = typeof MissionUpdateDraftView.Type

/** Whether the Mission's PM posts its Updates without approval, and who allowed it. */
export const MissionAutoPostView = Schema.Struct({
  projectId: MissionId,
  on: Schema.Boolean,
  grantId: Schema.optionalKey(Schema.String),
  grantedBy: Schema.optionalKey(UserId),
  grantedAt: Schema.optionalKey(Schema.String)
})

export type MissionAutoPostView = typeof MissionAutoPostView.Type

export const MissionAutoPostSet = Schema.Struct({ on: Schema.Boolean })

/** What the Mission's PM may deliver without asking, and who allowed it; inactive once revoked, expired or ended. */
export const MissionDeliveryGrantView = Schema.Union([
  Schema.Struct({
    active: Schema.Literal(true),
    grantId: Schema.String,
    ceiling: MissionDeliveryCeiling,
    /** Empty unless `ceiling` is `deploy`. */
    deployTargets: Schema.Array(Schema.String),
    grantedBy: UserId,
    grantedAt: Schema.String,
    /** Left out when it does not expire. */
    expiresAt: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({ active: Schema.Literal(false) })
])

export type MissionDeliveryGrantView = typeof MissionDeliveryGrantView.Type

export const MissionDeliveryGrantSet = Schema.Struct({
  ceiling: MissionDeliveryCeiling,
  /** The Deploy targets it covers: at least one with `deploy`, none otherwise. */
  deployTargets: Schema.optionalKey(Schema.Array(Schema.String)),
  /** When it stops applying, later than now; left out, it does not expire. */
  expiresAt: Schema.optionalKey(Schema.DateFromString)
})

const { projectId: _projectId, actedAt: _actedAt, updatedAt: _updatedAt, ...actFields } = MissionDeliveryGrantAct.fields

export const MissionDeliveryGrantActView = Schema.Struct({
  ...actFields,
  actedAt: Schema.String,
  /** When its outcome last changed. */
  updatedAt: Schema.String
})

export type MissionDeliveryGrantActView = typeof MissionDeliveryGrantActView.Type

export const MissionDeliveryGrantActList = Schema.Struct({
  items: Schema.Array(MissionDeliveryGrantActView),
  nextCursor: Schema.optionalKey(Schema.String)
})

export type MissionDeliveryGrantActList = typeof MissionDeliveryGrantActList.Type

/** The drafts waiting for the viewer, oldest first. */
export const MissionUpdateDraftList = Schema.Struct({ items: Schema.Array(MissionUpdateDraftView) })

export type MissionUpdateDraftList = typeof MissionUpdateDraftList.Type

/** A draft Update; `draftKey` is stable for one draft, such as the Event it answers. */
export const MissionUpdateDraftCreate = Schema.Struct({
  draftKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  health: MissionHealth,
  note: MissionUpdateNote,
  writtenFrom: WrittenFrom
})

export const MissionList = Schema.Struct({ items: Schema.Array(MissionView) })

export type MissionList = typeof MissionList.Type

export const MissionProgressView = Schema.Struct({
  overall: Progress,
  milestones: Schema.Array(Schema.Struct({ milestoneId: MilestoneId, ...Progress.fields })),
  teams: Schema.Array(Schema.Struct({ teamId: TeamId, name: Schema.String, ...Progress.fields }))
})

export type MissionProgressView = typeof MissionProgressView.Type

export const MissionTaskList = Schema.Struct({ items: Schema.Array(TaskView) })

export type MissionTaskList = typeof MissionTaskList.Type

/** A new Project: planned, and owned by its creator, unless it says otherwise. */
export const MissionCreate = Schema.Struct({
  name: MissionName,
  description: Schema.optionalKey(Schema.String),
  leadId: Schema.optionalKey(UserId),
  status: Schema.optionalKey(MissionStatus),
  targetDate: Schema.optionalKey(TargetDate),
  /** What it promises, as a Task's Promise is written. Only its lead or a Workspace admin sets it. */
  promise: Schema.optionalKey(Schema.String),
  /** Always refused at creation, since a new Mission has no Task yet. */
  gateTaskId: Schema.optionalKey(TaskId)
})

/** A change to a Project; an empty description, or a null lead or target date, removes it. Only a person may change its visibility. */
export const MissionEdit = Schema.Struct({
  name: Schema.optionalKey(MissionName),
  description: Schema.optionalKey(Schema.String),
  leadId: Schema.optionalKey(Schema.NullOr(UserId)),
  status: Schema.optionalKey(MissionStatus),
  targetDate: Schema.optionalKey(Schema.NullOr(TargetDate)),
  /** A full semver version with an optional leading `v`; null removes it. Only the lead or a Workspace admin sets it. */
  plannedVersion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** What it promises; empty or null removes it. Only the lead or a Workspace admin sets it. */
  promise: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * A Task in the Mission, the gate of no other; null removes it. Only the lead or a Workspace admin sets it. Setting
   * `status` to completed is refused with MissionNotDone while a gated Mission's done-when does not hold.
   */
  gateTaskId: Schema.optionalKey(Schema.NullOr(TaskId)),
  visibility: Schema.optionalKey(Visibility)
})

/** A person invited to, or leaving, a Project or Vision. */
export const Member = Schema.Struct({ userId: UserId })

export const MilestoneCreate = Schema.Struct({
  name: MilestoneName,
  targetDate: Schema.optionalKey(TargetDate)
})

/** A change to a Milestone; a null target date removes it. */
export const MilestoneUpdate = Schema.Struct({
  name: Schema.optionalKey(MilestoneName),
  targetDate: Schema.optionalKey(Schema.NullOr(TargetDate))
})

/** The Milestones in their new order; any left out follow in the order they had. */
export const MilestoneOrder = Schema.Struct({ milestoneIds: Schema.Array(MilestoneId) })

const none: Progress = { completed: 0, total: 0 }

type Standing = {
  readonly progress: Progress
  readonly health?: MissionHealth | undefined
  readonly projectedStatus: MissionProjectedStatus
  readonly teams: MissionView['teams']
  readonly visionId?: VisionId | undefined
  /** Left out when the reader cannot see the gate Task's Team. */
  readonly gateTaskId?: TaskId | undefined
  readonly removedVisionLinks: readonly RemovedVisionLinkView[]
}

const milestoneView = (milestone: Milestone) => ({
  id: milestone.id,
  name: milestone.name,
  position: milestone.position,
  ...(milestone.targetDate === undefined ? undefined : { targetDate: milestone.targetDate })
})

export const missionView = (
  project: Mission,
  { progress, health, projectedStatus, teams, visionId, gateTaskId, removedVisionLinks }: Standing
): MissionView => ({
  id: project.id,
  name: project.name,
  ...(project.description === undefined ? undefined : { description: project.description }),
  ...(project.leadId === undefined ? undefined : { leadId: project.leadId }),
  status: project.status,
  ...(project.targetDate === undefined ? undefined : { targetDate: project.targetDate }),
  ...(project.plannedVersion === undefined ? undefined : { plannedVersion: project.plannedVersion }),
  ...(project.promise === undefined ? undefined : { promise: project.promise }),
  ...(gateTaskId === undefined ? undefined : { gateTaskId }),
  ...(project.proposal === undefined ? undefined : { proposal: project.proposal }),
  milestones: project.milestones.map(milestoneView),
  progress,
  ...(health === undefined ? undefined : { health }),
  projectedStatus,
  teams,
  ...(visionId === undefined ? undefined : { visionId }),
  removedVisionLinks,
  visibility: project.visibility,
  memberIds: project.memberIds,
  revision: project.revision
})

/** The Workspace's removed Vision links the reader can see both sides of. */
export const removedVisionLinksOf = (visions: typeof VisionRepository.Service, workspaceId: string) =>
  Effect.map(visions.removedLinks(workspaceId), links =>
    links.map((link): RemovedVisionLinkView => ({
      ...link,
      linkedAt: link.linkedAt.toISOString(),
      removedAt: link.removedAt.toISOString()
    }))
  )

const draftView = (draft: MissionUpdateDraft, postedAt?: Date, autoPosted?: AutoPosted): MissionUpdateDraftView => ({
  id: draft.id,
  projectId: draft.projectId,
  addresseeId: draft.addresseeId,
  draftedBy: draft.drafter,
  draftKey: draft.draftKey,
  health: draft.health,
  note: draft.note,
  writtenFrom: draft.writtenFrom,
  draftedAt: draft.draftedAt.toISOString(),
  ...(postedAt === undefined ? undefined : { postedAt: postedAt.toISOString() }),
  ...(autoPosted === undefined ? undefined : { autoPosted })
})

const updateView = (update: MissionUpdate): MissionUpdateView => ({
  id: update.id,
  projectId: update.projectId,
  authorId: update.authorId,
  draftedBy: update.drafter,
  ...(update.autoPosted === undefined ? { approvedBy: update.authorId } : { autoPosted: update.autoPosted }),
  health: update.health,
  note: update.note,
  postedAt: update.postedAt.toISOString()
})

const autoPostView = (projectId: MissionId, grant: MissionPmPostGrant | undefined): MissionAutoPostView =>
  grant === undefined
    ? { projectId, on: false }
    : { projectId, on: true, grantId: grant.id, grantedBy: grant.grantedBy, grantedAt: grant.grantedAt.toISOString() }

const deliveryGrantView = (grant: MissionDeliveryGrant): MissionDeliveryGrantView => ({
  active: true,
  grantId: grant.id,
  ceiling: grant.ceiling,
  deployTargets: grant.deployTargets,
  grantedBy: grant.grantedBy,
  grantedAt: grant.grantedAt.toISOString(),
  ...(grant.expiresAt === undefined ? undefined : { expiresAt: grant.expiresAt.toISOString() })
})

const noDeliveryGrant: MissionDeliveryGrantView = { active: false }

const deliveryGrantActView = (recorded: MissionDeliveryGrantAct): MissionDeliveryGrantActView => {
  const { projectId: _, actedAt, updatedAt, ...act } = recorded

  return { ...act, actedAt: actedAt.toISOString(), updatedAt: updatedAt.toISOString() }
}

const deliveryGrantActsPage = 50

type InWorkspace = { readonly workspaceId: string }

type OfProject = InWorkspace & { readonly projectId: MissionId }

type ByActor = { readonly actor: Actor }

/** A change by the person `actor` names; `through` when their own agent carried it out for them. */
type ByPerson = ByActor & { readonly through?: DecisionThroughAgent | undefined }

type OfMilestone = OfProject & { readonly milestoneId: MilestoneId }

type OfDraft = OfProject & { readonly draftId: MissionUpdateId }

type ProjectError = MissionNotFound | MissionChanged

export class MissionQueries extends Context.Service<
  MissionQueries,
  {
    readonly list: (input: InWorkspace) => Effect.Effect<MissionList>
    readonly get: (input: OfProject) => Effect.Effect<MissionView, MissionNotFound>
    readonly progress: (input: OfProject) => Effect.Effect<MissionProgressView, MissionNotFound>
    readonly tasks: (input: OfProject) => Effect.Effect<MissionTaskList, MissionNotFound>
    readonly updates: (input: OfProject) => Effect.Effect<MissionUpdateList, MissionNotFound>
    readonly drafts: (
      input: OfProject & { readonly addresseeId: UserId }
    ) => Effect.Effect<MissionUpdateDraftList, MissionNotFound>
    readonly autoPost: (input: OfProject) => Effect.Effect<MissionAutoPostView, MissionNotFound>
    readonly deliveryGrant: (input: OfProject) => Effect.Effect<MissionDeliveryGrantView, MissionNotFound>
    /** The acts under any grant the Mission has had, newest first, `limit` (50) a page. */
    readonly deliveryGrantActs: (
      input: OfProject & { readonly limit?: number; readonly cursor?: string }
    ) => Effect.Effect<MissionDeliveryGrantActList, MissionNotFound>
  }
>()('@kitman/tasks/ProjectQueries') {}

export class MissionCommands extends Context.Service<
  MissionCommands,
  {
    readonly create: (
      input: InWorkspace & ByActor & typeof MissionCreate.Type
    ) => Effect.Effect<MissionView, MemberNotInWorkspace | GateTaskNotAllowed | GateTaskNotInMission | GateInMilestone>
    readonly update: (
      input: OfProject &
        ByActor &
        typeof MissionEdit.Type & {
          /** Refuses the edit unless this is still the target date and the actor is its lead or a Workspace admin. */
          readonly targetDateAsked?: string
        }
    ) => Effect.Effect<
      MissionView,
      | ProjectError
      | MemberNotInWorkspace
      | PeopleOnly
      | InvalidPlannedVersion
      | PlannedVersionNotAllowed
      | GateTaskNotAllowed
      | GateTaskNotInMission
      | GateInMilestone
      | MissionNotDone
      | MissionNotActive
      | LeadTransferNotAllowed
      | TargetDateMoveRefused
    >
    readonly addMember: (
      input: OfProject & ByActor & typeof Member.Type
    ) => Effect.Effect<MissionView, ProjectError | MemberNotInWorkspace>
    /** A private Project keeps its last member. */
    readonly removeMember: (
      input: OfProject & ByActor & typeof Member.Type
    ) => Effect.Effect<MissionView, ProjectError | LastMember>
    /** For people only, who must be in the Workspace; nobody is notified. */
    readonly postUpdate: (
      input: OfProject & ByActor & typeof MissionUpdatePost.Type
    ) => Effect.Effect<MissionUpdateView, MissionNotFound | PeopleOnly | MemberNotInWorkspace>
    /**
     * Drafts an Update into the Inbox of the first of the Mission's lead, its Vision's owner and the Run's Delivery
     * Owner who can see it. A draft under an existing `draftKey` is that one, posted or not; a newer one from the same
     * Run replaces that Run's unposted draft.
     */
    readonly draftUpdate: (
      input: OfProject &
        ByActor &
        typeof MissionUpdateDraftCreate.Type & {
          readonly runId?: string
          /** The agent that drafts it, shown as its drafter. */
          readonly agent?: string
          readonly deliveryOwnerId?: UserId
        }
    ) => Effect.Effect<MissionUpdateDraftView, MissionNotFound | NoDraftRecipient>
    /** For its addressee, or a Workspace admin who can see the Mission, in person; the draft becomes the latest Update. */
    readonly postDraft: (
      input: OfDraft & ByActor & typeof MissionUpdatePost.Type
    ) => Effect.Effect<MissionUpdateView, MissionNotFound | DraftNotFound | PeopleOnly>
    /** For its addressee, or a Workspace admin who can see the Mission, in person. */
    readonly discardDraft: (
      input: OfDraft & ByActor
    ) => Effect.Effect<void, MissionNotFound | DraftNotFound | PeopleOnly>
    /**
     * Lets the Mission's current PM Runs post their drafts at once, or makes them wait for approval again. For its lead
     * or a Workspace admin who can see it, in person; revoking leaves posted Updates as they are.
     */
    readonly setAutoPost: (
      input: OfProject & ByActor & typeof MissionAutoPostSet.Type
    ) => Effect.Effect<MissionAutoPostView, MissionNotFound | PeopleOnly | AutoPostNotAllowed>
    /**
     * Lets the Mission's PM merge, tag or deploy its work up to a ceiling without asking, replacing the grant it has.
     * For its lead or a Workspace admin who can see it, while the Mission has not ended.
     */
    readonly setDeliveryGrant: (
      input: OfProject & ByPerson & typeof MissionDeliveryGrantSet.Type
    ) => Effect.Effect<
      MissionDeliveryGrantView,
      MissionNotFound | PeopleOnly | DeliveryGrantNotAllowed | InvalidDeliveryGrant
    >
    /** Ends the Mission's delivery grant, if it has one, for those who may give it. */
    readonly revokeDeliveryGrant: (
      input: OfProject & ByPerson
    ) => Effect.Effect<MissionDeliveryGrantView, MissionNotFound | PeopleOnly | DeliveryGrantNotAllowed>
    /** Readdresses the drafts waiting for a person who leaves the Workspace, or every Workspace when none is given, and ends the auto-post and delivery grants of the Missions they lead. */
    readonly releaseAddressee: (input: {
      readonly userId: UserId
      readonly workspaceId?: string
    }) => Effect.Effect<void>
    /** Deletes the Project and takes its Tasks out of it, with history. */
    readonly delete: (input: OfProject & ByActor) => Effect.Effect<void, MissionNotFound>
    readonly addMilestone: (
      input: OfProject & ByActor & typeof MilestoneCreate.Type
    ) => Effect.Effect<MissionView, ProjectError>
    readonly updateMilestone: (
      input: OfMilestone & ByActor & typeof MilestoneUpdate.Type
    ) => Effect.Effect<MissionView, ProjectError | MilestoneNotInMission>
    readonly reorderMilestones: (
      input: OfProject & ByActor & typeof MilestoneOrder.Type
    ) => Effect.Effect<MissionView, ProjectError | MilestoneNotInMission>
    /** Deletes the Milestone and takes its Tasks out of it, with history. */
    readonly deleteMilestone: (
      input: OfMilestone & ByActor
    ) => Effect.Effect<MissionView, ProjectError | MilestoneNotInMission>
  }
>()('@kitman/tasks/ProjectCommands') {}

const projectWith = (project: Mission, memberIds: readonly UserId[]) => {
  const { memberIds: _, ...rest } = project

  return new Mission({ ...rest, memberIds })
}

const projectIn = (missions: typeof MissionRepository.Service, workspaceId: string, projectId: MissionId) =>
  Effect.flatMap(missions.find(projectId), found =>
    Option.isSome(found) && found.value.workspaceId === workspaceId
      ? Effect.succeed(found.value)
      : Effect.fail(new MissionNotFound({ projectId }))
  )

export const progressOf = (missions: typeof MissionRepository.Service, workspaceId: string) =>
  Effect.map(
    missions.plannedTasks(workspaceId),
    planned => (project: Mission) =>
      missionProgress(
        project.milestones.map(milestone => milestone.id),
        planned.filter(task => task.projectId === project.id)
      )
  )

export const healthOf = (missions: typeof MissionRepository.Service, workspaceId: string) =>
  Effect.map(
    missions.updatesIn(workspaceId),
    updates => (projectId: MissionId) => missionHealth(updates.filter(update => update.projectId === projectId))
  )

const viewsIn = (
  missions: typeof MissionRepository.Service,
  teams: typeof TeamRepository.Service,
  visions: typeof VisionRepository.Service,
  tasks: typeof TaskRepository.Service,
  statuses: typeof MissionStatuses.Service,
  workspaceId: string,
  projects: readonly Mission[]
) =>
  Effect.map(
    Effect.all(
      [
        progressOf(missions, workspaceId),
        healthOf(missions, workspaceId),
        teams.inWorkspace(workspaceId),
        visions.links(workspaceId),
        removedVisionLinksOf(visions, workspaceId),
        tasks.findAll(projects.flatMap(project => (project.gateTaskId === undefined ? [] : [project.gateTaskId]))),
        statuses.of(projects)
      ],
      { concurrency: 'unbounded' }
    ),
    ([progress, health, found, links, removed, gates, statusOf]) => {
      const byId = new Map(found.map(team => [team.id, team]))
      const visionOf = new Map(links.map(link => [link.projectId, link.visionId]))
      const readableGates = new Set(gates.map(gate => gate.id))

      return (project: Mission) => {
        const tally = progress(project)

        return missionView(project, {
          progress: tally.overall,
          health: health(project.id),
          projectedStatus: statusOf(project),
          visionId: visionOf.get(project.id),
          gateTaskId:
            project.gateTaskId !== undefined && readableGates.has(project.gateTaskId) ? project.gateTaskId : undefined,
          removedVisionLinks: removed.filter(link => link.projectId === project.id),
          teams: tally.teams.flatMap(({ teamId }) => {
            const team = byId.get(TeamId.make(teamId))

            return team === undefined ? [] : [{ id: team.id, key: team.key, name: team.name }]
          })
        })
      }
    }
  )

export const MissionQueriesLive = Layer.effect(
  MissionQueries,
  Effect.gen(function* () {
    const missions = yield* MissionRepository
    const tasks = yield* TaskRepository
    const teams = yield* TeamRepository
    const visions = yield* VisionRepository
    const statuses = yield* MissionStatuses
    const labels = yield* LabelRepository
    const taskTypes = yield* TaskTypeRepository
    const viewFactsOf = yield* taskViewFacts

    return MissionQueries.of({
      list: Effect.fn('ProjectQueries.list')(function* (input) {
        const found = yield* missions.inWorkspace(input.workspaceId)
        const view = yield* viewsIn(missions, teams, visions, tasks, statuses, input.workspaceId, found)

        return { items: found.map(view) }
      }),
      get: Effect.fn('ProjectQueries.get')(function* (input) {
        const project = yield* projectIn(missions, input.workspaceId, input.projectId)

        return (yield* viewsIn(missions, teams, visions, tasks, statuses, input.workspaceId, [project]))(project)
      }),
      progress: Effect.fn('ProjectQueries.progress')(function* (input) {
        const project = yield* projectIn(missions, input.workspaceId, input.projectId)
        const progress = (yield* progressOf(missions, input.workspaceId))(project)
        const names = new Map((yield* teams.inWorkspace(input.workspaceId)).map(team => [team.id, team.name]))

        return {
          ...progress,
          teams: progress.teams.map(team => ({
            ...team,
            teamId: TeamId.make(team.teamId),
            name: names.get(TeamId.make(team.teamId)) ?? ''
          }))
        }
      }),
      tasks: Effect.fn('ProjectQueries.tasks')(function* (input) {
        const project = yield* projectIn(missions, input.workspaceId, input.projectId)
        const teamsById = new Map((yield* teams.inWorkspace(input.workspaceId)).map(team => [team.id, team]))

        const names = {
          labels: new Map((yield* labels.inWorkspace(input.workspaceId)).map(label => [label.id, label])),
          types: new Map((yield* taskTypes.inWorkspace(input.workspaceId)).map(type => [type.id, type])),
          hiddenProjects: new Set<string>()
        }

        const found = yield* tasks.ofProject(project.id)
        const facts = yield* viewFactsOf(found.map(task => task.id))

        return {
          items: yield* Effect.forEach(found, task => {
            const team = teamsById.get(task.teamId)

            return team === undefined
              ? Effect.die(`Task ${task.id} has no Team`)
              : Effect.succeed(taskView(team, task, names, facts))
          })
        }
      }),
      updates: Effect.fn('ProjectQueries.updates')(function* (input) {
        const project = yield* projectIn(missions, input.workspaceId, input.projectId)

        return { items: (yield* missions.updatesOf(project.id)).toSorted(newestFirst).map(updateView) }
      }),
      drafts: Effect.fn('ProjectQueries.drafts')(function* (input) {
        const project = yield* projectIn(missions, input.workspaceId, input.projectId)

        return { items: (yield* missions.draftsOf(project.id, input.addresseeId)).map(draft => draftView(draft)) }
      }),
      autoPost: Effect.fn('ProjectQueries.autoPost')(function* (input) {
        const project = yield* projectIn(missions, input.workspaceId, input.projectId)

        return autoPostView(project.id, Option.getOrUndefined(yield* missions.activeAutoPost(project.id)))
      }),
      deliveryGrant: Effect.fn('ProjectQueries.deliveryGrant')(function* (input) {
        const project = yield* projectIn(missions, input.workspaceId, input.projectId)
        const grant = Option.getOrUndefined(yield* missions.unrevokedDeliveryGrant(project.id))

        return grant !== undefined && isLiveDeliveryGrant(grant, project.status, yield* currentDate)
          ? deliveryGrantView(grant)
          : noDeliveryGrant
      }),
      deliveryGrantActs: Effect.fn('ProjectQueries.deliveryGrantActs')(function* (input) {
        const project = yield* projectIn(missions, input.workspaceId, input.projectId)

        const page = yield* missions.deliveryGrantActs(project.id, {
          limit: input.limit ?? deliveryGrantActsPage,
          cursor: input.cursor
        })

        return { ...page, items: page.items.map(deliveryGrantActView) }
      })
    })
  })
)

export const MissionCommandsLive = Layer.effect(
  MissionCommands,
  Effect.gen(function* () {
    const missions = yield* MissionRepository
    const tasks = yield* TaskRepository
    const teams = yield* TeamRepository
    const visions = yield* VisionRepository
    const statuses = yield* MissionStatuses
    const directory = yield* TeamDirectory
    const sink = yield* TaskEventSink
    const catalog = yield* CatalogMeasures
    const transaction = yield* WorkTransaction
    const ids = yield* Ids
    const audit = yield* AuditLog
    const notifications = yield* Notifications
    const completion = yield* MissionCompletion
    const missionEvents = yield* MissionEvents

    const recorded = (input: InWorkspace & ByActor, verb: string, projectId: MissionId) =>
      audit.record({
        workspaceId: input.workspaceId,
        actor: input.actor,
        action: `project.${verb}`,
        entity: { type: 'project', id: projectId }
      })

    const deliveryRecorded = (input: ByPerson, verb: 'granted' | 'revoked', mission: Mission) =>
      audit.record({
        workspaceId: mission.workspaceId,
        actor: input.actor,
        action: `mission.delivery_${verb}`,
        entity: { type: 'mission', id: mission.id },
        through: input.through,
        about: { title: mission.name, missionId: mission.id }
      })

    const now = currentDate

    const draftSubject = (draftId: MissionUpdateId) => ({ kind: 'mission_update' as const, id: draftId })

    /** The draft on the Mission, for its addressee or an admin who can see the Mission; anyone else is told there is none. */
    const approvableDraft = (input: OfDraft & ByActor) =>
      Effect.gen(function* () {
        if (input.actor.type !== 'human') return yield* new PeopleOnly({ action: 'post or discard a draft Update' })
        const person = UserId.make(input.actor.id)
        const project = yield* projectIn(missions, input.workspaceId, input.projectId)
        const draft = Option.getOrUndefined(yield* missions.findDraft(input.draftId))

        const allowed =
          draft !== undefined &&
          draft.projectId === project.id &&
          (draft.addresseeId === person ||
            ((yield* directory.adminsOf(project.workspaceId)).includes(person) &&
              (yield* missions.seenBy(project.id, [person])).length > 0))

        if (!allowed) return yield* new DraftNotFound({ draftId: input.draftId })

        return { project, draft, approver: person }
      })

    /** The first of the lead, the Vision's owner and the Delivery Owner who can see the Mission. */
    const addresseeOf = (project: Mission, deliveryOwnerId: UserId | undefined, leaving?: UserId) =>
      Effect.gen(function* () {
        const candidates = [project.leadId, yield* missions.visionOwnerOf(project.id), deliveryOwnerId].flatMap(
          candidate => (candidate === undefined || candidate === leaving ? [] : [candidate])
        )

        const seeing = yield* missions.seenBy(project.id, [...new Set(candidates)])

        return candidates.find(candidate => seeing.includes(candidate))
      })

    const notifyAddressee = (
      project: Mission,
      draft: Pick<MissionUpdateDraft, 'id' | 'addresseeId' | 'writtenFrom'>,
      actor: Actor
    ) =>
      Effect.gen(function* () {
        // Each addressing has its own cause, so a draft that comes back to someone lands in their Inbox again.
        const addressing = yield* ids.next

        yield* notifications.notify({
          workspaceId: project.workspaceId,
          kind: 'update_drafted',
          owner: draft.addresseeId,
          subject: draftSubject(draft.id),
          cause: `${draft.id}:${addressing}`,
          payload: { projectId: project.id, projectName: project.name, writtenFrom: draft.writtenFrom },
          actor
        })
      })

    const resolveDraftItem = (draftId: MissionUpdateId) =>
      notifications.resolve({ subject: draftSubject(draftId), kinds: ['update_drafted'] })

    /** The draft comes from its drafter, whoever moved it, so a person who readdresses it to themselves still gets it. */
    const drafterActor = (drafter: Drafter): Actor =>
      drafter.kind === 'person'
        ? { type: 'human', id: drafter.userId }
        : { type: 'agent', id: drafter.runId === undefined ? drafter.agent : `run:${drafter.runId}` }

    /** Sends each unposted draft to whom the rule picks now, passing over `leaving`; a draft nobody can approve is discarded. */
    const readdress = (project: Mission, leaving?: UserId) =>
      Effect.gen(function* () {
        for (const draft of yield* missions.draftsIn(project.id)) {
          const runId = draft.drafter.kind === 'agent' ? draft.drafter.runId : undefined
          const deliveryOwner = runId === undefined ? undefined : yield* missions.deliveryOwnerOf(runId)
          const addressee = yield* addresseeOf(project, deliveryOwner, leaving)

          if (addressee === draft.addresseeId) continue

          if (addressee === undefined) {
            if (!(yield* missions.discardDraft(draft.id))) continue
            yield* resolveDraftItem(draft.id)

            if (runId !== undefined) yield* missions.noteDraftDropped(runId, draft)
            continue
          }

          if (!(yield* missions.readdressDraft(draft.id, addressee))) continue
          yield* resolveDraftItem(draft.id)
          yield* notifyAddressee(
            project,
            { id: draft.id, addresseeId: addressee, writtenFrom: draft.writtenFrom },
            drafterActor(draft.drafter)
          )
        }
      })

    /** Posts a draft at once when its Run drives the Mission as its PM and the Mission has an active auto-post grant. */
    const autoPostedBy = (
      project: Mission,
      input: ByActor & typeof MissionUpdateDraftCreate.Type & { readonly runId?: string; readonly agent?: string }
    ) =>
      Effect.gen(function* () {
        const runId = input.runId

        if (runId === undefined || input.actor.type === 'human') return undefined

        if (!(yield* missions.pmRunsOf(project.id)).includes(runId)) return undefined

        const grant = Option.getOrUndefined(yield* missions.activeAutoPost(project.id))

        if (grant === undefined) return undefined

        const at = yield* now
        const autoPosted: AutoPosted = { grantId: grant.id, grantedBy: grant.grantedBy }
        const drafter: Drafter = { kind: 'agent', agent: input.agent ?? input.actor.id, runId }

        const draft = new MissionUpdateDraft({
          id: MissionUpdateId.make(yield* ids.next),
          projectId: project.id,
          addresseeId: grant.grantedBy,
          drafter,
          draftKey: input.draftKey,
          health: input.health,
          note: input.note,
          writtenFrom: input.writtenFrom,
          draftedAt: at
        })

        const update = new MissionUpdate({
          id: draft.id,
          projectId: project.id,
          authorId: grant.grantedBy,
          drafter,
          autoPosted,
          health: input.health,
          note: input.note,
          postedAt: at
        })

        if (!(yield* missions.autoPost(project.workspaceId, draft, update))) {
          const raced = Option.getOrUndefined(yield* missions.byDraftKey(project.id, input.draftKey))

          return raced === undefined
            ? yield* Effect.die(new Error(`Draft key ${input.draftKey} conflicted but holds no Update`))
            : draftView(raced.draft, raced.postedAt, raced.autoPosted)
        }

        // Its earlier drafts waiting for approval are superseded by the Update it just posted.
        for (const stale of yield* missions.draftsIn(project.id))
          if (
            stale.drafter.kind === 'agent' &&
            stale.drafter.runId === runId &&
            (yield* missions.discardDraft(stale.id))
          )
            yield* resolveDraftItem(stale.id)

        yield* recorded({ workspaceId: project.workspaceId, actor: input.actor }, 'update_posted', project.id)

        return draftView(draft, at, autoPosted)
      })

    /** Whether the person leads the Mission, or administers its Workspace and can see it. */
    const leadsOrOversees = (project: Mission, person: UserId) =>
      Effect.gen(function* () {
        if (project.leadId === person) return true

        if (!(yield* directory.adminsOf(project.workspaceId)).includes(person)) return false

        return (yield* missions.seenBy(project.id, [person])).length > 0
      })

    /** The Mission, locked so it neither ends nor changes lead meanwhile, and the person who may change its grant. */
    const deliveryGrantable = (input: OfProject & ByActor) =>
      Effect.gen(function* () {
        if (input.actor.type !== 'human')
          return yield* new PeopleOnly({ action: "give, change or end a Mission's delivery grant" })

        const person = UserId.make(input.actor.id)

        yield* missions.lock(input.projectId)
        const project = yield* projectIn(missions, input.workspaceId, input.projectId)

        if (!(yield* leadsOrOversees(project, person)))
          return yield* new DeliveryGrantNotAllowed({ projectId: project.id })

        return { project, person }
      })

    const refuseStranger = (workspaceId: string, leadId: UserId | null | undefined) =>
      leadId === undefined || leadId === null
        ? Effect.void
        : Effect.flatMap(directory.peopleAmong(workspaceId, [leadId]), people =>
            people.length > 0 ? Effect.void : Effect.fail(new MemberNotInWorkspace({ userId: leadId }))
          )

    /** The person the actor is or acts for, when they lead the Mission or administer the Workspace. */
    const leadOrAdmin = (actor: Actor, workspaceId: string, leadId: UserId | undefined) =>
      Effect.gen(function* () {
        const person = actor.type === 'human' ? actor.id : actor.onBehalfOf

        if (person === undefined) return false

        if (person === leadId) return true

        return (yield* directory.adminsOf(workspaceId)).includes(UserId.make(person))
      })

    const refuseUngated = (actor: Actor, workspaceId: string, project: { id: string; leadId?: UserId | undefined }) =>
      Effect.flatMap(leadOrAdmin(actor, workspaceId, project.leadId), allowed =>
        allowed ? Effect.void : Effect.fail(new GateTaskNotAllowed({ missionId: project.id }))
      )

    const refuseOutsideGate = (project: { id: MissionId; name: string }, taskId: TaskId) =>
      Effect.gen(function* () {
        const found = Option.getOrUndefined(yield* tasks.find(taskId))

        if (found === undefined || found.projectId !== project.id)
          return yield* new GateTaskNotInMission({ taskId, missionId: project.id, missionName: project.name })

        if (found.milestoneId !== undefined) return yield* new GateInMilestone({ taskId, missionId: project.id })
      })

    /** Refuses completion while done-when does not hold, saying only what the caller's Teams let them see. */
    const refuseUndone = (missionId: MissionId, gateTaskId: TaskId) =>
      Effect.gen(function* () {
        const standing = yield* completion.standing(missionId, gateTaskId)

        if (standing.done) return

        const gate = standing.gate === undefined ? Option.none() : yield* tasks.find(standing.gate.taskId)
        const seen = yield* tasks.findAll(standing.notClosed)

        return yield* new MissionNotDone({
          missionId,
          ...(standing.gate === undefined || Option.isNone(gate) ? undefined : { gateState: standing.gate.state }),
          notClosed: seen.length
        })
      })

    const personOf = (actor: Actor) => {
      const person = actor.type === 'human' ? actor.id : actor.onBehalfOf

      return person === undefined
        ? ({ kind: 'auto' } as const)
        : ({ kind: 'person', userId: UserId.make(person) } as const)
    }

    const refuseUnplannable = (
      input: ByActor & { readonly workspaceId: string; readonly plannedVersion?: string | null },
      project: Mission
    ) =>
      Effect.gen(function* () {
        const person = input.actor.type === 'human' ? input.actor.id : input.actor.onBehalfOf
        const admins = yield* directory.adminsOf(input.workspaceId)

        if (person === undefined || (person !== project.leadId && !admins.includes(UserId.make(person))))
          return yield* new PlannedVersionNotAllowed({ projectId: project.id })

        if (
          input.plannedVersion !== undefined &&
          input.plannedVersion !== null &&
          !isPlannedVersion(input.plannedVersion)
        )
          return yield* new InvalidPlannedVersion({ plannedVersion: input.plannedVersion })
      })

    /** Replacing or removing a lead, who reviews the Mission's Memory, is for its lead, its Vision's owner or an admin. */
    const refuseLeadTransfer = (
      input: ByActor & { readonly workspaceId: string; readonly leadId?: UserId | null },
      project: Mission
    ) =>
      Effect.gen(function* () {
        if (input.leadId === undefined || project.leadId === undefined || input.leadId === project.leadId) return

        const person = input.actor.type === 'human' ? input.actor.id : input.actor.onBehalfOf

        if (person !== undefined) {
          if (person === project.leadId) return

          if ((yield* directory.adminsOf(input.workspaceId)).includes(UserId.make(person))) return

          const link = (yield* visions.links(input.workspaceId)).find(found => found.projectId === project.id)
          const vision = link === undefined ? undefined : Option.getOrUndefined(yield* visions.find(link.visionId))

          if (vision?.ownerId === person) return
        }

        return yield* new LeadTransferNotAllowed({ projectId: project.id })
      })

    const refuseTargetDateMove = (
      input: ByActor & { readonly workspaceId: string; readonly targetDateAsked?: string },
      project: Mission
    ) =>
      Effect.gen(function* () {
        if (input.targetDateAsked === undefined) return

        if (project.targetDate !== input.targetDateAsked)
          return yield* new TargetDateMoveRefused({ projectId: project.id, cause: 'target_date_changed' })

        const person = input.actor.type === 'human' ? input.actor.id : input.actor.onBehalfOf
        const admins = yield* directory.adminsOf(input.workspaceId)

        if (person === undefined || (person !== project.leadId && !admins.includes(UserId.make(person))))
          return yield* new TargetDateMoveRefused({ projectId: project.id, cause: 'not_allowed' })
      })

    const viewOf = (project: Mission) =>
      Effect.map(viewsIn(missions, teams, visions, tasks, statuses, project.workspaceId, [project]), view =>
        view(project)
      )

    /** Saves what `change` makes of the Project, one revision on, and gives its view. */
    const revise = <E, E2 = never>(
      input: OfProject & ByActor,
      verb: string,
      change: (project: Mission) => Effect.Effect<Mission, E>,
      after?: (saved: Mission, current: Mission) => Effect.Effect<Mission, E2>,
      readdressing: (before: Mission, after: Mission) => boolean = () => false
    ) =>
      transaction.run(
        Effect.gen(function* () {
          const current = yield* projectIn(missions, input.workspaceId, input.projectId)
          const { revision: _, ...changed } = yield* change(current)
          const next = new Mission({ ...changed, revision: current.revision + 1 })

          if (!(yield* missions.update(next, current.revision)))
            return yield* new MissionChanged({ projectId: current.id })

          yield* recorded(input, verb, next.id)

          const revised = {
            workspaceId: next.workspaceId,
            missionId: next.id,
            occurrence: String(next.revision),
            at: yield* now
          }

          if (current.status !== next.status)
            yield* missionEvents.statusChanged({ ...revised, from: current.status, to: next.status })

          if (next.status === 'canceled')
            yield* missions.revokeDeliveryGrant(next.id, { reason: missionEndedReason, at: revised.at })
          else if (next.status === 'completed') {
            if (!(yield* missions.hasPendingCompletingRelease(next.id)))
              yield* missions.revokeDeliveryGrant(next.id, { reason: missionEndedReason, at: revised.at })
          } else if (current.status === 'completed')
            yield* missions.revokeDeliveryGrant(next.id, { reason: missionEndedReason, at: revised.at })

          if (current.leadId !== next.leadId) {
            yield* missionEvents.leadChanged({ ...revised, from: current.leadId, to: next.leadId })
            // A new lead decides again whether the PM posts without approval.
            yield* missions.revokeAutoPost(next.id, { reason: "The Mission's lead changed", at: revised.at })
            yield* missions.revokeDeliveryGrant(next.id, { reason: "The Mission's lead changed", at: revised.at })
          }

          if (current.targetDate !== next.targetDate)
            yield* missionEvents.targetDateChanged({ ...revised, from: current.targetDate, to: next.targetDate })

          // Who can see the Mission decides whether its work counts toward its Vision's catalog measures.
          if (current.visibility !== next.visibility || !sameMembers(current.memberIds, next.memberIds))
            yield* catalog.recompute(
              [
                {
                  kind: 'mission',
                  missionId: next.id,
                  before: { visibility: current.visibility, memberIds: current.memberIds }
                }
              ],
              { key: `mission-${next.id}-${next.revision}`, at: yield* now, measures: allCatalogMeasures }
            )

          if (readdressing(current, next)) yield* readdress(next)

          return yield* viewOf(after === undefined ? next : yield* after(next, current))
        })
      )

    const milestoneIn = (project: Mission, milestoneId: MilestoneId) => {
      const milestone = project.milestones.find(candidate => candidate.id === milestoneId)

      return milestone === undefined
        ? Effect.fail(new MilestoneNotInMission({ milestoneId, projectId: project.id }))
        : Effect.succeed(milestone)
    }

    /** The Project with these Milestones, numbered in this order. */
    const withMilestones = (project: Mission, milestones: readonly Milestone[]) => {
      const { milestones: _, ...fields } = project

      return new Mission({
        ...fields,
        milestones: milestones.map((milestone, position) => {
          const { position: __, ...rest } = milestone

          return new Milestone({ ...rest, position })
        })
      })
    }

    /** Re-plans the Project's Tasks that `affected` picks, writing each one's history. */
    const replan = (
      project: Mission,
      actor: Actor,
      affected: (task: Task) => boolean,
      plan: { readonly projectId?: MissionId }
    ) =>
      Effect.gen(function* () {
        const at = yield* now
        const teamsById = new Map<TeamId, Team>()

        for (const task of (yield* tasks.inProject(project.id)).filter(affected)) {
          const team = teamsById.get(task.teamId) ?? Option.getOrUndefined(yield* teams.find(task.teamId))

          if (team === undefined) return yield* Effect.die(`Task ${task.id} has no Team`)

          teamsById.set(team.id, team)

          const command = new PlanTask({ taskId: task.id, workspaceId: task.workspaceId, actor, at, ...plan })

          const events = yield* Effect.orDie(
            Effect.fromResult(decideTask(task, command, { team, number: task.number, project }))
          )

          const next = events.reduce(evolveTask, task)

          if (next === undefined || !(yield* tasks.update(next, task.revision)))
            return yield* Effect.die(`Task ${task.id} changed while its Project was changed`)

          yield* sink.publish(events)
        }
      })

    return MissionCommands.of({
      create: Effect.fn('ProjectCommands.create')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const leadId = input.leadId ?? (input.actor.type === 'human' ? UserId.make(input.actor.id) : undefined)

            yield* refuseStranger(input.workspaceId, leadId)

            const promise = input.promise?.trim()
            const id = MissionId.make(yield* ids.next)

            if (promise !== undefined || input.gateTaskId !== undefined)
              yield* refuseUngated(input.actor, input.workspaceId, { id, leadId })

            if (input.gateTaskId !== undefined) yield* refuseOutsideGate({ id, name: input.name }, input.gateTaskId)

            const project = new Mission({
              id,
              workspaceId: input.workspaceId,
              name: input.name,
              ...(promise === undefined || promise === '' ? undefined : { promise }),
              ...(input.description === undefined || input.description === ''
                ? undefined
                : { description: input.description }),
              ...(leadId === undefined ? undefined : { leadId }),
              status: input.status ?? 'planned',
              ...(input.targetDate === undefined ? undefined : { targetDate: input.targetDate }),
              milestones: [],
              visibility: 'workspace',
              memberIds: input.actor.type === 'human' ? [UserId.make(input.actor.id)] : [],
              revision: 1
            })

            yield* missions.insert(project)
            yield* recorded(input, 'created', project.id)

            return missionView(project, {
              progress: none,
              projectedStatus: (yield* statuses.of([project]))(project),
              teams: [],
              removedVisionLinks: []
            })
          })
        )
      }),
      update: Effect.fn('ProjectCommands.update')(function* (input) {
        const visibility = input.visibility

        if (visibility !== undefined && input.actor.type !== 'human')
          return yield* new PeopleOnly({ action: "change a Project's visibility" })

        const completing = input.status === 'completed'

        return yield* revise(
          input,
          'updated',
          current =>
            Effect.gen(function* () {
              // Gate membership and done-when are read under the lock every change that can complete it takes; a lead or
              // target date change takes it too, as recording it takes the Event waits lock, which must come before the
              // Mission row.
              if (
                input.status !== undefined ||
                input.gateTaskId !== undefined ||
                input.leadId !== undefined ||
                input.targetDate !== undefined
              )
                yield* completion.lock(input.workspaceId)

              yield* refuseStranger(input.workspaceId, input.leadId)
              yield* refuseLeadTransfer(input, current)
              yield* refuseTargetDateMove(input, current)

              if (input.plannedVersion !== undefined) yield* refuseUnplannable(input, current)

              if (input.promise !== undefined || input.gateTaskId !== undefined)
                yield* refuseUngated(input.actor, input.workspaceId, current)

              if (input.gateTaskId !== undefined && input.gateTaskId !== null)
                yield* refuseOutsideGate(current, input.gateTaskId)

              // An edit that also clears the gate is still held to it.
              const bindingGate = input.gateTaskId ?? current.gateTaskId

              if (completing && bindingGate !== undefined) yield* refuseUndone(current.id, bindingGate)

              const shared =
                visibility === undefined ? current : withVisibility(current, visibility, UserId.make(input.actor.id))

              const {
                description: _,
                leadId: __,
                targetDate: ___,
                plannedVersion: ____,
                promise: _____,
                gateTaskId: ______,
                ...rest
              } = current

              const plannedVersion = input.plannedVersion === undefined ? current.plannedVersion : input.plannedVersion
              const promise = input.promise === undefined ? current.promise : input.promise?.trim()
              const gateTaskId = input.gateTaskId === undefined ? current.gateTaskId : input.gateTaskId
              // Completion goes through its own conditional transition, after the rest of the edit is saved.
              const status = input.status === undefined || completing ? undefined : input.status
              const description = input.description ?? current.description
              const leadId = input.leadId === undefined ? current.leadId : input.leadId
              const targetDate = input.targetDate === undefined ? current.targetDate : input.targetDate

              return new Mission({
                ...rest,
                visibility: shared.visibility,
                memberIds: shared.memberIds,
                ...(input.name === undefined ? undefined : { name: input.name }),
                ...(status === undefined ? undefined : { status }),
                ...(description === undefined || description === '' ? undefined : { description }),
                ...(leadId === undefined || leadId === null ? undefined : { leadId }),
                ...(targetDate === undefined || targetDate === null ? undefined : { targetDate }),
                ...(plannedVersion === undefined || plannedVersion === null ? undefined : { plannedVersion }),
                ...(promise === undefined || promise === null || promise === '' ? undefined : { promise }),
                ...(gateTaskId === undefined || gateTaskId === null ? undefined : { gateTaskId })
              })
            }),
          (saved, current) =>
            Effect.gen(function* () {
              if (completing && saved.status !== 'completed') {
                const gated = current.gateTaskId !== undefined || saved.gateTaskId !== undefined

                if (gated && saved.status !== 'active')
                  return yield* new MissionNotActive({ missionId: saved.id, status: saved.status })

                const completed = yield* completion.complete(saved.id, {
                  from: gated ? 'active' : 'open',
                  by: personOf(input.actor)
                })

                if (!completed) return yield* new MissionChanged({ projectId: saved.id })
              } else if (
                (input.gateTaskId !== undefined && saved.gateTaskId !== current.gateTaskId) ||
                (saved.status === 'active' && current.status !== 'active')
              )
                yield* completion.settle([saved.id])

              return Option.getOrElse(yield* missions.find(saved.id), () => saved)
            }),
          (before, after) =>
            before.leadId !== after.leadId ||
            before.visibility !== after.visibility ||
            before.memberIds.length !== after.memberIds.length
        )
      }),
      addMember: Effect.fn('ProjectCommands.addMember')(function* (input) {
        return yield* revise(input, 'member_added', current =>
          Effect.as(
            refuseStranger(input.workspaceId, input.userId),
            projectWith(
              current,
              current.memberIds.includes(input.userId) ? current.memberIds : [...current.memberIds, input.userId]
            )
          )
        )
      }),
      removeMember: Effect.fn('ProjectCommands.removeMember')(function* (input) {
        return yield* revise(
          input,
          'member_removed',
          current =>
            Effect.map(Effect.fromResult(membersWithout(current, input.userId)), memberIds =>
              projectWith(current, memberIds)
            ),
          undefined,
          () => true
        )
      }),
      postUpdate: Effect.fn('ProjectCommands.postUpdate')(function* (input) {
        if (input.actor.type !== 'human') return yield* new PeopleOnly({ action: 'post a Project Update' })

        const authorId = UserId.make(input.actor.id)

        yield* refuseStranger(input.workspaceId, authorId)

        return yield* transaction.run(
          Effect.gen(function* () {
            const project = yield* projectIn(missions, input.workspaceId, input.projectId)

            const update = new MissionUpdate({
              id: MissionUpdateId.make(yield* ids.next),
              projectId: project.id,
              authorId,
              drafter: { kind: 'person', userId: authorId },
              health: input.health,
              note: input.note,
              postedAt: yield* now
            })

            yield* missions.postUpdate(project.workspaceId, update)
            yield* recorded(input, 'update_posted', project.id)

            return updateView(update)
          })
        )
      }),
      draftUpdate: Effect.fn('ProjectCommands.draftUpdate')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const project = yield* projectIn(missions, input.workspaceId, input.projectId)
            const replayed = Option.getOrUndefined(yield* missions.byDraftKey(project.id, input.draftKey))

            if (replayed !== undefined) return draftView(replayed.draft, replayed.postedAt, replayed.autoPosted)

            const autoPosted = yield* autoPostedBy(project, input)

            if (autoPosted !== undefined) return autoPosted

            const addresseeId = yield* addresseeOf(project, input.deliveryOwnerId)

            if (addresseeId === undefined) return yield* new NoDraftRecipient({ projectId: project.id })

            const drafter: Drafter =
              input.actor.type === 'human'
                ? { kind: 'person', userId: UserId.make(input.actor.id) }
                : {
                    kind: 'agent',
                    agent: input.agent ?? input.actor.id,
                    ...(input.runId === undefined ? undefined : { runId: input.runId })
                  }

            const draft = new MissionUpdateDraft({
              id: MissionUpdateId.make(yield* ids.next),
              projectId: project.id,
              addresseeId,
              drafter,
              draftKey: input.draftKey,
              health: input.health,
              note: input.note,
              writtenFrom: input.writtenFrom,
              draftedAt: yield* now
            })

            if (!(yield* missions.insertDraft(project.workspaceId, draft))) {
              const raced = yield* missions.byDraftKey(project.id, input.draftKey)

              return Option.isSome(raced)
                ? draftView(raced.value.draft, raced.value.postedAt)
                : yield* Effect.die(new Error(`Draft key ${input.draftKey} conflicted but holds no Update`))
            }

            if (input.runId !== undefined)
              for (const stale of yield* missions.draftsIn(project.id))
                if (
                  stale.id !== draft.id &&
                  stale.drafter.kind === 'agent' &&
                  stale.drafter.runId === input.runId &&
                  (yield* missions.discardDraft(stale.id))
                )
                  yield* resolveDraftItem(stale.id)

            yield* recorded(input, 'update_drafted', project.id)
            yield* notifyAddressee(project, draft, input.actor)

            return draftView(draft)
          })
        )
      }),
      postDraft: Effect.fn('ProjectCommands.postDraft')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const { project, draft, approver } = yield* approvableDraft(input)

            const update = new MissionUpdate({
              id: draft.id,
              projectId: project.id,
              authorId: approver,
              drafter: draft.drafter,
              health: input.health,
              note: input.note,
              postedAt: yield* now
            })

            if (!(yield* missions.publishDraft(project.workspaceId, update)))
              return yield* new DraftNotFound({ draftId: draft.id })

            yield* recorded(input, 'update_posted', project.id)
            yield* resolveDraftItem(draft.id)

            return updateView(update)
          })
        )
      }),
      discardDraft: Effect.fn('ProjectCommands.discardDraft')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const { project, draft } = yield* approvableDraft(input)

            if (!(yield* missions.discardDraft(draft.id))) return yield* new DraftNotFound({ draftId: draft.id })

            yield* recorded(input, 'update_discarded', project.id)
            yield* resolveDraftItem(draft.id)
          })
        )
      }),
      setAutoPost: Effect.fn('ProjectCommands.setAutoPost')(function* (input) {
        if (input.actor.type !== 'human')
          return yield* new PeopleOnly({ action: "change whether a Mission's PM posts Updates without approval" })

        const person = UserId.make(input.actor.id)

        return yield* transaction.run(
          Effect.gen(function* () {
            const project = yield* projectIn(missions, input.workspaceId, input.projectId)

            if (!(yield* leadsOrOversees(project, person)))
              return yield* new AutoPostNotAllowed({ projectId: project.id })

            const at = yield* now

            if (!input.on) {
              if (yield* missions.revokeAutoPost(project.id, { by: person, reason: 'Revoked', at }))
                yield* recorded(input, 'autopost_revoked', project.id)

              return autoPostView(project.id, undefined)
            }

            const active = Option.getOrUndefined(yield* missions.activeAutoPost(project.id))

            if (active !== undefined) return autoPostView(project.id, active)

            const grant = new MissionPmPostGrant({
              id: yield* ids.next,
              projectId: project.id,
              grantedBy: person,
              grantedAt: at
            })

            if (!(yield* missions.grantAutoPost(project.workspaceId, grant)))
              return autoPostView(project.id, Option.getOrUndefined(yield* missions.activeAutoPost(project.id)))

            yield* recorded(input, 'autopost_granted', project.id)

            return autoPostView(project.id, grant)
          })
        )
      }),
      setDeliveryGrant: Effect.fn('ProjectCommands.setDeliveryGrant')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const { project, person } = yield* deliveryGrantable(input)
            const at = yield* now

            const terms = {
              ceiling: input.ceiling,
              deployTargets: namedDeployTargets(input.deployTargets ?? []),
              ...(input.expiresAt === undefined ? undefined : { expiresAt: input.expiresAt })
            }

            const problem = deliveryGrantProblem(terms, project.status, at)

            if (problem !== undefined)
              return yield* new InvalidDeliveryGrant({ projectId: project.id, reason: problem })

            const grant = new MissionDeliveryGrant({
              ...terms,
              id: yield* ids.next,
              projectId: project.id,
              grantedBy: person,
              grantedAt: at
            })

            yield* missions.revokeDeliveryGrant(project.id, { by: person, reason: 'Replaced', at })
            yield* missions.insertDeliveryGrant(project.workspaceId, grant)
            yield* deliveryRecorded(input, 'granted', project)

            return deliveryGrantView(grant)
          })
        )
      }),
      revokeDeliveryGrant: Effect.fn('ProjectCommands.revokeDeliveryGrant')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const { project, person } = yield* deliveryGrantable(input)

            if (yield* missions.revokeDeliveryGrant(project.id, { by: person, reason: 'Revoked', at: yield* now }))
              yield* deliveryRecorded(input, 'revoked', project)

            return noDeliveryGrant
          })
        )
      }),
      releaseAddressee: Effect.fn('ProjectCommands.releaseAddressee')(function* (input) {
        // Their Missions lose their lead, so a new lead decides again.
        const left = { reason: "The Mission's lead left", at: yield* now }

        yield* missions.lapseAutoPostLedBy(input.userId, input.workspaceId, left)
        yield* missions.revokeDeliveryGrantsLedBy(input.userId, input.workspaceId, left)

        const waiting = yield* missions.draftsAddressedTo(input.userId, input.workspaceId)

        for (const projectId of new Set(waiting.map(draft => draft.projectId)))
          yield* transaction.run(
            Effect.gen(function* () {
              const project = Option.getOrUndefined(yield* missions.find(projectId))

              if (project !== undefined) yield* readdress(project, input.userId)
            })
          )
      }),
      delete: Effect.fn('ProjectCommands.delete')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const project = yield* projectIn(missions, input.workspaceId, input.projectId)

            // Read while the Mission still names its Vision.
            yield* catalog.recompute([{ kind: 'mission', missionId: project.id }], {
              key: `mission-${project.id}-deleted`,
              at: yield* now,
              measures: allCatalogMeasures
            })
            yield* replan(project, input.actor, () => true, {})
            yield* missions.delete(project.id)
            yield* recorded(input, 'deleted', project.id)
          })
        )
      }),
      addMilestone: Effect.fn('ProjectCommands.addMilestone')(function* (input) {
        const id = MilestoneId.make(yield* ids.next)

        return yield* revise(input, 'milestone_added', current =>
          Effect.succeed(
            withMilestones(current, [
              ...current.milestones,
              new Milestone({
                id,
                name: input.name,
                position: 0,
                ...(input.targetDate === undefined ? undefined : { targetDate: input.targetDate })
              })
            ])
          )
        )
      }),
      updateMilestone: Effect.fn('ProjectCommands.updateMilestone')(function* (input) {
        return yield* revise(input, 'milestone_updated', current =>
          Effect.map(milestoneIn(current, input.milestoneId), milestone => {
            const { targetDate: _, ...rest } = milestone
            const targetDate = input.targetDate === undefined ? milestone.targetDate : input.targetDate

            const changed = new Milestone({
              ...rest,
              ...(input.name === undefined ? undefined : { name: input.name }),
              ...(targetDate === undefined || targetDate === null ? undefined : { targetDate })
            })

            return withMilestones(
              current,
              current.milestones.map(candidate => (candidate.id === changed.id ? changed : candidate))
            )
          })
        )
      }),
      reorderMilestones: Effect.fn('ProjectCommands.reorderMilestones')(function* (input) {
        return yield* revise(input, 'milestones_reordered', current =>
          Effect.gen(function* () {
            const named = yield* Effect.forEach(input.milestoneIds, milestoneId => milestoneIn(current, milestoneId))
            const rest = current.milestones.filter(milestone => !input.milestoneIds.includes(milestone.id))

            return withMilestones(current, [...new Set([...named, ...rest])])
          })
        )
      }),
      deleteMilestone: Effect.fn('ProjectCommands.deleteMilestone')(function* (input) {
        return yield* revise(input, 'milestone_deleted', current =>
          Effect.gen(function* () {
            const milestone = yield* milestoneIn(current, input.milestoneId)

            yield* replan(current, input.actor, task => task.milestoneId === milestone.id, { projectId: current.id })
            // After the Task rows replan wrote, before the Mission row is saved.
            yield* completion.lock(input.workspaceId)

            return withMilestones(
              current,
              current.milestones.filter(candidate => candidate.id !== milestone.id)
            )
          })
        )
      })
    })
  })
)
