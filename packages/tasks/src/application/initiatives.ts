import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  HealthCounts,
  Initiative,
  InitiativeChanged,
  InitiativeId,
  InitiativeNotFound,
  initiativeRollup,
  type LastMember,
  MemberNotInWorkspace,
  membersWithout,
  PeopleOnly,
  ProjectHealth,
  ProjectId,
  ProjectName,
  ProjectNotFound,
  ProjectStatus,
  Progress,
  TargetDate,
  UserId,
  Visibility,
  withVisibility,
  type Actor,
  type Project
} from '../domain'
import { AuditLog, Ids, InitiativeRepository, ProjectRepository, TeamDirectory, WorkTransaction } from './ports'
import { healthOf, progressOf, type Member } from './projects'

export const GroupedProjectView = Schema.Struct({
  id: ProjectId,
  name: Schema.String,
  status: ProjectStatus,
  leadId: Schema.optionalKey(UserId),
  targetDate: Schema.optionalKey(Schema.String),
  progress: Progress,
  health: Schema.optionalKey(ProjectHealth)
})

export type GroupedProjectView = typeof GroupedProjectView.Type

export const InitiativeView = Schema.Struct({
  id: InitiativeId,
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  ownerId: Schema.optionalKey(UserId),
  status: ProjectStatus,
  targetDate: Schema.optionalKey(Schema.String),
  progress: Progress,
  health: HealthCounts,
  projects: Schema.Array(GroupedProjectView),
  visibility: Visibility,
  memberIds: Schema.Array(UserId),
  revision: Schema.Int
})

export type InitiativeView = typeof InitiativeView.Type

export const InitiativeList = Schema.Struct({ items: Schema.Array(InitiativeView) })

export type InitiativeList = typeof InitiativeList.Type

/** A new Initiative: planned, and owned by its creator, unless it says otherwise. */
export const InitiativeCreate = Schema.Struct({
  name: ProjectName,
  description: Schema.optionalKey(Schema.String),
  ownerId: Schema.optionalKey(UserId),
  status: Schema.optionalKey(ProjectStatus),
  targetDate: Schema.optionalKey(TargetDate)
})

/** A change to an Initiative; an empty description, or a null owner or target date, removes it. Only a person may change its visibility. */
export const InitiativeUpdate = Schema.Struct({
  name: Schema.optionalKey(ProjectName),
  description: Schema.optionalKey(Schema.String),
  ownerId: Schema.optionalKey(Schema.NullOr(UserId)),
  status: Schema.optionalKey(ProjectStatus),
  targetDate: Schema.optionalKey(Schema.NullOr(TargetDate)),
  visibility: Schema.optionalKey(Visibility)
})

type InWorkspace = { readonly workspaceId: string }

type OfInitiative = InWorkspace & { readonly initiativeId: InitiativeId }

type ByActor = { readonly actor: Actor }

type OfLink = OfInitiative & ByActor & { readonly projectId: ProjectId }

type InitiativeError = InitiativeNotFound | InitiativeChanged

export class InitiativeQueries extends Context.Service<
  InitiativeQueries,
  {
    readonly list: (input: InWorkspace) => Effect.Effect<InitiativeList>
    readonly get: (input: OfInitiative) => Effect.Effect<InitiativeView, InitiativeNotFound>
  }
>()('@kitman/tasks/InitiativeQueries') {}

export class InitiativeCommands extends Context.Service<
  InitiativeCommands,
  {
    readonly create: (
      input: InWorkspace & ByActor & typeof InitiativeCreate.Type
    ) => Effect.Effect<InitiativeView, MemberNotInWorkspace>
    readonly update: (
      input: OfInitiative & ByActor & typeof InitiativeUpdate.Type
    ) => Effect.Effect<InitiativeView, InitiativeError | MemberNotInWorkspace | PeopleOnly>
    readonly addMember: (
      input: OfInitiative & ByActor & typeof Member.Type
    ) => Effect.Effect<InitiativeView, InitiativeError | MemberNotInWorkspace>
    /** A private Initiative keeps its last member. */
    readonly removeMember: (
      input: OfInitiative & ByActor & typeof Member.Type
    ) => Effect.Effect<InitiativeView, InitiativeError | LastMember>
    /** Deletes the Initiative; the Projects it grouped stay. */
    readonly delete: (input: OfInitiative & ByActor) => Effect.Effect<void, InitiativeNotFound>
    readonly linkProject: (input: OfLink) => Effect.Effect<InitiativeView, InitiativeNotFound | ProjectNotFound>
    readonly unlinkProject: (input: OfLink) => Effect.Effect<InitiativeView, InitiativeNotFound>
  }
>()('@kitman/tasks/InitiativeCommands') {}

