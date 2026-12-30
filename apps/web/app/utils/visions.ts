import { missionPath } from '~~/shared/types/mission-copy'
import { Atom } from '@effect/atom-vue'
import type { Measure, MeasureRecord, Vision, VisionCreate, VisionUpdate } from '@kitman-sh/sdk/effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { innerFamily } from './inner-family'
import { kitmanRuntime, taggedWith, withApi } from './kitman-atoms'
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
  kitmanRuntime.atom(withApi(api => api.listVisions(workspaceId))).pipe(taggedWith(rollsUp(workspaceId)))
)

export const visionAtom = Atom.family((workspaceId: string) =>
  innerFamily((visionId: string) =>
    kitmanRuntime.atom(withApi(api => api.getVision(workspaceId, visionId))).pipe(taggedWith(rollsUp(workspaceId)))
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

export const visionMeasuresKey = (visionId: string) => `vision:${visionId}:measures`

export const visionMeasuresAtom = Atom.family((workspaceId: string) =>
  innerFamily((visionId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listVisionMeasures(workspaceId, visionId)))
      .pipe(taggedWith([visionMeasuresKey(visionId), visionsKey(workspaceId)]))
  )
)

export const recordMeasureAtom = kitmanRuntime.fn(
  (input: {
    readonly workspaceId: string
    readonly visionId: string
    readonly measureId: string
    readonly value: MeasureRecord
  }) =>
    withApi(api => api.recordVisionMeasure(input.workspaceId, input.visionId, input.measureId, input.value)).pipe(
      Reactivity.mutation([visionMeasuresKey(input.visionId)])
    )
)

const chartWidth = 160

const chartHeight = 40

const round = (value: number) => Math.round(value * 10) / 10

/**
 * A measure's values and target as SVG coordinates in a chart box, oldest on the left, with the newest marked so a
 * single value or values that all coincide still show; undefined without a value.
 */
export const measureChart = (measure: Measure) => {
  if (measure.values.length === 0) return undefined

  const times = measure.values.map(value => Date.parse(value.at))
  let [first, last, low, high] = [Infinity, -Infinity, measure.target, measure.target]

  for (const [index, value] of measure.values.entries()) {
    const time = times[index] ?? 0

    first = Math.min(first, time)
    last = Math.max(last, time)
    low = Math.min(low, value.value)
    high = Math.max(high, value.value)
  }

  // Halved, so finite values of opposite sign cannot overflow the span.
  const span = high / 2 - low / 2
  const x = (time: number) => (last === first ? chartWidth / 2 : ((time - first) / (last - first)) * chartWidth)

  const y = (value: number) =>
    span === 0 ? chartHeight / 2 : chartHeight - ((value / 2 - low / 2) / span) * chartHeight

  const points = measure.values.map((value, index) => ({ x: round(x(times[index] ?? 0)), y: round(y(value.value)) }))

  return {
    width: chartWidth,
    height: chartHeight,
    points: points.map(point => `${point.x},${point.y}`).join(' '),
    newest: points.at(-1) ?? { x: 0, y: 0 },
    targetY: round(y(measure.target))
  }
}

export const measureDirectionLabel = (measure: Pick<Measure, 'direction'>) =>
  measure.direction === 'up' ? 'Higher is better' : 'Lower is better'

const noValueLabels = {
  overdue: 'overdue',
  no_change: 'no counted change yet',
  awaiting_schedule: 'awaiting recording schedule',
  hidden: 'values hidden from some Vision readers',
  unrecorded: 'none yet'
} satisfies Record<NonNullable<Measure['noValue']>, string>

/** A measure's newest value, or why it has none, with a warning when Kitman should have recorded one. */
export const measureLatest = (measure: Measure) => {
  if (measure.latest !== undefined) return { label: `${measure.latest.value} ${measure.unit}`.trim() }

  const label = noValueLabels[measure.noValue ?? 'unrecorded']

  return measure.noValue === 'overdue'
    ? { label, warning: measure.overdueReason ?? 'A value is overdue because Kitman should have recorded one.' }
    : { label }
}
