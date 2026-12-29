import { MeasureNoValue } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  CatalogMeasureFixed,
  catalogMeasures,
  CatalogMeasureRecorded,
  MeasureNotCatalog,
  MeasureSchedule,
  type MeasureScheduleInvalid,
  MeasureUnitMissing,
  MeasureWindow,
  Measure,
  MeasureDirection,
  MeasureId,
  MeasureName,
  MeasureNameTaken,
  MeasureNotFound,
  MeasureNumber,
  MeasureSource,
  MeasuresNotAllowed,
  MeasureTime,
  MeasureValueInFuture,
  movementOf,
  RecordedActor,
  recordedActor,
  UserId,
  VisionId,
  VisionNotFound,
  type Actor,
  type CatalogValueSource,
  type MeasureValue
} from '../domain'
import { currentDate } from './clock'
import {
  AuditLog,
  CatalogMeasures,
  Ids,
  MeasureRepository,
  MeasureSchedules,
  TeamDirectory,
  VisionEventAdmission,
  WorkTransaction,
  type CatalogAwait,
  type DecisionThroughAgent,
  type MeasuredVision,
  type MeasureHistory,
  type OrderedMeasureValue
} from './ports'

export const MeasureValueView = Schema.Struct({
  value: MeasureNumber,
  at: Schema.String,
  recordedAt: Schema.String,
  recorder: RecordedActor
})

export type MeasureValueView = typeof MeasureValueView.Type

/** How Kitman records a catalog measure: when its data or population changes, or on a Schedule. */
export const MeasureRecordingView = Schema.Union([Schema.Literal('auto'), Schema.Struct({ scheduleId: Schema.String })])

export const MeasureView = Schema.Struct({
  id: MeasureId,
  visionId: VisionId,
  name: Schema.String,
  unit: Schema.String,
  direction: MeasureDirection,
  target: MeasureNumber,
  baseline: Schema.optionalKey(MeasureNumber),
  source: MeasureSource,
  /** What a catalog measure counts. */
  counts: Schema.optionalKey(Schema.String),
  window: Schema.optionalKey(MeasureWindow),
  record: Schema.optionalKey(MeasureRecordingView),
  /** The newest value, by `at` and then by when it was recorded. */
  latest: Schema.optionalKey(MeasureValueView),
  /** Why it has no `latest`. */
  noValue: Schema.optionalKey(MeasureNoValue),
  /** Why an `overdue` measure should have a value. */
  overdueReason: Schema.optionalKey(Schema.String),
  /** Its values since the Vision first became active, oldest first; all of them when it never was. */
  values: Schema.Array(MeasureValueView)
})

export type MeasureView = typeof MeasureView.Type

export const MeasureList = Schema.Struct({ items: Schema.Array(MeasureView) })

export type MeasureList = typeof MeasureList.Type

/** The value as it was kept, and its measure after it. */
export const MeasureRecording = Schema.Struct({ recorded: MeasureValueView, measure: MeasureView })

export type MeasureRecording = typeof MeasureRecording.Type

/** A measure; a catalog measure takes its unit and direction from the catalog, and a recorded one needs both. */
export const MeasureAdd = Schema.Struct({
  name: MeasureName,
  unit: Schema.optionalKey(Schema.String),
  direction: Schema.optionalKey(MeasureDirection),
  target: MeasureNumber,
  baseline: Schema.optionalKey(MeasureNumber),
  source: Schema.optionalKey(MeasureSource)
})

/** How Kitman is to record a catalog measure: `auto` when its data or population changes, or on a Schedule. */
export const MeasureRecordSetting = Schema.Union([Schema.Literal('auto'), MeasureSchedule])

/**
 * A change to a measure; a null baseline removes it. Its source stays, and a catalog measure's unit and direction too.
 * Only a catalog measure has a window and a recording.
 */
export const MeasureUpdate = Schema.Struct({
  name: Schema.optionalKey(MeasureName),
  unit: Schema.optionalKey(Schema.String),
  direction: Schema.optionalKey(MeasureDirection),
  target: Schema.optionalKey(MeasureNumber),
  baseline: Schema.optionalKey(Schema.NullOr(MeasureNumber)),
  window: Schema.optionalKey(MeasureWindow),
  record: Schema.optionalKey(MeasureRecordSetting)
})

/** A value as at `at`, now when left out. */
export const MeasureRecord = Schema.Struct({
  value: MeasureNumber,
  at: Schema.optionalKey(MeasureTime)
})

