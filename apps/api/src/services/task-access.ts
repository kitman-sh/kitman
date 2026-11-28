import * as RuntimeType from '@kitman/core/runtime-type'
import { taskKeys, tasks } from '@kitman/db'
import { parseTaskKey } from '@kitman/tasks/domain'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError } from '../http-error'
import type { DbValue } from '../infra/db'
import { sharedTaskRow } from './request-access-memo'
import { requireTeamContentAccessForActor, type WorkspaceAccessServiceValue } from './workspace-access.service'

export type TaskAccessTask = {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string | null
}

type TaskAccessDependencies<Task extends TaskAccessTask> = {
  readonly findTask: (taskId: string) => Effect.Effect<Task, Error>
  /** The Tasks that have had this key, in one Workspace or in any. */
  readonly findTasksByKey: (key: string, workspaceId: string | undefined) => Effect.Effect<readonly Task[], Error>
  readonly requireWorkspaceContentAccess: (actor: ActorContext, task: Task) => Effect.Effect<void, Error>
}

type TaskIdentity = {
  readonly workspaceId?: string
  readonly teamId?: string
}

/** A Task is open to every member of its Workspace. */
export function createTaskAccessModule<Task extends TaskAccessTask>(dependencies: TaskAccessDependencies<Task>) {
  const require = (actor: ActorContext, taskOrId: Task | string, identity: TaskIdentity = {}) =>
    Effect.gen(function* () {
      const task = RuntimeType.isString(taskOrId) ? yield* dependencies.findTask(taskOrId) : taskOrId

      if (identity.workspaceId !== undefined && task.workspaceId !== identity.workspaceId) {
        return yield* new NotFoundError('Task not found')
      }

      if (identity.teamId !== undefined && task.teamId !== identity.teamId) {
        return yield* new NotFoundError('Task not found')
      }

      yield* dependencies.requireWorkspaceContentAccess(actor, task)

      return { task }
    })

  /** A Task by its id or any key it has had: in the actor's Workspace, else the one Task the key names that it can read. */
  const requireRef = (actor: ActorContext, ref: string) =>
    Effect.gen(function* () {
      const key = ref.trim().toUpperCase()

      if (Option.isNone(parseTaskKey(key))) return yield* require(actor, ref)

      const byId = yield* dependencies.findTask(ref).pipe(
        Effect.catchIf(
          error => error instanceof NotFoundError,
          () => Effect.undefined
        )
      )

      if (byId !== undefined) return yield* require(actor, byId)

      const named = yield* dependencies.findTasksByKey(key, actor.activeWorkspaceId ?? actor.workspaceId)

      const readable = yield* Effect.filter(named, task =>
        dependencies.requireWorkspaceContentAccess(actor, task).pipe(
          Effect.as(true),
          Effect.catchIf(
            error => error instanceof ForbiddenError || error instanceof NotFoundError,
            () => Effect.succeed(false)
          )
        )
      )

      const [task, ...others] = readable

      if (task === undefined) return yield* new NotFoundError('Task not found')

      if (others.length > 0)
        return yield* new NotFoundError(`${key} names a Task in more than one Workspace; use its id`)

      return { task }
    })

  const reference = <Value>(
    actor: ActorContext,
    task: Task,
    render: { readonly visible: (task: Task) => Value; readonly redacted: (task: Task) => Value }
  ) =>
    require(actor, task).pipe(
      Effect.map(({ task }) => render.visible(task)),
      Effect.catchIf(
        error => error instanceof ForbiddenError || error instanceof NotFoundError,
        () => Effect.succeed(render.redacted(task))
      )
    )

  return { require, requireRef, reference } as const
}

export function createDbTaskAccessModule(
  db: Pick<DbValue, 'select'>,
  workspaceAccess: Pick<WorkspaceAccessServiceValue, 'requireWorkspaceMember'>
) {
  return createTaskAccessModule({
    findTask: taskId =>
      sharedTaskRow(
        taskId,
        Effect.gen(function* () {
          const [task] = yield* db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1)

          if (task === undefined) return yield* new NotFoundError('Task not found')

          return task
        })
      ),
    findTasksByKey: (key, workspaceId) =>
      db
        .select({ task: tasks })
        .from(taskKeys)
        .innerJoin(tasks, eq(tasks.id, taskKeys.taskId))
        .where(
          workspaceId === undefined
            ? eq(taskKeys.key, key)
            : and(eq(taskKeys.key, key), eq(taskKeys.workspaceId, workspaceId))
        )
        .pipe(Effect.map(rows => rows.map(row => row.task))),
    requireWorkspaceContentAccess: (actor, task) => requireTeamContentAccessForActor(workspaceAccess, actor, task)
  })
}
