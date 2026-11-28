import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  LabelId,
  LabelNotFound,
  LoopReference,
  TaskTemplate,
  TaskTemplateId,
  TaskTemplateName,
  TaskTemplateNotFound,
  TaskTypeId,
  TaskTypeNotFound,
  TeamId,
  TeamNotFound,
  type Actor
} from '../domain'
import {
  Ids,
  LabelRepository,
  TaskTemplateRepository,
  TaskTypeRepository,
  TeamRepository,
  WorkTransaction
} from './ports'

export const TaskTemplateView = Schema.Struct({
  id: TaskTemplateId,
  name: Schema.String,
  teamId: Schema.optionalKey(TeamId),
  typeId: Schema.optionalKey(TaskTypeId),
  loop: Schema.optionalKey(Schema.String),
  body: Schema.String,
  acceptanceCriteria: Schema.Array(Schema.String),
  labelIds: Schema.Array(LabelId)
})

export type TaskTemplateView = typeof TaskTemplateView.Type

export const TaskTemplateList = Schema.Struct({ items: Schema.Array(TaskTemplateView) })

export type TaskTemplateList = typeof TaskTemplateList.Type

const TemplateText = Schema.String.check(Schema.isMaxLength(20_000))

const Criteria = Schema.Array(Schema.String.check(Schema.isMaxLength(2000))).check(Schema.isMaxLength(50))

/** A Workspace template when `teamId` is left out. */
export const TaskTemplateCreate = Schema.Struct({
  name: TaskTemplateName,
  teamId: Schema.optionalKey(TeamId),
  typeId: Schema.optionalKey(TaskTypeId),
  loop: Schema.optionalKey(LoopReference),
  body: Schema.optionalKey(TemplateText),
  acceptanceCriteria: Schema.optionalKey(Criteria),
  labelIds: Schema.optionalKey(Schema.Array(LabelId))
})

/** A change to a template; null clears its Team, Type or Loop. */
export const TaskTemplateUpdate = Schema.Struct({
  name: Schema.optionalKey(TaskTemplateName),
  teamId: Schema.optionalKey(Schema.NullOr(TeamId)),
  typeId: Schema.optionalKey(Schema.NullOr(TaskTypeId)),
  loop: Schema.optionalKey(Schema.NullOr(LoopReference)),
  body: Schema.optionalKey(TemplateText),
  acceptanceCriteria: Schema.optionalKey(Criteria),
  labelIds: Schema.optionalKey(Schema.Array(LabelId))
})

type InWorkspace = { readonly workspaceId: string }

type ByActor = InWorkspace & { readonly actor: Actor }

type TemplateRef = ByActor & { readonly templateId: TaskTemplateId }

type FieldError = TeamNotFound | TaskTypeNotFound | LabelNotFound

export class TaskTemplateQueries extends Context.Service<
  TaskTemplateQueries,
  {
    /** With a Team, the templates New Task offers in it. */
    readonly list: (input: InWorkspace & { readonly teamId?: TeamId }) => Effect.Effect<TaskTemplateList>
  }
>()('@kitman/tasks/TaskTemplateQueries') {}

export class TaskTemplateCommands extends Context.Service<
  TaskTemplateCommands,
  {
    readonly create: (input: ByActor & typeof TaskTemplateCreate.Type) => Effect.Effect<TaskTemplateView, FieldError>
    readonly update: (
      input: TemplateRef & typeof TaskTemplateUpdate.Type
    ) => Effect.Effect<TaskTemplateView, TaskTemplateNotFound | FieldError>
    readonly delete: (input: TemplateRef) => Effect.Effect<void, TaskTemplateNotFound>
  }
>()('@kitman/tasks/TaskTemplateCommands') {}

const viewOf = (template: TaskTemplate, labels?: ReadonlySet<string>): TaskTemplateView => ({
  id: template.id,
  name: template.name,
  ...(template.teamId === undefined ? undefined : { teamId: template.teamId }),
  ...(template.typeId === undefined ? undefined : { typeId: template.typeId }),
  ...(template.loop === undefined ? undefined : { loop: template.loop }),
  body: template.body,
  acceptanceCriteria: template.acceptanceCriteria,
  labelIds: labels === undefined ? template.labelIds : template.labelIds.filter(labelId => labels.has(labelId))
})

