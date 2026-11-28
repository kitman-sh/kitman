import { Atom } from '@effect/atom-vue'
import * as Effect from 'effect/Effect'
import { kitmanRuntime, withApi } from './kitman-atoms'
import { taskKeys } from './task-atoms'

/** The titles of the Tasks named by `taskIds` (comma-joined) that the person can read in any of the Workspace's Teams. */
export const auditTaskTitlesAtom = Atom.family((workspaceId: string) =>
  Atom.family((taskIds: string) =>
    kitmanRuntime
      .atom(
        Effect.forEach(
          taskIds.split(',').filter(Boolean),
          taskId =>
            withApi(api => api.getTeamTask(workspaceId, taskId)).pipe(
              Effect.map(task => [{ taskId: task.id, title: task.title }]),
              Effect.orElseSucceed(() => [])
            ),
          { concurrency: 8 }
        ).pipe(Effect.map(found => found.flat()))
      )
      .pipe(Atom.withReactivity([taskKeys.anyTask(workspaceId), taskKeys.workspace(workspaceId)]))
  )
)
