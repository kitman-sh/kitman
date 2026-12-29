import { missionPath } from '~~/shared/types/mission-copy'
import { Atom } from '@effect/atom-vue'
import { LiveEventTypes, writtenFromText, type MissionReleaseRequest } from '@kitman/core/browser'
import type {
  MissionDeliveryGrant,
  MissionDeliveryGrantActList,
  MissionDeliveryGrantSet,
  Project,
  ProjectCreate,
  ProjectEdit,
  ProjectUpdate,
  ProjectUpdateDraftList,
  ProjectUpdatePost,
  MilestoneCreate,
  MilestoneUpdate
} from '@kitman-sh/sdk/effect'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { innerFamily } from './inner-family'
import { kitmanRuntime, taggedWith, withApi } from './kitman-atoms'
import { releasesKey } from './releases'
import { readPages, taskKeys } from './task-atoms'

type Milestone = Project['milestones'][number]

export const missionStatuses = [
  { value: 'planned', label: 'Planned', icon: 'i-lucide-circle-dashed' },
  { value: 'active', label: 'Active', icon: 'i-lucide-circle-play' },
  { value: 'paused', label: 'Paused', icon: 'i-lucide-circle-pause' },
  { value: 'completed', label: 'Completed', icon: 'i-lucide-circle-check' },
  { value: 'canceled', label: 'Canceled', icon: 'i-lucide-circle-x' }
] as const

export const statusLabel = (status: Project['status']) =>
  missionStatuses.find(candidate => candidate.value === status)?.label ?? status

export const progressPercent = (progress: { readonly completed: number; readonly total: number }) =>
  progress.total === 0 ? 0 : Math.round((progress.completed / progress.total) * 100)

export const meter = (progress: { readonly completed: number; readonly total: number }) => {
  const value = progressPercent(progress)

  return { value, label: `${value}%` }
}

/** What a progress meter counts, in words beside its percentage. */
export const tasksDone = (progress: { readonly completed: number; readonly total: number }) =>
  `${progress.completed} of ${progress.total} ${progress.total === 1 ? 'Task' : 'Tasks'} done`

export const missionHealths = [
  { health: 'off_track', label: 'Off track', color: 'error' },
  { health: 'at_risk', label: 'At risk', color: 'warning' },
  { health: 'on_track', label: 'On track', color: 'success' }
] as const satisfies readonly {
  readonly health: ProjectUpdate['health']
  readonly label: string
  readonly color: string
}[]

/** A health in words, so it never rests on colour alone. */
export const healthChip = (health: ProjectUpdate['health'] | undefined) => {
  const found = missionHealths.find(candidate => candidate.health === health)

  return found === undefined
    ? { label: 'No update', color: 'neutral' as const }
    : { label: found.label, color: found.color }
}

export const missionFilters = [
  { value: 'active', label: 'Active' },
  { value: 'planned', label: 'Planned' },
  { value: 'mine', label: 'I lead' },
  { value: 'all', label: 'All' }
] as const

export type MissionFilter = (typeof missionFilters)[number]['value']

type VisionName = { readonly id: string; readonly name: string }

const kept = (project: Project, filter: MissionFilter, me: string | undefined) =>
  filter === 'all' ? true : filter === 'mine' ? me !== undefined && project.leadId === me : project.status === filter

/** The filters with how many Projects each shows, so a filter that hides some still says they are there. */
export const missionFilterChips = (projects: readonly Project[], me: string | undefined) =>
  missionFilters.map(filter => ({
    ...filter,
    count: projects.filter(project => kept(project, filter.value, me)).length
  }))

/** The Projects table: those the filter keeps, "I lead" meaning `me` is the lead, each with its Vision. */
export const missionRows = (
  projects: readonly Project[],
  visions: readonly VisionName[],
  filter: MissionFilter,
  me: string | undefined
) =>
  projects.flatMap(project =>
    kept(project, filter, me)
      ? [
          {
            id: project.id,
            name: project.name,
            to: missionPath(project.id),
            vision: visions.find(vision => vision.id === project.visionId)?.name,
            health: healthChip(project.health),
            teams: project.teams.map(team => team.key),
            meter: meter(project.progress),
            progress: project.progress,
            ...(project.leadId === undefined ? undefined : { leadId: project.leadId }),
            ...(project.targetDate === undefined ? undefined : { targetDate: project.targetDate })
          }
        ]
      : []
  )

