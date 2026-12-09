import { readableEventType, type EventSubject, type EventSubjectKind } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject } from '@kitman/core/runtime-type'
import { members, missions, organizations, runs, tasks, visions } from '@kitman/db'
import { readableMission, readableTeam, readableVision, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, eq, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'

/** The id a subject names in an Event: from its correlation, else its payload. */
const subjectId = (subject: EventSubject, correlation: JsonObject, data: JsonObject) => {
  const id = correlation[subject.key] ?? data[subject.key]

  return RuntimeType.isString(id) ? id : undefined
}

/** Each subject kind's rows, and which of them a reader may see. */
const subjectTables = {
  task: {
    table: tasks,
    id: tasks.id,
    workspaceId: tasks.workspaceId,
    readable: (reader: TeamReaderValue) => readableTeam(tasks.teamId, reader)
  },
  mission: {
    table: missions,
    id: missions.id,
    workspaceId: missions.workspaceId,
    readable: (reader: TeamReaderValue) => readableMission(missions.id, reader)
  },
  vision: {
    table: visions,
    id: visions.id,
    workspaceId: visions.workspaceId,
    readable: (reader: TeamReaderValue) => readableVision(visions.id, reader)
  },
  run: {
    table: runs,
    id: runs.id,
    workspaceId: runs.workspaceId,
    readable: (reader: TeamReaderValue) => readableTeam(runs.teamId, reader)
  }
} as const

/**
 * Whether the reader is in the Workspace, and of `wanted`, the subjects of each kind it may see, in one statement, so
 * both are as they stood at one moment.
 */
const readerSees = (
  tx: Transaction,
  wanted: ReadonlyMap<EventSubjectKind, ReadonlySet<string>>,
  workspaceId: string,
  reader: TeamReaderValue
) =>
  Effect.map(
    tx
      .select({
        member:
          reader.person === undefined
            ? sql<boolean>`true`
            : sql<boolean>`exists (select 1 from ${members} where ${members.organizationId} = ${workspaceId} and ${members.userId} = ${reader.person})`,
        seen: sql<{ readonly [Kind in EventSubjectKind]?: readonly string[] | null }>`jsonb_build_object(${sql.join(
          [...wanted].map(([kind, ids]) => {
            const subject = subjectTables[kind]

            return sql`${kind}::text, (select jsonb_agg(${subject.id}) from ${subject.table} where ${and(
              inArray(subject.id, [...ids]),
              eq(subject.workspaceId, workspaceId),
              subject.readable(reader)
            )})`
          }),
          sql`, `
        )})`
      })
      .from(organizations)
      .where(eq(organizations.id, workspaceId))
      .limit(1),
    ([row]) =>
      row?.member === true ? new Map([...wanted.keys()].map(kind => [kind, new Set(row.seen[kind] ?? [])])) : undefined
  )

type Readable = {
  readonly eventType: string
  readonly correlation: JsonObject
  readonly data: JsonObject
}

/** Each Event as its reader may see it, with the fields its type drops left out, or nothing for one it may not. */
export const visibleEvents = <E extends Readable>(
  tx: Transaction,
  recorded: readonly E[],
  workspaceId: string,
  reader: TeamReaderValue
) =>
  Effect.gen(function* () {
    const wanted = new Map<EventSubjectKind, Set<string>>()

    for (const event of recorded)
      for (const subject of readableEventType(event.eventType)?.subjects ?? []) {
        const id = subjectId(subject, event.correlation, event.data)

        if (id !== undefined) wanted.set(subject.kind, (wanted.get(subject.kind) ?? new Set()).add(id))
      }

    // The subject checks only narrow by private Teams, Missions and Visions, so a former member sees nothing at all.
    const visible = yield* readerSees(tx, wanted, workspaceId, reader)

    if (visible === undefined) return []

    return recorded.flatMap((event): E[] => {
      let data = event.data

      for (const subject of readableEventType(event.eventType)?.subjects ?? []) {
        const id = subjectId(subject, event.correlation, event.data)

        if (id === undefined && subject.optional === true) continue

        if (id !== undefined && visible.get(subject.kind)?.has(id) === true) continue

        if (subject.drop === undefined) return []
        const dropped = new Set(subject.drop)

        data = Object.fromEntries(Object.entries(data).filter(([field]) => !dropped.has(field)))
      }

      return [{ ...event, data }]
    })
  })
