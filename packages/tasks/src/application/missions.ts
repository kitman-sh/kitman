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
  PlannedVersionNotAllowed,
  Mission,
  MissionChanged,
  MissionId,
  MissionName,
  MissionNotFound,
  missionProgress,
  MissionStatus,
  MemberNotInWorkspace,
  Milestone,
  MilestoneId,
  MilestoneName,
  MilestoneNotInMission,
  newestFirst,
  DraftNotFound,
  PeopleOnly,
  PlanTask,
  MissionHealth,
  missionHealth,
  MissionUpdate,
  MissionUpdateDraft,
  MissionUpdateId,
  MissionUpdateNote,
  WrittenFrom,
  Progress,
  TargetDate,
  TeamId,
  UserId,
  Visibility,
  VisionId,
  withVisibility,
  type Actor,
  type Task,
  type Team
} from '../domain'
import { Notifications } from './inbox'
import {
  AuditLog,
  Ids,
  MissionRepository,
  LabelRepository,
  TaskDeliveryRepository,
  TaskTypeRepository,
  TaskEventSink,
  TaskRepository,
  TeamDirectory,
  TeamRepository,
  VisionRepository,
  WorkTransaction
} from './ports'
import { TaskView, taskView } from './task-queries'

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
  milestones: Schema.Array(MilestoneView),
  progress: Progress,
  /** Left out while the Project has no Update. */
  health: Schema.optionalKey(MissionHealth),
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
  authorId: UserId,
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
  ownerId: UserId,
  health: MissionHealth,
  note: Schema.String,
  writtenFrom: WrittenFrom,
  draftedAt: Schema.String
})

export type MissionUpdateDraftView = typeof MissionUpdateDraftView.Type

/** The viewer's own drafts, oldest first. */
export const MissionUpdateDraftList = Schema.Struct({ items: Schema.Array(MissionUpdateDraftView) })

export type MissionUpdateDraftList = typeof MissionUpdateDraftList.Type

