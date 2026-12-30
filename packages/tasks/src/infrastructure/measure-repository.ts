import { organizations, visionMeasures, visionMeasureValues, visions } from '@kitman/db'
import { readableVision, TeamReader } from '@kitman/db/team-reader'
import { and, asc, desc, eq, gte, inArray, ne, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { MeasureRepository, type MeasureHistory, type OrderedMeasureValue } from '../application'
import { catalogMeasures, Measure, MeasureId, UserId, VisionId, type MeasureSource, type MeasureValue } from '../domain'
import { valueSeen } from './catalog-audience'
import { TasksDb } from './db'

const measureFromRow = (row: typeof visionMeasures.$inferSelect) => {
  // SAFETY: vision_measures_source_check admits only the MeasureSource values.
  const source = row.source as MeasureSource

  return new Measure({
    id: MeasureId.make(row.id),
    visionId: VisionId.make(row.visionId),
    name: row.name,
    unit: source === 'recorded' ? row.unit : catalogMeasures[source].unit,
    direction: source === 'recorded' ? row.direction : catalogMeasures[source].direction,
    target: row.target,
    ...(row.baseline === null ? undefined : { baseline: row.baseline }),
    source,
    ...(row.windowSeconds === null ? undefined : { windowSeconds: row.windowSeconds }),
    ...(row.recordScheduleId === null ? undefined : { recordScheduleId: row.recordScheduleId })
  })
}

const valueFromRow = (row: typeof visionMeasureValues.$inferSelect): OrderedMeasureValue => ({
  id: row.id,
  value: row.value,
  at: row.at,
  recordedAt: row.recordedAt,
  recorder: { type: row.recorderType, id: row.recorderId },
  sequence: row.sequence
})

const plainValue = (value: OrderedMeasureValue): MeasureValue => ({
  value: value.value,
  at: value.at,
  recordedAt: value.recordedAt,
  recorder: value.recorder
})

const columns = (measure: Measure) => ({
  name: measure.name,
  unit: measure.unit,
  direction: measure.direction,
  target: measure.target,
  baseline: measure.baseline ?? null,
  source: measure.source,
  windowSeconds: measure.windowSeconds ?? null,
  recordScheduleId: measure.recordScheduleId ?? null
})

const newestFirst = [
  desc(visionMeasureValues.at),
  desc(visionMeasureValues.recordedAt),
  desc(visionMeasureValues.sequence)
] as const

const oldestFirst = [
  asc(visionMeasureValues.at),
  asc(visionMeasureValues.recordedAt),
  asc(visionMeasureValues.sequence)
] as const

/** Measures over the database in context. */
export const makeMeasureRepository = Effect.gen(function* () {
  const db = yield* TasksDb

  /** Waits out another claim of the name in the Vision, so the check below reads what it committed. */
  const nameTaken = (measure: Measure) =>
    Effect.gen(function* () {
      const claim = `vision_measure_name:${measure.visionId}:${measure.name}`

      yield* db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${claim}, 0))`)

      const taken = yield* db
        .select({ id: visionMeasures.id })
        .from(visionMeasures)
        .where(
          and(
            eq(visionMeasures.visionId, measure.visionId),
            eq(visionMeasures.name, measure.name),
            ne(visionMeasures.id, measure.id)
          )
        )
        .limit(1)

      return taken.length > 0
    })

  // The Workspace before the Vision, as deleting a Workspace takes them.
  const lockWorkspace = (workspaceId: string) =>
    db.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, workspaceId)).for('key share')

  return MeasureRepository.of({
    holdVision: (workspaceId, visionId) =>
      Effect.gen(function* () {
        yield* lockWorkspace(workspaceId)
        yield* db
          .select({ id: visions.id })
          .from(visions)
          .where(and(eq(visions.id, visionId), eq(visions.workspaceId, workspaceId)))
          .for('share')

        // A later statement, so it reads the members a change it waited out committed.
        const [row] = yield* db
          .select({
            id: visions.id,
            ownerId: visions.ownerId,
            visibility: visions.visibility,
            activatedAt: visions.activatedAt
          })
          .from(visions)
          .where(
            and(
              eq(visions.id, visionId),
              eq(visions.workspaceId, workspaceId),
              readableVision(visions.id, yield* TeamReader)
            )
          )

        return Option.map(Option.fromUndefinedOr(row), found => ({
          id: VisionId.make(found.id),
          ...(found.ownerId === null ? undefined : { ownerId: UserId.make(found.ownerId) }),
          visibility: found.visibility,
          ...(found.activatedAt === null ? undefined : { activatedAt: found.activatedAt })
        }))
      }).pipe(Effect.orDie),
    lock: (visionId, measureId) =>
      db
        .select()
        .from(visionMeasures)
        .where(and(eq(visionMeasures.id, measureId), eq(visionMeasures.visionId, visionId)))
        .for('update')
        .pipe(
          Effect.map(([row]) => Option.map(Option.fromUndefinedOr(row), measureFromRow)),
          Effect.orDie
        ),
    ofVision: visionId =>
      db
        .select()
        .from(visionMeasures)
        .where(eq(visionMeasures.visionId, visionId))
        .orderBy(asc(visionMeasures.createdAt), asc(visionMeasures.id))
        .pipe(
          Effect.map(rows => rows.map(measureFromRow)),
          Effect.orDie
        ),
    holdForDeletion: (workspaceId, visionId) =>
      Effect.gen(function* () {
        yield* lockWorkspace(workspaceId)
        yield* db
          .select({ id: visions.id })
          .from(visions)
          .where(and(eq(visions.id, visionId), eq(visions.workspaceId, workspaceId)))
          .for('update')
      }).pipe(Effect.orDie),
    insert: measure =>
      Effect.gen(function* () {
        if (yield* nameTaken(measure)) return false

        const inserted = yield* db
          .insert(visionMeasures)
          .values({
            id: measure.id,
            visionId: measure.visionId,
            ...columns(measure)
          })
          .onConflictDoNothing()
          .returning({ id: visionMeasures.id })

        return inserted.length > 0
      }).pipe(Effect.orDie),
    update: measure =>
      Effect.gen(function* () {
        if (yield* nameTaken(measure)) return false

        yield* db
          .update(visionMeasures)
          .set({ ...columns(measure), updatedAt: sql`now()` })
          .where(eq(visionMeasures.id, measure.id))

        return true
      }).pipe(Effect.orDie),
    delete: measureId => Effect.orDie(Effect.asVoid(db.delete(visionMeasures).where(eq(visionMeasures.id, measureId)))),
    valueOf: (measureId, id) =>
      db
        .select()
        .from(visionMeasureValues)
        .where(and(eq(visionMeasureValues.measureId, measureId), eq(visionMeasureValues.id, id)))
        .pipe(
          Effect.map(([row]) => Option.map(Option.fromUndefinedOr(row), row => plainValue(valueFromRow(row)))),
          Effect.orDie
        ),
    newest: measureId =>
      db
        .select()
        .from(visionMeasureValues)
        .where(and(eq(visionMeasureValues.measureId, measureId), valueSeen))
        .orderBy(...newestFirst)
        .limit(1)
        .pipe(
          Effect.map(([row]) => Option.map(Option.fromUndefinedOr(row), valueFromRow)),
          Effect.orDie
        ),
    addValue: (measureId, id, value, sources) =>
      Effect.gen(function* () {
        const [counted] = yield* db
          .update(visionMeasures)
          .set({ valueCount: sql`${visionMeasures.valueCount} + 1` })
          .where(eq(visionMeasures.id, measureId))
          .returning({ sequence: visionMeasures.valueCount })

        if (counted === undefined) return yield* Effect.die(new Error(`Measure ${measureId} was not locked`))

        yield* db.insert(visionMeasureValues).values({
          id,
          measureId,
          value: value.value,
          at: value.at,
          recordedAt: value.recordedAt,
          sequence: counted.sequence,
          recorderType: value.recorder.type,
          recorderId: value.recorder.id,
          sources: sources ?? null
        })

        return { ...value, id, sequence: counted.sequence }
      }).pipe(Effect.orDie),
    histories: (measureIds, since) =>
      measureIds.length === 0
        ? Effect.succeed(new Map())
        : Effect.gen(function* () {
            const ids = [...measureIds]

            // Counted first, so a value recorded meanwhile never reads as hidden.
            const [counted, latest, charted] = yield* Effect.all([
              db
                .select({ id: visionMeasures.id, valueCount: visionMeasures.valueCount })
                .from(visionMeasures)
                .where(inArray(visionMeasures.id, ids)),
              db
                .selectDistinctOn([visionMeasureValues.measureId])
                .from(visionMeasureValues)
                .where(and(inArray(visionMeasureValues.measureId, ids), valueSeen))
                .orderBy(asc(visionMeasureValues.measureId), ...newestFirst),
              db
                .select()
                .from(visionMeasureValues)
                .where(
                  and(
                    inArray(visionMeasureValues.measureId, ids),
                    valueSeen,
                    since === undefined ? undefined : gte(visionMeasureValues.at, since)
                  )
                )
                .orderBy(...oldestFirst)
            ])

            const values = new Map<MeasureId, MeasureValue[]>()

            for (const row of charted) {
              const measureId = MeasureId.make(row.measureId)
              const kept = values.get(measureId)

              if (kept === undefined) values.set(measureId, [plainValue(valueFromRow(row))])
              else kept.push(plainValue(valueFromRow(row)))
            }

            const newest = new Map(latest.map(row => [row.measureId, plainValue(valueFromRow(row))]))

            return new Map(
              counted.map(({ id, valueCount }): [MeasureId, MeasureHistory] => {
                const measureId = MeasureId.make(id)
                const value = newest.get(id)

                return [
                  measureId,
                  {
                    ...(value === undefined ? undefined : { latest: value }),
                    values: values.get(measureId) ?? [],
                    hasValues: valueCount > 0
                  }
                ]
              })
            )
          }).pipe(Effect.orDie)
  })
})

export const MeasureRepositoryLive = Layer.effect(MeasureRepository, makeMeasureRepository)