type OfVision = { readonly workspaceId: string; readonly visionId: VisionId }

type OfMeasure = OfVision & { readonly measureId: MeasureId }

type ByActor = { readonly actor: Actor }

/** A change by the person `actor` names; `through` when their own agent carried it out for them. */
type ByPerson = ByActor & { readonly through?: DecisionThroughAgent | undefined }

export class VisionMeasures extends Context.Service<
  VisionMeasures,
  {
    /** Kitman's own reads, with no TeamReader, see every Vision. */
    readonly list: (input: OfVision) => Effect.Effect<MeasureList, VisionNotFound>
    readonly add: (
      input: OfVision & ByPerson & typeof MeasureAdd.Type
    ) => Effect.Effect<
      MeasureView,
      VisionNotFound | MeasuresNotAllowed | MeasureNameTaken | CatalogMeasureFixed | MeasureUnitMissing
    >
    readonly update: (
      input: OfMeasure & ByPerson & typeof MeasureUpdate.Type
    ) => Effect.Effect<
      MeasureView,
      | VisionNotFound
      | MeasureNotFound
      | MeasuresNotAllowed
      | MeasureNameTaken
      | CatalogMeasureFixed
      | MeasureNotCatalog
      | MeasureScheduleInvalid
    >
    /** Removes the measure and its values. */
    readonly remove: (
      input: OfMeasure & ByPerson
    ) => Effect.Effect<void, VisionNotFound | MeasureNotFound | MeasuresNotAllowed>
    /**
     * Keeps the value; when it is the newest and differs from the one before it, records `vision.measure_moved`. A
     * `valueId` already kept gives that value back and records nothing.
     */
    readonly record: (
      input: OfMeasure & ByActor & typeof MeasureRecord.Type & { readonly valueId?: string }
    ) => Effect.Effect<
      MeasureRecording,
      VisionNotFound | MeasureNotFound | CatalogMeasureRecorded | MeasureValueInFuture
    >
  }
>()('@kitman/tasks/VisionMeasures') {}

const changesFixed = (
  fixed: { readonly unit: string; readonly direction: MeasureDirection },
  input: { readonly unit?: string; readonly direction?: MeasureDirection }
) =>
  (input.unit !== undefined && input.unit !== fixed.unit) ||
  (input.direction !== undefined && input.direction !== fixed.direction)

const valueView = (value: MeasureValue): MeasureValueView => ({
  value: value.value,
  at: value.at.toISOString(),
  recordedAt: value.recordedAt.toISOString(),
  recorder: value.recorder
})

/** Why a measure without a value its Vision's readers may see has none; `awaited` is what `CatalogMeasures` says of it. */
export const noValueOf = (
  source: MeasureSource,
  hasValues: boolean,
  awaited: CatalogAwait | undefined
): Pick<MeasureView, 'noValue' | 'overdueReason'> => {
  if (hasValues) return { noValue: 'hidden' }

  if (source === 'recorded') return { noValue: 'unrecorded' }

  return awaited?.reason === 'overdue'
    ? { noValue: 'overdue', overdueReason: awaited.overdueReason }
    : { noValue: awaited?.reason ?? 'no_change' }
}

const measureView = (
  measure: Measure,
  history: MeasureHistory | undefined,
  awaited: CatalogAwait | undefined
): MeasureView => ({
  id: measure.id,
  visionId: measure.visionId,
  name: measure.name,
  unit: measure.unit,
  direction: measure.direction,
  target: measure.target,
  ...(measure.baseline === undefined ? undefined : { baseline: measure.baseline }),
  source: measure.source,
  ...(measure.source === 'recorded'
    ? undefined
    : {
        counts: catalogMeasures[measure.source].counts,
        window: measure.windowSeconds === undefined ? 'auto' : { seconds: measure.windowSeconds },
        record: measure.recordScheduleId === undefined ? 'auto' : { scheduleId: measure.recordScheduleId }
      }),
  ...(history?.latest === undefined
    ? noValueOf(measure.source, history?.hasValues ?? false, awaited)
    : { latest: valueView(history.latest) }),
  values: (history?.values ?? []).map(valueView)
})