/** An agent's draft for the person it acts for. */
export const MissionUpdateDraftCreate = Schema.Struct({
  ownerId: UserId,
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
  targetDate: Schema.optionalKey(TargetDate)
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
  readonly teams: MissionView['teams']
  readonly visionId?: VisionId | undefined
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
  { progress, health, teams, visionId, removedVisionLinks }: Standing
): MissionView => ({
  id: project.id,
  name: project.name,
  ...(project.description === undefined ? undefined : { description: project.description }),
  ...(project.leadId === undefined ? undefined : { leadId: project.leadId }),
  status: project.status,
  ...(project.targetDate === undefined ? undefined : { targetDate: project.targetDate }),
  ...(project.plannedVersion === undefined ? undefined : { plannedVersion: project.plannedVersion }),
  milestones: project.milestones.map(milestoneView),
  progress,
  ...(health === undefined ? undefined : { health }),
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

const draftView = (draft: MissionUpdateDraft): MissionUpdateDraftView => ({
  id: draft.id,
  projectId: draft.projectId,
  ownerId: draft.ownerId,
  health: draft.health,
  note: draft.note,
  writtenFrom: draft.writtenFrom,
  draftedAt: draft.draftedAt.toISOString()
})

const updateView = (update: MissionUpdate): MissionUpdateView => ({
  id: update.id,
  projectId: update.projectId,
  authorId: update.authorId,
  health: update.health,
  note: update.note,
  postedAt: update.postedAt.toISOString()
})

type InWorkspace = { readonly workspaceId: string }

type OfProject = InWorkspace & { readonly projectId: MissionId }

type ByActor = { readonly actor: Actor }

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
      input: OfProject & { readonly ownerId: UserId }
    ) => Effect.Effect<MissionUpdateDraftList, MissionNotFound>
  }
>()('@kitman/tasks/ProjectQueries') {}

export class MissionCommands extends Context.Service<
  MissionCommands,
  {
    readonly create: (
      input: InWorkspace & ByActor & typeof MissionCreate.Type
    ) => Effect.Effect<MissionView, MemberNotInWorkspace>
    readonly update: (
      input: OfProject & ByActor & typeof MissionEdit.Type
    ) => Effect.Effect<
      MissionView,
      ProjectError | MemberNotInWorkspace | PeopleOnly | InvalidPlannedVersion | PlannedVersionNotAllowed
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
    /** Drafts an Update for its owner, who must be in the Workspace, and puts it in their Inbox; once per `runId`. */
    readonly draftUpdate: (
      input: OfProject & ByActor & typeof MissionUpdateDraftCreate.Type & { readonly runId?: string }
    ) => Effect.Effect<MissionUpdateDraftView, MissionNotFound | MemberNotInWorkspace>
    /** For its owner only, in person; the draft becomes the latest Update. */
    readonly postDraft: (
      input: OfDraft & ByActor & typeof MissionUpdatePost.Type
    ) => Effect.Effect<MissionUpdateView, MissionNotFound | DraftNotFound | PeopleOnly>
    /** For its owner only, in person. */
    readonly discardDraft: (
      input: OfDraft & ByActor
    ) => Effect.Effect<void, MissionNotFound | DraftNotFound | PeopleOnly>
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
  workspaceId: string
) =>
  Effect.map(
    Effect.all(
      [
        progressOf(missions, workspaceId),
        healthOf(missions, workspaceId),
        teams.inWorkspace(workspaceId),
        visions.links(workspaceId),
        removedVisionLinksOf(visions, workspaceId)
      ],
      { concurrency: 'unbounded' }
    ),
    ([progress, health, found, links, removed]) => {
      const byId = new Map(found.map(team => [team.id, team]))
      const visionOf = new Map(links.map(link => [link.projectId, link.visionId]))

      return (project: Mission) => {
        const tally = progress(project)

        return missionView(project, {
          progress: tally.overall,
          health: health(project.id),
          visionId: visionOf.get(project.id),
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
    const labels = yield* LabelRepository
    const taskTypes = yield* TaskTypeRepository
    const deliveryRepository = yield* TaskDeliveryRepository

    return MissionQueries.of({
      list: Effect.fn('ProjectQueries.list')(function* (input) {
        const [view, found] = yield* Effect.all(
          [viewsIn(missions, teams, visions, input.workspaceId), missions.inWorkspace(input.workspaceId)],
          { concurrency: 'unbounded' }
        )

        return { items: found.map(view) }
      }),
      get: Effect.fn('ProjectQueries.get')(function* (input) {
        const project = yield* projectIn(missions, input.workspaceId, input.projectId)

        return (yield* viewsIn(missions, teams, visions, input.workspaceId))(project)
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
        const deliveries = yield* deliveryRepository.of(found.map(task => task.id))

        return {
          items: yield* Effect.forEach(found, task => {
            const team = teamsById.get(task.teamId)

            return team === undefined
              ? Effect.die(`Task ${task.id} has no Team`)
              : Effect.succeed(taskView(team, task, names, undefined, deliveries))
          })
        }
      }),
      updates: Effect.fn('ProjectQueries.updates')(function* (input) {
        const project = yield* projectIn(missions, input.workspaceId, input.projectId)

        return { items: (yield* missions.updatesOf(project.id)).toSorted(newestFirst).map(updateView) }
      }),
      drafts: Effect.fn('ProjectQueries.drafts')(function* (input) {
        const project = yield* projectIn(missions, input.workspaceId, input.projectId)

        return { items: (yield* missions.draftsOf(project.id, input.ownerId)).map(draftView) }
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
    const directory = yield* TeamDirectory
    const sink = yield* TaskEventSink
    const transaction = yield* WorkTransaction
    const ids = yield* Ids
    const audit = yield* AuditLog
    const notifications = yield* Notifications

    const recorded = (input: InWorkspace & ByActor, verb: string, projectId: MissionId) =>
      audit.record({
        workspaceId: input.workspaceId,
        actor: input.actor,
        action: `project.${verb}`,
        entity: { type: 'project', id: projectId }
      })

    const now = currentDate

    const draftSubject = (draftId: MissionUpdateId) => ({ kind: 'mission_update' as const, id: draftId })

    /** The owner's draft on the Project, in person; anyone else is told there is none. */
    const ownDraft = (input: OfDraft & ByActor) =>
      Effect.gen(function* () {
        if (input.actor.type !== 'human') return yield* new PeopleOnly({ action: 'post or discard a draft Update' })
        const project = yield* projectIn(missions, input.workspaceId, input.projectId)
        const draft = Option.getOrUndefined(yield* missions.findDraft(input.draftId))

        if (draft === undefined || draft.projectId !== project.id || draft.ownerId !== input.actor.id)
          return yield* new DraftNotFound({ draftId: input.draftId })

        return { project, draft }
      })

    const refuseStranger = (workspaceId: string, leadId: UserId | null | undefined) =>
      leadId === undefined || leadId === null
        ? Effect.void
        : Effect.flatMap(directory.peopleAmong(workspaceId, [leadId]), people =>
            people.length > 0 ? Effect.void : Effect.fail(new MemberNotInWorkspace({ userId: leadId }))
          )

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

    const viewOf = (project: Mission) =>
      Effect.map(viewsIn(missions, teams, visions, project.workspaceId), view => view(project))

    /** Saves what `change` makes of the Project, one revision on, and gives its view. */
    const revise = <E>(
      input: OfProject & ByActor,
      verb: string,
      change: (project: Mission) => Effect.Effect<Mission, E>
    ) =>
      transaction.run(
        Effect.gen(function* () {
          const current = yield* projectIn(missions, input.workspaceId, input.projectId)
          const { revision: _, ...changed } = yield* change(current)
          const next = new Mission({ ...changed, revision: current.revision + 1 })

          if (!(yield* missions.update(next, current.revision)))
            return yield* new MissionChanged({ projectId: current.id })

          yield* recorded(input, verb, next.id)

          return yield* viewOf(next)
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

            const project = new Mission({
              id: MissionId.make(yield* ids.next),
              workspaceId: input.workspaceId,
              name: input.name,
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

            return missionView(project, { progress: none, teams: [], removedVisionLinks: [] })
          })
        )
      }),
      update: Effect.fn('ProjectCommands.update')(function* (input) {
        const visibility = input.visibility

        if (visibility !== undefined && input.actor.type !== 'human')
          return yield* new PeopleOnly({ action: "change a Project's visibility" })

        return yield* revise(input, 'updated', current =>
          Effect.gen(function* () {
            yield* refuseStranger(input.workspaceId, input.leadId)

            if (input.plannedVersion !== undefined) yield* refuseUnplannable(input, current)

            const shared =
              visibility === undefined ? current : withVisibility(current, visibility, UserId.make(input.actor.id))

            const { description: _, leadId: __, targetDate: ___, plannedVersion: ____, ...rest } = current
            const plannedVersion = input.plannedVersion === undefined ? current.plannedVersion : input.plannedVersion
            const description = input.description ?? current.description
            const leadId = input.leadId === undefined ? current.leadId : input.leadId
            const targetDate = input.targetDate === undefined ? current.targetDate : input.targetDate

            return new Mission({
              ...rest,
              visibility: shared.visibility,
              memberIds: shared.memberIds,
              ...(input.name === undefined ? undefined : { name: input.name }),
              ...(input.status === undefined ? undefined : { status: input.status }),
              ...(description === undefined || description === '' ? undefined : { description }),
              ...(leadId === undefined || leadId === null ? undefined : { leadId }),
              ...(targetDate === undefined || targetDate === null ? undefined : { targetDate }),
              ...(plannedVersion === undefined || plannedVersion === null ? undefined : { plannedVersion })
            })
          })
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
        return yield* revise(input, 'member_removed', current =>
          Effect.map(Effect.fromResult(membersWithout(current, input.userId)), memberIds =>
            projectWith(current, memberIds)
          )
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
        yield* refuseStranger(input.workspaceId, input.ownerId)

        return yield* transaction.run(
          Effect.gen(function* () {
            const project = yield* projectIn(missions, input.workspaceId, input.projectId)

            const earlier =
              input.runId === undefined ? undefined : Option.getOrUndefined(yield* missions.draftByRun(input.runId))

            if (earlier !== undefined) return draftView(earlier)

            // A newer draft supersedes the owner's unposted ones, so their Inbox holds one per Project.
            for (const stale of yield* missions.draftsOf(project.id, input.ownerId))
              if (yield* missions.discardDraft(stale.id))
                yield* notifications.resolve({ subject: draftSubject(stale.id), kinds: ['update_drafted'] })

            const draft = new MissionUpdateDraft({
              id: MissionUpdateId.make(yield* ids.next),
              projectId: project.id,
              ownerId: input.ownerId,
              health: input.health,
              note: input.note,
              writtenFrom: input.writtenFrom,
              draftedAt: yield* now
            })

            yield* missions.insertDraft(project.workspaceId, draft, input.runId)
            yield* recorded(input, 'update_drafted', project.id)
            yield* notifications.notify({
              workspaceId: project.workspaceId,
              kind: 'update_drafted',
              owner: draft.ownerId,
              subject: draftSubject(draft.id),
              cause: draft.id,
              payload: { projectId: project.id, projectName: project.name, writtenFrom: draft.writtenFrom },
              actor: input.actor
            })

            return draftView(draft)
          })
        )
      }),
      postDraft: Effect.fn('ProjectCommands.postDraft')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const { project, draft } = yield* ownDraft(input)

            const update = new MissionUpdate({
              id: draft.id,
              projectId: project.id,
              authorId: draft.ownerId,
              health: input.health,
              note: input.note,
              postedAt: yield* now
            })

            if (!(yield* missions.publishDraft(project.workspaceId, update)))
              return yield* new DraftNotFound({ draftId: draft.id })

            yield* recorded(input, 'update_posted', project.id)
            yield* notifications.resolve({ subject: draftSubject(draft.id), kinds: ['update_drafted'] })

            return updateView(update)
          })
        )
      }),
      discardDraft: Effect.fn('ProjectCommands.discardDraft')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const { project, draft } = yield* ownDraft(input)

            if (!(yield* missions.discardDraft(draft.id))) return yield* new DraftNotFound({ draftId: draft.id })

            yield* recorded(input, 'update_discarded', project.id)
            yield* notifications.resolve({ subject: draftSubject(draft.id), kinds: ['update_drafted'] })
          })
        )
      }),
      delete: Effect.fn('ProjectCommands.delete')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const project = yield* projectIn(missions, input.workspaceId, input.projectId)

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
