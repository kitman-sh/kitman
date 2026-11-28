import { useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { invalidateKeysAtom, readValue, readView } from '~/utils/kitman-atoms'
import { latestTaskRunsAtom, taskKeys } from '~/utils/task-atoms'

/** The latest Run of each listed Task, read again when the live channel reports a change to one of them or a Run starts. */
export function useLatestTaskRuns(workspaceId: () => string, tasks: () => readonly TeamTask[]) {
  const taskIds = computed(() =>
    tasks()
      .map(task => task.id)
      .join(',')
  )

  const latest = useAtomValue(() => latestTaskRunsAtom(workspaceId())(taskIds.value))
  const items = computed(() => readValue(readView(latest.value))?.items ?? [])
  const byTask = computed(() => new Map(items.value.map(item => [item.taskId, item])))
  const invalidate = useAtomSet(() => invalidateKeysAtom)

  useRunLiveRefresh({
    workspaceId: computed(workspaceId),
    teamId: computed(() => undefined),
    runIds: computed(() => items.value.map(item => item.runId)),
    newRunsOf: computed(() => tasks().map(task => task.id)),
    refresh: () => invalidate([taskKeys.latestRuns(workspaceId())])
  })

  return (taskId: string) => byTask.value.get(taskId)
}
