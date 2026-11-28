import { currentDate } from '@kitman/core/time'
import { triageRules } from '@kitman/db'
import { asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { TriageRuleRepository } from '../application'
import { TeamId, TriageAction, TriageCondition, TriageRule, TriageRuleId } from '../domain'
import { TasksDb } from './db'
import { announceSettings } from './task-live'

const Conditions = Schema.Array(TriageCondition)

const Actions = Schema.Array(TriageAction)

/** A stored rule, decoded and validated as a whole. */
const ruleFromRow = (row: typeof triageRules.$inferSelect) =>
  Schema.decodeUnknownEffect(TriageRule)({
    id: TriageRuleId.make(row.id),
    workspaceId: row.workspaceId,
    teamId: TeamId.make(row.teamId),
    position: row.position,
    name: row.name,
    enabled: row.enabled,
    match: row.match,
    conditions: row.conditionsJson,
    actions: row.actionsJson
  })

const columnsOf = (rule: TriageRule) =>
  Effect.all({
    conditionsJson: Schema.encodeEffect(Conditions)(rule.conditions),
    actionsJson: Schema.encodeEffect(Actions)(rule.actions)
  }).pipe(
    Effect.map(json => ({
      ...json,
      position: rule.position,
      name: rule.name,
      enabled: rule.enabled,
      match: rule.match
    }))
  )

export const TriageRuleRepositoryLive = Layer.effect(
  TriageRuleRepository,
  Effect.gen(function* () {
    const db = yield* TasksDb

    const announced = (rule: { readonly workspaceId: string; readonly teamId: string }) =>
      announceSettings(db, { ...rule, resource: 'triage_rules', keys: [`triage-rules:${rule.teamId}`] })

    const select = db.select().from(triageRules)

    return TriageRuleRepository.of({
      inWorkspace: workspaceId =>
        select
          .where(eq(triageRules.workspaceId, workspaceId))
          .orderBy(asc(triageRules.teamId), asc(triageRules.position), asc(triageRules.id))
          .pipe(
            Effect.flatMap(rows => Effect.forEach(rows, ruleFromRow)),
            Effect.orDie
          ),
      ofTeam: teamId =>
        select
          .where(eq(triageRules.teamId, teamId))
          .orderBy(asc(triageRules.position), asc(triageRules.id))
          .pipe(
            Effect.flatMap(rows => Effect.forEach(rows, ruleFromRow)),
            Effect.orDie
          ),
      find: ruleId =>
        select.where(eq(triageRules.id, ruleId)).pipe(
          Effect.flatMap(([row]) => (row === undefined ? Effect.succeedNone : Effect.asSome(ruleFromRow(row)))),
          Effect.orDie
        ),
      insert: rule =>
        Effect.flatMap(columnsOf(rule), columns =>
          db.insert(triageRules).values({ ...columns, id: rule.id, workspaceId: rule.workspaceId, teamId: rule.teamId })
        ).pipe(Effect.andThen(announced(rule)), Effect.orDie),
      update: rule =>
        Effect.all([columnsOf(rule), currentDate]).pipe(
          Effect.flatMap(([columns, updatedAt]) =>
            db
              .update(triageRules)
              .set({ ...columns, updatedAt })
              .where(eq(triageRules.id, rule.id))
          ),
          Effect.andThen(announced(rule)),
          Effect.orDie
        ),
      delete: ruleId =>
        db
          .delete(triageRules)
          .where(eq(triageRules.id, ruleId))
          .returning({ workspaceId: triageRules.workspaceId, teamId: triageRules.teamId })
          .pipe(
            Effect.flatMap(rows => Effect.forEach(rows, announced, { discard: true })),
            Effect.orDie
          )
    })
  })
)