export const VisionMeasuresLive = Layer.effect(
  VisionMeasures,
  Effect.gen(function* () {
    const measures = yield* MeasureRepository
    const directory = yield* TeamDirectory
    const transaction = yield* WorkTransaction
    const ids = yield* Ids
    const audit = yield* AuditLog
    const admission = yield* VisionEventAdmission
    const schedules = yield* MeasureSchedules
    const catalog = yield* CatalogMeasures

    const heldVision = (input: OfVision) =>
      measures.holdVision(input.workspaceId, input.visionId).pipe(
        Effect.flatMap(Effect.fromOption),
        Effect.mapError(() => new VisionNotFound({ visionId: input.visionId }))
      )

    const lockedMeasure = (input: OfMeasure) =>
      measures.lock(input.visionId, input.measureId).pipe(
        Effect.flatMap(Effect.fromOption),
        Effect.mapError(() => new MeasureNotFound({ measureId: input.measureId }))
      )

    const editableVision = (input: OfVision & ByActor) =>
      Effect.gen(function* () {
        const vision = yield* heldVision(input)

        if (!(yield* mayChangeMeasures(directory, input.workspaceId, vision, input.actor)))
          return yield* new MeasuresNotAllowed({ visionId: vision.id })

        return vision
      })

    // The audit log shows only decisions made through an agent by who can see their Vision, so a person's own change
    // would name a private Vision's measures to non-members.
    const recorded = (input: OfVision & ByPerson, vision: MeasuredVision, verb: string, measure: Measure) =>
      vision.visibility === 'workspace' || input.through !== undefined
        ? audit.record({
            workspaceId: input.workspaceId,
            actor: input.actor,
            action: `vision.measure_${verb}`,
            entity: { type: 'vision_measure', id: measure.id },
            through: input.through,
            about: { title: measure.name, visionId: vision.id }
          })
        : Effect.void

    const viewsOf = (found: readonly Measure[], vision: MeasuredVision) =>
      Effect.gen(function* () {
        // Asked before the histories, so a value recorded meanwhile shows instead of a reason.
        const awaited = found.some(measure => measure.source !== 'recorded')
          ? yield* catalog.awaited(vision.id)
          : new Map<string, CatalogAwait>()

        const histories = yield* measures.histories(
          found.map(measure => measure.id),
          vision.activatedAt
        )

        return found.map(measure => measureView(measure, histories.get(measure.id), awaited.get(measure.id)))
      })

    const viewOf = (measure: Measure, vision: MeasuredVision) =>
      Effect.flatMap(viewsOf([measure], vision), ([view]) =>
        view === undefined ? Effect.die(new Error(`Measure ${measure.id} has no view`)) : Effect.succeed(view)
      )

    return VisionMeasures.of({
      list: Effect.fn('VisionMeasures.list')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const vision = yield* heldVision(input)

            return { items: yield* viewsOf(yield* measures.ofVision(vision.id), vision) }
          })
        )
      }),
      add: Effect.fn('VisionMeasures.add')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const vision = yield* editableVision(input)
            const source = input.source ?? 'recorded'
            const fixed = source === 'recorded' ? undefined : catalogMeasures[source]

            if (fixed !== undefined && changesFixed(fixed, input)) return yield* new CatalogMeasureFixed({})

            const unit = fixed?.unit ?? input.unit
            const direction = fixed?.direction ?? input.direction

            if (unit === undefined || direction === undefined) return yield* new MeasureUnitMissing({})

            const measure = new Measure({
              id: MeasureId.make(yield* ids.next),
              visionId: vision.id,
              name: input.name,
              unit,
              direction,
              target: input.target,
              ...(input.baseline === undefined ? undefined : { baseline: input.baseline }),
              source
            })

            if (!(yield* measures.insert(measure))) return yield* new MeasureNameTaken({ measureName: input.name })

            yield* recorded(input, vision, 'added', measure)

            return yield* viewOf(measure, vision)
          })
        )
      }),
      update: Effect.fn('VisionMeasures.update')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const vision = yield* editableVision(input)
            const current = yield* lockedMeasure(input)

            if (current.source === 'recorded') {
              if (input.window !== undefined || input.record !== undefined)
                return yield* new MeasureNotCatalog({ measureId: current.id })
            } else if (changesFixed(catalogMeasures[current.source], input))
              return yield* new CatalogMeasureFixed({ measureId: current.id })

            const { baseline: _, windowSeconds: __, recordScheduleId: ___, ...rest } = current
            const baseline = input.baseline === undefined ? current.baseline : input.baseline

            const windowSeconds =
              input.window === undefined
                ? current.windowSeconds
                : input.window === 'auto'
                  ? undefined
                  : input.window.seconds

            const recordScheduleId =
              input.record === undefined
                ? current.recordScheduleId
                : input.record === 'auto'
                  ? current.recordScheduleId === undefined
                    ? undefined
                    : yield* Effect.as(
                        schedules.set({
                          workspaceId: input.workspaceId,
                          measureId: current.id,
                          scheduleId: current.recordScheduleId,
                          schedule: undefined,
                          actor: input.actor
                        }),
                        undefined
                      )
                  : yield* schedules.set({
                      workspaceId: input.workspaceId,
                      measureId: current.id,
                      scheduleId: current.recordScheduleId,
                      schedule: input.record,
                      actor: input.actor
                    })

            const next = new Measure({
              ...rest,
              ...(windowSeconds === undefined ? undefined : { windowSeconds }),
              ...(recordScheduleId === undefined ? undefined : { recordScheduleId }),
              ...(input.name === undefined ? undefined : { name: input.name }),
              ...(input.unit === undefined ? undefined : { unit: input.unit }),
              ...(input.direction === undefined ? undefined : { direction: input.direction }),
              ...(input.target === undefined ? undefined : { target: input.target }),
              ...(baseline === undefined || baseline === null ? undefined : { baseline })
            })

            if (!(yield* measures.update(next))) return yield* new MeasureNameTaken({ measureName: next.name })

            yield* recorded(input, vision, 'updated', next)

            return yield* viewOf(next, vision)
          })
        )
      }),
      remove: Effect.fn('VisionMeasures.remove')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const vision = yield* editableVision(input)
            const measure = yield* lockedMeasure(input)

            yield* measures.delete(measure.id)
            yield* recorded(input, vision, 'removed', measure)
          })
        )
      }),
      record: Effect.fn('VisionMeasures.record')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const vision = yield* heldVision(input)
            const measure = yield* lockedMeasure(input)

            if (measure.source !== 'recorded') return yield* new CatalogMeasureRecorded({ measureId: measure.id })

            const kept =
              input.valueId === undefined ? Option.none() : yield* measures.valueOf(measure.id, input.valueId)

            if (Option.isSome(kept)) return { recorded: valueView(kept.value), measure: yield* viewOf(measure, vision) }

            // Read under the lock, so recorded times follow the order values are recorded in.
            const now = yield* currentDate

            if (input.at !== undefined && input.at > now)
              return yield* new MeasureValueInFuture({ measureId: measure.id })

            const added = yield* keepValue(measures, admission, {
              workspaceId: input.workspaceId,
              measure,
              valueId: input.valueId ?? (yield* ids.next),
              newestKept: Option.getOrUndefined(yield* measures.newest(measure.id)),
              value: { value: input.value, at: input.at ?? now, recordedAt: now, recorder: recordedActor(input.actor) }
            })

            return { recorded: valueView(added), measure: yield* viewOf(measure, vision) }
          })
        )
      })
    })
  })
)

