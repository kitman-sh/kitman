import { taskTemplates } from '@kitman/db'
import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, isNull, or } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { TaskTemplateRepository } from '../application'
import { LabelId, TaskTemplate, TaskTemplateId, TaskTypeId, TeamId } from '../domain'
import { TasksDb } from './db'

const templateFromRow = (row: typeof taskTemplates.$inferSelect) =>
  new TaskTemplate({
    id: TaskTemplateId.make(row.id),
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: TeamId.make(row.teamId) }),
    name: row.name,
    ...(row.typeId === null ? undefined : { typeId: TaskTypeId.make(row.typeId) }),
    ...(row.loop === null ? undefined : { loop: row.loop }),
    body: row.body,
    acceptanceCriteria: row.acceptanceCriteriaJson,
    labelIds: row.labelIdsJson.map(labelId => LabelId.make(labelId))
  })

const columns = (template: TaskTemplate) => ({
  teamId: template.teamId ?? null,
  name: template.name,
  typeId: template.typeId ?? null,
  loop: template.loop ?? null,
  body: template.body,
  acceptanceCriteriaJson: template.acceptanceCriteria,
  labelIdsJson: template.labelIds
})

export const TaskTemplateRepositoryLive = Layer.effect(
  TaskTemplateRepository,
  Effect.gen(function* () {
    const db = yield* TasksDb

    return TaskTemplateRepository.of({
      inWorkspace: (workspaceId, teamId) =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select()
            .from(taskTemplates)
            .where(
              and(
                eq(taskTemplates.workspaceId, workspaceId),
                teamId === undefined ? undefined : or(isNull(taskTemplates.teamId), eq(taskTemplates.teamId, teamId)),
                readableTeam(taskTemplates.teamId, reader)
              )
            )
            .orderBy(asc(taskTemplates.name), asc(taskTemplates.id))
        ).pipe(
          Effect.map(rows => rows.map(templateFromRow)),
          Effect.orDie
        ),
      find: templateId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select()
            .from(taskTemplates)
            .where(and(eq(taskTemplates.id, templateId), readableTeam(taskTemplates.teamId, reader)))
        ).pipe(
          Effect.map(([row]) => Option.map(Option.fromNullishOr(row), templateFromRow)),
          Effect.orDie
        ),
      insert: template =>
        db
          .insert(taskTemplates)
          .values({ id: template.id, workspaceId: template.workspaceId, ...columns(template) })
          .pipe(Effect.asVoid, Effect.orDie),
      update: template =>
        db
          .update(taskTemplates)
          .set(columns(template))
          .where(eq(taskTemplates.id, template.id))
          .pipe(Effect.asVoid, Effect.orDie),
      delete: templateId =>
        db.delete(taskTemplates).where(eq(taskTemplates.id, templateId)).pipe(Effect.asVoid, Effect.orDie)
    })
  })
)