/** The Project page's Latest update card, from its Updates newest first. */
export const latestUpdateCard = (updates: readonly ProjectUpdate[], nameOf: (userId: string) => string) => {
  const [latest] = updates

  return latest === undefined
    ? { empty: 'No update yet. Leads post one a week; Visions show the latest.' }
    : {
        latest: {
          author:
            latest.autoPosted !== undefined && latest.draftedBy.kind === 'agent'
              ? latest.draftedBy.agent
              : nameOf(latest.authorId),
          byline:
            latest.autoPosted !== undefined
              ? `Posted by the PM (auto-post allowed by ${nameOf(latest.autoPosted.grantedBy)})`
              : `Drafted by ${latest.draftedBy.kind === 'agent' ? latest.draftedBy.agent : nameOf(latest.draftedBy.userId)}, approved by ${latest.approvedBy === undefined ? 'nobody' : nameOf(latest.approvedBy)}`,
          health: healthChip(latest.health),
          note: latest.note,
          postedAt: latest.postedAt
        }
      }
}

type ProjectUpdateDraft = ProjectUpdateDraftList['items'][number]

/** Draft with an agent, and the oldest draft waiting for the viewer. */
export const draftCard = (
  drafts: readonly ProjectUpdateDraft[],
  options: { readonly projectName: string; readonly starting: boolean }
) => {
  const [draft] = drafts
  const button = { label: 'Draft with an agent', disabled: options.starting }

  return draft === undefined
    ? { button }
    : {
        button,
        ready: {
          title: 'Draft ready for you',
          detail: `${writtenFromText(draft.writtenFrom)} Check it, set the health and post it.`,
          review: { label: 'Review draft', ariaLabel: `Review draft for ${options.projectName}`, draft }
        }
      }
}

type Planned = { readonly team: { readonly id: string }; readonly milestoneId?: string }

/** Tasks under each Milestone in order, then those in none when there are any; only `teamId`'s when it is given. */
export const tasksByMilestone = <T extends Planned>(
  tasks: readonly T[],
  milestones: readonly Pick<Milestone, 'id' | 'name'>[],
  teamId?: string
) => {
  const shown = teamId === undefined ? tasks : tasks.filter(task => task.team.id === teamId)
  const unplaced = shown.filter(task => !milestones.some(milestone => milestone.id === task.milestoneId))

  return [
    ...milestones.map(milestone => ({ milestone, tasks: shown.filter(task => task.milestoneId === milestone.id) })),
    ...(unplaced.length === 0 ? [] : [{ milestone: undefined, tasks: unplaced }])
  ]
}

/** The Milestones' ids with `milestoneId` moved `by` places, kept within the list. */
export const moveMilestone = (milestones: readonly Pick<Milestone, 'id'>[], milestoneId: string, by: -1 | 1) => {
  const ids = milestones.map(milestone => milestone.id)
  const from = ids.indexOf(milestoneId)
  const to = from + by

  if (from === -1 || to < 0 || to >= ids.length) return ids

  ids.splice(from, 1)
  ids.splice(to, 0, milestoneId)

  return ids
}

/** Project reads change with any Task in the Workspace, since Task states make their progress. */
export const missionsKey = (workspaceId: string) => `workspace:${workspaceId}:projects`

const reactive = (workspaceId: string) => [
  missionsKey(workspaceId),
  taskKeys.anyTask(workspaceId),
  taskKeys.workspace(workspaceId)
]

export const missionsAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.listMissions(workspaceId))).pipe(taggedWith(reactive(workspaceId)))
)

/** Run changes carry no keys, so the page reads it again on `isMissionReleaseRunChange` too. */
export const missionAtom = Atom.family((workspaceId: string) =>
  innerFamily((projectId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.getMission(workspaceId, projectId)))
      .pipe(taggedWith([...reactive(workspaceId), releasesKey(workspaceId), taskKeys.latestRuns(workspaceId)]))
  )
)