/**
 * Keeps a value of a measure locked with `lock`; when it sorts after `newestKept` and differs from it, records
 * `vision.measure_moved`.
 */
export const keepValue = (
  measures: typeof MeasureRepository.Service,
  admission: typeof VisionEventAdmission.Service,
  input: {
    readonly workspaceId: string
    readonly measure: Measure
    readonly valueId: string
    readonly newestKept: OrderedMeasureValue | undefined
    readonly value: MeasureValue
    readonly sources?: readonly CatalogValueSource[]
  }
) =>
  Effect.gen(function* () {
    const { measure, valueId } = input
    const added = yield* measures.addValue(measure.id, valueId, input.value, input.sources)
    const { newestKept } = input
    const movement = movementOf(measure, newestKept, added)

    if (movement !== undefined && newestKept !== undefined)
      yield* admission.measureMoved({
        workspaceId: input.workspaceId,
        visionId: measure.visionId,
        measureId: measure.id,
        valueId,
        previousValueId: newestKept.id,
        computed: measure.source !== 'recorded',
        target: measure.target,
        recordedAt: input.value.recordedAt,
        ...movement
      })

    return added
  })

/** Whether the actor may change a Vision's measures: its owner or a Workspace admin. */
export const mayChangeMeasures = (
  directory: typeof TeamDirectory.Service,
  workspaceId: string,
  vision: { readonly ownerId?: UserId | undefined },
  actor: Actor
) =>
  actor.type !== 'human'
    ? Effect.succeed(false)
    : actor.id === vision.ownerId
      ? Effect.succeed(true)
      : Effect.map(directory.adminsOf(workspaceId), admins => admins.includes(UserId.make(actor.id)))
