import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { TaskNotFound, type TaskId } from '../domain'
import { TaskKeyRegistry } from './ports'

export class TaskKeys extends Context.Service<
  TaskKeys,
  {
    /** The Task any key it has had names, in any case, and its current key. */
    readonly resolve: (
      workspaceId: string,
      key: string
    ) => Effect.Effect<{ readonly taskId: TaskId; readonly key: string }, TaskNotFound>
  }
>()('@kitman/tasks/TaskKeys') {}

export const TaskKeysLive = Layer.effect(
  TaskKeys,
  Effect.map(TaskKeyRegistry, registry =>
    TaskKeys.of({
      resolve: Effect.fn('TaskKeys.resolve')(function* (workspaceId, key) {
        const ref = { key: key.trim().toUpperCase(), taskId: key.trim() }
        const found = yield* registry.resolve(workspaceId, ref.key)

        if (Option.isSome(found)) return found.value

        const deleted = yield* registry.deleted(workspaceId, ref)

        return yield* new TaskNotFound(deleted ? { taskId: key, deleted } : { taskId: key })
      })
    })
  )
)
