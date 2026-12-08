import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  CatalogMeasureRecorded,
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
  type MeasureValue
} from '../domain'
import { currentDate } from './clock'
import {
  AuditLog,
  Ids,
  MeasureRepository,
  TeamDirectory,
  VisionEventAdmission,
  WorkTransaction,
  type MeasuredVision,
  type MeasureHistory
} from './ports'

export const MeasureValueView = Schema.Struct({
  value: MeasureNumber,
  at: Schema.String,
  recordedAt: Schema.String,
  recorder: RecordedActor
})

export type MeasureValueView = typeof MeasureValueView.Type

export const MeasureView = Schema.Struct({
  id: MeasureId,
  visionId: VisionId,
  name: Schema.String,
  unit: Schema.String,
  direction: MeasureDirection,
  target: MeasureNumber,
  baseline: Schema.optionalKey(MeasureNumber),
  source: MeasureSource,
  /** The newest value, by `at` and then by when it was recorded. */
  latest: Schema.optionalKey(MeasureValueView),
  /** Its values since the Vision first became active, oldest first; all of them when it never was. */
  values: Schema.Array(MeasureValueView)
})

export type MeasureView = typeof MeasureView.Type

export const MeasureList = Schema.Struct({ items: Schema.Array(MeasureView) })

export type MeasureList = typeof MeasureList.Type

/** The value as it was kept, and its measure after it. */
export const MeasureRecording = Schema.Struct({ recorded: MeasureValueView, measure: MeasureView })

export type MeasureRecording = typeof MeasureRecording.Type

export const MeasureAdd = Schema.Struct({
  name: MeasureName,
  unit: Schema.String,
  direction: MeasureDirection,
  target: MeasureNumber,
  baseline: Schema.optionalKey(MeasureNumber),
  source: Schema.optionalKey(MeasureSource)
})

/** A change to a measure; a null baseline removes it. Its source stays. */
export const MeasureUpdate = Schema.Struct({
  name: Schema.optionalKey(MeasureName),
  unit: Schema.optionalKey(Schema.String),
  direction: Schema.optionalKey(MeasureDirection),
  target: Schema.optionalKey(MeasureNumber),
  baseline: Schema.optionalKey(Schema.NullOr(MeasureNumber))
})

/** A value as at `at`, now when left out. */
export const MeasureRecord = Schema.Struct({
  value: MeasureNumber,
  at: Schema.optionalKey(MeasureTime)
})

type OfVision = { readonly workspaceId: string; readonly visionId: VisionId }

type OfMeasure = OfVision & { readonly measureId: MeasureId }

type ByActor = { readonly actor: Actor }

export class VisionMeasures extends Context.Service<
  VisionMeasures,
  {
    /** Kitman's own reads, with no TeamReader, see every Vision. */
    readonly list: (input: OfVision) => Effect.Effect<MeasureList, VisionNotFound>
    readonly add: (
      input: OfVision & ByActor & typeof MeasureAdd.Type
    ) => Effect.Effect<MeasureView, VisionNotFound | MeasuresNotAllowed | MeasureNameTaken>
    readonly update: (
      input: OfMeasure & ByActor & typeof MeasureUpdate.Type
    ) => Effect.Effect<MeasureView, VisionNotFound | MeasureNotFound | MeasuresNotAllowed | MeasureNameTaken>
    /** Removes the measure and its values. */
    readonly remove: (
      input: OfMeasure & ByActor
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

const valueView = (value: MeasureValue): MeasureValueView => ({
  value: value.value,
  at: value.at.toISOString(),
  recordedAt: value.recordedAt.toISOString(),
  recorder: value.recorder
})

const measureView = (measure: Measure, history: MeasureHistory | undefined): MeasureView => ({
  id: measure.id,
  visionId: measure.visionId,
  name: measure.name,
  unit: measure.unit,
  direction: measure.direction,
  target: measure.target,
  ...(measure.baseline === undefined ? undefined : { baseline: measure.baseline }),
  source: measure.source,
  ...(history?.latest === undefined ? undefined : { latest: valueView(history.latest) }),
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

    // Workspace audit is not filtered by Vision membership, so it would name a private Vision's measures to non-members.
    const recorded = (input: OfVision & ByActor, vision: MeasuredVision, verb: string, measureId: MeasureId) =>
      vision.visibility === 'workspace'
        ? audit.record({
            workspaceId: input.workspaceId,
            actor: input.actor,
            action: `vision.measure_${verb}`,
            entity: { type: 'vision_measure', id: measureId }
          })
        : Effect.void

    const viewOf = (measure: Measure, vision: MeasuredVision) =>
      Effect.map(measures.histories([measure.id], vision.activatedAt), histories =>
        measureView(measure, histories.get(measure.id))
      )

    return VisionMeasures.of({
      list: Effect.fn('VisionMeasures.list')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const vision = yield* heldVision(input)
            const found = yield* measures.ofVision(vision.id)

            const histories = yield* measures.histories(
              found.map(measure => measure.id),
              vision.activatedAt
            )

            return { items: found.map(measure => measureView(measure, histories.get(measure.id))) }
          })
        )
      }),
      add: Effect.fn('VisionMeasures.add')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const vision = yield* editableVision(input)

            const measure = new Measure({
              id: MeasureId.make(yield* ids.next),
              visionId: vision.id,
              name: input.name,
              unit: input.unit,
              direction: input.direction,
              target: input.target,
              ...(input.baseline === undefined ? undefined : { baseline: input.baseline }),
              source: input.source ?? 'recorded'
            })

            if (!(yield* measures.insert(measure))) return yield* new MeasureNameTaken({ measureName: input.name })

            yield* recorded(input, vision, 'added', measure.id)

            return measureView(measure, undefined)
          })
        )
      }),
      update: Effect.fn('VisionMeasures.update')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const vision = yield* editableVision(input)
            const current = yield* lockedMeasure(input)
            const { baseline: _, ...rest } = current
            const baseline = input.baseline === undefined ? current.baseline : input.baseline

            const next = new Measure({
              ...rest,
              ...(input.name === undefined ? undefined : { name: input.name }),
              ...(input.unit === undefined ? undefined : { unit: input.unit }),
              ...(input.direction === undefined ? undefined : { direction: input.direction }),
              ...(input.target === undefined ? undefined : { target: input.target }),
              ...(baseline === undefined || baseline === null ? undefined : { baseline })
            })

            if (!(yield* measures.update(next))) return yield* new MeasureNameTaken({ measureName: next.name })

            yield* recorded(input, vision, 'updated', next.id)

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
            yield* recorded(input, vision, 'removed', measure.id)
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

            const newestKept = yield* measures.newest(measure.id)
            const valueId = input.valueId ?? (yield* ids.next)

            const added = yield* measures.addValue(measure.id, valueId, {
              value: input.value,
              at: input.at ?? now,
              recordedAt: now,
              recorder: recordedActor(input.actor)
            })

            const movement = movementOf(measure, Option.getOrUndefined(newestKept), added)

            if (movement !== undefined)
              yield* admission.measureMoved({
                workspaceId: input.workspaceId,
                visionId: vision.id,
                measureId: measure.id,
                valueId,
                target: measure.target,
                recordedAt: now,
                ...movement
              })

            return { recorded: valueView(added), measure: yield* viewOf(measure, vision) }
          })
        )
      })
    })
  })
)

/** Whether the actor may change a Vision's measures: its owner or a Workspace admin, in person. */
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
