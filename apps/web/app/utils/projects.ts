import { Atom } from '@effect/atom-vue'
import { LiveEventTypes, writtenFromText, type ProjectReleaseRequest } from '@kitman/core/browser'
import type {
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
import { kitmanRuntime, withApi } from './kitman-atoms'
import { releasesKey } from './releases'
import { taskKeys } from './task-atoms'

type Milestone = Project['milestones'][number]

export const projectStatuses = [
  { value: 'planned', label: 'Planned', icon: 'i-lucide-circle-dashed' },
  { value: 'active', label: 'Active', icon: 'i-lucide-circle-play' },
  { value: 'paused', label: 'Paused', icon: 'i-lucide-circle-pause' },
  { value: 'completed', label: 'Completed', icon: 'i-lucide-circle-check' },
  { value: 'canceled', label: 'Canceled', icon: 'i-lucide-circle-x' }
] as const

export const statusLabel = (status: Project['status']) =>
  projectStatuses.find(candidate => candidate.value === status)?.label ?? status

export const progressPercent = (progress: { readonly completed: number; readonly total: number }) =>
  progress.total === 0 ? 0 : Math.round((progress.completed / progress.total) * 100)

export const meter = (progress: { readonly completed: number; readonly total: number }) => {
  const value = progressPercent(progress)

  return { value, label: `${value}%` }
}

/** What a progress meter counts, in words beside its percentage. */
export const tasksDone = (progress: { readonly completed: number; readonly total: number }) =>
  `${progress.completed} of ${progress.total} ${progress.total === 1 ? 'Task' : 'Tasks'} done`

export const projectHealths = [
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
  const found = projectHealths.find(candidate => candidate.health === health)

  return found === undefined
    ? { label: 'No update', color: 'neutral' as const }
    : { label: found.label, color: found.color }
}

export const projectFilters = [
  { value: 'active', label: 'Active' },
  { value: 'planned', label: 'Planned' },
  { value: 'mine', label: 'I lead' },
  { value: 'all', label: 'All' }
] as const

export type ProjectFilter = (typeof projectFilters)[number]['value']

type Grouping = { readonly name: string; readonly projects: readonly { readonly id: string }[] }

const kept = (project: Project, filter: ProjectFilter, me: string | undefined) =>
  filter === 'all' ? true : filter === 'mine' ? me !== undefined && project.leadId === me : project.status === filter

/** The filters with how many Projects each shows, so a filter that hides some still says they are there. */
export const projectFilterChips = (projects: readonly Project[], me: string | undefined) =>
  projectFilters.map(filter => ({
    ...filter,
    count: projects.filter(project => kept(project, filter.value, me)).length
  }))

/** The Projects table: those the filter keeps, "I lead" meaning `me` is the lead, each with its Initiatives. */
export const projectRows = (
  projects: readonly Project[],
  initiatives: readonly Grouping[],
  filter: ProjectFilter,
  me: string | undefined
) =>
  projects.flatMap(project =>
    kept(project, filter, me)
      ? [
          {
            id: project.id,
            name: project.name,
            to: `/projects/${encodeURIComponent(project.id)}`,
            initiatives: initiatives
              .flatMap(initiative =>
                initiative.projects.some(grouped => grouped.id === project.id) ? [initiative.name] : []
              )
              .join(' · '),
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
    ? { empty: 'No update yet. Leads post one a week; Initiatives show the latest.' }
    : {
        latest: {
          author: nameOf(latest.authorId),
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
export const projectsKey = (workspaceId: string) => `workspace:${workspaceId}:projects`

const reactive = (workspaceId: string) => [
  projectsKey(workspaceId),
  taskKeys.anyTask(workspaceId),
  taskKeys.workspace(workspaceId)
]

export const projectsAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.listProjects(workspaceId))).pipe(Atom.withReactivity(reactive(workspaceId)))
)

/** Run changes carry no keys, so the page reads it again on `isProjectReleaseRunChange` too. */
export const projectAtom = Atom.family((workspaceId: string) =>
  Atom.family((projectId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.getProject(workspaceId, projectId)))
      .pipe(Atom.withReactivity([...reactive(workspaceId), releasesKey(workspaceId), taskKeys.latestRuns(workspaceId)]))
  )
)

/**
 * Whether a live event can move a Project's Release Runs: a change to one of `runIds`, or the status of a Run of no Task,
 * as Release Runs are, since a new one names no Project.
 */
export const isProjectReleaseRunChange = (
  event: { readonly type: string; readonly data: unknown; readonly taskid?: string | undefined },
  runIds: readonly string[]
) => {
  if (event.type !== LiveEventTypes.RunStatusChanged) return false

  const runId =
    RuntimeType.isObject(event.data) && event.data !== null && 'runId' in event.data ? event.data.runId : undefined

  return RuntimeType.isString(runId) && (runIds.includes(runId) || event.taskid === undefined)
}

export const projectProgressAtom = Atom.family((workspaceId: string) =>
  Atom.family((projectId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.getProjectProgress(workspaceId, projectId)))
      .pipe(Atom.withReactivity(reactive(workspaceId)))
  )
)

export const projectTasksAtom = Atom.family((workspaceId: string) =>
  Atom.family((projectId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listProjectTasks(workspaceId, projectId)))
      .pipe(Atom.withReactivity(reactive(workspaceId)))
  )
)