/**
 * Whether a live event can move a Project's Release Runs: a change to one of `runIds`, or the status of a Run of no Task,
 * as Release Runs are, since a new one names no Project.
 */
export const isMissionReleaseRunChange = (
  event: { readonly type: string; readonly data: unknown; readonly taskid?: string | undefined },
  runIds: readonly string[]
) => {
  if (event.type !== LiveEventTypes.RunStatusChanged) return false

  const runId =
    RuntimeType.isObject(event.data) && event.data !== null && 'runId' in event.data ? event.data.runId : undefined

  return RuntimeType.isString(runId) && (runIds.includes(runId) || event.taskid === undefined)
}

export const missionProgressAtom = Atom.family((workspaceId: string) =>
  innerFamily((projectId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.getMissionProgress(workspaceId, projectId)))
      .pipe(taggedWith(reactive(workspaceId)))
  )
)

export const missionTasksAtom = Atom.family((workspaceId: string) =>
  innerFamily((projectId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listMissionTasks(workspaceId, projectId)))
      .pipe(taggedWith(reactive(workspaceId)))
  )
)

export const missionUpdatesAtom = Atom.family((workspaceId: string) =>
  innerFamily((projectId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listMissionUpdates(workspaceId, projectId)))
      .pipe(taggedWith([missionsKey(workspaceId)]))
  )
)

/** The drafts on the Mission waiting for the viewer. */
export const missionDraftsAtom = Atom.family((workspaceId: string) =>
  innerFamily((projectId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listMissionDrafts(workspaceId, projectId)))
      .pipe(taggedWith([missionsKey(workspaceId)]))
  )
)

type OfMission = { readonly workspaceId: string; readonly projectId: string }

const autoPostKey = (workspaceId: string, projectId: string) => `workspace:${workspaceId}:mission:${projectId}:autopost`

/** Whether the Mission's PM posts its Updates without approval, and who allowed it. */
export const missionAutoPostAtom = Atom.family((workspaceId: string) =>
  innerFamily((projectId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.getMissionAutoPost(workspaceId, projectId)))
      // A lead change lapses the grant, so a Mission edit reads it again.
      .pipe(taggedWith([autoPostKey(workspaceId, projectId), missionsKey(workspaceId)]))
  )
)

export const setMissionAutoPostAtom = kitmanRuntime.fn((input: OfMission & { readonly on: boolean }) =>
  withApi(api => api.setMissionAutoPost(input.workspaceId, input.projectId, { on: input.on })).pipe(
    Reactivity.mutation([autoPostKey(input.workspaceId, input.projectId)])
  )
)

export type ActiveDeliveryGrant = Extract<MissionDeliveryGrant, { readonly active: true }>

export type DeliveryCeiling = ActiveDeliveryGrant['ceiling']

export type DeliveryGrantAct = MissionDeliveryGrantActList['items'][number]

export const deliveryCeilings: readonly { readonly value: DeliveryCeiling; readonly label: string }[] = [
  { value: 'merge', label: 'Merge only' },
  { value: 'tag', label: 'Merge and tag' },
  { value: 'deploy', label: 'Merge, tag, and deploy' }
]

export const deliveryCeilingLabel = (ceiling: DeliveryCeiling) =>
  deliveryCeilings.find(candidate => candidate.value === ceiling)?.label ?? ceiling

export const deliveryActLabels: Record<DeliveryGrantAct['act'], string> = {
  merge: 'Merge',
  tag: 'Tag',
  deploy: 'Deploy'
}

export const deliveryOutcomeChips = {
  started: { label: 'Started', color: 'secondary' },
  enqueued: { label: 'Enqueued', color: 'secondary' },
  merged: { label: 'Merged', color: 'success' },
  tagged: { label: 'Tagged', color: 'success' },
  deployed: { label: 'Deployed', color: 'success' },
  published: { label: 'Published', color: 'success' },
  evicted: { label: 'Evicted', color: 'warning' },
  refused: { label: 'Refused', color: 'warning' },
  rolled_back: { label: 'Rolled back', color: 'warning' },
  failed: { label: 'Failed', color: 'error' },
  rollback_failed: { label: 'Rollback failed', color: 'error' },
  export_failed: { label: 'Export failed', color: 'error' },
  timed_out: { label: 'Timed out', color: 'error' }
} as const satisfies Record<DeliveryGrantAct['outcome'], { readonly label: string; readonly color: string }>

