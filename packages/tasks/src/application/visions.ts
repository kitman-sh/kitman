import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  HealthCounts,
  Vision,
  VisionChanged,
  VisionDeleteNotAllowed,
  MissionLinkNotAllowed,
  VisionId,
  VisionNotFound,
  VisionOwnerNotAllowed,
  visionRollup,
  MissionHasOwnPm,
  type LastMember,
  MemberNotInWorkspace,
  membersWithout,
  PeopleOnly,
  MissionHealth,
  MissionId,
  MissionName,
  MissionNotFound,
  MissionProjectedStatus,
  MissionStatus,
  Progress,
  TargetDate,
  UserId,
  Visibility,
  withVisibility,
  allCatalogMeasures,
  sameMembers,
  type Actor,
  type Mission
} from '../domain'
import {
  AuditLog,
  CatalogMeasures,
  Ids,
  MeasureRepository,
  VisionRepository,
  MissionRepository,
  MissionStatuses,
  TeamDirectory,
  VisionEventAdmission,
  MissionEvents,
  MissionCompletion,
  WorkTransaction
} from './ports'
import { mayChangeMeasures } from './measures'
import { currentDate } from './clock'
import { healthOf, progressOf, RemovedVisionLinkView, removedVisionLinksOf, type Member } from './missions'

export const GroupedMissionView = Schema.Struct({
  id: MissionId,
  name: Schema.String,
  status: MissionStatus,
  leadId: Schema.optionalKey(UserId),
  targetDate: Schema.optionalKey(Schema.String),
  progress: Progress,
  health: Schema.optionalKey(MissionHealth),
  projectedStatus: MissionProjectedStatus
})

export type GroupedMissionView = typeof GroupedMissionView.Type

export const VisionView = Schema.Struct({
  id: VisionId,
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  ownerId: Schema.optionalKey(UserId),
  status: MissionStatus,
  targetDate: Schema.optionalKey(Schema.String),
  progress: Progress,
  health: HealthCounts,
  projects: Schema.Array(GroupedMissionView),
  /** Only those whose Project the reader can also see. */
  removedVisionLinks: Schema.Array(RemovedVisionLinkView),
  visibility: Visibility,
  memberIds: Schema.Array(UserId),
  /** When it first became active; its measures are charted from then. */
  activatedAt: Schema.optionalKey(Schema.String),
  revision: Schema.Int
})

export type VisionView = typeof VisionView.Type

export const VisionList = Schema.Struct({ items: Schema.Array(VisionView) })

export type VisionList = typeof VisionList.Type

/** A new Vision: planned, and owned by its creator, unless it says otherwise. */
export const VisionCreate = Schema.Struct({
  name: MissionName,
  description: Schema.optionalKey(Schema.String),
  ownerId: Schema.optionalKey(UserId),
  status: Schema.optionalKey(MissionStatus),
  targetDate: Schema.optionalKey(TargetDate)
})

/** A change to a Vision; an empty description, or a null owner or target date, removes it. Only a person may change its visibility. */
export const VisionUpdate = Schema.Struct({
  name: Schema.optionalKey(MissionName),
  description: Schema.optionalKey(Schema.String),
  ownerId: Schema.optionalKey(Schema.NullOr(UserId)),
  status: Schema.optionalKey(MissionStatus),
  targetDate: Schema.optionalKey(Schema.NullOr(TargetDate)),
  visibility: Schema.optionalKey(Visibility)
})

type InWorkspace = { readonly workspaceId: string }

type OfVision = InWorkspace & { readonly visionId: VisionId }

type ByActor = { readonly actor: Actor }

type OfLink = OfVision & ByActor & { readonly projectId: MissionId }

type VisionError = VisionNotFound | VisionChanged

export class VisionQueries extends Context.Service<
  VisionQueries,
  {
    readonly list: (input: InWorkspace) => Effect.Effect<VisionList>
    readonly get: (input: OfVision) => Effect.Effect<VisionView, VisionNotFound>
  }
>()('@kitman/tasks/VisionQueries') {}