export const projectUpdatesAtom = Atom.family((workspaceId: string) =>
  Atom.family((projectId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listProjectUpdates(workspaceId, projectId)))
      .pipe(Atom.withReactivity([projectsKey(workspaceId)]))
  )
)

/** The viewer's own drafts on the Project. */
export const projectDraftsAtom = Atom.family((workspaceId: string) =>
  Atom.family((projectId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listProjectDrafts(workspaceId, projectId)))
      .pipe(Atom.withReactivity([projectsKey(workspaceId)]))
  )
)

type OfProject = { readonly workspaceId: string; readonly projectId: string }

/** Starts the Project update Loop for the viewer; its draft arrives in their Inbox and on the Project. */
export const draftProjectUpdateAtom = kitmanRuntime.fn((input: OfProject) =>
  withApi(api =>
    api.startRun({ workspaceId: input.workspaceId, loop: 'project-update', input: { projectId: input.projectId } })
  )
)

export const postProjectDraftAtom = kitmanRuntime.fn(
  (input: OfProject & { readonly draftId: string; readonly update: ProjectUpdatePost }) =>
    withApi(api => api.postProjectDraft(input.workspaceId, input.projectId, input.draftId, input.update)).pipe(
      Reactivity.mutation([projectsKey(input.workspaceId), `workspace:${input.workspaceId}:initiatives`])
    )
)

export const discardProjectDraftAtom = kitmanRuntime.fn((input: OfProject & { readonly draftId: string }) =>
  withApi(api => api.discardProjectDraft(input.workspaceId, input.projectId, input.draftId)).pipe(
    changesProjects(input.workspaceId)
  )
)

const changesProjects = (workspaceId: string) => Reactivity.mutation([projectsKey(workspaceId)])

export const createProjectAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly project: ProjectCreate }) =>
    withApi(api => api.createProject(input.workspaceId, input.project)).pipe(changesProjects(input.workspaceId))
)

export const updateProjectAtom = kitmanRuntime.fn((input: OfProject & { readonly project: ProjectEdit }) =>
  withApi(api => api.updateProject(input.workspaceId, input.projectId, input.project)).pipe(
    changesProjects(input.workspaceId)
  )
)

export const addProjectMemberAtom = kitmanRuntime.fn((input: OfProject & { readonly userId: string }) =>
  withApi(api => api.addProjectMember(input.workspaceId, input.projectId, { userId: input.userId })).pipe(
    changesProjects(input.workspaceId)
  )
)

export const removeProjectMemberAtom = kitmanRuntime.fn((input: OfProject & { readonly userId: string }) =>
  withApi(api => api.removeProjectMember(input.workspaceId, input.projectId, input.userId)).pipe(
    changesProjects(input.workspaceId)
  )
)

/** Its Project and the Initiatives grouping it show the new health. */
export const postProjectUpdateAtom = kitmanRuntime.fn((input: OfProject & { readonly update: ProjectUpdatePost }) =>
  withApi(api => api.postProjectUpdate(input.workspaceId, input.projectId, input.update)).pipe(
    Reactivity.mutation([projectsKey(input.workspaceId), `workspace:${input.workspaceId}:initiatives`])
  )
)

/** Deletes a Project; its Tasks are read again out of it. */
export const deleteProjectAtom = kitmanRuntime.fn((input: OfProject) =>
  withApi(api => api.deleteProject(input.workspaceId, input.projectId)).pipe(
    Reactivity.mutation([projectsKey(input.workspaceId), taskKeys.workspace(input.workspaceId)])
  )
)

export const addMilestoneAtom = kitmanRuntime.fn((input: OfProject & { readonly milestone: MilestoneCreate }) =>
  withApi(api => api.createMilestone(input.workspaceId, input.projectId, input.milestone)).pipe(
    changesProjects(input.workspaceId)
  )
)

export const updateMilestoneAtom = kitmanRuntime.fn(
  (input: OfProject & { readonly milestoneId: string; readonly milestone: MilestoneUpdate }) =>
    withApi(api => api.updateMilestone(input.workspaceId, input.projectId, input.milestoneId, input.milestone)).pipe(
      changesProjects(input.workspaceId)
    )
)

export const reorderMilestonesAtom = kitmanRuntime.fn(
  (input: OfProject & { readonly milestoneIds: readonly string[] }) =>
    withApi(api =>
      api.reorderMilestones(input.workspaceId, input.projectId, { milestoneIds: [...input.milestoneIds] })
    ).pipe(changesProjects(input.workspaceId))
)

/** Deletes a Milestone; its Tasks are read again out of it. */
export const deleteMilestoneAtom = kitmanRuntime.fn((input: OfProject & { readonly milestoneId: string }) =>
  withApi(api => api.deleteMilestone(input.workspaceId, input.projectId, input.milestoneId)).pipe(
    Reactivity.mutation([projectsKey(input.workspaceId), taskKeys.workspace(input.workspaceId)])
  )
)

/** Release now, or with `preview` what it would do; a start changes the Project's Releases and Runs. */
export const releaseProjectAtom = kitmanRuntime.fn((input: OfProject & { readonly request: ProjectReleaseRequest }) =>
  withApi(api => api.releaseProject(input.workspaceId, input.projectId, input.request)).pipe(
    Reactivity.mutation(
      input.request.preview === true
        ? []
        : [projectsKey(input.workspaceId), releasesKey(input.workspaceId), taskKeys.latestRuns(input.workspaceId)]
    )
  )
)
