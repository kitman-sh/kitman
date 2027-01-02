import {
  type EntityId,
  idsNamedIn,
  isReadableEventType,
  type MissionActivity,
  readableEventTypeNames
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { events, missions } from '@kitman/db'
import { entityRefsOf } from '@kitman/db/entity-refs'
import { readableMission, readableTeam, TeamReader } from '@kitman/db/team-reader'
import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { visibleEvents } from './event-visibility'
import type { Transaction } from './program-journal'
import type { StoreContext } from './program-run/shared'

export type MissionActivityRequest = {
  readonly workspaceId: string
  readonly missionId: string
  readonly cursor?: string | undefined
  readonly limit?: number | undefined
}

export interface MissionActivityStore {
  /** The Events about the Mission as the fiber's TeamReader may see them, newest first; not_found for a hidden Mission. */
  readonly missionActivity: (request: MissionActivityRequest) => Effect.Effect<MissionActivity, Error>
}

const defaultLimit = 50

const asObject = (value: JsonValue | null | undefined): JsonObject => (RuntimeType.isJsonObject(value) ? value : {})

/** The Event sequence a cursor points after. */
const sequenceOf = (cursor: string) =>
  /^\d{1,15}$/u.test(cursor)
    ? Effect.succeed(Number(cursor))
    : Effect.fail(new ApplicationError('invalid_cursor', 'The cursor is invalid'))

const readActivity = (
  tx: Transaction,
  { workspaceId, missionId, cursor, limit = defaultLimit }: MissionActivityRequest
) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const [mission] = yield* tx
      .select({ id: missions.id })
      .from(missions)
      .where(
        and(eq(missions.id, missionId), eq(missions.workspaceId, workspaceId), readableMission(missions.id, reader))
      )
      .limit(1)

    if (mission === undefined) return yield* new ApplicationNotFoundError('Mission not found')

    const page = (before: number | undefined, size: number) =>
      tx
        .select({
          sequence: events.sequence,
          id: events.id,
          eventType: events.eventType,
          occurredAt: events.occurredAt,
          correlation: events.correlationJson,
          data: events.payloadJson
        })
        .from(events)
        .where(
          and(
            eq(events.workspaceId, workspaceId),
            eq(sql`(${events.correlationJson} ->> 'missionId')`, missionId),
            inArray(events.eventType, [...readableEventTypeNames]),
            readableTeam(events.teamId, reader),
            before === undefined ? undefined : lt(events.sequence, before)
          )
        )
        .orderBy(desc(events.sequence))
        .limit(size)

    const seen = (rows: Effect.Success<ReturnType<typeof page>>) => {
      const recorded = rows.map(row => ({ ...row, correlation: asObject(row.correlation), data: asObject(row.data) }))

      return reader === undefined ? Effect.succeed(recorded) : visibleEvents(tx, recorded, workspaceId, reader)
    }

    const found: Effect.Success<ReturnType<typeof seen>>[number][] = []
    let before = cursor === undefined ? undefined : yield* sequenceOf(cursor)

    // Reads on past Events its reader may not see, so a short page means there are no more.
    while (found.length <= limit) {
      const rows = yield* page(before, limit + 1)

      found.push(...(yield* seen(rows)))
      before = rows.at(-1)?.sequence

      if (rows.length <= limit) break
    }

    const shown = found.slice(0, limit)
    const last = found.length > limit ? shown.at(-1) : undefined
    const idsOf = (event: (typeof shown)[number]): readonly EntityId[] => idsNamedIn(event.data, event.eventType)
    const refsOf = yield* entityRefsOf(tx, shown.flatMap(idsOf), { workspaceId, reader })

    return {
      items: shown.flatMap(event =>
        isReadableEventType(event.eventType)
          ? [
              {
                id: event.id,
                type: event.eventType,
                occurredAt: event.occurredAt.toISOString(),
                data: event.data,
                refs: refsOf(idsOf(event))
              }
            ]
          : []
      ),
      ...(last === undefined ? undefined : { nextCursor: String(last.sequence) })
    } satisfies MissionActivity
  })

export const missionActivityStore = ({ db }: StoreContext): MissionActivityStore => ({
  missionActivity: request => readActivity(db, request)
})