export class VisionCommands extends Context.Service<
  VisionCommands,
  {
    readonly create: (
      input: InWorkspace & ByActor & typeof VisionCreate.Type
    ) => Effect.Effect<VisionView, MemberNotInWorkspace>
    readonly update: (
      input: OfVision & ByActor & typeof VisionUpdate.Type
    ) => Effect.Effect<VisionView, VisionError | MemberNotInWorkspace | PeopleOnly | VisionOwnerNotAllowed>
    readonly addMember: (
      input: OfVision & ByActor & typeof Member.Type
    ) => Effect.Effect<VisionView, VisionError | MemberNotInWorkspace>
    /** A private Vision keeps its last member. */
    readonly removeMember: (
      input: OfVision & ByActor & typeof Member.Type
    ) => Effect.Effect<VisionView, VisionError | LastMember>
    /** Deletes the Vision and its measures; the Projects it grouped stay. For its owner or an admin, in person. */
    readonly delete: (input: OfVision & ByActor) => Effect.Effect<void, VisionNotFound | VisionDeleteNotAllowed>
    /** Changing the Vision of a Mission that has a lead or serves a Vision is for its lead, that Vision's owner or an admin. */
    /** A Mission with its own PM joins no Vision until that PM is turned off. */
    readonly linkProject: (
      input: OfLink
    ) => Effect.Effect<VisionView, VisionNotFound | MissionNotFound | MissionLinkNotAllowed | MissionHasOwnPm>
    readonly unlinkProject: (
      input: OfLink
    ) => Effect.Effect<VisionView, VisionNotFound | MissionNotFound | MissionLinkNotAllowed>
  }
>()('@kitman/tasks/VisionCommands') {}

const visionWith = (vision: Vision, memberIds: readonly UserId[]) => {
  const { memberIds: _, ...rest } = vision

  return new Vision({ ...rest, memberIds })
}

const visionIn = (visions: typeof VisionRepository.Service, workspaceId: string, visionId: VisionId) =>
  Effect.flatMap(visions.find(visionId), found =>
    Option.isSome(found) && found.value.workspaceId === workspaceId
      ? Effect.succeed(found.value)
      : Effect.fail(new VisionNotFound({ visionId }))
  )

/** Gives each of `shown`, of the Workspace's Visions, its view, its Projects in name order. */
const viewsIn = (
  visions: typeof VisionRepository.Service,
  missions: typeof MissionRepository.Service,
  statuses: typeof MissionStatuses.Service,
  workspaceId: string,
  shown: readonly Vision[]
) =>
  Effect.gen(function* () {
    const [links, found, progress, health, removed] = yield* Effect.all(
      [
        visions.links(workspaceId),
        missions.inWorkspace(workspaceId),
        progressOf(missions, workspaceId),
        healthOf(missions, workspaceId),
        removedVisionLinksOf(visions, workspaceId)
      ],
      { concurrency: 'unbounded' }
    )

    const missionsOf = (vision: Vision) =>
      found.filter(project => links.some(link => link.visionId === vision.id && link.projectId === project.id))

    const statusOf = yield* statuses.of(shown.flatMap(missionsOf))

    return (vision: Vision): VisionView => {
      const grouped = missionsOf(vision).map(project =>
        groupedView(project, progress(project).overall, health(project.id), statusOf(project))
      )

      return {
        id: vision.id,
        name: vision.name,
        ...(vision.description === undefined ? undefined : { description: vision.description }),
        ...(vision.ownerId === undefined ? undefined : { ownerId: vision.ownerId }),
        status: vision.status,
        ...(vision.targetDate === undefined ? undefined : { targetDate: vision.targetDate }),
        ...visionRollup(grouped),
        projects: grouped,
        removedVisionLinks: removed.filter(link => link.visionId === vision.id),
        visibility: vision.visibility,
        memberIds: vision.memberIds,
        ...(vision.activatedAt === undefined ? undefined : { activatedAt: vision.activatedAt.toISOString() }),
        revision: vision.revision
      }
    }
  })

const groupedView = (
  project: Mission,
  progress: Progress,
  health: MissionHealth | undefined,
  projectedStatus: MissionProjectedStatus
): GroupedMissionView => ({
  id: project.id,
  name: project.name,
  status: project.status,
  ...(project.leadId === undefined ? undefined : { leadId: project.leadId }),
  ...(project.targetDate === undefined ? undefined : { targetDate: project.targetDate }),
  progress,
  ...(health === undefined ? undefined : { health }),
  projectedStatus
})