const initiativeWith = (initiative: Initiative, memberIds: readonly UserId[]) => {
  const { memberIds: _, ...rest } = initiative

  return new Initiative({ ...rest, memberIds })
}

const initiativeIn = (
  initiatives: typeof InitiativeRepository.Service,
  workspaceId: string,
  initiativeId: InitiativeId
) =>
  Effect.flatMap(initiatives.find(initiativeId), found =>
    Option.isSome(found) && found.value.workspaceId === workspaceId
      ? Effect.succeed(found.value)
      : Effect.fail(new InitiativeNotFound({ initiativeId }))
  )

/** Gives each of the Workspace's Initiatives its view, its Projects in name order. */
const viewsIn = (
  initiatives: typeof InitiativeRepository.Service,
  projects: typeof ProjectRepository.Service,
  workspaceId: string
) =>
  Effect.map(
    Effect.all(
      [
        initiatives.links(workspaceId),
        projects.inWorkspace(workspaceId),
        progressOf(projects, workspaceId),
        healthOf(projects, workspaceId)
      ],
      { concurrency: 'unbounded' }
    ),
    ([links, found, progress, health]) =>
      (initiative: Initiative): InitiativeView => {
        const grouped = found
          .filter(project => links.some(link => link.initiativeId === initiative.id && link.projectId === project.id))
          .map(project => groupedView(project, progress(project).overall, health(project.id)))

        return {
          id: initiative.id,
          name: initiative.name,
          ...(initiative.description === undefined ? undefined : { description: initiative.description }),
          ...(initiative.ownerId === undefined ? undefined : { ownerId: initiative.ownerId }),
          status: initiative.status,
          ...(initiative.targetDate === undefined ? undefined : { targetDate: initiative.targetDate }),
          ...initiativeRollup(grouped),
          projects: grouped,
          visibility: initiative.visibility,
          memberIds: initiative.memberIds,
          revision: initiative.revision
        }
      }
  )

const groupedView = (project: Project, progress: Progress, health: ProjectHealth | undefined): GroupedProjectView => ({
  id: project.id,
  name: project.name,
  status: project.status,
  ...(project.leadId === undefined ? undefined : { leadId: project.leadId }),
  ...(project.targetDate === undefined ? undefined : { targetDate: project.targetDate }),
  progress,
  ...(health === undefined ? undefined : { health })
})

export const InitiativeQueriesLive = Layer.effect(
  InitiativeQueries,
  Effect.gen(function* () {
    const initiatives = yield* InitiativeRepository
    const projects = yield* ProjectRepository

    return InitiativeQueries.of({
      list: Effect.fn('InitiativeQueries.list')(function* (input) {
        const [view, found] = yield* Effect.all(
          [viewsIn(initiatives, projects, input.workspaceId), initiatives.inWorkspace(input.workspaceId)],
          { concurrency: 'unbounded' }
        )

        return { items: found.map(view) }
      }),
      get: Effect.fn('InitiativeQueries.get')(function* (input) {
        const initiative = yield* initiativeIn(initiatives, input.workspaceId, input.initiativeId)

        return (yield* viewsIn(initiatives, projects, input.workspaceId))(initiative)
      })
    })
  })
)

