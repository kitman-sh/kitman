// #region similar
import * as Effect from 'effect/Effect'
import { similar } from '@kitman-sh/sdk/loop'

export const findRelatedTasks = (teamId: string, taskId: string) =>
  Effect.gen(function* () {
    const found = yield* similar('find-related-tasks', {
      scope: { teamId },
      to: { kind: 'task', id: taskId },
      kinds: ['task']
    })

    return found
  })
// #endregion