/** The viewer's calendar day of an instant, as a date input takes it. */
export const localDay = (instant: Date | string) => {
  const at = new Date(instant)
  const padded = (part: number, length: number) => String(part).padStart(length, '0')

  return `${padded(at.getFullYear(), 4)}-${padded(at.getMonth() + 1, 2)}-${padded(at.getDate(), 2)}`
}

/** The last instant of a date input's day where the viewer is, so a grant lasts through its end date. */
export const endOfLocalDay = (day: string) => new Date(`${day}T23:59:59.999`).toISOString()

const deliveryGrantKey = (workspaceId: string, projectId: string) =>
  `workspace:${workspaceId}:mission:${projectId}:delivery-grant`

const deliveryGrantActsKey = (workspaceId: string, projectId: string) =>
  `${deliveryGrantKey(workspaceId, projectId)}:acts`

/** What the Mission's PM may merge, tag and deploy without asking, and who allowed it. */
export const missionDeliveryGrantAtom = Atom.family((workspaceId: string) =>
  innerFamily((projectId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.getMissionDeliveryGrant(workspaceId, projectId)))
      // A lead change or the Mission's end revokes the grant, so a Mission edit reads it again.
      .pipe(taggedWith([deliveryGrantKey(workspaceId, projectId), missionsKey(workspaceId)]))
  )
)

/** How many pages of the Mission's recorded acts are loaded. */
export const missionDeliveryGrantActPagesAtom = Atom.family((_workspaceId: string) =>
  innerFamily((_projectId: string) => Atom.make(1))
)

/** Each merge, tag and deploy under any grant the Mission has had, newest first, as many pages as are loaded. */
export const missionDeliveryGrantActsAtom = Atom.family((workspaceId: string) =>
  innerFamily((projectId: string) =>
    kitmanRuntime
      .atom(get =>
        readPages(get(missionDeliveryGrantActPagesAtom(workspaceId)(projectId)), cursor =>
          withApi(api =>
            api.listMissionDeliveryGrantActs(workspaceId, projectId, cursor === undefined ? undefined : { cursor })
          )
        )
      )
      .pipe(taggedWith([deliveryGrantActsKey(workspaceId, projectId), ...reactive(workspaceId)]))
  )
)

const changesDeliveryGrant = ({ workspaceId, projectId }: OfMission) =>
  Reactivity.mutation([deliveryGrantKey(workspaceId, projectId), deliveryGrantActsKey(workspaceId, projectId)])

/** Gives the Mission a delivery grant, in place of any it has. */
export const setMissionDeliveryGrantAtom = kitmanRuntime.fn(
  (input: OfMission & { readonly grant: MissionDeliveryGrantSet }) =>
    withApi(api => api.setMissionDeliveryGrant(input.workspaceId, input.projectId, input.grant)).pipe(
      changesDeliveryGrant(input)
    )
)

export const revokeMissionDeliveryGrantAtom = kitmanRuntime.fn((input: OfMission) =>
  withApi(api => api.revokeMissionDeliveryGrant(input.workspaceId, input.projectId)).pipe(changesDeliveryGrant(input))
)

/** Starts the Project update Loop for the viewer; its draft arrives in their Inbox and on the Project. */
export const draftMissionUpdateAtom = kitmanRuntime.fn((input: OfMission) =>
  withApi(api =>
    api.startRun({ workspaceId: input.workspaceId, loop: 'mission-update', input: { missionId: input.projectId } })
  )
)

export const postMissionDraftAtom = kitmanRuntime.fn(
  (input: OfMission & { readonly draftId: string; readonly update: ProjectUpdatePost }) =>
    withApi(api => api.postMissionDraft(input.workspaceId, input.projectId, input.draftId, input.update)).pipe(
      Reactivity.mutation([missionsKey(input.workspaceId), `workspace:${input.workspaceId}:visions`])
    )
)

