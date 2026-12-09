import { currentDate } from './clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  asDefault,
  decideTask,
  defaultLabelColor,
  evolveTask,
  LoopReference,
  removeTaskType,
  SetTaskType,
  TaskOutcome,
  TaskType,
  TaskTypeColor,
  TaskTypeId,
  TaskTypeName,
  TaskTypeNameTaken,
  taskTypeNameTaken,
  TaskTypeNotFound,
  type Actor,
  type TaskChangeCause,
  type TaskTypeIsDefault,
  type TaskTypeReplacementInvalid,
  type Team,
  type TeamId,
  allCatalogMeasures
} from '../domain'
import {
  AuditLog,
  CatalogMeasures,
  Ids,
  TaskEventSink,
  TaskRepository,
  TaskTypeRepository,
  TeamRepository,
  WorkTransaction
} from './ports'

/** A Task Type as a Task carries it. */
export const TaskTypeSummary = Schema.Struct({
  id: TaskTypeId,
  name: Schema.String,
  color: Schema.String,
  outcome: Schema.optionalKey(TaskOutcome),
  defaultLoop: Schema.optionalKey(Schema.String)
})

export type TaskTypeSummary = typeof TaskTypeSummary.Type

export const TaskTypeView = Schema.Struct({
  ...TaskTypeSummary.fields,
  isDefault: Schema.Boolean,
  taskCount: Schema.Int
})

export type TaskTypeView = typeof TaskTypeView.Type

export const TaskTypeList = Schema.Struct({ items: Schema.Array(TaskTypeView) })

export type TaskTypeList = typeof TaskTypeList.Type

/** A new Task Type; it gets a colour of its own when none is given. */
export const TaskTypeCreate = Schema.Struct({
  name: TaskTypeName,
  color: Schema.optionalKey(TaskTypeColor),
  outcome: Schema.optionalKey(TaskOutcome),
  defaultLoop: Schema.optionalKey(LoopReference)
})

/** A change to a Task Type; null clears its Outcome or default Loop. */
export const TaskTypeUpdate = Schema.Struct({
  name: Schema.optionalKey(TaskTypeName),
  color: Schema.optionalKey(TaskTypeColor),
  outcome: Schema.optionalKey(Schema.NullOr(TaskOutcome)),
  defaultLoop: Schema.optionalKey(Schema.NullOr(LoopReference))
})

export const TaskTypeRemoval = Schema.Struct({ replacementId: TaskTypeId })

export const taskTypeSummary = (type: TaskType): TaskTypeSummary => ({
  id: type.id,
  name: type.name,
  color: type.color,
  ...(type.outcome === undefined ? undefined : { outcome: type.outcome }),
  ...(type.defaultLoop === undefined ? undefined : { defaultLoop: type.defaultLoop })
})

const taskTypeView = (type: TaskType, taskCount: number): TaskTypeView => ({
  ...taskTypeSummary(type),
  isDefault: type.isDefault,
  taskCount
})

type InWorkspace = { readonly workspaceId: string }

type ByActor = InWorkspace & { readonly actor: Actor }

type TypeRef = ByActor & { readonly typeId: TaskTypeId }

export class TaskTypeQueries extends Context.Service<
  TaskTypeQueries,
  { readonly list: (input: InWorkspace) => Effect.Effect<TaskTypeList> }
>()('@kitman/tasks/TaskTypeQueries') {}

export class TaskTypeCommands extends Context.Service<
  TaskTypeCommands,
  {
    readonly create: (input: ByActor & typeof TaskTypeCreate.Type) => Effect.Effect<TaskTypeView, TaskTypeNameTaken>
    readonly update: (
      input: TypeRef & typeof TaskTypeUpdate.Type
    ) => Effect.Effect<TaskTypeView, TaskTypeNotFound | TaskTypeNameTaken>
    /** Makes the Type the one new Tasks get. */
    readonly setDefault: (input: TypeRef) => Effect.Effect<TaskTypeView, TaskTypeNotFound>
    /** Moves the Type's Tasks to the replacement, with history, and removes it; refuses the default Type. */
    readonly remove: (
      input: TypeRef & typeof TaskTypeRemoval.Type & { readonly cause?: TaskChangeCause }
    ) => Effect.Effect<void, TaskTypeNotFound | TaskTypeReplacementInvalid | TaskTypeIsDefault>
  }
>()('@kitman/tasks/TaskTypeCommands') {}

export const TaskTypeQueriesLive = Layer.effect(
  TaskTypeQueries,
  Effect.map(TaskTypeRepository, types =>
    TaskTypeQueries.of({
      list: input =>
        Effect.gen(function* () {
          const [counts, inWorkspace] = yield* Effect.all(
            [types.taskCounts(input.workspaceId), types.inWorkspace(input.workspaceId)],
            { concurrency: 'unbounded' }
          )

          return { items: inWorkspace.map(type => taskTypeView(type, counts.get(type.id) ?? 0)) }
        })
    })
  )
)