export const InitiativeCommandsLive = Layer.effect(
  InitiativeCommands,
  Effect.gen(function* () {
    const initiatives = yield* InitiativeRepository
    const projects = yield* ProjectRepository
    const directory = yield* TeamDirectory
    const transaction = yield* WorkTransaction
    const ids = yield* Ids
    const audit = yield* AuditLog

    const recorded = (input: InWorkspace & ByActor, verb: string, initiativeId: InitiativeId) =>
      audit.record({
        workspaceId: input.workspaceId,
        actor: input.actor,
        action: `initiative.${verb}`,
        entity: { type: 'initiative', id: initiativeId }
      })

    const refuseStranger = (workspaceId: string, ownerId: UserId | null | undefined) =>
      ownerId === undefined || ownerId === null
        ? Effect.void
        : Effect.flatMap(directory.peopleAmong(workspaceId, [ownerId]), people =>
            people.length > 0 ? Effect.void : Effect.fail(new MemberNotInWorkspace({ userId: ownerId }))
          )

    const viewOf = (initiative: Initiative) =>
      Effect.map(viewsIn(initiatives, projects, initiative.workspaceId), view => view(initiative))

    /** Saves what `change` makes of the Initiative, one revision on, and gives its view. */
    const revise = <E>(
      input: OfInitiative & ByActor,
      verb: string,
      change: (initiative: Initiative) => Effect.Effect<Initiative, E>
    ) =>
      transaction.run(
        Effect.gen(function* () {
          const current = yield* initiativeIn(initiatives, input.workspaceId, input.initiativeId)
          const { revision: _, ...changed } = yield* change(current)
          const next = new Initiative({ ...changed, revision: current.revision + 1 })

          if (!(yield* initiatives.update(next, current.revision)))
            return yield* new InitiativeChanged({ initiativeId: current.id })

          yield* recorded(input, verb, next.id)

          return yield* viewOf(next)
        })
      )

    const projectIn = (workspaceId: string, projectId: ProjectId) =>
      Effect.flatMap(projects.find(projectId), found =>
        Option.isSome(found) && found.value.workspaceId === workspaceId
          ? Effect.void
          : Effect.fail(new ProjectNotFound({ projectId }))
      )

    return InitiativeCommands.of({
      create: Effect.fn('InitiativeCommands.create')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const ownerId = input.ownerId ?? (input.actor.type === 'human' ? UserId.make(input.actor.id) : undefined)

            yield* refuseStranger(input.workspaceId, ownerId)

            const initiative = new Initiative({
              id: InitiativeId.make(yield* ids.next),
              workspaceId: input.workspaceId,
              name: input.name,
              ...(input.description === undefined || input.description === ''
                ? undefined
                : { description: input.description }),
              ...(ownerId === undefined ? undefined : { ownerId }),
              status: input.status ?? 'planned',
              ...(input.targetDate === undefined ? undefined : { targetDate: input.targetDate }),
              visibility: 'workspace',
              memberIds: input.actor.type === 'human' ? [UserId.make(input.actor.id)] : [],
              revision: 1
            })

            yield* initiatives.insert(initiative)
            yield* recorded(input, 'created', initiative.id)

            return yield* viewOf(initiative)
          })
        )
      }),
      update: Effect.fn('InitiativeCommands.update')(function* (input) {
        const visibility = input.visibility

        if (visibility !== undefined && input.actor.type !== 'human')
          return yield* new PeopleOnly({ action: "change an Initiative's visibility" })

        return yield* revise(input, 'updated', current =>
          Effect.gen(function* () {
            yield* refuseStranger(input.workspaceId, input.ownerId)

            const shared =
              visibility === undefined ? current : withVisibility(current, visibility, UserId.make(input.actor.id))

            const { description: _, ownerId: __, targetDate: ___, ...rest } = current
            const description = input.description ?? current.description
            const ownerId = input.ownerId === undefined ? current.ownerId : input.ownerId
            const targetDate = input.targetDate === undefined ? current.targetDate : input.targetDate

            return new Initiative({
              ...rest,
              visibility: shared.visibility,
              memberIds: shared.memberIds,
              ...(input.name === undefined ? undefined : { name: input.name }),
              ...(input.status === undefined ? undefined : { status: input.status }),
              ...(description === undefined || description === '' ? undefined : { description }),
              ...(ownerId === undefined || ownerId === null ? undefined : { ownerId }),
              ...(targetDate === undefined || targetDate === null ? undefined : { targetDate })
            })
          })
        )
      }),
      addMember: Effect.fn('InitiativeCommands.addMember')(function* (input) {
        return yield* revise(input, 'member_added', current =>
          Effect.as(
            refuseStranger(input.workspaceId, input.userId),
            initiativeWith(
              current,
              current.memberIds.includes(input.userId) ? current.memberIds : [...current.memberIds, input.userId]
            )
          )
        )
      }),
      removeMember: Effect.fn('InitiativeCommands.removeMember')(function* (input) {
        return yield* revise(input, 'member_removed', current =>
          Effect.map(Effect.fromResult(membersWithout(current, input.userId)), memberIds =>
            initiativeWith(current, memberIds)
          )
        )
      }),
      delete: Effect.fn('InitiativeCommands.delete')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const initiative = yield* initiativeIn(initiatives, input.workspaceId, input.initiativeId)

            yield* initiatives.delete(initiative)
            yield* recorded(input, 'deleted', initiative.id)
          })
        )
      }),
      linkProject: Effect.fn('InitiativeCommands.linkProject')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const initiative = yield* initiativeIn(initiatives, input.workspaceId, input.initiativeId)

            yield* projectIn(input.workspaceId, input.projectId)

            if (yield* initiatives.link(initiative, input.projectId))
              yield* recorded(input, 'project_linked', initiative.id)

            return yield* viewOf(initiative)
          })
        )
      }),
      unlinkProject: Effect.fn('InitiativeCommands.unlinkProject')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const initiative = yield* initiativeIn(initiatives, input.workspaceId, input.initiativeId)

            if (yield* initiatives.unlink(initiative, input.projectId))
              yield* recorded(input, 'project_unlinked', initiative.id)

            return yield* viewOf(initiative)
          })
        )
      })
    })
  })
)
