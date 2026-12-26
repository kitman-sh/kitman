import { labels } from '@kitman/db'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { LabelRepository } from '../application'
import { Label, LabelId } from '../domain'
import { TasksDb } from './db'
import { announceSettings } from './task-live'

const labelFromRow = (row: typeof labels.$inferSelect) =>
  new Label({
    id: LabelId.make(row.id),
    workspaceId: row.workspaceId,
    name: row.name,
    color: row.color,
    ...(row.description === null ? undefined : { description: row.description })
  })

/** Labels show on every Task list, so the Workspace's reads are all read again. */
const labelKeys = (workspaceId: string) => [`workspace:${workspaceId}:labels`, `workspace:${workspaceId}`]

export const LabelRepositoryLive = Layer.effect(
  LabelRepository,
  Effect.gen(function* () {
    const db = yield* TasksDb

    const announced = (workspaceId: string) =>
      announceSettings(db, { workspaceId, resource: 'labels', keys: labelKeys(workspaceId) })

    const named = (label: Label) =>
      db
        .select()
        .from(labels)
        .where(and(eq(labels.workspaceId, label.workspaceId), sql`lower(${labels.name}) = lower(${label.name})`))

    const insert = (label: Label) =>
      db.insert(labels).values({
        id: label.id,
        workspaceId: label.workspaceId,
        name: label.name,
        color: label.color,
        description: label.description ?? null
      })

    return LabelRepository.of({
      inWorkspace: workspaceId =>
        db
          .select()
          .from(labels)
          .where(eq(labels.workspaceId, workspaceId))
          .orderBy(asc(sql`lower(${labels.name})`), asc(labels.id))
          .pipe(
            Effect.map(rows => rows.map(labelFromRow)),
            Effect.orDie
          ),
      among: (workspaceId, labelIds) =>
        labelIds.length === 0
          ? Effect.succeed([])
          : db
              .select()
              .from(labels)
              .where(and(eq(labels.workspaceId, workspaceId), inArray(labels.id, [...labelIds])))
              .pipe(
                Effect.map(rows => rows.map(labelFromRow)),
                Effect.orDie
              ),
      find: labelId =>
        db
          .select()
          .from(labels)
          .where(eq(labels.id, labelId))
          .pipe(
            Effect.map(([row]) => Option.map(Option.fromUndefinedOr(row), labelFromRow)),
            Effect.orDie
          ),
      insert: label => insert(label).pipe(Effect.andThen(announced(label.workspaceId)), Effect.orDie),
      ensure: label =>
        Effect.gen(function* () {
          const [found] = yield* named(label)

          if (found !== undefined) return labelFromRow(found)

          const [inserted] = yield* insert(label).onConflictDoNothing().returning({ id: labels.id })

          if (inserted !== undefined) {
            yield* announced(label.workspaceId)

            return label
          }

          const [raced] = yield* named(label)

          return raced === undefined ? yield* Effect.die(`Label ${label.name} was not stored`) : labelFromRow(raced)
        }).pipe(Effect.orDie),
      update: label =>
        db
          .update(labels)
          .set({ name: label.name, color: label.color, description: label.description ?? null })
          .where(eq(labels.id, label.id))
          .pipe(Effect.andThen(announced(label.workspaceId)), Effect.orDie),
      delete: labelId =>
        db
          .delete(labels)
          .where(eq(labels.id, labelId))
          .returning({ workspaceId: labels.workspaceId })
          .pipe(
            Effect.flatMap(rows => Effect.forEach(rows, row => announced(row.workspaceId), { discard: true })),
            Effect.orDie
          )
    })
  })
)
