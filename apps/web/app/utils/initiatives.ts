import { Atom } from '@effect/atom-vue'
import type { Initiative, InitiativeCreate, InitiativeUpdate } from '@kitman-sh/sdk/effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { kitmanRuntime, withApi } from './kitman-atoms'
import { healthChip, meter, projectHealths, projectsKey, tasksDone } from './projects'
import { taskKeys } from './task-atoms'

export const initiativePath = (initiativeId: string) => `/initiatives/${encodeURIComponent(initiativeId)}`

/** What an Initiative's card shows: its meter, none without Projects, a chip per health its Projects are in, and a row per Project. */
export const initiativeCard = (initiative: Initiative) => ({
  to: initiativePath(initiative.id),
  meter:
    initiative.projects.length === 0
      ? undefined
      : { ...meter(initiative.progress), counts: tasksDone(initiative.progress) },
  health: projectHealths.flatMap(({ health, label, color }) => {
    const count = initiative.health[health]

    return count === 0 ? [] : [{ health, label: `${count} ${label.toLowerCase()}`, color }]
  }),
  projects: initiative.projects.map(project => ({
    id: project.id,
    name: project.name,
    to: `/projects/${encodeURIComponent(project.id)}`,
    health: healthChip(project.health),
    meter: meter(project.progress),
    ...(project.targetDate === undefined ? undefined : { targetDate: project.targetDate })
  }))
})

export const initiativesKey = (workspaceId: string) => `workspace:${workspaceId}:initiatives`

/** Initiatives roll up their Projects' Tasks, so a change to either is read again. */
const rollsUp = (workspaceId: string) => [
  initiativesKey(workspaceId),
  projectsKey(workspaceId),
  taskKeys.anyTask(workspaceId),
  taskKeys.workspace(workspaceId)
]

export const initiativesAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.listInitiatives(workspaceId))).pipe(Atom.withReactivity(rollsUp(workspaceId)))
)

export const initiativeAtom = Atom.family((workspaceId: string) =>
  Atom.family((initiativeId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.getInitiative(workspaceId, initiativeId)))
      .pipe(Atom.withReactivity(rollsUp(workspaceId)))
  )
)

const changesInitiatives = (workspaceId: string) => Reactivity.mutation([initiativesKey(workspaceId)])

export const createInitiativeAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly initiative: InitiativeCreate }) =>
    withApi(api => api.createInitiative(input.workspaceId, input.initiative)).pipe(
      changesInitiatives(input.workspaceId)
    )
)

export const updateInitiativeAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly initiativeId: string; readonly initiative: InitiativeUpdate }) =>
    withApi(api => api.updateInitiative(input.workspaceId, input.initiativeId, input.initiative)).pipe(
      changesInitiatives(input.workspaceId)
    )
)

type OfLink = { readonly workspaceId: string; readonly initiativeId: string; readonly projectId: string }

export const linkInitiativeProjectAtom = kitmanRuntime.fn((input: OfLink) =>
  withApi(api => api.linkInitiativeProject(input.workspaceId, input.initiativeId, input.projectId)).pipe(
    changesInitiatives(input.workspaceId)
  )
)

export const unlinkInitiativeProjectAtom = kitmanRuntime.fn((input: OfLink) =>
  withApi(api => api.unlinkInitiativeProject(input.workspaceId, input.initiativeId, input.projectId)).pipe(
    changesInitiatives(input.workspaceId)
  )
)