export const TaskTypeCommandsLive = Layer.effect(
  TaskTypeCommands,
  Effect.gen(function* () {
    const types = yield* TaskTypeRepository
    const tasks = yield* TaskRepository
    const teams = yield* TeamRepository
    const sink = yield* TaskEventSink
    const transaction = yield* WorkTransaction
    const ids = yield* Ids
    const audit = yield* AuditLog
    const catalog = yield* CatalogMeasures

    const recorded = (input: ByActor, verb: string, typeId: TaskTypeId) =>
      audit.record({
        workspaceId: input.workspaceId,
        actor: input.actor,
        action: `task_type.${verb}`,
        entity: { type: 'task_type', id: typeId }
      })

    const typesIn = (workspaceId: string, typeId: TaskTypeId) =>
      Effect.flatMap(types.inWorkspace(workspaceId), all => {
        const type = all.find(candidate => candidate.id === typeId)

        return type === undefined ? Effect.fail(new TaskTypeNotFound({ typeId })) : Effect.succeed({ all, type })
      })

    const viewOf = (workspaceId: string, type: TaskType) =>
      Effect.map(types.taskCounts(workspaceId), counts => taskTypeView(type, counts.get(type.id) ?? 0))

    /** Saves the changed Types, tells live views, and answers with the one asked about. */
    const save = (workspaceId: string, changed: readonly TaskType[], answer: TaskType) =>
      Effect.gen(function* () {
        yield* types.update(changed)
        yield* types.announce(workspaceId)

        return yield* viewOf(workspaceId, answer)
      })

    const moveTasks = (input: {
      readonly from: TaskType
      readonly to: TaskType
      readonly actor: Actor
      readonly cause?: TaskChangeCause
    }) =>
      Effect.gen(function* () {
        const at = yield* currentDate
        const teamsById = new Map<TeamId, Team>()

        for (const task of yield* tasks.ofType(input.from.id)) {
          const team = teamsById.get(task.teamId) ?? Option.getOrUndefined(yield* teams.find(task.teamId))

          if (team === undefined) return yield* Effect.die(`Task ${task.id} has no Team`)

          teamsById.set(team.id, team)

          const command = new SetTaskType({
            taskId: task.id,
            workspaceId: task.workspaceId,
            actor: input.actor,
            ...(input.cause === undefined ? undefined : { cause: input.cause }),
            at,
            typeId: input.to.id
          })

          const events = yield* Effect.orDie(
            Effect.fromResult(
              decideTask(task, command, { team, number: task.number, workspaceTypes: new Set([input.to.id]) })
            )
          )

          const moved = events.reduce(evolveTask, task)

          if (moved === undefined || !(yield* tasks.update(moved, task.revision)))
            return yield* Effect.die(`Task ${task.id} changed while its Task Type was removed`)

          yield* sink.publish(events)
        }
      })

    return TaskTypeCommands.of({
      create: Effect.fn('TaskTypeCommands.create')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const existing = yield* types.inWorkspace(input.workspaceId)

            if (taskTypeNameTaken(existing, input.name)) return yield* new TaskTypeNameTaken({ typeName: input.name })

            const type = new TaskType({
              id: TaskTypeId.make(yield* ids.next),
              workspaceId: input.workspaceId,
              name: input.name,
              color: input.color ?? defaultLabelColor(input.name),
              ...(input.outcome === undefined ? undefined : { outcome: input.outcome }),
              ...(input.defaultLoop === undefined ? undefined : { defaultLoop: input.defaultLoop }),
              position: Math.max(-1, ...existing.map(candidate => candidate.position)) + 1,
              isDefault: existing.length === 0
            })

            yield* types.insert(type)
            yield* types.announce(input.workspaceId)
            yield* recorded(input, 'created', type.id)

            return taskTypeView(type, 0)
          })
        )
      }),
      update: Effect.fn('TaskTypeCommands.update')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const { all, type } = yield* typesIn(input.workspaceId, input.typeId)

            if (input.name !== undefined && taskTypeNameTaken(all, input.name, type.id))
              return yield* new TaskTypeNameTaken({ typeName: input.name })

            const { outcome: _, defaultLoop: __, ...rest } = type
            const outcome = input.outcome === undefined ? type.outcome : (input.outcome ?? undefined)
            const defaultLoop = input.defaultLoop === undefined ? type.defaultLoop : (input.defaultLoop ?? undefined)

            const next = new TaskType({
              ...rest,
              ...(input.name === undefined ? undefined : { name: input.name }),
              ...(input.color === undefined ? undefined : { color: input.color }),
              ...(outcome === undefined ? undefined : { outcome }),
              ...(defaultLoop === undefined ? undefined : { defaultLoop })
            })

            yield* recorded(input, 'updated', next.id)

            // Its Tasks become Bugs, or stop being ones.
            if ((type.outcome === 'bug') !== (next.outcome === 'bug'))
              yield* catalog.recompute([{ kind: 'taskType', typeId: next.id }], {
                key: `task-type-${next.id}-${yield* ids.next}`,
                at: yield* currentDate,
                measures: allCatalogMeasures
              })

            return yield* save(input.workspaceId, [next], next)
          })
        )
      }),
      setDefault: Effect.fn('TaskTypeCommands.setDefault')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const { all, type } = yield* typesIn(input.workspaceId, input.typeId)

            // The old default is cleared first: a Workspace has at most one.
            const changed = all
              .flatMap(candidate =>
                candidate.isDefault === (candidate.id === type.id)
                  ? []
                  : [asDefault(candidate, candidate.id === type.id)]
              )
              .toSorted((left, right) => Number(left.isDefault) - Number(right.isDefault))

            yield* recorded(input, 'default_set', type.id)

            return yield* save(input.workspaceId, changed, asDefault(type, true))
          })
        )
      }),
      remove: Effect.fn('TaskTypeCommands.remove')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const all = yield* types.inWorkspace(input.workspaceId)

            const { removed, replacement } = yield* Effect.fromResult(
              removeTaskType(all, input.typeId, input.replacementId)
            )

            yield* moveTasks({
              from: removed,
              to: replacement,
              actor: input.actor,
              ...(input.cause === undefined ? undefined : { cause: input.cause })
            })
            yield* types.delete(removed.id)
            yield* types.announce(input.workspaceId)
            yield* recorded(input, 'removed', removed.id)
          })
        )
      })
    })
  })
)
