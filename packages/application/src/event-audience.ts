import {
  measureMovedEvent,
  readableEventType,
  runFailedEvent,
  runIdleEvent,
  runPartialEvent,
  runQuestionAskedEvent,
  type Event,
  type EventSubjectKind
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { missions, visionMeasureValues, visions } from '@kitman/db'
import { readableMission, readableVision, type TeamReaderValue } from '@kitman/db/team-reader'
import { valueSeen } from '@kitman/tasks/infrastructure'
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { missionCompletedEvent, missionGateReadyEvent } from './mission-event-names'
import type { Transaction } from './program-journal'
import { allRead, readersOf } from './release-trigger'
import { readerSees, subjectIds } from './event-visibility'

type Seen = Pick<Event, 'workspaceId' | 'eventType' | 'subject'> & {
  readonly payload?: { readonly data: JsonValue }
  readonly correlation?: JsonValue
}

const objectOf = (value: JsonValue | undefined): JsonObject => (RuntimeType.isJsonObject(value) ? value : {})

/**
 * The subjects of a readable Event type that a Run it starts or wakes is handed: every whole-Event and listed one, and
 * each one whose fields a read would drop that its payload carries.
 */
const deliveredSubjects = (event: Seen) => {
  const correlation = objectOf(event.correlation)
  const data = objectOf(event.payload?.data)
  const named = new Map<EventSubjectKind, Set<string>>()

  for (const subject of readableEventType(event.eventType)?.subjects ?? [])
    for (const id of subjectIds(subject, subject.drop === undefined ? correlation : {}, data))
      named.set(subject.kind, (named.get(subject.kind) ?? new Set()).add(id))

  return named
}

/** Whether every reader that is in the Workspace sees every subject named. */
const subjectsSeenBy = (
  tx: Transaction,
  event: Seen,
  named: ReadonlyMap<EventSubjectKind, ReadonlySet<string>>,
  readers: readonly TeamReaderValue[]
) =>
  Effect.gen(function* () {
    if (named.size === 0) return true

    for (const reader of readers) {
      const seen = yield* readerSees(tx, named, event.workspaceId, reader)

      if (seen !== undefined && [...named].some(([kind, ids]) => [...ids].some(id => seen.get(kind)?.has(id) !== true)))
        return false
    }

    return true
  })

/** The Mission and Visions the Event is about; none when they no longer all exist. */
const namedIn = (tx: Transaction, event: Seen) =>
  Effect.gen(function* () {
    if (event.subject?.kind === 'vision') return { missionId: undefined, visionIds: [event.subject.id] }

    if ([runFailedEvent, runPartialEvent, runQuestionAskedEvent, runIdleEvent].includes(event.eventType)) {
      const data = RuntimeType.isJsonObject(event.payload?.data) ? event.payload.data : {}

      return {
        missionId: RuntimeType.isString(data.missionId) ? data.missionId : undefined,
        visionIds: RuntimeType.isString(data.visionId) ? [data.visionId] : []
      }
    }

    if (
      (event.eventType !== missionCompletedEvent && event.eventType !== missionGateReadyEvent) ||
      event.subject?.kind !== 'mission'
    )
      return undefined

    const [mission] = yield* tx
      .select({ visionId: missions.visionId })
      .from(missions)
      .where(and(eq(missions.id, event.subject.id), eq(missions.workspaceId, event.workspaceId)))
      .limit(1)

    if (mission === undefined) return { missionId: event.subject.id, visionIds: [], missing: true }

    const data = RuntimeType.isJsonObject(event.payload?.data) ? event.payload.data : {}
    const named = RuntimeType.isString(data.visionId) ? [data.visionId] : []

    return {
      missionId: event.subject.id,
      visionIds: [...new Set([...named, ...(mission.visionId === null ? [] : [mission.visionId])])]
    }
  })

/** Every reader of the Vision can still see what each value a movement carries was computed from. */
const valuesSeenIn = (tx: Transaction, event: Seen) =>
  Effect.gen(function* () {
    if (event.eventType !== measureMovedEvent) return true

    const data = RuntimeType.isJsonObject(event.payload?.data) ? event.payload.data : {}
    const valueIds = [data.valueId, data.previousValueId].filter(RuntimeType.isString)

    if (valueIds.length === 0) return true

    const seen = yield* tx
      .select({ id: visionMeasureValues.id })
      .from(visionMeasureValues)
      .where(and(inArray(visionMeasureValues.id, valueIds), valueSeen))

    return seen.length === valueIds.length
  })

/**
 * Whether everyone who can see a Run in `teamId` (none: the whole Workspace) may see what the Event is about. A
 * readable Event naming a Task, Mission, Vision or Run one of them may not see, a private Vision's Events, a private
 * Mission's completion and a movement computed from what a reader of its Vision no longer sees are kept from anyone,
 * and those of one deleted since from everyone.
 */
export const eventSeenIn = (tx: Transaction, event: Seen, teamId: string | null | undefined) =>
  Effect.gen(function* () {
    const named = yield* namedIn(tx, event)
    const delivered = deliveredSubjects(event)

    if (named === undefined && delivered.size === 0) return true

    if (named !== undefined && 'missing' in named) return false

    const readers = teamId === null || teamId === undefined ? [{ person: undefined }] : yield* readersOf(tx, teamId)

    if (!(yield* subjectsSeenBy(tx, event, delivered, readers))) return false

    if (named === undefined) return true

    const found = yield* tx
      .select({ visibility: visions.visibility })
      .from(visions)
      .where(and(inArray(visions.id, named.visionIds), eq(visions.workspaceId, event.workspaceId)))

    if (found.length < named.visionIds.length || !(yield* valuesSeenIn(tx, event))) return false

    const readable = (reader: TeamReaderValue): SQL | undefined =>
      and(
        named.missionId === undefined ? undefined : readableMission(sql`${named.missionId}`, reader),
        ...named.visionIds.map(visionId => readableVision(sql`${visionId}`, reader))
      )

    const everyoneReads = allRead(readers, readable)

    if (everyoneReads === undefined) return true

    const { rows } = yield* tx.execute<{ seen: boolean }>(sql`SELECT ${everyoneReads} AS seen`)

    return rows[0]?.seen === true
  })
