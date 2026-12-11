import { readableEventType, type EventSubject, type EventSubjectKind } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject } from '@kitman/core/runtime-type'
import { members, missions, organizations, runs, tasks, visions } from '@kitman/db'
import {
  readableMission,
  readableRun,
  readableTeam,
  readableVision,
  type TeamReaderValue
} from '@kitman/db/team-reader'
import { and, eq, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'

/** The id a subject names in an Event: from its correlation, else its payload. */
const subjectId = (subject: EventSubject, correlation: JsonObject, data: JsonObject) => {
  const id = correlation[subject.key] ?? data[subject.key]

  return RuntimeType.isString(id) ? id : undefined
}

/** The ids an `each` subject lists, in its correlation and its payload. */
const listedIds = (subject: EventSubject, correlation: JsonObject, data: JsonObject) =>
  [correlation[subject.key], data[subject.key]].flatMap(listed =>
    Array.isArray(listed) ? listed.filter(RuntimeType.isString) : []
  )

/** The ids a subject names: its lists for an `each` subject, else its one id. */
export const subjectIds = (subject: EventSubject, correlation: JsonObject, data: JsonObject): readonly string[] => {
  if (subject.each === undefined) {
    const id = subjectId(subject, correlation, data)

    return id === undefined ? [] : [id]
  }

  return listedIds(subject, correlation, data)
}

/** Each subject kind's ids an Event of a readable type names. */
export const subjectsNamed = (eventType: string, correlation: JsonObject, data: JsonObject) => {
  const named = new Map<EventSubjectKind, Set<string>>()

  for (const subject of readableEventType(eventType)?.subjects ?? [])
    for (const id of subjectIds(subject, correlation, data))
      named.set(subject.kind, (named.get(subject.kind) ?? new Set()).add(id))

  return named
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
    readable: (reader: TeamReaderValue) => readableRun(reader)
  }
} as const

/**
 * Whether the reader is in the Workspace, and of `wanted`, the subjects of each kind it may see, in one statement, so
 * both are as they stood at one moment.
 */
export const readerSees = (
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
      for (const [kind, ids] of subjectsNamed(event.eventType, event.correlation, event.data))
        for (const id of ids) wanted.set(kind, (wanted.get(kind) ?? new Set()).add(id))

    // The subject checks only narrow by private Teams, Missions and Visions, so a former member sees nothing at all.
    const visible = yield* readerSees(tx, wanted, workspaceId, reader)

    if (visible === undefined) return []

    return recorded.flatMap((event): E[] => {
      let { correlation, data } = event

      for (const subject of readableEventType(event.eventType)?.subjects ?? []) {
        const seen = visible.get(subject.kind)

        if (subject.each !== undefined) {
          const narrow = (held: JsonObject): JsonObject => {
            const listed = held[subject.key]

            return Array.isArray(listed)
              ? { ...held, [subject.key]: listed.filter(id => RuntimeType.isString(id) && seen?.has(id) === true) }
              : held
          }

          correlation = narrow(correlation)
          data = narrow(data)
          continue
        }

        const id = subjectId(subject, event.correlation, event.data)

        if (id === undefined && subject.optional === true) continue

        if (id !== undefined && seen?.has(id) === true) continue

        if (subject.drop === undefined) return []

        const dropped = new Set(subject.drop)

        const kept = (held: JsonObject) =>
          Object.fromEntries(Object.entries(held).filter(([field]) => !dropped.has(field)))

        correlation = kept(correlation)
        data = kept(data)
      }

      return [{ ...event, correlation, data }]
    })
  })