export const TaskTemplateQueriesLive = Layer.effect(
  TaskTemplateQueries,
  Effect.gen(function* () {
    const templates = yield* TaskTemplateRepository
    const labels = yield* LabelRepository

    return TaskTemplateQueries.of({
      list: input =>
        Effect.gen(function* () {
          const [found, existing] = yield* Effect.all(
            [templates.inWorkspace(input.workspaceId, input.teamId), labels.inWorkspace(input.workspaceId)],
            { concurrency: 'unbounded' }
          )

          // A deleted Label leaves its id in the templates that named it.
          const labelIds = new Set<string>(existing.map(label => label.id))

          return { items: found.map(template => viewOf(template, labelIds)) }
        })
    })
  })
)

export const TaskTemplateCommandsLive = Layer.effect(
  TaskTemplateCommands,
  Effect.gen(function* () {
    const templates = yield* TaskTemplateRepository
    const teams = yield* TeamRepository
    const types = yield* TaskTypeRepository
    const labels = yield* LabelRepository
    const transaction = yield* WorkTransaction
    const ids = yield* Ids

    const checked = (template: TaskTemplate) =>
      Effect.gen(function* () {
        const { workspaceId, teamId, typeId } = template

        if (teamId !== undefined) {
          const team = yield* teams.find(teamId)

          if (Option.isNone(team) || team.value.workspaceId !== workspaceId) return yield* new TeamNotFound({ teamId })
        }

        if (typeId !== undefined && !(yield* types.inWorkspace(workspaceId)).some(type => type.id === typeId))
          return yield* new TaskTypeNotFound({ typeId })

        const found = new Set<string>((yield* labels.among(workspaceId, template.labelIds)).map(label => label.id))
        const missing = template.labelIds.find(labelId => !found.has(labelId))

        if (missing !== undefined) return yield* new LabelNotFound({ labelId: missing })

        return template
      })

    const templateIn = (input: TemplateRef) =>
      Effect.flatMap(templates.find(input.templateId), found =>
        Option.isSome(found) && found.value.workspaceId === input.workspaceId
          ? Effect.succeed(found.value)
          : Effect.fail(new TaskTemplateNotFound({ templateId: input.templateId }))
      )

    return TaskTemplateCommands.of({
      create: Effect.fn('TaskTemplateCommands.create')(function* (input) {
        const template = yield* checked(
          new TaskTemplate({
            id: TaskTemplateId.make(yield* ids.next),
            workspaceId: input.workspaceId,
            name: input.name,
            ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
            ...(input.typeId === undefined ? undefined : { typeId: input.typeId }),
            ...(input.loop === undefined ? undefined : { loop: input.loop }),
            body: input.body ?? '',
            acceptanceCriteria: input.acceptanceCriteria ?? [],
            labelIds: input.labelIds ?? []
          })
        )

        yield* templates.insert(template)

        return viewOf(template)
      }),
      update: Effect.fn('TaskTemplateCommands.update')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const { teamId: _, typeId: __, loop: ___, ...current } = yield* templateIn(input)
            const teamId = input.teamId === undefined ? _ : (input.teamId ?? undefined)
            const typeId = input.typeId === undefined ? __ : (input.typeId ?? undefined)
            const loop = input.loop === undefined ? ___ : (input.loop ?? undefined)

            const template = yield* checked(
              new TaskTemplate({
                ...current,
                ...(teamId === undefined ? undefined : { teamId }),
                ...(typeId === undefined ? undefined : { typeId }),
                ...(loop === undefined ? undefined : { loop }),
                ...(input.name === undefined ? undefined : { name: input.name }),
                ...(input.body === undefined ? undefined : { body: input.body }),
                ...(input.acceptanceCriteria === undefined
                  ? undefined
                  : { acceptanceCriteria: input.acceptanceCriteria }),
                ...(input.labelIds === undefined ? undefined : { labelIds: input.labelIds })
              })
            )

            yield* templates.update(template)

            return viewOf(template)
          })
        )
      }),
      delete: Effect.fn('TaskTemplateCommands.delete')(function* (input) {
        yield* templateIn(input)
        yield* templates.delete(input.templateId)
      })
    })
  })
)