export const discardMissionDraftAtom = kitmanRuntime.fn((input: OfMission & { readonly draftId: string }) =>
  withApi(api => api.discardMissionDraft(input.workspaceId, input.projectId, input.draftId)).pipe(
    changesMissions(input.workspaceId)
  )
)

const changesMissions = (workspaceId: string) => Reactivity.mutation([missionsKey(workspaceId)])

export const createMissionAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly project: ProjectCreate }) =>
    withApi(api => api.createMission(input.workspaceId, input.project)).pipe(changesMissions(input.workspaceId))
)

export const updateMissionAtom = kitmanRuntime.fn((input: OfMission & { readonly project: ProjectEdit }) =>
  withApi(api => api.updateMission(input.workspaceId, input.projectId, input.project)).pipe(
    changesMissions(input.workspaceId)
  )
)

export const addMissionMemberAtom = kitmanRuntime.fn((input: OfMission & { readonly userId: string }) =>
  withApi(api => api.addMissionMember(input.workspaceId, input.projectId, { userId: input.userId })).pipe(
    changesMissions(input.workspaceId)
  )
)

export const removeMissionMemberAtom = kitmanRuntime.fn((input: OfMission & { readonly userId: string }) =>
  withApi(api => api.removeMissionMember(input.workspaceId, input.projectId, input.userId)).pipe(
    changesMissions(input.workspaceId)
  )
)

/** Its Project and the Visions grouping it show the new health. */
export const postMissionUpdateAtom = kitmanRuntime.fn((input: OfMission & { readonly update: ProjectUpdatePost }) =>
  withApi(api => api.postMissionUpdate(input.workspaceId, input.projectId, input.update)).pipe(
    Reactivity.mutation([missionsKey(input.workspaceId), `workspace:${input.workspaceId}:visions`])
  )
)

/** Deletes a Project; its Tasks are read again out of it. */
export const deleteMissionAtom = kitmanRuntime.fn((input: OfMission) =>
  withApi(api => api.deleteMission(input.workspaceId, input.projectId)).pipe(
    Reactivity.mutation([missionsKey(input.workspaceId), taskKeys.workspace(input.workspaceId)])
  )
)

export const addMilestoneAtom = kitmanRuntime.fn((input: OfMission & { readonly milestone: MilestoneCreate }) =>
  withApi(api => api.createMilestone(input.workspaceId, input.projectId, input.milestone)).pipe(
    changesMissions(input.workspaceId)
  )
)

export const updateMilestoneAtom = kitmanRuntime.fn(
  (input: OfMission & { readonly milestoneId: string; readonly milestone: MilestoneUpdate }) =>
    withApi(api => api.updateMilestone(input.workspaceId, input.projectId, input.milestoneId, input.milestone)).pipe(
      changesMissions(input.workspaceId)
    )
)

export const reorderMilestonesAtom = kitmanRuntime.fn(
  (input: OfMission & { readonly milestoneIds: readonly string[] }) =>
    withApi(api =>
      api.reorderMilestones(input.workspaceId, input.projectId, { milestoneIds: [...input.milestoneIds] })
    ).pipe(changesMissions(input.workspaceId))
)

/** Deletes a Milestone; its Tasks are read again out of it. */
export const deleteMilestoneAtom = kitmanRuntime.fn((input: OfMission & { readonly milestoneId: string }) =>
  withApi(api => api.deleteMilestone(input.workspaceId, input.projectId, input.milestoneId)).pipe(
    Reactivity.mutation([missionsKey(input.workspaceId), taskKeys.workspace(input.workspaceId)])
  )
)

/** Release now, or with `preview` what it would do; a start changes the Project's Releases and Runs. */
export const releaseMissionAtom = kitmanRuntime.fn((input: OfMission & { readonly request: MissionReleaseRequest }) =>
  withApi(api => api.releaseMission(input.workspaceId, input.projectId, input.request)).pipe(
    Reactivity.mutation(
      input.request.preview === true
        ? []
        : [missionsKey(input.workspaceId), releasesKey(input.workspaceId), taskKeys.latestRuns(input.workspaceId)]
    )
  )
)
