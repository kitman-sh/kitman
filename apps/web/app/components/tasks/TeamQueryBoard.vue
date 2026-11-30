<script setup lang="ts">
import { injectRegistry, useAtom, useAtomSet, useAtomValue } from '@effect/atom-vue'
import * as Exit from 'effect/Exit'
import { readValue, readView, undoneMessage } from '~/utils/kitman-atoms'
import { moveOnBoardAtom, teamBoardAtom, teamBoardPagesAtom, type TeamTasksRequest } from '~/utils/task-atoms'
import { boardChange, offBoardStates, type BoardMove } from '~/utils/task-board'
import { teamAtom } from '~/utils/team-atoms'
import type { Ordering } from '~/utils/task-query'
import TaskBoard from './TaskBoard.vue'

const props = defineProps<{ workspaceId: string; teamId: string; request: TeamTasksRequest; ordering: Ordering }>()

const result = useAtomValue(() => teamBoardAtom(props.workspaceId)(props.teamId)(props.request))

const view = computed(() => readView(result.value))

const registry = injectRegistry()

const refresh = () => registry.refresh(teamBoardAtom(props.workspaceId)(props.teamId)(props.request))

const [pages, setPages] = useAtom(() => teamBoardPagesAtom(props.teamId)(props.request))

const board = computed(() => readValue(view.value))

const latestRun = useLatestTaskRuns(
  () => props.workspaceId,
  () => board.value?.columns.flatMap(column => column.items) ?? []
)

const team = useAtomValue(() => teamAtom(props.workspaceId)(props.teamId))

const teamDetail = computed(() => readValue(readView(team.value)))

const offBoard = computed(() =>
  board.value === undefined ? [] : offBoardStates(board.value, teamDetail.value?.states ?? [])
)

const people = computed(() => {
  const detail = teamDetail.value

  return [...(detail?.members ?? []), ...(detail?.nonMembers ?? [])]
})

const agentOf = (taskId: string) => latestRun(taskId)?.agent

const nameOf = (userId: string) => people.value.find(person => person.id === userId)?.name

const empty = computed(() => board.value?.columns.every(column => column.items.length === 0) ?? true)

const toast = useToast()

const loadingStateId = ref<string>()

watch(view, () => (loadingStateId.value = undefined))

const more = (stateId: string) => {
  if (view.value.state !== 'ready' || loadingStateId.value !== undefined) return

  loadingStateId.value = stateId
  setPages(new Map([...pages.value, [stateId, (pages.value.get(stateId) ?? 1) + 1]]))
}

const writeMove = useAtomSet(() => moveOnBoardAtom(props.workspaceId)(props.teamId)(props.request), {
  mode: 'promiseExit'
})

const move = (boardMove: BoardMove) => {
  const update = board.value === undefined ? undefined : boardChange(board.value, props.ordering, boardMove, offBoard.value)

  if (update === undefined) return

  return writeMove({ move: boardMove, change: update }).then(exit => {
    if (Exit.isFailure(exit))
      toast.add({
        title: `${update.task.key} was not moved`,
        description: undoneMessage(exit.cause),
        color: 'error',
        icon: 'i-lucide-circle-alert'
      })
  })
}
</script>

<template>
  <div v-if="view.state === 'loading'" class="kitman-task-board" aria-busy="true" aria-label="Loading the board">
    <div v-for="lane in 4" :key="lane" class="kitman-task-board-column">
      <USkeleton v-for="card in 3" :key="card" class="h-20" />
    </div>
  </div>
  <UAlert
    v-else-if="view.state === 'failed'"
    color="error"
    variant="soft"
    icon="i-lucide-circle-alert"
    title="Tasks could not be read"
    :description="view.message"
    :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: refresh }]"
  />
  <template v-else>
    <UAlert
      v-if="view.state === 'stale'"
      color="warning"
      variant="soft"
      icon="i-lucide-cloud-off"
      title="Showing Tasks as last read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: refresh }]"
    />
    <slot v-if="empty" name="empty" />
    <TaskBoard
      v-else-if="board"
      :board="board"
      :off-board="offBoard"
      :loading-state-id="loadingStateId"
      :agent-of="agentOf"
      :name-of="nameOf"
      @move="move"
      @more="more"
    />
  </template>
</template>