export const VisionQueriesLive = Layer.effect(
  VisionQueries,
  Effect.gen(function* () {
    const visions = yield* VisionRepository
    const missions = yield* MissionRepository
    const statuses = yield* MissionStatuses

    return VisionQueries.of({
      list: Effect.fn('VisionQueries.list')(function* (input) {
        const found = yield* visions.inWorkspace(input.workspaceId)
        const view = yield* viewsIn(visions, missions, statuses, input.workspaceId, found)

        return { items: found.map(view) }
      }),
      get: Effect.fn('VisionQueries.get')(function* (input) {
        const vision = yield* visionIn(visions, input.workspaceId, input.visionId)

        return (yield* viewsIn(visions, missions, statuses, input.workspaceId, [vision]))(vision)
      })
    })
  })
)

export const VisionCommandsLive = Layer.effect(
  VisionCommands,
  Effect.gen(function* () {
    const visions = yield* VisionRepository
    const missions = yield* MissionRepository
    const statuses = yield* MissionStatuses
    const directory = yield* TeamDirectory
    const transaction = yield* WorkTransaction
    const ids = yield* Ids
    const audit = yield* AuditLog
    const measures = yield* MeasureRepository
    const catalog = yield* CatalogMeasures
    const visionEvents = yield* VisionEventAdmission
    const missionEvents = yield* MissionEvents
    const completion = yield* MissionCompletion

    /** The Mission now serves `to`, or no Vision, in place of `from`. */
    const relinked = (
      workspaceId: string,
      missionId: MissionId,
      from: VisionId | undefined,
      to: VisionId | undefined
    ) =>
      Effect.flatMap(currentDate, at =>
        missionEvents.visionChanged({
          workspaceId,
          missionId,
          from,
          to,
          occurrence: `${from ?? 'none'}:${to ?? 'none'}:${at.getTime()}`,
          at
        })
      )

    const recorded = (input: InWorkspace & ByActor, verb: string, visionId: VisionId) =>
      audit.record({
        workspaceId: input.workspaceId,
        actor: input.actor,
        action: `vision.${verb}`,
        entity: { type: 'vision', id: visionId }
      })

    const refuseStranger = (workspaceId: string, ownerId: UserId | null | undefined) =>
      ownerId === undefined || ownerId === null
        ? Effect.void
        : Effect.flatMap(directory.peopleAmong(workspaceId, [ownerId]), people =>
            people.length > 0 ? Effect.void : Effect.fail(new MemberNotInWorkspace({ userId: ownerId }))
          )

    /** Deleting unlinks its Missions, and a Mission left with no lead and no Vision is open for anyone to link to their own. */
    const refuseDelete = (input: ByActor & { readonly workspaceId: string }, vision: Vision) =>
      Effect.gen(function* () {
        if (!(yield* mayChangeMeasures(directory, input.workspaceId, vision, input.actor)))
          return yield* new VisionDeleteNotAllowed({ visionId: vision.id })
      })

    /** The Vision's owner reviews its Missions' Memory, so a Mission already led or served keeps who it serves unless they agree. */
    const refuseRelink = (input: OfLink, vision: Vision, change: 'link' | 'unlink') =>
      Effect.gen(function* () {
        const { leadId, served, pmRunId } = yield* visions.assignment(vision, input.projectId)
        const changes = change === 'link' ? served?.id !== vision.id : served?.id === vision.id

        if (!changes || (leadId === undefined && served === undefined)) return { changes, pmRunId }

        const person = input.actor.type === 'human' ? input.actor.id : input.actor.onBehalfOf

        if (person !== undefined) {
          if (person === leadId || person === served?.ownerId) return { changes, pmRunId }

          if ((yield* directory.adminsOf(input.workspaceId)).includes(UserId.make(person))) return { changes, pmRunId }
        }

        return yield* new MissionLinkNotAllowed({ projectId: input.projectId })
      })

    const viewOf = (vision: Vision) =>
      Effect.map(viewsIn(visions, missions, statuses, vision.workspaceId, [vision]), view => view(vision))

    /** Saves what `change` makes of the Vision, one revision on, and gives its view. */
    const revise = <E>(input: OfVision & ByActor, verb: string, change: (vision: Vision) => Effect.Effect<Vision, E>) =>
      transaction.run(
        Effect.gen(function* () {
          const current = yield* visionIn(visions, input.workspaceId, input.visionId)
          const { revision: _, ...changed } = yield* change(current)
          const next = new Vision({ ...changed, revision: current.revision + 1 })

          if (!(yield* visions.update(next, current.revision)))
            return yield* new VisionChanged({ visionId: current.id })

          yield* recorded(input, verb, next.id)

          const revised = {
            workspaceId: next.workspaceId,
            visionId: next.id,
            occurrence: String(next.revision),
            at: yield* currentDate
          }

          if (current.status !== next.status)
            yield* visionEvents.statusChanged({ ...revised, from: current.status, to: next.status })

          if (current.ownerId !== next.ownerId)
            yield* visionEvents.ownerChanged({ ...revised, from: current.ownerId, to: next.ownerId })

          const activated = next.status === 'active' && current.status !== 'active'

          if (activated || next.visibility !== current.visibility || !sameMembers(next.memberIds, current.memberIds))
            yield* catalog.recompute(
              [
                {
                  kind: 'vision',
                  visionId: next.id,
                  ...(activated
                    ? undefined
                    : { before: { visibility: current.visibility, memberIds: current.memberIds } })
                }
              ],
              { key: `vision:${next.id}:${next.revision}`, at: yield* currentDate, measures: allCatalogMeasures }
            )

          return yield* viewOf(next)
        })
      )

    const projectIn = (workspaceId: string, projectId: MissionId) =>
      Effect.flatMap(missions.find(projectId), found =>
        Option.isSome(found) && found.value.workspaceId === workspaceId
          ? Effect.void
          : Effect.fail(new MissionNotFound({ projectId }))
      )

    return VisionCommands.of({
      create: Effect.fn('VisionCommands.create')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const ownerId = input.ownerId ?? (input.actor.type === 'human' ? UserId.make(input.actor.id) : undefined)

            yield* refuseStranger(input.workspaceId, ownerId)

            const vision = new Vision({
              id: VisionId.make(yield* ids.next),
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
              ...(input.status === 'active'
                ? { activatedAt: yield* currentDate, lastActivatedAt: yield* currentDate }
                : undefined),
              revision: 1
            })

            yield* visions.insert(vision)
            yield* recorded(input, 'created', vision.id)

            return yield* viewOf(vision)
          })
        )
      }),
      update: Effect.fn('VisionCommands.update')(function* (input) {
        const visibility = input.visibility

        if (visibility !== undefined && input.actor.type !== 'human')
          return yield* new PeopleOnly({ action: "change a Vision's visibility" })

        return yield* revise(input, 'updated', current =>
          Effect.gen(function* () {
            yield* refuseStranger(input.workspaceId, input.ownerId)

            // The owner may change the Vision's measures, so only someone who may already can hand that on.
            if (
              (input.ownerId ?? undefined) !== current.ownerId &&
              input.ownerId !== undefined &&
              !(yield* mayChangeMeasures(directory, input.workspaceId, current, input.actor))
            )
              return yield* new VisionOwnerNotAllowed({ visionId: current.id })

            const shared =
              visibility === undefined ? current : withVisibility(current, visibility, UserId.make(input.actor.id))

            const { description: _, ownerId: __, targetDate: ___, ...rest } = current
            const description = input.description ?? current.description
            const ownerId = input.ownerId === undefined ? current.ownerId : input.ownerId
            const targetDate = input.targetDate === undefined ? current.targetDate : input.targetDate

            return new Vision({
              ...rest,
              visibility: shared.visibility,
              memberIds: shared.memberIds,
              ...(input.name === undefined ? undefined : { name: input.name }),
              ...(input.status === undefined ? undefined : { status: input.status }),
              ...(input.status === 'active' && current.activatedAt === undefined
                ? { activatedAt: yield* currentDate }
                : undefined),
              ...(input.status === 'active' && current.status !== 'active'
                ? { lastActivatedAt: yield* currentDate }
                : undefined),
              ...(description === undefined || description === '' ? undefined : { description }),
              ...(ownerId === undefined || ownerId === null ? undefined : { ownerId }),
              ...(targetDate === undefined || targetDate === null ? undefined : { targetDate })
            })
          })
        )
      }),
      addMember: Effect.fn('VisionCommands.addMember')(function* (input) {
        return yield* revise(input, 'member_added', current =>
          Effect.as(
            refuseStranger(input.workspaceId, input.userId),
            visionWith(
              current,
              current.memberIds.includes(input.userId) ? current.memberIds : [...current.memberIds, input.userId]
            )
          )
        )
      }),
      removeMember: Effect.fn('VisionCommands.removeMember')(function* (input) {
        return yield* revise(input, 'member_removed', current =>
          Effect.map(Effect.fromResult(membersWithout(current, input.userId)), memberIds =>
            visionWith(current, memberIds)
          )
        )
      }),
      delete: Effect.fn('VisionCommands.delete')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            yield* measures.holdForDeletion(input.workspaceId, input.visionId)

            const vision = yield* visionIn(visions, input.workspaceId, input.visionId)

            yield* refuseDelete(input, vision)

            const served = (yield* visions.links(input.workspaceId)).filter(link => link.visionId === vision.id)

            // Before the Mission rows it unlinks, as recording their Vision change takes it.
            if (served.length > 0) yield* completion.lock(input.workspaceId)

            yield* visions.delete(vision)

            for (const link of served) yield* relinked(input.workspaceId, link.projectId, vision.id, undefined)
            yield* recorded(input, 'deleted', vision.id)
          })
        )
      }),
      linkProject: Effect.fn('VisionCommands.linkProject')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const vision = yield* visionIn(visions, input.workspaceId, input.visionId)

            yield* projectIn(input.workspaceId, input.projectId)
            const { changes, pmRunId } = yield* refuseRelink(input, vision, 'link')

            if (changes && pmRunId !== undefined)
              return yield* new MissionHasOwnPm({ missionId: input.projectId, runId: pmRunId })
            // Before the Mission row it writes, as recording its Vision change takes it.
            yield* completion.lock(input.workspaceId)

            const linked = yield* visions.link(vision, input.projectId)

            if (linked !== false) {
              yield* catalog.recompute(
                [
                  { kind: 'mission', missionId: input.projectId, visionId: vision.id },
                  ...(linked.replaced === undefined
                    ? []
                    : [{ kind: 'mission' as const, missionId: input.projectId, visionId: linked.replaced.id }])
                ],
                {
                  key: `mission:${input.projectId}:linked:${yield* ids.next}`,
                  at: yield* currentDate,
                  measures: allCatalogMeasures
                }
              )
              // Workspace audit is not filtered by Vision membership, so it would name a private one to non-members.

              if (linked.replaced?.visibility === 'workspace')
                yield* recorded(input, 'project_unlinked', linked.replaced.id)
              yield* recorded(input, 'project_linked', vision.id)
              yield* relinked(input.workspaceId, input.projectId, linked.replaced?.id, vision.id)
            }

            return yield* viewOf(vision)
          })
        )
      }),
      unlinkProject: Effect.fn('VisionCommands.unlinkProject')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const vision = yield* visionIn(visions, input.workspaceId, input.visionId)

            yield* projectIn(input.workspaceId, input.projectId)
            yield* refuseRelink(input, vision, 'unlink')
            // Before the Mission row it writes, as recording its Vision change takes it.
            yield* completion.lock(input.workspaceId)

            if (yield* visions.unlink(vision, input.projectId)) {
              yield* recorded(input, 'project_unlinked', vision.id)
              yield* relinked(input.workspaceId, input.projectId, vision.id, undefined)
              yield* catalog.recompute([{ kind: 'mission', missionId: input.projectId, visionId: vision.id }], {
                key: `mission:${input.projectId}:unlinked:${yield* ids.next}`,
                at: yield* currentDate,
                measures: allCatalogMeasures
              })
            }

            return yield* viewOf(vision)
          })
        )
      })
    })
  })
)
