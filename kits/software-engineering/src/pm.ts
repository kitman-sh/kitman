import {
  action,
  type ActionSubjectType,
  capabilitiesOf,
  claimMissionPm,
  defineLoop,
  getMission,
  listMissions,
  missionCatchUp,
  nextEvents,
  pauseChild,
  questionSettledEvent,
  type RecordedEvent,
  releaseMissionPm,
  resumeChild,
  runSettledEvent,
  startChild,
  stopChild
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import { flow } from 'effect/Function'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import conductor from './conductor'
import { hostFailureOf, hostOutages } from './pm-host-outage'
import pmMission, { startReadyGate, steeredTurn } from './pm-mission'
import { proposeMissions } from './pm-proposals'
import { standingOf } from './pm-standing'

const Input = Schema.Struct({
  visionId: Schema.optional(Schema.String).annotate({ description: 'The Vision whose Missions the PM drives.' }),
  missionId: Schema.optional(Schema.String).annotate({
    description: 'The standalone Mission the PM drives, one that serves no Vision.'
  })
})

const Output = Schema.Struct({
  status: Schema.Literals(['completed', 'canceled']).annotate({
    description: 'Whether its Vision or standalone Mission completed or was canceled.'
  }),
  reason: Schema.String.annotate({ description: 'Why the PM ended.' })
})

export class PmSubjectMissing extends Schema.TaggedError<PmSubjectMissing>()('PmSubjectMissing', {
  message: Schema.String
}) {}

/**
 * The Events the PM reads: its Missions' and Vision's changes, its owner's asks to shape, its Child Runs settling, its
 * Missions' Runs failing or ending partial, for those a Runner's host stopped, and its Questions settling.
 */
export const pmEventTypes = [
  'mission.status_changed',
  'mission.vision_changed',
  'mission.completed',
  'vision.status_changed',
  'vision.measure_moved',
  'vision.shape_requested',
  'vision.owner_changed',
  runSettledEvent,
  'run.failed',
  'run.partial',
  questionSettledEvent
] as const

/** A Mission's Child Run, while it drives it. */
type Driving = { readonly runId: string; paused: boolean }

const text = flow(Schema.decodeUnknownOption(Schema.String), Option.getOrUndefined)

/**
 * The PM Loop of a Vision or a standalone Mission: one Child Run of `pm-mission` drives each of its active Missions,
 * started when the Mission first becomes active, paused and resumed with it, and stopped when it is canceled or leaves
 * the Vision. It completes once its subject completed and its Child Runs settled.
 */
export default defineLoop({
  id: 'pm',
  version: '1.0.0',
  title: 'PM',
  description:
    "Drives a Vision's Missions, or a standalone Mission, each as one Child Run that follows the Mission's status.",
  intent: {
    goal: 'Drive each active Mission of its Vision, or its standalone Mission, as exactly one Child Run.',
    doneWhen: ["The Output's `status` is one of `completed` and `canceled`, and its `reason` says why the PM ended."]
  },
  input: Input,
  output: Output,
  agents: { pm: 'pm' },
  checkout: 'none',
  capabilities: ['call', 'agent_work', 'ask'],
  lends: capabilitiesOf(conductor),
  calls: () => [pmMission],
  run: ({ visionId, missionId }) =>
    Effect.gen(function* () {
      if ((visionId === undefined) === (missionId === undefined))
        return yield* new PmSubjectMissing({ message: 'A PM drives either a Vision or a standalone Mission' })

      const proposeOn = (event: RecordedEvent, reason: string) =>
        visionId === undefined
          ? Effect.void
          : proposeMissions(visionId, String(event.sequence), reason, event.occurredAt)

      const snapshot = yield* listMissions(
        'missions',
        visionId === undefined ? { missionId: missionId ?? '' } : { visionId }
      )

      const driving = new Map<string, Driving>()
      /** How many Child Runs each Mission has had, which names the next. */
      const started = new Map<string, number>()
      const ours = new Set(snapshot.missions.map(mission => mission.id))
      let self: string | undefined
      let cursor = snapshot.cursor
      let ended: 'completed' | 'canceled' | undefined

      const outages = hostOutages(
        visionId === undefined ? { type: 'mission', id: missionId ?? '' } : { type: 'vision', id: visionId },
        id => {
          const child = driving.get(id)

          return child === undefined ? undefined : child.paused ? 'paused' : 'driven'
        }
      )

      const journal = (
        name: string,
        kind: string,
        subject: { type: ActionSubjectType; id: string },
        reason: string,
        at?: string
      ) => action(name, { v: 1, kind, subject, reason, ...(at === undefined ? undefined : { at }) })

      /**
       * Takes in the Mission's Runs that a Runner's host failed before the PM read its Events, such as before it was
       * turned on during an outage, and that still need it.
       */
      const catchUpOnHosts = (name: string, id: string) =>
        Effect.gen(function* () {
          const failedRuns = yield* missionCatchUp(`host_catch_up:${name}`, id).pipe(
            Effect.map(caughtUp => caughtUp.failedRuns),
            Effect.catchTag('StepFailed', () => Effect.succeed([]))
          )

          for (const { occurredAt, ...data } of failedRuns) {
            const failure = hostFailureOf({ ...data, missionId: id }, 'failed')

            if (failure === undefined || failure.restricted) continue

            const { runId, attempt } = failure
            const key = `${runId}:${attempt}`

            const standing = yield* standingOf(`host_caught_up:${key}`, {
              runId,
              attempt,
              failedAt: occurredAt,
              missionId: id
            })

            if (standing.needed) yield* outages.failed(failure, key, occurredAt)
          }
        })

      /** Starts a Child Run that reads its Mission's Events from `after`, the Event or snapshot that started it. */
      const start = (id: string, reason: string, after: number, at?: string) =>
        Effect.gen(function* () {
          const count = (started.get(id) ?? 0) + 1
          const name = count === 1 ? `mission:${id}` : `mission:${id}#${count}`

          started.set(id, count)

          const child = yield* startChild(name, pmMission, { missionId: id, after })

          self = child.parentRunId
          driving.set(id, { runId: child.runId, paused: false })
          yield* claimMissionPm(`claim:${name}`, id, child.runId)
          yield* journal(`child_started:${name}`, 'child_started', { type: 'mission', id }, reason, at)
          yield* catchUpOnHosts(name, id)
        })

      const stop = (id: string, reason: string, at?: string) =>
        Effect.gen(function* () {
          const child = driving.get(id)

          if (child === undefined) return

          const name = `${id}:${child.runId}`

          yield* stopChild(`stop:${name}`, child.runId, reason)
          yield* releaseMissionPm(`release:${name}`, id, child.runId)
          driving.delete(id)
          yield* journal(`child_stopped:${name}`, 'child_stopped', { type: 'mission', id }, reason, at)
        })

      const pause = (id: string, sequence: number, reason: string, at: string) =>
        Effect.gen(function* () {
          const child = driving.get(id)

          if (child === undefined || child.paused) return

          yield* pauseChild(`pause:${id}:${sequence}`, child.runId, reason)
          child.paused = true
          yield* journal(`child_paused:${id}:${sequence}`, 'child_paused', { type: 'mission', id }, reason, at)
        })

      const resume = (id: string, sequence: number, reason: string, at: string) =>
        Effect.gen(function* () {
          const child = driving.get(id)

          if (child === undefined || !child.paused) return

          yield* resumeChild(`resume:${id}:${sequence}`, child.runId, reason)
          child.paused = false
          yield* journal(`child_resumed:${id}:${sequence}`, 'child_resumed', { type: 'mission', id }, reason, at)
        })

      for (const mission of snapshot.missions)
        if (mission.status === 'active') yield* start(mission.id, `Mission ${mission.name} is active`, snapshot.cursor)

      yield* outages.ask()

      // Shapes after the snapshot, so Events recorded meanwhile are read.
      if (visionId !== undefined) yield* proposeMissions(visionId, 'start', 'its PM started on the active Vision')

      /** Follows one Mission's status: a first activation starts its Child Run, a pause pauses it, a cancel stops it. */
      const followStatus = (id: string, to: string, event: RecordedEvent) => {
        const at = event.occurredAt

        if (to === 'active')
          return driving.has(id)
            ? resume(id, event.sequence, 'Its Mission was resumed', at)
            : start(id, 'Its Mission became active', event.sequence, at)

        if (to === 'paused') return pause(id, event.sequence, 'Its Mission was paused', at)

        if (to === 'canceled') return stop(id, 'Its Mission was canceled', at)

        return Effect.void
      }

      const handle = (event: RecordedEvent) =>
        Effect.gen(function* () {
          const data = event.data
          const id = text(data.missionId)

          switch (event.type) {
            case 'mission.status_changed': {
              const to = text(data.to)

              if (id !== undefined && to !== undefined && ours.has(id)) yield* followStatus(id, to, event)

              if (missionId !== undefined && id === missionId && to === 'canceled') ended = 'canceled'

              return
            }

            case 'mission.vision_changed': {
              if (visionId === undefined || id === undefined) return

              if (text(data.from) === visionId && text(data.to) !== visionId) {
                ours.delete(id)
                yield* stop(id, 'Its Mission left the Vision', event.occurredAt)
              }

              if (text(data.to) === visionId && !ours.has(id)) {
                ours.add(id)

                const joined = yield* getMission(`joined:${id}:${event.sequence}`, id)

                if (joined.status === 'active')
                  yield* start(id, 'An active Mission joined the Vision', event.sequence, event.occurredAt)
              }

              return
            }

            case 'mission.completed': {
              if (missionId !== undefined && id === missionId) ended = 'completed'

              if (id !== undefined && ours.has(id)) yield* proposeOn(event, `its Mission ${id} completed`)

              return
            }

            case 'vision.measure_moved': {
              if (visionId === undefined || text(data.visionId) !== visionId) return

              if (text(data.moved) === 'away' && data.onTarget === false)
                yield* proposeOn(event, `its measure ${text(data.measureId) ?? ''} moved away while off target`)

              return
            }

            case 'vision.shape_requested': {
              if (visionId === undefined || text(data.visionId) !== visionId) return

              yield* proposeOn(event, 'its owner asked')

              return
            }

            case 'vision.status_changed': {
              if (visionId === undefined || text(data.visionId) !== visionId) return

              const to = text(data.to)

              if (to === 'active') yield* proposeOn(event, 'the Vision became active')

              if (to === 'completed') ended = 'completed'

              if (to === 'canceled') {
                ended = 'canceled'

                for (const id of Array.from(driving.keys()))
                  yield* stop(id, 'Its Vision was canceled', event.occurredAt)
              }

              return
            }

            // pm-mission reads its Mission's Events only, so the PM checks its gates on a change of Vision owner.
            case 'vision.owner_changed': {
              if (visionId === undefined || text(data.visionId) !== visionId) return

              for (const id of driving.keys()) {
                const mission = yield* getMission(`owner:${id}:${event.sequence}`, id)

                if (mission.gateReady) yield* startReadyGate(`gate:${id}:${event.sequence}`, id, event.occurredAt)
              }

              return
            }

            case runSettledEvent: {
              if (self === undefined || text(data.parentRunId) !== self) return

              for (const [id, child] of driving) if (child.runId === text(data.runId)) driving.delete(id)

              return
            }

            // Its Child Runs record each failed Run not retried; across the Missions it drives, the PM asks about them.
            case 'run.failed':
            case 'run.partial': {
              const failure = hostFailureOf(data, event.type === 'run.failed' ? 'failed' : 'partial')

              if (failure !== undefined) yield* outages.failed(failure, String(event.sequence), event.occurredAt)

              return
            }

            case questionSettledEvent:
              yield* outages.settled(event)
          }
        })

      /** The Questions this Run decided on a steered turn, each once. */
      const decided = new Set<string>()

      for (let round = 1; ended === undefined || driving.size > 0; round++) {
        const until = ended === undefined ? outages.due() : undefined

        const read = yield* nextEvents(`events:${round}`, {
          types: pmEventTypes,
          after: cursor,
          steered: true,
          ...(until === undefined ? undefined : { until })
        })

        cursor = read.cursor

        if (read.steered === true)
          yield* steeredTurn(
            round,
            [...driving.keys()],
            visionId === undefined ? { type: 'mission', id: missionId ?? '' } : { type: 'vision', id: visionId },
            decided
          )

        for (const event of read.events) yield* handle(event)

        // A read that found nothing and was not steered waited until its deadline.
        const now = read.events.at(-1)?.occurredAt ?? (read.steered === true ? undefined : until)

        if (ended === undefined) yield* outages.ask(now)
      }

      const status = ended ?? 'completed'
      const subject = visionId === undefined ? 'Mission' : 'Vision'

      return { status, reason: `Its ${subject} was ${status} and its Child Runs settled` }
    })
})
