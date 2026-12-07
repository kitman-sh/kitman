import { missionPath } from '~~/shared/types/mission-copy'
import { Atom } from '@effect/atom-vue'
import type { Vision, VisionCreate, VisionUpdate } from '@kitman-sh/sdk/effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { kitmanRuntime, withApi } from './kitman-atoms'
import { healthChip, meter, missionHealths, missionsKey, tasksDone } from './missions'
import { taskKeys } from './task-atoms'

export const visionPath = (visionId: string) => `/visions/${encodeURIComponent(visionId)}`

/** What a Vision's card shows: its meter, none without Projects, a chip per health its Projects are in, and a row per Project. */
export const visionCard = (vision: Vision) => ({
  to: visionPath(vision.id),
  meter: vision.projects.length === 0 ? undefined : { ...meter(vision.progress), counts: tasksDone(vision.progress) },
  health: missionHealths.flatMap(({ health, label, color }) => {
    const count = vision.health[health]

    return count === 0 ? [] : [{ health, label: `${count} ${label.toLowerCase()}`, color }]
  }),
  projects: vision.projects.map(project => ({
    id: project.id,
    name: project.name,
    to: missionPath(project.id),
    health: healthChip(project.health),
    meter: meter(project.progress),
    ...(project.targetDate === undefined ? undefined : { targetDate: project.targetDate })
  }))
})

export const visionsKey = (workspaceId: string) => `workspace:${workspaceId}:visions`

/** Visions roll up their Projects' Tasks, so a change to either is read again. */
const rollsUp = (workspaceId: string) => [
  visionsKey(workspaceId),
  missionsKey(workspaceId),
  taskKeys.anyTask(workspaceId),
  taskKeys.workspace(workspaceId)
]

export const visionsAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.listVisions(workspaceId))).pipe(Atom.withReactivity(rollsUp(workspaceId)))
)

export const visionAtom = Atom.family((workspaceId: string) =>
  Atom.family((visionId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.getVision(workspaceId, visionId)))
      .pipe(Atom.withReactivity(rollsUp(workspaceId)))
  )
)

const changesVisions = (workspaceId: string) => Reactivity.mutation([visionsKey(workspaceId)])

/** Project reads name their Vision, and show its removed links only to its readers. */
const changesVisionsAndMissions = (workspaceId: string) =>
  Reactivity.mutation([visionsKey(workspaceId), missionsKey(workspaceId)])

export const createVisionAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly vision: VisionCreate }) =>
    withApi(api => api.createVision(input.workspaceId, input.vision)).pipe(changesVisions(input.workspaceId))
)

export const updateVisionAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly visionId: string; readonly vision: VisionUpdate }) =>
    withApi(api => api.updateVision(input.workspaceId, input.visionId, input.vision)).pipe(
      changesVisionsAndMissions(input.workspaceId)
    )
)

type OfLink = { readonly workspaceId: string; readonly visionId: string; readonly projectId: string }

export const linkVisionMissionAtom = kitmanRuntime.fn((input: OfLink) =>
  withApi(api => api.linkVisionMission(input.workspaceId, input.visionId, input.projectId)).pipe(
    changesVisionsAndMissions(input.workspaceId)
  )
)

export const unlinkVisionMissionAtom = kitmanRuntime.fn((input: OfLink) =>
  withApi(api => api.unlinkVisionMission(input.workspaceId, input.visionId, input.projectId)).pipe(
    changesVisionsAndMissions(input.workspaceId)
  )
)
